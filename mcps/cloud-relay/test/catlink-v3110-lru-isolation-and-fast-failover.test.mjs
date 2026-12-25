import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  generateSelfSignedCert,
} from "../src/index.mjs";
import {
  FRAME_TYPES,
  PROTOCOL_VERSION,
  WIRE_PREFACE,
  WireFrameDecoder,
  decodeHybridFramePayload,
  decodeJsonFramePayload,
  encodeJsonFrame,
} from "../src/protocol.mjs";
import { computeAuthHmac, signClusterManifest } from "../src/crypto.mjs";
import { CatLinkMediaStore } from "../src/gateway/media-store.mjs";
import { CatLinkOwnerOutboundBridge } from "../src/gateway/owner-outbound.mjs";
import { CATLINK_BRIDGE_VERSION } from "../src/gateway/routes-social.mjs";

const CLUSTER_SECRET = "crs_v1_test_v3110_lru_failover_secret_0123456789abcdef";

async function waitFor(predicate, timeoutMs = 6_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function createSparseFile(filePath, sizeBytes) {
  const fh = await fs.open(filePath, "w");
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

async function startMockCloudNode({
  nodeId = "mock-cloud",
  secret = CLUSTER_SECRET,
  blackholeInit = false,
  blackholeFinish = false,
  stallOnChunkCount = null,
  pingDelayMs = 0,
  freeBytes = 2 * 1024 * 1024 * 1024,
  rejectInitCode = null,
} = {}) {
  const cert = generateSelfSignedCert(nodeId);
  const clients = new Set();
  const stats = {
    authCount: 0,
    bundleInitCount: 0,
    bundleCompleteCount: 0,
    envelopeCount: 0,
    storedBundles: [],
    blackholeInit,
    blackholeFinish,
    stallOnChunkCount,
    pingDelayMs,
    freeBytes,
    rejectInitCode,
  };
  let seq = 0;

  const server = tls.createServer({ key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.3" }, (sock) => {
    const decoder = new WireFrameDecoder();
    let prefaceSeen = false;
    let prefaceBuf = Buffer.alloc(0);
    const challenge = crypto.randomBytes(16).toString("hex");
    const clientState = { sock, chunksSeen: 0, uploads: new Map() };
    clients.add(clientState);

    sock.on("data", (chunk) => {
      let body = chunk;
      if (!prefaceSeen) {
        prefaceBuf = Buffer.concat([prefaceBuf, chunk]);
        if (prefaceBuf.length < WIRE_PREFACE.length) return;
        prefaceSeen = true;
        body = prefaceBuf.subarray(WIRE_PREFACE.length);
        prefaceBuf = Buffer.alloc(0);
        sock.write(encodeJsonFrame(FRAME_TYPES.SERVER_HELLO, {
          protocol: PROTOCOL_VERSION,
          node_id: nodeId,
          node_state: "ACTIVE",
          epoch: 1,
          challenge,
        }));
        if (body.length === 0) return;
      }

      let frames;
      try {
        frames = decoder.push(body);
      } catch {
        sock.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.frameType === FRAME_TYPES.CLIENT_AUTH) {
          const auth = decodeJsonFramePayload(frame.payload);
          const expected = computeAuthHmac(secret, {
            challenge,
            peer_id: auth.peer_id,
            machine_id: auth.machine_id,
            role: auth.role,
            timestamp_ms: auth.timestamp_ms,
          });
          if (auth.hmac !== expected) {
            sock.destroy();
            return;
          }
          stats.authCount += 1;
          sock.write(encodeJsonFrame(FRAME_TYPES.AUTH_OK, {
            ok: true,
            node_id: nodeId,
            node_state: "ACTIVE",
            epoch: 1,
          }));
        } else if (frame.frameType === FRAME_TYPES.PING) {
          const p = decodeJsonFramePayload(frame.payload);
          const sendPong = () => {
            if (sock.destroyed || !sock.writable) return;
            sock.write(encodeJsonFrame(FRAME_TYPES.PONG, {
              seq: p.seq,
              client_ts_ms: p.client_ts_ms,
              server_ts_ms: Date.now(),
              node_state: "ACTIVE",
              free_bytes: stats.freeBytes,
            }));
          };
          if (stats.pingDelayMs > 0) {
            setTimeout(sendPong, stats.pingDelayMs).unref?.();
          } else {
            sendPong();
          }
        } else if (frame.frameType === FRAME_TYPES.RELAY_ENVELOPE) {
          const env = decodeJsonFramePayload(frame.payload);
          seq += 1;
          stats.envelopeCount += 1;
          sock.write(encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
            req_id: env.req_id,
            msg_id: env.msg_id,
            status: "STORED",
            server_seq: seq,
          }));
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_UPLOAD_INIT) {
          const init = decodeJsonFramePayload(frame.payload);
          stats.bundleInitCount += 1;
          if (stats.blackholeInit) {
            continue;
          }
          if (stats.rejectInitCode) {
            sock.write(encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
              req_id: init.req_id,
              bundle_id: init.bundle_id,
              status: "REJECTED",
              error_code: stats.rejectInitCode,
              error_message: `Rejected with ${stats.rejectInitCode}`,
            }));
            continue;
          }
          clientState.chunksSeen = 0;
          clientState.uploads.set(init.bundle_id, {
            totalBytes: init.total_bytes,
            receivedBytes: 0,
            sha256: init.bundle_sha256,
          });
          sock.write(encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
            req_id: init.req_id,
            bundle_id: init.bundle_id,
            status: "READY_TO_STREAM",
          }));
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_CHUNK) {
          const { header, data } = decodeHybridFramePayload(frame.payload);
          const rec = clientState.uploads.get(header.bundle_id);
          if (rec) rec.receivedBytes += data.length;
          clientState.chunksSeen += 1;
          if (stats.stallOnChunkCount && clientState.chunksSeen >= stats.stallOnChunkCount) {
            sock.pause();
            return;
          }
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_COMPLETE) {
          const fin = decodeJsonFramePayload(frame.payload);
          stats.bundleCompleteCount += 1;
          if (stats.blackholeFinish) {
            continue;
          }
          stats.storedBundles.push(fin.bundle_id);
          sock.write(encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
            req_id: fin.req_id,
            bundle_id: fin.bundle_id,
            status: "STORED",
          }));
        }
      }
    });

    sock.on("close", () => clients.delete(clientState));
    sock.on("error", () => {});
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    nodeId,
    port,
    certSha256: cert.certSha256,
    stats,
    close: async () => {
      for (const c of clients) c.sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("v3.1.10 MediaStore dual-bucket LRU isolation, proportional caps, smooth unpinned reserve, storage stats & restart persistence", async (t) => {
  assert.equal(CATLINK_BRIDGE_VERSION, "3.1.11");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3110-lru-"));
  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const fakePool = {
    ringStore: ring,
    isTransferFileTombstoned: () => false,
  };
  t.after(async () => {
    try { ring.close(); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const MiB = 1024 * 1024;
  // Verify proportional default oversized cap scaling (no hard 4 GiB floor on custom small budgets!)
  const custom64Store = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: path.join(tmpDir, "w64"),
    uploadRoot: path.join(tmpDir, "u64"),
    transferRoot: path.join(tmpDir, "t64"),
    chatThumbsRoot: path.join(tmpDir, "c64"),
    bundleCacheRoot: path.join(tmpDir, "b64"),
    maxUploadBytes: 16 * MiB,
    uploadCacheBudgetBytes: 64 * MiB,
    transferBudgetBytes: 512 * MiB,
  });
  assert.equal(custom64Store.resolveOversizedBudgetBytes("upload"), 256 * MiB, "64 MiB custom budget must scale 4x -> 256 MiB, not jump to 4 GiB");
  assert.equal(custom64Store.resolveOversizedBudgetBytes("transfer"), 4 * 1024 * MiB, "512 MiB default budget gets 4 GiB oversized pool");

  const mediaStore = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: path.join(tmpDir, "work"),
    uploadRoot: path.join(tmpDir, "uploads"),
    transferRoot: path.join(tmpDir, "transfers"),
    chatThumbsRoot: path.join(tmpDir, "thumbs"),
    bundleCacheRoot: path.join(tmpDir, "bundles"),
    maxUploadBytes: 8 * MiB, // regularCutoffBytes = 8 MiB
    uploadCacheBudgetBytes: 20 * MiB, // production-sized (>= 16 MiB) -> dual-bucket active!
    oversizedUploadBudgetBytes: 25 * MiB,
    transferBudgetBytes: 20 * MiB,
    oversizedTransferBudgetBytes: 25 * MiB,
    allowedStagedRoots: [],
  });
  await mediaStore.reconcileOnStartup();

  const commitSparse = async (fileId, name, sizeBytes, { pinUntilMs = 0, scope = "upload" } = {}) => {
    const dir = scope === "transfer" ? path.join(tmpDir, "transfers") : path.join(tmpDir, "uploads");
    const tmpPath = path.join(dir, `${fileId}.tmp.test`);
    await createSparseFile(tmpPath, sizeBytes);
    return await mediaStore.commitStoredFile({
      fileId,
      safeName: name,
      tmpPath,
      bytes: sizeBytes,
      sha256: "a".repeat(64),
      pinUntilMs,
      explicitMime: "video/mp4",
      scope,
    });
  };

  // 1. Two oversized 12 MiB videos (24 MiB > 20 MiB regular budget) never evict regular 3 MiB chat files.
  const now = Date.now();
  await commitSparse("f_big_0001", "big1.mp4", 12 * MiB, { pinUntilMs: 0 });
  await commitSparse("f_big_0002", "big2.mp4", 12 * MiB, { pinUntilMs: now + 30 * 60_000 });

  const regularIds = [];
  for (let i = 1; i <= 5; i += 1) {
    const fid = `f_reg_000${i}`;
    regularIds.push(fid);
    await commitSparse(fid, `chat_${i}.mp4`, 3 * MiB, { pinUntilMs: 0 });
  }
  for (const fid of regularIds) {
    assert.ok(mediaStore.getUploadedFile(fid), `Regular file ${fid} MUST NOT be evicted by oversized videos`);
  }

  // Verify split-bucket storage stats accuracy.
  const statsMid = await mediaStore.getStorageStats();
  assert.equal(statsMid.uploads_cache.regular_bytes, 15 * MiB);
  assert.equal(statsMid.uploads_cache.oversized_bytes, 24 * MiB);
  assert.equal(statsMid.uploads_cache.oversized_budget_bytes, 25 * MiB);
  assert.equal(statsMid.uploads_cache.regular_tracked_items, 5);
  assert.equal(statsMid.uploads_cache.oversized_tracked_items, 2);

  // 2. 3rd oversized 12 MiB video pushes oversized bucket to 36 MiB > 25 MiB cap:
  //    evicts ONLY oldest unpinned oversized file; regular bucket stays 100% intact.
  await commitSparse("f_big_0003", "big3.mp4", 12 * MiB, { pinUntilMs: now + 30 * 60_000 });
  assert.equal(mediaStore.getUploadedFile("f_big_0001"), null);
  assert.ok(mediaStore.getUploadedFile("f_big_0002"));
  assert.ok(mediaStore.getUploadedFile("f_big_0003"));
  for (const fid of regularIds) {
    assert.ok(mediaStore.getUploadedFile(fid));
  }

  // 3. Pinned 6 MiB AI outbound video survives regular LRU + persists pinUntilMs across restart.
  const stagedPath = path.join(tmpDir, "ai_waterfall.mp4");
  const stagedBuf = Buffer.alloc(6 * MiB, 0x42);
  await fs.writeFile(stagedPath, stagedBuf);
  const stagedSha = crypto.createHash("sha256").update(stagedBuf).digest("hex");
  const pinnedUntil = Date.now() + 30 * 60_000;
  const aiStored = await mediaStore.copyVerifiedStagedAttachment(
    {
      staged_path: stagedPath,
      name: "hikari_p1_waterfall.mp4",
      mime_type: "video/mp4",
      bytes: stagedBuf.length,
      sha256: stagedSha,
    },
    { pinUntilMs: pinnedUntil }
  );
  assert.equal(mediaStore.getUploadedFile("f_reg_0001"), null);
  assert.ok(mediaStore.getUploadedFile(aiStored.file_id));
  assert.equal(mediaStore.getUploadedFile(aiStored.file_id).pinUntilMs, pinnedUntil);

  // 4. Verify transfer scope dual-bucket isolation independently.
  await commitSparse("f_tr_big_1", "transfer_big.mp4", 12 * MiB, { scope: "transfer", pinUntilMs: now + 60_000 });
  await commitSparse("f_tr_big_2", "transfer_big2.mp4", 12 * MiB, { scope: "transfer", pinUntilMs: now + 60_000 });
  await commitSparse("f_tr_reg_1", "transfer_note.pdf", 4 * MiB, { scope: "transfer", pinUntilMs: 0 });
  assert.ok(mediaStore.getUploadedFile("f_tr_reg_1"), "Regular transfer file must not be evicted by oversized transfer videos");

  // 5. Smooth keepUnpinnedReserve guard (P2-4): even when pinnedBytes (19 MiB) is just below budget (20 MiB),
  //    unpinned reserve (25% = 5 MiB) prevents wiping unpinned items below 5 MiB!
  const resDir = path.join(tmpDir, "reserve");
  const resRing = new RelayRingStore({ dbPath: path.join(tmpDir, "reserve.sqlite") });
  t.after(() => { try { resRing.close(); } catch {} });
  const resStore = new CatLinkMediaStore({
    pool: { ringStore: resRing, isTransferFileTombstoned: () => false },
    bundleWorkDir: path.join(resDir, "work"),
    uploadRoot: path.join(resDir, "uploads"),
    transferRoot: path.join(resDir, "transfers"),
    chatThumbsRoot: path.join(resDir, "thumbs"),
    bundleCacheRoot: path.join(resDir, "bundles"),
    maxUploadBytes: 8 * MiB,
    uploadCacheBudgetBytes: 20 * MiB, // 25% targetReserve = 5 MiB
  });
  await resStore.reconcileOnStartup();
  const commitRes = async (fid, mb, pin = 0) => {
    const p = path.join(resDir, "uploads", `${fid}.tmp.test`);
    await createSparseFile(p, mb * MiB);
    return await resStore.commitStoredFile({
      fileId: fid,
      safeName: `${fid}.bin`,
      tmpPath: p,
      bytes: mb * MiB,
      sha256: "d".repeat(64),
      pinUntilMs: pin,
    });
  };
  await commitRes("f_unpin_big", 4, 0); // 4 MiB unpinned
  await commitRes("f_unpin_small", 2, 0); // 2 MiB unpinned (total unpinned = 6 MiB)
  // Now add 19 MiB pinned (6+6+7) -> budget - pinned = 1 MiB < 5 MiB reserve, so 5 MiB reserve activates smoothly!
  // Deleting 4 MiB would drop unpinned to 2 MiB (< 5 MiB reserve), so lookahead skips 4 MiB and keeps >= 5 MiB unpinned!
  await commitRes("f_pin_1", 6, now + 60_000);
  await commitRes("f_pin_2", 6, now + 60_000);
  await commitRes("f_pin_3", 7, now + 60_000);
  const remainingUnpinnedBytes = [...resStore.listAllUploadedFiles()]
    .filter((x) => (x.pinUntilMs ?? 0) === 0)
    .reduce((acc, x) => acc + x.bytes, 0);
  assert.ok(remainingUnpinnedBytes >= 5 * MiB, `Smooth unpinned reserve must preserve >= 5 MiB, got ${remainingUnpinnedBytes}`);

  // 6. Restart persistence proof.
  const restartedStore = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: path.join(tmpDir, "work"),
    uploadRoot: path.join(tmpDir, "uploads"),
    transferRoot: path.join(tmpDir, "transfers"),
    chatThumbsRoot: path.join(tmpDir, "thumbs"),
    bundleCacheRoot: path.join(tmpDir, "bundles"),
    maxUploadBytes: 8 * MiB,
    uploadCacheBudgetBytes: 20 * MiB,
    oversizedUploadBudgetBytes: 25 * MiB,
    transferBudgetBytes: 20 * MiB,
    oversizedTransferBudgetBytes: 25 * MiB,
    allowedStagedRoots: [],
  });
  await restartedStore.reconcileOnStartup();
  assert.equal(restartedStore.getUploadedFile(aiStored.file_id)?.pinUntilMs, pinnedUntil);

  // 7. Small-budget (< 16 MiB) legacy single-bucket compatibility.
  const smallDir = path.join(tmpDir, "small");
  const smallRing = new RelayRingStore({ dbPath: path.join(tmpDir, "small.sqlite") });
  t.after(() => { try { smallRing.close(); } catch {} });
  const smallStore = new CatLinkMediaStore({
    pool: { ringStore: smallRing, isTransferFileTombstoned: () => false },
    bundleWorkDir: path.join(smallDir, "work"),
    uploadRoot: path.join(smallDir, "uploads"),
    transferRoot: path.join(smallDir, "transfers"),
    chatThumbsRoot: path.join(smallDir, "thumbs"),
    bundleCacheRoot: path.join(smallDir, "bundles"),
    maxUploadBytes: 1 * MiB,
    uploadCacheBudgetBytes: 2 * MiB,
  });
  await smallStore.reconcileOnStartup();
  const s1Tmp = path.join(smallDir, "uploads", "f_small_1.tmp.test");
  await createSparseFile(s1Tmp, 1 * MiB);
  await smallStore.commitStoredFile({ fileId: "f_small_1", safeName: "a.bin", tmpPath: s1Tmp, bytes: 1 * MiB, sha256: "b".repeat(64) });
  const s2Tmp = path.join(smallDir, "uploads", "f_small_2.tmp.test");
  await createSparseFile(s2Tmp, 1536 * 1024);
  await smallStore.commitStoredFile({ fileId: "f_small_2", safeName: "b.bin", tmpPath: s2Tmp, bytes: 1536 * 1024, sha256: "c".repeat(64) });
  assert.equal(smallStore.getUploadedFile("f_small_1"), null);
  assert.ok(smallStore.getUploadedFile("f_small_2"));
});

