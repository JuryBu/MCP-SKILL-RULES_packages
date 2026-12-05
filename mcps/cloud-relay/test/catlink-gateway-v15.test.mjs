import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CATLINK_OP_REQUEST_CLIENT_LOGS,
  CATLINK_OWNER_ENTITY,
  CloudRelayPool,
  DELIVERY_STAGES,
  LocalAppGateway,
  ORIGIN_KINDS,
  RelayRingStore,
  computeSyncProofV2,
  decodeWsFrames,
} from "../src/index.mjs";
import { signClusterManifest } from "../src/crypto.mjs";

const CLUSTER_SECRET = "catlink-v15-test-cluster-secret-32-bytes-000";
const AUTH_TOKEN = "catlink-v15-test-auth-token-00000001";
const INTERNAL_TOKEN = "catlink-v15-internal-token-strictly-separate-0001";

function createFakeCoreBridge(stateMap) {
  let seq = 0;
  return {
    getKnownSurface: () => "desktop",
    async getDirectory() {
      return { conversations: [], boards: [] };
    },
    async sendToConversation({ target, dedupeKey }) {
      seq += 1;
      const coreMessageId = `core-msg-v15-${seq}-${crypto.randomBytes(3).toString("hex")}`;
      const record = {
        message_id: coreMessageId,
        target,
        dedupeKey,
        delivery_status: "accepted",
        processing: "pending",
        processing_note: null,
        waitEvents: [],
        failGetStatusCount: 0,
      };
      stateMap.set(coreMessageId, record);
      return {
        message: { message_id: coreMessageId, delivery_status: "accepted", processing: "pending" },
        delivery: { status: "accepted" },
        next_cursor: `cur_${coreMessageId}_0`,
      };
    },
    async waitForMessageStatus({ messageId, waitMs, signal }) {
      const rec = stateMap.get(messageId);
      if (rec && rec.waitEvents.length > 0) {
        const events = rec.waitEvents.splice(0, rec.waitEvents.length);
        return { events, timed_out: false, next_cursor: `cur_${messageId}_${Date.now()}` };
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.min(waitMs ?? 150, 120));
        t.unref?.();
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true }
        );
      });
      return { events: [], timed_out: true, next_cursor: `cur_${messageId}_t` };
    },
    async getMessageStatus({ messageId }) {
      const rec = stateMap.get(messageId);
      if (!rec) {
        const err = new Error(`Message not found: ${messageId}`);
        err.code = "CORE_MESSAGE_NOT_FOUND";
        throw err;
      }
      if (rec.failGetStatusCount > 0) {
        rec.failGetStatusCount -= 1;
        const err = new Error("communication-core HTTP 503: restarting");
        err.code = "CORE_MCP_HTTP_503";
        throw err;
      }
      return {
        message: {
          message_id: messageId,
          delivery_status: rec.delivery_status,
          processing: rec.processing,
          processing_note: rec.processing_note,
        },
        delivery: { status: rec.delivery_status },
      };
    },
    async getConversationStatus() {
      return { host_online: true, conversation_exists: true, can_deliver: true, conversation_running: true };
    },
  };
}

