import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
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
import { RemoteHostAdapter } from "../src/gateway/remote-host-adapter.mjs";
import { classifyWin32Display, normalizeWin32DpiPercent } from "../src/gateway/remote-privacy-win32.mjs";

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
          solar_location: { lat: 10.0, lon: 20.0, city: "ExampleCity" },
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
  const sharedOwnerSocialSeedHex = crypto.randomBytes(32).toString("hex");

  const makeBridgeConfig = (roleName, extra = {}) => ({
    peer_id: roleName === "development" ? "P_dev_catlink_bridge" : "P_training_catlink_bridge",
    machine_id: roleName,
    rpc_primary: roleName === "development",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    social_master_seed_hex: sharedOwnerSocialSeedHex,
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

test("CatLink v1.7.1 Hardening: profile anti-wipe guard (PUT/POST/wrapped/default-pinned), 5-version rolling history, staging cloud block & unknown catlink_* inbox isolation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v171-hardening-"));
  const ring = new RelayRingStore({ dbPath: path.join(dir, "guard.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ring,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("development")],
  });
  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });
  const responder = new CatLinkRpcResponder({
    pool,
    gateway: gw,
    authToken: AUTH_TOKEN,
    rpcEntities: [CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
    rpcPrimary: true,
    ownerEntity: CATLINK_OWNER_ENTITY,
  });

  try {
    await gw.start();
    responder.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Save populated v2 owner profile (owner avatar + entity avatars + aliases + custom sticker + contacts + pinned)
    const ownerAvatar = `data:image/webp;base64,${makeValidWebp(128).toString("base64")}`;
    const convAvatar = `data:image/webp;base64,${makeValidWebp(96).toString("base64")}`;
    const stickerData = `data:image/webp;base64,${makeValidWebp(96).toString("base64")}`;
    const baseTs = Date.now();
    const richProfile = {
      version: 2,
      updated_at_ms: baseTs,
      owner_display_name: "主人",
      owner_avatar_data_url: ownerAvatar,
      entity_aliases: { "conv:development:antigravity:demo-1": "核心拍档" },
      entity_avatars: { "conv:development:antigravity:demo-1": convAvatar },
      custom_stickers: [{ id: "stk_1", label: "猫娘表情", data_url: stickerData }],
      my_contact_ids: ["conv:development:antigravity:demo-1"],
      pinned_entities: ["conv:development:antigravity:demo-1"],
      theme_mode: "auto",
    };

    const putRich = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify(richProfile),
    });
    assert.equal(putRich.status, 200);

    // 2a. Staging skeleton `{ display_name: "staging-check" }` MUST be rejected with 409!
    const putStagingShell = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ display_name: "staging-check", updated_at_ms: baseTs + 1000 }),
    });
    assert.equal(putStagingShell.status, 409, "Partial skeleton replace must return HTTP 409");
    const stagingBody = await putStagingShell.json();
    assert.equal(stagingBody.error_code, "PROFILE_DESTRUCTIVE_WIPE_REJECTED");

    // 2b. Fresh client blank v2 WITH default system pinned_entities (`owner:inbox`, `owner:transfer`) MUST ALSO be rejected with 409!
    const putDefaultPinnedBlank = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        version: 2,
        updated_at_ms: baseTs + 2000,
        owner_display_name: "主人",
        owner_avatar_data_url: null,
        entity_aliases: {},
        entity_avatars: {},
        custom_stickers: [],
        my_contact_ids: [],
        pinned_entities: ["owner:inbox", "owner:transfer"],
        theme_mode: "auto",
      }),
    });
    assert.equal(putDefaultPinnedBlank.status, 409, "Fresh blank client with default pinned_entities must not wipe rich profile");

    // 2c. Fresh client keeping 1 non-empty category (e.g. 1 contact) while blanking owner avatar + entity avatars + aliases + stickers MUST ALSO return 409!
    const putPartialKeepOne = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        version: 2,
        updated_at_ms: baseTs + 2200,
        owner_display_name: "主人",
        owner_avatar_data_url: null,
        entity_aliases: {},
        entity_avatars: {},
        custom_stickers: [],
        my_contact_ids: ["conv:development:antigravity:demo-1"],
        pinned_entities: ["owner:inbox"],
        theme_mode: "auto",
      }),
    });
    assert.equal(putPartialKeepOne.status, 409, "Wiping >=2 core asset categories must return 409 even if 1 category remains");

    // 2d. Wrapped POST/PUT with `replace: false` (shallow merge wiping all fields) MUST ALSO be rejected with 409!
    const postWrappedWipe = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        updated_at_ms: baseTs + 2500,
        replace: false,
        profile: {
          owner_avatar_data_url: null,
          entity_avatars: {},
          entity_aliases: {},
          custom_stickers: [],
          my_contact_ids: [],
          pinned_entities: [],
        },
      }),
    });
    assert.equal(postWrappedWipe.status, 409, "Wrapped replace:false shallow-merge wipe must return HTTP 409");

    // 2d. Remote V2-authenticated catlink_profile_sync poison shell (both replace:true & replace:false) MUST be dropped silently!
    const poisonTs = baseTs + 3000;
    const poisonProfile = { display_name: "remote-poison", updated_at_ms: poisonTs };
    const poisonProof = computeSyncProofV2(AUTH_TOKEN, "catlink_profile_sync", "profile", String(poisonTs), {
      profile: poisonProfile,
      replace: true,
    });
    pool.emit("message", {
      msg_id: "msg_remote_poison_shell",
      from_peer: "P_other_bridge",
      from_machine: "other",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: poisonTs,
      payload: {
        op: "catlink_profile_sync",
        body: JSON.stringify(poisonProfile),
        meta: { updated_at_ms: poisonTs, replace: true, sync_proof_v2: poisonProof },
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    // Verify original rich profile is 100% untouched!
    const afterPoison = await (await fetch(`${gw.baseUrl}/api/v1/profile/sync`, { headers })).json();
    assert.equal(afterPoison.data.profile.owner_avatar_data_url, ownerAvatar);
    assert.equal(afterPoison.data.profile.custom_stickers.length, 1);
    assert.equal(Object.keys(afterPoison.data.profile.entity_avatars).length, 1);

    // 3. Perform 6 valid incremental updates -> rolling history MUST cap strictly at 5 newest previous snapshots!
    for (let i = 1; i <= 6; i++) {
      const putInc = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          ...richProfile,
          custom_stickers: i === 1 ? [] : richProfile.custom_stickers,
          owner_display_name: `主人-${i}`,
          updated_at_ms: baseTs + 4000 + i * 100,
        }),
      });
      assert.equal(putInc.status, 200);
    }
    const history5 = pool.listOwnerProfileHistory();
    assert.equal(history5.length, 5, "Rolling profile history must strictly cap at 5 snapshots");
    assert.equal(history5[0].version, 2, "Oldest version 1 must be evicted once 6 revisions archive");
    assert.equal(history5[4].version, 6);
    const histHttp = await (await fetch(`${gw.baseUrl}/api/v1/profile/history`, { headers })).json();
    assert.equal(histHttp.ok, true);
    assert.equal(histHttp.data.snapshots.length, 5);

    // 4. Explicit `confirm_wipe: true` MUST allow intentional reset & strip `confirm_wipe` control key!
    const putConfirmWipe = await fetch(`${gw.baseUrl}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        confirm_wipe: true,
        updated_at_ms: baseTs + 9000,
        version: 2,
        owner_display_name: "重置",
        theme_mode: "auto",
      }),
    });
    assert.equal(putConfirmWipe.status, 200);
    const wipedJson = await putConfirmWipe.json();
    assert.equal("confirm_wipe" in (wipedJson.data?.profile ?? {}), false, "confirm_wipe control key must be stripped from saved profile");

    // 5. Staging/smoke bridge identity with connect_cloud != false MUST be refused even if ONLY peer_id is staging!
    for (const badId of [
      { peer_id: "P_dev_catlink_v17_staging", machine_id: "development" },
      { peer_id: "P_dev_catlink_bridge", machine_id: "staging_dev" },
      { peer_id: "P_dev_dry_run2", machine_id: "development" },
    ]) {
      await assert.rejects(
        () =>
          startCatLinkBridge({
            ...badId,
            auth_token: AUTH_TOKEN,
            cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: { epoch: 1, nodes: [] } },
            work_dir: path.join(dir, `staging-fail-${badId.peer_id}-${badId.machine_id}`),
          }),
        (err) => err?.code === "CATLINK_STAGING_CLOUD_FORBIDDEN",
        `Expected CATLINK_STAGING_CLOUD_FORBIDDEN for ${JSON.stringify(badId)}`
      );
    }
    // Positive check: legitimate non-staging identity with substring (e.g. smokehouse) starts normally
    const signedEmptyManifest = signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [],
      entities: {},
      tombstones: [],
    });
    const legitBridge = await startCatLinkBridge({
      peer_id: "P_smokehouse_bridge",
      machine_id: "smokehouse",
      connect_cloud: true,
      auth_token: AUTH_TOKEN,
      listen_port: 0,
      cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: signedEmptyManifest },
      work_dir: path.join(dir, "legit-smokehouse"),
    });
    await legitBridge.close();

    // 6. Verify WS connection genuinely receives normal messages AND drops unknown future `catlink_*` / SYSTEM_CONTROL ops
    const wsReceived = [];
    const wsSock = await new Promise((resolve, reject) => {
      const u = new URL(gw.wsUrl);
      const req = http.request({
        host: u.hostname,
        port: u.port,
        path: `${u.pathname}?token=${encodeURIComponent(AUTH_TOKEN)}`,
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
          "Sec-WebSocket-Version": "13",
        },
      });
      req.on("upgrade", (_res, sock) => {
        sock.on("data", (buf) => wsReceived.push(buf.toString("utf8")));
        resolve(sock);
      });
      req.on("error", reject);
      req.end();
    });
    pool.emit("message", {
      msg_id: "msg_future_catlink_ctl",
      from_peer: "P_training_catlink_bridge",
      from_machine: "training",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: Date.now(),
      payload: { op: "catlink_future_unknown_op", body: "{\"secret\":\"control\"}" },
    });
    pool.emit("message", {
      msg_id: "msg_positive_inbox_probe",
      from_peer: "P_training_catlink_bridge",
      from_machine: "training",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.AGENT_PEER,
      created_at_ms: Date.now(),
      payload: { op: "message", body: "POSITIVE_WS_PROBE_OK" },
    });
    await waitFor(() => wsReceived.join("").includes("POSITIVE_WS_PROBE_OK"), {
      timeoutMs: 2000,
      label: "WS receives positive owner notification",
    });
    wsSock.destroy();
    const combinedWs = wsReceived.join("");
    assert.equal(combinedWs.includes("catlink_future_unknown_op"), false, "Unknown catlink_* control frames must never leak to WS clients");
  } finally {
    responder.stop();
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.1 Real Binary E2E: cross-machine directory aggregation (LAN TLS + Cloud RPC fallback, true titles, dot-titles, boards & search, zero recursion)", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  async function startFixtureCoreServer(machineId, fixtures) {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const toolName = body?.params?.name;
      const args = body?.params?.arguments ?? {};
      let sc = { ok: true };
      if (toolName === "communication_contacts") {
        sc = { ok: true, contacts: fixtures.contacts ?? [] };
      } else if (toolName === "communication_list_conversations") {
        if (args.scope === "bindings") {
          sc = { ok: true, targets: fixtures.bindings ?? [] };
        } else {
          const list = (fixtures.live ?? []).filter((c) => !args.host || c.host === args.host);
          sc = { ok: true, conversations: list };
        }
      } else if (toolName === "communication_board") {
        sc = { ok: true, boards: fixtures.boards ?? [] };
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: sc, content: [] } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v171-dir-sync-"));
  const cloudNode = await startRelayServerNode(binPath, dir, "dir-cloud-1", 100);
  const now = Date.now();
  const devCore = await startFixtureCoreServer("development", {
    contacts: [
      {
        alias: "Antigravity · Architecture Notes",
        note: "Real title with middle dot must not be treated as fallback",
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "dev-shared-001" },
      },
    ],
    live: [
      {
        machine_id: "development",
        host: "antigravity",
        surface: "desktop",
        conversation_id: "dev-live-001",
        title: "Primary Workspace Chat",
        workspace: "Sample-Project-A",
        status: "running",
        last_active_at: now - 1_000,
      },
    ],
    // Simulate real prod issue: dev had untitled legacy bindings for BOTH UUID and hyphenated training IDs!
    bindings: [
      {
        machine_id: "training",
        host: "antigravity",
        surface: "desktop",
        conversation_id: "aaaa1111-0000-4000-8000-000000000001",
      },
      {
        machine_id: "training",
        host: "codex",
        surface: "desktop",
        conversation_id: "train-live-002",
      },
    ],
    boards: [],
  });

  const trainCore = await startFixtureCoreServer("training", {
    contacts: [
      {
        alias: "Peer Maintainer Thread",
        note: "Peer shared contact",
        group: "Peer Group",
        target: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "aaaa1111-0000-4000-8000-000000000001" },
      },
    ],
    live: [
      {
        machine_id: "training",
        host: "codex",
        surface: "cli",
        conversation_id: "train-live-002",
        title: "Codex · Worker Benchmark Run",
        workspace: "Sample-Project-B",
        status: "running",
        last_active_at: now - 5_000,
      },
    ],
    bindings: [],
    boards: [
      {
        board_id: "b-train-only-001",
        host_machine_id: "training",
        title: "Peer Lab Board",
        member_count: 2,
        last_seq: 3,
      },
    ],
  });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: now,
    nodes: [
      {
        node_id: cloudNode.nodeId,
        endpoints: [{ host: "127.0.0.1", port: cloudNode.port, high_bandwidth: true }],
        cert_sha256: cloudNode.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const sharedDirSocialSeedHex = crypto.randomBytes(32).toString("hex");
  const makeCfg = (machineId, { withLan = false } = {}) => ({
    peer_id: `P_${machineId}_catlink_bridge`,
    machine_id: machineId,
    rpc_primary: machineId === "development",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    social_master_seed_hex: sharedDirSocialSeedHex,
    listen_host: "127.0.0.1",
    listen_port: 0,
    work_dir: path.join(dir, `work-${machineId}${withLan ? "-lan" : "-rpc"}`),
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    core_bridge: {
      endpoint_url: machineId === "development" ? devCore.url : trainCore.url,
      caller: { machine_id: machineId, host: "antigravity", surface: "desktop", conversation_id: `bridge-${machineId}` },
    },
    peer_sync: { presence_interval_ms: 60_000, peer_rpc_timeout_ms: 8_000 },
  });

  // Start WITHOUT LAN TLS first to prove Path B (directed Cloud RPC `L_catlink_rpc:<machine>`) works end-to-end!
  const devBridge = await startCatLinkBridge(makeCfg("development", { withLan: false }));
  const trainBridge = await startCatLinkBridge(makeCfg("training", { withLan: false }));
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };

  try {
    // 1. Wait for automatic peer presence + reconcile + onPeerDirectoryUpdated WITHOUT calling ?refresh=1!
    await waitFor(async () => {
      const d = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/directory`, { headers })).json();
      return d.data?.sections?.conversations?.some(
        (c) => c.entity_id === "conv:training:codex:train-live-002" && c.title === "Codex · Worker Benchmark Run"
      );
    }, { timeoutMs: 8_000, label: "default GET /api/v1/directory converges via Cloud RPC + onPeerDirectoryUpdated" });

    // 2. Verify direct_only=1 on dev strictly filters out non-local training bindings & returns lean payload!
    const devDirect = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/directory?direct_only=1&refresh=1`, { headers })).json();
    assert.equal(devDirect.ok, true);
    assert.equal(
      devDirect.data.sections.conversations.some((c) => c.machine_id !== "development"),
      false,
      "direct_only=1 must strictly return local machine items only"
    );
    assert.equal(devDirect.data.ring_summaries.length, 0, "direct_only=1 must omit heavy ring_summaries");

    // 3. Verify dev /api/v1/directory (default cached path!) has upgraded BOTH UUID and hyphenated training bindings + dot-title + surface preserved!
    const devDir = await (await fetch(`${devBridge.gateway.baseUrl}/api/v1/directory`, { headers })).json();
    assert.equal(devDir.ok, true);
    const devConvs = devDir.data.sections.conversations;

    const devDotAlias = devConvs.find((c) => c.entity_id === "conv:development:antigravity:dev-shared-001");
    assert.equal(devDotAlias?.title, "Antigravity · Architecture Notes", "Real title containing '·' must not be misclassified as fallback");

    const upgradedShared = devConvs.find(
      (c) => c.entity_id === "conv:training:antigravity:aaaa1111-0000-4000-8000-000000000001"
    );
    assert.ok(upgradedShared, "Training shared contact must appear in dev directory");
    assert.equal(upgradedShared.title, "Peer Maintainer Thread");
    assert.equal(upgradedShared.source_kind, "shared_contact");

    const trainLive = devConvs.find((c) => c.entity_id === "conv:training:codex:train-live-002");
    assert.ok(trainLive, "Hyphenated training binding must upgrade to authoritative real dot-title");
    assert.equal(trainLive.title, "Codex · Worker Benchmark Run");
    assert.equal(trainLive.workspace, "Sample-Project-B");
    assert.equal(trainLive.surface, "cli", "Remote surface (cli) must be preserved");
    assert.equal(trainLive.running, true);

    assert.ok(
      devDir.data.sections.recent.some((c) => c.machine_id === "training" && c.conversation_id === "train-live-002"),
      "Training recent_live must appear in dev sections.recent"
    );
    assert.ok(
      devDir.data.workspaces.includes("Sample-Project-B"),
      "Training workspace must appear in aggregated workspaces[]"
    );
    assert.ok(
      devDir.data.sections.boards.some((b) => b.entity_id === "board:training:b-train-only-001" && b.latest_floor === 3),
      "Training-only board must appear in dev sections.boards"
    );

    // 4. Verify dev /api/v1/conversations/search finds training conversations even if an owner message summary exists!
    devBridge.pool.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: "conv:training:codex:train-live-002",
      originKind: ORIGIN_KINDS.HUMAN_OWNER,
      msgId: "msg_owner_to_train_1",
      createdAtMs: now,
      payload: {
        op: "message",
        body: "Test outbound message to peer worker",
        sender_display: { title: "主人", host: "cloud_app", machine_id: "development" },
        meta: { conversation_entity: "conv:training:codex:train-live-002" },
      },
    });
    const searchRes = await (
      await fetch(`${devBridge.gateway.baseUrl}/api/v1/conversations/search?machine_id=training&q=${encodeURIComponent("Benchmark")}`, {
        headers,
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.data.hits.length, 1);
    assert.equal(searchRes.data.hits[0].conversation_id, "train-live-002");
    assert.equal(searchRes.data.hits[0].title, "Codex · Worker Benchmark Run");

    // 5. Bidirectional check: training /api/v1/directory also sees dev shared_contact & workspaces via Cloud RPC!
    await waitFor(async () => {
      const td = await (await fetch(`${trainBridge.gateway.baseUrl}/api/v1/directory`, { headers })).json();
      return (
        td.data?.sections?.conversations?.some((c) => c.machine_id === "development" && c.title === "Antigravity · Architecture Notes") &&
        td.data?.workspaces?.includes("Sample-Project-A")
      );
    }, { timeoutMs: 8_000, label: "training directory converges bidirectionally via Cloud RPC" });
  } finally {
    await trainBridge.close().catch(() => {});
    await devBridge.close().catch(() => {});
    await devCore.close().catch(() => {});
    await trainCore.close().catch(() => {});
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.2: stalled LAN Pinned TLS server times out cleanly, never locks inflight dir fetch, never leaks Bearer on bad pin, and falls back to Cloud RPC", async (t) => {
  const relayBin = findRelayServerBinary();
  if (!relayBin) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v172-lan-timeout-"));
  const cloudNode = await startRelayServerNode(relayBin, dir, "cloud-lan-timeout", 100);
  const stalledCert = generateSelfSignedCert("catlink-stalled-lan");
  const wrongCert = generateSelfSignedCert("catlink-wrong-lan");
  const devCert = generateSelfSignedCert("catlink-dev-lan");
  const devKeyPath = path.join(dir, "dev-lan.key.pem");
  const devCertPath = path.join(dir, "dev-lan.cert.pem");
  await fs.writeFile(devKeyPath, devCert.keyPem, "utf8");
  await fs.writeFile(devCertPath, devCert.certPem, "utf8");

  const stalledSockets = new Set();
  let stalledHits = 0;
  const stalledSrv = https.createServer(
    { key: stalledCert.keyPem, cert: stalledCert.certPem },
    (_req, _res) => {
      stalledHits += 1;
      // Intentionally hang without ending response to prove LAN fetch timeout + single-flight recovery!
    }
  );
  stalledSrv.on("connection", (s) => {
    stalledSockets.add(s);
    s.once("close", () => stalledSockets.delete(s));
  });
  await new Promise((resolve) => stalledSrv.listen(0, "127.0.0.1", resolve));
  const stalledPort = stalledSrv.address().port;

  let leakedAuthOnMismatch = false;
  let wrongPinTcpHits = 0;
  let wrongPinTlsHits = 0;
  const wrongPinSrv = https.createServer(
    { key: wrongCert.keyPem, cert: wrongCert.certPem },
    (req, res) => {
      if (req.headers.authorization) leakedAuthOnMismatch = true;
      res.writeHead(200);
      res.end("ok");
    }
  );
  wrongPinSrv.on("connection", () => {
    wrongPinTcpHits += 1;
  });
  wrongPinSrv.on("secureConnection", () => {
    wrongPinTlsHits += 1;
  });
  await new Promise((resolve) => wrongPinSrv.listen(0, "127.0.0.1", resolve));
  const wrongPinPort = wrongPinSrv.address().port;

  const now = Date.now();
  async function startTinyCore(machineId, contacts) {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const toolName = body?.params?.name;
      let sc = { ok: true };
      if (toolName === "communication_contacts") {
        sc = { ok: true, contacts };
      } else if (toolName === "communication_list_conversations") {
        sc = { ok: true, conversations: [], targets: [] };
      } else if (toolName === "communication_board") {
        sc = { ok: true, boards: [] };
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: sc, content: [] } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  const devCore = await startTinyCore("development", [
    { alias: "Dev Thread", target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "dev-1" } },
  ]);
  const trainCore = await startTinyCore("training", [
    {
      alias: "Training Resilient Thread",
      note: "Peer resilient test thread",
      target: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "train-resilient-001" },
    },
  ]);

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: now,
    nodes: [
      {
        node_id: cloudNode.nodeId,
        endpoints: [{ host: "127.0.0.1", port: cloudNode.port, high_bandwidth: true }],
        cert_sha256: cloudNode.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });
  const cloudCfg = { cluster_secret: CLUSTER_SECRET, manifest };
  const sharedLanTimeoutSeedHex = crypto.randomBytes(32).toString("hex");

  const devBridge = await startCatLinkBridge({
    peer_id: "P_dev_lan_timeout",
    machine_id: "development",
    rpc_primary: true,
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    social_master_seed_hex: sharedLanTimeoutSeedHex,
    listen_port: 0,
    cloud_config: cloudCfg,
    work_dir: path.join(dir, "dev-work"),
    core_bridge: { endpoint_url: devCore.url, bearer_token: "test-token" },
    lan_tls: { enabled: true, host: "127.0.0.1", port: 0, key_pem_path: devKeyPath, cert_pem_path: devCertPath },
    peer_sync: { presence_interval_ms: 60_000, lan_dir_idle_timeout_ms: 400, lan_dir_total_timeout_ms: 850 },
  });
  const trainBridge = await startCatLinkBridge({
    peer_id: "P_train_lan_timeout",
    machine_id: "training",
    rpc_primary: false,
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    social_master_seed_hex: sharedLanTimeoutSeedHex,
    listen_port: 0,
    cloud_config: cloudCfg,
    work_dir: path.join(dir, "train-work"),
    core_bridge: { endpoint_url: trainCore.url, bearer_token: "test-token" },
    peer_sync: { presence_interval_ms: 60_000 },
  });

  try {
    await waitFor(
      () =>
        devBridge.pool.getAuthenticatedNodeIds().length === 1 &&
        trainBridge.pool.getAuthenticatedNodeIds().length === 1 &&
        Boolean(devBridge.gateway.peerSync.getRemotePeer("training")) &&
        devBridge.gateway.peerSync.getCachedPeerDirectories().some((d) => d.machine_id === "training"),
      { timeoutMs: 8_000, label: "both bridges online & initial peer reconcile settled" }
    );

    // 1. Point training presence at wrong-pin HTTPS server -> MUST fail cert pin WITHOUT leaking Authorization header, then fall back to Cloud RPC!
    devBridge.gateway.peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        peer_id: "P_train_lan_timeout",
        lan_ips: ["127.0.0.1"],
        lan_tls_port: wrongPinPort,
        lan_cert_sha256: stalledCert.certSha256,
        updated_at_ms: Date.now() + 100,
      },
      { fromPeer: "P_train_lan_timeout", fromMachine: "training", fromNodeId: cloudNode.nodeId }
    );
    const afterWrongPin = await devBridge.gateway.peerSync.refreshPeerDirectory("training", { force: true });
    assert.ok(wrongPinTcpHits >= 1, `Must actually connect to wrong-pin LAN server (tcp=${wrongPinTcpHits}, tls=${wrongPinTlsHits})`);
    assert.ok(afterWrongPin?.conversations?.some((c) => c.conversation_id === "train-resilient-001"), "Must fall back to Cloud RPC after cert mismatch");
    assert.equal(leakedAuthOnMismatch, false, "Authorization Bearer token MUST NOT be sent before TLS cert fingerprint passes");

    // 2. Point training presence at matching-cert STALLED server -> MUST time out cleanly (~400-850ms), NOT hang forever, and succeed via Cloud RPC!
    devBridge.gateway.peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        peer_id: "P_train_lan_timeout",
        lan_ips: ["127.0.0.1"],
        lan_tls_port: stalledPort,
        lan_cert_sha256: stalledCert.certSha256,
        updated_at_ms: Date.now() + 200,
      },
      { fromPeer: "P_train_lan_timeout", fromMachine: "training", fromNodeId: cloudNode.nodeId }
    );
    const t0 = Date.now();
    const res1 = await devBridge.gateway.peerSync.refreshPeerDirectory("training", { force: true });
    const elapsed1 = Date.now() - t0;
    assert.ok(stalledHits >= 1, "Stalled LAN server must have been hit first");
    assert.ok(elapsed1 < 2_500, `Stalled LAN must time out fast and fall back to Cloud RPC (took ${elapsed1}ms)`);
    assert.ok(res1?.conversations?.some((c) => c.conversation_id === "train-resilient-001"), "Cloud RPC fallback must return training directory");

    // 3. Second forced refresh MUST ALSO hit LAN, time out cleanly, and succeed (proving #inflightDirFetches was never locked & sockets closed!)
    const res2 = await devBridge.gateway.peerSync.refreshPeerDirectory("training", { force: true });
    assert.ok(stalledHits >= 2, "Second forced refresh must attempt LAN again rather than being stuck");
    assert.ok(res2?.conversations?.some((c) => c.conversation_id === "train-resilient-001"), "Subsequent refresh must never be stuck on zombie inflight promise");
    await waitFor(() => stalledSockets.size === 0, { timeoutMs: 2_000, label: "stalled LAN sockets destroyed cleanly" });
  } finally {
    for (const s of stalledSockets) {
      try { s.destroy(); } catch {}
    }
    await new Promise((r) => stalledSrv.close(() => r()));
    await new Promise((r) => wrongPinSrv.close(() => r()));
    await trainBridge.close().catch(() => {});
    await devBridge.close().catch(() => {});
    await devCore.close().catch(() => {});
    await trainCore.close().catch(() => {});
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.2: RemoteHostAdapter Windows native System.Drawing wallpaper fallback works without ffmpeg (including extensionless TranscodedWallpaper) and rejects corrupt files", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows native System.Drawing fallback test runs on win32");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v172-wp-fallback-"));
  try {
    // 800x800 high-entropy BMP without extension -> exercises scaling (800>720) & multi-tier <=80KiB size stepping!
    const w = 800;
    const h = 800;
    const rowBytes = w * 3;
    const pixelBytes = rowBytes * h;
    const bmp = Buffer.alloc(54 + pixelBytes);
    bmp.write("BM", 0, "ascii");
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(w, 18);
    bmp.writeInt32LE(h, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(pixelBytes, 34);
    let seed = 0x12345678;
    for (let i = 54; i < bmp.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      bmp[i] = (seed >>> 24) & 0xff;
    }

    const extlessPath = path.join(dir, "TranscodedWallpaper");
    await fs.writeFile(extlessPath, bmp);
    const corruptPath = path.join(dir, "CorruptWallpaper");
    await fs.writeFile(corruptPath, Buffer.from("not-an-image-at-all", "utf8"));

    const adapter = new RemoteHostAdapter({
      workDir: path.join(dir, "remote"),
      ffmpegPath: "__nonexistent_catlink_ffmpeg_binary__",
      loadManagedManifest: false,
    });

    const thumb = await adapter.getWallpaperThumbnail({ caps: { wallpaper_path: extlessPath } });
    assert.ok(thumb, "Windows native fallback must scale & step down noisy 800x800 wallpaper without ffmpeg");
    assert.equal(thumb.mime, "image/jpeg");
    assert.ok(thumb.etag.endsWith("j"), "JPEG fallback ETag must carry format discriminator");
    assert.ok(thumb.bytes > 0 && thumb.bytes <= 80 * 1024);
    const raw = await fs.readFile(thumb.filePath);
    assert.equal(raw[0], 0xff);
    assert.equal(raw[1], 0xd8);
    assert.equal(raw[2], 0xff);

    // Verify HTTP endpoint serves true image/jpeg Content-Type (not hardcoded image/webp!)
    const ringStore = new RelayRingStore({ dbPath: path.join(dir, "wp-ring.sqlite") });
    const pool = new CloudRelayPool({
      peerId: "P_wp_http_test",
      machineId: "development",
      clusterSecret: CLUSTER_SECRET,
      ringStore,
      subscribedEntities: [CATLINK_OWNER_ENTITY],
    });
    const fakeHostAdapter = {
      apolloPorts: { https: 47984, http: 47989, web: 47990, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
      resetForStart() {},
      close() {},
      isApolloInstalled: () => false,
      getLanIps: () => [],
      getHostCapabilities: async () => ({ hostname: "test", os: "win32", displays: [], gpus: [], gpu_encoders: [], wallpaper_path: extlessPath }),
      getWallpaperThumbnail: () => adapter.getWallpaperThumbnail({ caps: { wallpaper_path: extlessPath } }),
    };
    const gw = new LocalAppGateway({
      pool,
      authToken: AUTH_TOKEN,
      port: 0,
      bundleWorkDir: path.join(dir, "gw"),
      remoteHostAdapter: fakeHostAdapter,
      remoteConfig: { device_id: "dev_wp_test" },
    });
    await gw.start();
    try {
      const wpRes = await fetch(`${gw.baseUrl}/api/v1/remote/devices/dev_wp_test/wallpaper`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      });
      assert.equal(wpRes.status, 200);
      assert.equal(wpRes.headers.get("content-type"), "image/jpeg");
      assert.equal(wpRes.headers.get("etag"), `"${thumb.etag}"`);
      const bodyBuf = Buffer.from(await wpRes.arrayBuffer());
      assert.equal(bodyBuf.length, thumb.bytes);
    } finally {
      await gw.close();
      await pool.close({ closeRingStore: true });
    }

    const adapter2 = new RemoteHostAdapter({
      workDir: path.join(dir, "remote"),
      ffmpegPath: "__nonexistent_catlink_ffmpeg_binary__",
      loadManagedManifest: false,
    });
    const cached = await adapter2.getWallpaperThumbnail({ caps: { wallpaper_path: extlessPath } });
    assert.equal(cached?.etag, thumb.etag);
    assert.equal(cached?.mime, "image/jpeg");

    const bad = await adapter.getWallpaperThumbnail({ caps: { wallpaper_path: corruptPath } });
    assert.equal(bad, null, "Corrupt non-image wallpaper must fail cleanly and return null");
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.3: /api/v1/profile/stickers single-source-of-truth CRUD (compress, dedupe, export, batch rename, WS, CLI) & PeerSync uac/sudovda + cross-machine /remote/pair", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v173-stickers-peer-"));
  const ring = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_v173_stk",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ring,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
  });

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "gw-work"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteConfig: { device_id: "dev_development", rate_limit_disabled: true },
  });

  try {
    await gw.start();
    const base = gw.baseUrl;
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Seed rich owner profile (must remain 100% intact across all sticker operations!)
    const ownerAvatar = `data:image/webp;base64,${makeValidWebp(120).toString("base64")}`;
    const seedRes = await fetch(`${base}/api/v1/profile/sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        version: 2,
        updated_at_ms: Date.now() - 5000,
        owner_display_name: "主人",
        owner_avatar_data_url: ownerAvatar,
        entity_aliases: { "conv:dev:ag:1": "云中转搭档" },
        my_contact_ids: ["conv:dev:ag:1"],
        theme_mode: "auto",
        custom_stickers: [],
      }),
    });
    assert.equal(seedRes.status, 200);
    const seedJson = await seedRes.json();
    const v0 = seedJson.data.sync_version;

    // Create 2 distinct valid WebP images + 1 large 500x500 BMP (tests auto-compression <= 32 KiB!)
    const webpA = makeValidWebp(180);
    webpA[30] = 0x11;
    const webpB = makeValidWebp(210);
    webpB[30] = 0x22;
    const imgAPath = path.join(dir, "cat_happy.webp");
    const imgBPath = path.join(dir, "cat_sleepy.webp");
    await fs.writeFile(imgAPath, webpA);
    await fs.writeFile(imgBPath, webpB);

    const w = 500;
    const h = 500;
    const bmp = Buffer.alloc(54 + w * h * 3);
    bmp.write("BM", 0, "ascii");
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(w, 18);
    bmp.writeInt32LE(h, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(w * h * 3, 34);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = 54 + (y * w + x) * 3;
        bmp[off] = (x * 2) & 0xff;
        bmp[off + 1] = (y * 2) & 0xff;
        bmp[off + 2] = ((x + y) & 0xff);
      }
    }
    const bigBmpPath = path.join(dir, "big_gradient.bmp");
    await fs.writeFile(bigBmpPath, bmp);

    // 2. Security guard: remote/non-loopback request MUST NOT read local file_path or export_dir!
    const remoteFileRes = await gw.dispatchInternal({
      method: "POST",
      path: "/api/v1/profile/stickers",
      body: { items: [{ file_path: imgAPath, label: "evil" }] },
      authToken: AUTH_TOKEN,
      context: { source: "lan_tls" },
    });
    assert.equal(remoteFileRes.status, 403);
    assert.equal(remoteFileRes.body.error_code, "LOOPBACK_ONLY");

    const remoteExportRes = await gw.dispatchInternal({
      method: "GET",
      path: "/api/v1/profile/stickers",
      query: { export_dir: path.join(dir, "nope") },
      authToken: AUTH_TOKEN,
      context: { source: "lan_tls" },
    });
    assert.equal(remoteExportRes.status, 403);

    // 3. Batch POST add (2 small WebPs + 1 large 750KB BMP compressed to <=32KiB!)
    const addRes = await (
      await fetch(`${base}/api/v1/profile/stickers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          items: [
            { file_path: imgAPath, label: "猫娘开心" },
            { file_path: imgBPath, label: "猫娘犯困" },
            { file_path: bigBmpPath, label: "自动压缩大图" },
          ],
        }),
      })
    ).json();
    assert.equal(addRes.ok, true);
    assert.equal(addRes.data.applied, true);
    assert.equal(addRes.data.sync_version, v0 + 1);
    assert.equal(addRes.data.added.length, 3);
    assert.equal(addRes.data.skipped.length, 0);
    assert.equal(addRes.data.total_stickers, 3);
    for (const s of addRes.data.added) {
      assert.ok(s.approx_bytes > 0 && s.approx_bytes <= 24 * 1024);
    }

    // 4. Duplicate POST is automatically skipped by SHA-256!
    const dupRes = await (
      await fetch(`${base}/api/v1/profile/stickers`, {
        method: "POST",
        headers,
        body: JSON.stringify({ items: [{ file_path: imgAPath, label: "重复图" }] }),
      })
    ).json();
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.data.applied, false);
    assert.equal(dupRes.data.added.length, 0);
    assert.equal(dupRes.data.skipped.length, 1);
    assert.equal(dupRes.data.skipped[0].reason, "duplicate");

    // 5. GET list with ?export_dir writes real files + index.json, and all other profile fields stay intact!
    const exportDir = path.join(dir, "exported-stickers");
    const listRes = await (
      await fetch(`${base}/api/v1/profile/stickers?export_dir=${encodeURIComponent(exportDir)}`, { headers })
    ).json();
    assert.equal(listRes.ok, true);
    assert.equal(listRes.data.count, 3);
    assert.equal(listRes.data.max_profile_bytes, 1024 * 1024);
    assert.ok(existsSync(path.join(exportDir, "index.json")));
    assert.ok(existsSync(listRes.data.stickers[0].exported_path));

    const profAfterAdd = await (await fetch(`${base}/api/v1/profile/sync`, { headers })).json();
    assert.equal(profAfterAdd.data.profile.owner_display_name, "主人");
    assert.equal(profAfterAdd.data.profile.owner_avatar_data_url, ownerAvatar);
    assert.equal(profAfterAdd.data.profile.entity_aliases["conv:dev:ag:1"], "云中转搭档");

    // 6. Single PATCH /:id + Batch PATCH /stickers rename + DELETE /:id
    const id0 = listRes.data.stickers[0].id;
    const id1 = listRes.data.stickers[1].id;
    const id2 = listRes.data.stickers[2].id;
    const patchOne = await (
      await fetch(`${base}/api/v1/profile/stickers/${encodeURIComponent(id0)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ label: "猫娘超级开心" }),
      })
    ).json();
    assert.equal(patchOne.ok, true);
    assert.equal(patchOne.data.sticker.label, "猫娘超级开心");

    const patchBatch = await (
      await fetch(`${base}/api/v1/profile/stickers`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          updates: [
            { id: id1, label: "猫娘揉眼睛" },
            { id: id2, label: "渐变测试图" },
          ],
        }),
      })
    ).json();
    assert.equal(patchBatch.ok, true);
    assert.equal(patchBatch.data.updated.length, 2);

    const delRes = await (
      await fetch(`${base}/api/v1/profile/stickers/${encodeURIComponent(id2)}`, { method: "DELETE", headers })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.data.total_stickers, 2);

    // 7. Run real CLI script end-to-end asynchronously (never block gateway event loop!)
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/catlink-stickers-cli.mjs");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout: cliOut } = await execFileAsync(process.execPath, [cliPath, "list"], {
      encoding: "utf8",
      timeout: 8_000,
      env: { ...process.env, CATLINK_BRIDGE_URL: base, CATLINK_AUTH_TOKEN: AUTH_TOKEN },
    });
    const cliParsed = JSON.parse(cliOut);
    assert.equal(cliParsed.count, 2);
    assert.equal(cliParsed.stickers[0].label, "猫娘超级开心");

    // 7b. Review B regressions:
    //  (i) buildProfileSyncWsData drops duplicate flat spread above 512 KiB so WS frame stays well under 2 MiB
    const { buildProfileSyncWsData } = await import("../src/gateway/http-utils.mjs");
    const bigProfile = { version: 2, blob: "A".repeat(600 * 1024) };
    const wsPayload = buildProfileSyncWsData(bigProfile, { syncVersion: 12, updatedAtMs: Date.now() });
    assert.equal(wsPayload.sync_version, 12);
    assert.equal(wsPayload.profile, bigProfile);
    assert.equal("blob" in wsPayload, false, "Large >512KiB profile must not duplicate top-level fields in WS frame");

    //  (ii) export_dir outside tmp/bundleWorkDir rejected 400; unrelated index.json refused
    const badExportRes = await fetch(
      `${base}/api/v1/profile/stickers?export_dir=${encodeURIComponent(path.parse(dir).root)}`,
      { headers }
    );
    assert.equal(badExportRes.status, 400);
    const foreignDir = path.join(dir, "foreign-dir");
    await fs.mkdir(foreignDir, { recursive: true });
    await fs.writeFile(path.join(foreignDir, "index.json"), JSON.stringify({ unrelated: true }), "utf8");
    const foreignRes = await fetch(
      `${base}/api/v1/profile/stickers?export_dir=${encodeURIComponent(foreignDir)}`,
      { headers }
    );
    assert.equal(foreignRes.status, 400);

    //  (iii) PATCH rejects pure-control/blank labels (400) and short-circuits no-op without bumping sync_version
    const badLabelRes = await fetch(`${base}/api/v1/profile/stickers/${encodeURIComponent(id0)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ label: "\u0007\u0000  \n " }),
    });
    assert.equal(badLabelRes.status, 400);
    const noopPatchRes = await (
      await fetch(`${base}/api/v1/profile/stickers/${encodeURIComponent(id0)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ label: "猫娘超级开心" }),
      })
    ).json();
    assert.equal(noopPatchRes.ok, true);
    assert.equal(noopPatchRes.data.applied, false);

    //  (iv) Mislabelled BMP disguised as data:image/png is detected by magic bytes & transcoded (never passes raw BMP)
    const fakePngDataUrl = `data:image/png;base64,${bmp.toString("base64")}`;
    const bmpAddRes = await (
      await fetch(`${base}/api/v1/profile/stickers`, {
        method: "POST",
        headers,
        body: JSON.stringify({ items: [{ data_url: fakePngDataUrl, label: "魔数校验BMP" }] }),
      })
    ).json();
    assert.equal(bmpAddRes.ok, true);
    assert.equal(bmpAddRes.data.added.length, 1);
    assert.notEqual(bmpAddRes.data.added[0].mime, "image/bmp");

    //  (v) Deleting ALL remaining stickers works cleanly via fine-grained allowed_empty_categories without tripping anti-wipe
    const curList = (await (await fetch(`${base}/api/v1/profile/stickers`, { headers })).json()).data.stickers;
    for (const st of curList) {
      const dr = await fetch(`${base}/api/v1/profile/stickers/${encodeURIComponent(st.id)}`, { method: "DELETE", headers });
      assert.equal(dr.status, 200);
    }
    const afterAllDel = await (await fetch(`${base}/api/v1/profile/stickers`, { headers })).json();
    assert.equal(afterAllDel.data.count, 0);
    // Other profile assets remain 100% untouched!
    const profAfterAllDel = await (await fetch(`${base}/api/v1/profile/sync`, { headers })).json();
    assert.equal(profAfterAllDel.data.profile.owner_avatar_data_url, ownerAvatar);
    assert.equal(profAfterAllDel.data.profile.entity_aliases["conv:dev:ag:1"], "云中转搭档");

    // 8. PeerSync propagates uac_service_installed & sudovda_installed to GET /api/v1/remote/devices
    //    and POST /api/v1/remote/pair proxies cleanly to remote peer!
    const peerSync = gw.peerSync;
    const nowMs = Date.now();
    peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        peer_id: "P_training_catlink_bridge",
        hostname: "TRAINING-GPU-BOX",
        os: "Windows 10.0.26100",
        remote_ready: true,
        apollo_installed: true,
        apollo_running: false,
        uac_service_installed: true,
        sudovda_installed: false,
        lan_ips: ["192.168.199.12"],
        updated_at_ms: nowMs,
      },
      { fromPeer: "P_training_catlink_bridge", fromMachine: "training" }
    );
    const devsRes = await (await fetch(`${base}/api/v1/remote/devices`, { headers })).json();
    const trainDev = devsRes.data.devices.find((d) => d.device_id === "dev_training");
    assert.ok(trainDev, "Remote training device must appear in /remote/devices");
    assert.equal(trainDev.uac_service_installed, true);
    assert.equal(trainDev.sudovda_installed, false);

    // Verify cross-machine /remote/pair routes to peerSync.callPeerRpc for dev_training!
    let capturedRpc = null;
    const origCallPeerRpc = peerSync.callPeerRpc.bind(peerSync);
    peerSync.callPeerRpc = async (machineId, req) => {
      capturedRpc = { machineId, req };
      return { status: 200, body: { ok: true, data: { device_id: "dev_training", paired: true, auto_paired: true } } };
    };
    try {
      const proxiedPair = await (
        await fetch(`${base}/api/v1/remote/pair`, {
          method: "POST",
          headers,
          body: JSON.stringify({ device_id: "dev_training", pin: "2468", client_name: "CatLink-Desktop" }),
        })
      ).json();
      assert.equal(proxiedPair.ok, true);
      assert.equal(proxiedPair.data.paired, true);
      assert.equal(proxiedPair.data.auto_paired, true);
      assert.equal(capturedRpc.machineId, "training");
      assert.equal(capturedRpc.req.path, "/api/v1/remote/pair");
      assert.equal(capturedRpc.req.body.pin, "2468");
      assert.equal(capturedRpc.req.body._proxied, true);
    } finally {
      peerSync.callPeerRpc = origCallPeerRpc;
    }
  } finally {
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.4: Boards create/invite/subscribe (local + cross-machine proxy + 5G allowlist), real member_count & author_title enrichment", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v174-boards-"));
  const ring = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_v174",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ring,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("development")],
  });

  const boardStore = new Map([
    [
      "b-demo-1",
      {
        board_id: "b-demo-1",
        host_machine_id: "development",
        title: "双机巡查协同板",
        member_count: 0,
        latest_floor: 2,
      },
    ],
  ]);
  const boardMembersStore = new Map([
    [
      "b-demo-1",
      [
        {
          member_key: JSON.stringify(["development", "antigravity", "desktop", "11111111-1111-1111-1111-111111111111"]),
          entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
          machine_id: "development",
          host: "antigravity",
          surface: "desktop",
          conversation_id: "11111111-1111-1111-1111-111111111111",
          title: "11111111-1111-1111-1111-111111111111",
          display_name: "11111111-1111-1111-1111-111111111111",
        },
        {
          member_key: JSON.stringify(["development", "catlink", "bridge", "owner-catlink"]),
          entity_id: "conv:development:catlink:owner-catlink",
          machine_id: "development",
          host: "catlink",
          surface: "bridge",
          conversation_id: "owner-catlink",
          title: "主人",
          display_name: "主人",
        },
      ],
    ],
  ]);
  const calls = [];
  const fakeCoreBridge = {
    async getDirectory() {
      return {
        conversations: [
          {
            entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
            machine_id: "development",
            host: "antigravity",
            surface: "desktop",
            conversation_id: "11111111-1111-1111-1111-111111111111",
            title: "云中转维护搭档",
            online: true,
          },
        ],
        boards: [...boardStore.values()].map((b) => ({
          ...b,
          entity_id: `board:${b.host_machine_id}:${b.board_id}`,
          machine_id: b.host_machine_id,
          kind: "board",
        })),
      };
    },
    getCachedBoardMembers(_m, boardId) {
      return boardMembersStore.get(boardId) ?? null;
    },
    async queryBoardMembers({ machineId, boardId }) {
      const list = boardMembersStore.get(boardId) ?? [];
      return { board_id: boardId, host_machine_id: machineId, members: list };
    },
    async readBoardPosts({ boardId }) {
      return {
        board_id: boardId,
        posts: [
          {
            seq: 1,
            floor: 1,
            post_id: "p1",
            author_key: JSON.stringify(["development", "antigravity", "desktop", "11111111-1111-1111-1111-111111111111"]),
            author_title: JSON.stringify(["development", "antigravity", "desktop", "11111111-1111-1111-1111-111111111111"]),
            body: "测试发帖",
            created_at_ms: Date.now(),
          },
          {
            seq: 2,
            floor: 2,
            post_id: "p2",
            author_key: JSON.stringify(["development", "catlink", "bridge", "owner-catlink"]),
            author_title: JSON.stringify(["development", "catlink", "bridge", "owner-catlink"]),
            body: "主人回帖",
            created_at_ms: Date.now(),
          },
        ],
      };
    },
    async createBoard({ title, members }) {
      calls.push({ action: "create", title, members });
      const b = { board_id: "b-new-99", host_machine_id: "development", title, member_count: members.length + 1, latest_floor: 0 };
      boardStore.set(b.board_id, b);
      boardMembersStore.set(b.board_id, []);
      return { board: b };
    },
    async inviteBoardMembers({ machineId, boardId, members }) {
      calls.push({ action: "invite", machineId, boardId, members });
      return { board_id: boardId, invited: members };
    },
    async subscribeBoard({ machineId, boardId, deliveryMode, filterMode }) {
      calls.push({ action: "subscribe", machineId, boardId, deliveryMode, filterMode });
      return { board: boardStore.get(boardId), changed: true };
    },
  };

  const gw = new LocalAppGateway({
    pool,
    coreBridge: fakeCoreBridge,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });

  try {
    await gw.start();
    const base = gw.baseUrl;
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Directory computes real member_count === 2 (NOT 0!)
    const dirRes = await (await fetch(`${base}/api/v1/directory?refresh=1`, { headers })).json();
    assert.equal(dirRes.ok, true);
    const demoBoard = dirRes.data.sections.boards.find((b) => b.board_id === "b-demo-1");
    assert.ok(demoBoard);
    assert.equal(demoBoard.member_count, 2, "member_count must reflect real members.length instead of 0");

    // 2. GET /api/v1/boards/:m/:id/posts resolves raw JSON author_key into human-readable titles!
    const postsRes = await (await fetch(`${base}/api/v1/boards/development/b-demo-1/posts`, { headers })).json();
    assert.equal(postsRes.ok, true);
    assert.equal(postsRes.data.posts[0].author_title, "云中转维护搭档");
    assert.equal(postsRes.data.posts[0].author_entity_id, "conv:development:antigravity:11111111-1111-1111-1111-111111111111");
    assert.equal(postsRes.data.posts[1].author_title, "主人");

    // 3. POST /api/v1/boards creates board and translates conv: strings to 4-field member objects
    const createRes = await (
      await fetch(`${base}/api/v1/boards`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "主人临时拉群",
          members: ["conv:development:antigravity:11111111-1111-1111-1111-111111111111"],
        }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    assert.equal(createRes.data.board_id, "b-new-99");
    assert.equal(createRes.data.entity_id, "board:development:b-new-99");
    assert.deepEqual(calls[0].members, [
      { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "11111111-1111-1111-1111-111111111111" },
    ]);

    // 4. POST /invite and POST /subscribe work cleanly
    const invRes = await (
      await fetch(`${base}/api/v1/boards/development/b-demo-1/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({ members: ["conv:training:antigravity:22222222-2222-2222-2222-222222222222"] }),
      })
    ).json();
    assert.equal(invRes.ok, true);
    assert.equal(calls[1].action, "invite");
    assert.equal(calls[1].members[0].machine_id, "training");

    const subRes = await (
      await fetch(`${base}/api/v1/boards/development/b-demo-1/subscribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_mode: "poll", filter_mode: "all" }),
      })
    ).json();
    assert.equal(subRes.ok, true);
    assert.equal(subRes.data.subscribed, true);

    // 5. Cross-machine POST /api/v1/boards proxies cleanly to target machine via PeerSync
    let proxiedCall = null;
    gw.peerSync.callPeerRpc = async (machineId, req) => {
      proxiedCall = { machineId, req };
      return { status: 200, body: { ok: true, data: { board_id: "b-train-1", machine_id: "training" } } };
    };
    const remoteCreate = await (
      await fetch(`${base}/api/v1/boards`, {
        method: "POST",
        headers,
        body: JSON.stringify({ machine_id: "training", title: "训练机专项群", members: [] }),
      })
    ).json();
    assert.equal(remoteCreate.ok, true);
    assert.equal(proxiedCall.machineId, "training");
    assert.equal(proxiedCall.req.path, "/api/v1/boards");
    assert.equal(proxiedCall.req.body._proxied, true);

    // 6. Verify GET /api/v1/messages/search (SQLite + board posts, excludes SYSTEM_CONTROL & catlink_*, groups by entity)
    const nowTs = Date.now();
    pool.storeLocalMessage({
      targetEntity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
      logicalEntity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
      originKind: ORIGIN_KINDS.HUMAN_OWNER,
      dedupeKey: "search-msg-1",
      msgId: "msg_search_1",
      createdAtMs: nowTs - 2000,
      payload: { body: "主人测试搜索猫猫连线历史消息 A", sender_display: { title: "主人" } },
    });
    pool.storeLocalMessage({
      targetEntity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
      logicalEntity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "search-msg-2",
      msgId: "msg_search_2",
      createdAtMs: nowTs - 1000,
      payload: { body: "猫猫连线历史消息 B 回复确认", sender_display: { title: "云中转维护搭档" } },
    });
    pool.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      dedupeKey: "search-sys-ignore",
      msgId: "msg_sys_ignore",
      createdAtMs: nowTs,
      payload: { op: "catlink_profile_sync", body: "猫猫连线历史消息 内部控制帧绝不可搜出" },
    });

    const searchAllRes = await (
      await fetch(`${base}/api/v1/messages/search?q=${encodeURIComponent("猫猫连线 历史消息")}&limit=50`, { headers })
    ).json();
    assert.equal(searchAllRes.ok, true);
    assert.equal(searchAllRes.data.total_hits, 2, "Must match both chat messages and exclude SYSTEM_CONTROL/catlink_*");
    assert.equal(searchAllRes.data.groups.length, 1);
    assert.equal(searchAllRes.data.groups[0].count, 2);
    assert.equal(searchAllRes.data.hits[0].msg_id, "msg_search_2");

    const searchBoardRes = await (
      await fetch(
        `${base}/api/v1/messages/search?q=${encodeURIComponent("主人回帖")}&entity_id=${encodeURIComponent("board:development:b-demo-1")}`,
        { headers }
      )
    ).json();
    assert.equal(searchBoardRes.ok, true);
    assert.equal(searchBoardRes.data.total_hits, 1);
    assert.equal(searchBoardRes.data.hits[0].sender_title, "主人");
    assert.equal(searchBoardRes.data.hits[0].floor_number, 2);

    // 7. Verify 5G RPC allowlist permits new board & message search routes
    const { isAllowedRemoteRpcRoute } = await import("../src/catlink-rpc.mjs");
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/boards"), true);
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/boards/development/b-demo-1/invite"), true);
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/boards/training/b-train-1/subscribe"), true);
    assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/messages/search"), true);
  } finally {
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.5 Cross-machine Remote Stop timeout (>=35s), instant peer snapshot patch, WS broadcast, LWW guard & ?refresh=1 active probe", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v175-stop-sync-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite"), maxAgeDays: 7 });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("development")],
  });
  pool.getAuthenticatedNodeIds = () => ["cloud-mock-1"];

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: {
      isApolloInstalled: () => true,
      getHostCapabilities: async () => ({
        hostname: "dev-pc",
        os: "win32",
        gpus: [],
        gpu_encoders: [],
        displays: [],
        uac_service_installed: true,
        sudovda_installed: true,
      }),
      getApolloStatus: async () => ({ installed: true, running: false, http_ready: false, web_ready: false, ports: null }),
      getWallpaperThumbnail: async () => null,
      getLanIps: () => ["10.200.0.10"],
      ensureApolloRunning: async () => ({ installed: true, running: true, http_ready: true, web_ready: true }),
      stopApollo: async () => ({ stopped: true }),
      readClipboardText: async () => "",
      writeClipboardText: async () => true,
    },
  });

  const wsEvents = [];
  let wsClient = null;
  try {
    await gw.start();
    gw.peerSync.start();
    const base = gw.baseUrl;
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // Connect a real WS client to observe instant remote_devices_updated & remote_session_state broadcasts
    const wsUrl = `${gw.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`;
    wsClient = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      wsClient.addEventListener("open", () => resolve(), { once: true });
      wsClient.addEventListener("error", (e) => reject(e), { once: true });
    });
    wsClient.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "remote_devices_updated" || msg?.type === "remote_session_state") {
          wsEvents.push(msg);
        }
      } catch {}
    });

    // Seed online training peer with Apollo currently running
    const t0 = Date.now() - 10_000;
    gw.peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        peer_id: "P_training_catlink_bridge",
        hostname: "train-pc",
        os: "win32",
        remote_ready: true,
        apollo_installed: true,
        apollo_running: true,
        uac_service_installed: true,
        sudovda_installed: false,
        active_session_count: 1,
        active_sessions: [{ session_id: "rs_train_1" }],
        updated_at_ms: t0,
      },
      { fromPeer: "P_training_catlink_bridge", fromMachine: "training", fromNodeId: "cloud-mock-1" }
    );

    const recordedCalls = [];
    const remoteStopTs = t0 + 5_000;
    let remoteLiveRunning = false;
    gw.peerSync.callPeerRpc = async (machineId, req) => {
      recordedCalls.push({ machineId, req });
      if (req.path === "/api/v1/remote/session/stop") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              stopped_sessions: 1,
              active_session_count: 0,
              apollo_running: false,
              apollo_stop_action: "stopped_immediately",
              idle_shutdown_sec: 0,
              updated_at_ms: remoteStopTs,
            },
          },
        };
      }
      if (req.path === "/api/v1/remote/session/warmup") {
        return { status: 200, body: { ok: true, data: { warmed: true, apollo_running: false, launching: true } } };
      }
      if (req.path === "/api/v1/remote/pair") {
        return { status: 200, body: { ok: true, data: { paired: true } } };
      }
      if (req.path === "/api/v1/remote/devices") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              devices: [
                {
                  device_id: "dev_training",
                  machine_id: "training",
                  apollo_running: remoteLiveRunning,
                  active_session_count: remoteLiveRunning ? 1 : 0,
                  active_sessions: [],
                  uac_service_installed: true,
                  sudovda_installed: false,
                },
              ],
              updated_at_ms: remoteStopTs + 2_000,
            },
          },
        };
      }
      return { status: 200, body: { ok: true, data: {} } };
    };

    // 1. Proxied POST /api/v1/remote/session/stop MUST use timeoutMs >= 35_000 AND instantly patch peer cache
    wsEvents.length = 0;
    const stopRes = await fetch(`${base}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", immediate: true }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.data.apollo_running, false);

    const stopRpc = recordedCalls.find((c) => c.req.path === "/api/v1/remote/session/stop");
    assert.ok(stopRpc, "Must proxy stop to training peer");
    assert.ok(stopRpc.req.timeoutMs >= 35_000, `Expected stop proxy timeout >= 35000ms, got ${stopRpc.req.timeoutMs}`);

    // Immediately query GET /api/v1/remote/devices WITHOUT ?refresh=1 -> MUST already show apollo_running: false!
    const devAfterStop = await (await fetch(`${base}/api/v1/remote/devices`, { headers })).json();
    const trainAfterStop = devAfterStop.data.devices.find((d) => d.device_id === "dev_training");
    assert.ok(trainAfterStop);
    assert.equal(trainAfterStop.apollo_running, false, "Cached remote peer snapshot must flip to apollo_running=false immediately after stop");
    assert.equal(trainAfterStop.active_session_count, 0);

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      wsEvents.some((e) => e.type === "remote_devices_updated" && e.data?.device_id === "dev_training" && e.data?.apollo_running === false),
      "Must emit WS remote_devices_updated with apollo_running=false"
    );
    assert.ok(
      wsEvents.some((e) => e.type === "remote_session_state" && e.data?.device_id === "dev_training" && e.data?.apollo_running === false),
      "Must emit WS remote_session_state with apollo_running=false"
    );

    // 2. Stale heartbeat predating remoteStopTs MUST NOT revert apollo_running back to true!
    const staleAccepted = gw.peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        apollo_running: true,
        active_session_count: 1,
        updated_at_ms: remoteStopTs - 1_000,
      },
      { fromPeer: "P_training_catlink_bridge", fromMachine: "training", fromNodeId: "cloud-mock-1" }
    );
    assert.equal(staleAccepted, false, "Stale presence frame older than stop timestamp must be rejected");
    assert.equal(gw.peerSync.getRemotePeer("training").apollo_running, false);

    // 3. Newer presence heartbeat on an already-online peer flipping apollo_running -> true MUST emit WS remote_devices_updated
    wsEvents.length = 0;
    const newerAccepted = gw.peerSync.ingestDevicePresence(
      {
        device_id: "dev_training",
        machine_id: "training",
        apollo_running: true,
        active_session_count: 1,
        updated_at_ms: remoteStopTs + 500,
      },
      { fromPeer: "P_training_catlink_bridge", fromMachine: "training", fromNodeId: "cloud-mock-1" }
    );
    assert.equal(newerAccepted, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      wsEvents.some((e) => e.type === "remote_devices_updated" && e.data?.device_id === "dev_training" && e.data?.apollo_running === true),
      "Already-online peer flipping apollo_running must emit WS remote_devices_updated"
    );

    // 4. GET /api/v1/remote/devices?refresh=1 actively probes peer and updates stale apollo_running=true -> false
    remoteLiveRunning = false;
    const refreshedDevs = await (await fetch(`${base}/api/v1/remote/devices?refresh=1`, { headers })).json();
    const trainRefreshed = refreshedDevs.data.devices.find((d) => d.device_id === "dev_training");
    assert.equal(trainRefreshed.apollo_running, false, "?refresh=1 must actively fetch real-time apollo_running from online peer");

    // 5. Verify widened cross-machine warmup (>=18s) and pair (>=32s) proxy timeouts
    await fetch(`${base}/api/v1/remote/session/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", ttl_sec: 45 }),
    });
    await fetch(`${base}/api/v1/remote/pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_training", pin: "1234" }),
    });
    const warmupRpc = recordedCalls.find((c) => c.req.path === "/api/v1/remote/session/warmup");
    const pairRpc = recordedCalls.find((c) => c.req.path === "/api/v1/remote/pair");
    assert.ok(warmupRpc.req.timeoutMs >= 18_000, `Expected warmup proxy timeout >= 18000ms, got ${warmupRpc.req.timeoutMs}`);
    assert.ok(pairRpc.req.timeoutMs >= 32_000, `Expected pair proxy timeout >= 32000ms, got ${pairRpc.req.timeoutMs}`);
  } finally {
    try { wsClient?.close(); } catch {}
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.6 RingStore covering indexes eliminate full-table scans on prune/eviction & keep O(1) size cache exact", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v176-ring-idx-"));
  const dbPath = path.join(dir, "ring.sqlite");
  const ring = new RelayRingStore({ dbPath, maxEntries: 50, maxBytes: 256 * 1024, ttlMs: 60_000 });
  try {
    const baseTs = Date.now();
    for (let i = 0; i < 65; i += 1) {
      ring.putEnvelope(
        {
          msg_id: `msg_idx_${i}`,
          dedupe_key: `dk_idx_${i}`,
          from_peer: "P_dev",
          target_entity: "P_owner",
          origin_kind: "agent_peer",
          created_at_ms: baseTs + i * 10,
          plain_sha256: "a".repeat(64),
          ciphertext_b64: "B".repeat(256),
        },
        baseTs + i * 10
      );
    }
    // Must enforce maxEntries === 50 cleanly via O(1) cache + covering index
    const statsAfterCap = ring.getStats();
    assert.equal(statsAfterCap.envelopes, 50);

    // Delete single envelope + tombstone entity -> O(1) cache must stay exact on subsequent prune
    assert.equal(ring.deleteEnvelope("msg_idx_64"), true);
    ring.mergeTombstones([{ kind: "message", target_id: "msg_idx_63", deleted_at_ms: baseTs + 1000 }]);
    const pruneRes = ring.prune(baseTs + 1000);
    assert.equal(pruneRes.count, 48);
    assert.equal(pruneRes.totalBytes, ring.getStats().totalBytes);

    // Verify SQLite query plans use covering/range indexes (ZERO main-table scans or temp B-tree sorts!)
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const planExp = ro
        .prepare("EXPLAIN QUERY PLAN DELETE FROM envelopes WHERE created_at_ms < 1")
        .all()
        .map((r) => r.detail)
        .join(" | ");
      const planOldest = ro
        .prepare("EXPLAIN QUERY PLAN SELECT msg_id, byte_size FROM envelopes ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT 16")
        .all()
        .map((r) => r.detail)
        .join(" | ");
      const planStats = ro
        .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS total_bytes, COALESCE(MAX(local_cursor_seq), 0) AS max_cursor FROM envelopes")
        .all()
        .map((r) => r.detail)
        .join(" | ");
      const planOrphan = ro
        .prepare("EXPLAIN QUERY PLAN DELETE FROM state_tracks WHERE updated_at_ms < 1 AND msg_id NOT IN (SELECT msg_id FROM envelopes)")
        .all()
        .map((r) => r.detail)
        .join(" | ");

      assert.match(planExp, /idx_envelopes_created_cursor_size/, `deleteExpired must use index, got: ${planExp}`);
      assert.match(planOldest, /COVERING INDEX idx_envelopes_created_cursor_size/, `selectOldestIds must use covering index, got: ${planOldest}`);
      assert.doesNotMatch(planOldest, /TEMP B-TREE/, `selectOldestIds must not use TEMP B-TREE, got: ${planOldest}`);
      assert.match(planStats, /COVERING INDEX idx_envelopes_created_cursor_size/, `getStats must use covering index, got: ${planStats}`);
      assert.match(planOrphan, /idx_state_tracks_updated/, `deleteOrphanStates must use index, got: ${planOrphan}`);
    } finally {
      ro.close();
    }
  } finally {
    ring.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.7 Active Apollo stream guard blocks warmup/cancel/idle kill, multimodal image clipboard (JSON+binary+WS+anti-echo) & @all mentions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v177-stream-clip-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite"), maxAgeDays: 7 });
  const pool = new CloudRelayPool({
    peerId: "P_dev_v177",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("development")],
  });
  pool.getAuthenticatedNodeIds = () => ["cloud-mock-1"];

  // Valid minimal 1x1 PNG buffer
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64"
  );
  let activeStream = true;
  let stopApolloCalls = 0;
  let writtenImageBuf = null;
  let osClipWrites = 0;
  let osClipSeqNum = 1;
  let readSnapshotCalls = 0;
  let watcherOnExit = null;

  const fakeCoreBridge = {
    getCachedBoardMembers: () => [
      { member_key: JSON.stringify(["development", "antigravity", "desktop", "11111111-1111-1111-1111-111111111111"]), title: "搭档A" },
      { member_key: JSON.stringify(["training", "antigravity", "desktop", "22222222-2222-2222-2222-222222222222"]), title: "搭档B" },
      { member_key: JSON.stringify(["development", "catlink", "bridge", "owner-catlink"]), title: "主人" },
    ],
    async getDirectory() { return { conversations: [], boards: [] }; },
  };

  const gw = new LocalAppGateway({
    pool,
    coreBridge: fakeCoreBridge,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: {
      isApolloInstalled: () => true,
      hasActiveApolloStream: async () => activeStream,
      getHostCapabilities: async () => ({
        hostname: "dev-pc",
        os: "win32",
        gpus: [],
        gpu_encoders: [],
        displays: [],
        uac_service_installed: true,
        sudovda_installed: true,
      }),
      getApolloStatus: async () => ({ installed: true, running: true, http_ready: true, web_ready: true, ports: null }),
      apolloPorts: { https: 47984, http: 47989, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
      isClientPaired: async () => true,
      getWallpaperThumbnail: async () => null,
      getLanIps: () => ["10.200.0.10"],
      ensureApolloRunning: async () => ({ installed: true, running: true, http_ready: true, web_ready: true }),
      stopApollo: async () => {
        stopApolloCalls += 1;
        return { stopped: true };
      },
      readClipboardText: async () => "",
      readClipboardSnapshot: async () => {
        readSnapshotCalls += 1;
        return writtenImageBuf
          ? {
              kind: "image",
              mime: "image/png",
              text: "",
              // Simulate Windows GDI+ PNG re-encoding changing bytes while GetClipboardSequenceNumber() stays unchanged!
              imageBuf: Buffer.concat([writtenImageBuf, Buffer.from([0x00, 0x00, 0x00, 0x00])]),
              bytes: writtenImageBuf.length + 4,
              sha256: crypto.createHash("sha256").update(Buffer.concat([writtenImageBuf, Buffer.from([0x00, 0x00, 0x00, 0x00])])).digest("hex"),
              width: 1,
              height: 1,
              seqNum: osClipSeqNum,
            }
          : { kind: "empty", mime: "text/plain", text: "", imageBuf: null, bytes: 0, sha256: crypto.createHash("sha256").update("").digest("hex"), width: null, height: null, seqNum: 1 };
      },
      startClipboardWatcher: (_cb, opts = {}) => {
        watcherOnExit = typeof opts.onExit === "function" ? opts.onExit : null;
        return () => {
          watcherOnExit = null;
        };
      },
      writeClipboardText: async () => {
        osClipWrites += 1;
        osClipSeqNum = 41;
        return { seqNum: osClipSeqNum };
      },
      writeClipboardImage: async (buf) => {
        osClipWrites += 1;
        writtenImageBuf = Buffer.from(buf);
        osClipSeqNum = 42;
        return { seqNum: osClipSeqNum, width: 1, height: 1 };
      },
    },
  });
  const responder = new CatLinkRpcResponder({
    pool,
    gateway: gw,
    authToken: AUTH_TOKEN,
    rpcEntities: [getMachineRpcEntity("development")],
    ownerEntity: CATLINK_OWNER_ENTITY,
  });

  const wsEvents = [];
  let wsClient = null;
  try {
    await gw.start();
    gw.peerSync.start();
    responder.start();
    const base = gw.baseUrl;
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    wsClient = new WebSocket(`${gw.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    await new Promise((resolve, reject) => {
      wsClient.addEventListener("open", () => resolve(), { once: true });
      wsClient.addEventListener("error", (e) => reject(e), { once: true });
    });
    wsClient.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "remote_clipboard") wsEvents.push(msg);
      } catch {}
    });

    // 1. Warmup(ttl=1s) + cancel while Apollo has active stream -> MUST NOT kill Apollo!
    const warmRes = await (
      await fetch(`${base}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttl_sec: 1 }),
      })
    ).json();
    assert.equal(warmRes.ok, true);
    await new Promise((r) => setTimeout(r, 1_150));
    assert.equal(stopApolloCalls, 0, "Warmup expiry MUST NOT kill an active Apollo stream!");

    const cancelRes = await (
      await fetch(`${base}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cancel: true }),
      })
    ).json();
    assert.equal(cancelRes.data.action, "kept_active_stream");
    assert.equal(stopApolloCalls, 0, "Warmup cancel MUST NOT kill an active Apollo stream!");

    // Explicit manual immediate stop MUST still stop Apollo immediately!
    const manualStop = await (
      await fetch(`${base}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ immediate: true }),
      })
    ).json();
    assert.equal(manualStop.ok, true);
    assert.equal(stopApolloCalls, 1, "Explicit immediate stop MUST still stop Apollo when requested by owner");

    // 2. Multimodal clipboard image: binary POST + GET binary + 304 ETag + JSON metadata + include_image=1
    const postBinRes = await fetch(`${base}/api/v1/remote/clipboard/image?origin_device_id=dev_training`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "image/png" },
      body: samplePng,
    });
    assert.equal(postBinRes.status, 200);
    const postBinJson = await postBinRes.json();
    assert.equal(postBinJson.data.kind, "image");
    assert.equal(postBinJson.data.applied, true);
    assert.equal(postBinJson.data.width, 1);
    assert.equal(postBinJson.data.height, 1);
    assert.ok(postBinJson.data.image_url.includes("/api/v1/remote/clipboard/image"));

    const getMeta = await (await fetch(`${base}/api/v1/remote/clipboard?include_image=1`, { headers })).json();
    assert.equal(getMeta.data.kind, "image");
    assert.equal(getMeta.data.seq, postBinJson.data.seq, "GET polling with unchanged Win32 seqNum must NOT echo GDI+ re-encoded image");
    assert.equal(getMeta.data.origin_device_id, "dev_training", "Origin must remain dev_training on GDI+ re-encode echo");
    assert.equal(getMeta.data.image_b64, samplePng.toString("base64"));

    const getBin = await fetch(`${base}/api/v1/remote/clipboard/image`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(getBin.status, 200);
    assert.equal(getBin.headers.get("content-type"), "image/png");
    const gotBuf = Buffer.from(await getBin.arrayBuffer());
    assert.deepEqual(gotBuf, samplePng);

    const get304 = await fetch(`${base}/api/v1/remote/clipboard/image`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "If-None-Match": getBin.headers.get("etag") },
    });
    assert.equal(get304.status, 304);

    // Simulate genuine local user screenshot (Win32 seqNum increments to 43) -> GET immediately captures new origin!
    osClipSeqNum = 43;
    const getNewShot = await (await fetch(`${base}/api/v1/remote/clipboard`, { headers })).json();
    assert.equal(getNewShot.data.kind, "image");
    assert.equal(getNewShot.data.origin_device_id, "dev_development");
    assert.equal(getNewShot.data.seq, postBinJson.data.seq + 1);

    // 2b. Watcher fast-path: active session with watcher + seeded baseline MUST serve GET /clipboard from memory (0 OS spawns) unless ?refresh=1 or watcher exits!
    const prepRes = await (
      await fetch(`${base}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ client_name: "CatLink-Desktop" }),
      })
    ).json();
    assert.equal(prepRes.ok, true);
    await new Promise((r) => setTimeout(r, 40));
    const readsBeforeFastPath = readSnapshotCalls;
    const fastClip = await (await fetch(`${base}/api/v1/remote/clipboard`, { headers })).json();
    assert.equal(fastClip.ok, true);
    assert.equal(readSnapshotCalls, readsBeforeFastPath, "Active watcher GET /clipboard MUST serve memory cache with 0 PowerShell spawns!");
    const forcedClip = await (await fetch(`${base}/api/v1/remote/clipboard?refresh=1`, { headers })).json();
    assert.equal(forcedClip.ok, true);
    assert.equal(readSnapshotCalls, readsBeforeFastPath + 1, "GET /clipboard?refresh=1 MUST bypass cache and read OS clipboard");
    // Simulate unexpected watcher child exit -> automatically falls back to live OS read!
    assert.equal(typeof watcherOnExit, "function");
    watcherOnExit();
    const fallbackClip = await (await fetch(`${base}/api/v1/remote/clipboard`, { headers })).json();
    assert.equal(fallbackClip.ok, true);
    assert.equal(readSnapshotCalls, readsBeforeFastPath + 2, "Unexpected watcher exit MUST gracefully fall back to live OS read");
    await fetch(`${base}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: prepRes.data.session_id, immediate: true }),
    });

    // 3. Peer Bridge inbound image clipboard notification forwards to local WS WITHOUT mutating idle OS clipboard!
    const osWritesBefore = osClipWrites;
    wsEvents.length = 0;
    const imgSha = crypto.createHash("sha256").update(samplePng).digest("hex");
    const peerTs = Date.now();
    const imgProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_REMOTE_CLIPBOARD, "dev_training", "9", {
      origin_device_id: "dev_training",
      kind: "image",
      mime: "image/png",
      bytes: samplePng.length,
      sha256: imgSha,
      updated_at_ms: peerTs,
    });
    pool.emit("message", {
      msg_id: "sys_peer_clip_img_1",
      from_peer: "P_training_catlink_bridge",
      from_machine: "training",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
      created_at_ms: peerTs,
      payload: {
        op: CATLINK_OP_REMOTE_CLIPBOARD,
        body: "",
        meta: {
          device_id: "dev_training",
          origin_device_id: "dev_training",
          seq: 9,
          kind: "image",
          mime: "image/png",
          bytes: samplePng.length,
          width: 1,
          height: 1,
          sha256: imgSha,
          updated_at_ms: peerTs,
          sync_proof_v2: imgProof,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(osClipWrites, osWritesBefore, "Peer desktop Bridge frame must NEVER auto-overwrite idle OS clipboard");
    assert.ok(
      wsEvents.some((e) => e.data?.device_id === "dev_training" && e.data?.kind === "image" && e.data?.sha256 === imgSha),
      "Peer desktop Bridge image clipboard must forward lightweight metadata to local WS for active desktop_remote window"
    );

    // 4. Board @all mention normalization expands all non-owner members without duplicates
    const { CatLinkDirectoryService } = await import("../src/gateway/directory-service.mjs");
    const dirSvc = new CatLinkDirectoryService({ pool, coreBridge: fakeCoreBridge, ownerSyncEntity: CATLINK_OWNER_ENTITY });
    const expanded = await dirSvc.normalizeBoardMentions({ machineId: "development", boardId: "b-1", mentions: ["@all", "全体成员"] });
    assert.equal(expanded.length, 2, "@all must expand all active AI members once without owner-catlink");
    dirSvc.close();
  } finally {
    responder.stop();
    try { wsClient?.close(); } catch {}
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.8.0 (Batch 0 + Batch 1): Manifest dynamic remote_relay, display_name/rpc_entity, dual-track privacy (A+B), topology alarm & 4-layer recovery", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v180-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const dynamicCertHex = "d".repeat(64);
  const signedManifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 12,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "cloud-dynamic-3",
        endpoints: [{ host: "10.200.0.88", port: 443, high_bandwidth: true, servername: "catrelay-v1.internal" }],
        cert_sha256: "c".repeat(64),
        state: "ACTIVE",
        priority: 120,
        remote_relay: {
          port: 8443,
          sni: "custom-remote.internal",
          cert_sha256: dynamicCertHex,
        },
      },
    ],
    entities: {},
    tombstones: [],
  });
  const pool = new CloudRelayPool({
    peerId: "P_lab_gpu_catlink_bridge",
    machineId: "lab-gpu-4090",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    initialManifest: signedManifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("lab-gpu-4090")],
  });
  pool.getAuthenticatedNodeIds = () => ["cloud-dynamic-3"];

  const ddOptions = [];
  let curtainStarts = 0;
  let curtainStops = 0;
  let curtainOnEvent = null;
  let curtainActive = false;
  let topoPhysicalActive = 0;
  let topoVirtualActive = 1;
  let restoreDisplayCalls = 0;
  let activeStream = false;

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    localDisplayName: "实验室 4090 GPU",
    remoteConfig: {
      display_name: "实验室 4090 GPU",
      privacy_topology_first_check_ms: 80,
      privacy_topology_interval_ms: 120,
    },
    remoteHostAdapter: {
      isApolloInstalled: () => true,
      hasActiveApolloStream: async () => activeStream,
      getHostCapabilities: async () => ({
        hostname: "lab-4090",
        os: "Windows 11",
        gpus: ["NVIDIA GeForce RTX 4090", "SudoMaker Virtual Display Adapter"],
        gpu_encoders: ["nvenc"],
        displays: [{ id: "\\\\.\\DISPLAY1", width: 2560, height: 1440, refresh_hz: 120, primary: true }],
        uac_service_installed: true,
        sudovda_installed: true,
        privacy_curtain_supported: true,
      }),
      getApolloStatus: async () => ({ installed: true, running: true, http_ready: true, web_ready: true, ports: null }),
      apolloPorts: { https: 47984, http: 47989, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
      isClientPaired: async () => true,
      listApolloApps: async () => [
        { name: "Desktop", uuid: "u1", virtual_display: false },
        { name: "Virtual Desktop (20:9)", uuid: "u2", virtual_display: true },
      ],
      getWallpaperThumbnail: async () => null,
      getLanIps: () => ["10.200.0.25"],
      ensureApolloRunning: async () => ({ installed: true, running: true, http_ready: true, web_ready: true }),
      stopApollo: async () => ({ stopped: true }),
      setApolloDisplayDeviceOption: async (opt) => {
        ddOptions.push(opt);
        return { ok: true, option: opt };
      },
      startPrivacyCurtain: async ({ onEvent } = {}) => {
        curtainStarts += 1;
        curtainActive = true;
        curtainOnEvent = onEvent;
        return {
          ok: true,
          pid: 99999,
          startedAtMs: Date.now(),
          isActive: () => curtainActive,
          stop: () => {
            if (curtainActive) {
              curtainActive = false;
              curtainStops += 1;
            }
          },
        };
      },
      queryDisplayTopology: async () => ({
        ok: true,
        total_active: topoPhysicalActive + topoVirtualActive,
        physical_active_count: topoPhysicalActive,
        virtual_active_count: topoVirtualActive,
        sudovda_active: topoVirtualActive > 0,
        displays: [],
      }),
      restorePhysicalDisplays: async () => {
        restoreDisplayCalls += 1;
        topoPhysicalActive = 1;
        topoVirtualActive = 0;
        return { ok: true, method: "extend", physical_active_count: 1 };
      },
      readClipboardText: async () => "",
      writeClipboardText: async () => ({ seqNum: 1 }),
    },
  });

  const privacyWsEvents = [];
  let wsClient = null;
  try {
    await gw.start();
    // Wait briefly for startup recovery guard (since physical_active_count starts at 0 & virtual=1 with no stream -> MUST auto-restore!)
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(restoreDisplayCalls >= 1, "Startup recovery ironclad guard MUST restore physical displays when orphaned virtual display left active!");
    assert.equal(topoPhysicalActive, 1);

    const base = gw.baseUrl;
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    wsClient = new WebSocket(`${gw.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    await new Promise((resolve, reject) => {
      wsClient.addEventListener("open", () => resolve(), { once: true });
      wsClient.addEventListener("error", (e) => reject(e), { once: true });
    });
    wsClient.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "remote_privacy_state") privacyWsEvents.push(msg.data);
      } catch {}
    });

    // 1. Batch 0: Dynamic Manifest remote_relay + display_name + rpc_entity + privacy capabilities
    const devRes = await (await fetch(`${base}/api/v1/remote/devices`, { headers })).json();
    assert.equal(devRes.ok, true);
    const localDev = devRes.data.devices[0];
    assert.equal(localDev.display_name, "实验室 4090 GPU");
    assert.equal(localDev.rpc_entity, "L_catlink_rpc:lab-gpu-4090");
    assert.equal(localDev.privacy_supported, true);
    assert.deepEqual(localDev.privacy_modes, ["virtual_exclusive", "capture_exempt_curtain"]);
    assert.equal(localDev.privacy_active, false);
    assert.equal(localDev.privacy_mode, "none");
    assert.equal(localDev.relay_nodes.length, 1);
    assert.equal(localDev.relay_nodes[0].node_id, "cloud-dynamic-3");
    assert.equal(localDev.relay_nodes[0].port, 8443);
    assert.equal(localDev.relay_nodes[0].sni, "custom-remote.internal");
    assert.equal(localDev.relay_nodes[0].cert_sha256, dynamicCertHex);

    // 2. Batch 1 Mode A: POST /api/v1/remote/prepare alias with privacy_mode="virtual_exclusive" + physical display wake-up alarm!
    ddOptions.length = 0;
    privacyWsEvents.length = 0;
    topoPhysicalActive = 0;
    topoVirtualActive = 1;
    const prepRes = await (
      await fetch(`${base}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ client_name: "CatLink-Desktop", privacy_mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(prepRes.ok, true);
    assert.equal(prepRes.data.privacy_active, true);
    assert.equal(prepRes.data.privacy_mode, "virtual_exclusive");
    assert.equal(prepRes.data.recommended_app_name, "Virtual Desktop (20:9)");
    assert.ok(ddOptions.includes("ensure_only_display"), "Mode A MUST configure Apollo ensure_only_display");

    // Simulate physical display unexpectedly lighting up mid-session -> topology monitor pushes privacy_lost alarm!
    topoPhysicalActive = 1;
    await new Promise((r) => setTimeout(r, 260));
    assert.ok(
      privacyWsEvents.some((e) => e.privacy_lost === true && e.reason === "physical_display_active"),
      "Topology monitor MUST emit remote_privacy_state privacy_lost when physical screen wakes unexpectedly"
    );

    // 3. Batch 1 Mode B: Live switch via POST /api/v1/remote/privacy + local escape hotkey
    privacyWsEvents.length = 0;
    const enableB = await (
      await fetch(`${base}/api/v1/remote/privacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: true, mode: "capture_exempt_curtain" }),
      })
    ).json();
    assert.equal(enableB.ok, true);
    assert.equal(enableB.data.privacy_active, true);
    assert.equal(enableB.data.privacy_mode, "capture_exempt_curtain");
    assert.equal(curtainStarts, 1);

    // Simulate owner pressing Ctrl+Alt+Shift+End local escape hotkey -> instant deactivation + WS alarm
    curtainOnEvent?.({ event: "escaped_by_hotkey" });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(
      privacyWsEvents.some((e) => e.privacy_active === false && e.privacy_lost === true && e.reason === "escaped_by_hotkey"),
      "Escape hotkey MUST clear privacy_active and emit WS remote_privacy_state"
    );

    // Re-enable Mode B then verify immediate session stop cleans up curtain & restores Apollo disabled + physical screen!
    await fetch(`${base}/api/v1/remote/privacy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true, mode: "capture_exempt_curtain" }),
    });
    assert.equal(curtainActive, true);
    topoPhysicalActive = 0;
    const restoresBeforeStop = restoreDisplayCalls;
    const stopRes = await (
      await fetch(`${base}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: prepRes.data.session_id, immediate: true }),
      })
    ).json();
    assert.equal(stopRes.ok, true);
    assert.equal(curtainActive, false, "Session stop MUST terminate privacy curtain");
    assert.ok(curtainStops >= 1);
    assert.ok(restoreDisplayCalls > restoresBeforeStop, "Session stop MUST restore physical displays if none are active");
    assert.equal(ddOptions[ddOptions.length - 1], "disabled", "Apollo dd_configuration_option MUST reset to disabled");

    // 4. Verify 5G RPC allowlist accepts /api/v1/remote/prepare & /api/v1/remote/privacy
    const { isAllowedRemoteRpcRoute } = await import("../src/catlink-rpc.mjs");
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/remote/prepare"), true);
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/remote/privacy"), true);
  } finally {
    try { wsClient?.close(); } catch {}
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.8.0 P0-1 regression: real RemoteHostAdapter.setApolloDisplayDeviceOption NEVER POSTs /api/config & preserves full sunshine.conf", async () => {
  const { RemoteHostAdapter } = await import("../src/gateway/remote-host-adapter.mjs");
  const https = await import("node:https");
  const { execFileSync } = await import("node:child_process");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v180-conf-"));
  const apolloDir = path.join(dir, "apollo");
  const cfgDir = path.join(apolloDir, "config");
  await fs.mkdir(cfgDir, { recursive: true });
  const confPath = path.join(cfgDir, "sunshine.conf");

  // Realistic Apollo sunshine.conf with UTF-8 BOM + 10 essential keys + duplicate legacy dd_configuration_option lines
  const initialConf = [
    "\uFEFFdd_configuration_option = disabled",
    "port = 47989",
    "origin_web_ui_allowed = pc",
    "file_state = C:/demo/sunshine_state.json",
    "credentials_file = C:/demo/sunshine_state.json",
    "file_apps = C:/demo/apps.json",
    "log_path = C:/demo/sunshine.log",
    "pkey = C:/demo/credentials/cakey.pem",
    "cert = C:/demo/credentials/cacert.pem",
    "upnp = disabled",
    "min_threads = 2",
    "dd_configuration_option = verify_only",
    "",
  ].join("\r\n");
  await fs.writeFile(confPath, initialConf, "utf8");

  // Spin up a real local HTTPS server pretending to be live Apollo WebUI; fail immediately if POST /api/config is EVER called!
  const mockApiCalls = [];
  let httpsServer = null;
  let mockPort = 0;
  try {
    const certInfo = generateSelfSignedCert({ commonName: "127.0.0.1" });
    httpsServer = https.createServer({ key: certInfo.keyPem, cert: certInfo.certPem }, (req, res) => {
      mockApiCalls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "true" }));
    });
    await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
    mockPort = httpsServer.address().port;

    const adapter = new RemoteHostAdapter({
      workDir: dir,
      apolloDir,
      apolloExe: path.join(apolloDir, "sunshine.exe"),
      apolloApiUrl: mockPort > 0 ? `https://127.0.0.1:${mockPort}` : "https://127.0.0.1:47990",
      apolloUsername: "demo",
      apolloPassword: "demo-password",
    });

    // 1. Concurrent async updates must serialize cleanly, preserve all 10 keys, deduplicate dd_configuration_option & NEVER hit POST /api/config
    const [r1, r2] = await Promise.all([
      adapter.setApolloDisplayDeviceOption("ensure_only_display"),
      adapter.setApolloDisplayDeviceOption("ensure_only_display"),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r1.changed, true);
    assert.equal(r2.ok, true);
    assert.equal(r2.changed, false);
    assert.equal(
      mockApiCalls.filter((c) => c.startsWith("POST /api/config")).length,
      0,
      "MUST NEVER POST partial JSON to Apollo /api/config (would wipe sunshine.conf!)"
    );

    const afterEnable = await fs.readFile(confPath, "utf8");
    assert.equal(afterEnable.startsWith("\uFEFF"), false, "UTF-8 BOM must be stripped cleanly");
    for (const requiredLine of [
      "port = 47989",
      "origin_web_ui_allowed = pc",
      "file_state = C:/demo/sunshine_state.json",
      "credentials_file = C:/demo/sunshine_state.json",
      "file_apps = C:/demo/apps.json",
      "log_path = C:/demo/sunshine.log",
      "pkey = C:/demo/credentials/cakey.pem",
      "cert = C:/demo/credentials/cacert.pem",
      "upnp = disabled",
      "min_threads = 2",
    ]) {
      assert.ok(afterEnable.includes(requiredLine), `sunshine.conf MUST preserve verbatim line: ${requiredLine}`);
    }
    const ddMatches = afterEnable.match(/^\s*dd_configuration_option\s*=.*$/gm) ?? [];
    assert.equal(ddMatches.length, 1, "Must keep exactly ONE dd_configuration_option line");
    assert.equal(ddMatches[0].trim(), "dd_configuration_option = ensure_only_display");

    // 2. Synchronous atomic reset (used by close()) must flush disabled cleanly with zero leftover .tmp files
    const syncRes = adapter.setApolloDisplayDeviceOptionSync("disabled");
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.changed, true);
    const afterSync = await fs.readFile(confPath, "utf8");
    const ddMatchesAfter = afterSync.match(/^\s*dd_configuration_option\s*=.*$/gm) ?? [];
    assert.equal(ddMatchesAfter.length, 1);
    assert.equal(ddMatchesAfter[0].trim(), "dd_configuration_option = disabled");
    assert.ok(afterSync.includes("port = 47989"));
    assert.ok(afterSync.includes("file_apps = C:/demo/apps.json"));

    const leftovers = (await fs.readdir(cfgDir)).filter((f) => f.includes(".tmp."));
    assert.equal(leftovers.length, 0, "Zero .tmp files may remain in apollo/config");
    adapter.close();
  } finally {
    if (httpsServer) await new Promise((r) => httpsServer.close(r));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.8.0 adversarial P0 regressions: active-session Mode A recovery, immediate:false curtain lift, slow-start curtain abort, prepare failure rollback, PIN preserve & real-binary 5G privacy fanout", async () => {
  const { CATLINK_PEER_SYNC_ENTITY } = await import("../src/protocol.mjs");
  const binPath = findRelayServerBinary();
  assert.ok(binPath, "cat-relay-server binary must exist for real-binary adversarial test");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v180-adv-"));
  const ddLog = [];
  let ddCurrent = "disabled";
  let topoPhysical = 0;
  let topoVirtual = 1;
  let restoreCalls = 0;
  let curtainStarts = 0;
  let curtainStops = 0;
  let curtainActive = false;
  let slowCurtainDelayMs = 0;
  let slowCurtainAborted = false;
  let failNextCurtain = false;
  let failNextPin = false;
  let apolloStopCalls = 0;
  let apolloStartCalls = 0;
  let apolloRunning = false;

  const createMockAdapter = () => ({
    isApolloInstalled: () => true,
    hasActiveApolloStream: async () => false,
    getHostCapabilities: async () => ({
      hostname: "adv-host",
      os: "Windows 11",
      gpus: ["RTX 5070 Ti", "SudoMaker Virtual Display Adapter"],
      gpu_encoders: ["nvenc"],
      displays: [{ id: "\\\\.\\DISPLAY1", width: 2560, height: 1440, refresh_hz: 240, primary: true }],
      uac_service_installed: true,
      sudovda_installed: true,
      privacy_curtain_supported: true,
    }),
    getApolloStatus: async () => ({
      installed: true,
      running: apolloRunning,
      http_ready: apolloRunning,
      web_ready: apolloRunning,
      ports: null,
    }),
    apolloPorts: { https: 47984, http: 47989, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
    isClientPaired: async () => true,
    pairApolloPin: async () => {
      if (failNextPin) {
        failNextPin = false;
        throw new Error("Simulated PIN failure");
      }
      return { accepted: true, status_code: 200, message: "ok" };
    },
    listApolloApps: async () => [
      { name: "Desktop", uuid: "u1", virtual_display: false },
      { name: "Virtual Desktop (20:9)", uuid: "u2", virtual_display: true },
    ],
    getWallpaperThumbnail: async () => null,
    getLanIps: () => ["127.0.0.1"],
    ensureApolloRunning: async () => {
      apolloStartCalls += 1;
      apolloRunning = true;
      return { installed: true, running: true, http_ready: true, web_ready: true, launched: true };
    },
    stopApollo: async () => {
      apolloStopCalls += 1;
      apolloRunning = false;
      return { stopped: true };
    },
    setApolloDisplayDeviceOption: async (opt) => {
      const changed = ddCurrent !== opt;
      ddCurrent = opt;
      ddLog.push(opt);
      return { ok: true, option: opt, changed, updated_file: true };
    },
    setApolloDisplayDeviceOptionSync: (opt) => {
      const changed = ddCurrent !== opt;
      ddCurrent = opt;
      ddLog.push(`sync:${opt}`);
      return { ok: true, option: opt, changed, updated_file: true };
    },
    startPrivacyCurtain: async ({ signal } = {}) => {
      curtainStarts += 1;
      if (failNextCurtain) {
        failNextCurtain = false;
        return { ok: false, error_code: "PRIVACY_CURTAIN_UNSUPPORTED", error_message: "simulated unsupported" };
      }
      if (slowCurtainDelayMs > 0) {
        const delayMs = slowCurtainDelayMs;
        slowCurtainDelayMs = 0;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, delayMs);
          if (signal) {
            signal.addEventListener(
              "abort",
              () => {
                slowCurtainAborted = true;
                clearTimeout(t);
                resolve();
              },
              { once: true }
            );
          }
        });
        if (signal?.aborted) {
          return { ok: false, error_code: "PRIVACY_CURTAIN_ABORTED", error_message: "aborted" };
        }
      }
      let alive = true;
      curtainActive = true;
      return {
        ok: true,
        pid: 88000 + curtainStarts,
        startedAtMs: Date.now(),
        isActive: () => alive,
        stop: async () => {
          if (alive) {
            alive = false;
            curtainActive = false;
            curtainStops += 1;
          }
        },
      };
    },
    queryDisplayTopology: async () => ({
      ok: true,
      total_active: topoPhysical + topoVirtual,
      physical_active_count: topoPhysical,
      virtual_active_count: topoVirtual,
      sudovda_active: topoVirtual > 0,
      displays: [],
    }),
    restorePhysicalDisplays: async () => {
      restoreCalls += 1;
      topoPhysical = 1;
      topoVirtual = 0;
      return { ok: true, method: "SDC_TOPOLOGY_EXTEND", physical_active_count: 1 };
    },
    readClipboardText: async () => "",
    writeClipboardText: async () => ({ seqNum: 1 }),
  });

  // Spin up real Rust cat-relay-server + dual peer Bridges (dev & train) to verify cross-machine 5G privacy fanout & LWW!
  const srv = await startRelayServerNode(binPath, dir, "node-priv-1");
  const storeDev = new RelayRingStore({ dbPath: path.join(dir, "dev.sqlite") });
  const storeTrain = new RelayRingStore({ dbPath: path.join(dir, "train.sqlite") });
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: srv.nodeId,
        endpoints: [{ host: "127.0.0.1", port: srv.port, high_bandwidth: true }],
        cert_sha256: srv.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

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
      privacy_topology_first_check_ms: 80,
      privacy_topology_interval_ms: 100,
    },
    remoteHostAdapter: createMockAdapter(),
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

  let wsDev = null;
  const devPrivacyEvents = [];
  const devOwnerInboxEvents = [];

  try {
    await poolDev.start();
    await poolTrain.start();
    await waitFor(
      () => poolDev.getAuthenticatedNodeIds().length > 0 && poolTrain.getAuthenticatedNodeIds().length > 0,
      { timeoutMs: 8_000, label: "dual pools authenticated" }
    );
    await gwDev.start();
    await gwTrain.start();
    rpcDev.start();
    rpcTrain.start();
    await gwDev.peerSync.start();
    await gwTrain.peerSync.start();
    // Wait for presence discovery
    for (let i = 0; i < 40; i++) {
      if (gwDev.peerSync.getRemotePeer("training")) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(gwDev.peerSync.getRemotePeer("training"), "dev must discover training peer");

    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    wsDev = new WebSocket(`${gwDev.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    await new Promise((resolve, reject) => {
      wsDev.addEventListener("open", () => resolve(), { once: true });
      wsDev.addEventListener("error", (e) => reject(e), { once: true });
    });
    wsDev.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "remote_privacy_state") devPrivacyEvents.push(msg.data);
        if (msg?.type === "owner_notification") devOwnerInboxEvents.push(msg.data);
      } catch {}
    });

    // 1. P0-5: Invalid privacy_mode on /prepare MUST return 400 REMOTE_INVALID
    const badPrep = await fetch(`${gwTrain.baseUrl}/api/v1/remote/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ privacy_mode: "bogus_mode" }),
    });
    assert.equal(badPrep.status, 400);

    // 2. P0-5: Failed /prepare after writing ensure_only_display MUST rollback dd_configuration_option to disabled!
    failNextPin = true;
    const failedPrep = await fetch(`${gwTrain.baseUrl}/api/v1/remote/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ privacy_mode: "virtual_exclusive", pin: "1234" }),
    });
    assert.notEqual(failedPrep.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ddCurrent, "disabled", "Failed prepare MUST rollback sunshine.conf to disabled");

    // 3. P0-1 (warmup reload) + P0-2 (cross-machine /prepare emits remote_privacy_state) + App P0-1 (5G frame)
    apolloRunning = true; // Simulate warmed-up Apollo with disabled in memory
    apolloStopCalls = 0;
    topoPhysical = 0;
    topoVirtual = 1;
    devPrivacyEvents.length = 0;
    const crossPrep = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", privacy_mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(crossPrep.ok, true);
    assert.equal(crossPrep.data.privacy_active, true);
    assert.equal(crossPrep.data.privacy_mode, "virtual_exclusive");
    assert.ok(apolloStopCalls >= 1, "Warmed-up Apollo MUST restart when dd_configuration_option changed!");
    assert.ok(
      devPrivacyEvents.some((e) => e.device_id === "dev_training" && e.privacy_active === true && e.privacy_mode === "virtual_exclusive"),
      "Cross-machine /prepare MUST emit WS remote_privacy_state on dev!"
    );

    // 4. App P0-2: Subsequent /prepare with PIN or omitted privacy_mode MUST preserve active privacy!
    const pinPrep = await (
      await fetch(`${gwTrain.baseUrl}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ pin: "5678" }),
      })
    ).json();
    assert.equal(pinPrep.ok, true);
    assert.equal(pinPrep.data.privacy_active, true, "PIN pairing /prepare without privacy_mode MUST preserve active privacy");
    assert.equal(pinPrep.data.privacy_mode, "virtual_exclusive");

    // 5. App P0-1: Physical display wakes up on training -> 5G P_owner `catlink_remote_privacy_state` reaches dev WS & NEVER pollutes owner:inbox!
    devPrivacyEvents.length = 0;
    topoPhysical = 1;
    for (let i = 0; i < 25; i++) {
      if (devPrivacyEvents.some((e) => e.device_id === "dev_training" && e.privacy_lost === true && e.reason === "physical_display_active")) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(
      devPrivacyEvents.some((e) => e.device_id === "dev_training" && e.privacy_lost === true && e.reason === "physical_display_active"),
      "Real-time 5G catlink_remote_privacy_state alarm MUST arrive on peer WS!"
    );
    assert.equal(devOwnerInboxEvents.length, 0, "catlink_remote_privacy_state MUST NEVER leak into owner:inbox!");

    // 6. P0-1 / P0-2: Mid-session (sessions.size > 0!) Mode A -> Mode B MUST call restorePhysicalDisplays!
    topoPhysical = 0;
    topoVirtual = 1;
    const restoresBeforeSwitch = restoreCalls;
    const switchB = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/privacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", enabled: true, mode: "capture_exempt_curtain" }),
      })
    ).json();
    assert.equal(switchB.ok, true);
    assert.equal(switchB.data.privacy_mode, "capture_exempt_curtain");
    assert.ok(restoreCalls > restoresBeforeSwitch, "Switching Mode A -> Mode B mid-session MUST restore physical display!");

    // 7. P0-4 & P0-3: Non-immediate session stop (`immediate: false`) MUST IMMEDIATELY lift Mode B curtain & update peer LWW cache!
    assert.equal(curtainActive, true);
    const stopNonImm = await (
      await fetch(`${gwDev.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_training", immediate: false, idle_shutdown_sec: 45 }),
      })
    ).json();
    assert.equal(stopNonImm.ok, true);
    assert.equal(stopNonImm.data.privacy_active, false, "Stop response MUST include privacy_active=false");
    assert.equal(curtainActive, false, "immediate:false session stop MUST lift Mode B curtain immediately without waiting 45s!");
    const devListAfterStop = await (await fetch(`${gwDev.baseUrl}/api/v1/remote/devices`, { headers })).json();
    const trainAfterStop = devListAfterStop.data.devices.find((d) => d.device_id === "dev_training");
    assert.equal(trainAfterStop.privacy_active, false, "Peer cache MUST NOT stay stuck at privacy_active=true after proxied stop!");

    // 8. P0-3: Slow curtain start aborted by concurrent session/stop MUST NOT mount orphan black curtain!
    await fetch(`${gwTrain.baseUrl}/api/v1/remote/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    slowCurtainDelayMs = 250;
    slowCurtainAborted = false;
    const startSlowPromise = fetch(`${gwTrain.baseUrl}/api/v1/remote/privacy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true, mode: "capture_exempt_curtain" }),
    }).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 40));
    await fetch(`${gwTrain.baseUrl}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ immediate: true }),
    });
    const slowRes = await startSlowPromise;
    assert.equal(slowRes.ok, false, "Aborted slow curtain start must not report success");
    assert.equal(slowCurtainAborted, true, "AbortSignal must immediately cancel slow curtain spawn");
    assert.equal(curtainActive, false, "Zero orphan curtain allowed after concurrent stop!");

    // 9. P0-5: Curtain failure during /prepare MUST surface privacy_warning (never silent 200 null)
    failNextCurtain = true;
    const warnPrep = await (
      await fetch(`${gwTrain.baseUrl}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ privacy_mode: "capture_exempt_curtain" }),
      })
    ).json();
    assert.equal(warnPrep.ok, true);
    assert.equal(warnPrep.data.privacy_active, false);
    assert.equal(warnPrep.data.privacy_warning, "PRIVACY_CURTAIN_UNSUPPORTED");

    // 10. P0-1/P0-2: Active-session disable of virtual_exclusive MUST call restorePhysicalDisplays!
    await fetch(`${gwTrain.baseUrl}/api/v1/remote/privacy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true, mode: "virtual_exclusive" }),
    });
    topoPhysical = 0;
    topoVirtual = 1;
    const restoresBeforeDisable = restoreCalls;
    const disableA = await (
      await fetch(`${gwTrain.baseUrl}/api/v1/remote/privacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: false }),
      })
    ).json();
    assert.equal(disableA.ok, true);
    assert.equal(disableA.data.privacy_active, false);
    assert.ok(restoreCalls > restoresBeforeDisable, "Disabling Mode A while session active MUST restore physical display!");
  } finally {
    try { wsDev?.close(); } catch {}
    rpcDev.stop();
    rpcTrain.stop();
    await gwDev.close().catch(() => {});
    await gwTrain.close().catch(() => {});
    await poolDev.close({ closeRingStore: true }).catch(() => {});
    await poolTrain.close({ closeRingStore: true }).catch(() => {});
    await srv.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.1 hybrid-GPU laptop Mode A regression: SMKD1CE classification, startup grace anti-false-alarm, automatic CCD virtual-exclusive self-heal & post-achieved non-fighting alert", async () => {
  // 1. SudoVDA EDID (DISPLAY#SMKD1CE#...) MUST classify as virtual + sudovda even with HDMI output_technology=5 and AMD iGPU adapter_name!
  const sudoCls = classifyWin32Display({
    friendly_name: "CatLink-Mobile",
    adapter_name: "AMD Radeon(TM) Graphics",
    device_path: "\\\\?\\DISPLAY#SMKD1CE#1&15ecd195&0&UID258#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}",
    adapter_path: "\\\\?\\ROOT#DISPLAY#0001#{5b45201d-f2f2-4f3b-85bb-30ff1f953599}",
    output_technology: 5,
  });
  assert.equal(sudoCls.is_sudovda, true, "DISPLAY#SMKD1CE# must classify as is_sudovda=true");
  assert.equal(sudoCls.is_virtual, true, "DISPLAY#SMKD1CE# must classify as is_virtual=true");

  const physCls = classifyWin32Display({
    friendly_name: "Generic PnP Monitor",
    adapter_name: "AMD Radeon(TM) Graphics",
    device_path: "\\\\?\\DISPLAY#LEN8A92#5&dc4af83&0&UID256#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}",
    adapter_path: "\\\\?\\PCI#VEN_1002&DEV_1638#{5b45201d-f2f2-4f3b-85bb-30ff1f953599}",
    // Simulate Windows 10 Clone mode where GDI EnumDisplayDevices("\\.\DISPLAY1", 0) returns the cloned SudoVDA monitor_id!
    monitor_id: "MONITOR\\SMKD1CE\\{4d36e96e-e325-11ce-bfc1-08002be10318}\\0003",
    output_technology: 0x80000000,
  });
  assert.equal(physCls.is_sudovda, false, "Physical eDP panel LEN8A92 must stay is_sudovda=false even if Clone GDI monitor_id says SMKD1CE");
  assert.equal(physCls.is_virtual, false, "Physical eDP panel LEN8A92 must stay is_virtual=false even if Clone GDI monitor_id says SMKD1CE");

  // 2. Startup grace window prevents premature physical_display_active while Moonlight is still handshaking,
  //    then auto-enforces CCD virtual-only as soon as SudoVDA arrives in Clone mode (phys=1, virt=1 -> phys=0, virt=1),
  //    and NEVER fights the user if physical display is later re-enabled externally!
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1101-laptop-privacy-"));
  const pool = new CloudRelayPool({
    peerId: "P_dev_laptop_test",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStorePath: ":memory:",
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  let topoPhysical = 1;
  let topoVirtual = 0; // Initially 0 while Moonlight handshakes
  let enforceCalls = 0;
  let activeStream = true;
  const privacyEvents = [];
  let wsClient = null;

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteConfig: {
      privacy_topology_first_check_ms: 80,
      privacy_topology_interval_ms: 100,
      privacy_topology_grace_ms: 600,
    },
    remoteHostAdapter: {
      isApolloInstalled: () => true,
      hasActiveApolloStream: async () => activeStream,
      getHostCapabilities: async () => ({
        hostname: "dev-laptop",
        os: "Windows 10.0.19045",
        gpus: ["AMD Radeon(TM) Graphics", "NVIDIA GeForce RTX 3050 Laptop GPU", "SudoMaker Virtual Display Adapter"],
        gpu_encoders: ["amf", "nvenc"],
        displays: [{ id: "\\\\.\\DISPLAY1", width: 2560, height: 1600, refresh_hz: 120, primary: true }],
        uac_service_installed: true,
        sudovda_installed: true,
        privacy_curtain_supported: true,
      }),
      getApolloStatus: async () => ({ installed: true, running: true, http_ready: true, web_ready: true, ports: null }),
      apolloPorts: { https: 47984, http: 47989, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
      isClientPaired: async () => true,
      listApolloApps: async () => [
        { name: "Desktop", uuid: "u1", virtual_display: false },
        { name: "Virtual Desktop (20:9)", uuid: "u2", virtual_display: true },
      ],
      getWallpaperThumbnail: async () => null,
      getLanIps: () => ["192.0.2.10"],
      ensureApolloRunning: async () => ({ installed: true, running: true, http_ready: true, web_ready: true }),
      stopApollo: async () => ({ stopped: true }),
      setApolloDisplayDeviceOption: async (opt) => ({ ok: true, option: opt, changed: false }),
      queryDisplayTopology: async () => ({
        ok: true,
        total_active: topoPhysical + topoVirtual,
        physical_active_count: topoPhysical,
        virtual_active_count: topoVirtual,
        sudovda_active: topoVirtual > 0,
        displays: [],
      }),
      enforceVirtualExclusiveDisplay: async () => {
        enforceCalls += 1;
        if (topoVirtual <= 0) {
          return { ok: false, error_code: "VIRTUAL_DISPLAY_NOT_FOUND", found_virtual: false, physical_active_count: topoPhysical, virtual_active_count: 0 };
        }
        topoPhysical = 0;
        return { ok: true, found_virtual: true, return_code: 0, physical_active_count: 0, virtual_active_count: topoVirtual, sudovda_active: true, displays: [] };
      },
      restorePhysicalDisplays: async () => {
        topoPhysical = 1;
        return { ok: true, return_code: 0, method: "SDC_TOPOLOGY_EXTEND", physical_active_count: 1 };
      },
      readClipboardText: async () => "",
      writeClipboardText: async () => ({ seqNum: 1 }),
    },
  });

  try {
    await gw.start();
    wsClient = new WebSocket(`${gw.wsUrl}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    await new Promise((resolve, reject) => {
      wsClient.addEventListener("open", resolve, { once: true });
      wsClient.addEventListener("error", reject, { once: true });
    });
    wsClient.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "remote_privacy_state") privacyEvents.push(msg.data);
      } catch {}
    });

    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    const prep = await (
      await fetch(`${gw.baseUrl}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ privacy_mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(prep.ok, true);
    assert.equal(prep.data.privacy_mode, "virtual_exclusive");

    // Wait 200ms while SudoVDA hasn't appeared yet (inside 600ms grace window): MUST NOT emit premature physical_display_active!
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(enforceCalls, 0, "Must not call enforceVirtualExclusiveDisplay while SudoVDA has not appeared");
    assert.equal(
      privacyEvents.some((e) => e.reason === "physical_display_active"),
      false,
      "Must NOT emit premature physical_display_active alarm during Moonlight handshake grace window"
    );

    // Simulate Apollo creating SudoVDA in Windows 10 Clone mode (physical=1, virtual=1)
    topoVirtual = 1;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(enforceCalls, 1, "Must automatically invoke enforceVirtualExclusiveDisplay once SudoVDA arrives cloned");
    assert.equal(topoPhysical, 0, "Physical display must be turned off by CCD self-heal");
    assert.equal(
      privacyEvents.some((e) => e.reason === "physical_display_active"),
      false,
      "Self-healed hardware blanking must stay silent and green with zero false alarm"
    );

    // Now simulate user manually pressing Win+P to re-light physical screen AFTER privacy was achieved:
    // Must emit real-time physical_display_active alert WITHOUT fighting the user via another enforce call!
    topoPhysical = 1;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(enforceCalls, 1, "Must NOT fight the user by calling enforceVirtualExclusiveDisplay again after achieved");
    assert.equal(
      privacyEvents.some((e) => e.privacy_lost === true && e.reason === "physical_display_active"),
      true,
      "Must emit real-time physical_display_active alert when physical screen turns back on post-achievement"
    );

    // Clicking Retry (/api/v1/remote/privacy enabled=true mode=virtual_exclusive) MUST immediately re-enforce & clear warning!
    const retryRes = await (
      await fetch(`${gw.baseUrl}/api/v1/remote/privacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: true, mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.data.privacy_warning, null, "Explicit Retry when SudoVDA is live must self-heal and clear warning");
    assert.equal(topoPhysical, 0);
    assert.equal(enforceCalls, 2);
  } finally {
    try { wsClient?.close(); } catch {}
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.2 virtual display DPI auto-sync: normalizeWin32DpiPercent, physical DPI caching, enforceVirtualExclusiveDisplay targetDpiPercent passthrough & Apollo-managed syncVirtualDisplayDpi idempotency", async () => {
  assert.equal(normalizeWin32DpiPercent(150), 150);
  assert.equal(normalizeWin32DpiPercent(148), 150);
  assert.equal(normalizeWin32DpiPercent(125), 125);
  assert.equal(normalizeWin32DpiPercent(100), 100);
  assert.equal(normalizeWin32DpiPercent(0), 0);
  assert.equal(normalizeWin32DpiPercent(99), 0);
  assert.equal(normalizeWin32DpiPercent(600), 0);
  assert.equal(normalizeWin32DpiPercent(NaN), 0);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1102-dpi-sync-"));
  const pool = new CloudRelayPool({
    peerId: "P_dev_dpi_test",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStorePath: ":memory:",
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  // Scenario A: Apollo itself blanks physical display (Extend/Win11 or remembered layout),
  // leaving virtual display at 100% DPI while physical display was 150% DPI before blanking.
  let topoPhysical = 1;
  let topoVirtual = 0;
  let virtualDpi = 100;
  const syncCalls = [];
  const enforceCalls = [];

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteConfig: {
      privacy_topology_first_check_ms: 60,
      privacy_topology_interval_ms: 80,
      privacy_topology_grace_ms: 500,
    },
    remoteHostAdapter: {
      isApolloInstalled: () => true,
      hasActiveApolloStream: async () => true,
      getHostCapabilities: async () => ({
        hostname: "dpi-host",
        os: "Windows 10.0.19045",
        gpus: ["AMD Radeon(TM) Graphics", "SudoMaker Virtual Display Adapter"],
        gpu_encoders: ["amf"],
        displays: [{ id: "\\\\.\\DISPLAY1", width: 2560, height: 1600, refresh_hz: 120, primary: true }],
        uac_service_installed: true,
        sudovda_installed: true,
        privacy_curtain_supported: true,
      }),
      getApolloStatus: async () => ({ installed: true, running: true, http_ready: true, web_ready: true, ports: null }),
      apolloPorts: { https: 47984, http: 47989, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
      isClientPaired: async () => true,
      listApolloApps: async () => [{ name: "Virtual Desktop (20:9)", uuid: "u2", virtual_display: true }],
      getWallpaperThumbnail: async () => null,
      getLanIps: () => ["192.0.2.10"],
      ensureApolloRunning: async () => ({ installed: true, running: true, http_ready: true, web_ready: true }),
      stopApollo: async () => ({ stopped: true }),
      setApolloDisplayDeviceOption: async (opt) => ({ ok: true, option: opt, changed: false }),
      queryDisplayTopology: async () => ({
        ok: true,
        total_active: topoPhysical + topoVirtual,
        physical_active_count: topoPhysical,
        virtual_active_count: topoVirtual,
        sudovda_active: topoVirtual > 0,
        physical_primary_dpi_percent: topoPhysical > 0 ? 150 : 0,
        virtual_dpi_percent: topoVirtual > 0 ? virtualDpi : 0,
        displays: [],
      }),
      enforceVirtualExclusiveDisplay: async (opts = {}) => {
        enforceCalls.push(opts);
        topoPhysical = 0;
        if (opts.targetDpiPercent) virtualDpi = opts.targetDpiPercent;
        return {
          ok: true,
          found_virtual: true,
          return_code: 0,
          detected_physical_dpi_percent: 150,
          applied_dpi_percent: virtualDpi,
          virtual_dpi_percent: virtualDpi,
          physical_active_count: 0,
          virtual_active_count: topoVirtual,
          sudovda_active: true,
          displays: [],
        };
      },
      syncVirtualDisplayDpi: async (opts = {}) => {
        syncCalls.push(opts);
        const before = virtualDpi;
        virtualDpi = opts.targetDpiPercent;
        return {
          ok: true,
          return_code: 0,
          target_dpi_percent: opts.targetDpiPercent,
          before_dpi_percent: before,
          after_dpi_percent: virtualDpi,
          changed: before !== virtualDpi,
        };
      },
      restorePhysicalDisplays: async () => {
        topoPhysical = 1;
        return { ok: true, return_code: 0, method: "SDC_TOPOLOGY_EXTEND", physical_active_count: 1 };
      },
      readClipboardText: async () => "",
      writeClipboardText: async () => ({ seqNum: 1 }),
    },
  });

  try {
    await gw.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    // Start virtual_exclusive while physical screen (150% DPI) is still lit -> caches physical DPI = 150
    const prep = await (
      await fetch(`${gw.baseUrl}/api/v1/remote/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ privacy_mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(prep.ok, true);

    // Simulate Apollo itself switching directly to virtual-only (physical=0, virtual=1, virtualDpi=100)
    topoPhysical = 0;
    topoVirtual = 1;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(syncCalls.length, 1, "Must call syncVirtualDisplayDpi once when Apollo blanks physical screen with virtual DPI=100%");
    assert.equal(syncCalls[0].targetDpiPercent, 150, "Must pass cached physical primary DPI 150% to syncVirtualDisplayDpi");
    assert.equal(virtualDpi, 150);

    // Subsequent topology ticks must stay idempotent and NOT call syncVirtualDisplayDpi repeatedly
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(syncCalls.length, 1, "Must NOT repeatedly call syncVirtualDisplayDpi after already synced");

    // Scenario B: Clone mode retry -> enforceVirtualExclusiveDisplay receives cached targetDpiPercent=150
    topoPhysical = 1;
    virtualDpi = 100;
    const retryRes = await (
      await fetch(`${gw.baseUrl}/api/v1/remote/privacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: true, mode: "virtual_exclusive" }),
      })
    ).json();
    assert.equal(retryRes.ok, true);
    assert.equal(enforceCalls.length, 1);
    assert.equal(enforceCalls[0].targetDpiPercent, 150, "enforceVirtualExclusiveDisplay must receive targetDpiPercent=150");
    assert.equal(virtualDpi, 150);
    assert.equal(syncCalls.length, 1, "Should skip redundant syncVirtualDisplayDpi when enforce already applied 150%");
  } finally {
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.4 RingStore tiered eviction & legacy purge+VACUUM: flooding large system_control/L_catlink_rpc frames NEVER evicts genuine chat history", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1104-ring-guard-"));
  const dbPath = path.join(dir, "ring.sqlite");
  const store = new RelayRingStore({
    dbPath,
    maxEntries: 20,
    maxBytes: 24 * 1024,
    maxSystemControlEntries: 4,
    maxSystemControlBytes: 6 * 1024,
    ttlMs: 365 * 24 * 60 * 60 * 1000,
  });

  try {
    const baseTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const chatIds = [];
    for (let i = 0; i < 10; i += 1) {
      const msgId = `msg_real_chat_${i}`;
      chatIds.push(msgId);
      store.putEnvelope(
        {
          msg_id: msgId,
          dedupe_key: `dedupe_${msgId}`,
          from_peer: i % 2 === 0 ? "P_dev_catlink_bridge" : "P_agent_peer",
          from_machine: "development",
          target_entity: CATLINK_OWNER_ENTITY,
          origin_kind: i % 2 === 0 ? ORIGIN_KINDS.HUMAN_OWNER : ORIGIN_KINDS.AGENT_PEER,
          created_at_ms: baseTs + i * 1000,
          compression: "none",
          nonce_hex: "00".repeat(12),
          ciphertext_b64: Buffer.from(`real chat message #${i}`).toString("base64"),
          plain_sha256: crypto.createHash("sha256").update(`chat-${i}`).digest("hex"),
        },
        baseTs + i * 1000,
        { logicalEntity: "conv:development:antigravity:test-conv-1" }
      );
    }

    // Flood 30 oversized SYSTEM_CONTROL & L_catlink_rpc frames (each >2 KiB, total >60 KiB >> 24 KiB maxBytes)
    const bigBlob = "X".repeat(2200);
    for (let i = 0; i < 30; i += 1) {
      const isRpcEntity = i % 3 === 0;
      const msgId = `msg_ctl_flood_${i}`;
      store.putEnvelope(
        {
          msg_id: msgId,
          dedupe_key: `dedupe_${msgId}`,
          from_peer: "P_dev_catlink_bridge",
          from_machine: "development",
          target_entity: isRpcEntity ? getMachineRpcEntity("development") : CATLINK_OWNER_ENTITY,
          origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
          created_at_ms: baseTs + 100_000 + i * 1000,
          compression: "none",
          nonce_hex: "00".repeat(12),
          ciphertext_b64: Buffer.from(bigBlob).toString("base64"),
          plain_sha256: crypto.createHash("sha256").update(`ctl-${i}`).digest("hex"),
        },
        baseTs + 100_000 + i * 1000
      );
    }

    // 1. ALL 10 genuine chat envelopes MUST survive untouched!
    for (const id of chatIds) {
      assert.ok(store.getEnvelope(id), `Genuine chat ${id} must NEVER be evicted by system_control flood`);
    }
    const visibleChat = store.listEnvelopes({
      targetEntity: CATLINK_OWNER_ENTITY,
      excludeSystemControl: true,
      limit: 50,
    });
    assert.equal(visibleChat.length, 10);

    // 2. getRangeSummary() must strictly exclude ephemeral system_control / L_catlink_rpc rows
    const summary = store.getRangeSummary({ entities: [CATLINK_OWNER_ENTITY], minCreatedAtMs: 0 });
    assert.equal(summary.total_count, 10, "RangeSummary must only hash genuine chat, never system_control");

    // 3. purgeEphemeralSystemControl must remove remaining control frames, record ignored IDs, and VACUUM file
    const residualStats = store.getStats();
    assert.ok(residualStats.envelopes > 10, "Some bounded residual system_control rows should exist before purge");
    assert.ok(residualStats.envelopes <= 14, "Tier-1 cap must keep residual system_control rows <= 4");

    const purged = store.purgeEphemeralSystemControl({
      recordIgnored: true,
      vacuum: true,
      vacuumMinRows: 1,
    });
    assert.equal(purged.removed, residualStats.envelopes - 10);
    assert.equal(purged.vacuumed, true);
    assert.equal(store.getStats().envelopes, 10, "Only the 10 genuine chat rows should remain after purge");
    assert.equal(store.isIgnoredEphemeral("msg_ctl_flood_29"), true, "Purged control msg_id must be cached in ignored_ephemeral_ids");

    // 4. Large-scale startup VACUUM compaction check on a bloated legacy file
    const bigStorePath = path.join(dir, "legacy-bloated.sqlite");
    const bigStore = new RelayRingStore({
      dbPath: bigStorePath,
      maxEntries: 2048,
      maxBytes: 64 * 1024 * 1024,
      maxSystemControlEntries: 1024,
      maxSystemControlBytes: 32 * 1024 * 1024,
    });
    try {
      const hugePayload = Buffer.alloc(16 * 1024, 0x41).toString("base64");
      for (let i = 0; i < 60; i += 1) {
        bigStore.putEnvelope({
          msg_id: `msg_legacy_ctl_${i}`,
          dedupe_key: `legacy_ctl_${i}`,
          from_peer: "P_dev_catlink_bridge",
          target_entity: CATLINK_OWNER_ENTITY,
          origin_kind: ORIGIN_KINDS.SYSTEM_CONTROL,
          created_at_ms: Date.now() - 1000 + i,
          compression: "none",
          nonce_hex: "00".repeat(12),
          ciphertext_b64: hugePayload,
          plain_sha256: crypto.createHash("sha256").update(`leg-${i}`).digest("hex"),
        });
      }
      bigStore.putEnvelope(
        {
          msg_id: "msg_legacy_survivor_chat",
          dedupe_key: "legacy_survivor_chat",
          from_peer: "P_dev_catlink_bridge",
          target_entity: CATLINK_OWNER_ENTITY,
          origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
          created_at_ms: Date.now(),
          compression: "none",
          nonce_hex: "00".repeat(12),
          ciphertext_b64: Buffer.from("keep me").toString("base64"),
          plain_sha256: crypto.createHash("sha256").update("keep").digest("hex"),
        },
        Date.now(),
        { logicalEntity: "conv:development:antigravity:survivor" }
      );
      const sizeBefore = (await fs.stat(bigStorePath)).size;
      const heal = bigStore.purgeEphemeralSystemControl({
        recordIgnored: true,
        vacuum: true,
        vacuumMinRows: 256,
        vacuumMinBytes: 512 * 1024,
      });
      const sizeAfter = (await fs.stat(bigStorePath)).size;
      assert.equal(heal.removed, 60);
      assert.equal(heal.vacuumed, true, "VACUUM must trigger via vacuumMinBytes threshold in single call");
      assert.ok(sizeAfter < sizeBefore / 2, `Expected VACUUM to shrink DB (${sizeBefore} -> ${sizeAfter})`);
      assert.ok(bigStore.getEnvelope("msg_legacy_survivor_chat"), "Real chat survivor must remain intact after VACUUM");
    } finally {
      bigStore.close();
    }
  } finally {
    store.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.4 Real Binary E2E RangeSync isolation: cloud SYSTEM_CONTROL/catlink_rpc_reply & L_catlink_rpc never pollute ringStore and ignored_ephemeral_ids prevents redundant re-fetch", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1104-rsync-e2e-"));
  const cloudNode = await startRelayServerNode(binPath, dir, "v1104-cloud-1", 100);
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: cloudNode.nodeId,
        state: "ACTIVE",
        priority: 100,
        endpoints: [{ host: "127.0.0.1", port: cloudNode.port }],
        cert_sha256: cloudNode.certSha256,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const peerARing = new RelayRingStore({ dbPath: path.join(dir, "peer-a.sqlite") });
  const peerA = new CloudRelayPool({
    peerId: "P_dev_v1104_sender",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: peerARing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
  });

  const peerBRingPath = path.join(dir, "peer-b.sqlite");
  let peerBRing = null;
  let peerB = null;

  try {
    await peerA.start();
    await waitFor(() => peerA.getAuthenticatedNodeIds().length === 1, { timeoutMs: 6000, label: "peerA auth" });

    // 1. Seed cloud with BOTH genuine chat AND oversized SYSTEM_CONTROL frames (catlink_rpc_reply + device_presence + L_catlink_rpc)
    const chatAck = await peerA.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: "conv:development:antigravity:precious-history",
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "v1104-real-chat-1",
      payload: {
        op: "owner_outbound",
        source: "antigravity/desktop/precious-history",
        recipients: [CATLINK_OWNER_ENTITY],
        body: "Precious historical message that must survive RangeSync!",
        meta: { conversation_entity: "conv:development:antigravity:precious-history" },
      },
    });
    assert.ok(chatAck.msg_id);

    const bigReplyAck = await peerA.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      dedupeKey: "v1104-big-rpc-reply",
      payload: {
        op: "catlink_rpc_reply",
        source: "P_dev_v1104_sender",
        recipients: [CATLINK_OWNER_ENTITY],
        body: JSON.stringify({ ok: true, status: 200, body: "Z".repeat(160 * 1024) }),
        meta: { rpc_id: "rpc_huge_01" },
      },
    });
    assert.ok(bigReplyAck.msg_id);

    const rpcReqAck = await peerA.sendMessage({
      targetEntity: getMachineRpcEntity("development"),
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      dedupeKey: "v1104-rpc-req",
      payload: {
        op: "catlink_rpc_req",
        source: "P_mobile_client",
        recipients: [getMachineRpcEntity("development")],
        body: JSON.stringify({ method: "GET", path: "/api/v1/directory" }),
      },
    });
    assert.ok(rpcReqAck.msg_id);

    // Confirm sender's own ringStore stayed clean (only 1 genuine chat row)
    assert.equal(peerARing.getStats().envelopes, 1, "Sender ringStore must never store SYSTEM_CONTROL frames");

    // 2. Connect fresh Peer B subscribed to P_owner + L_catlink_rpc* and run RangeSync!
    peerBRing = new RelayRingStore({ dbPath: peerBRingPath });
    peerB = new CloudRelayPool({
      peerId: "P_train_v1104_receiver",
      machineId: "training",
      role: "machine",
      clusterSecret: CLUSTER_SECRET,
      ringStore: peerBRing,
      initialManifest: manifest,
      subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
    });
    await peerB.start();
    await waitFor(() => peerB.getAuthenticatedNodeIds().length === 1, { timeoutMs: 6000, label: "peerB auth" });
    const sync1 = await peerB.triggerRangeSyncAll();
    assert.equal(sync1.length, 1);
    assert.equal(sync1[0].ok, true);

    // 3. Peer B MUST have ONLY the 1 genuine chat row, ZERO system_control rows, and cached bigReplyAck.msg_id as ignored!
    assert.equal(peerBRing.getStats().envelopes, 1, "Peer B RangeSync must store ONLY genuine chat, zero SYSTEM_CONTROL");
    assert.ok(peerBRing.getEnvelope(chatAck.msg_id), "Peer B must have synced the genuine chat envelope");
    assert.equal(peerBRing.getEnvelope(bigReplyAck.msg_id), null, "Oversized catlink_rpc_reply must NOT enter ringStore");
    assert.equal(peerBRing.getEnvelope(rpcReqAck.msg_id), null, "L_catlink_rpc request must NOT enter ringStore");
    assert.equal(
      peerBRing.isIgnoredEphemeral(bigReplyAck.msg_id),
      true,
      "Dropped cloud SYSTEM_CONTROL msg_id must be cached in ignored_ephemeral_ids"
    );

    // 4. Reconnect Peer B with same SQLite store -> RangeSync must skip already-ignored ephemeral IDs (zero re-fetch)!
    await peerB.close({ closeRingStore: true });
    peerB = null;
    peerBRing = new RelayRingStore({ dbPath: peerBRingPath });
    peerB = new CloudRelayPool({
      peerId: "P_train_v1104_receiver",
      machineId: "training",
      role: "machine",
      clusterSecret: CLUSTER_SECRET,
      ringStore: peerBRing,
      initialManifest: manifest,
      subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, getMachineRpcEntity("development")],
    });
    await peerB.start();
    await waitFor(() => peerB.getAuthenticatedNodeIds().length === 1, { timeoutMs: 6000, label: "peerB reconnect auth" });
    const sync2 = await peerB.triggerRangeSyncAll();
    assert.equal(sync2[0].ok, true);
    assert.equal(sync2[0].fetchedEnvelopes, 0);
    assert.equal(peerBRing.getStats().envelopes, 1, "Reconnect RangeSync must keep ringStore clean with 1 chat row");
  } finally {
    if (peerB) await peerB.close({ closeRingStore: true }).catch(() => {});
    else if (peerBRing) peerBRing.close();
    await peerA.close({ closeRingStore: true }).catch(() => {});
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.5 HTTP & LAN Pinned-TLS keepAliveTimeout=65s prevents premature 5s FIN stale-socket races", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1105-keepalive-"));
  const certPair = generateSelfSignedCert({ commonName: "catlink-lan-keepalive-test" });
  const keyPath = path.join(dir, "lan.key.pem");
  const certPath = path.join(dir, "lan.cert.pem");
  await fs.writeFile(keyPath, certPair.keyPem, "utf8");
  await fs.writeFile(certPath, certPair.certPem, "utf8");

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [],
    entities: {},
    tombstones: [],
  });
  const bridge = await startCatLinkBridge({
    peer_id: "P_dev_keepalive_test",
    machine_id: "development",
    auth_token: AUTH_TOKEN,
    listen_port: 0,
    connect_cloud: false,
    work_dir: dir,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    lan_tls: { enabled: true, host: "127.0.0.1", port: 0, key_pem_path: keyPath, cert_pem_path: certPath },
  });

  try {
    // 1. Verify local HTTP server advertises Keep-Alive: timeout=65 & bridge_version 1.10.5
    const httpProbe = await new Promise((resolve, reject) => {
      const u = new URL(`${bridge.runtimeInfo.base_url}/api/v1/health`);
      const req = http.request(
        { host: u.hostname, port: u.port, path: u.pathname, method: "GET", headers: { Connection: "keep-alive" } },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(httpProbe.status, 200);
    assert.equal(httpProbe.body.bridge_version, "3.1.10");
    assert.match(String(httpProbe.headers["keep-alive"] || ""), /\btimeout=65\b/, "Local HTTP server must set keepAliveTimeout=65s");

    // 2. Verify LAN Pinned-TLS HTTPS server advertises Keep-Alive: timeout=65
    const lanPort = bridge.runtimeInfo.lan_tls.port;
    const httpsProbe = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: lanPort,
          path: "/api/v1/health",
          method: "GET",
          rejectUnauthorized: false,
          headers: { Connection: "keep-alive" },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(httpsProbe.status, 200);
    assert.equal(httpsProbe.body.bridge_version, "3.1.10");
    assert.match(String(httpsProbe.headers["keep-alive"] || ""), /\btimeout=65\b/, "LAN HTTPS server must set keepAliveTimeout=65s");
  } finally {
    await bridge.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v1.10.6 RangeSync backfill skips bogus stage-2 MACHINE_RECEIVED & owner-outbound auto-generates chat-thumbs with has_thumb=true", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v1106-thumb-stage2-"));
  const cloudNode = await startRelayServerNode(binPath, dir, "v1106-cloud-1", 100);
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: cloudNode.nodeId,
        state: "ACTIVE",
        priority: 100,
        endpoints: [{ host: "127.0.0.1", port: cloudNode.port }],
        cert_sha256: cloudNode.certSha256,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const devRing = new RelayRingStore({ dbPath: path.join(dir, "dev.sqlite") });
  const devPool = new CloudRelayPool({
    peerId: "P_dev_v1106",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: devRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const stagedDir = path.join(dir, "staged");
  await fs.mkdir(stagedDir, { recursive: true });
  const gw = new LocalAppGateway({
    pool: devPool,
    authToken: AUTH_TOKEN,
    internalToken: INTERNAL_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    allowedStagedRoots: [stagedDir],
  });

  const trainRing = new RelayRingStore({ dbPath: path.join(dir, "train.sqlite") });
  const trainPool = new CloudRelayPool({
    peerId: "P_train_v1106",
    machineId: "training",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: trainRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  try {
    await devPool.start();
    await waitFor(() => devPool.getAuthenticatedNodeIds().length === 1, { timeoutMs: 6000, label: "devPool auth" });
    await gw.start();

    // 1. Seed a backfilled historical owner message (created 2 days ago, msg_in_bf_ prefix) AND a fresh live message
    const oldTs = Date.now() - 48 * 60 * 60 * 1000;
    const backfillStored = devPool.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: "conv:development:antigravity:hist-conv-1",
      originKind: ORIGIN_KINDS.HUMAN_OWNER,
      msgId: "msg_in_bf_deadbeef00112233445566778899",
      dedupeKey: "hist-bf-1",
      createdAtMs: oldTs,
      payload: {
        op: "message",
        source: "P_dev_v1106",
        recipients: ["conv:development:antigravity:hist-conv-1"],
        body: "Historical message from 48 hours ago",
        meta: { conversation_entity: "conv:development:antigravity:hist-conv-1" },
      },
    });
    assert.equal(backfillStored.inserted, true);

    // Push backfilled message up to cloud via RangeSync
    await devPool.triggerRangeSyncAll();

    // Also push a fresh real-time owner message (created just now)
    const freshAck = await devPool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: "conv:development:antigravity:hist-conv-1",
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "fresh-live-1",
      payload: {
        op: "owner_outbound",
        source: "antigravity/desktop/hist-conv-1",
        recipients: [CATLINK_OWNER_ENTITY],
        body: "Fresh real-time reply",
        meta: { conversation_entity: "conv:development:antigravity:hist-conv-1" },
      },
    });

    // Bring training peer online -> RangeSync pulls both messages
    await trainPool.start();
    await waitFor(() => trainPool.getAuthenticatedNodeIds().length === 1, { timeoutMs: 6000, label: "trainPool auth" });
    await trainPool.triggerRangeSyncAll();
    await waitFor(() => Boolean(trainRing.getEnvelope(backfillStored.msg_id) && trainRing.getEnvelope(freshAck.msg_id)), {
      timeoutMs: 5000,
      label: "training peer synced both messages",
    });

    // Assert: backfilled historical msg MUST have ZERO stage-2 state_tracks from training peer,
    // while fresh live message DOES receive stage-2 MACHINE_RECEIVED!
    const bfStates = trainRing.getStatesForMessage(backfillStored.msg_id);
    assert.equal(bfStates.length, 0, "Backfilled/historical P_owner message must NOT trigger bogus stage-2 state track");
    const freshStates = trainRing.getStatesForMessage(freshAck.msg_id);
    assert.ok(
      freshStates.some((s) => s.stage === 2 && s.reporter_peer === "P_train_v1106"),
      "Fresh real-time message should still emit stage-2 MACHINE_RECEIVED"
    );

    // 2. Test /internal/owner-outbound with a real small PNG image -> must auto-create chat-thumb & set has_thumb=true!
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const pngPath = path.join(stagedDir, "ai-sample.png");
    await fs.writeFile(pngPath, tinyPng);
    const pngSha = crypto.createHash("sha256").update(tinyPng).digest("hex");

    const outRes = await fetch(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: "core-msg-thumb-1",
        delivery_id: "core-del-thumb-1",
        text: "AI generated illustration attached",
        target_surface: "private",
        source: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-thumb-1" },
        attachments: [{ staged_path: pngPath, name: "ai-sample.png", mime_type: "image/png", bytes: tinyPng.length, sha256: pngSha }],
      }),
    });
    assert.equal(outRes.status, 200);

    const msgsRes = await (
      await fetch(`${gw.baseUrl}/api/v1/messages?target_entity=conv:development:antigravity:conv-thumb-1&latest=1&limit=10`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(msgsRes.ok, true);
    assert.equal(msgsRes.data.messages.length, 1);
    const att = msgsRes.data.messages[0].meta.attachments[0];
    assert.equal(att.has_thumb, true, "AI owner-outbound image must carry has_thumb=true");

    const thumbHttp = await fetch(`${gw.baseUrl}/api/v1/files/${att.file_id}?variant=thumb`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    assert.equal(thumbHttp.status, 200, "Auto-generated chat-thumb must be immediately downloadable via ?variant=thumb");
    const thumbBytes = Buffer.from(await thumbHttp.arrayBuffer());
    assert.ok(thumbBytes.length > 0 && thumbBytes.length <= 128 * 1024);
  } finally {
    await gw.close().catch(() => {});
    await trainPool.close({ closeRingStore: true }).catch(() => {});
    await devPool.close({ closeRingStore: true }).catch(() => {});
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
