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
  CATLINK_OP_ADB_AUTH_REQUEST,
  CATLINK_OP_ADB_REVOKED,
  CATLINK_OP_PHONE_DIAG_REQUEST,
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  RemoteTunnelClient,
  RemoteTunnelHost,
  computeSyncProofV2,
  getMachineRpcEntity,
  isAllowedRemoteRpcRoute,
  signClusterManifest,
} from "../src/index.mjs";
import { main as remoteCliMain } from "../src/catlink-remote-cli.mjs";

const CLUSTER_SECRET = "catlink-v110-batch3-cluster-secret-32b";
const AUTH_TOKEN = "catlink-v110-shared-owner-token-000001";
const RELAY_TICKET_SECRET = "catlink-v110-remote-ticket-secret-32b";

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

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 40, label = "condition" } = {}) {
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

async function tcpExchange(port, sendText, timeoutMs = 4_000) {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let out = "";
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      reject(new Error(`tcpExchange on :${port} timed out; out=${out}`));
    }, timeoutMs);
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.once("close", () => {
      if (!out.includes("\n")) {
        clearTimeout(timer);
        reject(new Error(`tcpExchange on :${port} closed without response`));
      }
    });
    sock.once("connect", () => sock.write(sendText));
    sock.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("\n")) {
        clearTimeout(timer);
        sock.end();
        resolve(out.trim());
      }
    });
  });
}

