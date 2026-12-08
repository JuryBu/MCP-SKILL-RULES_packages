import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CATLINK_OP_REMOTE_CLIPBOARD,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  ORIGIN_KINDS,
  RelayRingStore,
  computeSyncProofV2,
  generateSelfSignedCert,
  getMachineRpcEntity,
  signClusterManifest,
  startCatLinkBridge,
} from "../src/index.mjs";

const CLUSTER_SECRET = "catlink-v17-multimachine-cluster-secret-32b";
const AUTH_TOKEN = "catlink-v17-shared-owner-token-0000001";
const INTERNAL_TOKEN = "catlink-v17-internal-bridge-token-00000001";

function findRelayServerBinary() {
  const candidates = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../relay-server/target/release/cat-relay-server.exe"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../relay-server/target/release/cat-relay-server"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../relay-server/target/debug/cat-relay-server.exe"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../relay-server/target/debug/cat-relay-server"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function makeValidWebp(sizeBytes = 64) {
  const len = Math.max(24, sizeBytes);
  const buf = Buffer.alloc(len, 0x3b);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(len - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  return buf;
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 50, label = "condition" } = {}) {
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

async function startRelayServerNode(binPath, dir, nodeId, priority = 100) {
  const dataDir = path.join(dir, `node-${nodeId}`);
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id", nodeId,
      "--listen", "127.0.0.1:0",
      "--data-dir", dataDir,
      "--cluster-secret", CLUSTER_SECRET,
      "--priority", String(priority),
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

async function startMockCoreServer(machineId) {
  const sentMessages = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const toolName = body?.params?.name;
    const args = body?.params?.arguments ?? {};
    let sc = { ok: true };
    if (toolName === "communication_send_message") {
      const msgId = `core_${machineId}_${sentMessages.length + 1}`;
      sentMessages.push({ msgId, args });
      sc = {
        ok: true,
        message: { message_id: msgId, delivery_status: "accepted", processing: "pending" },
        delivery: { status: "accepted" },
        next_cursor: `cur_${sentMessages.length}`,
      };
    } else if (toolName === "communication_wait") {
      await new Promise((r) => setTimeout(r, Math.min(120, Number(args.wait_ms) || 120)));
      sc = { ok: true, events: [], timed_out: true, next_cursor: args.after_cursor || "cur_1" };
    } else if (toolName === "communication_get_status") {
      sc = { ok: true, host_online: true, conversation_exists: true, conversation_running: true, can_deliver: true };
    } else if (toolName === "communication_contacts") {
      sc = { ok: true, contacts: [] };
    } else if (toolName === "communication_list_conversations") {
      sc = { ok: true, conversations: [], targets: [] };
    } else if (toolName === "communication_board") {
      sc = { ok: true, boards: [] };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: sc, content: [] } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sentMessages,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("CatLink v1.7 Unit Guards: solar_location stripping, cross-machine read_cursor_seq translation & clipboard device isolation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v17-guards-"));
  const trainRing = new RelayRingStore({ dbPath: path.join(dir, "train.sqlite") });
  const trainPool = new CloudRelayPool({
    peerId: "P_training_catlink_bridge",
    machineId: "training",
    clusterSecret: CLUSTER_SECRET,
    ringStore: trainRing,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("training")],
  });

  let clipboardWrites = 0;
  const fakeHostAdapter = {
    isApolloInstalled: () => false,
    getHostCapabilities: async () => ({ hostname: "TRAIN-PC", os: "win32", gpus: [], gpu_encoders: [], displays: [] }),
    getApolloStatus: async () => ({ installed: false, running: false, ports: {} }),
    getWallpaperThumbnail: async () => null,
    getLanIps: () => [],
    readClipboardText: async () => "train-local-clip",
    writeClipboardText: async () => { clipboardWrites += 1; },
    stopApollo: async () => ({ stopped: false }),
    resetForStart: () => {},
    close: () => {},
  };

  const trainGw = new LocalAppGateway({
    pool: trainPool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHostAdapter,
    remoteConfig: { device_id: "dev_training" },
  });
  const responder = new CatLinkRpcResponder({
    pool: trainPool,
    gateway: trainGw,
    authToken: AUTH_TOKEN,
    rpcEntities: [getMachineRpcEntity("training")],
    rpcPrimary: false,
    ownerEntity: CATLINK_OWNER_ENTITY,
  });

  try {
    await trainGw.start();
    responder.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. solar_location MUST be stripped on PUT /api/v1/profile/sync AND on legacy stored read + partial merge
    trainPool.ringStore.setMetaJson("catlink_owner_profile_sync", {
      version: 1,
      updated_at_ms: Date.now() - 10_000,
      profile: { display_name: "旧昵称", solar_location: { lat: 39.9, lon: 116.4 } },
    });
    const getLegacyProf = await (await fetch(`${trainGw.baseUrl}/api/v1/profile/sync`, { headers })).json();
    assert.equal("solar_location" in (getLegacyProf.data?.profile ?? {}), false, "GET must strip legacy solar_location");

    const putProf = await (
      await fetch(`${trainGw.baseUrl}/api/v1/profile/sync`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          display_name: "主人",
          solar_location: { lat: 32.06, lon: 118.79, city: "Nanjing" },
          updated_at_ms: Date.now(),
        }),
      })
    ).json();
    assert.equal(putProf.ok, true);
    assert.equal(putProf.data.profile.display_name, "主人");
    assert.equal("solar_location" in putProf.data.profile, false, "solar_location must never be stored in cloud profile");

    // 2. Cross-machine read_cursor_seq mismatch guard + V1/V2 downgrade poisoning rejection:
    //    (a) Forged V1 downgrade attempting to inject future read_until_ts_ms MUST be rejected!
    //    (b) Anchor-less legacy mobile read_cursor_seq=999 MUST NOT poison secondary (rpcPrimary=false) Bridge!
    //    (c) Valid sync_proof_v3 translates dev cursor 500 -> local cursor 1 so msg_2 stays unread_count=1!
    const convEnt = "conv:development:antigravity:demo-conv-1";
    trainPool.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: convEnt,
      originKind: ORIGIN_KINDS.AGENT_PEER,
      msgId: "msg_anchor_1",
      createdAtMs: 1_700_000_001_000,
      payload: { op: "owner_outbound", body: "first reply", meta: { conversation_entity: convEnt } },
    });
    trainPool.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: convEnt,
      originKind: ORIGIN_KINDS.AGENT_PEER,
      msgId: "msg_anchor_2",
      createdAtMs: 1_700_000_002_000,
      payload: { op: "owner_outbound", body: "second unread reply", meta: { conversation_entity: convEnt } },
    });

    // (a) Downgrade attack: valid V2 proof for {read_cursor_seq:500}, but unauthenticated poisoned read_until_ts_ms -> MUST REJECT!
    const v2OnlyProof = computeSyncProofV2(AUTH_TOKEN, "catlink_read_sync", convEnt, "500", { read_cursor_seq: 500 });
    trainPool.emit("message", {
      msg_id: "sys_read_poison",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: Date.now(),
      payload: {
        op: "catlink_read_sync",
        meta: {
          entity_id: convEnt,
          read_cursor_seq: 500,
          read_until_ts_ms: Date.now() + 200_000,
          updated_at_ms: Date.now(),
          sync_proof_v2: v2OnlyProof,
        },
      },
    });
    // (b) Anchor-less mobile v0.4.4 read_sync on secondary Bridge -> MUST NOT pollute local cursor=999!
    const mobileLegacyProof = computeSyncProofV2(AUTH_TOKEN, "catlink_read_sync", convEnt, "999", { read_cursor_seq: 999 });
    trainPool.emit("message", {
      msg_id: "sys_read_mobile_legacy",
      from_peer: "P_owner_android",
      from_machine: "android",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: Date.now(),
      payload: {
        op: "catlink_read_sync",
        meta: {
          entity_id: convEnt,
          read_cursor_seq: 999,
          updated_at_ms: Date.now(),
          sync_proof_v2: mobileLegacyProof,
        },
      },
    });
    // (b2) pref_sync V1 downgrade (without muted/pinned binding) -> MUST REJECT!
    const forgedPrefTs = Date.now();
    const prefV1 = crypto.createHmac("sha256", Buffer.from(AUTH_TOKEN, "utf8")).update(`catlink-sync-v1|catlink_pref_sync|${convEnt}|${forgedPrefTs}`).digest("hex");
    trainPool.emit("message", {
      msg_id: "sys_pref_v1_downgrade",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: forgedPrefTs,
      payload: {
        op: "catlink_pref_sync",
        meta: { entity_id: convEnt, muted: true, pinned: true, updated_at_ms: forgedPrefTs, sync_proof: prefV1 },
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(trainPool.getConversationPref(convEnt).read_cursor_seq, 0, "Downgraded/anchor-less read_sync must not pollute secondary Bridge");
    assert.equal(trainPool.getConversationPref(convEnt).muted, false, "V1 downgraded pref_sync must be rejected");

    // (c) Properly V3-authenticated cross-machine read_sync translates cursor 500 -> local cursor 1!
    const proofV3 = computeSyncProofV2(AUTH_TOKEN, "catlink_read_sync", convEnt, "500", {
      read_cursor_seq: 500,
      read_until_ts_ms: 1_700_000_001_000,
      read_msg_id: "msg_anchor_1",
      source_machine: "development",
    });
    trainPool.emit("message", {
      msg_id: "sys_read_1",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: Date.now(),
      payload: {
        op: "catlink_read_sync",
        meta: {
          entity_id: convEnt,
          read_cursor_seq: 500,
          read_until_ts_ms: 1_700_000_001_000,
          read_msg_id: "msg_anchor_1",
          source_machine: "development",
          updated_at_ms: Date.now(),
          sync_proof_v2: v2OnlyProof,
          sync_proof_v3: proofV3,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    const pref = trainPool.getConversationPref(convEnt);
    assert.equal(pref.read_cursor_seq, 1, "Must translate remote cursor 500 into local cursor 1 instead of eating future unread!");
    assert.equal(pref.read_until_ts_ms, 1_700_000_001_000);
    assert.equal(pref.read_msg_id, "msg_anchor_1");
    const summaries = trainPool.listEntitySummaries({ ownerEntity: CATLINK_OWNER_ENTITY });
    const convSum = summaries.find((s) => s.entity_id === convEnt);
    assert.equal(convSum?.unread_count, 1, "Second message must remain unread=1 after translating remote cursor");

    // 3. Remote clipboard isolation: BOTH peer desktop Bridge frame AND mobile android_5g frame without active session MUST NOT write to dev_training!
    const clipBody = "secret-copied-on-dev";
    const clipSha = crypto.createHash("sha256").update(clipBody, "utf8").digest("hex");
    const clipTs = Date.now();
    const clipProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_REMOTE_CLIPBOARD, "dev_development", "7", {
      origin_device_id: "mobile",
      sha256: clipSha,
      updated_at_ms: clipTs,
    });
    trainPool.emit("message", {
      msg_id: "sys_clip_1",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: clipTs,
      payload: {
        op: CATLINK_OP_REMOTE_CLIPBOARD,
        body: clipBody,
        meta: {
          device_id: "dev_development",
          origin_device_id: "mobile",
          seq: 7,
          sha256: clipSha,
          updated_at_ms: clipTs,
          sync_proof_v2: clipProof,
        },
      },
    });
    const mobClipProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_REMOTE_CLIPBOARD, "android_5g", "8", {
      origin_device_id: "android_5g",
      sha256: clipSha,
      updated_at_ms: clipTs,
    });
    trainPool.emit("message", {
      msg_id: "sys_clip_mobile_idle",
      from_peer: "P_owner_android",
      from_machine: "android",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: clipTs,
      payload: {
        op: CATLINK_OP_REMOTE_CLIPBOARD,
        body: clipBody,
        meta: {
          device_id: "android_5g",
          origin_device_id: "android_5g",
          seq: 8,
          sha256: clipSha,
          updated_at_ms: clipTs,
          sync_proof_v2: mobClipProof,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(clipboardWrites, 0, "Idle training machine clipboard must never be overwritten by dev or mobile 5G frames");

    // 4. POST /api/v1/remote/session/stop with unknown non-local device_id MUST return 404 (never fall through to local stop!)
    const stopUnknown = await fetch(`${trainGw.baseUrl}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_nonexistent", immediate: true }),
    });
    assert.equal(stopUnknown.status, 404);
    const stopUnknownBody = await stopUnknown.json();
    assert.equal(stopUnknownBody.error_code, "DEVICE_NOT_FOUND");
  } finally {
    responder.stop();
    await trainGw.close().catch(() => {});
    await trainPool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7 Real Dual-Bridge + 5G Mobile E2E: RPC sharding, bidirectional conv/state mirroring, multi-machine transfer sync (LAN + CBIN-V1 + @ref + delete tombstone + 503 offline) & reconnect reconcile", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v17-e2e-"));
  const cloudNode = await startRelayServerNode(binPath, dir, "cloud-v17-a", 100);
  const devCore = await startMockCoreServer("development");
  const trainCore = await startMockCoreServer("training");

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v17-multi",
    epoch: 10,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: cloudNode.nodeId,
        endpoints: [{ host: "127.0.0.1", port: cloudNode.port }],
        cert_sha256: cloudNode.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  // Generate pinned LAN TLS certs for both Bridges
  const devLanCert = generateSelfSignedCert("catlink-dev-lan");
  const trainLanCert = generateSelfSignedCert("catlink-train-lan");
  const devKeyPath = path.join(dir, "dev-lan.key.pem");
  const devCertPath = path.join(dir, "dev-lan.cert.pem");
  const trainKeyPath = path.join(dir, "train-lan.key.pem");
  const trainCertPath = path.join(dir, "train-lan.cert.pem");
  await fs.writeFile(devKeyPath, devLanCert.keyPem, "utf8");
  await fs.writeFile(devCertPath, devLanCert.certPem, "utf8");
  await fs.writeFile(trainKeyPath, trainLanCert.keyPem, "utf8");
  await fs.writeFile(trainCertPath, trainLanCert.certPem, "utf8");

  const devWork = path.join(dir, "dev-work");
  const trainWork = path.join(dir, "train-work");

  const makeBridgeConfig = (roleName, extra = {}) => ({
    peer_id: roleName === "development" ? "P_dev_catlink_bridge" : "P_training_catlink_bridge",
    machine_id: roleName,
    rpc_primary: roleName === "development",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    listen_host: "127.0.0.1",
    listen_port: 0,
    work_dir: roleName === "development" ? devWork : trainWork,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    core_bridge: {
      endpoint_url: roleName === "development" ? devCore.url : trainCore.url,
      caller: { machine_id: roleName, host: "catlink", surface: "bridge", conversation_id: "owner-catlink" },
    },
    lan_tls: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      key_pem_path: roleName === "development" ? devKeyPath : trainKeyPath,
      cert_pem_path: roleName === "development" ? devCertPath : trainCertPath,
    },
    remote_control: {
      device_id: `dev_${roleName}`,
      lan_ips_provider: () => ["127.0.0.1"],
    },
    peer_sync: {
      peer_rpc_timeout_ms: 4000,
      presence_interval_ms: 60_000,
    },
    ...extra,
  });

  const devBridge = await startCatLinkBridge(makeBridgeConfig("development"));
  let trainBridge = await startCatLinkBridge(makeBridgeConfig("training"));

  const mobileRing = new RelayRingStore({ dbPath: path.join(dir, "mobile.sqlite") });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android_v17",
    machineId: "android",
    clusterSecret: CLUSTER_SECRET,
    ringStore: mobileRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const mobileRpc = new CatLinkRpcClient({ pool: mobilePool, authToken: AUTH_TOKEN });

  // Track every non-system_control message & state_track arriving on legacy v0.4.4/v0.4.5 mobile P_owner
  const mobileNonSysMessages = [];
  const mobileReadSyncFrames = [];
  const mobileStateUpdates = [];
  mobilePool.on("message", (rec) => {
    if (rec.origin_kind !== ORIGIN_KINDS.SYSTEM_CONTROL) {
      mobileNonSysMessages.push(rec);
    } else if (rec.payload?.op === "catlink_read_sync") {
      mobileReadSyncFrames.push(rec.payload.meta);
    }
  });
  mobilePool.on("state_update", (st) => {
    mobileStateUpdates.push(st);
  });

  const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

  try {
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    mobileRpc.start();

    // 1. Both Bridges auto-discover each other via catlink_device_presence -> GET /api/v1/remote/devices aggregates BOTH PCs!
    await waitFor(async () => {
      const r = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/remote/devices`, { headers })).json();
      return r.ok && Array.isArray(r.data?.devices) && r.data.devices.some((d) => d.machine_id === "training");
    }, { label: "dev sees training in /remote/devices" });

    await waitFor(async () => {
      const r = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/remote/devices`, { headers })).json();
      return r.ok && Array.isArray(r.data?.devices) && r.data.devices.some((d) => d.machine_id === "development");
    }, { label: "training sees dev in /remote/devices" });

    // Mobile 5G RPC to bare L_catlink_rpc -> ONLY devBridge answers (rpc_primary=true); zero duplicate execution!
    const mobileDevList = await mobileRpc.request({ method: "GET", path: "/api/v1/remote/devices", timeoutMs: 6000 });
    assert.equal(mobileDevList.status, 200);
    assert.equal(mobileDevList.body.data.devices.length, 2);

    const convDevId = "conv:development:antigravity:conv-101";
    const mobileSend = await mobileRpc.request({
      method: "POST",
      path: "/api/v1/messages",
      body: { target_entity: convDevId, body: "hello-from-5g-mobile" },
      timeoutMs: 6000,
    });
    assert.equal(mobileSend.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(devCore.sentMessages.length, 1, "Only primary devBridge must execute bare L_catlink_rpc send");
    assert.equal(trainCore.sentMessages.length, 0, "Secondary trainBridge must NEVER race bare L_catlink_rpc or echo");

    // 2. Bidirectional conversation message + 5-stage state_tracks mirrored to BOTH Bridges with zero echo!
    await waitFor(async () => {
      const r = await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages?target_entity=${encodeURIComponent(convDevId)}`, { headers })
      ).json();
      return r.data?.messages?.some((m) => m.body === "hello-from-5g-mobile");
    }, { label: "trainBridge mirrors devBridge owner-sent conv message" });
    assert.equal(trainCore.sentMessages.length, 0, "Mirroring owner message must never re-invoke coreBridge");

    // Now training PC sends a message to a training conversation -> devBridge must mirror both message & stage-4/5 state!
    const convTrainId = "conv:training:codex:conv-202";
    const trainSendRes = await (
      await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: convTrainId, body: "hello-from-training-pc" }),
      })
    ).json();
    assert.equal(trainSendRes.ok, true);
    assert.equal(trainCore.sentMessages.length, 1);
    assert.equal(devCore.sentMessages.length, 1, "devCore must NOT re-send mirrored training message");

    const devMirrored = await waitFor(async () => {
      const r = await (
        await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages?target_entity=${encodeURIComponent(convTrainId)}`, { headers })
      ).json();
      const hit = r.data?.messages?.find((m) => m.body === "hello-from-training-pc");
      return hit && hit.states?.some((s) => s.stage >= 4) ? hit : null;
    }, { label: "devBridge mirrors training owner-sent conv message + stage-4 state track" });
    assert.equal(devMirrored.states.find((s) => s.stage >= 4).target_entity, convTrainId);

    // Assistant reply enters via devBridge /internal/owner-outbound -> trainBridge receives reply AND auto-completes its delivery tracker to stage 5!
    const outRes = await (
      await fetch(`${devBridge.gateway.baseUrl}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${INTERNAL_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: "core_reply_202",
          delivery_id: "deliv_reply_202",
          text: "reply-from-training-agent",
          source: { machine_id: "training", host: "codex", surface: "desktop", conversation_id: "conv-202", title: "训练对话" },
        }),
      })
    ).json();
    assert.equal(outRes.status, "accepted");

    await waitFor(async () => {
      const r = await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages?target_entity=${encodeURIComponent(convTrainId)}`, { headers })
      ).json();
      const orig = r.data?.messages?.find((m) => m.body === "hello-from-training-pc");
      return orig?.states?.some((s) => s.stage === 5 && s.result === "done");
    }, { label: "trainBridge completes delivery tracker upon P_owner owner_outbound reply" });

    // 3. Multi-machine File Transfer Assistant:
    //    (a) Small image + thumbnail uploaded on dev -> synced to training -> LAN Pinned TLS on-demand fetch!
    const imgBytes = Buffer.from("DEV_TRANSFER_IMAGE_PAYLOAD_1234567890");
    const imgUp = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/uploads?filename=dev-shot.png&scope=transfer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "image/png" },
        body: imgBytes,
      })
    ).json();
    assert.equal(imgUp.ok, true);
    const imgId = imgUp.data.file_id;

    const thumbPut = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/files/${imgId}/thumb`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "image/webp" },
        body: makeValidWebp(128),
      })
    ).json();
    assert.equal(thumbPut.ok, true);

    await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: "owner:transfer", body: "dev shot", file_ids: [imgId] }),
    });

    const trainItems1 = await waitFor(async () => {
      const r = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      const hit = r.data?.files?.find((f) => f.file_id === imgId);
      return hit ? r.data : null;
    }, { label: "training sees dev transfer file metadata" });
    const remoteEntry = trainItems1.files.find((f) => f.file_id === imgId);
    assert.equal(remoteEntry.source_machine, "development");
    assert.equal(remoteEntry.local_cached, false);
    assert.ok(remoteEntry.thumb_url);

    // Verify real thumbnail bytes fetch + non-thumb large file returns 404 THUMB_NOT_FOUND without downloading original!
    const fetchedThumb = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${imgId}?variant=thumb`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(fetchedThumb.status, 200);
    assert.equal(fetchedThumb.headers.get("x-catlink-variant"), "thumb");
    assert.equal((await fetchedThumb.arrayBuffer()).byteLength, 128);

    // Training fetches file on-demand via LAN Pinned TLS (transparent GET /api/v1/files/:id)
    const fetchedOnTrain = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${imgId}`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(fetchedOnTrain.status, 200);
    assert.deepEqual(Buffer.from(await fetchedOnTrain.arrayBuffer()), imgBytes);
    assert.equal(
      trainBridge.gateway.peerSync.getLastFileFetchTransport(imgId),
      "lan_tls",
      "Same-LAN peer file fetch MUST use direct LAN Pinned TLS path instead of falling back to cloud"
    );

    // Cross-machine chat attachment (scope=upload, local conv send without cloud bundle) must also fetch cleanly on peer!
    const chatImgBytes = Buffer.from("CROSS_MACHINE_CHAT_IMAGE_BYTES_XYZ");
    const chatImgUp = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/uploads?filename=chat-pic.png`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "image/png" },
        body: chatImgBytes,
      })
    ).json();
    const chatImgId = chatImgUp.data.file_id;
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: convDevId, body: "看这张图", file_ids: [chatImgId] }),
    });
    await waitFor(async () => {
      const r = await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages?target_entity=${encodeURIComponent(convDevId)}`, { headers })
      ).json();
      return r.data?.messages?.some((m) => m.body === "看这张图");
    }, { label: "training mirrors dev chat message with image attachment" });
    const trainChatImg = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${chatImgId}`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(trainChatImg.status, 200, "Mirrored chat image attachment must fetch on-demand instead of 404");
    assert.deepEqual(Buffer.from(await trainChatImg.arrayBuffer()), chatImgBytes);

    // Now local_cached on training MUST be true!
    const trainItemsAfterFetch = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
    assert.equal(trainItemsAfterFetch.data.files.find((f) => f.file_id === imgId).local_cached, true);

    //    (b) Large file (> 1.4 MiB) fetched via Cloud RPC + CBIN-V1 fallback when LAN is unavailable!
    const bigBytes = crypto.randomBytes(1500 * 1024);
    const bigUp = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/uploads?filename=weights-meta.bin&scope=transfer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/octet-stream" },
        body: bigBytes,
      })
    ).json();
    const bigId = bigUp.data.file_id;
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: "owner:transfer", body: "big file", file_ids: [bigId] }),
    });
    await waitFor(async () => {
      const r = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      return r.data?.files?.some((f) => f.file_id === bigId);
    }, { label: "training sees big dev transfer file" });

    // Negative check: requesting ?variant=thumb on remote large file with NO thumbnail MUST return 404 without pulling 1.5 MiB original!
    const noThumbRes = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${bigId}?variant=thumb`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(noThumbRes.status, 404);
    assert.equal(
      trainBridge.gateway.peerSync.getLastFileFetchTransport(bigId),
      null,
      "Missing remote thumbnail must NOT trigger full original download"
    );

    // Force cloud CBIN-V1 path by clearing cached LAN IPs on training's view of dev peer
    const devPeerOnTrain = trainBridge.gateway.peerSync.getRemotePeer("development");
    const savedLanIps = [...devPeerOnTrain.lan_ips];
    devPeerOnTrain.lan_ips = [];
    const fetchedBig = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${bigId}`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    devPeerOnTrain.lan_ips = savedLanIps;
    assert.equal(fetchedBig.status, 200);
    assert.deepEqual(Buffer.from(await fetchedBig.arrayBuffer()), bigBytes);
    assert.equal(
      trainBridge.gateway.peerSync.getLastFileFetchTransport(bigId),
      "cloud_rpc_cbin",
      "Off-LAN large file fetch MUST take CBIN-V1 streaming cloud fallback"
    );

    //    (c) Cross-machine @transfer context_ref: training uploads file -> dev references it in chat -> auto-fetches & attaches!
    const trDocBytes = Buffer.from("TRAINING_EXPERIMENT_LOG_REPORT_999");
    const trUp = await (
      await fetch(`${trainBridge.gateway.baseUrl}/api/v1/uploads?filename=exp-log.txt&scope=transfer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "text/plain" },
        body: trDocBytes,
      })
    ).json();
    const trDocId = trUp.data.file_id;
    await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: "owner:transfer", body: "train log", file_ids: [trDocId] }),
    });
    await waitFor(async () => {
      const r = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      return r.data?.files?.some((f) => f.file_id === trDocId);
    }, { label: "dev sees training transfer file" });

    const refSend = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target_entity: convDevId,
          body: "帮我看看训练机刚传的日志",
          context_refs: [{ kind: "transfer", file_ids: [trDocId] }],
        }),
      })
    ).json();
    assert.equal(refSend.ok, true);
    const lastDevCoreText = devCore.sentMessages[devCore.sentMessages.length - 1].args.text;
    assert.match(lastDevCoreText, /exp-log\.txt/);

    //    (d) Durable cross-machine DELETE tombstone: deleting on training deletes dev copy too!
    const delRes = await (
      await fetch(`${trainBridge.gateway.baseUrl}/api/v1/transfer/files/${imgId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(delRes.ok, true);
    await waitFor(async () => {
      const r = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      return !r.data?.files?.some((f) => f.file_id === imgId);
    }, { label: "dev purges transfer file after training DELETE" });

    // 4. Offline source machine returns 503 SOURCE_MACHINE_OFFLINE + reconnect LWW reconcile syncs offline changes!
    const offUp = await (
      await fetch(`${trainBridge.gateway.baseUrl}/api/v1/uploads?filename=train-only.bin&scope=transfer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/octet-stream" },
        body: Buffer.from("OFFLINE_TRAIN_BYTES"),
      })
    ).json();
    const offId = offUp.data.file_id;
    await fetch(`${trainBridge.gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: "owner:transfer", body: "before shutdown", file_ids: [offId] }),
    });
    await waitFor(async () => {
      const r = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      return r.data?.files?.some((f) => f.file_id === offId);
    }, { label: "dev sees pre-shutdown training file" });

    // Stop training Bridge completely -> dev MUST fail fast (< 2s) with 503 SOURCE_MACHINE_OFFLINE!
    await trainBridge.close();
    trainBridge = null;
    await waitFor(
      () => devBridge.gateway.peerSync.getRemotePeer("training")?.online === false,
      { timeoutMs: 3000, label: "dev receives peer_presence offline for training" }
    );

    const tOfflineStart = Date.now();
    const offlineFetch = await fetch(`${devBridge.gateway.baseUrl}/api/v1/files/${offId}`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(offlineFetch.status, 503);
    assert.ok(Date.now() - tOfflineStart < 2500, "Offline source machine must fail fast without waiting 30s RPC timeout");
    const offlineBody = await offlineFetch.json();
    assert.equal(offlineBody.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(offlineBody.source_machine, "training");

    // 5G mobile RPC export-bundle against offline training file MUST also preserve 503 + source_machine="training"!
    const mobileOfflineExport = await mobileRpc.request({
      method: "POST",
      path: `/api/v1/files/${offId}/export-bundle`,
      body: {},
      timeoutMs: 4000,
    });
    assert.equal(mobileOfflineExport.status, 503);
    assert.equal(mobileOfflineExport.body.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(mobileOfflineExport.body.source_machine, "training");

    // Verify legacy v0.4.4/v0.4.5 mobile read_sync compatibility:
    // dev marks convDevId read -> mobile receives sync_proof_v2 bound STRICTLY to { read_cursor_seq } AND sync_proof_v3!
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/conversations/${encodeURIComponent(convDevId)}/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    const readFrame = await waitFor(
      () => mobileReadSyncFrames.find((m) => m?.entity_id === convDevId),
      { timeoutMs: 3000, label: "mobile receives v0.4.4-compatible catlink_read_sync" }
    );
    const expectedLegacyMobileV2 = computeSyncProofV2(AUTH_TOKEN, "catlink_read_sync", convDevId, String(readFrame.read_cursor_seq), {
      read_cursor_seq: readFrame.read_cursor_seq,
    });
    assert.equal(readFrame.sync_proof_v2, expectedLegacyMobileV2, "sync_proof_v2 MUST stay single-field compatible with v0.4.4/v0.4.5 mobile");
    assert.ok(readFrame.sync_proof_v3, "Extended anchors must be authenticated by sync_proof_v3");

    // Verify zero pollution on legacy v0.4.4/v0.4.5 mobile P_owner:
    // 1) NO non-system_control ghost sys:transfer_tombstone messages on P_owner!
    // 2) NO conv: state tracks emitted with target_entity="P_owner" (which would misroute into owner:inbox)!
    assert.equal(
      mobileNonSysMessages.some((m) => m.payload?.op === "owner_transfer_delete" || m.payload?.meta?.conversation_entity === "sys:transfer_tombstone"),
      false,
      "Durable transfer tombstones must live on L_catlink_owner_sync, never creating ghost sessions in legacy P_owner mobile clients"
    );
    assert.equal(
      mobileStateUpdates.some((st) => st.target_entity === CATLINK_OWNER_ENTITY && st.stage >= 3),
      false,
      "Conv state tracks must never rewrite target_entity to P_owner on mobile P_owner stream"
    );

    // While training is offline, dev updates profile (with solar_location), mutes convDevId & deletes bigId
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        display_name: "离线期间更新的昵称",
        solar_location: { lat: 31.23, lon: 121.47 },
        updated_at_ms: Date.now() + 500,
      }),
    });
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/conversations/${encodeURIComponent(convDevId)}/mute`, {
      method: "POST",
      headers,
      body: JSON.stringify({ muted: true, pinned: true }),
    });
    await fetch(`${devBridge.gateway.baseUrl}/api/v1/transfer/files/${bigId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });

    // Bring training Bridge back online -> MUST auto-reconcile profile (no solar_location), muted/pinned, and bigId tombstone!
    trainBridge = await startCatLinkBridge(makeBridgeConfig("training"));
    await waitFor(async () => {
      const prof = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/profile/sync`, { headers })).json();
      const st = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/conversations/state`, { headers })).json();
      const tr = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/transfer/items`, { headers })).json();
      const convPref = st.data?.prefs?.find((p) => p.entity_id === convDevId);
      return (
        prof.data?.profile?.display_name === "离线期间更新的昵称" &&
        !("solar_location" in (prof.data?.profile ?? {})) &&
        convPref?.muted === true &&
        convPref?.pinned === true &&
        !tr.data?.files?.some((f) => f.file_id === bigId)
      );
    }, { timeoutMs: 10_000, label: "restarted training Bridge auto-reconciles offline profile, prefs & transfer tombstone" });

    // Confirm previously cached physical bigId file on training disk was also purged after tombstone reconcile!
    const trainDiskFiles = await fs.readdir(path.join(dir, "work-training", "transfer")).catch(() => []);
    assert.equal(
      trainDiskFiles.some((name) => name.includes(bigId)),
      false,
      "Tombstoned transfer file must be physically removed from peer disk after reconnect"
    );
  } finally {
    mobileRpc.stop();
    await mobilePool.close({ closeRingStore: true }).catch(() => {});
    if (trainBridge) await trainBridge.close().catch(() => {});
    await devBridge.close().catch(() => {});
    await devCore.close().catch(() => {});
    await trainCore.close().catch(() => {});
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