test("v3.1.10 CatLinkOwnerOutboundBridge persists 30-min pinUntilMs AND passes finishTimeoutMs: 6_000 on cloud bundle upload", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3110-outbound-"));
  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const uploadCalls = [];
  const fakePool = {
    machineId: "development",
    peerId: "P_dev_catlink_bridge",
    isTenantMode: false,
    ringStore: ring,
    isTransferFileTombstoned: () => false,
    getAuthenticatedNodeIds: () => ["aliyun-hz-2"],
    uploadBundle: async (opts) => {
      uploadCalls.push(opts);
      return {
        bundle_id: "bnd_test_out",
        bundle_sha256: "e".repeat(64),
        total_bytes: 128 * 1024,
        node_id: "aliyun-hz-2",
        entries: [],
      };
    },
    sendMessage: async ({ msgId }) => ({ msg_id: msgId, local_cursor_seq: 1, sentNodeId: "aliyun-hz-2", sentNodeIds: ["aliyun-hz-2"] }),
    storeLocalMessage: ({ msgId }) => ({ msg_id: msgId, local_cursor_seq: 1 }),
  };
  const mediaStore = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: path.join(tmpDir, "work"),
    uploadRoot: path.join(tmpDir, "uploads"),
    transferRoot: path.join(tmpDir, "transfers"),
    chatThumbsRoot: path.join(tmpDir, "thumbs"),
    bundleCacheRoot: path.join(tmpDir, "bundles"),
    allowedStagedRoots: [],
  });
  await mediaStore.reconcileOnStartup();

  const internalToken = "v3110_internal_test_token_123456";
  const outbound = new CatLinkOwnerOutboundBridge({
    pool: fakePool,
    mediaStore,
    deliveryTracker: { completeForEntity: () => {} },
    broadcastWs: () => {},
    internalToken,
    bundleWorkDir: path.join(tmpDir, "work"),
    catlinkBundleTtlSec: 3600,
  });

  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/internal/owner-outbound") {
      outbound.handlePost(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err?.message ?? String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();

  t.after(async () => {
    outbound.close();
    await new Promise((resolve) => srv.close(resolve));
    try { ring.close(); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const stagedFile = path.join(tmpDir, "ai_clip.mp4");
  const payloadBytes = crypto.randomBytes(128 * 1024);
  await fs.writeFile(stagedFile, payloadBytes);
  const sha = crypto.createHash("sha256").update(payloadBytes).digest("hex");

  const tBefore = Date.now();
  const resp = await fetch(`http://127.0.0.1:${port}/internal/owner-outbound`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${internalToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      delivery_id: "dlv_v3110_pin_test_001",
      message_id: "msg_v3110_pin_test_001",
      text: "给你发一段测试视频喵",
      attachments: [
        {
          staged_path: stagedFile,
          name: "ai_clip.mp4",
          mime_type: "video/mp4",
          bytes: payloadBytes.length,
          sha256: sha,
        },
      ],
    }),
  });
  assert.equal(resp.status, 200);
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].finishTimeoutMs, 6_000, "owner-outbound must pass finishTimeoutMs=6000 inside 12s budget");

  const storedList = [...mediaStore.listAllUploadedFiles()];
  assert.equal(storedList.length, 1);
  const stored = storedList[0];
  assert.ok(stored.pinUntilMs >= tBefore + 29 * 60_000);
  assert.equal(ring.getUploadCacheEntry(stored.file_id)?.pinUntilMs, stored.pinUntilMs);
});