test("CatLink v1.10.0 (Batch 3) Real Dual-Binary E2E + R1 Adversarial Regression: multi-machine 5G/Wi-Fi routing, WS ticket isolation, loopback guard, phone diag anti-crosstalk & size cap, dual-port wireless ADB, AbortSignal cancel, timeout/expiry & CLI", async () => {
  const relayBin = await findExistingBinary("cat-relay-server", "CAT_RELAY_SERVER_BIN");
  const remoteRelayBin = await findExistingBinary("cat-remote-relay", "CAT_REMOTE_RELAY_BIN");
  assert.ok(relayBin, "cat-relay-server binary must exist");
  assert.ok(remoteRelayBin, "cat-remote-relay binary must exist");

  // 1. Verify 5G RPC route allowlist & security exclusions (A-P0-3: POST /api/v1/adb/request MUST be forbidden on 5G!)
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/adb/request"), false, "5G RPC MUST forbid /api/v1/adb/request");
  for (const [m, p] of [
    ["POST", "/api/v1/phone/diagnostics/request"],
    ["GET", "/api/v1/phone/diagnostics/latest"],
    ["POST", "/api/v1/adb/respond"],
    ["POST", "/api/v1/adb/revoke"],
    ["GET", "/api/v1/adb/sessions"],
  ]) {
    assert.equal(isAllowedRemoteRpcRoute(m, p), true, `5G allowlist must permit ${m} ${p}`);
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v110-batch3-e2e-"));

  // Simulated phone loopback adbd (connect port), Android 11+ pairing daemon (pair port), and forbidden port
  const mockAdbdConnect = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      if (!sock.destroyed) sock.write(`ADBD_CONNECT_ACK:${chunk.toString("utf8").trim()}\n`);
    });
  });
  const mockAdbdPair = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      if (!sock.destroyed) sock.write(`ADBD_PAIR_ACK:${chunk.toString("utf8").trim()}\n`);
    });
  });
  const mockForbiddenPortSrv = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", () => {
      if (!sock.destroyed) sock.write("SHOULD_NEVER_REACH\n");
    });
  });
  await new Promise((r) => mockAdbdConnect.listen(0, "127.0.0.1", r));
  await new Promise((r) => mockAdbdPair.listen(0, "127.0.0.1", r));
  await new Promise((r) => mockForbiddenPortSrv.listen(0, "127.0.0.1", r));
  const mockConnectPort = mockAdbdConnect.address().port;
  const mockPairPort = mockAdbdPair.address().port;
  const mockForbiddenPort = mockForbiddenPortSrv.address().port;

  const relaySrv = await startRelayServerNode(relayBin, dir, "cloud-b3-1");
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
  const storePhone = new RelayRingStore({ dbPath: path.join(dir, "phone.sqlite") });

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
  const poolPhone = new CloudRelayPool({
    peerId: "P_owner_android_5g",
    machineId: "android-phone",
    role: "owner_app",
    clusterSecret: CLUSTER_SECRET,
    ringStore: storePhone,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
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
      remote_relay_certs: { [relaySrv.nodeId]: remoteRelaySrv.certSha256 },
      remote_relay_ports: { [relaySrv.nodeId]: remoteRelaySrv.port },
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
  const phoneRpcClient = new CatLinkRpcClient({
    pool: poolPhone,
    authToken: AUTH_TOKEN,
    rpcEntity: CATLINK_RPC_ENTITY,
  });

  const phoneInboundFrames = [];
  const desktopWsEvents = [];
  const activePhoneHosts = [];
  let desktopWs = null;

  try {
    await poolDev.start();
    await poolTrain.start();
    await poolPhone.start();
    await waitFor(
      () =>
        poolDev.getAuthenticatedNodeIds().length > 0 &&
        poolTrain.getAuthenticatedNodeIds().length > 0 &&
        poolPhone.getAuthenticatedNodeIds().length > 0,
      { label: "dev, training, and 5G phone pools ready" }
    );
    await gwDev.start();
    await gwTrain.start();
    rpcDev.start();
    rpcTrain.start();
    await gwDev.peerSync.start();
    await gwTrain.peerSync.start();
    await waitFor(
      () => Boolean(gwDev.peerSync.getRemotePeer("training")) && Boolean(gwTrain.peerSync.getRemotePeer("development")),
      { label: "dev and training discover each other via PeerSync" }
    );

    // Connect a desktop WS client on dev local_http to verify hostTicket NEVER leaks to desktop WS!
    desktopWs = new WebSocket(`${gwDev.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    await new Promise((resolve, reject) => {
      desktopWs.addEventListener("open", resolve, { once: true });
      desktopWs.addEventListener("error", reject, { once: true });
    });
    desktopWs.addEventListener("message", (ev) => {
      try { desktopWsEvents.push(JSON.parse(String(ev.data))); } catch {}
    });

    poolPhone.on("message", (record) => {
      if (record?.payload?.op) {
        phoneInboundFrames.push(record.payload);
      }
    });

    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 2. Security guardrails: phone 5G client MUST get 403 on /adb/request and /phone/diagnostics/*
    const phoneForbiddenAdb = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/request",
      body: { purpose: "should fail on 5g" },
    });
    assert.equal(phoneForbiddenAdb.status, 403);
    const phoneForbiddenDiagReq = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/phone/diagnostics/request",
      body: { dns_hosts: ["example.com"] },
    });
    assert.equal(phoneForbiddenDiagReq.status, 403);
    const phoneForbiddenDiagLatest = await phoneRpcClient.request({
      method: "GET",
      path: "/api/v1/phone/diagnostics/latest",
    });
    assert.equal(phoneForbiddenDiagLatest.status, 403);

    // 3. Phone read-only diagnostic probe: cross-machine from training (proxied to primary dev!),
    //    anti-crosstalk against unrelated client-logs, prototype pollution check & 512KiB response cap!
    // (a) Prototype pollution rejection
    const protoPollute = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/diagnostics/client-logs",
      body: JSON.parse('{"device_id":"p1","platform":"android","probe":{"__proto__":{"polluted":true}}}'),
    });
    assert.equal(protoPollute.status, 400);

    // (b) Training secondary bridge triggers phone_diag with wait_timeout_ms -> proxied to dev primary!
    const diagReqPromise = fetch(`${gwTrain.baseUrl}/api/v1/phone/diagnostics/request`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dns_hosts: ["example.com", "github.com"],
        wait_timeout_ms: 8_000,
      }),
    }).then((r) => r.json());

    const diagFrame = await waitFor(
      () => phoneInboundFrames.find((f) => f.op === CATLINK_OP_PHONE_DIAG_REQUEST),
      { label: "phone receives catlink_phone_diag_request from training via primary" }
    );
    const diagMeta = diagFrame.meta;
    const expectedDiagProof = computeSyncProofV2(
      AUTH_TOKEN,
      CATLINK_OP_PHONE_DIAG_REQUEST,
      "phone_diag",
      diagMeta.request_id,
      {
        from_machine: diagMeta.from_machine,
        dns_hosts: diagMeta.dns_hosts,
        requested_at_ms: diagMeta.requested_at_ms,
      }
    );
    assert.equal(diagMeta.sync_proof_v2, expectedDiagProof);
    assert.equal(diagMeta.from_machine, "training");

    // Anti-crosstalk: upload an UNRELATED client-log WITHOUT request_id/probe first -> MUST NOT wake phone_diag waiter!
    await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/diagnostics/client-logs",
      body: {
        device_id: "desktop-other",
        platform: "windows",
        app_version: "0.5.4",
        reason: "manual",
        logs: ["unrelated noise log"],
      },
    });
    await new Promise((r) => setTimeout(r, 120));

    // Now phone uploads real structured probe with matching request_id (and huge 350KiB logs to test response cap!)
    const bigLogChunk = "X".repeat(300_000);
    const uploadRes = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/diagnostics/client-logs",
      body: {
        device_id: "phone-test-5g",
        platform: "android",
        app_version: "0.5.5",
        reason: "phone_diag",
        request_id: diagMeta.request_id,
        probe: {
          network_type: "5G",
          vpn_active: false,
          cloud_rtts_ms: { "cloud-b3-1": 19 },
        },
        logs: [bigLogChunk],
      },
    });
    assert.equal(uploadRes.status, 200);

    const diagWaitRes = await diagReqPromise;
    assert.equal(diagWaitRes.ok, true);
    assert.equal(diagWaitRes.data.timed_out, false);
    assert.equal(diagWaitRes.data.reports.length, 1);
    assert.equal(diagWaitRes.data.reports[0].probe.network_type, "5G");
    assert.equal(diagWaitRes.data.reports[0].file_path, undefined, "cross-machine response must NOT leak server file_path");

    // Training fetches latest probe via transparent proxy to dev; default response omits 300KB logs!
    const latestDiag = await (
      await fetch(`${gwTrain.baseUrl}/api/v1/phone/diagnostics/latest?request_id=${encodeURIComponent(diagMeta.request_id)}`, {
        headers,
      })
    ).json();
    assert.equal(latestDiag.ok, true);
    assert.equal(latestDiag.data.latest.probe.cloud_rtts_ms["cloud-b3-1"], 19);
    assert.equal(latestDiag.data.latest.logs, undefined, "default latest probe response must omit full logs");
    assert.equal(latestDiag.data.latest.logs_count, 1);

    // 4. Multi-machine Cross-Cloud :443 Wireless ADB:
    //    Training initiates /adb/request -> Dev records remote route -> Phone approves via 5G to Dev ->
    //    Dev transparently proxies respond to Training -> Training binds 127.0.0.1:<local_port> -> Real TCP through relay!
    //    AND Phone revokes via 5G to Dev -> Training immediately tears down local_port!
    const trainReq = await (
      await fetch(`${gwTrain.baseUrl}/api/v1/adb/request`, {
        method: "POST",
        headers,
        body: JSON.stringify({ purpose: "training cross-machine adb rescue", mode: "connect", duration_sec: 600 }),
      })
    ).json();
    assert.equal(trainReq.ok, true);
    assert.equal(trainReq.data.ticket, undefined, "HTTP response must NEVER expose ticket");
    const trainSid = trainReq.data.session_id;

    const trainFrame = await waitFor(
      () => phoneInboundFrames.find((f) => f.op === CATLINK_OP_ADB_AUTH_REQUEST && f.meta?.session_id === trainSid),
      { label: "phone receives training adb_auth_request" }
    );
    // Verify BOTH sync_proof_v2 and sync_proof_v3!
    const expectedTrainV2 = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_AUTH_REQUEST, "adb", trainSid, {
      requester_machine: trainFrame.meta.requester_machine,
      purpose: trainFrame.meta.purpose,
      mode: trainFrame.meta.mode,
      duration_sec: trainFrame.meta.duration_sec,
      requested_at_ms: trainFrame.meta.requested_at_ms,
    });
    assert.equal(trainFrame.meta.sync_proof_v2, expectedTrainV2);
    const expectedTrainV3 = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_AUTH_REQUEST, "adb", trainSid, {
      requester_machine: trainFrame.meta.requester_machine,
      purpose: trainFrame.meta.purpose,
      mode: trainFrame.meta.mode,
      duration_sec: trainFrame.meta.duration_sec,
      requested_at_ms: trainFrame.meta.requested_at_ms,
      expires_at_ms: trainFrame.meta.expires_at_ms,
      ticket_sha256: crypto.createHash("sha256").update(trainFrame.meta.ticket).digest("hex"),
      relay: trainFrame.meta.relay,
    });
    assert.equal(trainFrame.meta.sync_proof_v3, expectedTrainV3, "sync_proof_v3 must bind ticket_sha256 & relay");

    // Verify desktop local_http WS NEVER received hostTicket / adb_auth_request (A-P0-2)
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(
      desktopWsEvents.some((e) => e?.type === "adb_auth_request" || JSON.stringify(e).includes(trainFrame.meta.ticket)),
      false,
      "local_http desktop WS must NEVER receive hostTicket"
    );

    const relayNode = trainFrame.meta.relay.nodes[0];
    // Parameter validation negatives (before approving!)
    const badPrivPort = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: { session_id: trainSid, decision: "approved", adb_port: 80 },
    });
    assert.equal(badPrivPort.status, 400, "privileged port < 1024 must be rejected");
    const badPairOnConnect = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: { session_id: trainSid, decision: "approved", adb_port: mockConnectPort, adb_pair_port: mockPairPort },
    });
    assert.equal(badPairOnConnect.status, 400, "connect mode must reject adb_pair_port");
    const badRelayNode = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: { session_id: trainSid, decision: "approved", adb_port: mockConnectPort, relay_node_id: "unknown-node" },
    });
    assert.equal(badRelayNode.status, 400, "unknown relay_node_id must return 400");
    const expiredTs = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: { session_id: trainSid, decision: "approved", adb_port: mockConnectPort, expires_at_ms: Date.now() - 5000 },
    });
    assert.equal(expiredTs.status, 410, "already-expired expires_at_ms must return 410");

    // Now phone approves training's session via 5G RPC -> Dev primary proxies to Training!
    const phoneHost1 = new RemoteTunnelHost({
      host: relayNode.host,
      port: relayNode.port,
      sni: relayNode.sni,
      certSha256: relayNode.cert_sha256,
      ticket: trainFrame.meta.ticket,
      allowedTcpPorts: [mockConnectPort],
      allowedUdpPorts: [],
    });
    activePhoneHosts.push(phoneHost1);
    const phoneHost1Start = phoneHost1.start();
    const approveViaDev = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: {
        session_id: trainSid,
        decision: "approved",
        adb_port: mockConnectPort,
        relay_node_id: relayNode.node_id,
      },
    });
    assert.equal(approveViaDev.status, 200);
    await phoneHost1Start;
    assert.equal(approveViaDev.body.data.status, "active");
    const trainLocalPort = approveViaDev.body.data.local_port;
    assert.equal(await tcpExchange(trainLocalPort, "CNXN_TRAINING_CROSS_MACHINE\n"), "ADBD_CONNECT_ACK:CNXN_TRAINING_CROSS_MACHINE");

    // Phone taps Disconnect over 5G -> Dev proxies revoke to Training -> local port IMMEDIATELY closes!
    const phoneRevoke = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/revoke",
      body: { session_id: trainSid, reason: "phone_user_disconnected" },
    });
    assert.equal(phoneRevoke.status, 200);
    assert.equal(phoneRevoke.body.data.revoked_count, 1);
    await assert.rejects(() => tcpExchange(trainLocalPort, "AFTER_REVOKE\n", 1_500), "revoked ADB port must refuse connections");
    phoneHost1.close();

    // 5. Dual-port Pair + Connect over ONE CRMT1 tunnel + forbidden port isolation check + computer-side revoke
    const pairReq = await (
      await fetch(`${gwDev.baseUrl}/api/v1/adb/request`, {
        method: "POST",
        headers,
        body: JSON.stringify({ purpose: "dual-port pair+connect", mode: "pair", duration_sec: 900 }),
      })
    ).json();
    const pairSid = pairReq.data.session_id;
    const pairFrame = await waitFor(
      () => phoneInboundFrames.find((f) => f.op === CATLINK_OP_ADB_AUTH_REQUEST && f.meta?.session_id === pairSid),
      { label: "phone receives dual-port pair auth frame" }
    );
    // Negative: pair mode missing adb_pair_port or same ports -> 400
    assert.equal(
      (await phoneRpcClient.request({ method: "POST", path: "/api/v1/adb/respond", body: { session_id: pairSid, decision: "approved", adb_port: mockConnectPort } })).status,
      400
    );
    assert.equal(
      (await phoneRpcClient.request({ method: "POST", path: "/api/v1/adb/respond", body: { session_id: pairSid, decision: "approved", adb_port: mockConnectPort, adb_pair_port: mockConnectPort } })).status,
      400
    );

    const phoneHost2 = new RemoteTunnelHost({
      host: relayNode.host,
      port: relayNode.port,
      sni: relayNode.sni,
      certSha256: relayNode.cert_sha256,
      ticket: pairFrame.meta.ticket,
      allowedTcpPorts: [mockConnectPort, mockPairPort],
      allowedUdpPorts: [],
    });
    activePhoneHosts.push(phoneHost2);
    const phoneHost2Start = phoneHost2.start();
    const pairApprove = await phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: {
        session_id: pairSid,
        decision: "approved",
        adb_port: mockConnectPort,
        adb_pair_port: mockPairPort,
        relay_node_id: relayNode.node_id,
      },
    });
    assert.equal(pairApprove.status, 200);
    await phoneHost2Start;
    const { local_port: lp2, pair_local_port: plp2 } = pairApprove.body.data;
    assert.equal(await tcpExchange(plp2, "PAIR_6DIGIT\n"), "ADBD_PAIR_ACK:PAIR_6DIGIT");
    assert.equal(await tcpExchange(lp2, "CONNECT_OK\n"), "ADBD_CONNECT_ACK:CONNECT_OK");

    // Verify phone-side RemoteTunnelHost rejects unauthorized port even if a rogue client probes it
    const rogueSid = `adb_rogue_${Date.now().toString(36)}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const rogueHostTicket = gwDev.remoteControl.signSessionTicket({ sid: rogueSid, role: "host", iat: nowSec, exp: nowSec + 60, mode: "adb" });
    const rogueClientTicket = gwDev.remoteControl.signSessionTicket({ sid: rogueSid, role: "client", iat: nowSec, exp: nowSec + 60, mode: "adb" });
    const rogueHost = new RemoteTunnelHost({
      host: relayNode.host, port: relayNode.port, sni: relayNode.sni, certSha256: relayNode.cert_sha256,
      ticket: rogueHostTicket, allowedTcpPorts: [mockConnectPort], allowedUdpPorts: [],
    });
    const rogueClient = new RemoteTunnelClient({
      host: relayNode.host, port: relayNode.port, sni: relayNode.sni, certSha256: relayNode.cert_sha256,
      ticket: rogueClientTicket, tcpMappings: [{ localPort: 0, targetPort: mockForbiddenPort }], udpMappings: [],
    });
    try {
      const [, rogueBound] = await Promise.all([rogueHost.start(), rogueClient.start()]);
      await assert.rejects(() => tcpExchange(rogueBound.boundTcp[mockForbiddenPort], "HIJACK\n", 1_500), "forbidden port MUST be rejected");
    } finally {
      rogueClient.close();
      rogueHost.close();
    }

    // 6. CLI guardrails: adb-revoke --session-id "" MUST error (not revoke pairSid!), phone-diag timeout -> 124, adb-request --wait timeout -> 124
    await assert.rejects(
      () => remoteCliMain(["--url", gwDev.baseUrl, "--token", AUTH_TOKEN, "adb-revoke", "--session-id", ""], { stdout: new PassThrough(), stderr: new PassThrough() }),
      "empty --session-id must throw instead of revoking all sessions"
    );
    assert.equal(gwDev.remoteAdb.activeSessionCount, 1, "active pair session must survive rejected empty --session-id");

    const diagTimeoutRc = await remoteCliMain(
      ["--url", gwDev.baseUrl, "--token", AUTH_TOKEN, "phone-diag", "--wait", "200", "--json"],
      { stdout: new PassThrough(), stderr: new PassThrough() }
    );
    assert.equal(diagTimeoutRc, 124, "timed-out phone-diag CLI must exit 124");

    const adbWaitTimeoutRc = await remoteCliMain(
      ["--url", gwDev.baseUrl, "--token", AUTH_TOKEN, "adb-request", "--purpose", "cli wait timeout", "--wait", "250", "--json"],
      { stdout: new PassThrough(), stderr: new PassThrough() }
    );
    assert.equal(adbWaitTimeoutRc, 124, "timed-out adb-request --wait CLI must exit 124");

    // 7. Mid-connect AbortSignal cancellation: start respond without phone host (would block 20s!), revoke immediately (< 800ms!)
    const midReq = await (
      await fetch(`${gwDev.baseUrl}/api/v1/adb/request`, {
        method: "POST",
        headers,
        body: JSON.stringify({ purpose: "abort mid-connect test", mode: "connect" }),
      })
    ).json();
    const midSid = midReq.data.session_id;
    const tAbort0 = Date.now();
    const respondHanging = phoneRpcClient.request({
      method: "POST",
      path: "/api/v1/adb/respond",
      body: { session_id: midSid, decision: "approved", adb_port: mockConnectPort, relay_node_id: relayNode.node_id },
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${gwDev.baseUrl}/api/v1/adb/revoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: midSid, reason: "abort_connecting" }),
    });
    const abortedResp = await respondHanging;
    const abortMs = Date.now() - tAbort0;
    assert.ok(abortMs < 3_000, `mid-connect revoke must abort immediately via AbortSignal (took ${abortMs}ms)`);
    assert.equal(abortedResp.status, 409);

    // Revoke remaining dev sessions & verify catlink_adb_revoked proof
    const revAll = await (
      await fetch(`${gwDev.baseUrl}/api/v1/adb/revoke`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "all_done" }),
      })
    ).json();
    assert.equal(revAll.ok, true);
    const revFrame = await waitFor(
      () => phoneInboundFrames.find((f) => f.op === CATLINK_OP_ADB_REVOKED && f.meta?.session_id === pairSid),
      { label: "phone receives catlink_adb_revoked for pair session" }
    );
    const expectedRevProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_ADB_REVOKED, "adb", pairSid, {
      reason: revFrame.meta.reason,
      revoked_at_ms: revFrame.meta.revoked_at_ms,
    });
    assert.equal(revFrame.meta.sync_proof_v2, expectedRevProof);
    phoneHost2.close();
    assert.equal(gwDev.remoteAdb.activeSessionCount, 0);

    // 8. Max active sessions cap (4 -> 5th returns 429 ADB_BUSY)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        (await fetch(`${gwDev.baseUrl}/api/v1/adb/request`, { method: "POST", headers, body: JSON.stringify({ purpose: `cap-${i}` }) })).status,
        200
      );
    }
    assert.equal(
      (await fetch(`${gwDev.baseUrl}/api/v1/adb/request`, { method: "POST", headers, body: JSON.stringify({ purpose: "cap-5" }) })).status,
      429
    );
    await fetch(`${gwDev.baseUrl}/api/v1/adb/revoke`, { method: "POST", headers, body: JSON.stringify({ notify_phone: false }) });
    assert.equal(gwDev.remoteAdb.activeSessionCount, 0);
  } finally {
    try { desktopWs?.close(); } catch {}
    for (const h of activePhoneHosts) {
      try { h.close(); } catch {}
    }
    try { phoneRpcClient.stop?.(); } catch {}
    rpcDev.stop();
    rpcTrain.stop();
    await gwDev.close().catch(() => {});
    await gwTrain.close().catch(() => {});
    await poolDev.close({ closeRingStore: true }).catch(() => {});
    await poolTrain.close({ closeRingStore: true }).catch(() => {});
    await poolPhone.close({ closeRingStore: true }).catch(() => {});
    await relaySrv.close().catch(() => {});
    await remoteRelaySrv.close().catch(() => {});
    await new Promise((r) => mockAdbdConnect.close(r));
    await new Promise((r) => mockAdbdPair.close(r));
    await new Promise((r) => mockForbiddenPortSrv.close(r));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.10.0 ADB approval timeout (410 ADB_SESSION_EXPIRED) & short active duration auto-revoke", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v110-adb-timeout-"));
  const store = new RelayRingStore({ dbPath: path.join(dir, "local.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_timeout",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: store,
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        {
          node_id: "cloud-t1",
          endpoints: [{ host: "127.0.0.1", port: 19999, high_bandwidth: true }],
          cert_sha256: "a".repeat(64),
          state: "ACTIVE",
          priority: 100,
          remote_relay: { port: 443, sni: "catremote-v1.internal", cert_sha256: "b".repeat(64) },
        },
      ],
      entities: {},
      tombstones: [],
    }),
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });
  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "gw"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteConfig: {
      remote_relay_secret: RELAY_TICKET_SECRET,
      remote_relay_certs: { "cloud-t1": "b".repeat(64) },
      adb_approval_timeout_ms: 150,
      rate_limit_disabled: true,
    },
  });
  try {
    await gw.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    const req = await (
      await fetch(`${gw.baseUrl}/api/v1/adb/request`, {
        method: "POST",
        headers,
        body: JSON.stringify({ purpose: "short timeout check" }),
      })
    ).json();
    assert.equal(req.ok, true);
    await new Promise((r) => setTimeout(r, 260));
    const lateResp = await fetch(`${gw.baseUrl}/api/v1/adb/respond`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: req.data.session_id, decision: "approved", adb_port: 5555 }),
    });
    assert.equal(lateResp.status, 410);
    const body = await lateResp.json();
    assert.equal(body.error_code, "ADB_SESSION_EXPIRED");
  } finally {
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("catlink-remote-cli adb-request prints Android 11+ 7-day key-expiry re-pair hint on human connect output without affecting pair or --json", async () => {
  const makeMockFetch = (sessionObj) => async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ ok: true, data: sessionObj });
    },
  });

  const captureOut = async (argv, sessionObj) => {
    const out = new PassThrough();
    const err = new PassThrough();
    const chunks = [];
    out.on("data", (c) => chunks.push(c));
    const rc = await remoteCliMain(argv, {
      stdout: out,
      stderr: err,
      fetchImpl: makeMockFetch(sessionObj),
    });
    return { rc, text: Buffer.concat(chunks).toString("utf8") };
  };

  // 1. connect mode human output includes 7-day expiry hint & exact adb-revoke command
  const connRes = await captureOut(
    ["--url", "http://127.0.0.1:19800", "--token", AUTH_TOKEN, "adb-request", "--purpose", "diag", "--mode", "connect"],
    {
      session_id: "adb_conn_demo_1",
      status: "active",
      mode: "connect",
      adb_connect_cmd: "adb connect 127.0.0.1:56131",
    }
  );
  assert.equal(connRes.rc, 0);
  assert.match(connRes.text, /connect:\s+adb connect 127\.0\.0\.1:56131/);
  assert.match(connRes.text, /hint:.*7 days unused.*adb-revoke --session-id adb_conn_demo_1.*--mode pair/);

  // 2. pair mode human output does NOT emit connect-mode expiry hint
  const pairRes = await captureOut(
    ["--url", "http://127.0.0.1:19800", "--token", AUTH_TOKEN, "adb-request", "--purpose", "repair", "--mode", "pair"],
    {
      session_id: "adb_pair_demo_1",
      status: "active",
      mode: "pair",
      adb_pair_cmd: "adb pair 127.0.0.1:56132",
      adb_connect_cmd: "adb connect 127.0.0.1:56133",
    }
  );
  assert.equal(pairRes.rc, 0);
  assert.match(pairRes.text, /pair:\s+adb pair 127\.0\.0\.1:56132/);
  assert.doesNotMatch(pairRes.text, /hint:/);

  // 3. --json output remains pure JSON untouched
  const jsonRes = await captureOut(
    ["--url", "http://127.0.0.1:19800", "--token", AUTH_TOKEN, "adb-request", "--purpose", "diag", "--mode", "connect", "--json"],
    {
      session_id: "adb_json_demo_1",
      status: "active",
      mode: "connect",
      adb_connect_cmd: "adb connect 127.0.0.1:56131",
    }
  );
  assert.equal(jsonRes.rc, 0);
  const parsed = JSON.parse(jsonRes.text);
  assert.equal(parsed.session_id, "adb_json_demo_1");
});
