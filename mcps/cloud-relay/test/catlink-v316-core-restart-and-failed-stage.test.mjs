import test from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  CATLINK_RPC_ENTITY,
  CommunicationCoreBridge,
  DELIVERY_STAGES,
  LocalAppGateway,
  RelayRingStore,
  mapGatewayErrorToStatus,
} from "../src/index.mjs";

const AUTH_TOKEN = "catlink-v316-test-token-0123456789abcdef";

function createFakePool({ machineId = "development", peerId = "P_dev_v316", ringStore }) {
  const ee = new EventEmitter();
  const stateReports = [];
  const pool = Object.assign(ee, {
    machineId,
    peerId,
    epoch: 14,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_PEER_SYNC_ENTITY, CATLINK_RPC_ENTITY],
    stateReports,
    getAuthenticatedNodeIds: () => ["aliyun-sh-1", "aliyun-hz-2"],
    getPoolStatus: () => ({ epoch: 14, nodes: [], manifest_nodes: [], online_machines: [machineId] }),
    getContacts: () => ({}),
    listConversationPrefs: () => [],
    getConversationPref: () => ({ read_cursor_seq: 0, read_until_ts_ms: 0, read_msg_id: "", muted: false, pinned: false, updated_at_ms: 0 }),
    updateConversationPref: (_e, p) => p,
    listEntitySummaries: () => [],
    getOwnerProfileSync: () => ringStore.getOwnerProfileSync(),
    getOwnerEntityAvatarStats: () => ringStore.getOwnerEntityAvatarStats(),
    isTransferFileTombstoned: () => false,
    hasAuthoritativeCloudPresence: () => true,
    storeLocalMessage: ({ targetEntity, logicalEntity, payload, originKind, dedupeKey, msgId }) => {
      const id = msgId ?? `msg_v316_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const dk = dedupeKey ?? `dk_${id}`;
      const env = {
        msg_id: id,
        dedupe_key: dk,
        from_peer: peerId,
        from_machine: machineId,
        target_entity: targetEntity,
        origin_kind: originKind,
        created_at_ms: Date.now(),
        plain_sha256: "0".repeat(64),
        ciphertext_b64: "AA==",
        nonce_hex: "00".repeat(12),
      };
      const put = ringStore.putEnvelope(env, Date.now(), { logicalEntity: logicalEntity ?? targetEntity });
      return {
        msg_id: id,
        dedupe_key: dk,
        local_cursor_seq: put.localCursorSeq,
        plain_sha256: env.plain_sha256,
        envelope: env,
        node_id: "local",
        ack: { ok: true },
      };
    },
    reportStateTrack: (input) => {
      stateReports.push(input);
      const track = {
        msg_id: input.msgId,
        reporter_peer: input.reporterPeer,
        target_entity: input.targetEntity,
        from_peer: input.fromPeer,
        stage: input.stage,
        ack_seq: input.ackSeq,
        result: input.result ?? null,
        note: input.note ?? null,
        meta: input.meta ?? {},
        updated_at_ms: Date.now(),
      };
      ringStore.upsertStateTrack(track);
      return { updated: true, current: track, sentNodeIds: [] };
    },
    sendMessage: async (opts) => pool.storeLocalMessage(opts),
  });
  return pool;
}

function startMockCoreServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let rpc = null;
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
        handler(req, res, rpc);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function jsonRpcOk(res, id, structuredContent) {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    },
  });
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

test("v3.1.6 core restart resilience: sendToConversation & postBoardMessage survive real port-swap downtime via pre-connect backoff, never retry post-send socket resets, and abort promptly on close()", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v316-restart-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const endpointFile = path.join(tmpDir, "runtime-endpoint.json");

  // 1. Start old core on port A, warm bridge cache, then shut down port A to simulate 20s restart window
  let coreA = await startMockCoreServer((_req, res, rpc) => {
    jsonRpcOk(res, rpc.id, { ok: true, contacts: [], boards: [], targets: [], conversations: [] });
  });
  await fs.writeFile(endpointFile, JSON.stringify({ url: coreA.url }), "utf8");

  const bridge = new CommunicationCoreBridge({
    endpointFile,
    localMachineId: "development",
    restartRetryBudgetMs: 3_000,
    restartRetryDelaysMs: [40, 80, 120],
  });
  t.after(() => bridge.close());

  // Warm cached endpointUrl pointing to port A
  assert.equal(await bridge.resolveEndpointUrl({ forceReload: false }), coreA.url);
  await coreA.close();
  coreA = null;

  // Prepare new core on port B arriving 200ms later (simulating core restart port swap!)
  const receivedSends = [];
  const receivedPosts = [];
  let coreB = null;
  const swapTimer = setTimeout(async () => {
    coreB = await startMockCoreServer((_req, res, rpc) => {
      const name = rpc?.params?.name;
      const args = rpc?.params?.arguments ?? {};
      if (name === "communication_send_message") {
        receivedSends.push(args);
        jsonRpcOk(res, rpc.id, {
          message: { message_id: "core_msg_after_swap", delivery_status: "accepted" },
          delivery: { status: "accepted" },
        });
        return;
      }
      if (name === "communication_board" && args.action === "post") {
        receivedPosts.push(args);
        jsonRpcOk(res, rpc.id, { post: { seq: 12, body: args.body } });
        return;
      }
      jsonRpcOk(res, rpc.id, { ok: true });
    });
    await fs.writeFile(endpointFile, JSON.stringify({ url: coreB.url }), "utf8");
  }, 200);
  t.after(async () => {
    clearTimeout(swapTimer);
    await coreB?.close().catch(() => {});
  });

  // Fire sendToConversation right into the dead port A window -> MUST transparently wait and land on port B!
  const sendRes = await bridge.sendToConversation({
    target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-1" },
    text: "核心热切窗口无感送达测试",
    dedupeKey: "dk_restart_test_1",
  });
  assert.equal(sendRes.message.message_id, "core_msg_after_swap");
  assert.equal(receivedSends.length, 1, "Must land exactly once on new core port");
  assert.equal(receivedSends[0].dedupe_key, "dk_restart_test_1");

  // 2. Now stop port B and bring up port C 180ms later -> postBoardMessage must also survive seamlessly with stable client_post_id
  await coreB.close();
  coreB = null;
  let coreC = null;
  const swapTimer2 = setTimeout(async () => {
    coreC = await startMockCoreServer((_req, res, rpc) => {
      const args = rpc?.params?.arguments ?? {};
      receivedPosts.push(args);
      jsonRpcOk(res, rpc.id, { post: { seq: 13, body: args.body } });
    });
    await fs.writeFile(endpointFile, JSON.stringify({ url: coreC.url }), "utf8");
  }, 180);
  t.after(async () => {
    clearTimeout(swapTimer2);
    await coreC?.close().catch(() => {});
  });

  const boardRes = await bridge.postBoardMessage({
    machineId: "development",
    boardId: "b-test",
    body: "热切期交流板发帖测试",
  });
  assert.equal(boardRes.post.seq, 13);
  assert.equal(receivedPosts.length, 1);
  assert.ok(typeof receivedPosts[0].client_post_id === "string" && receivedPosts[0].client_post_id.startsWith("catlink_board_"));

  // 3. SAFETY BOUNDARY: Post-connect socket reset (ECONNRESET after core accepted bytes) MUST NOT enter multi-round retry loop!
  await coreC.close();
  coreC = null;
  let resetHits = 0;
  const resetCore = await startMockCoreServer((req, _res) => {
    resetHits += 1;
    // Destroy socket AFTER request body arrived (simulating post-ingest drop -> non-retryable for backoff loop)
    req.socket.destroy();
  });
  t.after(() => resetCore.close());
  await fs.writeFile(endpointFile, JSON.stringify({ url: resetCore.url }), "utf8");

  await assert.rejects(
    () =>
      bridge.sendToConversation({
        target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-reset" },
        text: "发包后断流不盲重发",
        dedupeKey: "dk_reset_guard",
      }),
    (err) => err?.code !== "CORE_UNAVAILABLE"
  );
  // Only initial attempt + existing single endpoint-reload fallback at most (<=2), NEVER a multi-round backoff storm!
  assert.ok(resetHits <= 2, `Post-connect socket reset must not trigger multi-round backoff loop (got ${resetHits} hits)`);

  // 4. close() during active restart backoff MUST abort immediately (no hanging timer!)
  await resetCore.close();
  const closingBridge = new CommunicationCoreBridge({
    endpointFile,
    localMachineId: "development",
    restartRetryBudgetMs: 10_000,
    restartRetryDelaysMs: [200, 500],
  });
  const t0 = Date.now();
  const pendingSend = closingBridge.sendToConversation({
    target: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv-close" },
    text: "关闭中断测试",
  });
  setTimeout(() => closingBridge.close(), 60);
  await assert.rejects(() => pendingSend, (err) => err?.code === "CORE_BRIDGE_CLOSED");
  assert.ok(Date.now() - t0 < 1_000, "close() must abort restart backoff promptly");
});

test("v3.1.6 meta.failed_stage honesty: stage 3 (core ingest failure -> 503 CORE_UNAVAILABLE), stage 4 (failed_before_send), and stage 5 (async processing failed)", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v316-stages-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const store = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  t.after(() => store.close());
  const pool = createFakePool({ ringStore: store });

  const endpointFile = path.join(tmpDir, "runtime-endpoint.json");
  // Allocate a guaranteed-closed port for Stage 3 failure test
  const tempSrv = await startMockCoreServer((_req, res) => res.end());
  const deadUrl = tempSrv.url;
  await tempSrv.close();
  await fs.writeFile(endpointFile, JSON.stringify({ url: deadUrl }), "utf8");

  const coreBridge = new CommunicationCoreBridge({
    endpointFile,
    localMachineId: "development",
    restartRetryBudgetMs: 120,
    restartRetryDelaysMs: [30, 40],
  });
  t.after(() => coreBridge.close());

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    coreBridge,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpDir,
    deliveryTrackerPollMs: 120,
  });
  await gw.start();
  t.after(() => gw.close());

  // Verify bootstrap reports 3.1.10 with 24 capabilities
  const bootRes = await (
    await fetch(`${gw.baseUrl}/api/v1/bootstrap`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  ).json();
  assert.equal(bootRes.data.bridge_version, "3.1.10");
  assert.equal(Object.keys(bootRes.data.capabilities).length, 24);

  // 1. Stage 3 failure: core dead beyond retry budget -> HTTP 503 CORE_UNAVAILABLE + state_tracks meta.failed_stage === 3
  const stage3Http = await fetch(`${gw.baseUrl}/api/v1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      target_entity: "conv:development:antigravity:stage3-fail",
      body: "核心离线未入账测试",
    }),
  });
  assert.equal(stage3Http.status, 503, "Exhausted core restart backoff must return HTTP 503");
  const stage3Json = await stage3Http.json();
  assert.equal(stage3Json.error_code, "CORE_UNAVAILABLE");
  assert.equal(mapGatewayErrorToStatus({ code: "CORE_UNAVAILABLE" }), 503);

  const stage3Report = pool.stateReports.find((r) => r.targetEntity === "conv:development:antigravity:stage3-fail");
  assert.ok(stage3Report, "Stage 3 failure must persist terminal state_track");
  assert.equal(stage3Report.stage, DELIVERY_STAGES.PROCESSED);
  assert.equal(stage3Report.result, "failed");
  assert.equal(stage3Report.meta.failed_stage, DELIVERY_STAGES.CORE_INGESTED);
  assert.equal(stage3Report.meta.error_code, "CORE_UNAVAILABLE");

  // 2. Bring up mock core for Stage 4 (failed_before_send) & Stage 5 (async processing failed)
  let mode = "stage4_sync_fail";
  const liveCore = await startMockCoreServer((_req, res, rpc) => {
    const name = rpc?.params?.name;
    if (name === "communication_send_message") {
      if (mode === "stage4_sync_fail") {
        jsonRpcOk(res, rpc.id, {
          message: { message_id: "core_stage4_1", delivery_status: "failed_before_send" },
          delivery: { status: "failed_before_send", error: { message: "目标对话未在线" } },
        });
        return;
      }
      jsonRpcOk(res, rpc.id, {
        message: { message_id: "core_stage5_1", delivery_status: "accepted" },
        delivery: { status: "accepted" },
        next_cursor: "cur_1",
      });
      return;
    }
    if (name === "communication_wait") {
      jsonRpcOk(res, rpc.id, {
        next_cursor: "cur_2",
        events: [{ kind: "processing", data: { processing: "failed", note: "模型调用异常" } }],
      });
      return;
    }
    jsonRpcOk(res, rpc.id, { ok: true });
  });
  t.after(() => liveCore.close());
  await fs.writeFile(endpointFile, JSON.stringify({ url: liveCore.url }), "utf8");

  // 2a. Stage 4 failure (ingested by core, rejected before host injection) -> meta.failed_stage === 4
  const stage4Http = await fetch(`${gw.baseUrl}/api/v1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      target_entity: "conv:development:antigravity:stage4-fail",
      body: "目标离线拒收测试",
    }),
  });
  const stage4Text = await stage4Http.text();
  assert.equal(stage4Http.status, 200, stage4Text);
  const stage4Body = JSON.parse(stage4Text);
  const stage4State = stage4Body.data.message.states.find((s) => s.result === "failed");
  assert.ok(stage4State, "Stage 4 failed_before_send state must be returned in clean message");
  assert.equal(stage4State.meta.failed_stage, DELIVERY_STAGES.HOST_DELIVERED);
  assert.equal(stage4State.meta.delivery_status, "failed_before_send");

  // 2b. Stage 5 failure (accepted -> delivered -> target reports processing=failed) -> meta.failed_stage === 5
  mode = "stage5_async_fail";
  const stage5Http = await fetch(`${gw.baseUrl}/api/v1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      target_entity: "conv:development:antigravity:stage5-fail",
      body: "对方处理失败测试",
    }),
  });
  const stage5Text = await stage5Http.text();
  assert.equal(stage5Http.status, 200, stage5Text);
  const stage5MsgId = JSON.parse(stage5Text).data.message.msg_id;

  const deadline = Date.now() + 3_000;
  let stage5Failed = null;
  while (Date.now() < deadline) {
    const sts = store.getStatesForMessage(stage5MsgId);
    stage5Failed = sts.find((s) => s.stage === DELIVERY_STAGES.PROCESSED && s.result === "failed");
    if (stage5Failed) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(stage5Failed, "Async processing=failed must emit terminal state track");
  assert.equal(stage5Failed.meta.failed_stage, DELIVERY_STAGES.PROCESSED);
  assert.equal(stage5Failed.note, "模型调用异常");
});