test("v3.1.10 Hard-tiered cooldown beats highBandwidth, BUNDLE_COMPLETE & BUNDLE_UPLOAD_INIT blackholes disconnect+failover, single-node totalTimer disconnects, and non-cloud errors never poison cooldown", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3110-failover-"));
  // Deliberately give badSh high_bandwidth: true and goodHz high_bandwidth: false (P1-2 adversarial test!).
  const badSh = await startMockCloudNode({ nodeId: "aliyun-sh-bad", blackholeFinish: true });
  const goodHz = await startMockCloudNode({ nodeId: "aliyun-hz-good", blackholeFinish: false });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "aliyun-sh-bad",
        endpoints: [{ host: "127.0.0.1", port: badSh.port, high_bandwidth: true }],
        cert_sha256: badSh.certSha256,
        state: "ACTIVE",
        priority: 120,
      },
      {
        node_id: "aliyun-hz-good",
        endpoints: [{ host: "127.0.0.1", port: goodHz.port, high_bandwidth: false }],
        cert_sha256: goodHz.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const pool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_v3110",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    initialManifest: manifest,
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
    reconnectBaseMs: 80,
    reconnectMaxMs: 200,
  });

  t.after(async () => {
    await pool.close().catch(() => {});
    await badSh.close().catch(() => {});
    await goodHz.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  await pool.start({ waitForAll: true, timeoutMs: 4_000 });

  const samplePath = path.join(tmpDir, "chunk_256k.cbin");
  await fs.writeFile(samplePath, crypto.randomBytes(256 * 1024));

  // 1. BUNDLE_COMPLETE blackhole on high_bandwidth primary -> disconnects & fails over to high_bandwidth:false backup!
  const t0 = Date.now();
  const up1 = await pool.uploadBundle({
    bundlePath: samplePath,
    targetEntity: "P_owner",
    preferredNodeId: "aliyun-sh-bad",
    finishTimeoutMs: 1_100,
    idleTimeoutMs: null, // also verifies P2-2 null normalization doesn't break failover!
  });
  assert.equal(up1.node_id, "aliyun-hz-good");
  assert.ok(Date.now() - t0 < 5_000);

  // 2. Reconnect + small message resets generic failures to 0, yet hard-tiered cooldown STILL ranks goodHz (high_bandwidth:false) ahead of badSh (high_bandwidth:true)!
  await waitFor(() => badSh.stats.authCount >= 2, 4_000);
  await waitFor(() => Boolean(pool.getPoolStatus().nodes.find((x) => x.node_id === "aliyun-sh-bad")?.authenticated), 4_000);

  await pool.sendMessage({
    targetEntity: "P_owner",
    payload: { op: "ping_test" },
    preferredNodeId: "aliyun-sh-bad",
  });
  const shInfo = pool.getPoolStatus().nodes.find((x) => x.node_id === "aliyun-sh-bad");
  assert.equal(shInfo.failures, 0);
  assert.equal(shInfo.bundle_failures, 1);
  assert.equal(shInfo.bundle_cooldown_active, true);

  const rankedDuringCooldown = pool.rankNodesForBundle(256 * 1024);
  assert.equal(rankedDuringCooldown[0].nodeId, "aliyun-hz-good", "Hard-tiered cooldown MUST beat high_bandwidth:true");
  assert.equal(rankedDuringCooldown[1].nodeId, "aliyun-sh-bad");

  // Even when preferredNodeId explicitly requests aliyun-sh-bad, pool bypasses it in 0ms!
  const up2 = await pool.uploadBundle({
    bundlePath: samplePath,
    targetEntity: "P_owner",
    preferredNodeId: "aliyun-sh-bad",
    finishTimeoutMs: 1_100,
  });
  assert.equal(up2.node_id, "aliyun-hz-good");
  assert.equal(badSh.stats.bundleInitCount, 1);

  // 3. Verify BUNDLE_UPLOAD_INIT blackhole also disconnects dead socket and fails over!
  badSh.stats.blackholeFinish = false;
  badSh.stats.blackholeInit = true;
  goodHz.stats.blackholeInit = false;
  // Clear badSh cooldown by temporarily rejecting goodHz? No — test directly on a dedicated single-node + init-blackhole pair:
  const initBlackholeNode = await startMockCloudNode({ nodeId: "node-init-bh", blackholeInit: true });
  const healthyBackup = await startMockCloudNode({ nodeId: "node-init-ok" });
  const initPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_init_bh",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        { node_id: "node-init-bh", endpoints: [{ host: "127.0.0.1", port: initBlackholeNode.port, high_bandwidth: true }], cert_sha256: initBlackholeNode.certSha256, state: "ACTIVE", priority: 120 },
        { node_id: "node-init-ok", endpoints: [{ host: "127.0.0.1", port: healthyBackup.port, high_bandwidth: true }], cert_sha256: healthyBackup.certSha256, state: "ACTIVE", priority: 100 },
      ],
      entities: {},
      tombstones: [],
    }),
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
    reconnectBaseMs: 80,
    reconnectMaxMs: 200,
  });
  t.after(async () => {
    await initPool.close().catch(() => {});
    await initBlackholeNode.close().catch(() => {});
    await healthyBackup.close().catch(() => {});
  });
  await initPool.start({ waitForAll: true, timeoutMs: 4_000 });
  const upInit = await initPool.uploadBundle({
    bundlePath: samplePath,
    targetEntity: "P_owner",
    preferredNodeId: "node-init-bh",
    initTimeoutMs: 1_000,
  });
  assert.equal(upInit.node_id, "node-init-ok");
  await waitFor(() => initBlackholeNode.stats.authCount >= 2, 4_000);

  // 4. Single-node (hasBackup = false) totalTimer firing BEFORE finishTimeoutMs MUST still disconnect dead blackhole socket (P1-1)!
  const soloBh = await startMockCloudNode({ nodeId: "node-solo-bh", blackholeFinish: true });
  const soloPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_solo_bh",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        { node_id: "node-solo-bh", endpoints: [{ host: "127.0.0.1", port: soloBh.port, high_bandwidth: true }], cert_sha256: soloBh.certSha256, state: "ACTIVE", priority: 100 },
      ],
      entities: {},
      tombstones: [],
    }),
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
    reconnectBaseMs: 80,
    reconnectMaxMs: 200,
  });
  t.after(async () => {
    await soloPool.close().catch(() => {});
    await soloBh.close().catch(() => {});
  });
  await soloPool.start({ waitForAll: true, timeoutMs: 4_000 });
  await assert.rejects(
    () => soloPool.uploadBundle({
      bundlePath: samplePath,
      targetEntity: "P_owner",
      timeoutMs: 1_200, // No finishTimeoutMs -> totalTimer fires BUNDLE_UPLOAD_TIMEOUT first!
    }),
    (err) => err?.code === "ALL_BUNDLE_UPLOADS_FAILED"
  );
  await waitFor(() => soloBh.stats.authCount >= 2, 4_000);

  // 5. Deterministic non-cloud error (FORBIDDEN / PAYLOAD_TOO_LARGE) fails fast & never poisons bundle_failures (P2-3)!
  const rejectNode = await startMockCloudNode({ nodeId: "node-reject", rejectInitCode: "PAYLOAD_TOO_LARGE" });
  const cleanBackup = await startMockCloudNode({ nodeId: "node-clean" });
  const errPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_noncloud",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        { node_id: "node-reject", endpoints: [{ host: "127.0.0.1", port: rejectNode.port, high_bandwidth: true }], cert_sha256: rejectNode.certSha256, state: "ACTIVE", priority: 120 },
        { node_id: "node-clean", endpoints: [{ host: "127.0.0.1", port: cleanBackup.port, high_bandwidth: true }], cert_sha256: cleanBackup.certSha256, state: "ACTIVE", priority: 100 },
      ],
      entities: {},
      tombstones: [],
    }),
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
  });
  t.after(async () => {
    await errPool.close().catch(() => {});
    await rejectNode.close().catch(() => {});
    await cleanBackup.close().catch(() => {});
  });
  await errPool.start({ waitForAll: true, timeoutMs: 4_000 });
  await assert.rejects(
    () => errPool.uploadBundle({ bundlePath: samplePath, targetEntity: "P_owner", preferredNodeId: "node-reject" }),
    (err) => err?.code === "PAYLOAD_TOO_LARGE"
  );
  assert.equal(cleanBackup.stats.bundleInitCount, 0, "Deterministic non-cloud error must fail fast without retrying healthy backup");
  const rejStatus = errPool.getPoolStatus().nodes.find((n) => n.node_id === "node-reject");
  assert.equal(rejStatus.bundle_failures, 0, "Deterministic non-cloud error must NOT poison bundle_failures");
});

