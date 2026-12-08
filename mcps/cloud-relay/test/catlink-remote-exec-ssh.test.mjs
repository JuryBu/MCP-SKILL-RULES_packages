import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRemoteSsh,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  getMachineRpcEntity,
  isAllowedRemoteRpcRoute,
  signClusterManifest,
} from "../src/index.mjs";
import { resolveBridgeConnection, runSshProxyStream } from "../src/catlink-remote-cli.mjs";

const CLUSTER_SECRET = "catlink-v190-batch2-cluster-secret-32b";
const AUTH_TOKEN = "catlink-v190-shared-owner-token-000001";
const RELAY_TICKET_SECRET = "catlink-v190-remote-ticket-secret-32b";

async function findExistingBinary(name, envKey) {
  const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../relay-server/target");
  const candidates = [
    process.env[envKey],
    path.join(baseDir, "release", `${name}.exe`),
    path.join(baseDir, "release", name),
    path.join(baseDir, "debug", `${name}.exe`),
    path.join(baseDir, "debug", name),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  return null;
}

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

function encodeClientMaskedWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? "");
  const len = payload.length;
  assert.ok(len < 126, "helper only supports short control/test frames");
  const mask = crypto.randomBytes(4);
  const out = Buffer.alloc(2 + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  out[1] = 0x80 | len;
  mask.copy(out, 2);
  for (let i = 0; i < len; i += 1) {
    out[6 + i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

async function sendRawWsPingAndExpectPong(baseUrl, wsPath, token, pingText = "catlink-r1-ping") {
  const u = new URL(`${baseUrl}${wsPath}${wsPath.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`);
  const wsKey = crypto.randomBytes(16).toString("base64");
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: u.hostname, port: Number(u.port) });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error("raw WS ping/pong timed out")), 5_000);
    sock.on("error", (e) => done(e));
    sock.once("connect", () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n"
      );
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const hdrEnd = buf.indexOf("\r\n\r\n");
        if (hdrEnd < 0) return;
        const hdr = buf.subarray(0, hdrEnd).toString("utf8");
        if (!hdr.startsWith("HTTP/1.1 101")) {
          done(new Error(`Unexpected WS upgrade status: ${hdr.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(hdrEnd + 4);
        // Send RFC 6455 Ping (0x9) followed by Pong (0xA) to exercise both onActivity branches
        sock.write(encodeClientMaskedWsFrame(0x9, Buffer.from(pingText, "utf8")));
        sock.write(encodeClientMaskedWsFrame(0xa, Buffer.from("ack", "utf8")));
      }
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x0a) {
          done(null, payload.toString("utf8"));
          return;
        }
      }
    });
  });
}

async function startRelayServerNode(binPath, dir, nodeId) {
  const dataDir = path.join(dir, `relay-${nodeId}`);
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id", nodeId,
      "--listen", "127.0.0.1:0",
      "--data-dir", dataDir,
      "--cluster-secret", CLUSTER_SECRET,
      "--worker-threads", "2",
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
  );
  const rl = readline.createInterface({ input: proc.stdout });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`Node ${nodeId} startup timeout`));
    }, 10_000);
    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj?.event === "listening") {
          clearTimeout(timer);
          const parts = String(obj.listen).split(":");
          resolve({ port: Number(parts[parts.length - 1]), certSha256: String(obj.cert_sha256) });
        }
      } catch {}
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Node ${nodeId} exited early with ${code}`));
    });
  });
  rl.on("line", () => {});
  return {
    nodeId,
    ...ready,
    close: async () => {
      rl.close();
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

async function startRemoteRelayBinary(binPath, dir) {
  const dataDir = path.join(dir, "cat-remote-relay");
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--listen", "127.0.0.1:0",
      "--data-dir", dataDir,
      "--ticket-secret", RELAY_TICKET_SECRET,
      "--sni", "catremote-v1.internal",
      "--worker-threads", "2",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const rl = readline.createInterface({ input: proc.stdout });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error("cat-remote-relay startup timeout"));
    }, 10_000);
    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj?.event === "listening") {
          clearTimeout(timer);
          const parts = String(obj.listen).split(":");
          resolve({ port: Number(parts[parts.length - 1]), certSha256: String(obj.cert_sha256) });
        }
      } catch {}
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`cat-remote-relay exited early (${code})`));
    });
  });
  rl.on("line", () => {});
  return {
    ...ready,
    close: async () => {
      rl.close();
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

test("CatLink v1.9.0 (Batch 2) Real Triple-Binary E2E + R1 Adversarial Regression: cross-machine exec/audit/concurrency/timeout, detached watchdog surviving Bridge crash, RFC 6455 Ping/Pong ConPTY WS + 5G HTTP, and tunneled SSH", async () => {
  const relayBin = await findExistingBinary("cat-relay-server", "CAT_RELAY_SERVER_BIN");
  const remoteRelayBin = await findExistingBinary("cat-remote-relay", "CAT_REMOTE_RELAY_BIN");
  const sshBridgeBin = await findExistingBinary("cat-ssh-bridge", "CAT_SSH_BRIDGE_BIN");
  assert.ok(relayBin, "cat-relay-server binary must exist");
  assert.ok(remoteRelayBin, "cat-remote-relay binary must exist");
  assert.ok(sshBridgeBin, "cat-ssh-bridge binary must exist");

  // 1. Verify 5G RPC route allowlist covers all 12 Batch 2 endpoints
  for (const [m, p] of [
    ["POST", "/api/v1/remote/exec"],
    ["POST", "/api/v1/remote/exec/guard/confirm"],
    ["POST", "/api/v1/remote/exec/guard/rollback"],
    ["GET", "/api/v1/remote/exec/guard/status"],
    ["POST", "/api/v1/remote/ssh/prepare"],
    ["POST", "/api/v1/remote/ssh/stop"],
    ["GET", "/api/v1/remote/ssh/sessions"],
    ["POST", "/api/v1/terminal/open"],
    ["POST", "/api/v1/terminal/input"],
    ["POST", "/api/v1/terminal/resize"],
    ["GET", "/api/v1/terminal/poll"],
    ["POST", "/api/v1/terminal/close"],
  ]) {
    assert.equal(isAllowedRemoteRpcRoute(m, p), true, `5G allowlist must permit ${m} ${p}`);
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v190-e2e-"));
  const regularFile = path.join(dir, "not-a-directory.txt");
  await fs.writeFile(regularFile, "file", "utf8");

  // Loopback mock SSH banner+echo server on ephemeral port
  const mockSshServer = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write("SSH-2.0-CatLink_Test_OpenSSH_9.5\r\n");
    sock.on("data", (chunk) => {
      if (!sock.destroyed) sock.write(chunk);
    });
  });
  await new Promise((resolve) => mockSshServer.listen(0, "127.0.0.1", resolve));
  const mockSshPort = mockSshServer.address().port;

  const relaySrv = await startRelayServerNode(relayBin, dir, "cloud-b2-1");
  const remoteRelaySrv = await startRemoteRelayBinary(remoteRelayBin, dir);

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: relaySrv.nodeId,
        endpoints: [{ host: "127.0.0.1", port: relaySrv.port, high_bandwidth: true }],
        cert_sha256: relaySrv.certSha256,
        state: "ACTIVE",
        priority: 120,
        remote_relay: {
          port: remoteRelaySrv.port,
          sni: "catremote-v1.internal",
          cert_sha256: remoteRelaySrv.certSha256,
        },
      },
    ],
    entities: {},
    tombstones: [],
  });

  const storeDev = new RelayRingStore({ dbPath: path.join(dir, "dev.sqlite") });
  const storeTrain = new RelayRingStore({ dbPath: path.join(dir, "train.sqlite") });
  const poolDev = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: storeDev,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_PEER_SYNC_ENTITY, CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
  });
  const poolTrain = new CloudRelayPool({
    peerId: "P_train_catlink_bridge",
    machineId: "training",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: storeTrain,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_PEER_SYNC_ENTITY, getMachineRpcEntity("training")],
  });

  const gwDev = new LocalAppGateway({
    pool: poolDev,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "gw-dev"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    localDisplayName: "开发机",
    remoteConfig: {
      display_name: "开发机",
      remote_relay_secret: RELAY_TICKET_SECRET,
      rate_limit_disabled: true,
    },
  });
  const gwTrain = new LocalAppGateway({
    pool: poolTrain,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "gw-train"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    localDisplayName: "训练机",
    remoteConfig: {
      display_name: "训练机",
      remote_relay_secret: RELAY_TICKET_SECRET,
      remote_relay_certs: { [relaySrv.nodeId]: remoteRelaySrv.certSha256 },
      remote_relay_ports: { [relaySrv.nodeId]: remoteRelaySrv.port },
      ssh_port: mockSshPort,
      ssh_user: "testadmin",
      rate_limit_disabled: true,
    },
  });
  const rpcDev = new CatLinkRpcResponder({
    pool: poolDev,
    gateway: gwDev,
    authToken: AUTH_TOKEN,
    ownerEntity: CATLINK_OWNER_ENTITY,
    rpcEntities: [CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
    rpcPrimary: true,
  });
  const rpcTrain = new CatLinkRpcResponder({
    pool: poolTrain,
    gateway: gwTrain,
    authToken: AUTH_TOKEN,
    ownerEntity: CATLINK_OWNER_ENTITY,
    rpcEntities: [getMachineRpcEntity("training")],
    rpcPrimary: false,
  });

  let termWs = null;
  try {
    await poolDev.start();
    await poolTrain.start();
    await waitFor(
      () => poolDev.getAuthenticatedNodeIds().length > 0 && poolTrain.getAuthenticatedNodeIds().length > 0,
      { label: "pools ready" }
    );
    await gwDev.start();
    await gwTrain.start();
    rpcDev.start();
    rpcTrain.start();
    await gwDev.peerSync.start();
    await gwTrain.peerSync.start();
    await waitFor(() => Boolean(gwDev.peerSync.getRemotePeer("training")), { label: "dev sees training peer" });

    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 2. Verify /api/v1/remote/devices reports all 6 Batch 2 capabilities across machines
    const devsRes = await (await fetch(`${gwDev.baseUrl}/api/v1/remote/devices?refresh=1`, { headers })).json();
    assert.equal(devsRes.ok, true);
    const trainDev = devsRes.data.devices.find((d) => d.device_id === "dev_training");
    assert.ok(trainDev, "dev_training must appear in devices list");
    assert.equal(trainDev.exec_supported, true);
    assert.equal(trainDev.terminal_supported, true);
    assert.equal(trainDev.ssh_supported, true);
    assert.equal(trainDev.ssh_port, mockSshPort);
    assert.equal(trainDev.ssh_user, "testadmin");
    assert.ok(trainDev.os_shell === "powershell" || trainDev.os_shell === "bash");

    // 3. Cross-machine controlled exec (including empty device_id + host_id fallback, UTF-8, zero CLIXML, audit redaction)
    const execRes = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "",
          host_id: "dev_training",
          shell: process.platform === "win32" ? "powershell" : "sh",
          script:
            process.platform === "win32"
              ? '# Bearer super_secret_token_9999\nWrite-Output "跨机执行成功_V190"'
              : '# Bearer super_secret_token_9999\necho "跨机执行成功_V190"',
        }),
      })
    ).json();
    assert.equal(execRes.ok, true);
    assert.equal(execRes.data.device_id, "dev_training", "empty device_id must fall back to host_id");
    assert.equal(execRes.data.exit_code, 0);
    assert.ok(execRes.data.stdout.includes("跨机执行成功_V190"));
    assert.equal(execRes.data.stderr.trim(), "", "PowerShell stderr must have zero CLIXML noise");

    // Verify audit log redacts Bearer tokens
    const auditPath = path.join(dir, "gw-train", "remote-exec", "remote-exec-audit.jsonl");
    await waitFor(
      async () => {
        try {
          const txt = await fs.readFile(auditPath, "utf8");
          return txt.includes("Bearer [REDACTED]");
        } catch {
          return false;
        }
      },
      { timeoutMs: 3_000, label: "redacted exec audit log" }
    );
    const auditText = await fs.readFile(auditPath, "utf8");
    assert.equal(auditText.includes("super_secret_token_9999"), false, "audit log must redact secret tokens");

    // Negative: non-directory cwd -> 400 EXEC_INVALID
    const badCwdRes = await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        device_id: "dev_training",
        shell: "direct",
        cmd: process.execPath,
        args: ["-v"],
        cwd: regularFile,
      }),
    });
    assert.equal(badCwdRes.status, 400);

    // Negative: exec timeout -> timed_out: true
    const timeoutRes = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "dev_training",
          shell: "direct",
          cmd: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          timeout_ms: 600,
        }),
      })
    ).json();
    assert.equal(timeoutRes.ok, true);
    assert.equal(timeoutRes.data.timed_out, true);

    // Negative: concurrency limit (4 active -> 5th returns 429 EXEC_BUSY)
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            device_id: "dev_training",
            shell: "direct",
            cmd: process.execPath,
            args: ["-e", "setTimeout(() => console.log('ok'), 700)"],
            timeout_ms: 5_000,
          }),
        })
      )
    );
    const burstStatuses = burst.map((r) => r.status);
    assert.ok(burstStatuses.includes(429), `expected at least one 429 EXEC_BUSY, got ${burstStatuses}`);
    assert.equal(burstStatuses.filter((s) => s === 200).length, 4);

    // Negative: guard_id traversal (400) & unknown valid guard_id (404)
    const travRes = await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/confirm`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", guard_id: "../../etc/passwd" }),
    });
    assert.equal(travRes.status, 400);
    const missGuardRes = await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/status?device_id=dev_training&guard_id=ng_missing_123456`, {
      headers,
    });
    assert.equal(missGuardRes.status, 404);

    // 4. Cross-machine detached network guard:
    // (a) unconfirmed -> auto-rollback; late confirm -> 409
    const rollbackMarker = path.join(dir, "netguard-auto-rollback.marker");
    const guardExec = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "dev_training",
          shell: process.platform === "win32" ? "powershell" : "sh",
          script: process.platform === "win32" ? 'Write-Output "applied"' : 'echo "applied"',
          network_guard: {
            enabled: true,
            rollback_sec: 3,
            rollback_shell: process.platform === "win32" ? "powershell" : "sh",
            rollback_script:
              process.platform === "win32"
                ? `Set-Content -Path '${rollbackMarker}' -Value 'RESTORED_NET' -Encoding UTF8`
                : `printf 'RESTORED_NET' > '${rollbackMarker}'`,
            description: "e2e rollback proof",
          },
        }),
      })
    ).json();
    assert.equal(guardExec.ok, true);
    const guardId = guardExec.data.network_guard.guard_id;
    assert.equal(guardExec.data.network_guard.armed, true);
    assert.equal(guardExec.data.network_guard.status, "armed");
    await waitFor(
      async () => {
        const st = await (
          await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/status?device_id=dev_training&guard_id=${guardId}`, { headers })
        ).json();
        return st.ok && st.data?.status === "rolled_back";
      },
      { timeoutMs: 8_000, label: "detached guard auto rollback" }
    );
    const markerContent = (await fs.readFile(rollbackMarker, "utf8")).trim();
    assert.equal(markerContent, "RESTORED_NET");
    const lateConf = await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/confirm`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", guard_id: guardId }),
    });
    assert.equal(lateConf.status, 409);

    // (b) Confirm path cancels rollback & stays cancelled past deadline; manual rollback on confirmed -> 409
    const noRollbackMarker = path.join(dir, "netguard-should-not-run.marker");
    const guardExec2 = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "dev_training",
          shell: process.platform === "win32" ? "powershell" : "sh",
          script: process.platform === "win32" ? 'Write-Output "ok2"' : 'echo "ok2"',
          network_guard: {
            enabled: true,
            rollback_sec: 3,
            rollback_shell: process.platform === "win32" ? "powershell" : "sh",
            rollback_script:
              process.platform === "win32"
                ? `Set-Content -Path '${noRollbackMarker}' -Value 'BAD'`
                : `printf 'BAD' > '${noRollbackMarker}'`,
          },
        }),
      })
    ).json();
    const guardId2 = guardExec2.data.network_guard.guard_id;
    const conf2 = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/confirm`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", guard_id: guardId2 }),
      })
    ).json();
    assert.equal(conf2.ok, true);
    assert.equal(conf2.data.status, "confirmed");
    const rbAfterConfirm = await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", guard_id: guardId2 }),
    });
    assert.equal(rbAfterConfirm.status, 409);

    // (c) Manual immediate rollback before deadline
    const manualRbMarker = path.join(dir, "netguard-manual-rb.marker");
    const guardExec3 = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "dev_training",
          shell: process.platform === "win32" ? "powershell" : "sh",
          script: process.platform === "win32" ? 'Write-Output "ok3"' : 'echo "ok3"',
          network_guard: {
            enabled: true,
            rollback_sec: 60,
            rollback_shell: process.platform === "win32" ? "powershell" : "sh",
            rollback_script:
              process.platform === "win32"
                ? `Set-Content -Path '${manualRbMarker}' -Value 'MANUAL_RB_OK' -Encoding UTF8`
                : `printf 'MANUAL_RB_OK' > '${manualRbMarker}'`,
          },
        }),
      })
    ).json();
    const rb3 = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec/guard/rollback`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", guard_id: guardExec3.data.network_guard.guard_id }),
      })
    ).json();
    assert.equal(rb3.ok, true);
    assert.equal(rb3.data.status, "rolled_back");
    assert.equal((await fs.readFile(manualRbMarker, "utf8")).trim(), "MANUAL_RB_OK");

    // 5. Cross-machine tunneled SSH via real cat-remote-relay + real cat-ssh-bridge binary!
    // Negative: unknown relay_node_id in relay mode returns 400 and leaves 0 sessions
    const badNodeSsh = await fetch(`${gwDev.baseUrl}/api/v1/remote/ssh/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", transport: "relay", relay_node_id: "nonexistent-node" }),
    });
    assert.equal(badNodeSsh.status, 400);

    const sshPrep = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/ssh/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", transport: "relay" }),
      })
    ).json();
    assert.equal(sshPrep.ok, true);
    assert.equal(sshPrep.data.ssh_port, mockSshPort);
    assert.equal(sshPrep.data.relay_tunnel?.spawned, true);
    const relayNode = sshPrep.data.relay.nodes[0];
    assert.ok(relayNode?.cert_sha256, "Dynamic manifest remote_relay node must be returned");

    const bridgeRoundtrip = await new Promise((resolve, reject) => {
      const child = spawn(
        sshBridgeBin,
        [
          "--mode", "proxy-command",
          "--relay-host", relayNode.host,
          "--relay-port", String(relayNode.port),
          "--sni", relayNode.sni,
          "--cert-sha256", relayNode.cert_sha256,
          "--target-port", String(sshPrep.data.ssh_port),
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, CATLINK_REMOTE_TICKET: sshPrep.data.ticket },
        }
      );
      let out = "";
      let errOut = "";
      let sentEcho = false;
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error(`cat-ssh-bridge timed out; out=${out} err=${errOut}`));
      }, 10_000);
      child.stderr.on("data", (d) => { errOut += d.toString("utf8"); });
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
        if (!sentEcho && out.includes("SSH-2.0-CatLink_Test_OpenSSH_9.5")) {
          sentEcho = true;
          child.stdin.write("CATLINK_SSH_TUNNEL_PAYLOAD_OK\n");
        }
        if (out.includes("CATLINK_SSH_TUNNEL_PAYLOAD_OK")) {
          clearTimeout(timer);
          child.stdin.end();
          resolve(out);
        }
      });
      child.once("error", (e) => { clearTimeout(timer); reject(e); });
    });
    assert.ok(bridgeRoundtrip.includes("SSH-2.0-CatLink_Test_OpenSSH_9.5"));
    assert.ok(bridgeRoundtrip.includes("CATLINK_SSH_TUNNEL_PAYLOAD_OK"));

    const sshStop = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/ssh/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", session_id: sshPrep.data.session_id }),
      })
    ).json();
    assert.equal(sshStop.ok, true);
    assert.equal(sshStop.data.active_session_count, 0);

    // 6. Cross-machine zero-VRAM ConPTY terminal: WS + RFC 6455 Ping/Pong + 5G HTTP + exit/close propagation
    const termOpen = await (
      await fetch(`${gwDev.baseUrl}/api/v1/terminal/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", cols: 100, rows: 30 }),
      })
    ).json();
    assert.equal(termOpen.ok, true);
    const termSid = termOpen.data.session_id;
    assert.ok(termOpen.data.ws_path.includes(termSid));
    assert.ok(termOpen.data.ws_path.includes("device_id=dev_training"), "ws_path must include device_id");

    // R1 P0-1 regression: raw RFC 6455 Ping/Pong on proxied WS MUST NOT throw `rec is not defined`!
    const pongPayload = await sendRawWsPingAndExpectPong(gwDev.baseUrl, termOpen.data.ws_path, AUTH_TOKEN, "r1-ping-ok");
    assert.equal(pongPayload, "r1-ping-ok");

    // Attach standard WS /ws/terminal on dev (transparently proxied to training!)
    const wsUrl = `${gwDev.baseUrl.replace(/^http/, "ws")}${termOpen.data.ws_path}&token=${encodeURIComponent(AUTH_TOKEN)}`;
    const wsOutChunks = [];
    let wsSawExit = false;
    let wsClosed = false;
    termWs = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      termWs.addEventListener("open", resolve, { once: true });
      termWs.addEventListener("error", reject, { once: true });
    });
    termWs.addEventListener("message", (ev) => {
      try {
        const m = JSON.parse(String(ev.data));
        if (m?.type === "output" && typeof m.data === "string") wsOutChunks.push(m.data);
        if (m?.type === "exit") wsSawExit = true;
      } catch {}
    });
    termWs.addEventListener("close", () => {
      wsClosed = true;
    });

    // Resize up to 340x130 (verifies extended 360x140 frontend alignment)
    const resizeRes = await (
      await fetch(`${gwDev.baseUrl}/api/v1/terminal/resize`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", session_id: termSid, cols: 340, rows: 130 }),
      })
    ).json();
    assert.equal(resizeRes.ok, true);
    assert.equal(resizeRes.data.cols, 340);
    assert.equal(resizeRes.data.rows, 130);

    await fetch(`${gwDev.baseUrl}/api/v1/terminal/input`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        device_id: "dev_training",
        session_id: termSid,
        data: 'echo "CONPTY_CROSS_MACHINE_OK_2026"\r\n',
      }),
    });

    let httpCollected = "";
    let afterSeq = 0;
    await waitFor(
      async () => {
        const pollRes = await (
          await fetch(
            `${gwDev.baseUrl}/api/v1/terminal/poll?device_id=dev_training&session_id=${encodeURIComponent(termSid)}&after_seq=${afterSeq}&wait_ms=1500`,
            { headers }
          )
        ).json();
        if (pollRes.ok && Array.isArray(pollRes.data?.chunks)) {
          for (const ch of pollRes.data.chunks) httpCollected += ch.data;
          afterSeq = pollRes.data.next_seq;
        }
        return httpCollected.includes("CONPTY_CROSS_MACHINE_OK_2026") && wsOutChunks.join("").includes("CONPTY_CROSS_MACHINE_OK_2026");
      },
      { timeoutMs: 12_000, intervalMs: 120, label: "ConPTY output over HTTP poll & WS proxy" }
    );

    const termClose = await (
      await fetch(`${gwDev.baseUrl}/api/v1/terminal/close`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", session_id: termSid }),
      })
    ).json();
    assert.equal(termClose.ok, true);
    assert.equal(gwTrain.remoteTerminal.activeSessionCount, 0);
    await waitFor(() => wsSawExit && wsClosed, { timeoutMs: 3_000, label: "proxied WS receives exit & closes" });

    // Confirm guardId2 truly never rolled back (now well past its 3s deadline)
    await assert.rejects(() => fs.access(noRollbackMarker), "confirmed guard must never execute rollback script");

    // 7. Critical anti-suicide proof: arm guard on training, IMMEDIATELY shut down gwTrain, verify detached watchdog STILL rolls back!
    const crashRollbackMarker = path.join(dir, "netguard-survived-bridge-crash.marker");
    const crashGuardExec = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "dev_training",
          shell: process.platform === "win32" ? "powershell" : "sh",
          script: process.platform === "win32" ? 'Write-Output "before_crash"' : 'echo "before_crash"',
          network_guard: {
            enabled: true,
            rollback_sec: 3,
            rollback_shell: process.platform === "win32" ? "powershell" : "sh",
            rollback_script:
              process.platform === "win32"
                ? `Set-Content -Path '${crashRollbackMarker}' -Value 'SURVIVED_CRASH' -Encoding UTF8`
                : `printf 'SURVIVED_CRASH' > '${crashRollbackMarker}'`,
          },
        }),
      })
    ).json();
    assert.equal(crashGuardExec.ok, true);
    assert.equal(crashGuardExec.data.network_guard.status, "armed");
    // Simulate sudden CatLink-Bridge shutdown on training machine
    await gwTrain.close();
    await waitFor(
      async () => {
        try {
          return (await fs.readFile(crashRollbackMarker, "utf8")).trim() === "SURVIVED_CRASH";
        } catch {
          return false;
        }
      },
      { timeoutMs: 8_000, label: "detached watchdog survives Bridge shutdown and executes rollback" }
    );
  } finally {
    try { termWs?.close(); } catch {}
    rpcDev.stop();
    rpcTrain.stop();
    await gwDev.close().catch(() => {});
    await gwTrain.close().catch(() => {});
    await poolDev.close({ closeRingStore: true }).catch(() => {});
    await poolTrain.close({ closeRingStore: true }).catch(() => {});
    await relaySrv.close().catch(() => {});
    await remoteRelaySrv.close().catch(() => {});
    await new Promise((r) => mockSshServer.close(r));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.9.0 SSH unavailable & CLI contract guardrails", async () => {
  // 1. Disabled SSH returns 503 SSH_UNAVAILABLE
  const disabledSsh = new CatLinkRemoteSsh({
    pool: { machineId: "dev" },
    deviceId: "dev_local",
    sshEnabled: false,
    sshPort: 22,
    signSessionTicket: () => "unused",
    buildRelayEndpoints: () => [],
    getLanIps: () => [],
  });
  try {
    const res = await disabledSsh.handleSshPrepare({ body: { transport: "auto" } });
    assert.equal(res.status, 503);
    assert.equal(res.body.error_code, "SSH_UNAVAILABLE");
  } finally {
    disabledSsh.close();
  }

  // 2. CLI resolveBridgeConnection respects explicit flags
  const conn = resolveBridgeConnection({ url: "http://127.0.0.1:19800/", token: "tok-123" });
  assert.equal(conn.baseUrl, "http://127.0.0.1:19800");
  assert.equal(conn.authToken, "tok-123");

  // 3. CLI runSshProxyStream fails fast when relay_tunnel.spawned === false
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        data: {
          session_id: "rssh_mock_1",
          device_id: "dev_training",
          ssh_port: 22,
          ticket: "mock_ticket",
          lan_ips: [],
          relay: { sni: "catremote-v1.internal", nodes: [] },
          relay_tunnel: { spawned: false, reason: "no_pinned_relay_node" },
        },
      }),
  });
  await assert.rejects(
    () =>
      runSshProxyStream({
        baseUrl: "http://127.0.0.1:19800",
        authToken: "tok-123",
        deviceId: "dev_training",
        transport: "relay",
        input: new PassThrough(),
        output: new PassThrough(),
        stderr: new PassThrough(),
        fetchImpl: mockFetch,
      }),
    (err) => err?.code === "RELAY_TUNNEL_UNAVAILABLE"
  );
});