async function waitUntil(fn, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test("CatLink v1.5: Persisted delivery tracker survives gateway hot-restart and auto-reconciles post-restart ack done", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-restart-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  const fakeCore = createFakeCoreBridge(coreState);
  const entityId = "conv:development:antigravity:demo-conv-restart-0001";

  const boot = async () => {
    const ringStore = new RelayRingStore({ dbPath });
    const pool = new CloudRelayPool({
      peerId: "P_dev_catlink_bridge",
      machineId: "development",
      clusterSecret: CLUSTER_SECRET,
      ringStore,
      subscribedEntities: [CATLINK_OWNER_ENTITY],
    });
    const gateway = new LocalAppGateway({
      pool,
      authToken: AUTH_TOKEN,
      internalToken: INTERNAL_TOKEN,
      bundleWorkDir: tmpDir,
      coreBridge: fakeCore,
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      deliveryTrackerTimeoutMs: 5_000,
      deliveryTrackerPollMs: 120,
      deliveryTrackerSlowPollMs: 120,
    });
    await gateway.start();
    return { ringStore, pool, gateway };
  };

  let g1;
  let g2;
  try {
    g1 = await boot();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Send message -> push processing event so bubble stays at stage 5 processing
    const sendRes = await (
      await fetch(`${g1.gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: entityId, body: "请把节点列表折叠改造好" }),
      })
    ).json();
    assert.equal(sendRes.ok, true);
    const catlinkMsgId = sendRes.data.message.msg_id;
    const coreMsgId = sendRes.data.core_receipt.message.message_id;

    coreState.get(coreMsgId).waitEvents.push({
      kind: "processing",
      data: { processing: "processing", note: "正在改造节点列表折叠胶囊" },
    });
    coreState.get(coreMsgId).processing = "processing";
    coreState.get(coreMsgId).processing_note = "正在改造节点列表折叠胶囊";

    await waitUntil(() => {
      const states = g1.ringStore.getStatesForMessage(catlinkMsgId);
      return states.some((s) => s.stage === 5 && s.result === "processing");
    });

    // Verify mapping was persisted to SQLite delivery_trackers
    const persistedBeforeRestart = g1.ringStore.getDeliveryTracker(catlinkMsgId);
    assert.equal(persistedBeforeRestart.core_message_id, coreMsgId);
    assert.equal(persistedBeforeRestart.status, "active");

    // 2. Simulate hot-restart of CatLink-Bridge-Dev while message is still processing!
    await g1.gateway.close();
    await g1.pool.close();
    g1.ringStore.close();
    g1 = null;

    // 3. Target agent calls ack_processing(done) while gateway was restarted!
    coreState.get(coreMsgId).processing = "done";
    coreState.get(coreMsgId).processing_note = "已随新版正式发版上线";

    // 4. Boot new gateway instance on same SQLite DB -> startup recovery MUST reconcile to done!
    g2 = await boot();
    const recSummary = await g2.gateway.whenDeliveryRecoveryReady();
    assert.equal(recSummary.recovered, 1);
    assert.equal(recSummary.completed, 1);

    const statesAfter = g2.ringStore.getStatesForMessage(catlinkMsgId);
    const ownFinal = statesAfter.find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(ownFinal.stage, DELIVERY_STAGES.PROCESSED);
    assert.equal(ownFinal.result, "done");
    assert.equal(ownFinal.note, "已随新版正式发版上线");
    assert.ok(ownFinal.ack_seq >= 100);

    const trackerAfter = g2.ringStore.getDeliveryTracker(catlinkMsgId);
    assert.equal(trackerAfter.status, "completed");
    assert.equal(trackerAfter.terminal_result, "done");

    // Verify GET /api/v1/messages reflects terminal done state to clients
    const msgListRes = await (
      await fetch(`${g2.gateway.baseUrl}/api/v1/messages?target_entity=${encodeURIComponent(entityId)}`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    const foundMsg = msgListRes.data.messages.find((m) => m.msg_id === catlinkMsgId);
    assert.ok(foundMsg);
    assert.ok(foundMsg.states.some((s) => s.stage === 5 && s.result === "done" && s.note === "已随新版正式发版上线"));
  } finally {
    if (g1) {
      await g1.gateway.close().catch(() => {});
      await g1.pool.close().catch(() => {});
      g1.ringStore.close();
    }
    if (g2) {
      await g2.gateway.close().catch(() => {});
      await g2.pool.close().catch(() => {});
      g2.ringStore.close();
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Startup recovery self-heals legacy pre-v1.5 stuck state_tracks (both ack-done and newer-reply cases)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-legacy-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  const fakeCore = createFakeCoreBridge(coreState);
  const entityId = "conv:development:antigravity:demo-conv-legacy-0002";
  const now = Date.now();

  // Seed a legacy pre-v1.5 SQLite database with ZERO rows in delivery_trackers!
  {
    const seedStore = new RelayRingStore({ dbPath });
    const legacyMsg1 = "msg_legacy_stuck_processing_001";
    const legacyCore1 = "core-legacy-done-001";
    const legacyMsg2 = "msg_legacy_stage4_replied_002";
    const legacyCore2 = "core-legacy-pending-replied-002";

    seedStore.putEnvelope(
      {
        msg_id: legacyMsg1,
        dedupe_key: legacyMsg1,
        from_peer: "P_dev_catlink_bridge",
        target_entity: entityId,
        origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
        created_at_ms: now - 3_600_000,
        plain_sha256: "a".repeat(64),
      },
      now - 3_600_000,
      { logicalEntity: entityId }
    );
    seedStore.upsertStateTrack({
      msg_id: legacyMsg1,
      reporter_peer: "P_dev_catlink_bridge",
      target_entity: entityId,
      from_peer: "P_dev_catlink_bridge",
      stage: 5,
      ack_seq: 1,
      result: "processing",
      note: "已收到需求正在改",
      meta: { core_message_id: legacyCore1 },
      updated_at_ms: now - 3_500_000,
    });

    seedStore.putEnvelope(
      {
        msg_id: legacyMsg2,
        dedupe_key: legacyMsg2,
        from_peer: "P_dev_catlink_bridge",
        target_entity: entityId,
        origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
        created_at_ms: now - 7_200_000,
        plain_sha256: "b".repeat(64),
      },
      now - 7_200_000,
      { logicalEntity: entityId }
    );
    seedStore.upsertStateTrack({
      msg_id: legacyMsg2,
      reporter_peer: "P_dev_catlink_bridge",
      target_entity: entityId,
      from_peer: "P_dev_catlink_bridge",
      stage: 4,
      ack_seq: 1,
      result: null,
      note: null,
      meta: { core_message_id: legacyCore2 },
      updated_at_ms: now - 7_190_000,
    });
    // Newer assistant reply for entityId after legacyMsg2
    seedStore.putEnvelope(
      {
        msg_id: "msg_out_newer_reply_002",
        dedupe_key: "owner-outbound:deliv-002",
        from_peer: "P_dev_catlink_bridge",
        target_entity: CATLINK_OWNER_ENTITY,
        origin_kind: ORIGIN_KINDS.AGENT_PEER,
        created_at_ms: now - 7_000_000,
        plain_sha256: "c".repeat(64),
      },
      now - 7_000_000,
      { logicalEntity: entityId }
    );
    seedStore.close();

    coreState.set(legacyCore1, {
      message_id: legacyCore1,
      delivery_status: "accepted",
      processing: "done",
      processing_note: "旧滞留气泡已核销完成",
      waitEvents: [],
      failGetStatusCount: 0,
    });
    coreState.set(legacyCore2, {
      message_id: legacyCore2,
      delivery_status: "accepted",
      processing: "pending",
      processing_note: null,
      waitEvents: [],
      failGetStatusCount: 0,
    });
  }

  const ringStore = new RelayRingStore({ dbPath });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    coreBridge: fakeCore,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    deliveryTrackerSlowPollMs: 100,
  });

  try {
    await gateway.start();
    const rec = await gateway.whenDeliveryRecoveryReady();
    assert.equal(rec.recovered, 2);
    assert.equal(rec.completed, 2);

    const st1 = ringStore.getStatesForMessage("msg_legacy_stuck_processing_001").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(st1.stage, 5);
    assert.equal(st1.result, "done");
    assert.equal(st1.note, "旧滞留气泡已核销完成");

    const st2 = ringStore.getStatesForMessage("msg_legacy_stage4_replied_002").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(st2.stage, 5);
    assert.equal(st2.result, "done");
    assert.equal(st2.note, "对方已回复");
  } finally {
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Long-running tasks demote from hot wait to low-power slow_poll and close via delayed ack OR owner-outbound reply (even across transient core 503)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-slowpoll-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  const fakeCore = createFakeCoreBridge(coreState);
  const entityA = "conv:development:antigravity:demo-long-task-a";
  const entityB = "conv:development:antigravity:demo-long-task-b";

  const ringStore = new RelayRingStore({ dbPath });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    internalToken: INTERNAL_TOKEN,
    bundleWorkDir: tmpDir,
    coreBridge: fakeCore,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    deliveryTrackerTimeoutMs: 550, // Fast hot-window expiry for test
    deliveryTrackerPollMs: 120,
    deliveryTrackerSlowPollMs: 100,
    deliveryTrackerMaxLifetimeMs: 60_000,
  });

  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // Send Message A (will finish via delayed ack_processing(done) AFTER transient 503)
    const sendA = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: entityA, body: "长任务 A（74分钟级）" }),
      })
    ).json();
    const msgA = sendA.data.message.msg_id;
    const coreA = sendA.data.core_receipt.message.message_id;
    coreState.get(coreA).processing = "processing";
    coreState.get(coreA).waitEvents.push({ kind: "processing", data: { processing: "processing", note: "执行中 A" } });

    // Send Message B (will stay in slow_poll and close immediately when owner-outbound reply arrives)
    const sendB = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: entityB, body: "长任务 B（直接回信闭合）" }),
      })
    ).json();
    const msgB = sendB.data.message.msg_id;
    const coreB = sendB.data.core_receipt.message.message_id;
    coreState.get(coreB).processing = "processing";
    coreState.get(coreB).waitEvents.push({ kind: "processing", data: { processing: "processing", note: "执行中 B" } });

    // Wait for BOTH trackers to naturally demote from active hot wait -> slow_poll
    await waitUntil(() => {
      const ta = ringStore.getDeliveryTracker(msgA);
      const tb = ringStore.getDeliveryTracker(msgB);
      return ta?.status === "slow_poll" && tb?.status === "slow_poll";
    }, 3000);

    // Inject transient 503 on coreA first, then switch to done
    coreState.get(coreA).failGetStatusCount = 1;
    coreState.get(coreA).processing = "done";
    coreState.get(coreA).processing_note = "长任务 A 74 分钟后圆满完成";

    // Wait for slow_poll to survive 503 and complete msgA
    await waitUntil(() => {
      const st = ringStore.getStatesForMessage(msgA).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
      return st?.stage === 5 && st?.result === "done";
    }, 3000);
    const stA = ringStore.getStatesForMessage(msgA).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(stA.note, "长任务 A 74 分钟后圆满完成");
    assert.equal(ringStore.getDeliveryTracker(msgA).status, "completed");

    // Verify msgB is still processing before assistant replies
    const stBBefore = ringStore.getStatesForMessage(msgB).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(stBBefore.result, "processing");

    // Now deliver an assistant owner-outbound reply for entityB -> MUST immediately close slow_poll msgB!
    const outRes = await fetch(`${gateway.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        delivery_id: "deliv-long-task-b-001",
        message_id: "core-reply-b-001",
        text: "长任务 B 已经全部办妥啦！",
        source: {
          machine_id: "development",
          host: "antigravity",
          surface: "desktop",
          conversation_id: "demo-long-task-b",
          title: "测试长任务 B",
        },
      }),
    });
    assert.equal(outRes.status, 200);

    const stBAfter = ringStore.getStatesForMessage(msgB).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(stBAfter.stage, 5);
    assert.equal(stBAfter.result, "done");
    assert.equal(stBAfter.note, "对方已回复");
    assert.equal(ringStore.getDeliveryTracker(msgB).status, "completed");
  } finally {
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

function findRelayBinary() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.resolve(here, "../server/target/release/cat-relay-server.exe"),
    path.resolve(here, "../server/target/release/cat-relay-server"),
    path.resolve(here, "../server/target/debug/cat-relay-server.exe"),
    path.resolve(here, "../server/target/debug/cat-relay-server"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function spawnRelayServer(binPath, { nodeId, workDir, clusterSecret, priority = 100 }) {
  await fs.mkdir(workDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id", nodeId,
      "--listen", "127.0.0.1:0",
      "--data-dir", workDir,
      "--cluster-secret", clusterSecret,
      "--priority", String(priority),
      "--worker-threads", "2",
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
  );
  const rl = readline.createInterface({ input: proc.stdout });
  const listening = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`Timed out starting ${nodeId}`));
    }, 10_000);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${nodeId} exited early with code ${code}`));
    });
    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "listening" && obj.listen) {
          clearTimeout(timer);
          resolve(obj);
        }
      } catch {}
    });
  });
  rl.on("line", () => {});
  const port = Number(String(listening.listen).split(":").pop());
  return {
    proc,
    port,
    certSha256: listening.cert_sha256,
    close: async () => {
      rl.close();
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await new Promise((r) => proc.once("exit", r)).catch(() => {});
      }
    },
  };
}

test("CatLink v1.5: reportStateTrack(fanoutAllNodes=true) delivers live stage-5 done to mobile connected on secondary cloud", async (t) => {
  const binPath = findRelayBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-state-fanout-"));
  const nodeA = await spawnRelayServer(binPath, {
    nodeId: "cloud-state-a",
    workDir: path.join(tmpDir, "node-a"),
    clusterSecret: CLUSTER_SECRET,
    priority: 100,
  });
  const nodeB = await spawnRelayServer(binPath, {
    nodeId: "cloud-state-b",
    workDir: path.join(tmpDir, "node-b"),
    clusterSecret: CLUSTER_SECRET,
    priority: 10,
  });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v15-dual-state",
    epoch: 5,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "cloud-state-a", endpoints: [{ host: "127.0.0.1", port: nodeA.port }], cert_sha256: nodeA.certSha256, state: "ACTIVE", priority: 100 },
      { node_id: "cloud-state-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });
  const mobileManifestB = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v15-dual-state",
    epoch: 5,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "cloud-state-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });

  const entity = "conv:development:antigravity:dual-state-test";
  const bridgeStore = new RelayRingStore({ dbPath: path.join(tmpDir, "bridge.sqlite") });
  const mobileStore = new RelayRingStore({ dbPath: path.join(tmpDir, "mobile.sqlite") });
  const bridgePool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: bridgeStore,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, entity],
  });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android",
    machineId: "mobile",
    clusterSecret: CLUSTER_SECRET,
    ringStore: mobileStore,
    initialManifest: mobileManifestB,
    subscribedEntities: [CATLINK_OWNER_ENTITY, entity],
  });

  try {
    await bridgePool.start({ waitForAny: true, timeoutMs: 8000 });
    await waitUntil(() => bridgePool.getAuthenticatedNodeIds().length === 2, 6000);
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });

    const receivedStates = [];
    mobilePool.on("state_update", (st) => receivedStates.push(st));

    const testMsgId = `msg_fanout_${Date.now()}`;
    const res = bridgePool.reportStateTrack({
      msgId: testMsgId,
      targetEntity: entity,
      stage: DELIVERY_STAGES.PROCESSED,
      ackSeq: 101,
      result: "done",
      note: "双云实时送达状态轨",
      fanoutAllNodes: true,
    });
    assert.equal(res.sentNodeIds.length, 2, "reportStateTrack(fanoutAllNodes=true) must send to BOTH active clouds");

    await waitUntil(() => receivedStates.some((s) => s.msg_id === testMsgId && s.stage === 5 && s.result === "done"), 5000);
    const matched = receivedStates.find((s) => s.msg_id === testMsgId);
    assert.equal(matched.note, "双云实时送达状态轨");
  } finally {
    await mobilePool.close().catch(() => {});
    await bridgePool.close().catch(() => {});
    mobileStore.close();
    bridgeStore.close();
    await nodeA.close();
    await nodeB.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function connectTestWs(baseUrl, token) {
  const parsed = new URL(baseUrl);
  const events = [];
  const decoderState = { buffer: Buffer.alloc(0) };
  let upgraded = false;
  let headBuf = Buffer.alloc(0);

  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: parsed.hostname, port: Number(parsed.port) }, () => {
      const key = crypto.randomBytes(16).toString("base64");
      s.write(
        `GET /api/v1/ws?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
          `Host: ${parsed.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    s.on("error", reject);
    s.on("data", (chunk) => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk]);
        const idx = headBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = headBuf.subarray(0, idx).toString("utf8");
        if (!headerText.includes("101")) {
          reject(new Error(`WS upgrade failed: ${headerText.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        const rest = headBuf.subarray(idx + 4);
        if (rest.length > 0) {
          for (const f of decodeWsFrames(decoderState, rest)) {
            if (f.opcode === 0x1) {
              try { events.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
            }
          }
        }
        resolve(s);
        return;
      }
      for (const f of decodeWsFrames(decoderState, chunk)) {
        if (f.opcode === 0x1) {
          try { events.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
        }
      }
    });
  });

  return {
    events,
    close: () => {
      try { socket.destroy(); } catch {}
    },
  };
}

