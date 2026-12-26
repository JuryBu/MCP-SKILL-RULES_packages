import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LocalAppGateway } from "../src/app-gateway.mjs";
import { RelayRingStore } from "../src/ring-store.mjs";
import {
  decryptCbinV1ToFile,
  decryptCbinV2ToFile,
  encryptFileToCbinV1,
  encryptFileToCbinV2,
} from "../src/catlink-bin-crypto.mjs";
import {
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  isAllowedRemoteRpcRoute,
  mapGatewayErrorToStatus,
} from "../src/catlink-rpc.mjs";
import { deriveEntityAeadKey, sha256Hex } from "../src/crypto.mjs";
import {
  CHUNKED_DEFAULT_PART_BYTES,
  CHUNKED_MAX_PART_BYTES,
  CHUNKED_MAX_TOTAL_BYTES,
} from "../src/gateway/chunked-upload-manager.mjs";

const AUTH_TOKEN = "v319-chunked-test-token-0123456789abcdef";
const CLUSTER_SECRET = "v319-chunked-cluster-secret-32-bytes-000";

function makeDeterministicBuffer(size, seed = 0x5a) {
  const buf = Buffer.allocUnsafe(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

function makeFakePool(dir, { isTenantMode = false, machineId = "development", peerId = "P_dev_catlink_bridge", sharedCloudBundles = null, sharedCloudDir = null } = {}) {
  const ring = new RelayRingStore(path.join(dir, `ring_${machineId}.sqlite`));
  const cloudBundlesDir = sharedCloudDir ?? path.join(dir, "fake-cloud-bundles");
  const cloudBundles = sharedCloudBundles ?? new Map();
  const uploadBundleCalls = [];
  const releaseBundleCalls = [];
  const sentMessages = [];

  class FakePool extends EventEmitter {
    constructor() {
      super();
      this.machineId = machineId;
      this.peerId = peerId;
      this.isTenantMode = isTenantMode;
      this.subscribedEntities = new Set([CATLINK_RPC_ENTITY, `${CATLINK_RPC_ENTITY}:${machineId}`, CATLINK_OWNER_ENTITY]);
      this.ringStore = ring;
    }

    deriveEntityKey(entity) {
      return deriveEntityAeadKey(CLUSTER_SECRET, entity);
    }

    getAuthenticatedNodeIds() {
      return ["aliyun-sh-1", "aliyun-hz-2"];
    }

    getStatus() {
      return {
        machine_id: this.machineId,
        peer_id: this.peerId,
        epoch: 14,
        nodes: [
          { node_id: "aliyun-sh-1", connected: true, authenticated: true, rtt_ms: 16, state: "ACTIVE" },
          { node_id: "aliyun-hz-2", connected: true, authenticated: true, rtt_ms: 18, state: "ACTIVE" },
        ],
      };
    }

    getClusterManifest() {
      return { epoch: 14, nodes: [] };
    }

    isTransferFileTombstoned() {
      return false;
    }

    listTransferTombstones() {
      return [];
    }

    upsertTransferTombstone() {}

    queryMessages() {
      return [];
    }

    getReadCursors() {
      return {};
    }

    getPreferences() {
      return {};
    }

    getOwnerProfile() {
      return null;
    }

    async putCloudBundleFixture({ bundleId, srcPath, nodeId = "aliyun-sh-1", sha256, bytes, namespace = null }) {
      await fs.mkdir(cloudBundlesDir, { recursive: true });
      const dst = path.join(cloudBundlesDir, `${bundleId}.cbin`);
      await fs.copyFile(srcPath, dst);
      cloudBundles.set(bundleId, { path: dst, nodeId, sha256, bytes, namespace });
    }

    getCloudBundleEntry(bundleId) {
      return cloudBundles.get(bundleId) ?? null;
    }

    async downloadBundle({ bundleId, outFilePath, preferredNodeId = null, expectedSha256 = null, namespace = null }) {
      const rec = cloudBundles.get(bundleId);
      if (!rec) {
        const err = new Error(`Cloud bundle not found: ${bundleId}`);
        err.code = "BUNDLE_NOT_FOUND";
        throw err;
      }
      if ((rec.namespace ?? null) !== (namespace ?? null)) {
        const err = new Error(`Namespace mismatch for ${bundleId}`);
        err.code = "NAMESPACE_FORBIDDEN";
        throw err;
      }
      if (expectedSha256 && rec.sha256 && rec.sha256 !== expectedSha256) {
        const err = new Error(`Expected bundle sha256 mismatch for ${bundleId}`);
        err.code = "BUNDLE_SHA256_MISMATCH";
        throw err;
      }
      await fs.copyFile(rec.path, outFilePath);
      return {
        bundleId,
        nodeId: preferredNodeId || rec.nodeId,
        bytes: rec.bytes,
        sha256: rec.sha256,
      };
    }

    async uploadBundle({ bundlePath, files, bundleSha256, totalBytes, bundleId, preferredNodeId = null, namespace = null }) {
      await fs.mkdir(cloudBundlesDir, { recursive: true });
      const resolvedId = bundleId || `bnd_${crypto.randomBytes(6).toString("hex")}`;
      const nodeId = preferredNodeId || "aliyun-sh-1";
      if (bundlePath) {
        const dst = path.join(cloudBundlesDir, `${resolvedId}.cbin`);
        await fs.copyFile(bundlePath, dst);
        cloudBundles.set(resolvedId, { path: dst, nodeId, sha256: bundleSha256, bytes: totalBytes, namespace });
      }
      uploadBundleCalls.push({ bundleId: resolvedId, totalBytes: totalBytes ?? 0, filesCount: files?.length ?? 0, nodeId, namespace });
      return {
        bundle_id: resolvedId,
        node_id: nodeId,
        total_bytes: totalBytes ?? 0,
        bundle_sha256: bundleSha256 ?? "0".repeat(64),
        entries: [],
      };
    }

    releaseBundle({ bundleId, nodeId = null, namespace = null }) {
      releaseBundleCalls.push({ bundleId, nodeId, namespace });
      return cloudBundles.delete(bundleId);
    }

    async sendMessage(opts) {
      sentMessages.push(opts);
      const msgId = opts.msgId || `msg_${crypto.randomBytes(6).toString("hex")}`;
      const now = Date.now();
      return {
        msg_id: msgId,
        seq: sentMessages.length,
        created_at_ms: now,
        envelope: {
          msg_id: msgId,
          target_entity: opts.targetEntity,
          from_machine: this.machineId,
          from_peer: this.peerId,
          created_at_ms: now,
          payload: opts.payload ?? {},
          bundle: opts.bundle ?? null,
        },
        delivery: { delivered_nodes: ["aliyun-sh-1"] },
      };
    }

    async publishState() {}

    async reportStateTrack() {}

    async close({ closeRingStore = false } = {}) {
      if (closeRingStore) {
        try {
          ring.close();
        } catch {}
      }
    }
  }

  return {
    ring,
    pool: new FakePool(),
    cloudBundles,
    cloudBundlesDir,
    uploadBundleCalls,
    releaseBundleCalls,
    sentMessages,
  };
}

async function createTestGateway(t, opts = {}) {
  const dir = opts.dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v319-chunked-")));
  const ownedDir = !opts.dir;
  const sub = opts.machineId ?? "development";
  const fake = makeFakePool(dir, {
    isTenantMode: opts.isTenantMode ?? false,
    machineId: sub,
    peerId: opts.peerId ?? `P_${sub}_catlink_bridge`,
    sharedCloudBundles: opts.sharedCloudBundles ?? null,
    sharedCloudDir: opts.sharedCloudDir ?? null,
  });
  const gw = new LocalAppGateway({
    pool: fake.pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, sub, "work"),
    uploadRoot: path.join(dir, sub, "uploads"),
    transferRoot: path.join(dir, sub, "transfers"),
    chatThumbsRoot: path.join(dir, sub, "thumbs"),
    bundleCacheRoot: path.join(dir, sub, "bcache"),
    maxUploadBytes: opts.maxUploadBytes ?? 64 * 1024 * 1024,
    uploadCacheBudgetBytes: opts.uploadCacheBudgetBytes ?? 512 * 1024 * 1024,
    transferBudgetBytes: opts.transferBudgetBytes ?? 512 * 1024 * 1024,
    coreBridge: opts.coreBridge ?? null,
    chunkedUploadOptions: {
      minPartBytes: 64 * 1024,
      ...(opts.chunkedUploadOptions ?? {}),
    },
  });
  await gw.start();
  t.after(async () => {
    await gw.close().catch(() => {});
    await fake.pool.close({ closeRingStore: true }).catch(() => {});
    if (ownedDir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
  return { dir, gw, ...fake };
}

test("v3.1.9 bootstrap capabilities, CORS X-Part-Sha256, RPC allowlist & status code mapping", async (t) => {
  const { gw } = await createTestGateway(t);

  const boot = await (
    await fetch(`${gw.baseUrl}/api/v1/bootstrap`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  ).json();
  assert.equal(boot.ok, true);
  assert.equal(boot.data.bridge_version, "3.1.11");
  assert.equal(Object.keys(boot.data.capabilities).length, 25);
  assert.equal(boot.data.capabilities.chunked_transfer_v1, true);
  assert.equal(boot.data.chunked_max_total_bytes, CHUNKED_MAX_TOTAL_BYTES);
  assert.equal(boot.data.chunked_default_part_bytes, CHUNKED_DEFAULT_PART_BYTES);
  assert.equal(boot.data.chunked_max_part_bytes, CHUNKED_MAX_PART_BYTES);
  assert.deepEqual(boot.data.chunked_transfer, {
    max_total_bytes: CHUNKED_MAX_TOTAL_BYTES,
    default_part_bytes: CHUNKED_DEFAULT_PART_BYTES,
    min_part_bytes: 1024 * 1024,
    max_part_bytes: CHUNKED_MAX_PART_BYTES,
    max_concurrent_parts: 6,
  });

  const preflight = await fetch(`${gw.baseUrl}/api/v1/files/uploads/cu_12345678/parts/0`, {
    method: "OPTIONS",
    headers: { Origin: "http://127.0.0.1:5173" },
  });
  assert.equal(preflight.status, 204);
  const allowHeaders = preflight.headers.get("access-control-allow-headers") || "";
  assert.match(allowHeaders, /\bX-Part-Sha256\b/i);
  assert.match(allowHeaders, /\bX-CatLink-Client-Upload-Id\b/i);

  const tauriPreflight = await fetch(`${gw.baseUrl}/api/v1/files/upload`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://tauri.localhost",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,x-catlink-client-upload-id,x-filename",
    },
  });
  assert.equal(tauriPreflight.status, 204);
  assert.equal(tauriPreflight.headers.get("access-control-allow-origin"), "http://tauri.localhost");
  assert.match(tauriPreflight.headers.get("access-control-allow-headers") || "", /\bX-CatLink-Client-Upload-Id\b/i);

  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/files/uploads/init"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/files/uploads/cu_abc12345/import-part"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/files/uploads/cu_abc12345/complete"), true);
  assert.equal(isAllowedRemoteRpcRoute("DELETE", "/api/v1/files/uploads/cu_abc12345"), true);
  assert.equal(isAllowedRemoteRpcRoute("PUT", "/api/v1/files/uploads/cu_abc12345/parts/0"), false);

  assert.equal(mapGatewayErrorToStatus({ code: "INSUFFICIENT_STORAGE" }), 507);
  assert.equal(mapGatewayErrorToStatus({ code: "FILE_TOO_LARGE_USE_RANGE" }), 413);
  assert.equal(mapGatewayErrorToStatus({ code: "RANGE_NOT_SATISFIABLE" }), 416);
  assert.equal(mapGatewayErrorToStatus({ code: "PART_CONFLICT" }), 409);
  assert.equal(mapGatewayErrorToStatus({ code: "UPLOAD_PARTS_IN_FLIGHT" }), 409);
  assert.equal(mapGatewayErrorToStatus({ code: "PART_SHA256_MISMATCH" }), 422);
  assert.equal(mapGatewayErrorToStatus({ code: "HTTP_ABORTED" }), 400);
  assert.equal(mapGatewayErrorToStatus({ code: "CBIN_INVALID_BUNDLE_ID" }), 400);
  assert.equal(mapGatewayErrorToStatus({ code: "ALL_BUNDLE_DOWNLOADS_FAILED" }), 503);
});

test("v3.1.9 Direct HTTP concurrent out-of-order streaming pwrite, chunked-TE 413, mid-stream abort recovery, resume, conflict guards, cancel & 507", async (t) => {
  const { dir, gw } = await createTestGateway(t);
  const authHeaders = { Authorization: `Bearer ${AUTH_TOKEN}` };
  const baseUrlObj = new URL(gw.baseUrl);

  const partSize = 64 * 1024;
  const totalBytes = 300 * 1024; // 5 parts: 64K * 4 + 44K
  const fullData = makeDeterministicBuffer(totalBytes, 0x12345);
  const fullSha = sha256Hex(fullData);
  const parts = [];
  for (let i = 0; i < 5; i += 1) {
    const slice = fullData.subarray(i * partSize, Math.min(totalBytes, (i + 1) * partSize));
    parts.push({ index: i, buf: slice, sha: sha256Hex(slice) });
  }

  // 1. Concurrent init with same client_upload_id coalesces cleanly (no TOCTOU duplicate sessions!)
  const initPayload = JSON.stringify({
    client_upload_id: "client-vid-001",
    filename: "concert_4k.mp4",
    mime_type: "video/mp4",
    total_bytes: totalBytes,
    part_size: partSize,
    total_parts: 5,
    scope: "upload",
    file_sha256: fullSha,
  });
  const [initA, initB] = await Promise.all([
    fetch(`${gw.baseUrl}/api/v1/files/uploads/init`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: initPayload,
    }).then((r) => r.json()),
    fetch(`${gw.baseUrl}/api/v1/files/uploads/init`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: initPayload,
    }).then((r) => r.json()),
  ]);
  assert.equal(initA.ok, true);
  assert.equal(initB.ok, true);
  assert.equal(initA.data.upload_id, initB.data.upload_id, "Concurrent identical client_upload_id must coalesce to 1 session");
  assert.equal(gw.mediaRoutes.chunkedUploads.activeSessionCount, 1);
  const uploadId = initA.data.upload_id;

  // 2. Negative checks: bad SHA -> 422, Content-Length oversize -> 413, Transfer-Encoding: chunked oversize -> real 413 JSON (NOT ECONNRESET!)
  const badShaResp = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/parts/0`, {
    method: "PUT",
    headers: { ...authHeaders, "X-Part-Sha256": "0".repeat(64) },
    body: parts[0].buf,
  });
  assert.equal(badShaResp.status, 422);
  assert.equal((await badShaResp.json()).error_code, "PART_SHA256_MISMATCH");

  const oversizeResp = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/parts/4`, {
    method: "PUT",
    headers: authHeaders,
    body: Buffer.alloc(parts[4].buf.length + 128, 0xaa),
  });
  assert.equal(oversizeResp.status, 413);
  assert.equal((await oversizeResp.json()).error_code, "PART_TOO_LARGE");

  // True Transfer-Encoding: chunked oversize stream (no Content-Length) must return clean 413 PART_TOO_LARGE JSON!
  const chunkedOversizeRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: baseUrlObj.hostname,
        port: Number(baseUrlObj.port),
        path: `/api/v1/files/uploads/${uploadId}/parts/4`,
        method: "PUT",
        headers: { ...authHeaders, "Transfer-Encoding": "chunked" },
      },
      (res) => {
        let txt = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (txt += d));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(txt) }));
      }
    );
    req.on("error", () => {}); // Ignore late write error after server sends 413 & closes
    req.write(Buffer.alloc(32 * 1024, 0x11));
    setTimeout(() => {
      try {
        req.write(Buffer.alloc(32 * 1024, 0x22)); // Total 64 KiB > 44 KiB expected for part 4!
      } catch {}
    }, 15);
    setTimeout(() => reject(new Error("Timed out waiting for chunked-TE 413")), 5000).unref();
  });
  assert.equal(chunkedOversizeRes.status, 413);
  assert.equal(chunkedOversizeRes.body.error_code, "PART_TOO_LARGE");

  // Mid-stream client socket abort must drain writeChain, release FileHandle/inflightParts/slot, and allow immediate clean retry!
  await new Promise((resolve) => {
    const req = http.request({
      host: baseUrlObj.hostname,
      port: Number(baseUrlObj.port),
      path: `/api/v1/files/uploads/${uploadId}/parts/0`,
      method: "PUT",
      headers: { ...authHeaders, "Content-Length": String(parts[0].buf.length) },
    });
    req.on("error", () => resolve());
    req.write(parts[0].buf.subarray(0, 16 * 1024));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 25);
  });
  await new Promise((r) => setTimeout(r, 60));

  const earlyComplete = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/complete`, {
    method: "POST",
    headers: authHeaders,
  });
  assert.equal(earlyComplete.status, 400);
  const earlyJson = await earlyComplete.json();
  assert.equal(earlyJson.error_code, "UPLOAD_INCOMPLETE");
  assert.deepEqual(earlyJson.missing_parts, [0, 1, 2, 3, 4]);

  // 3. Out-of-order 3-way concurrent streaming PUT: parts 4, 2, 0 (verifying part 0 recovered cleanly after abort!)
  const putPart = (p) =>
    fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/parts/${p.index}`, {
      method: "PUT",
      headers: { ...authHeaders, "X-Part-Sha256": p.sha },
      body: p.buf,
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const wave1 = await Promise.all([putPart(parts[4]), putPart(parts[2]), putPart(parts[0])]);
  for (const res of wave1) {
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
  }

  // 4. Resume & conflict guards
  const resumeJson = await (
    await fetch(`${gw.baseUrl}/api/v1/files/uploads/init`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: initPayload,
    })
  ).json();
  assert.equal(resumeJson.data.upload_id, uploadId);
  assert.equal(resumeJson.data.resumed, true);
  assert.deepEqual(resumeJson.data.received_parts, [0, 2, 4]);

  const conflictInit = await fetch(`${gw.baseUrl}/api/v1/files/uploads/init`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      client_upload_id: "client-vid-001",
      filename: "concert_4k.mp4",
      total_bytes: totalBytes + 1024,
      part_size: partSize,
      total_parts: 5,
      scope: "upload",
    }),
  });
  assert.equal(conflictInit.status, 409);
  assert.equal((await conflictInit.json()).error_code, "UPLOAD_CONFLICT");

  // 5. Duplicate part idempotency vs conflict (different SHA -> 409 PART_CONFLICT without corrupting disk!)
  const dupOk = await putPart(parts[0]);
  assert.equal(dupOk.status, 200);
  assert.equal(dupOk.body.data.deduplicated, true);

  const dupConflict = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/parts/0`, {
    method: "PUT",
    headers: { ...authHeaders, "X-Part-Sha256": "f".repeat(64) },
    body: Buffer.alloc(parts[0].buf.length, 0xff),
  });
  assert.equal(dupConflict.status, 409);
  assert.equal((await dupConflict.json()).error_code, "PART_CONFLICT");

  // 6. Finish parts 3 & 1 -> complete -> idempotent complete -> HTTP GET byte-exact!
  const wave2 = await Promise.all([putPart(parts[3]), putPart(parts[1])]);
  for (const res of wave2) assert.equal(res.status, 200);

  const comp1 = await (
    await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/complete`, { method: "POST", headers: authHeaders })
  ).json();
  assert.equal(comp1.ok, true);
  assert.equal(comp1.data.bytes, totalBytes);
  assert.equal(comp1.data.sha256, fullSha);
  assert.equal(comp1.data.handled_machine, "development");

  const comp2 = await (
    await fetch(`${gw.baseUrl}/api/v1/files/uploads/${uploadId}/complete`, { method: "POST", headers: authHeaders })
  ).json();
  assert.equal(comp2.ok, true);
  assert.equal(comp2.data.file_id, comp1.data.file_id);

  const dlBuf = Buffer.from(
    await (await fetch(`${gw.baseUrl}${comp1.data.preview_url}`, { headers: authHeaders })).arrayBuffer()
  );
  assert.equal(Buffer.compare(dlBuf, fullData), 0);

  // 7. Complete whole-file SHA-256 mismatch -> 422 FILE_SHA256_MISMATCH
  const badWholeInit = await (
    await fetch(`${gw.baseUrl}/api/v1/files/uploads/init`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "badsha.bin",
        total_bytes: 64 * 1024,
        part_size: 64 * 1024,
        total_parts: 1,
        file_sha256: "e".repeat(64),
      }),
    })
  ).json();
  await fetch(`${gw.baseUrl}/api/v1/files/uploads/${badWholeInit.data.upload_id}/parts/0`, {
    method: "PUT",
    headers: authHeaders,
    body: parts[0].buf,
  }).then((r) => assert.equal(r.status, 200));
  const badWholeComp = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${badWholeInit.data.upload_id}/complete`, {
    method: "POST",
    headers: authHeaders,
  });
  assert.equal(badWholeComp.status, 422);
  assert.equal((await badWholeComp.json()).error_code, "FILE_SHA256_MISMATCH");

  // 8. Cancel removes staging .partfile
  const delResp = await fetch(`${gw.baseUrl}/api/v1/files/uploads/${badWholeInit.data.upload_id}`, {
    method: "DELETE",
    headers: authHeaders,
  });
  assert.equal(delResp.status, 200);
  const uploadDirFilesAfter = await fs.readdir(path.join(dir, "development", "uploads"));
  assert.equal(uploadDirFilesAfter.some((f) => f.includes(badWholeInit.data.upload_id)), false);

  // 9. 507 INSUFFICIENT_STORAGE guard
  const { gw: tightGw } = await createTestGateway(t, {
    chunkedUploadOptions: {
      minPartBytes: 64 * 1024,
      minFreeDiskBytes: 100 * 1024 * 1024 * 1024 * 1024, // 100 TiB
    },
  });
  const oosResp = await fetch(`${tightGw.baseUrl}/api/v1/files/uploads/init`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: "too_tight.mp4",
      total_bytes: 128 * 1024,
      part_size: 64 * 1024,
      total_parts: 2,
    }),
  });
  assert.equal(oosResp.status, 507);
  assert.equal((await oosResp.json()).error_code, "INSUFFICIENT_STORAGE");
});

test("v3.1.9 Real CatLinkRpcResponder 5G wire RPC: concurrent CBIN-V1/V2 import-part, bad/cancelled cloud release, tenant isolation & >56MiB skips redundant cloud upload", async (t) => {
  const coreDelivered = [];
  const fakeCoreBridge = {
    getKnownSurface() {
      return null;
    },
    async sendToConversation(opts) {
      coreDelivered.push(opts);
      return {
        message: {
          message_id: "core_msg_2piano_001",
          delivery_status: "accepted",
        },
        delivery: {
          delivery_id: "core_del_2piano_001",
          status: "accepted",
        },
      };
    },
  };

  const { dir, gw, pool, cloudBundles, uploadBundleCalls, sentMessages } = await createTestGateway(t, {
    coreBridge: fakeCoreBridge,
  });

  // Wire real CatLinkRpcResponder <-> real CatLinkRpcClient over in-memory envelope bus!
  const responder = new CatLinkRpcResponder({
    pool,
    gateway: gw,
    authToken: AUTH_TOKEN,
    rpcEntities: [CATLINK_RPC_ENTITY, `${CATLINK_RPC_ENTITY}:development`],
  });
  responder.start();
  t.after(() => responder.stop());

  const mobilePool = new EventEmitter();
  mobilePool.machineId = "android_redmagic";
  mobilePool.peerId = "P_owner_android";
  mobilePool.sendMessage = async (opts) => {
    const env = {
      msg_id: opts.msgId || `env_${crypto.randomBytes(6).toString("hex")}`,
      target_entity: opts.targetEntity,
      from_machine: "android_redmagic",
      from_peer: "P_owner_android",
      created_at_ms: Date.now(),
      payload: opts.payload ?? {},
    };
    queueMicrotask(() => pool.emit("message", env));
    return { msg_id: env.msg_id, envelope: env };
  };

  // Forward responder's reply envelopes back to mobilePool
  const origPoolSend = pool.sendMessage.bind(pool);
  pool.sendMessage = async (opts) => {
    const res = await origPoolSend(opts);
    if (opts.payload?.op === "catlink_rpc_reply") {
      queueMicrotask(() => mobilePool.emit("message", res.envelope));
    }
    return res;
  };

  const rpcClient = new CatLinkRpcClient({
    pool: mobilePool,
    authToken: AUTH_TOKEN,
    rpcEntity: CATLINK_RPC_ENTITY,
    replyEntity: CATLINK_OWNER_ENTITY,
  });
  rpcClient.start();
  t.after(() => rpcClient.stop());

  async function invoke5gRpc(method, reqPath, body = null) {
    return await rpcClient.request({ method, path: reqPath, body, timeoutMs: 10_000 });
  }

  // Build 220 KiB video split into 3 parts (80K, 80K, 60K)
  const partSize = 80 * 1024;
  const totalBytes = 220 * 1024;
  const videoData = makeDeterministicBuffer(totalBytes, 0x778899);
  const videoSha = sha256Hex(videoData);

  const initRes = await invoke5gRpc("POST", "/api/v1/files/uploads/init", {
    client_upload_id: "5g-2piano-vid-1",
    filename: "2piano_demo.mp4",
    mime_type: "video/mp4",
    total_bytes: totalBytes,
    part_size: partSize,
    total_parts: 3,
    scope: "upload",
    file_sha256: videoSha,
  });
  assert.equal(initRes.status, 200);
  const uploadId = initRes.body.data.upload_id;

  const key32 = pool.deriveEntityKey(CATLINK_OWNER_ENTITY);
  const partFixtures = [];
  for (let i = 0; i < 3; i += 1) {
    const slice = videoData.subarray(i * partSize, Math.min(totalBytes, (i + 1) * partSize));
    const plainPath = path.join(dir, `raw_part_${i}.bin`);
    const cbinPath = path.join(dir, `enc_part_${i}.cbin`);
    await fs.writeFile(plainPath, slice);
    const bundleId = `cbin_5g_part_${i}_${crypto.randomBytes(4).toString("hex")}`;
    const preferredNode = i % 2 === 0 ? "aliyun-sh-1" : "aliyun-hz-2";
    const enc =
      i === 2
        ? await encryptFileToCbinV2({ inputPath: plainPath, outputPath: cbinPath, bundleId, maxPlainBytes: partSize })
        : await encryptFileToCbinV1({ inputPath: plainPath, outputPath: cbinPath, key32, bundleId, maxPlainBytes: partSize });
    await pool.putCloudBundleFixture({
      bundleId,
      srcPath: cbinPath,
      nodeId: preferredNode,
      sha256: enc.bundleSha256,
      bytes: enc.totalBytes,
    });
    partFixtures.push({ i, bundleId, preferredNode, enc, isV2: i === 2, cbinPath });
  }

  // Bad CBIN-V2 key failure MUST immediately release the bad cloud bundle (zero cloud leak!)
  const badKeyBundleId = "cbin_5g_badkey_part2";
  await pool.putCloudBundleFixture({
    bundleId: badKeyBundleId,
    srcPath: partFixtures[2].cbinPath,
    nodeId: "aliyun-sh-1",
    sha256: partFixtures[2].enc.bundleSha256,
    bytes: partFixtures[2].enc.totalBytes,
  });
  const badKeyRes = await invoke5gRpc("POST", `/api/v1/files/uploads/${uploadId}/import-part`, {
    part_index: 2,
    bundle_id: badKeyBundleId,
    preferred_node_id: "aliyun-sh-1",
    plain_bytes: partFixtures[2].enc.plainBytes,
    plain_sha256: partFixtures[2].enc.plainSha256,
    cbin_version: 2,
    file_key_hex: "1".repeat(64),
  });
  assert.equal(badKeyRes.status, 422);
  assert.equal(cloudBundles.has(badKeyBundleId), false, "Corrupt/undecryptable cloud part bundle MUST be released immediately");

  // 3-way concurrent out-of-order real 5G wire RPC import-part
  const importResults = await Promise.all(
    [partFixtures[2], partFixtures[0], partFixtures[1]].map((pf) =>
      invoke5gRpc("POST", `/api/v1/files/uploads/${uploadId}/import-part`, {
        part_index: pf.i,
        bundle_id: pf.bundleId,
        preferred_node_id: pf.preferredNode,
        total_bytes: pf.enc.totalBytes,
        plain_bytes: pf.enc.plainBytes,
        bundle_sha256: pf.enc.bundleSha256,
        plain_sha256: pf.enc.plainSha256,
        ...(pf.isV2 ? { cbin_version: 2, file_key_hex: pf.enc.fileKeyHex } : {}),
      })
    )
  );
  for (const r of importResults) {
    assert.equal(r.status, 200, `import-part failed: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.data.bundle_released, true);
  }
  assert.equal(cloudBundles.size, 0, "All cloud bundles must be released immediately after import-part");

  // Complete via real 5G wire RPC
  const compRes = await invoke5gRpc("POST", `/api/v1/files/uploads/${uploadId}/complete`);
  assert.equal(compRes.status, 200);
  assert.equal(compRes.body.data.sha256, videoSha);
  const fileId = compRes.body.data.file_id;

  // Late import-part arriving after DELETE cancel MUST also release its orphan cloud bundle!
  const cancelInit = await invoke5gRpc("POST", "/api/v1/files/uploads/init", {
    filename: "cancelled.mp4",
    total_bytes: 64 * 1024,
    part_size: 64 * 1024,
    total_parts: 1,
  });
  const cancelledId = cancelInit.body.data.upload_id;
  assert.equal((await invoke5gRpc("DELETE", `/api/v1/files/uploads/${cancelledId}`)).status, 200);
  const lateBundleId = "cbin_5g_late_after_cancel";
  await pool.putCloudBundleFixture({
    bundleId: lateBundleId,
    srcPath: partFixtures[0].cbinPath,
    nodeId: "aliyun-sh-1",
    sha256: partFixtures[0].enc.bundleSha256,
    bytes: partFixtures[0].enc.totalBytes,
  });
  const lateRes = await invoke5gRpc("POST", `/api/v1/files/uploads/${cancelledId}/import-part`, {
    part_index: 0,
    bundle_id: lateBundleId,
    preferred_node_id: "aliyun-sh-1",
    plain_sha256: partFixtures[0].enc.plainSha256,
  });
  assert.equal(lateRes.status, 404);
  assert.equal(cloudBundles.has(lateBundleId), false, "Late import-part after cancel MUST still release orphan cloud bundle");

  // Simulate >56 MiB file sent from 5G to local AI conversation (2Piano): must skip redundant cloud uploadBundle & deliver local path!
  // We patch the committed metadata byte size to 70 MiB to exercise the >56 MiB threshold without writing 70 MiB in unit test.
  const metaRec = gw.mediaRoutes ? pool.ringStore.listUploadCacheEntries().find((e) => e.file_id === fileId) : null;
  assert.ok(metaRec);
  const storedObj = gw.dispatchInternal ? null : null;
  // Send via owner:transfer (always skips redundant cloud upload) AND via local conv (2Piano)
  const transferMsg = await invoke5gRpc("POST", "/api/v1/messages", {
    target_entity: "owner:transfer",
    body: "5G 大视频进传输助手",
    file_ids: [fileId],
  });
  assert.equal(transferMsg.status, 200);
  assert.equal(uploadBundleCalls.length, 0, "owner:transfer with file_ids must skip redundant cloud upload");

  // Real 70 MiB file on disk (via truncate -> st.size === 70 MiB!) sent over real 5G wire RPC to local 2Piano conv
  const fakeBigPath = path.join(dir, "development", "uploads", "f_big_70mb_test.mp4");
  const bigFh = await fs.open(fakeBigPath, "w");
  await bigFh.truncate(70 * 1024 * 1024);
  await bigFh.close();
  const bigMeta = {
    file_id: "f_big_70mb_test",
    name: "big_70mb.mp4",
    mime_type: "video/mp4",
    bytes: 70 * 1024 * 1024,
    sha256: videoSha,
    filePath: fakeBigPath,
    scope: "upload",
    created_at_ms: Date.now(),
    lastUsedMs: Date.now(),
    pinUntilMs: Date.now() + 600_000,
  };
  pool.ringStore.upsertUploadCacheEntry(bigMeta);
  await gw.close();
  await gw.start(); // Reloads real 70 MiB bigMeta from SQLite AND verifies ChunkedUploadManager.resetForStart()!
  // Confirm ChunkedUploadManager is alive after close()+start()!
  const postRestartInit = await gw.dispatchInternal({
    method: "POST",
    path: "/api/v1/files/uploads/init",
    body: { filename: "after_restart.bin", total_bytes: 64 * 1024, part_size: 64 * 1024, total_parts: 1 },
    authToken: AUTH_TOKEN,
    context: { source: "local_http" },
  });
  assert.equal(postRestartInit.status, 200, "ChunkedUploadManager must recover cleanly after gateway close()+start()");

  // Send real 70 MiB file from real 5G wire RPC (`invoke5gRpc`) to local 2Piano conv -> MUST skip cloud uploadBundle!
  const beforeBigMsgUploads = uploadBundleCalls.length;
  const localAiRes = await invoke5gRpc("POST", "/api/v1/messages", {
    target_entity: "conv:development:antigravity:2piano-conv-001",
    body: "请帮我分析这段 70MB 大视频",
    file_ids: ["f_big_70mb_test"],
  });
  assert.equal(localAiRes.status, 200, `5G 70MB local AI send failed: ${JSON.stringify(localAiRes.body)}`);
  assert.equal(uploadBundleCalls.length, beforeBigMsgUploads, "5G >56MiB message to local AI conv MUST skip cloud uploadBundle");
  assert.equal(coreDelivered.length, 1);
  assert.equal(coreDelivered[0].attachments[0].filePath, fakeBigPath);
  assert.equal(coreDelivered[0].attachments[0].bytes, 70 * 1024 * 1024);

  // Tenant mode symmetry check: tenant host rejecting explicit namespace: "owner" with 403 NAMESPACE_FORBIDDEN
  const { gw: tenantGw } = await createTestGateway(t, { isTenantMode: true });
  const tInit = await tenantGw.dispatchInternal({
    method: "POST",
    path: "/api/v1/files/uploads/init",
    body: { filename: "t.bin", total_bytes: 64 * 1024, part_size: 64 * 1024, total_parts: 1 },
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(tInit.status, 200);
  const tNsReject = await tenantGw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${tInit.body.data.upload_id}/import-part`,
    body: {
      part_index: 0,
      bundle_id: "cbin_tenant_x",
      plain_sha256: "a".repeat(64),
      namespace: "owner",
    },
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(tNsReject.status, 403);
  assert.equal(tNsReject.body.error_code, "NAMESPACE_FORBIDDEN");
});

test("v3.1.9 MediaStore LRU protection, 10x invalid range zero slot leak, ranged export (CBIN-V1/V2) & cross-machine peerSync chunked pull", async (t) => {
  const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v319-dual-"));
  const sharedCloudBundles = new Map();
  const sharedCloudDir = path.join(sharedDir, "shared-cloud");
  t.after(async () => {
    await fs.rm(sharedDir, { recursive: true, force: true }).catch(() => {});
  });

  // Machine A (training): hosts the 1.4 MiB file (exceeds 1 MiB single-bundle cap & 1.17 MiB LRU budget)
  const devA = await createTestGateway(t, {
    dir: sharedDir,
    machineId: "training",
    peerId: "P_training_catlink_bridge",
    sharedCloudBundles,
    sharedCloudDir,
    maxUploadBytes: 1024 * 1024,
    uploadCacheBudgetBytes: 1200 * 1024,
    chunkedUploadOptions: { minPartBytes: 64 * 1024 },
  });
  // Machine B (development): pulls the 1.4 MiB file across cloud RPC via peerSync chunked auto-pull!
  const devB = await createTestGateway(t, {
    dir: sharedDir,
    machineId: "development",
    peerId: "P_dev_catlink_bridge",
    sharedCloudBundles,
    sharedCloudDir,
    maxUploadBytes: 1024 * 1024,
    uploadCacheBudgetBytes: 1200 * 1024,
    chunkedUploadOptions: { minPartBytes: 64 * 1024 },
  });

  const authHeaders = { Authorization: `Bearer ${AUTH_TOKEN}` };

  // 1. Upload older 120 KiB file on Machine A
  const oldUp = await (
    await fetch(`${devA.gw.baseUrl}/api/v1/files/upload?filename=old.bin&scope=upload`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
      body: makeDeterministicBuffer(120 * 1024, 0x111),
    })
  ).json();
  assert.equal(oldUp.ok, true);

  // 2. Commit 1.4 MiB chunked file on Machine A (scope=transfer)
  const bigSize = 1400 * 1024;
  const bigBuf = makeDeterministicBuffer(bigSize, 0x987654);
  const bigSha = sha256Hex(bigBuf);
  const partSize = 350 * 1024;

  const init = await (
    await fetch(`${devA.gw.baseUrl}/api/v1/files/uploads/init`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "huge_recording.mp4",
        mime_type: "video/mp4",
        total_bytes: bigSize,
        part_size: partSize,
        total_parts: 4,
        scope: "upload",
        file_sha256: bigSha,
      }),
    })
  ).json();
  const uploadId = init.data.upload_id;
  await Promise.all(
    [0, 1, 2, 3].map((idx) => {
      const slice = bigBuf.subarray(idx * partSize, (idx + 1) * partSize);
      return fetch(`${devA.gw.baseUrl}/api/v1/files/uploads/${uploadId}/parts/${idx}`, {
        method: "PUT",
        headers: { ...authHeaders, "X-Part-Sha256": sha256Hex(slice) },
        body: slice,
      }).then((r) => assert.equal(r.status, 200));
    })
  );
  const comp = await (
    await fetch(`${devA.gw.baseUrl}/api/v1/files/uploads/${uploadId}/complete`, { method: "POST", headers: authHeaders })
  ).json();
  assert.equal(comp.ok, true);
  const bigFileId = comp.data.file_id;

  // Verify LRU evicted old file while preserving the oversized newly committed file
  assert.equal((await fetch(`${devA.gw.baseUrl}/api/v1/files/${oldUp.data.file_id}`, { headers: authHeaders })).status, 404);
  const bigCheck = await fetch(`${devA.gw.baseUrl}/api/v1/files/${bigFileId}`, { headers: authHeaders });
  assert.equal(bigCheck.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await bigCheck.arrayBuffer()), bigBuf), 0);

  // 3. P0-1 regression: fire 10 invalid range requests (> MAX_CONCURRENT_EXPORTS=8) and verify export slots NEVER leak!
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const badRange = await devA.gw.dispatchInternal({
      method: "POST",
      path: `/api/v1/files/${bigFileId}/export-bundle`,
      body: { range_offset: 0, range_length: CHUNKED_MAX_PART_BYTES + 1 },
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc" },
    });
    assert.equal(badRange.status, 400);
    assert.equal(badRange.body.error_code, "RANGE_INVALID");
  }

  // Un-ranged export -> 413 FILE_TOO_LARGE_USE_RANGE (proving export slot is still free after 10 bad requests!)
  const unRanged = await devA.gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/${bigFileId}/export-bundle`,
    body: {},
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc", callerPeerId: "P_owner_android" },
  });
  assert.equal(unRanged.status, 413);
  assert.equal(unRanged.body.error_code, "FILE_TOO_LARGE_USE_RANGE");
  assert.equal(unRanged.body.file_total_bytes, bigSize);

  const oobRange = await devA.gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/${bigFileId}/export-bundle`,
    body: { range_offset: bigSize, range_length: 65536 },
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(oobRange.status, 416);

  // 4. Ranged zero-copy export & reassembly (both CBIN-V1 and CBIN-V2)
  for (const cbinVersion of [1, 2]) {
    const chunkLen = 400 * 1024;
    const assembled = Buffer.alloc(bigSize);
    let offset = 0;
    let sliceCount = 0;
    const key32 = devA.pool.deriveEntityKey(CATLINK_OWNER_ENTITY);

    while (offset < bigSize) {
      const expRes = await devA.gw.dispatchInternal({
        method: "POST",
        path: `/api/v1/files/${bigFileId}/export-bundle`,
        body: {
          range_offset: offset,
          range_length: chunkLen,
          ...(cbinVersion === 2 ? { cbin_version: 2 } : {}),
        },
        authToken: AUTH_TOKEN,
        context: { source: "remote_rpc", callerPeerId: "P_owner_android" },
      });
      assert.equal(expRes.status, 200);
      const d = expRes.body.data;
      assert.equal(d.is_partial, true);
      assert.equal(d.handled_machine, "training");
      assert.equal(d.file_total_bytes, bigSize);
      assert.equal(d.file_sha256, bigSha);
      const expectedSliceLen = Math.min(chunkLen, bigSize - offset);
      assert.equal(d.range_length, expectedSliceLen);
      assert.equal(d.has_more, offset + expectedSliceLen < bigSize);

      const bundleEntry = devA.pool.getCloudBundleEntry(d.bundle_id);
      const decOut = path.join(sharedDir, `dec_v${cbinVersion}_${sliceCount}.bin`);
      if (cbinVersion === 2) {
        await decryptCbinV2ToFile({
          inputPath: bundleEntry.path,
          outputPath: decOut,
          fileKeyHex: d.file_key_hex,
          bundleId: d.bundle_id,
          expectedPlainSha256: d.plain_sha256,
          maxPlainBytes: chunkLen,
        });
      } else {
        await decryptCbinV1ToFile({
          inputPath: bundleEntry.path,
          outputPath: decOut,
          key32,
          bundleId: d.bundle_id,
          expectedPlainSha256: d.plain_sha256,
          maxPlainBytes: chunkLen,
        });
      }
      (await fs.readFile(decOut)).copy(assembled, offset);
      sharedCloudBundles.delete(d.bundle_id);
      offset += expectedSliceLen;
      sliceCount += 1;
    }
    assert.equal(sliceCount, 4);
    assert.equal(Buffer.compare(assembled, bigBuf), 0);
  }

  // 5. P0-2 Cross-machine peerSync chunked pull: Machine B pulls the 1.4 MiB file from Machine A via Cloud RPC!
  devB.gw.peerSync.callPeerRpc = async (targetMachine, req) => {
    assert.equal(targetMachine, "training");
    return await devA.gw.dispatchInternal({
      method: req.method,
      path: req.path,
      body: req.body,
      authToken: AUTH_TOKEN,
      context: { source: "remote_rpc", callerPeerId: "P_dev_catlink_bridge" },
    });
  };
  // Force smaller 400 KiB step on Machine A's 413 hint by patching export-bundle response step or using real default (capped by 1 MiB singleBundleMax on A -> wait: A allows up to 1 MiB, default_range_bytes is 8 MiB, while A's maxUploadBytes=1 MiB so A enforces Math.min(16MiB, singleBundleMax)=1MiB -> let's ensure step <= singleBundleMax!).
  const pulledMeta = await devB.gw.peerSync.ensureRemoteTransferFile(bigFileId, {
    variant: "original",
    sourceMachineHint: "training",
  });
  assert.ok(pulledMeta, "Cross-machine peerSync must pull oversized file transparently via ranged cloud RPC");
  assert.equal(pulledMeta.bytes, bigSize);
  assert.equal(pulledMeta.sha256, bigSha);
  assert.equal(sharedCloudBundles.size, 0, "Every ranged cloud slice pulled by peerSync must be immediately released (0x25)");
  const pulledBuf = await fs.readFile(pulledMeta.filePath);
  assert.equal(Buffer.compare(pulledBuf, bigBuf), 0, "Cross-machine pulled oversized file must match bit-for-bit");
});

test("v3.1.9 Real TTL sweepExpired() cleans abandoned staging partfile and in-flight part blocks premature complete", async (t) => {
  const { dir, gw, pool } = await createTestGateway(t, {
    chunkedUploadOptions: { minPartBytes: 64 * 1024, ttlMs: 10_000 },
  });

  // 1. Real TTL sweepExpired(futureMs) cleans abandoned session & physical .partfile
  const initRes = await gw.dispatchInternal({
    method: "POST",
    path: "/api/v1/files/uploads/init",
    body: {
      filename: "abandoned.mkv",
      total_bytes: 128 * 1024,
      part_size: 64 * 1024,
      total_parts: 2,
    },
    authToken: AUTH_TOKEN,
    context: { source: "local_http" },
  });
  assert.equal(initRes.status, 200);
  const abandonedId = initRes.body.data.upload_id;
  const uploadDir = path.join(dir, "development", "uploads");
  assert.ok((await fs.readdir(uploadDir)).some((f) => f.includes(abandonedId)));

  // Before TTL expires -> sweep removes 0 sessions
  assert.equal(await gw.mediaRoutes.chunkedUploads.sweepExpired(Date.now() + 5_000), 0);
  assert.equal(gw.mediaRoutes.chunkedUploads.activeSessionCount, 1);

  // After TTL expires -> sweep removes 1 session & physically unlinks .partfile; subsequent complete returns 404!
  assert.equal(await gw.mediaRoutes.chunkedUploads.sweepExpired(Date.now() + 30_000), 1);
  assert.equal(gw.mediaRoutes.chunkedUploads.activeSessionCount, 0);
  assert.equal((await fs.readdir(uploadDir)).some((f) => f.includes(abandonedId)), false);

  const expiredComplete = await gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${abandonedId}/complete`,
    authToken: AUTH_TOKEN,
    context: { source: "local_http" },
  });
  assert.equal(expiredComplete.status, 404);

  // 2. In-flight guard: concurrent same-part -> 409 PART_IN_PROGRESS, premature complete -> 409 UPLOAD_PARTS_IN_FLIGHT
  const init2 = await gw.dispatchInternal({
    method: "POST",
    path: "/api/v1/files/uploads/init",
    body: {
      filename: "inflight.mkv",
      total_bytes: 64 * 1024,
      part_size: 64 * 1024,
      total_parts: 1,
    },
    authToken: AUTH_TOKEN,
    context: { source: "local_http" },
  });
  const inflightId = init2.body.data.upload_id;
  const partBuf = makeDeterministicBuffer(64 * 1024, 0x333);
  const plainPath = path.join(dir, "inflight_raw.bin");
  const cbinPath = path.join(dir, "inflight_enc.cbin");
  await fs.writeFile(plainPath, partBuf);
  const enc = await encryptFileToCbinV1({
    inputPath: plainPath,
    outputPath: cbinPath,
    key32: pool.deriveEntityKey(CATLINK_OWNER_ENTITY),
    bundleId: "cbin_inflight_0",
    maxPlainBytes: 64 * 1024,
  });
  await pool.putCloudBundleFixture({
    bundleId: "cbin_inflight_0",
    srcPath: cbinPath,
    nodeId: "aliyun-sh-1",
    sha256: enc.bundleSha256,
    bytes: enc.totalBytes,
  });

  let releaseDownload;
  const origDownload = pool.downloadBundle.bind(pool);
  pool.downloadBundle = async (args) => {
    await new Promise((resolve) => {
      releaseDownload = resolve;
    });
    return await origDownload(args);
  };

  const inflightPromise = gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${inflightId}/import-part`,
    body: {
      part_index: 0,
      bundle_id: "cbin_inflight_0",
      preferred_node_id: "aliyun-sh-1",
      plain_bytes: enc.plainBytes,
      plain_sha256: enc.plainSha256,
    },
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });

  await new Promise((r) => setTimeout(r, 30));

  const dupInflight = await gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${inflightId}/import-part`,
    body: {
      part_index: 0,
      bundle_id: "cbin_inflight_0",
      plain_bytes: enc.plainBytes,
      plain_sha256: enc.plainSha256,
    },
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(dupInflight.status, 409);
  assert.equal(dupInflight.body.error_code, "PART_IN_PROGRESS");

  const prematureComplete = await gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${inflightId}/complete`,
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(prematureComplete.status, 409);
  assert.equal(prematureComplete.body.error_code, "UPLOAD_PARTS_IN_FLIGHT");

  releaseDownload();
  assert.equal((await inflightPromise).status, 200);

  const doneComp = await gw.dispatchInternal({
    method: "POST",
    path: `/api/v1/files/uploads/${inflightId}/complete`,
    authToken: AUTH_TOKEN,
    context: { source: "remote_rpc" },
  });
  assert.equal(doneComp.status, 200);
  assert.equal(doneComp.body.data.sha256, sha256Hex(partBuf));
});
