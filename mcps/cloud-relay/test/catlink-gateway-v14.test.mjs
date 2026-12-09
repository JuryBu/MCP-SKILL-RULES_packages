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
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  DEFAULT_RING_TTL_MS,
  LocalAppGateway,
  MemoryStoreMetadataBridge,
  ORIGIN_KINDS,
  RelayRingStore,
  discoverPhysicalLanIpv4s,
  extractRecentRoundsFromTranscriptText,
  isAllowedRemoteRpcRoute,
  isPendingHistoryPlaceholder,
  startCatLinkBridge,
} from "../src/index.mjs";
import { encryptRelayPayload, signClusterManifest } from "../src/crypto.mjs";

const CLUSTER_SECRET = "catlink-v14-test-cluster-secret-32-bytes-000";
const AUTH_TOKEN = "catlink-v14-test-auth-token-00000001";

function makeValidWebp(sizeBytes = 64) {
  const len = Math.max(24, sizeBytes);
  const buf = Buffer.alloc(len, 0x2a);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(len - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  return buf;
}

function makeValidPng(sizeBytes = 64) {
  const len = Math.max(24, sizeBytes);
  const buf = Buffer.alloc(len, 0x11);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return buf;
}

function makeValidJpeg(sizeBytes = 64) {
  const len = Math.max(24, sizeBytes);
  const buf = Buffer.alloc(len, 0x22);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[len - 2] = 0xff;
  buf[len - 1] = 0xd9;
  return buf;
}

test("CatLink v1.4: Three-tier storage, chat-thumbs lifecycle, safe clear-cache, 410 ORIGINAL_EVICTED & restart persistence", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v14-thumbs-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  const uploadRoot = path.join(tmpDir, "uploads");
  const transferRoot = path.join(tmpDir, "transfer");
  const chatThumbsRoot = path.join(tmpDir, "chat-thumbs");
  const bundleCacheRoot = path.join(tmpDir, "preview-cache");

  const startGw = async (extraOpts = {}) => {
    const ringStore = new RelayRingStore({ dbPath });
    const pool = new CloudRelayPool({
      peerId: "P_dev_catlink_bridge",
      machineId: "development",
      clusterSecret: CLUSTER_SECRET,
      ringStore,
      subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
    });
    const gateway = new LocalAppGateway({
      pool,
      authToken: AUTH_TOKEN,
      host: "127.0.0.1",
      port: 0,
      bundleWorkDir: tmpDir,
      uploadRoot,
      transferRoot,
      chatThumbsRoot,
      bundleCacheRoot,
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      ...extraOpts,
    });
    await gateway.start();
    return { ringStore, pool, gateway };
  };

  let ctx = await startGw();
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
  try {
    // 1. Upload two chat images + one transfer file
    const img1Res = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/uploads?filename=photo1.png`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "image/png" },
        body: makeValidPng(2048),
      })
    ).json();
    assert.equal(img1Res.ok, true);
    const img1Id = img1Res.data.file_id;

    const img2Res = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/uploads?filename=photo2.png`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "image/png" },
        body: makeValidPng(1024),
      })
    ).json();
    assert.equal(img2Res.ok, true);
    const img2Id = img2Res.data.file_id;

    const trRes = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/uploads?filename=keep.txt&scope=transfer`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "text/plain" },
        body: Buffer.from("KEEP_IN_TRANSFER"),
      })
    ).json();
    assert.equal(trRes.ok, true);

    // 2. Negative validation on PUT /api/v1/files/:id/thumb: SVG rejected, spoofed magic rejected, >128KiB rejected, chunked >512KiB clean 413, malformed base64 rejected & MIME 76-col wrapped 128KiB accepted
    const badMime = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "image/svg+xml" },
      body: Buffer.from("<svg></svg>"),
    });
    assert.equal(badMime.status, 400);

    const badMagic = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "image/webp" },
      body: Buffer.from("NOT_A_REAL_WEBP_PAYLOAD"),
    });
    assert.equal(badMagic.status, 400);

    const tooLarge = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "image/webp" },
      body: makeValidWebp(132 * 1024),
    });
    assert.equal(tooLarge.status, 413);

    // Chunked >512 KiB stream MUST return clean 413 JSON instead of ECONNRESET!
    const chunkedRes = await new Promise((resolve, reject) => {
      const u = new URL(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("chunked 413 test timed out"));
        }
      }, 5000);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "PUT",
          headers: { ...headers, "Content-Type": "image/webp", "Transfer-Encoding": "chunked" },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve({ status: res.statusCode, body: JSON.parse(body || "{}") });
            }
          });
        }
      );
      req.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      req.write(makeValidWebp(300 * 1024));
      req.write(Buffer.alloc(300 * 1024, 0x33));
      req.end();
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal(chunkedRes.body.error_code, "THUMB_TOO_LARGE");

    // Malformed base64 with trailing junk MUST return 400 THUMB_INVALID!
    const badB64 = await ctx.gateway.dispatchInternal({
      method: "PUT",
      path: `/api/v1/files/${img1Id}/thumb`,
      body: { data_b64: makeValidWebp(24).toString("base64") + "!!CORRUPTED!!====", mime_type: "image/webp" },
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc" },
    });
    assert.equal(badB64.status, 400);
    assert.equal(badB64.body.error_code, "THUMB_INVALID");

    // Standard MIME 76-char CRLF-wrapped 128 KiB WebP MUST succeed with 200 OK!
    const raw128kB64 = makeValidWebp(128 * 1024).toString("base64");
    const wrapped128k = raw128kB64.match(/.{1,76}/g).join("\r\n");
    const wrappedOk = await ctx.gateway.dispatchInternal({
      method: "PUT",
      path: `/api/v1/files/${img1Id}/thumb`,
      body: { data_b64: wrapped128k, mime_type: "image/webp" },
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc" },
    });
    assert.equal(wrappedOk.status, 200);
    assert.equal(wrappedOk.body.data.bytes, 128 * 1024);

    // 3. Valid PUT raw WebP thumbnail + idempotent overwrite with JPEG
    const webpBuf = makeValidWebp(128);
    const put1 = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "image/webp" },
        body: webpBuf,
      })
    ).json();
    assert.equal(put1.ok, true);
    assert.equal(put1.data.mime_type, "image/webp");
    assert.equal(put1.data.bytes, webpBuf.length);

    const jpegBuf = makeValidJpeg(96);
    const put2 = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}/thumb`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "image/jpeg" },
        body: jpegBuf,
      })
    ).json();
    assert.equal(put2.ok, true);
    assert.equal(put2.data.mime_type, "image/jpeg");
    // Old .webp file must be cleaned up when overwritten by .jpg
    const thumbFiles = await fs.readdir(chatThumbsRoot);
    assert.deepEqual(thumbFiles, [`${img1Id}.jpg`]);

    // 4. GET ?variant=thumb returns thumb for img1 and original-fallback for img2
    const getThumb1 = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}?variant=thumb`, { headers });
    assert.equal(getThumb1.status, 200);
    assert.equal(getThumb1.headers.get("x-catlink-variant"), "thumb");
    assert.equal(Buffer.from(await getThumb1.arrayBuffer()).length, jpegBuf.length);

    const getThumb2 = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img2Id}?variant=thumb`, { headers });
    assert.equal(getThumb2.status, 200);
    assert.equal(getThumb2.headers.get("x-catlink-variant"), "original-fallback");
    assert.equal(Buffer.from(await getThumb2.arrayBuffer()).length, 1024);

    // 5. Storage stats includes chat_thumbs (128MiB) and uploads_cache (512MiB)
    const stats0 = await (await fetch(`${ctx.gateway.baseUrl}/api/v1/storage/stats`, { headers })).json();
    assert.equal(stats0.data.uploads_cache.budget_bytes, 512 * 1024 * 1024);
    assert.equal(stats0.data.chat_thumbs.budget_bytes, 128 * 1024 * 1024);
    assert.equal(stats0.data.chat_thumbs.tracked_items, 1);
    assert.equal(stats0.data.chat_thumbs.bytes, jpegBuf.length);

    // 6. Default clear-cache sweeps preview-cache & orphan debris ONLY, preserving uploads/, transfer/, and chat-thumbs/!
    await fs.writeFile(path.join(uploadRoot, "orphan-debris.tmp.123"), Buffer.alloc(512, 0x55));
    await fs.writeFile(path.join(bundleCacheRoot, "stale-preview.bin"), Buffer.alloc(768, 0x66));
    await fs.writeFile(path.join(chatThumbsRoot, "orphan-thumb.tmp.1"), Buffer.alloc(256, 0x77));

    const ccDefault = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/storage/clear-cache`, { method: "POST", headers, body: "{}" })
    ).json();
    assert.equal(ccDefault.ok, true);
    assert.equal(ccDefault.data.cleared_uploads, false);
    assert.ok(ccDefault.data.cleared_bytes >= 512 + 768 + 256);

    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}`, { headers })).status, 200);
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img2Id}`, { headers })).status, 200);
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${trRes.data.file_id}`, { headers })).status, 200);
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}?variant=thumb`, { headers })).status, 200);

    // 7. Explicit { clear_uploads: true } wipes chat uploads ONLY while preserving transfer/ AND chat-thumbs/
    const ccExplicit = await (
      await fetch(`${ctx.gateway.baseUrl}/api/v1/storage/clear-cache`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ clear_uploads: true }),
      })
    ).json();
    assert.equal(ccExplicit.ok, true);
    assert.equal(ccExplicit.data.cleared_uploads, true);

    // img1 original evicted -> 410 ORIGINAL_EVICTED + has_thumb: true!
    const origEvicted = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}`, { headers });
    assert.equal(origEvicted.status, 410);
    const origEvictedJson = await origEvicted.json();
    assert.equal(origEvictedJson.error_code, "ORIGINAL_EVICTED");
    assert.equal(origEvictedJson.has_thumb, true);

    // img1 ?variant=thumb STILL 200!
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}?variant=thumb`, { headers })).status, 200);

    // img2 had no thumb -> 404 FILE_NOT_FOUND
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img2Id}`, { headers })).status, 404);
    // transfer file STILL 200!
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${trRes.data.file_id}`, { headers })).status, 200);

    // 8. Export-bundle over dispatchInternal (5G RPC contract): thumb returns 200 inline, original returns 410 ORIGINAL_EVICTED
    assert.equal(isAllowedRemoteRpcRoute("PUT", `/api/v1/files/${img1Id}/thumb`), true);
    const expThumb = await ctx.gateway.dispatchInternal({
      method: "POST",
      path: `/api/v1/files/${img1Id}/export-bundle`,
      body: { variant: "thumb" },
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc", callerPeerId: "P_owner_android" },
    });
    assert.equal(expThumb.status, 200);
    assert.equal(expThumb.body.data.mode, "inline");
    assert.equal(expThumb.body.data.variant, "thumb");
    assert.equal(Buffer.from(expThumb.body.data.data_b64, "base64").length, jpegBuf.length);

    const expOrig = await ctx.gateway.dispatchInternal({
      method: "POST",
      path: `/api/v1/files/${img1Id}/export-bundle`,
      body: {},
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc", callerPeerId: "P_owner_android" },
    });
    assert.equal(expOrig.status, 410);
    assert.equal(expOrig.body.error_code, "ORIGINAL_EVICTED");
    assert.equal(expOrig.body.has_thumb, true);

    // 5G RPC PUT /api/v1/files/:id/thumb via JSON data_b64
    const rpcPutThumb = await ctx.gateway.dispatchInternal({
      method: "PUT",
      path: `/api/v1/files/${img2Id}/thumb`,
      body: { data_b64: makeValidWebp(144).toString("base64"), mime_type: "image/webp" },
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc", callerPeerId: "P_owner_android" },
    });
    assert.equal(rpcPutThumb.status, 200);
    assert.equal(rpcPutThumb.body.data.bytes, 144);

    // 9. Restart gateway -> chat-thumbs survive SQLite + disk reconciliation!
    await ctx.gateway.close();
    await ctx.pool.close({ closeRingStore: true });
    ctx = await startGw();

    const postRestartThumb = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}?variant=thumb`, { headers });
    assert.equal(postRestartThumb.status, 200);
    const postRestartOrig = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${img1Id}`, { headers });
    assert.equal(postRestartOrig.status, 410);
    assert.equal((await postRestartOrig.json()).has_thumb, true);

    // 10. Chat-thumbs strict LRU cap eviction (oldest thumb evicted when exceeding chatThumbsBudgetBytes)
    await ctx.gateway.close();
    await ctx.pool.close({ closeRingStore: true });
    ctx = await startGw({ chatThumbsBudgetBytes: 128 * 1024 }); // min floor 128 KiB
    const bigThumb = makeValidWebp(70 * 1024); // 70 KiB each -> 2nd fits? 140 > 128 -> evicts 1st!
    const tA = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/f_lru_thumb_aaaa/thumb`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "image/webp" },
      body: bigThumb,
    });
    assert.equal(tA.status, 200);
    await new Promise((r) => setTimeout(r, 15));
    const tB = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/f_lru_thumb_bbbb/thumb`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "image/webp" },
      body: bigThumb,
    });
    assert.equal(tB.status, 200);
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/f_lru_thumb_aaaa?variant=thumb`, { headers })).status, 404);
    assert.equal((await fetch(`${ctx.gateway.baseUrl}/api/v1/files/f_lru_thumb_bbbb?variant=thumb`, { headers })).status, 200);

    // 11. Concurrent upload + default clear-cache race stress (stay within MAX_CONCURRENT_UPLOADS=4, 3 waves = 12 uploads, 0 lost!)
    const uploadedIds = [];
    for (let wave = 0; wave < 3; wave++) {
      await Promise.all([
        ...Array.from({ length: 4 }, async (_, idx) => {
          const r = await (
            await fetch(`${ctx.gateway.baseUrl}/api/v1/uploads?filename=race_${wave}_${idx}.png`, {
              method: "POST",
              headers: { ...headers, "Content-Type": "image/png" },
              body: makeValidPng(512 + wave * 10 + idx),
            })
          ).json();
          assert.equal(r.ok, true);
          uploadedIds.push(r.data.file_id);
        }),
        ...Array.from({ length: 2 }, async () => {
          const c = await (
            await fetch(`${ctx.gateway.baseUrl}/api/v1/storage/clear-cache`, { method: "POST", headers, body: "{}" })
          ).json();
          assert.equal(c.ok, true);
        }),
      ]);
    }
    for (const fid of uploadedIds) {
      const checkResp = await fetch(`${ctx.gateway.baseUrl}/api/v1/files/${fid}`, { headers });
      assert.equal(checkResp.status, 200, `Concurrent default clear-cache must NEVER delete live upload ${fid}`);
      await checkResp.arrayBuffer();
    }

    // 12. POST/GET /api/v1/diagnostics/client-logs (512 KiB cap + 20-report rolling retention + 5G RPC allowlist)
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/diagnostics/client-logs"), true);
    const diagTooBig = await fetch(`${ctx.gateway.baseUrl}/api/v1/diagnostics/client-logs`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "phone-1", platform: "android", app_version: "0.3.1", reason: "oom", logs: "A".repeat(520 * 1024) }),
    });
    assert.equal(diagTooBig.status, 413);
    assert.equal((await diagTooBig.json()).error_code, "DIAGNOSTICS_TOO_LARGE");

    for (let i = 0; i < 22; i++) {
      const dr = await (
        await fetch(`${ctx.gateway.baseUrl}/api/v1/diagnostics/client-logs`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            device_id: "phone-demo",
            platform: "android",
            app_version: "0.3.1",
            reason: `test_${i}`,
            crash_trace: i === 21 ? "IllegalStateException: demo" : undefined,
            logs: [`line-${i}`],
          }),
        })
      ).json();
      assert.equal(dr.ok, true);
      assert.ok(dr.data.kept_files <= 20);
    }
    const diagList = await (await fetch(`${ctx.gateway.baseUrl}/api/v1/diagnostics/client-logs`, { headers })).json();
    assert.equal(diagList.ok, true);
    assert.equal(diagList.data.files.length, 20, "Diagnostics folder must strictly keep at most 20 rolling files");
  } finally {
    await ctx.gateway.close().catch(() => {});
    await ctx.pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.4: 90-day local ringStore retention does NOT backfill old >7d envelopes into cloud range-sync", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v14-ring90-"));
  const dbPath = path.join(tmpDir, "ring90.sqlite");
  const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
  const ring = new RelayRingStore({
    dbPath,
    maxEntries: 32_768,
    maxBytes: 128 * 1024 * 1024,
    ttlMs: ninetyDaysMs,
  });

  try {
    const now = Date.now();
    const old20dMs = now - 20 * 24 * 60 * 60 * 1000;
    const recent1hMs = now - 3600 * 1000;

    const makeEnv = (id, createdAtMs) => {
      const enc = encryptRelayPayload({
        clusterSecret: CLUSTER_SECRET,
        msgId: id,
        fromPeer: "P_dev_catlink_bridge",
        targetEntity: CATLINK_OWNER_ENTITY,
        originKind: ORIGIN_KINDS.HUMAN_OWNER,
        createdAtMs,
        payload: { op: "message", body: `msg-${id}`, meta: { conversation_entity: "conv:development:antigravity:demo" } },
      });
      return {
        msg_id: id,
        dedupe_key: `dk-${id}`,
        from_peer: "P_dev_catlink_bridge",
        target_entity: CATLINK_OWNER_ENTITY,
        origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
        created_at_ms: createdAtMs,
        plain_sha256: enc.plain_sha256,
        nonce_hex: enc.nonce_hex,
        ciphertext_b64: enc.ciphertext_b64,
        compression: enc.compression,
      };
    };

    ring.putEnvelope(makeEnv("msg_old_20d", old20dMs), now, { logicalEntity: "conv:development:antigravity:demo" });
    ring.putEnvelope(makeEnv("msg_recent_1h", recent1hMs), now, { logicalEntity: "conv:development:antigravity:demo" });

    // Local 90-day store retains BOTH 20-day-old and 1-hour-old messages!
    const stats = ring.getStats();
    assert.equal(stats.ttlMs, ninetyDaysMs);
    assert.equal(stats.maxEntries, 32_768);
    assert.equal(stats.maxBytes, 128 * 1024 * 1024);
    assert.equal(stats.envelopes, 2);

    // Cloud RangeSync window (DEFAULT_RING_TTL_MS = 7d) MUST include ONLY the recent 1h message, never backfilling 20d history into cloud!
    const cloudWindowSummary = ring.getRangeSummary({
      entities: [CATLINK_OWNER_ENTITY],
      minCreatedAtMs: now - DEFAULT_RING_TTL_MS,
    });
    assert.equal(cloudWindowSummary.total_count, 1, "Cloud range-sync must stay bounded to 7d window");
    const bucketMsgIds = [...cloudWindowSummary.bucketIdsMap.values()].flat();
    assert.deepEqual(bucketMsgIds, ["msg_recent_1h"]);
  } finally {
    ring.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.4: Virtual NIC filtering & ultra-compact catlink://p2 QR payload without zlib", async () => {
  const filtered = discoverPhysicalLanIpv4s(() => ({
    "TUN-Proxy": [{ address: "198.19.0.1", family: "IPv4", internal: false }],
    WLAN: [{ address: "192.168.50.10", family: "IPv4", internal: false }],
    "VMware Network Adapter VMnet1": [{ address: "192.168.56.1", family: "IPv4", internal: false }],
    "VirtualBox Host-Only": [{ address: "192.168.56.99", family: "IPv4", internal: false }],
    wg0: [{ address: "10.66.0.2", family: "IPv4", internal: false }],
    "vEthernet (WSL)": [{ address: "172.24.16.1", family: "IPv4", internal: false }],
  }));
  assert.deepEqual(filtered, ["192.168.50.10"]);
  // When ONLY virtual adapters exist, MUST return [] (never pollute QR with fake virtual IPs!)
  assert.deepEqual(
    discoverPhysicalLanIpv4s(() => ({
      vmnet1: [{ address: "192.168.56.1", family: "IPv4", internal: false }],
      wg0: [{ address: "10.66.0.2", family: "IPv4", internal: false }],
    })),
    []
  );

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v14-qr-"));
  const unsignedManifest = {
    cluster_id: "catlink-test",
    epoch: 4,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "cloud-a-1",
        state: "ACTIVE",
        endpoints: [{ host: "198.51.100.10", port: 443 }],
        cert_sha256: "a".repeat(64),
      },
      {
        node_id: "cloud-b-1",
        state: "ACTIVE",
        endpoints: [{ host: "198.51.100.20", port: 443 }],
        cert_sha256: "b".repeat(64),
      },
    ],
  };
  const signedManifest = signClusterManifest(CLUSTER_SECRET, unsignedManifest);
  const bridge = await startCatLinkBridge({
    auth_token: AUTH_TOKEN,
    work_dir: tmpDir,
    listen_port: 0,
    connect_cloud: false,
    cloud_config: {
      cluster_secret: CLUSTER_SECRET,
      manifest: signedManifest,
    },
  });

  try {
    // Verify bridge default ringStore retention upgraded to 365d / 65536 / 256MiB (v1.10.4)
    const stStats = await (
      await fetch(`${bridge.runtimeInfo.base_url}/api/v1/storage/stats`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(stStats.data.ring_store.maxEntries, 65_536);
    assert.equal(stStats.data.ring_store.maxBytes, 256 * 1024 * 1024);
    assert.equal(stStats.data.ring_store.ttlMs, 365 * 24 * 60 * 60 * 1000);

    const qrRes = await (
      await fetch(`${bridge.runtimeInfo.base_url}/api/v1/pairing/qr`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(qrRes.ok, true);
    const compactUri = qrRes.data.compact_uri;
    assert.equal(typeof compactUri, "string");
    assert.ok(compactUri.startsWith("catlink://p2#"), "compact_uri must start with catlink://p2#");
    assert.ok(compactUri.length < qrRes.data.uri.length, "compact_uri must be significantly shorter than v1 uri");
    assert.ok(compactUri.length < 700, `Expected compact_uri < 700 chars, got ${compactUri.length}`);

    const decoded = JSON.parse(Buffer.from(compactUri.slice("catlink://p2#".length), "base64url").toString("utf8"));
    assert.equal(decoded.v, 2);
    assert.equal(decoded.t, AUTH_TOKEN);
    assert.equal(decoded.s, CLUSTER_SECRET);
    assert.equal(decoded.o, CATLINK_OWNER_ENTITY);
    assert.equal(decoded.n, "catrelay-v1.internal");
    assert.ok(Array.isArray(decoded.l));
    assert.equal(decoded.c.length, 2);
    assert.deepEqual(decoded.c[0], ["cloud-a-1", "198.51.100.10", 443, "a".repeat(64)]);
  } finally {
    await bridge.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.4: Huge Antigravity transcript fast tail extraction & strict '⏳ 对话历史准备' placeholder blocking", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v14-tail-"));
  const brainRoot = path.join(tmpDir, "brain");
  const cid = "11111111-2222-3333-4444-555555555555";
  const logsDir = path.join(brainRoot, cid, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });

  // Build > 1.2 MiB transcript with noisy tool outputs at head + clean human rounds + cron/agent noise at tail
  const noiseLine = JSON.stringify({ type: "GENERIC", content: "X".repeat(2048) });
  const bigLines = [];
  for (let i = 0; i < 650; i++) bigLines.push(noiseLine);
  bigLines.push(
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n[schedule] 定时巡检心跳\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      content:
        "<USER_REQUEST>\n这条消息来自「antigravity」代理对话「xxx」，由交流核心转送。\n[COMMUNICATION_CORE message_id=m1]\n内部同步噪音\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n帮我查下 [COMMUNICATION_CORE 为什么卡顿，还有 ⏳ 图标问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      content: "正在检查端口监听...",
      tool_calls: [{ name: "sandbox_exec" }],
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      content: "查清了，是旧进程占用了端口，已重启恢复流畅！",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n[schedule] 中间插入定时巡检不准覆盖上一轮回答\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      content: "定时巡检系统自检回复（绝对不能串台覆盖上一轮主人回答！）",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n太好了，顺手确认下日志有没有报错\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      content: "近 30 分钟日志零报错，延迟稳定在 18ms。",
    })
  );
  await fs.writeFile(path.join(logsDir, "transcript.jsonl"), bigLines.join("\n") + "\n", "utf8");

  // Fake memory-store server that returns pending placeholder for read_fast
  let mcpCalls = 0;
  let mockMode = "placeholder_only";
  const fakeMcp = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      res.setHeader("Content-Type", "application/json");
      res.setHeader("mcp-session-id", "sid-test");
      if (parsed.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2024-11-05" } }));
        return;
      }
      if (parsed.method === "notifications/initialized") {
        res.end(JSON.stringify({ jsonrpc: "2.0", result: {} }));
        return;
      }
      mcpCalls += 1;
      const action = parsed.params?.arguments?.action;
      if (action === "read_fast" && mockMode === "placeholder_only") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              content: [{ type: "text", text: "⏳ 对话历史准备中，大文件正在解析缓存，请稍候重试" }],
            },
          })
        );
        return;
      }
      if (action === "read_fast" && mockMode === "prepare_then_ready") {
        // Real memory-store plain-text envelope (no structuredContent!)
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              content: [{ type: "text", text: "⏳ 对话历史准备中，taskId: prep-123，请稍候调用 prepare_status" }],
            },
          })
        );
        return;
      }
      if (action === "prepare_status") {
        assert.equal(parsed.params?.arguments?.taskId, "prep-123");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: { structuredContent: { status: "ready", taskId: "prep-123" } },
          })
        );
        return;
      }
      if (action === "read_ready") {
        assert.equal(parsed.params?.arguments?.taskId, "prep-123", "read_ready MUST forward original taskId!");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              structuredContent: { markdown: "[第 1 轮]\n主人：测试准备后就绪\n助手：已成功返回干净问答！" },
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [] } }));
    });
  });

  await new Promise((r) => fakeMcp.listen(0, "127.0.0.1", r));
  const mcpUrl = `http://127.0.0.1:${fakeMcp.address().port}/mcp`;

  const bridge = new MemoryStoreMetadataBridge({
    endpointUrl: mcpUrl,
    antigravityBrainRoot: brainRoot,
  });

  try {
    assert.equal(isPendingHistoryPlaceholder("⏳ 对话历史准备中"), true);
    assert.equal(isPendingHistoryPlaceholder("正常对话正文"), false);

    // 1. Huge Antigravity transcript extracts cleanly in <100ms via local tail reader with ZERO MCP calls!
    const t0 = performance.now();
    const fastRes = await bridge.readRecentRounds({
      host: "antigravity",
      conversationId: cid,
      rounds: 2,
      maxBytes: 3600,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(fastRes && fastRes.excerpt, "Tail extraction must return clean rounds");
    assert.equal(fastRes.source, "local_transcript_tail");
    assert.equal(mcpCalls, 0, "Local Antigravity tail extraction must bypass slow memory-store read_fast");
    assert.ok(elapsedMs < 300, `Expected fast tail extraction <300ms, got ${elapsedMs}ms`);
    assert.ok(fastRes.excerpt.includes("帮我查下 [COMMUNICATION_CORE 为什么卡顿"));
    assert.ok(fastRes.excerpt.includes("查清了，是旧进程占用了端口"));
    assert.ok(fastRes.excerpt.includes("近 30 分钟日志零报错"));
    assert.equal(fastRes.excerpt.includes("定时巡检系统自检回复"), false, "Filtered [schedule] turn reply MUST NOT overwrite previous owner round!");
    assert.equal(fastRes.excerpt.includes("定时巡检心跳"), false, "Must strip [schedule] noise");
    assert.equal(fastRes.excerpt.includes("内部同步噪音"), false, "Must strip anchored agent relay envelope");
    assert.equal(fastRes.excerpt.includes("ADDITIONAL_METADATA"), false, "Must strip metadata tags");

    // 2. Non-local / Codex conversation returning "⏳ 对话历史准备" placeholder MUST be blocked (returns null -> clean 5-coord degradation!)
    mockMode = "placeholder_only";
    const blockedRes = await bridge.readRecentRounds({
      host: "codex",
      conversationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      rounds: 2,
    });
    assert.equal(blockedRes, null, "Pending '⏳ 对话历史准备' placeholder MUST be intercepted and return null");

    // 3. When prepare_status completes within budget -> fetches read_ready cleanly
    mockMode = "prepare_then_ready";
    const readyRes = await bridge.readRecentRounds({
      host: "codex",
      conversationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      rounds: 2,
      timeoutMs: 3800,
    });
    assert.ok(readyRes && readyRes.excerpt.includes("已成功返回干净问答"));
  } finally {
    bridge.close();
    await new Promise((r) => fakeMcp.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.4: Real dual-cloud asymmetric 5G RPC reply routing, P_owner fanout, 5G thumb/diagnostics & natural LRU 410", async (t) => {
  const exe = process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server";
  const binPath = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "release", exe),
    path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "relay-server", "target", "release", exe),
  ].find((c) => c && existsSync(c));
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const startNode = async (workDir, nodeId, priority) => {
    const dataDir = path.join(workDir, `node-${nodeId}`);
    await fs.mkdir(dataDir, { recursive: true });
    const proc = spawn(
      binPath,
      ["--node-id", nodeId, "--listen", "127.0.0.1:0", "--data-dir", dataDir, "--cluster-secret", CLUSTER_SECRET, "--priority", String(priority), "--worker-threads", "2"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
    );
    const rl = readline.createInterface({ input: proc.stdout });
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        reject(new Error(`Node ${nodeId} boot timeout`));
      }, 10_000);
      rl.on("line", (line) => {
        try {
          const obj = JSON.parse(line);
          if (obj?.event === "listening") {
            clearTimeout(timer);
            const parts = String(obj.listen).split(":");
            resolve({ port: Number(parts[parts.length - 1]), certSha256: obj.cert_sha256 });
          }
        } catch {}
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Node ${nodeId} exited early: ${code}`));
      });
    });
    // Keep draining stdout so child process never blocks on pipe buffer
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
  };

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v14-dualcloud-5g-"));
  // Simulate dev connected to BOTH nodeA (higher priority=100, always ranked #1) AND nodeB (lower priority=10),
  // while mobile 5G client connects ONLY to nodeB! Before v1.4 fanout/preferredNodeId fix, all 5G RPC replies &
  // P_owner pushes went to nodeA and NEVER reached mobile on nodeB!
  const nodeA = await startNode(dir, "cloud-fast-a", 100);
  const nodeB = await startNode(dir, "cloud-mobile-b", 10);

  const dualManifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v14-dual",
    epoch: 5,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: nodeA.nodeId, endpoints: [{ host: "127.0.0.1", port: nodeA.port }], cert_sha256: nodeA.certSha256, state: "ACTIVE", priority: 100 },
      { node_id: nodeB.nodeId, endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });
  const mobileSingleManifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v14-dual",
    epoch: 5,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: nodeB.nodeId, endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 10 },
    ],
    entities: {},
    tombstones: [],
  });

  const devRing = new RelayRingStore({ dbPath: path.join(dir, "dev-ring.sqlite") });
  const devPool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: devRing,
    initialManifest: dualManifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });
  const gateway = new LocalAppGateway({
    pool: devPool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfer"),
    chatThumbsRoot: path.join(dir, "chat-thumbs"),
    diagnosticsRoot: path.join(dir, "diagnostics"),
    maxUploadBytes: 4 * 1024, // small cap to test natural LRU eviction
    uploadCacheBudgetBytes: 4 * 1024,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
  });
  const responder = new CatLinkRpcResponder({ pool: devPool, gateway, authToken: AUTH_TOKEN });

  const mobileRing = new RelayRingStore({ dbPath: path.join(dir, "mobile-ring.sqlite") });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android_5g",
    machineId: "android_5g",
    clusterSecret: CLUSTER_SECRET,
    ringStore: mobileRing,
    initialManifest: mobileSingleManifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const mobileRpc = new CatLinkRpcClient({ pool: mobilePool, authToken: AUTH_TOKEN });

  try {
    await devPool.start({ waitForAny: true, timeoutMs: 8000 });
    // Wait briefly until BOTH cloud nodes on devPool are authenticated
    const deadline = Date.now() + 5000;
    while (devPool.getAuthenticatedNodeIds().length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      devPool.getAuthenticatedNodeIds().length,
      2,
      `Dev bridge must connect to both clouds: ${JSON.stringify(devPool.getPoolStatus().nodes)}`
    );

    await gateway.start();
    responder.start();
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    mobileRpc.start();

    // 1. Mobile on lower-priority cloud-mobile-b calls 5G RPC -> MUST get reply back immediately!
    const hRes = await mobileRpc.request({ method: "GET", path: "/api/v1/health", timeoutMs: 6000 });
    assert.equal(hRes.status, 200);
    assert.equal(hRes.body.version, "1.7");

    // 2. Mobile sends client diagnostics log over 5G RPC -> stored on dev diagnostics/!
    const diagRes = await mobileRpc.request({
      method: "POST",
      path: "/api/v1/diagnostics/client-logs",
      body: { device_id: "phone-5g", platform: "android", app_version: "0.3.1", reason: "5g_switch", logs: ["switched to 5g"] },
      timeoutMs: 6000,
    });
    assert.equal(diagRes.status, 200);
    assert.equal(diagRes.body.ok, true);

    // 3. Natural LRU eviction of original upload + 5G RPC thumb PUT/export + 410 ORIGINAL_EVICTED!
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
    const u1 = await (
      await fetch(`${gateway.baseUrl}/api/v1/uploads?filename=first.png`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "image/png" },
        body: makeValidPng(3000),
      })
    ).json();
    const putThumb5g = await mobileRpc.request({
      method: "PUT",
      path: `/api/v1/files/${u1.data.file_id}/thumb`,
      body: { data_b64: makeValidWebp(120).toString("base64"), mime_type: "image/webp" },
      timeoutMs: 6000,
    });
    assert.equal(putThumb5g.status, 200);

    // Upload 2nd 3000B file (> 4096B budget) -> naturally LRU-evicts u1 original while preserving u1 thumb!
    await fetch(`${gateway.baseUrl}/api/v1/uploads?filename=second.png`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png" },
      body: makeValidPng(3000),
    });

    const expOrig5g = await mobileRpc.request({
      method: "POST",
      path: `/api/v1/files/${u1.data.file_id}/export-bundle`,
      body: {},
      timeoutMs: 6000,
    });
    assert.equal(expOrig5g.status, 410);
    assert.equal(expOrig5g.body.error_code, "ORIGINAL_EVICTED");
    assert.equal(expOrig5g.body.has_thumb, true);

    const expThumb5g = await mobileRpc.request({
      method: "POST",
      path: `/api/v1/files/${u1.data.file_id}/export-bundle`,
      body: { variant: "thumb" },
      timeoutMs: 6000,
    });
    assert.equal(expThumb5g.status, 200);
    assert.equal(expThumb5g.body.data.variant, "thumb");

    // 4. Dev gateway sends owner:transfer message (P_owner fanout) -> single-cloud mobile on nodeB MUST receive it!
    const receivedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mobile on secondary cloud did not receive P_owner fanout")), 6000);
      const onMsg = (rec) => {
        if (rec?.payload?.body === "dual-cloud-fanout-hello") {
          clearTimeout(timer);
          mobilePool.off("message", onMsg);
          resolve(rec);
        }
      };
      mobilePool.on("message", onMsg);
    });
    const sendTransfer = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "owner:transfer", body: "dual-cloud-fanout-hello" }),
      })
    ).json();
    assert.equal(sendTransfer.ok, true);
    const got = await receivedPromise;
    assert.equal(got.payload.body, "dual-cloud-fanout-hello");
  } finally {
    mobileRpc.stop();
    responder.stop();
    await gateway.close().catch(() => {});
    await mobilePool.close({ closeRingStore: true }).catch(() => {});
    await devPool.close({ closeRingStore: true }).catch(() => {});
    await nodeA.close().catch(() => {});
    await nodeB.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