test("CatLink v1.5: Fair slow_poll rotation (>20 tasks) prevents starvation even when active tasks exist", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-fair-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  const fakeCore = createFakeCoreBridge(coreState);
  const now = Date.now();

  const ringStore = new RelayRingStore({ dbPath });
  // Seed 25 slow_poll records: #1..#24 stay processing, #25 is already done in core
  for (let i = 1; i <= 25; i++) {
    const msgId = `msg_slow_fair_${String(i).padStart(2, "0")}`;
    const coreId = `core_slow_fair_${String(i).padStart(2, "0")}`;
    const entity = `conv:development:antigravity:fair-ent-${i}`;
    ringStore.upsertDeliveryTracker({
      msg_id: msgId,
      core_message_id: coreId,
      target_entity: entity,
      status: "slow_poll",
      sent_stage4: true,
      processing_ack_seq: 1,
      created_at_ms: now - 3_600_000 + i * 1000,
      updated_at_ms: now - 3_600_000 + i * 1000,
      expires_at_ms: now + 3_600_000,
    });
    coreState.set(coreId, {
      message_id: coreId,
      delivery_status: "accepted",
      processing: i === 25 ? "done" : "processing",
      processing_note: i === 25 ? "第25条绝不饿死" : "仍在运行",
      waitEvents: [],
      failGetStatusCount: 0,
    });
  }
  // Seed 5 additional active trackers with newer updated_at_ms to ensure they don't starve slow_poll
  for (let i = 1; i <= 5; i++) {
    const coreId = `core_active_noise_${i}`;
    ringStore.upsertDeliveryTracker({
      msg_id: `msg_active_noise_${i}`,
      core_message_id: coreId,
      target_entity: `conv:development:antigravity:noise-ent-${i}`,
      status: "active",
      sent_stage4: true,
      processing_ack_seq: 1,
      created_at_ms: now - 5_000,
      updated_at_ms: now - 1_000,
      expires_at_ms: now + 3_600_000,
    });
    coreState.set(coreId, {
      message_id: coreId,
      delivery_status: "accepted",
      processing: "processing",
      processing_note: "活跃干扰项",
      waitEvents: [],
      failGetStatusCount: 0,
    });
  }

  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    coreBridge: fakeCore,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    deliveryTrackerTimeoutMs: 5_000,
    deliveryTrackerPollMs: 120,
    deliveryTrackerSlowPollMs: 40,
  });

  try {
    await gateway.start();
    await gateway.whenDeliveryRecoveryReady();

    // Record #25 must be reconciled and completed without starving behind #1..#20
    await waitUntil(() => {
      const tr = ringStore.getDeliveryTracker("msg_slow_fair_25");
      return tr?.status === "completed" && tr?.terminal_result === "done";
    }, 4000);

    const st25 = ringStore.getStatesForMessage("msg_slow_fair_25").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(st25.stage, 5);
    assert.equal(st25.result, "done");
    assert.equal(st25.note, "第25条绝不饿死");
  } finally {
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Concurrent TOCTOU non-resurrection, same-second reply auto-heal, external_event non-closure, and high ack_seq monotonicity", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-races-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  let releaseToctouStatus;
  const toctouStatusArrived = new Promise((r) => {
    releaseToctouStatus = r;
  });
  let unlockToctou;
  const toctouGate = new Promise((r) => {
    unlockToctou = r;
  });

  const baseCore = createFakeCoreBridge(coreState);
  const raceCore = {
    ...baseCore,
    async getMessageStatus(args) {
      if (args.messageId === "core_toctou_01") {
        releaseToctouStatus();
        await toctouGate;
        return {
          message: { message_id: args.messageId, delivery_status: "accepted", processing: "processing", processing_note: "旧快照" },
          delivery: { status: "accepted" },
        };
      }
      return await baseCore.getMessageStatus(args);
    },
  };

  const now = Date.now();
  const toctouEntity = "conv:development:antigravity:race-toctou-01";
  const fastReplyEntity = "conv:development:antigravity:race-fast-02";

  const ringStore = new RelayRingStore({ dbPath });
  // 1. Seed TOCTOU tracker (old enough to go straight to slow_poll if resurrected)
  ringStore.upsertDeliveryTracker({
    msg_id: "msg_toctou_01",
    core_message_id: "core_toctou_01",
    target_entity: toctouEntity,
    status: "slow_poll",
    sent_stage4: true,
    processing_ack_seq: 1,
    created_at_ms: now - 120_000,
    updated_at_ms: now - 120_000,
    expires_at_ms: now + 3_600_000,
  });

  // 2. Seed same-second reply test: external_event at +20ms must NOT close; agent_peer msg_out_ at +30ms MUST close
  const t0 = now - 50_000;
  ringStore.putEnvelope(
    {
      msg_id: "msg_fast_orig_02",
      dedupe_key: "msg_fast_orig_02",
      from_peer: "P_dev_catlink_bridge",
      target_entity: fastReplyEntity,
      origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
      created_at_ms: t0,
      plain_sha256: "d".repeat(64),
    },
    t0,
    { logicalEntity: fastReplyEntity }
  );
  ringStore.putEnvelope(
    {
      msg_id: "msg_ext_event_02",
      dedupe_key: "msg_ext_event_02",
      from_peer: "P_dev_catlink_bridge",
      target_entity: fastReplyEntity,
      origin_kind: ORIGIN_KINDS.EXTERNAL_EVENT,
      created_at_ms: t0 + 20,
      plain_sha256: "e".repeat(64),
    },
    t0 + 20,
    { logicalEntity: fastReplyEntity }
  );
  // Assert external_event does NOT falsely trigger hasNewerAssistantReply
  assert.equal(
    ringStore.hasNewerAssistantReply({ logicalEntity: fastReplyEntity, origMsgId: "msg_fast_orig_02", afterCreatedAtMs: t0 }),
    false
  );
  // Now insert a real owner_outbound reply only 30ms later (same second!)
  ringStore.putEnvelope(
    {
      msg_id: "msg_out_fast_reply_02",
      dedupe_key: "owner-outbound:fast-02",
      from_peer: "P_dev_catlink_bridge",
      target_entity: CATLINK_OWNER_ENTITY,
      origin_kind: ORIGIN_KINDS.AGENT_PEER,
      created_at_ms: t0 + 30,
      plain_sha256: "f".repeat(64),
    },
    t0 + 30,
    { logicalEntity: fastReplyEntity }
  );
  assert.equal(
    ringStore.hasNewerAssistantReply({ logicalEntity: fastReplyEntity, origMsgId: "msg_fast_orig_02", afterCreatedAtMs: t0 }),
    true
  );
  // Seed legacy state_tracks for msg_fast_orig_02 with core_message_id not found in core -> must auto-heal via same-second reply!
  ringStore.upsertStateTrack({
    msg_id: "msg_fast_orig_02",
    reporter_peer: "P_dev_catlink_bridge",
    target_entity: fastReplyEntity,
    from_peer: "P_dev_catlink_bridge",
    stage: 4,
    ack_seq: 1,
    meta: { core_message_id: "core_already_purged_404" },
    updated_at_ms: t0 + 10,
  });

  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    internalToken: INTERNAL_TOKEN,
    bundleWorkDir: tmpDir,
    coreBridge: raceCore,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    deliveryTrackerTimeoutMs: 5_000,
    deliveryTrackerPollMs: 100,
    deliveryTrackerSlowPollMs: 100,
  });

  try {
    await gateway.start();
    // Wait until recoverOnStartup is mid-flight inside getMessageStatus("core_toctou_01")
    await toctouStatusArrived;

    // While getMessageStatus is suspended, deliver owner-outbound reply for toctouEntity!
    const outRes = await fetch(`${gateway.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        delivery_id: "deliv-toctou-01",
        message_id: "core-reply-toctou-01",
        text: "竞态期间已回复完毕",
        source: {
          machine_id: "development",
          host: "antigravity",
          surface: "desktop",
          conversation_id: "race-toctou-01",
          title: "TOCTOU测试",
        },
      }),
    });
    assert.equal(outRes.status, 200);
    assert.equal(ringStore.getDeliveryTracker("msg_toctou_01").status, "completed");

    // Release suspended getMessageStatus returning stale "processing" -> MUST NOT resurrect!
    unlockToctou();
    await gateway.whenDeliveryRecoveryReady();

    const finalToctou = ringStore.getDeliveryTracker("msg_toctou_01");
    assert.equal(finalToctou.status, "completed");
    assert.equal(finalToctou.terminal_result, "done");

    // Same-second reply auto-heal verification
    const fastSt = ringStore.getStatesForMessage("msg_fast_orig_02").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(fastSt.stage, 5);
    assert.equal(fastSt.result, "done");
    assert.equal(fastSt.note, "对方已回复");

    // 3. External high ack_seq (150) followed by hot tracker completion MUST advance cleanly (ack_seq > 150)
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    const hiEnt = "conv:development:antigravity:race-high-ack-03";
    const sendHi = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: hiEnt, body: "高ack_seq单调递增测试" }),
      })
    ).json();
    const hiMsgId = sendHi.data.message.msg_id;
    const hiCoreId = sendHi.data.core_receipt.message.message_id;

    // Push external processing ack_seq=150
    const extRes = await fetch(`${gateway.baseUrl}/api/v1/messages/${encodeURIComponent(hiMsgId)}/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_entity: hiEnt, stage: 5, ack_seq: 150, result: "processing", note: "外部高序号进度" }),
    });
    assert.equal(extRes.status, 200);

    // Trigger done via hot waitEvents -> final ack_seq MUST exceed 150 so shouldAdvanceStateTrack accepts it!
    coreState.get(hiCoreId).waitEvents.push({
      kind: "processing",
      data: { processing: "done", note: "高序号单调闭合成功" },
    });
    await waitUntil(() => {
      const st = ringStore.getStatesForMessage(hiMsgId).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
      return st?.stage === 5 && st?.result === "done";
    }, 3000);
    const hiFinal = ringStore.getStatesForMessage(hiMsgId).find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.ok(hiFinal.ack_seq > 150, `Expected ack_seq > 150, got ${hiFinal.ack_seq}`);
    assert.equal(hiFinal.note, "高序号单调闭合成功");
  } finally {
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Hot resume, failed/not_found state closure, POST /state presence idle, >4 entity demotion, and zero post-close leaks", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-lifecycle-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const coreState = new Map();
  let coreCalls = 0;
  const baseCore = createFakeCoreBridge(coreState);
  const countingCore = {
    ...baseCore,
    async waitForMessageStatus(args) {
      coreCalls += 1;
      return await baseCore.waitForMessageStatus(args);
    },
    async getMessageStatus(args) {
      coreCalls += 1;
      return await baseCore.getMessageStatus(args);
    },
  };

  const now = Date.now();
  const resumeEntity = "conv:development:antigravity:life-resume-01";
  const goneEntity = "conv:development:antigravity:life-gone-02";
  const crowdEntity = "conv:development:antigravity:life-crowd-03";

  const ringStore = new RelayRingStore({ dbPath });
  // 1. Hot-window active tracker -> should resume into hot wait (allowHotResume) and capture processing=failed
  ringStore.upsertDeliveryTracker({
    msg_id: "msg_hot_resume_01",
    core_message_id: "core_hot_resume_01",
    target_entity: resumeEntity,
    status: "active",
    sent_stage4: true,
    processing_ack_seq: 1,
    created_at_ms: now - 500,
    updated_at_ms: now - 500,
    expires_at_ms: now + 60_000,
  });
  coreState.set("core_hot_resume_01", {
    message_id: "core_hot_resume_01",
    delivery_status: "accepted",
    processing: "processing",
    processing_note: "重启前仍在进行",
    waitEvents: [{ kind: "processing", data: { processing: "failed", note: "执行异常终止" } }],
    failGetStatusCount: 0,
  });

  // 2. Purged core message (404 not_found, no reply) -> MUST close state_tracks to stage=5 failed (not leave stuck!)
  ringStore.upsertDeliveryTracker({
    msg_id: "msg_gone_404_02",
    core_message_id: "core_missing_404_02",
    target_entity: goneEntity,
    status: "slow_poll",
    sent_stage4: true,
    processing_ack_seq: 1,
    created_at_ms: now - 120_000,
    updated_at_ms: now - 120_000,
    expires_at_ms: now + 60_000,
  });
  ringStore.upsertStateTrack({
    msg_id: "msg_gone_404_02",
    reporter_peer: "P_dev_catlink_bridge",
    target_entity: goneEntity,
    from_peer: "P_dev_catlink_bridge",
    stage: 5,
    ack_seq: 1,
    result: "processing",
    note: "旧处理中",
    meta: { core_message_id: "core_missing_404_02" },
    updated_at_ms: now - 120_000,
  });

  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    coreBridge: countingCore,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    deliveryTrackerTimeoutMs: 10_000,
    deliveryTrackerPollMs: 100,
    deliveryTrackerSlowPollMs: 80,
  });

  let ws;
  try {
    await gateway.start();
    const rec = await gateway.whenDeliveryRecoveryReady();
    assert.ok(rec.resumed >= 1, "hot-window tracker should resume hot");

    // Verify resumed hot tracker receives failed event
    await waitUntil(() => {
      const st = ringStore.getStatesForMessage("msg_hot_resume_01").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
      return st?.stage === 5 && st?.result === "failed";
    }, 3000);
    const failedSt = ringStore.getStatesForMessage("msg_hot_resume_01").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(failedSt.note, "执行异常终止");
    assert.equal(ringStore.getDeliveryTracker("msg_hot_resume_01").status, "completed");

    // Verify 404 not_found tracker closed BOTH delivery_trackers (expired) AND state_tracks (failed)
    assert.equal(ringStore.getDeliveryTracker("msg_gone_404_02").status, "expired");
    const goneSt = ringStore.getStatesForMessage("msg_gone_404_02").find((s) => s.reporter_peer === "P_dev_catlink_bridge");
    assert.equal(goneSt.stage, 5);
    assert.equal(goneSt.result, "failed");

    // Verify MAX_TRACKERS_PER_ENTITY=4 demotes oldest to slow_poll + POST /state emits presence_update(idle)
    ws = await connectTestWs(gateway.baseUrl, AUTH_TOKEN);
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    const sentIds = [];
    for (let i = 1; i <= 5; i++) {
      const r = await (
        await fetch(`${gateway.baseUrl}/api/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ target_entity: crowdEntity, body: `连发消息 ${i}` }),
        })
      ).json();
      sentIds.push(r.data.message.msg_id);
    }
    // 1st message was demoted to slow_poll rather than dropped
    assert.equal(ringStore.getDeliveryTracker(sentIds[0]).status, "slow_poll");

    // Externally complete remaining 4 hot trackers via POST /state -> final one MUST emit presence_update(phase="idle")
    for (let i = 1; i < sentIds.length; i++) {
      const res = await fetch(`${gateway.baseUrl}/api/v1/messages/${encodeURIComponent(sentIds[i])}/state`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_entity: crowdEntity, stage: 5, ack_seq: 10 + i, result: "done", note: "外部闭合" }),
      });
      assert.equal(res.status, 200);
    }
    await waitUntil(
      () => ws.events.some((e) => e.type === "presence_update" && e.data?.entity_id === crowdEntity && e.data?.phase === "idle"),
      2000
    );

    // Close gateway -> assert ZERO core calls happen after close (no leaked timers/loops)
    ws.close();
    ws = null;
    await gateway.close();
    const callsAtClose = coreCalls;
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(coreCalls, callsAtClose, "No background tracker/slow_poll core calls may fire after close()");
  } finally {
    ws?.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Mock dual-node reportStateTrack(fanoutAllNodes=true) fans out to all nodes and skips on stale/tombstoned", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-mock-fanout-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  try {
    const sentTo = [];
    const makeMockCandidate = (nodeId) => ({
      nodeId,
      conn: {
        sendStateUpdate(st) {
          sentTo.push({ nodeId, msgId: st.msg_id, stage: st.stage, ackSeq: st.ack_seq });
        },
      },
    });
    pool.rankNodesForMessage = () => [makeMockCandidate("mock-cloud-hz"), makeMockCandidate("mock-cloud-sh")];

    // 0. Default fanoutAllNodes=false -> sends to 1 lowest-RTT cloud only
    const r0 = pool.reportStateTrack({
      msgId: "msg_mock_single_00",
      targetEntity: "conv:development:antigravity:mock-fanout",
      stage: DELIVERY_STAGES.CORE_INGESTED,
      ackSeq: 1,
    });
    assert.equal(r0.updated, true);
    assert.deepEqual(r0.sentNodeIds, ["mock-cloud-hz"]);
    assert.equal(sentTo.length, 1);

    // 1. Fresh state with fanoutAllNodes=true -> sent to BOTH mock clouds
    const r1 = pool.reportStateTrack({
      msgId: "msg_mock_fanout_01",
      targetEntity: "conv:development:antigravity:mock-fanout",
      stage: DELIVERY_STAGES.PROCESSED,
      ackSeq: 10,
      result: "processing",
      fanoutAllNodes: true,
    });
    assert.equal(r1.updated, true);
    assert.deepEqual(r1.sentNodeIds, ["mock-cloud-hz", "mock-cloud-sh"]);
    assert.equal(sentTo.length, 3);

    // 2. Stale/regressing ackSeq=5 -> updated=false, MUST NOT fanout (0 extra sends)
    const r2 = pool.reportStateTrack({
      msgId: "msg_mock_fanout_01",
      targetEntity: "conv:development:antigravity:mock-fanout",
      stage: DELIVERY_STAGES.PROCESSED,
      ackSeq: 5,
      result: "processing",
      fanoutAllNodes: true,
    });
    assert.equal(r2.updated, false);
    assert.deepEqual(r2.sentNodeIds, []);
    assert.equal(sentTo.length, 3);

    // 3. Tombstoned message -> MUST NOT fanout
    ringStore.addTombstone({ kind: "message", target_id: "msg_mock_tomb_02", deleted_at_ms: Date.now() });
    const r3 = pool.reportStateTrack({
      msgId: "msg_mock_tomb_02",
      targetEntity: "conv:development:antigravity:mock-fanout",
      stage: DELIVERY_STAGES.PROCESSED,
      ackSeq: 100,
      result: "done",
      fanoutAllNodes: true,
    });
    assert.equal(r3.tombstoned, true);
    assert.deepEqual(r3.sentNodeIds, []);
    assert.equal(sentTo.length, 3);
  } finally {
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: POST /api/v1/diagnostics/request-logs pushes WS event, awaits client upload, enforces LOOPBACK_ONLY & cleans up on close", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-reqlogs-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    diagnosticsRoot: path.join(tmpDir, "diagnostics"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });

  let ws;
  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Non-loopback (5G RPC or LAN TLS) MUST be strictly rejected with 403 LOOPBACK_ONLY
    const remoteRes = await gateway.dispatchInternal({
      method: "POST",
      path: "/api/v1/diagnostics/request-logs",
      body: { target_platform: "android" },
      authToken: AUTH_TOKEN,
      context: { source: "remote_5g_rpc" },
    });
    assert.equal(remoteRes.status, 403);
    assert.equal(remoteRes.body.error_code, "LOOPBACK_ONLY");

    // 2. Connect simulated CatLink client WS & trigger active fetch with wait_timeout_ms
    ws = await connectTestWs(gateway.baseUrl, AUTH_TOKEN);
    const reqPromise = fetch(`${gateway.baseUrl}/api/v1/diagnostics/request-logs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        target_platform: "android",
        reason: "assistant_live_check",
        wait_timeout_ms: 4000,
      }),
    }).then((r) => r.json());

    // Wait until WS client receives request_client_logs event
    await waitUntil(() => ws.events.some((e) => e.type === "request_client_logs"), 2000);
    const ev = ws.events.find((e) => e.type === "request_client_logs");
    assert.ok(ev.data.request_id.startsWith("dlog_"));
    assert.equal(ev.data.target_platform, "android");
    assert.equal(ev.data.reason, "assistant_live_check");

    // Simulated Android client silently uploads diagnostics referencing request_id (both reason & extra)
    const upRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/diagnostics/client-logs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: "android-demo-phone",
          platform: "android",
          app_version: "0.3.4",
          reason: `remote_fetch_${ev.data.request_id}`,
          logs: "2026-12-05 INFO RelayPushService connected cleanly",
          extra: { source: "android_bg_service", request_id: ev.data.request_id },
        }),
      })
    ).json();
    assert.equal(upRes.ok, true);
    assert.equal(upRes.data.request_id, ev.data.request_id);

    // Waiting request-logs call MUST immediately resolve with newly stored filename & path!
    const fetchRes = await reqPromise;
    assert.equal(fetchRes.ok, true);
    assert.equal(fetchRes.data.timed_out, false);
    assert.equal(fetchRes.data.ws_clients_notified, 1);
    assert.equal(fetchRes.data.reports.length, 1);
    assert.equal(fetchRes.data.reports[0].filename, upRes.data.filename);
    assert.equal(fetchRes.data.reports[0].platform, "android");
    assert.equal(fetchRes.data.reports[0].device_id, "android-demo-phone");
    assert.ok(existsSync(fetchRes.data.reports[0].file_path));

    // 3. Timeout case when no matching client replies -> resolves cleanly with timed_out=true
    const toRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/diagnostics/request-logs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_platform: "nonexistent", wait_timeout_ms: 80, include_cloud: false }),
      })
    ).json();
    assert.equal(toRes.ok, true);
    assert.equal(toRes.data.timed_out, true);
    assert.equal(toRes.data.reports.length, 0);

    // 4. gateway.close() immediately unblocks any pending long wait without hanging
    const longWait = gateway.dispatchInternal({
      method: "POST",
      path: "/api/v1/diagnostics/request-logs",
      body: { wait_timeout_ms: 15_000, include_cloud: false },
      authToken: AUTH_TOKEN,
      context: { source: "local_http" },
    });
    await new Promise((r) => setTimeout(r, 40));
    ws.close();
    ws = null;
    await gateway.close();
    const closedRes = await longWait;
    assert.equal(closedRes.status, 200);
    assert.equal(closedRes.body.data.timed_out, true);
  } finally {
    ws?.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.5: Real dual-cloud request-logs fans out V2-authenticated catlink_request_client_logs to secondary cloud with zero ring pollution", async (t) => {
  const binPath = findRelayBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v15-reqlogs-5g-"));
  const nodeA = await spawnRelayServer(binPath, {
    nodeId: "cloud-diag-a",
    workDir: path.join(tmpDir, "node-a"),
    clusterSecret: CLUSTER_SECRET,
    priority: 100,
  });
  const nodeB = await spawnRelayServer(binPath, {
    nodeId: "cloud-diag-b",
    workDir: path.join(tmpDir, "node-b"),
    clusterSecret: CLUSTER_SECRET,
    priority: 10,
  });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v15-diag-5g",
    epoch: 6,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "cloud-diag-a", endpoints: [{ host: "127.0.0.1", port: nodeA.port }], cert_sha256: nodeA.certSha256, state: "ACTIVE", priority: 100 },
      { node_id: "cloud-diag-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });
  const mobileManifestB = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v15-diag-5g",
    epoch: 6,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "cloud-diag-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });

  const bridgeStore = new RelayRingStore({ dbPath: path.join(tmpDir, "bridge.sqlite") });
  const mobileStore = new RelayRingStore({ dbPath: path.join(tmpDir, "mobile.sqlite") });
  const bridgePool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: bridgeStore,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android_5g",
    machineId: "mobile",
    clusterSecret: CLUSTER_SECRET,
    ringStore: mobileStore,
    initialManifest: mobileManifestB,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool: bridgePool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    diagnosticsRoot: path.join(tmpDir, "diagnostics"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });

  try {
    await bridgePool.start({ waitForAny: true, timeoutMs: 8000 });
    await waitUntil(() => bridgePool.getAuthenticatedNodeIds().length === 2, 6000);
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    await gateway.start();

    const receivedControl = [];
    mobilePool.on("message", (rec) => {
      if (rec?.payload?.op === CATLINK_OP_REQUEST_CLIENT_LOGS) receivedControl.push(rec);
    });

    const reqRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/diagnostics/request-logs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: "dlog_5g_probe01",
          target_platform: "android",
          reason: "5g_remote_diag",
          include_cloud: true,
        }),
      })
    ).json();
    assert.equal(reqRes.ok, true);
    assert.equal(reqRes.data.cloud_nodes_notified.length, 2);

    await waitUntil(() => receivedControl.length > 0, 5000);
    const meta = receivedControl[0].payload.meta;
    assert.equal(meta.request_id, "dlog_5g_probe01");
    assert.equal(meta.target_platform, "android");
    assert.equal(meta.reason, "5g_remote_diag");

    const expectedProof = computeSyncProofV2(
      AUTH_TOKEN,
      CATLINK_OP_REQUEST_CLIENT_LOGS,
      "diagnostics",
      "dlog_5g_probe01",
      {
        target_device_id: meta.target_device_id ?? "",
        target_platform: meta.target_platform ?? "",
        reason: meta.reason ?? "",
        requested_at_ms: meta.requested_at_ms,
      }
    );
    assert.equal(meta.sync_proof_v2, expectedProof);

    // Zero ring pollution: system_control frame must NOT appear in owner:inbox chat messages
    const inboxMsgs = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages?target_entity=owner:inbox&include_all=1`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(
      (inboxMsgs.data?.messages ?? []).some((m) => m.op === CATLINK_OP_REQUEST_CLIENT_LOGS),
      false
    );
  } finally {
    await gateway.close().catch(() => {});
    await mobilePool.close().catch(() => {});
    await bridgePool.close().catch(() => {});
    mobileStore.close();
    bridgeStore.close();
    await nodeA.close();
    await nodeB.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
