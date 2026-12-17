import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  CloudNodeConnection,
  CloudPresenceTracker,
  CloudRelayPool,
  CatLinkRpcClient,
  CATLINK_OWNER_ENTITY,
  encryptFileToCbinV1,
  extractRpcEntities,
  getMachineRpcEntity,
  startCatLinkBridge,
  signClusterManifest,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function findRelayServerBinary() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(REPO_ROOT, "relay-server", "target", "release", `cat-relay-server${ext}`),
    path.join(REPO_ROOT, "relay-server", "target", "debug", `cat-relay-server${ext}`),
  ];
  return candidates;
}

async function resolveExistingRelayBinary() {
  if (process.env.CAT_RELAY_SERVER_BIN) {
    try {
      await fs.access(process.env.CAT_RELAY_SERVER_BIN);
      return process.env.CAT_RELAY_SERVER_BIN;
    } catch {}
  }
  const existing = [];
  for (const p of findRelayServerBinary()) {
    try {
      const st = await fs.stat(p);
      existing.push({ path: p, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (existing.length === 0) return null;
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return existing[0].path;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, { timeoutMs = 8_000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function spawnRelayNode(binPath, { nodeId, dataDir, clusterSecret }) {
  const port = await getFreePort();
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id",
      nodeId,
      "--listen",
      `127.0.0.1:${port}`,
      "--public-endpoint",
      `127.0.0.1:${port}:high_bw`,
      "--data-dir",
      dataDir,
      "--cluster-secret",
      clusterSecret,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  const listening = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`cat-relay-server ${nodeId} failed to start: ${stderrBuf}`));
    }, 10_000);
    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line.trim());
          if (parsed.event === "listening") {
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {}
      }
    });
    proc.stderr.on("data", (c) => {
      stderrBuf += c.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`cat-relay-server ${nodeId} exited early (${code}): ${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (proc.exitCode !== null) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve();
      }, 2_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      try { proc.kill("SIGTERM"); } catch { resolve(); }
    });
  };

  return {
    nodeId,
    port,
    certSha256: listening.cert_sha256,
    proc,
    stop,
  };
}

function openRawWsClient(baseUrl, authToken) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const sock = net.connect(Number(u.port), u.hostname);
    const key = crypto.randomBytes(16).toString("base64");
    const events = [];
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const parseFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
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
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        const payload = buf.subarray(off + maskLen, off + maskLen + len);
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 0x1) {
          try {
            events.push(JSON.parse(payload.toString("utf8")));
          } catch {}
        }
      }
    };

    sock.once("error", reject);
    sock.once("connect", () => {
      sock.write(
        `GET /api/v1/ws HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Authorization: Bearer ${authToken}\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString("utf8");
        if (!head.includes("101 Switching Protocols")) {
          reject(new Error(`WS upgrade failed: ${head}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        parseFrames();
        resolve({
          events,
          close: () => {
            try { sock.destroy(); } catch {}
          },
        });
        return;
      }
      parseFrames();
    });
  });
}

test("CloudPresenceTracker: multi-cloud union suppresses single-cloud flap, filters non-RPC mobile peers, and preserves local machine", () => {
  assert.deepEqual(
    extractRpcEntities(["P_owner", "L_catlink_rpc:development", "L_catlink_rpc", "M_dev", "L_catlink_rpc:development"]),
    ["L_catlink_rpc", "L_catlink_rpc:development"]
  );

  const tracker = new CloudPresenceTracker({
    selfPeerId: "P_development_catlink_bridge",
    selfMachineId: "development",
    selfRole: "machine",
    selfSubscribedEntities: ["P_owner", "L_catlink_rpc", "L_catlink_rpc:development"],
  });

  // Initial local snapshot always includes self machine even before any cloud connects
  let snap = tracker.getSnapshot();
  assert.deepEqual(snap.online_machines, ["development"]);
  assert.equal(snap.online_peers.length, 1);
  assert.deepEqual(snap.online_peers[0].rpc_entities, ["L_catlink_rpc", "L_catlink_rpc:development"]);

  // Cloud A seeds training + mobile phone (empty rpc_entities) + cloud_peer (must be ignored)
  const ev1 = tracker.seedNode("aliyun-hz-1", [
    {
      peer_id: "P_development_catlink_bridge",
      machine_id: "development",
      role: "machine",
      rpc_entities: ["L_catlink_rpc", "L_catlink_rpc:development"],
    },
    {
      peer_id: "P_training_catlink_bridge",
      machine_id: "training",
      role: "machine",
      rpc_entities: ["L_catlink_rpc:training"],
    },
    {
      peer_id: "P_mobile_redmagic",
      machine_id: "redmagic",
      role: "mobile",
      rpc_entities: [],
    },
    {
      peer_id: "C_aliyun-sh-1",
      machine_id: "aliyun-sh-1",
      role: "cloud_peer",
      rpc_entities: ["L_catlink_rpc"],
    },
  ]);
  assert.equal(ev1.length, 1);
  assert.equal(ev1[0].machine_id, "training");
  assert.equal(ev1[0].online, true);
  assert.deepEqual(ev1[0].online_machines, ["development", "training"]);

  // Cloud B seeds same training -> zero duplicate machine_presence events
  const ev2 = tracker.seedNode("aliyun-sh-1", [
    {
      peer_id: "P_training_catlink_bridge",
      machine_id: "training",
      role: "machine",
      rpc_entities: ["L_catlink_rpc:training"],
    },
  ]);
  assert.equal(ev2.length, 0);

  // Explicit empty rpc_entities: [] from v3.1 server (e.g. 0x52 removed all RPC subs) MUST evict machine!
  const evClearRpc = tracker.applyPresence("aliyun-hz-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: true,
    role: "machine",
    rpc_entities: [],
    observed_at_ms: Date.now(),
  });
  // Cloud B still holds training -> zero false offline
  assert.equal(evClearRpc.length, 0);
  // Now Cloud B also clears training's rpc_entities -> training evicted immediately!
  const evClearRpcB = tracker.applyPresence("aliyun-sh-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: true,
    role: "machine",
    rpc_entities: [],
    observed_at_ms: Date.now(),
  });
  assert.equal(evClearRpcB.length, 1);
  assert.equal(evClearRpcB[0].machine_id, "training");
  assert.equal(evClearRpcB[0].online, false);
  // Restore training on both clouds for subsequent assertions
  tracker.applyPresence("aliyun-hz-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: true,
    role: "machine",
    rpc_entities: ["L_catlink_rpc:training"],
    observed_at_ms: Date.now(),
  });
  tracker.applyPresence("aliyun-sh-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: true,
    role: "machine",
    rpc_entities: ["L_catlink_rpc:training"],
    observed_at_ms: Date.now(),
  });

  // Single-cloud flap: Cloud A disconnects OR reports training offline -> Cloud B still sees training -> ZERO false offline!
  const evFlap1 = tracker.applyPresence("aliyun-hz-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: false,
    role: "machine",
    rpc_entities: ["L_catlink_rpc:training"],
    observed_at_ms: Date.now(),
  });
  assert.equal(evFlap1.length, 0);
  assert.deepEqual(tracker.getSnapshot().online_machines, ["development", "training"]);

  const evFlap2 = tracker.clearNode("aliyun-hz-1");
  assert.equal(evFlap2.length, 0);
  assert.deepEqual(tracker.getSnapshot().online_machines, ["development", "training"]);

  // Cloud B reports training offline -> now truly offline across all clouds -> single offline event!
  const evOff = tracker.applyPresence("aliyun-sh-1", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: false,
    role: "machine",
    rpc_entities: ["L_catlink_rpc:training"],
    observed_at_ms: Date.now(),
  });
  assert.equal(evOff.length, 1);
  assert.equal(evOff[0].machine_id, "training");
  assert.equal(evOff[0].online, false);
  assert.deepEqual(evOff[0].online_machines, ["development"]);

  // Clear all clouds: self machine stays online for local clients
  assert.equal(tracker.clearAll().length, 0);
  assert.deepEqual(tracker.getSnapshot().online_machines, ["development"]);

  // Mixed rolling-upgrade window (Cloud A = v3.1, Cloud B = legacy v3.0 omitting rpc_entities):
  // Cloud A sees training with full rpc_entities; Cloud B sends legacy 0x08 without rpc_entities;
  // then Cloud A drops -> training MUST remain online via Cloud B, while external friend u_friend:dev is NEVER treated as RPC machine!
  const mixedTracker = new CloudPresenceTracker({
    selfPeerId: "P_development_catlink_bridge",
    selfMachineId: "development",
    selfRole: "machine",
    selfSubscribedEntities: ["L_catlink_rpc", "L_catlink_rpc:development"],
  });
  mixedTracker.seedNode("cloud-v31", [
    {
      peer_id: "P_training_catlink_bridge",
      machine_id: "training",
      role: "machine",
      rpc_entities: ["L_catlink_rpc:training"],
    },
  ]);
  // Legacy v3.0 server omits rpc_entities in 0x08
  mixedTracker.applyPresence("cloud-v30", {
    peer_id: "P_training_catlink_bridge",
    machine_id: "training",
    online: true,
    observed_at_ms: Date.now(),
  });
  // External social friend 0x08 (also omits rpc_entities) MUST NEVER enter online_machines!
  mixedTracker.applyPresence("cloud-v30", {
    peer_id: "u_deadbeef1234567890ab:d_phone",
    machine_id: "android",
    online: true,
    observed_at_ms: Date.now(),
  });
  // Drop v3.1 cloud -> Cloud B (v3.0) inherited training's rpc_entities -> ZERO false offline!
  const evMixedFlap = mixedTracker.clearNode("cloud-v31");
  assert.equal(evMixedFlap.length, 0);
  assert.deepEqual(mixedTracker.getSnapshot().online_machines, ["development", "training"]);
});

test("v3.1.0 E2E: dual-cloud 0x03 AUTH_OK.online_peers, 0x08 reconnect-overlap guard, WS machine_presence, and training failover for owner:transfer + /read", async (t) => {
  const binPath = await resolveExistingRelayBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v31-failover-"));
  const clusterSecret = crypto.randomBytes(32).toString("hex");
  const authToken = crypto.randomBytes(24).toString("hex");
  const sharedOwnerSocialSeedHex = crypto.randomBytes(32).toString("hex");
  const nodes = [];
  let devBridge = null;
  let trainBridge = null;
  let mobilePool = null;
  let mobileRpc = null;
  let dupConn = null;
  let wsDev = null;

  try {
    const cloudA = await spawnRelayNode(binPath, {
      nodeId: "cloud-a",
      dataDir: path.join(tmpDir, "cloud-a"),
      clusterSecret,
    });
    nodes.push(cloudA);
    const cloudB = await spawnRelayNode(binPath, {
      nodeId: "cloud-b",
      dataDir: path.join(tmpDir, "cloud-b"),
      clusterSecret,
    });
    nodes.push(cloudB);

    const manifest = signClusterManifest(clusterSecret, {
      epoch: 10,
      updated_at_ms: Date.now(),
      nodes: [
        {
          node_id: "cloud-a",
          endpoints: [{ host: "127.0.0.1", port: cloudA.port, high_bandwidth: true }],
          cert_sha256: cloudA.certSha256,
          state: "ACTIVE",
          priority: 100,
        },
        {
          node_id: "cloud-b",
          endpoints: [{ host: "127.0.0.1", port: cloudB.port, high_bandwidth: true }],
          cert_sha256: cloudB.certSha256,
          state: "ACTIVE",
          priority: 110,
        },
      ],
      entities: {},
      tombstones: [],
    });

    const cloudConfig = {
      cluster_secret: clusterSecret,
      manifest,
    };

    // 1. Start Dev (rpc_primary=true) + Training (rpc_primary=false) Bridges on dual real clouds
    devBridge = await startCatLinkBridge({
      machine_id: "development",
      rpc_primary: true,
      auth_token: authToken,
      listen_host: "127.0.0.1",
      listen_port: 0,
      lan_tls: { enabled: false },
      social_master_seed_hex: sharedOwnerSocialSeedHex,
      work_dir: path.join(tmpDir, "dev-work"),
      cloud_config: cloudConfig,
      startup_cloud_wait_ms: 4000,
    });

    trainBridge = await startCatLinkBridge({
      machine_id: "training",
      rpc_primary: false,
      auth_token: authToken,
      listen_host: "127.0.0.1",
      listen_port: 0,
      lan_tls: { enabled: false },
      social_master_seed_hex: sharedOwnerSocialSeedHex,
      work_dir: path.join(tmpDir, "train-work"),
      cloud_config: cloudConfig,
      startup_cloud_wait_ms: 4000,
    });

    // Verify CORS preflight exposes sticky-routing headers & normal responses include X-CatLink-Handled-Machine/Peer
    const corsRes = await fetch(`${devBridge.gateway.baseUrl}/api/v1/status`, {
      method: "OPTIONS",
      headers: { Origin: "http://tauri.localhost" },
    });
    assert.equal(corsRes.status, 204);
    assert.match(String(corsRes.headers.get("access-control-allow-headers") || ""), /X-CatLink-Target-Machine/i);
    assert.match(String(corsRes.headers.get("access-control-expose-headers") || ""), /X-CatLink-Handled-Machine/i);
    assert.match(String(corsRes.headers.get("access-control-expose-headers") || ""), /X-CatLink-Handled-Peer/i);
    assert.equal(corsRes.headers.get("x-catlink-handled-machine"), "development");

    // Wait for Dev Bridge GET /api/v1/status to report BOTH online_machines across dual clouds
    await waitFor(
      async () => {
        const st = await (
          await fetch(`${devBridge.gateway.baseUrl}/api/v1/status`, {
            headers: { Authorization: `Bearer ${authToken}` },
          })
        ).json();
        return (
          Array.isArray(st.data?.online_machines) &&
          st.data.online_machines.includes("development") &&
          st.data.online_machines.includes("training")
        );
      },
      { label: "dev /status reports both development & training online" }
    );

    // Connect raw WS to Dev Bridge and verify hello carries online_machines + online_peers
    wsDev = await openRawWsClient(devBridge.gateway.baseUrl, authToken);
    await waitFor(() => wsDev.events.some((e) => e.type === "hello"), { label: "ws hello frame" });
    const helloEv = wsDev.events.find((e) => e.type === "hello");
    assert.deepEqual(helloEv.data.online_machines, ["development", "training"]);
    assert.ok(
      helloEv.data.online_peers.some(
        (p) =>
          p.machine_id === "development" &&
          p.rpc_entities.includes("L_catlink_rpc") &&
          p.rpc_entities.includes("L_catlink_rpc:development")
      )
    );
    assert.ok(
      helloEv.data.online_peers.some(
        (p) =>
          p.machine_id === "training" &&
          !p.rpc_entities.includes("L_catlink_rpc") &&
          p.rpc_entities.includes("L_catlink_rpc:training")
      )
    );

    // 2. Cold-start Mobile 5G client connects AFTER both Bridges are already online:
    //    MUST immediately discover BOTH Bridges from 0x03 AUTH_OK.online_peers with 0ms polling!
    const mobilePresenceEvents = [];
    mobilePool = new CloudRelayPool({
      clusterSecret,
      peerId: "P_mobile_v31_test",
      machineId: "redmagic",
      role: "owner_app",
      subscribedEntities: [CATLINK_OWNER_ENTITY, "L_catlink_rpc_reply_mobile"],
      initialManifest: manifest,
      autoRangeSync: false,
    });
    mobilePool.on("peer_presence", (p) => mobilePresenceEvents.push(p));
    const startRes = await mobilePool.start({ waitForAll: true, timeoutMs: 6_000 });
    assert.equal(startRes.connectedNodes.length, 2, "mobilePool must connect to both clouds");

    const mobileSnap = mobilePool.getOnlinePresenceSnapshot();
    assert.deepEqual(mobileSnap.online_machines, ["development", "training"]);
    const devEntry = mobileSnap.online_peers.find((p) => p.machine_id === "development");
    const trainEntry = mobileSnap.online_peers.find((p) => p.machine_id === "training");
    assert.ok(devEntry && devEntry.peer_id === "P_development_catlink_bridge");
    assert.ok(trainEntry && trainEntry.peer_id === "P_training_catlink_bridge");

    // 3. Reconnect-overlap guard: open a 2nd socket with the SAME peer_id as training on cloud-a,
    //    then close ONLY that 2nd socket -> cloud-a MUST NOT emit a false online:false for training!
    dupConn = new CloudNodeConnection({
      nodeId: "cloud-a",
      host: "127.0.0.1",
      port: cloudA.port,
      expectedCertSha256: cloudA.certSha256,
      clusterSecret,
      peerId: "P_training_catlink_bridge",
      machineId: "training",
      role: "machine",
      subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("training")],
      autoRangeSync: false,
    });
    const dupAuthOk = await dupConn.connect({ deferAutoRangeSync: true });
    assert.equal(dupAuthOk.ok, true);
    assert.ok(Array.isArray(dupAuthOk.online_peers) && dupAuthOk.online_peers.length >= 2);
    const offlineBeforeDupClose = mobilePresenceEvents.filter(
      (e) => e.nodeId === "cloud-a" && e.peer_id === "P_training_catlink_bridge" && e.online === false
    ).length;
    await dupConn.close();
    dupConn = null;
    await new Promise((r) => setTimeout(r, 250));
    const offlineAfterDupClose = mobilePresenceEvents.filter(
      (e) => e.nodeId === "cloud-a" && e.peer_id === "P_training_catlink_bridge" && e.online === false
    ).length;
    assert.equal(
      offlineAfterDupClose,
      offlineBeforeDupClose,
      "Closing an overlapping socket of the same peer_id MUST NOT emit false online:false"
    );

    // 4. Live single-cloud failure: stop cloud-a while cloud-b stays healthy -> ZERO false offline on Dev WS or Mobile!
    const trainOffCountBeforeCloudStop = wsDev.events.filter(
      (e) => e.type === "machine_presence" && e.data?.machine_id === "training" && e.data?.online === false
    ).length;
    await cloudA.stop();
    await new Promise((r) => setTimeout(r, 400));
    const trainOffCountAfterCloudStop = wsDev.events.filter(
      (e) => e.type === "machine_presence" && e.data?.machine_id === "training" && e.data?.online === false
    ).length;
    assert.equal(
      trainOffCountAfterCloudStop,
      trainOffCountBeforeCloudStop,
      "Single-cloud outage MUST NOT emit false machine_presence offline while cloud-b is still connected"
    );
    assert.deepEqual(mobilePool.getOnlinePresenceSnapshot().online_machines, ["development", "training"]);

    // 5. Simulate owner shutting down Dev PC while Training PC stays online!
    //    - Mobile receives 0x08(online:false) for development with role + rpc_entities
    //    - Mobile's cross-cloud tracker flips development offline and keeps training online
    //    - Mobile fails over File Transfer Assistant text + sticky encrypted attachment bundle + /read RPC to L_catlink_rpc:training!
    await wsDev.close();
    wsDev = null;
    await devBridge.close();
    devBridge = null;

    await waitFor(
      () => !mobilePool.getOnlinePresenceSnapshot().online_machines.includes("development"),
      { label: "mobile sees development offline across remaining clouds" }
    );
    assert.deepEqual(mobilePool.getOnlinePresenceSnapshot().online_machines, ["training"]);
    const devOffEv = mobilePresenceEvents.find(
      (e) => e.peer_id === "P_development_catlink_bridge" && e.online === false
    );
    assert.ok(devOffEv, "mobile must receive 0x08 offline for development");
    assert.equal(devOffEv.role, "machine");
    assert.ok(Array.isArray(devOffEv.rpc_entities) && devOffEv.rpc_entities.includes("L_catlink_rpc"));

    // Mobile fails over RPC directly to training (L_catlink_rpc:training)
    mobileRpc = new CatLinkRpcClient({
      pool: mobilePool,
      authToken,
      rpcEntity: getMachineRpcEntity("training"),
      timeoutMs: 8_000,
    });
    mobileRpc.start();

    // 5a. Sticky attachment failover: upload CBIN-V1 bundle with expected_receivers=[trainEntry.peer_id] -> import-bundle on training -> POST /messages with file_ids
    const plainFilePath = path.join(tmpDir, "road-photo.txt");
    const cbinPath = path.join(tmpDir, "road-photo.cbin1");
    await fs.writeFile(plainFilePath, "ON_THE_ROAD_TRANSFER_ATTACHMENT_BYTES", "utf8");
    const bundleId = `bnd_v31_${crypto.randomBytes(6).toString("hex")}`;
    const encMeta = await encryptFileToCbinV1({
      inputPath: plainFilePath,
      outputPath: cbinPath,
      clusterSecret,
      entity: CATLINK_OWNER_ENTITY,
      bundleId,
    });
    const upRes = await mobilePool.uploadBundle({
      bundleId,
      bundlePath: cbinPath,
      targetEntity: CATLINK_OWNER_ENTITY,
      expectedReceivers: [trainEntry.peer_id],
      preferredNodeId: "cloud-b",
    });
    assert.equal(upRes.node_id, "cloud-b");

    const impRes = await mobileRpc.request({
      method: "POST",
      path: "/api/v1/files/import-bundle",
      body: {
        bundle_id: bundleId,
        node_id: "cloud-b",
        filename: "road-photo.txt",
        mime_type: "text/plain",
        plain_sha256: encMeta.plainSha256,
        scope: "transfer",
      },
    });
    assert.equal(impRes.status, 200, `Training failover import-bundle failed: ${JSON.stringify(impRes)}`);
    assert.equal(impRes.body?.data?.handled_machine, "training");
    assert.equal(impRes.body?.data?.handled_peer, "P_training_catlink_bridge");
    const failoverFileId = impRes.body?.data?.file_id;
    assert.ok(failoverFileId);

    const transferPost = await mobileRpc.request({
      method: "POST",
      path: "/api/v1/messages",
      body: {
        target_entity: "owner:transfer",
        body: "回家路上用训练机顶班发给文件传输助手！",
        file_ids: [failoverFileId],
        dedupe_key: "v31-failover-transfer-01",
      },
    });
    assert.equal(transferPost.status, 200, `Training failover transfer POST failed: ${JSON.stringify(transferPost)}`);
    const postedMsgId = transferPost.body?.data?.message?.msg_id ?? transferPost.body?.data?.msg_id;
    assert.ok(postedMsgId, `Expected posted msg_id: ${JSON.stringify(transferPost.body)}`);

    // 5b. Secondary /read anti-poisoning: passing Dev's huge read_cursor_seq (999999) + source_machine="development" + anchor
    //     MUST resolve to Training's own small local_cursor_seq instead of poisoning Training's pref table!
    const readRes = await mobileRpc.request({
      method: "POST",
      path: "/api/v1/conversations/owner%3Atransfer/read",
      body: {
        source_machine: "development",
        read_cursor_seq: 999_999,
        read_msg_id: postedMsgId,
        read_until_ts_ms: Date.now() + 1_000,
      },
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body?.ok, true);
    assert.ok(
      Number(readRes.body?.data?.read_cursor_seq) > 0 && Number(readRes.body?.data?.read_cursor_seq) < 10_000,
      `Cross-machine /read MUST NOT poison training read_cursor_seq with 999999: got ${JSON.stringify(readRes.body?.data)}`
    );

    // 6. Dev PC boots back up -> Training WS receives live `machine_presence(online:true)` for development
    //    AND Dev PC converges the failover transfer message via RangeSync!
    const wsTrain = await openRawWsClient(trainBridge.gateway.baseUrl, authToken);
    try {
      await waitFor(() => wsTrain.events.some((e) => e.type === "hello"), { label: "train ws hello" });
      const trainHello = wsTrain.events.find((e) => e.type === "hello");
      assert.deepEqual(trainHello.data.online_machines, ["training"]);

      devBridge = await startCatLinkBridge({
        machine_id: "development",
        rpc_primary: true,
        auth_token: authToken,
        listen_host: "127.0.0.1",
        listen_port: 0,
        lan_tls: { enabled: false },
        social_master_seed_hex: sharedOwnerSocialSeedHex,
        work_dir: path.join(tmpDir, "dev-work"),
        cloud_config: cloudConfig,
        startup_cloud_wait_ms: 4000,
      });

      await waitFor(
        () =>
          wsTrain.events.some(
            (e) =>
              e.type === "machine_presence" &&
              e.data?.machine_id === "development" &&
              e.data?.online === true &&
              Array.isArray(e.data?.online_machines) &&
              e.data.online_machines.includes("development")
          ),
        { label: "training WS receives machine_presence(development, online:true)" }
      );

      // Dev PC RangeSync automatically converges the failover transfer message written while Dev was powered off!
      await waitFor(
        async () => {
          const r = await (
            await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages?entity=owner:transfer&limit=10`, {
              headers: { Authorization: `Bearer ${authToken}` },
            })
          ).json();
          return (r.data?.messages ?? []).some((m) => m.body === "回家路上用训练机顶班发给文件传输助手！");
        },
        { label: "dev PC converges failover owner:transfer message upon boot" }
      );
    } finally {
      wsTrain.close();
    }
  } finally {
    wsDev?.close();
    if (dupConn) await dupConn.close().catch(() => {});
    if (mobileRpc) mobileRpc.stop();
    if (mobilePool) await mobilePool.close().catch(() => {});
    if (devBridge) await devBridge.close().catch(() => {});
    if (trainBridge) await trainBridge.close().catch(() => {});
    for (const n of nodes) await n.stop().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