test("v3.1.10 Pure ewmaRttMs ranking (zero ewmaUploadBps bias, beats 50 GiB disk delta) & BUNDLE_UPLOAD_STALLED failover + LocalAppGateway export-bundle E2E", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3110-rtt-e2e-"));
  // Pure RTT test: BOTH nodes have NEVER uploaded a bundle (ewmaUploadBps === null),
  // and slowRttNode deliberately advertises 50 GiB free_bytes vs fastRttNode 2 GiB (proves RTT is not drowned by disk!).
  const slowRttNode = await startMockCloudNode({
    nodeId: "aliyun-sh-slow-rtt",
    pingDelayMs: 180,
    freeBytes: 50 * 1024 * 1024 * 1024,
  });
  const fastRttNode = await startMockCloudNode({
    nodeId: "aliyun-hz-fast-rtt",
    pingDelayMs: 0,
    freeBytes: 2 * 1024 * 1024 * 1024,
  });

  const rttPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_rtt_pure",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        { node_id: "aliyun-sh-slow-rtt", endpoints: [{ host: "127.0.0.1", port: slowRttNode.port, high_bandwidth: true }], cert_sha256: slowRttNode.certSha256, state: "ACTIVE", priority: 120 },
        { node_id: "aliyun-hz-fast-rtt", endpoints: [{ host: "127.0.0.1", port: fastRttNode.port, high_bandwidth: true }], cert_sha256: fastRttNode.certSha256, state: "ACTIVE", priority: 100 },
      ],
      entities: {},
      tombstones: [],
    }),
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
  });

  t.after(async () => {
    await rttPool.close().catch(() => {});
    await slowRttNode.close().catch(() => {});
    await fastRttNode.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  await rttPool.start({ waitForAll: true, timeoutMs: 4_000 });
  const initialRanked = rttPool.rankNodesForBundle(4 * 1024 * 1024);
  const connSlow = initialRanked.find((c) => c.nodeId === "aliyun-sh-slow-rtt").conn;
  const connFast = initialRanked.find((c) => c.nodeId === "aliyun-hz-fast-rtt").conn;
  assert.equal(connSlow.ewmaUploadBps, null);
  assert.equal(connFast.ewmaUploadBps, null);
  await connSlow.ping();
  await connSlow.ping();
  await connFast.ping();
  await connFast.ping();

  const rankedByRtt = rttPool.rankNodesForBundle(4 * 1024 * 1024);
  assert.equal(rankedByRtt[0].nodeId, "aliyun-hz-fast-rtt", "Lower RTT node MUST beat higher RTT node even when slow node has 50 GiB more free disk and zero upload history");

  // BUNDLE_UPLOAD_STALLED mid-stream TCP backpressure failover + real LocalAppGateway export-bundle E2E!
  const stallSh = await startMockCloudNode({ nodeId: "aliyun-sh-stall", stallOnChunkCount: 1 });
  const goodHz = await startMockCloudNode({ nodeId: "aliyun-hz-good" });
  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "gw-ring.sqlite") });
  const gwPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "P_dev_gw_e2e",
    machineId: "development",
    subscribedEntities: ["P_owner"],
    ringStore: ring,
    initialManifest: signClusterManifest(CLUSTER_SECRET, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [
        { node_id: "aliyun-sh-stall", endpoints: [{ host: "127.0.0.1", port: stallSh.port, high_bandwidth: true }], cert_sha256: stallSh.certSha256, state: "ACTIVE", priority: 120 },
        { node_id: "aliyun-hz-good", endpoints: [{ host: "127.0.0.1", port: goodHz.port, high_bandwidth: true }], cert_sha256: goodHz.certSha256, state: "ACTIVE", priority: 100 },
      ],
      entities: {},
      tombstones: [],
    }),
    autoRangeSync: false,
    connectTimeoutMs: 2_000,
  });

  const authToken = "v3110_gw_auth_token_abcdef";
  const gw = new LocalAppGateway({
    pool: gwPool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(tmpDir, "gw-work"),
    uploadRoot: path.join(tmpDir, "gw-uploads"),
    transferRoot: path.join(tmpDir, "gw-transfer"),
    chatThumbsRoot: path.join(tmpDir, "gw-thumbs"),
    bundleCacheRoot: path.join(tmpDir, "gw-bundles"),
    oversizedUploadBudgetBytes: 128 * 1024 * 1024,
    oversizedTransferBudgetBytes: 256 * 1024 * 1024,
  });
  t.after(async () => {
    await gw.close().catch(() => {});
    await gwPool.close({ closeRingStore: true }).catch(() => {});
    await stallSh.close().catch(() => {});
    await goodHz.close().catch(() => {});
  });

  await gwPool.start({ waitForAll: true, timeoutMs: 4_000 });
  await gw.start();

  // 1. Bootstrap reports 3.1.11 & transfer items exposes oversized_budget_bytes (256 MiB passthrough verified!).
  const headers = { Authorization: `Bearer ${authToken}` };
  const boot = await (await fetch(`${gw.baseUrl}/api/v1/bootstrap`, { headers })).json();
  assert.equal(boot.data.bridge_version, "3.1.11");
  const trItems = await (await fetch(`${gw.baseUrl}/api/v1/transfer/items`, { headers })).json();
  assert.equal(trItems.data.oversized_budget_bytes, 256 * 1024 * 1024);

  // 2. Direct pool 16 MiB stall failover proof (< 8s).
  const bigBundle = path.join(tmpDir, "stall_16m.cbin");
  await fs.writeFile(bigBundle, crypto.randomBytes(16 * 1024 * 1024));
  const t0 = Date.now();
  const up = await gwPool.uploadBundle({
    bundlePath: bigBundle,
    targetEntity: "P_owner",
    preferredNodeId: "aliyun-sh-stall",
    idleTimeoutMs: 1_200,
  });
  assert.equal(up.node_id, "aliyun-hz-good");
  assert.ok(Date.now() - t0 < 8_000);
  assert.equal(gwPool.getPoolStatus().nodes.find((n) => n.node_id === "aliyun-sh-stall")?.bundle_cooldown_active, true);

  // 3. Real HTTP POST /api/v1/files/:id/export-bundle bypasses cooled-down aliyun-sh-stall in 0ms and exports via aliyun-hz-good!
  const videoBytes = crypto.randomBytes(2 * 1024 * 1024);
  const upResp = await fetch(`${gw.baseUrl}/api/v1/files/upload?name=waterfall.mp4`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "video/mp4" },
    body: videoBytes,
  });
  assert.equal(upResp.status, 200);
  const { data: uploadedFile } = await upResp.json();
  const expResp = await fetch(`${gw.baseUrl}/api/v1/files/${uploadedFile.file_id}/export-bundle`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      preferred_node_id: "aliyun-sh-stall",
      force_bundle: true,
    }),
  });
  assert.equal(expResp.status, 200);
  const expJson = await expResp.json();
  assert.equal(expJson.data.mode, "bundle");
  assert.equal(expJson.data.node_id, "aliyun-hz-good", "export-bundle must automatically bypass cooled-down primary and export via healthy backup cloud");
});
