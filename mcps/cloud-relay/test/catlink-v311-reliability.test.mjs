import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ORIGIN_KINDS, createRelayError } from "../src/protocol.mjs";
import { signClusterManifest } from "../src/crypto.mjs";
import { RelayRingStore } from "../src/ring-store.mjs";
import { CloudRelayPool } from "../src/relay-pool.mjs";
import { CatLinkMediaStore } from "../src/gateway/media-store.mjs";
import { CatLinkOwnerOutboundBridge } from "../src/gateway/owner-outbound.mjs";
import { CATLINK_OWNER_ENTITY, getMachineRpcEntity, mapGatewayErrorToStatus } from "../src/catlink-rpc.mjs";

const CLUSTER_SECRET = "catlink-v311-test-cluster-secret-20261218";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, "..");

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function findRelayServerBinary() {
  if (process.env.CAT_RELAY_SERVER_BIN && fsSync.existsSync(process.env.CAT_RELAY_SERVER_BIN)) {
    return process.env.CAT_RELAY_SERVER_BIN;
  }
  const base = path.join(PKG_ROOT, "relay-server", "target");
  const candidates = [
    path.join(base, "release", process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server"),
    path.join(base, "debug", process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server"),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  return null;
}

async function getFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startRelayServerNode(binPath, rootDir, nodeId) {
  const port = await getFreePort();
  const dataDir = path.join(rootDir, nodeId);
  await fs.mkdir(dataDir, { recursive: true });
  const child = spawn(
    binPath,
    [
      "--listen",
      `127.0.0.1:${port}`,
      "--data-dir",
      dataDir,
      "--node-id",
      nodeId,
      "--cluster-secret",
      CLUSTER_SECRET,
      "--public-endpoint",
      `127.0.0.1:${port}`,
      "--worker-threads",
      "2",
      "--gc-interval-secs",
      "300",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  let certSha256 = null;
  let stderrBuf = "";
  let stdoutBuf = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Timed out waiting for ${nodeId} startup; stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 10_000);
    const onData = (chunk, isErr) => {
      const s = chunk.toString("utf8");
      if (isErr) stderrBuf += s;
      else stdoutBuf += s;
      for (const line of stdoutBuf.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed.cert_sha256 === "string" && /^[a-f0-9]{64}$/i.test(parsed.cert_sha256)) {
            certSha256 = parsed.cert_sha256.toLowerCase();
            clearTimeout(timer);
            resolve();
            return;
          }
        } catch {}
      }
    };
    child.stdout.on("data", (c) => onData(c, false));
    child.stderr.on("data", (c) => onData(c, true));
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Relay server ${nodeId} exited early (${code}): ${stderrBuf}`));
    });
  });

  await ready;
  return {
    nodeId,
    port,
    certSha256,
    child,
    async close() {
      if (!child.killed) {
        child.kill();
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          child.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

async function waitFor(predicate, { timeoutMs = 6_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

test("v3.1.1 owner-outbound transient cloud timeout degrades safely, dedupes concurrent POST, retries repush, cancels on close, and rejects deterministic failures", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v311-outbound-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const stagedDir = path.join(dir, "staged");
  await fs.mkdir(stagedDir, { recursive: true });

  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
  );
  const stagedFileA = path.join(stagedDir, "ok-pic.png");
  const stagedFileB = path.join(stagedDir, "pin-reject.png");
  const stagedFileC = path.join(stagedDir, "quota-reject.png");
  await fs.writeFile(stagedFileA, samplePng);
  await fs.writeFile(stagedFileB, samplePng);
  await fs.writeFile(stagedFileC, samplePng);

  const repushCalls = [];
  let repushPlan = "fail_once_then_ok";
  let sendBehavior = "transient_after_persist";

  const persistEnvelopeLocally = (opts) => {
    const envelope = {
      msg_id: opts.msgId,
      dedupe_key: opts.dedupeKey,
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      target_entity: opts.targetEntity,
      origin_kind: opts.originKind,
      created_at_ms: Date.now(),
      ttl_sec: 604_800,
      compression: "none",
      nonce_hex: "0".repeat(24),
      ciphertext_b64: Buffer.from(JSON.stringify(opts.payload), "utf8").toString("base64"),
      plain_sha256: sha256Hex(Buffer.from(JSON.stringify(opts.payload), "utf8")),
    };
    ringStore.putEnvelope(envelope, envelope.created_at_ms, { logicalEntity: opts.logicalEntity });
  };

  const fakePool = {
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    isTenantMode: false,
    ringStore,
    getAuthenticatedNodeIds: () => ["aliyun-hz-1", "aliyun-sh-1"],
    async sendMessage(opts) {
      if (sendBehavior === "transient_after_persist") {
        // Real relay-pool persists locally FIRST, then throws ALL_CLOUD_NODES_FAILED with transient attempt codes
        persistEnvelopeLocally(opts);
        await new Promise((r) => setTimeout(r, 40));
        throw createRelayError("ALL_CLOUD_NODES_FAILED", "simulated dual-cloud timeout", {
          attempts: [
            { nodeId: "aliyun-hz-1", code: "REQUEST_TIMEOUT", message: "timeout" },
            { nodeId: "aliyun-sh-1", code: "CONNECTION_CLOSED", message: "closed" },
          ],
        });
      }
      if (sendBehavior === "deterministic_wrapped_after_persist") {
        // Negative test: even if envelope already exists locally, deterministic-only attempts MUST NOT degrade!
        persistEnvelopeLocally(opts);
        throw createRelayError("ALL_CLOUD_NODES_FAILED", "all nodes rejected deterministically", {
          attempts: [
            { nodeId: "aliyun-hz-1", code: "QUOTA_EXCEEDED", message: "quota full" },
            { nodeId: "aliyun-sh-1", code: "TOMBSTONED", message: "entity tombstoned" },
          ],
        });
      }
      if (sendBehavior === "access_pin_required") {
        throw createRelayError("ACCESS_PIN_REQUIRED", "unauthorized entity pin");
      }
      throw new Error("unexpected mode");
    },
    async repushStoredEnvelope(msgId) {
      repushCalls.push(msgId);
      if (repushPlan === "fail_once_then_ok" && repushCalls.length === 1) {
        return { ok: false, nodes: [], failedTransientNodes: ["aliyun-hz-1"], attempts: [{ nodeId: "aliyun-hz-1", code: "REQUEST_TIMEOUT" }] };
      }
      return { ok: true, nodes: ["aliyun-hz-1", "aliyun-sh-1"], failedTransientNodes: [], attempts: [] };
    },
  };

  const mediaStore = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: dir,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfer"),
    chatThumbsRoot: path.join(dir, "chat-thumbs"),
    bundleCacheRoot: path.join(dir, "preview-cache"),
    allowedStagedRoots: [stagedDir],
  });
  await mediaStore.reconcileOnStartup();

  const wsEvents = [];
  const completedEntities = [];
  const internalToken = "v311-test-internal-bearer-token-abcdef123456";
  const bridge = new CatLinkOwnerOutboundBridge({
    pool: fakePool,
    mediaStore,
    deliveryTracker: {
      completeForEntity(entityId, info) {
        completedEntities.push({ entityId, info });
      },
    },
    broadcastWs(frame, entityId) {
      wsEvents.push({ frame, entityId });
    },
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: dir,
    catlinkBundleTtlSec: 3600,
  });

  // Use the real production mapGatewayErrorToStatus (zero fake status mapping!)
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/internal/owner-outbound") {
        await bridge.handlePost(req, res);
        return;
      }
      const m = /^\/internal\/owner-outbound\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && m) {
        bridge.handleGet(req, res, decodeURIComponent(m[1]));
        return;
      }
      res.writeHead(404).end();
    } catch (err) {
      const status = mapGatewayErrorToStatus(err, { internalOutbound: true });
      res.writeHead(status, { "Content-Type": "application/json" }).end(
        JSON.stringify({ ok: false, error_code: err?.code ?? "INTERNAL_ERROR", error_message: err?.message })
      );
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Concurrent dual POST for same deliveryId during transient cloud timeout -> single attachment, single WS push, both 200 accepted!
    const deliveryIdA = "00000000-0000-4000-8000-000000000101";
    const messageIdA = "00000000-0000-4000-8000-000000000201";
    const bodyA = JSON.stringify({
      message_id: messageIdA,
      delivery_id: deliveryIdA,
      route_key: "owner-private-test",
      target_surface: "private",
      text: "Hello owner despite transient cloud timeout!",
      source: {
        machine_id: "development",
        host: "antigravity",
        surface: "desktop",
        conversation_id: "conv_v311_test_source_a",
        title: "Test Partner",
      },
      attachments: [
        {
          staged_path: stagedFileA,
          name: "ok-pic.png",
          mime_type: "image/png",
          bytes: samplePng.length,
          sha256: sha256Hex(samplePng),
        },
      ],
    });
    const [postResA1, postResA2] = await Promise.all([
      fetch(`${baseUrl}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: bodyA,
      }),
      fetch(`${baseUrl}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: bodyA,
      }),
    ]);
    assert.equal(postResA1.status, 200);
    assert.equal(postResA2.status, 200);
    const receiptA1 = await postResA1.json();
    const receiptA2 = await postResA2.json();
    assert.equal(receiptA1.status, "accepted");
    assert.equal(receiptA1.cloud_sync, "pending_local");
    assert.equal(receiptA1.receipt_id, receiptA2.receipt_id);

    // GET reconcile MUST immediately return 200 with exact receipt
    const getResA = await fetch(`${baseUrl}/internal/owner-outbound/${encodeURIComponent(deliveryIdA)}`, {
      headers: { Authorization: `Bearer ${internalToken}` },
    });
    assert.equal(getResA.status, 200);
    assert.equal((await getResA.json()).receipt_id, receiptA1.receipt_id);

    // Single WS broadcast, single preserved attachment, single tracker completion
    assert.equal(wsEvents.length, 1);
    assert.equal(wsEvents[0].frame.data.meta.attachments.length, 1);
    const savedFileId = wsEvents[0].frame.data.meta.attachments[0].file_id;
    assert.ok(fsSync.existsSync(mediaStore.getUploadedFile(savedFileId).filePath));
    assert.equal(completedEntities.length, 1);

    // 2. Negative test (real mapGatewayErrorToStatus -> 403): deterministic ACCESS_PIN_REQUIRED rejects & rolls back attachment
    sendBehavior = "access_pin_required";
    const postResB = await fetch(`${baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: "msg-pin-reject-0002",
        delivery_id: "deliv-pin-reject-0002",
        text: "Should be rejected by pin",
        attachments: [{ staged_path: stagedFileB, name: "pin-reject.png", mime_type: "image/png", bytes: samplePng.length, sha256: sha256Hex(samplePng) }],
      }),
    });
    assert.equal(postResB.status, 403, "Real mapGatewayErrorToStatus must map ACCESS_PIN_REQUIRED to 403 (not 500 or 200)");
    assert.equal([...mediaStore.listAllUploadedFiles()].length, 1, "Rejected PIN attachment must be rolled back");

    // 3. Negative test: ALL_CLOUD_NODES_FAILED whose attempts are ALL deterministic rejects (even if persisted locally!) MUST NOT degrade!
    sendBehavior = "deterministic_wrapped_after_persist";
    const postResC = await fetch(`${baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: "msg-quota-reject-0003",
        delivery_id: "deliv-quota-reject-0003",
        text: "Deterministic quota/tombstone reject must never degrade to 200",
        attachments: [{ staged_path: stagedFileC, name: "quota-reject.png", mime_type: "image/png", bytes: samplePng.length, sha256: sha256Hex(samplePng) }],
      }),
    });
    assert.equal(postResC.status, 503, "Deterministic wrapped error must fail (never 200 accepted)");
    const getResC = await fetch(`${baseUrl}/internal/owner-outbound/deliv-quota-reject-0003`, {
      headers: { Authorization: `Bearer ${internalToken}` },
    });
    assert.equal(getResC.status, 404, "Deterministic reject must not persist an outbound_receipt");
    assert.equal([...mediaStore.listAllUploadedFiles()].length, 1, "Deterministic reject must roll back staged attachment");

    // 4. First reconcile attempt at ~2s fails transiently -> backoff schedules second attempt (~5s later) and succeeds!
    await waitFor(() => repushCalls.length >= 1, { timeoutMs: 4_000, label: "first repush attempt" });
    assert.equal(`rcpt_${repushCalls[0]}`, receiptA1.receipt_id);
    await waitFor(() => repushCalls.length >= 2, { timeoutMs: 7_000, label: "second backoff repush attempt" });
    assert.equal(repushCalls.length, 2);

    // 5. close() rejects new POST with 503 GATEWAY_CLOSED & cancels pending reconcile timers; resetForStart() restores operation
    sendBehavior = "transient_after_persist";
    const postResD = await fetch(`${baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: "msg-cancel-timer-0004",
        delivery_id: "deliv-cancel-timer-0004",
        text: "Timer must be cancelled by close()",
      }),
    });
    assert.equal(postResD.status, 200);
    bridge.close();
    const postAfterClose = await fetch(`${baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: "msg-after-close-0005",
        delivery_id: "deliv-after-close-0005",
        text: "Must fail 503 while closed",
      }),
    });
    assert.equal(postAfterClose.status, 503);
    // Wait 2.3s to prove cancelled timer for deliv-cancel-timer-0004 never fired
    await new Promise((r) => setTimeout(r, 2_300));
    assert.equal(repushCalls.length, 2, "close() must cancel pending reconcile timers");
    bridge.resetForStart();
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(() => resolve()));
    ringStore.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v3.1.1 Real Binary E2E: concurrent RangeSync over 120 envelopes never blocks PING heartbeat, ephemeral control defaults to 300s TTL, and repushStoredEnvelope delivers once idempotently", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v311-bin-e2e-"));
  const cloudNode = await startRelayServerNode(binPath, dir, "v311-cloud-1");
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

  const ringA = new RelayRingStore({ dbPath: path.join(dir, "dev-ring.sqlite") });
  const ringB = new RelayRingStore({ dbPath: path.join(dir, "train-ring.sqlite") });
  const poolA = new CloudRelayPool({
    peerId: "P_dev_v311",
    machineId: "development",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ringA,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, getMachineRpcEntity("development")],
  });
  const poolB = new CloudRelayPool({
    peerId: "P_train_v311",
    machineId: "training",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ringB,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  const receivedByB = [];
  poolB.on("message", (m) => {
    receivedByB.push(m.msg_id);
  });

  try {
    await Promise.all([poolA.start(), poolB.start()]);
    await waitFor(
      () => poolA.getAuthenticatedNodeIds().length === 1 && poolB.getAuthenticatedNodeIds().length === 1,
      { timeoutMs: 6_000, label: "v311 dual pools auth" }
    );

    // 1. Ephemeral SYSTEM_CONTROL & L_catlink_rpc default to 300s TTL; normal chat defaults to 604800s (7d)
    const ctlSent = await poolA.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      dedupeKey: "v311-ctl-ttl-1",
      payload: { op: "catlink_device_presence", body: "{}" },
    });
    assert.equal(ctlSent.envelope.ttl_sec, 300, "SYSTEM_CONTROL must default to 300s TTL");

    const rpcSent = await poolA.sendMessage({
      targetEntity: getMachineRpcEntity("development"),
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "v311-rpc-ttl-1",
      payload: { op: "catlink_rpc_req", body: "{}" },
    });
    assert.equal(rpcSent.envelope.ttl_sec, 300, "L_catlink_rpc:* must default to 300s TTL");

    const chatSent = await poolA.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "v311-chat-ttl-1",
      payload: { op: "owner_outbound", body: "durable chat 7d" },
    });
    assert.equal(chatSent.envelope.ttl_sec, 604_800, "Regular chat must preserve 7-day 604800s TTL");

    // 2. Seed 120 4KiB envelopes + 21 echoed tombstones, then run concurrent RangeSync + PING on same connection
    const filler = "X".repeat(4096);
    for (let i = 0; i < 120; i += 1) {
      await poolA.sendMessage({
        targetEntity: CATLINK_OWNER_ENTITY,
        originKind: ORIGIN_KINDS.AGENT_PEER,
        dedupeKey: `v311-bulk-${i}`,
        payload: { op: "owner_outbound", body: `${i}:${filler}` },
      });
    }

    const conn = poolA.getConnection(cloudNode.nodeId);
    assert.ok(conn);
    const tombstones = Array.from({ length: 21 }, (_, idx) => ({
      kind: "message",
      target_id: `msg_tomb_repeat_${idx}`,
      deleted_at_ms: Date.now() - 60_000,
    }));
    await conn.sendRangeSyncReq({
      req_id: "rsync_seed_tombs",
      phase: "summary",
      entities: [CATLINK_OWNER_ENTITY],
      tombstones,
      total_count: 0,
      total_xor_hex: "0".repeat(64),
      buckets: [],
    });

    const [syncRes1, syncRes2, pingRes] = await Promise.all([
      conn.sendRangeSyncReq({
        req_id: "rsync_concurrent_1",
        phase: "summary",
        entities: [CATLINK_OWNER_ENTITY],
        tombstones,
        total_count: 0,
        total_xor_hex: "0".repeat(64),
        buckets: [],
      }),
      conn.sendRangeSyncReq({
        req_id: "rsync_concurrent_2",
        phase: "summary",
        entities: [CATLINK_OWNER_ENTITY],
        tombstones,
        total_count: 0,
        total_xor_hex: "0".repeat(64),
        buckets: [],
      }),
      conn.ping({ timeoutMs: 2_000 }),
    ]);
    assert.ok(syncRes1 && (syncRes1.phase === "diff" || syncRes1.phase === "done"));
    assert.ok(syncRes2 && (syncRes2.phase === "diff" || syncRes2.phase === "done"));
    assert.ok(pingRes && pingRes.rttMs < 200, `PING during concurrent RangeSync must stay <200ms, got ${pingRes?.rttMs}ms`);

    // 3. repushStoredEnvelope delivers locally stored envelope to peer B exactly ONCE (second repush is idempotent DUPLICATE!)
    const localOnly = poolA.storeLocalMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      logicalEntity: "conv:development:antigravity:repush-test",
      originKind: ORIGIN_KINDS.AGENT_PEER,
      dedupeKey: "owner-outbound:repush-test-1",
      msgId: "msg_out_repush_test_0001",
      payload: {
        op: "owner_outbound",
        body: "locally persisted then repushed",
        meta: { conversation_entity: "conv:development:antigravity:repush-test" },
      },
    });
    const repush1 = await poolA.repushStoredEnvelope(localOnly.msg_id, { fanoutAllNodes: true, timeoutMs: 4_000 });
    assert.equal(repush1.ok, true);
    assert.deepEqual(repush1.nodes, [cloudNode.nodeId]);
    assert.deepEqual(repush1.failedTransientNodes, []);
    await waitFor(() => receivedByB.includes(localOnly.msg_id), { timeoutMs: 4_000, label: "peer B receives repushed envelope" });

    // Second repush must succeed idempotently (DUPLICATE) and MUST NOT cause duplicate delivery to peer B
    const repush2 = await poolA.repushStoredEnvelope(localOnly.msg_id, { fanoutAllNodes: true, timeoutMs: 4_000 });
    assert.equal(repush2.ok, true);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      receivedByB.filter((id) => id === localOnly.msg_id).length,
      1,
      "Idempotent duplicate repush must NOT deliver duplicate message to peer B"
    );

    const tracks = ringA.getStatesForMessage(localOnly.msg_id);
    assert.ok(
      tracks.some((st) => st.reporter_peer === cloudNode.nodeId && st.stage === 1),
      "repushStoredEnvelope must record stage=1 CLOUD_STORED state track"
    );
  } finally {
    await Promise.all([
      poolA.close({ closeRingStore: true }).catch(() => {}),
      poolB.close({ closeRingStore: true }).catch(() => {}),
    ]);
    await cloudNode.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
