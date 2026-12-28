import assert from "node:assert/strict";
import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  generateSelfSignedCert,
} from "../src/index.mjs";
import { CATLINK_BRIDGE_VERSION } from "../src/gateway/routes-social.mjs";
import { isCleanLocalAbsolutePath, isUncOrDevicePath } from "../src/gateway/media-store.mjs";

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const CLUSTER_SECRET = "v3113-test-cluster-secret-0123456789abcdef";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeRealPool({ dbPath, machineId = "development", peerId = "P_dev_catlink_bridge", ownerEntity = CATLINK_OWNER_ENTITY }) {
  const ringStore = new RelayRingStore({ dbPath });
  const pool = new CloudRelayPool({
    peerId,
    machineId,
    clusterSecret: CLUSTER_SECRET,
    nodes: [],
    ringStore,
    subscribedEntities: [ownerEntity, CATLINK_RPC_ENTITY, `${CATLINK_RPC_ENTITY}:${machineId}`],
    autoRangeSync: false,
  });
  return { pool, ringStore };
}

const VALID_PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002010100e893f80b0000000049454e44ae426082",
  "hex"
);

async function httpJson(url, { method = "GET", token = "", body = undefined, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function waitClearAllUploads(baseUrl, authToken, expectedMinCleared = 1, maxAttempts = 25) {
  let totalCleared = 0;
  let lastRes = null;
  for (let i = 0; i < maxAttempts; i += 1) {
    const res = await httpJson(`${baseUrl}/api/v1/storage/clear-cache`, {
      method: "POST",
      token: authToken,
      body: { clear_uploads_mode: "all_uploads" },
    });
    assert.equal(res.status, 200);
    lastRes = res;
    totalCleared += Number(res.json?.data?.cleared_upload_items ?? 0);
    if (totalCleared >= expectedMinCleared && Number(res.json?.data?.kept_upload_items ?? 0) === 0) {
      return { res: lastRes, totalCleared };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  return { res: lastRes, totalCleared };
}

test("v3.1.13 bootstrap capabilities, storage stats estimates, and selective clear-cache modes", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-clear-"));
  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "ring.sqlite") });
  const authToken = "catlink-test-token-v3113-alpha";
  const internalToken = "catlink-internal-token-v3113-alpha-012345";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
    uploadRoot: path.join(rootDir, "uploads"),
    transferRoot: path.join(rootDir, "transfer"),
    chatThumbsRoot: path.join(rootDir, "thumbs"),
    bundleCacheRoot: path.join(rootDir, "bundles"),
    tempOriginRoots: [path.join(rootDir, "fake-temp")],
  });
  await gw.start();
  t.after(async () => {
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  const boot = await httpJson(`${gw.baseUrl}/api/v1/bootstrap`, { token: authToken });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.data.bridge_version, "3.1.13");
  assert.equal(CATLINK_BRIDGE_VERSION, "3.1.13");
  assert.equal(Object.keys(boot.json.data.capabilities).length, 29);
  assert.equal(boot.json.data.capabilities.origin_rehydrate_v1, true);
  assert.equal(boot.json.data.capabilities.selective_clear_uploads_v1, true);

  // Upload mixed files via HTTP upload endpoint
  const uploadOne = async (buf, name, mime, scope = "upload") => {
    const res = await fetch(
      `${gw.baseUrl}/api/v1/files/upload?filename=${encodeURIComponent(name)}&scope=${scope}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": mime,
          "X-Mime-Type": mime,
        },
        body: buf,
      }
    );
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };

  const oldImg = await uploadOne(VALID_PNG_1X1, "old_photo.png", "image/png", "upload");
  const recentImg = await uploadOne(VALID_PNG_1X1, "new_photo.png", "image/png", "upload");
  const pinnedOldImg = await uploadOne(VALID_PNG_1X1, "pinned_old.png", "image/png", "upload");
  const oldMp3 = await uploadOne(Buffer.from("ID3-old-piano-mp3-data"), "2piano.mp3", "audio/mpeg", "upload");
  const oldPdf = await uploadOne(Buffer.from("%PDF-1.7 test doc"), "notes.pdf", "application/pdf", "upload");
  const oldTransferImg = await uploadOne(VALID_PNG_1X1, "transfer_pic.png", "image/png", "transfer");

  // Store a thumbnail for oldImg so we confirm chat-thumbs survive clear-cache
  const thumbPut = await fetch(`${gw.baseUrl}/api/v1/files/${oldImg.file_id}/thumb`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "image/png" },
    body: VALID_PNG_1X1,
  });
  assert.equal(thumbPut.status, 200);

  // Backdate created_at_ms & lastUsedMs to 48h ago for old items, and restart gateway so in-memory Map mirrors SQLite
  const oldTs = Date.now() - 48 * ONE_HOUR_MS;
  const pinFuture = Date.now() + 30 * 60 * 1000;
  for (const id of [oldImg.file_id, oldMp3.file_id, oldPdf.file_id, oldTransferImg.file_id]) {
    const entry = ringStore.getUploadCacheEntry(id);
    ringStore.deleteUploadCacheEntry(id);
    ringStore.upsertUploadCacheEntry({ ...entry, created_at_ms: oldTs, lastUsedMs: oldTs, pinUntilMs: 0 });
  }
  {
    const entry = ringStore.getUploadCacheEntry(pinnedOldImg.file_id);
    ringStore.deleteUploadCacheEntry(pinnedOldImg.file_id);
    ringStore.upsertUploadCacheEntry({ ...entry, created_at_ms: oldTs, lastUsedMs: oldTs, pinUntilMs: pinFuture });
  }
  await gw.close();
  await gw.start();

  // Verify storage stats estimate matches selective older_images policy
  const stats = await httpJson(`${gw.baseUrl}/api/v1/storage/stats`, { token: authToken });
  assert.equal(stats.status, 200);
  assert.equal(stats.json.data.uploads_cache.tracked_items, 5);
  assert.equal(stats.json.data.uploads_cache.images_items, 3);
  assert.equal(stats.json.data.uploads_cache.older_images_24h_items, 1);
  assert.equal(stats.json.data.uploads_cache.older_images_24h_bytes, VALID_PNG_1X1.length);
  assert.equal(stats.json.data.origin_refs.tracked_items, 0);
  assert.equal(stats.json.data.origin_refs.max_items, 10_000);

  // Invalid clear_uploads_mode & min_age_ms must reject 400 INVALID_PARAMS without deleting anything
  for (const badBody of [
    { clear_uploads_mode: "bogus" },
    { clear_uploads_mode: "" },
    { clear_uploads_mode: 123 },
    { clear_uploads_mode: "older_images", min_age_ms: -1 },
    { clear_uploads_mode: "older_images", min_age_ms: 0.5 },
    { clear_uploads_mode: "older_images", min_age_ms: "1e3" },
    { clear_uploads_mode: "older_images", min_age_ms: "0.5" },
    { clear_uploads_mode: "older_images", min_age_ms: "" },
    { clear_uploads_mode: "older_images", min_age_ms: true },
    { clear_uploads_mode: "older_images", min_age_ms: 999 * ONE_DAY_MS },
  ]) {
    const badRes = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
      method: "POST",
      token: authToken,
      body: badBody,
    });
    assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
    assert.equal(badRes.json.error_code, "INVALID_PARAMS");
  }

  // Empty query params (?min_age_ms= / ?clear_uploads_mode=) must also reject 400 INVALID_PARAMS
  for (const qs of ["?min_age_ms=", "?clear_uploads_mode=", "?clear_uploads_mode=older_images&min_age_ms=1e3"]) {
    const qBad = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache${qs}`, {
      method: "POST",
      token: authToken,
    });
    assert.equal(qBad.status, 400, `Expected 400 for query ${qs}`);
    assert.equal(qBad.json.error_code, "INVALID_PARAMS");
  }

  // clear_uploads_mode: "none" overrides legacy clear_uploads: true
  const noneOverrideRes = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads: true, clear_uploads_mode: "none" },
  });
  assert.equal(noneOverrideRes.status, 200);
  assert.equal(noneOverrideRes.json.data.clear_uploads_mode, "none");
  assert.equal(noneOverrideRes.json.data.cleared_uploads, false);
  assert.equal(noneOverrideRes.json.data.cleared_upload_items, 0);
  assert.equal(noneOverrideRes.json.data.kept_upload_items, 5);

  // Selective older_images (24h): deletes ONLY oldImg, keeps recentImg, pinnedOldImg, oldMp3, oldPdf, transfer, chat-thumbs
  const selRes = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "older_images", min_age_ms: ONE_DAY_MS },
  });
  assert.equal(selRes.status, 200);
  assert.equal(selRes.json.data.clear_uploads_mode, "older_images");
  assert.equal(selRes.json.data.cleared_uploads, true);
  assert.equal(selRes.json.data.cleared_upload_items, 1);
  assert.equal(selRes.json.data.cleared_upload_bytes, VALID_PNG_1X1.length);
  assert.equal(selRes.json.data.kept_upload_items, 4);
  assert.equal(selRes.json.data.min_age_ms, ONE_DAY_MS);

  // oldImg evicted (410 because chat-thumb still exists), thumb still 200, MP3/PDF/newImg/pinnedOldImg/transfer all 200!
  const oldImgGet = await fetch(`${gw.baseUrl}/api/v1/files/${oldImg.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(oldImgGet.status, 410);
  const oldImgErr = await oldImgGet.json();
  assert.equal(oldImgErr.error_code, "ORIGINAL_EVICTED");
  assert.equal(oldImgErr.has_thumb, true);

  const oldThumbGet = await fetch(`${gw.baseUrl}/api/v1/files/${oldImg.file_id}?variant=thumb`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(oldThumbGet.status, 200);

  for (const surviveId of [recentImg.file_id, pinnedOldImg.file_id, oldMp3.file_id, oldPdf.file_id, oldTransferImg.file_id]) {
    const r = await fetch(`${gw.baseUrl}/api/v1/files/${surviveId}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.equal(r.status, 200, `Expected ${surviveId} to survive older_images`);
  }

  // Selective older_images with min_age_ms: 0 deletes recent unpinned image while keeping pinnedOldImg, MP3, PDF, transfer
  const selZeroRes = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "older_images", min_age_ms: 0 },
  });
  assert.equal(selZeroRes.status, 200);
  assert.equal(selZeroRes.json.data.cleared_upload_items, 1);
  assert.equal(selZeroRes.json.data.kept_upload_items, 3);
  assert.equal(selZeroRes.json.data.min_age_ms, 0);
  assert.equal((await fetch(`${gw.baseUrl}/api/v1/files/${recentImg.file_id}`, { headers: { Authorization: `Bearer ${authToken}` } })).status, 404);
  for (const surviveId of [pinnedOldImg.file_id, oldMp3.file_id, oldPdf.file_id, oldTransferImg.file_id]) {
    assert.equal((await fetch(`${gw.baseUrl}/api/v1/files/${surviveId}`, { headers: { Authorization: `Bearer ${authToken}` } })).status, 200);
  }

  // Legacy clear_uploads: true maps to all_uploads, keeps transfer & thumbs
  const legacyRes = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads: true },
  });
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.json.data.clear_uploads_mode, "all_uploads");
  assert.equal(legacyRes.json.data.cleared_uploads, true);
  assert.equal(legacyRes.json.data.cleared_upload_items, 3);
  assert.equal(legacyRes.json.data.kept_upload_items, 0);

  const transferStill = await fetch(`${gw.baseUrl}/api/v1/files/${oldTransferImg.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(transferStill.status, 200);
});

test("v3.1.13 AI origin_refs persistence, temp skip, single-flight rehydration (GET & export-bundle), and security failures", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-rehyd-"));
  const originDir = path.join(rootDir, "user-music");
  const fakeTempDir = path.join(rootDir, "fake-temp");
  await fs.mkdir(originDir, { recursive: true });
  await fs.mkdir(fakeTempDir, { recursive: true });

  const mp3Buf = Buffer.concat([Buffer.from("ID3\x03\x00"), crypto.randomBytes(64 * 1024)]);
  const mp3Path = path.join(originDir, "2piano_song.mp3");
  await fs.writeFile(mp3Path, mp3Buf);

  const imgPath = path.join(originDir, "chart.png");
  await fs.writeFile(imgPath, VALID_PNG_1X1);

  const missingPath = path.join(originDir, "to_be_moved.mp3");
  const missingBuf = Buffer.from("ID3-moving-track-data-1234567890");
  await fs.writeFile(missingPath, missingBuf);

  const hardlinkPath = path.join(originDir, "hardlinked.mp3");
  const hardlinkBuf = Buffer.from("ID3-hardlinked-track-data");
  await fs.writeFile(hardlinkPath, hardlinkBuf);

  const tempBuf = Buffer.from("ID3-ephemeral-temp-mp3");
  const tempPath = path.join(fakeTempDir, "ephemeral.mp3");
  await fs.writeFile(tempPath, tempBuf);

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "ring.sqlite") });
  const authToken = "catlink-test-token-v3113-beta";
  const internalToken = "catlink-internal-token-v3113-beta-0123456";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
    uploadRoot: path.join(rootDir, "uploads"),
    transferRoot: path.join(rootDir, "transfer"),
    chatThumbsRoot: path.join(rootDir, "thumbs"),
    bundleCacheRoot: path.join(rootDir, "bundles"),
    tempOriginRoots: [fakeTempDir],
    maxFileOriginRefs: 12,
  });
  await gw.start();
  t.after(async () => {
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // Send attachments via /internal/owner-outbound
  const outboundRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_v3113_1",
      delivery_id: "del_v3113_1",
      text: "给你发来了几首作品和图表",
      source: { host: "antigravity", machine_id: "development", conversation_id: "conv_2piano", title: "2Piano" },
      attachments: [
        { name: "2piano_song.mp3", bytes: mp3Buf.length, sha256: sha256Hex(mp3Buf), staged_path: mp3Path, mime_type: "audio/mpeg" },
        { name: "chart.png", bytes: VALID_PNG_1X1.length, sha256: sha256Hex(VALID_PNG_1X1), staged_path: imgPath, mime_type: "image/png" },
        { name: "to_be_moved.mp3", bytes: missingBuf.length, sha256: sha256Hex(missingBuf), staged_path: missingPath, mime_type: "audio/mpeg" },
        { name: "hardlinked.mp3", bytes: hardlinkBuf.length, sha256: sha256Hex(hardlinkBuf), staged_path: hardlinkPath, mime_type: "audio/mpeg" },
        { name: "ephemeral.mp3", bytes: tempBuf.length, sha256: sha256Hex(tempBuf), staged_path: tempPath, mime_type: "audio/mpeg" },
      ],
    },
  });
  assert.equal(outboundRes.status, 200);
  assert.equal(outboundRes.json.status, "accepted");

  const msgs = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 10 });
  const atts = msgs[0].payload.meta.attachments;
  assert.equal(atts.length, 5);
  const [mp3Att, imgAtt, missingAtt, hardlinkAtt, tempAtt] = atts;

  // Non-temp files persisted in file_origin_refs; temp file skipped
  assert.ok(ringStore.getFileOriginRef(mp3Att.file_id));
  assert.ok(ringStore.getFileOriginRef(imgAtt.file_id));
  assert.ok(ringStore.getFileOriginRef(missingAtt.file_id));
  assert.ok(ringStore.getFileOriginRef(hardlinkAtt.file_id));
  assert.equal(ringStore.getFileOriginRef(tempAtt.file_id), null);

  // Clear ALL uploads cache (simulating manual clear-cache or LRU eviction)
  const clr = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "all_uploads" },
  });
  assert.equal(clr.status, 200);
  assert.equal(clr.json.data.cleared_upload_items, 5);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);
  // Origin refs must remain intact!
  assert.equal(ringStore.countFileOriginRefs(), 4);

  // 1. variant=thumb MUST NOT trigger rehydration
  const thumbProbe = await fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}?variant=thumb`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(thumbProbe.status, 404);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);

  // 2. Temp-origin file returns plain 404 FILE_NOT_FOUND
  const tempGet = await fetch(`${gw.baseUrl}/api/v1/files/${tempAtt.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(tempGet.status, 404);
  assert.equal((await tempGet.json()).error_code, "FILE_NOT_FOUND");

  // 3. Concurrent GET requests trigger TRUE single-flight rehydration (only 1 fs.open on origin!) and return exact MP3 bytes
  const realMp3Path = await fs.realpath(mp3Path);
  const origFsOpen = fs.open;
  let originOpenCount = 0;
  fs.open = async function patchedOpen(targetPath, ...rest) {
    if (String(targetPath).toLowerCase() === realMp3Path.toLowerCase()) {
      originOpenCount += 1;
      await new Promise((r) => setTimeout(r, 35));
    }
    return await origFsOpen.call(this, targetPath, ...rest);
  };
  let r1, r2, r3;
  try {
    [r1, r2, r3] = await Promise.all([
      fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, { headers: { Authorization: `Bearer ${authToken}` } }),
      fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, { headers: { Authorization: `Bearer ${authToken}` } }),
      fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, { headers: { Authorization: `Bearer ${authToken}` } }),
    ]);
    for (const r of [r1, r2, r3]) {
      assert.equal(r.status, 200);
      const b = Buffer.from(await r.arrayBuffer());
      assert.equal(sha256Hex(b), sha256Hex(mp3Buf));
    }
  } finally {
    fs.open = origFsOpen;
  }
  assert.equal(originOpenCount, 1, "3 concurrent GETs MUST coalesce into exactly 1 single-flight origin open");
  assert.equal(r1.headers.get("x-catlink-rehydrated"), "1");
  assert.ok(ringStore.getFileOriginRef(mp3Att.file_id).last_rehydrated_at_ms > 0);
  assert.ok(ringStore.getUploadCacheEntry(mp3Att.file_id).pinUntilMs > Date.now() + 20 * 60 * 1000);

  // 3b. Variant=thumb export-bundle on cached file larger than inline_max_bytes MUST NOT upload CBIN cloud bundle!
  let uploadBundleCalls = 0;
  const origGetAuthNodes = pool.getAuthenticatedNodeIds.bind(pool);
  const origUploadBundle = pool.uploadBundle.bind(pool);
  pool.getAuthenticatedNodeIds = () => ["aliyun-sh-1"];
  pool.uploadBundle = async (opts) => {
    uploadBundleCalls += 1;
    return {
      bundle_id: opts.bundleId,
      node_id: "aliyun-sh-1",
      total_bytes: opts.totalBytes,
      bundle_sha256: opts.bundleSha256,
    };
  };
  try {
    const thumbLargeExp = await httpJson(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}/export-bundle`, {
      method: "POST",
      token: authToken,
      body: { variant: "thumb", inline_max_bytes: 16 },
    });
    assert.equal(thumbLargeExp.status, 404);
    assert.equal(thumbLargeExp.json.error_code, "THUMB_NOT_FOUND");
    assert.equal(uploadBundleCalls, 0, "variant=thumb must never fall through to CBIN cloud bundle upload");

    // 4. Reliably clear uploads (waiting for response stream unpin), verify invalid range rejected BEFORE rehydration
    const clearedAfterGet = await waitClearAllUploads(gw.baseUrl, authToken, 1);
    assert.equal(clearedAfterGet.totalCleared, 1);
    assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);

    const badRangePre = await httpJson(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}/export-bundle`, {
      method: "POST",
      token: authToken,
      body: { range_offset: -1, range_length: 1024 },
    });
    assert.equal(badRangePre.status, 400);
    assert.equal(badRangePre.json.error_code, "RANGE_INVALID");
    assert.equal((await fs.readdir(gw.uploadRoot)).length, 0, "Invalid range must fail before triggering rehydration");

    // 4b. Ranged export-bundle transparently triggers rehydration and returns partial bundle metadata
    const rangedExp = await httpJson(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}/export-bundle`, {
      method: "POST",
      token: authToken,
      body: { range_offset: 1024, range_length: 8192 },
    });
    assert.equal(rangedExp.status, 200, rangedExp.text);
    assert.equal(rangedExp.json.data.mode, "bundle");
    assert.equal(rangedExp.json.data.rehydrated, true);
    assert.equal(rangedExp.json.data.is_partial, true);
    assert.equal(rangedExp.json.data.range_offset, 1024);
    assert.equal(rangedExp.json.data.range_length, 8192);
    assert.equal(rangedExp.json.data.file_total_bytes, mp3Buf.length);
    assert.equal(rangedExp.json.data.file_sha256, sha256Hex(mp3Buf));
    assert.equal(uploadBundleCalls, 1);

    // 4c. Inline export-bundle after another clear triggers rehydration seamlessly
    const clearedAfterRange = await waitClearAllUploads(gw.baseUrl, authToken, 1);
    assert.equal(clearedAfterRange.totalCleared, 1);
    assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);
    const expRes = await httpJson(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}/export-bundle`, {
      method: "POST",
      token: authToken,
      body: { direct_only: true },
    });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.json.data.mode, "inline");
    assert.equal(expRes.json.data.rehydrated, true);
    assert.equal(expRes.json.data.plain_sha256, sha256Hex(mp3Buf));
  } finally {
    pool.getAuthenticatedNodeIds = origGetAuthNodes;
    pool.uploadBundle = origUploadBundle;
  }

  // 4d. Cache-hit precedence: if file is still in uploads/, serve 200 from cache even if origin was deleted;
  // then if disk cache file disappears unexpectedly (stale upload entry), rehydrate cleanly from origin!
  const staleDiskFiles = await fs.readdir(gw.uploadRoot);
  assert.equal(staleDiskFiles.length, 1);
  await fs.unlink(path.join(gw.uploadRoot, staleDiskFiles[0]));
  const staleRecover = await fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(staleRecover.status, 200);
  assert.equal(staleRecover.headers.get("x-catlink-rehydrated"), "1");
  assert.equal(sha256Hex(Buffer.from(await staleRecover.arrayBuffer())), sha256Hex(mp3Buf));

  // Verify cache hit succeeds even when origin is temporarily moved away
  const movedMp3Backup = `${mp3Path}.bak`;
  await fs.rename(mp3Path, movedMp3Backup);
  try {
    const cachedHit = await fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.equal(cachedHit.status, 200);
    assert.equal(cachedHit.headers.get("x-catlink-rehydrated"), null);
    assert.equal(sha256Hex(Buffer.from(await cachedHit.arrayBuffer())), sha256Hex(mp3Buf));
  } finally {
    await fs.rename(movedMp3Backup, mp3Path);
  }

  // 4e. Gateway restart durability: clear uploads, restart gateway cleanly, verify file_origin_refs survives SQLite reopen
  await waitClearAllUploads(gw.baseUrl, authToken, 1);
  await gw.close();
  await gw.start();
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);
  const afterRestartGet = await fetch(`${gw.baseUrl}/api/v1/files/${mp3Att.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(afterRestartGet.status, 200);
  assert.equal(afterRestartGet.headers.get("x-catlink-rehydrated"), "1");
  assert.equal(sha256Hex(Buffer.from(await afterRestartGet.arrayBuffer())), sha256Hex(mp3Buf));

  // 5. Security negative 1: origin file modified (same byte length AND different content) -> 409 ORIGIN_FILE_MODIFIED, no path leak, keeps has_thumb
  const tamperedImg = Buffer.from(VALID_PNG_1X1);
  tamperedImg[tamperedImg.length - 1] ^= 0xff;
  await fs.writeFile(imgPath, tamperedImg);
  const modGet = await httpJson(`${gw.baseUrl}/api/v1/files/${imgAtt.file_id}`, { token: authToken });
  assert.equal(modGet.status, 409);
  assert.equal(modGet.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(modGet.json.has_thumb, true);
  assert.equal(modGet.json.thumb_url, `/api/v1/files/${imgAtt.file_id}?variant=thumb`);
  assert.equal(modGet.text.includes("user-music"), false);
  assert.equal(modGet.text.includes("chart.png"), false);

  const modExp = await httpJson(`${gw.baseUrl}/api/v1/files/${imgAtt.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { direct_only: true },
  });
  assert.equal(modExp.status, 409);
  assert.equal(modExp.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(modExp.json.has_thumb, true);

  // 6. Security negative 2: origin file moved/deleted -> 404 ORIGIN_FILE_MISSING, no path leak
  await fs.unlink(missingPath);
  const missGet = await httpJson(`${gw.baseUrl}/api/v1/files/${missingAtt.file_id}`, { token: authToken });
  assert.equal(missGet.status, 404);
  assert.equal(missGet.json.error_code, "ORIGIN_FILE_MISSING");
  assert.equal(missGet.text.includes("to_be_moved.mp3"), false);

  // 7. Security negative 3: origin file gets extra hardlink (nlink === 2) -> 403 ORIGIN_FILE_FORBIDDEN
  const extraLink = path.join(originDir, "hardlinked_clone.mp3");
  await fs.link(hardlinkPath, extraLink);
  const hlGet = await httpJson(`${gw.baseUrl}/api/v1/files/${hardlinkAtt.file_id}`, { token: authToken });
  assert.equal(hlGet.status, 403);
  assert.equal(hlGet.json.error_code, "ORIGIN_FILE_FORBIDDEN");
  assert.equal(hlGet.text.includes("hardlinked.mp3"), false);

  // 8. Security negative 4: tampered DB origin_path pointing to sensitive .env -> 403 ORIGIN_FILE_FORBIDDEN
  const fakeEnvPath = path.join(originDir, ".env");
  const envBuf = Buffer.from("SECRET=1234567890");
  await fs.writeFile(fakeEnvPath, envBuf);
  ringStore.upsertFileOriginRef({
    file_id: "f_envattack_12345678",
    origin_path: fakeEnvPath,
    name: "innocent.txt",
    mime_type: "text/plain",
    bytes: envBuf.length,
    sha256: sha256Hex(envBuf),
    created_at_ms: Date.now(),
  });
  const envGet = await httpJson(`${gw.baseUrl}/api/v1/files/f_envattack_12345678`, { token: authToken });
  assert.equal(envGet.status, 403);
  assert.equal(envGet.json.error_code, "ORIGIN_FILE_FORBIDDEN");
  assert.equal(envGet.text.includes(".env"), false);

  // 9. Bounded pruning: inserting > maxEntries prunes oldest origin refs
  for (let i = 0; i < 20; i += 1) {
    ringStore.upsertFileOriginRef(
      {
        file_id: `f_prune_test_${String(i).padStart(4, "0")}`,
        origin_path: mp3Path,
        name: `track_${i}.mp3`,
        mime_type: "audio/mpeg",
        bytes: mp3Buf.length,
        sha256: sha256Hex(mp3Buf),
        created_at_ms: 1_700_000_000_000 + i * 1000,
      },
      { maxEntries: 12 }
    );
  }
  assert.ok(ringStore.countFileOriginRefs() <= 12);

  // 10. Rollback on failed owner-outbound clears file_origin_refs so no orphan origin ref remains
  const badAttPath = path.join(originDir, "will_rollback.mp3");
  const badAttBuf = Buffer.from("ID3-rollback-test-mp3");
  await fs.writeFile(badAttPath, badAttBuf);
  const countBeforeRollback = ringStore.countFileOriginRefs();
  const failOut = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_v3113_rb",
      delivery_id: "del_v3113_rb",
      text: "rollback check",
      attachments: [
        { name: "will_rollback.mp3", bytes: badAttBuf.length, sha256: sha256Hex(badAttBuf), staged_path: badAttPath, mime_type: "audio/mpeg" },
        { name: "bad_second.mp3", bytes: 10, sha256: "0".repeat(64), staged_path: path.join(originDir, "does_not_exist.mp3"), mime_type: "audio/mpeg" },
      ],
    },
  });
  assert.equal(failOut.status, 422);
  assert.equal(ringStore.countFileOriginRefs(), countBeforeRollback);
});

test("v3.1.13 cross-machine LAN TLS fetch transparently triggers source-host origin rehydration and propagates ORIGIN_FILE_* errors", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-xpeer-"));
  const originDir = path.join(rootDir, "dev-origin");
  await fs.mkdir(originDir, { recursive: true });

  const mp3OkBuf = Buffer.from("ID3-cross-machine-rehydrated-mp3-payload-9999");
  const mp3OkPath = path.join(originDir, "cross_ok.mp3");
  await fs.writeFile(mp3OkPath, mp3OkBuf);

  const mp3ModBuf = Buffer.from("ID3-cross-machine-will-be-modified-payload");
  const mp3ModPath = path.join(originDir, "cross_mod.mp3");
  await fs.writeFile(mp3ModPath, mp3ModBuf);

  const mp3MissBuf = Buffer.from("ID3-cross-machine-will-be-deleted-payload");
  const mp3MissPath = path.join(originDir, "cross_miss.mp3");
  await fs.writeFile(mp3MissPath, mp3MissBuf);

  const imgModPath = path.join(originDir, "cross_thumb_mod.png");
  await fs.writeFile(imgModPath, VALID_PNG_1X1);

  const authToken = "catlink-shared-token-v3113-xpeer";
  const internalToken = "catlink-internal-token-v3113-xpeer-01234";

  const { pool: devPool, ringStore: devRing } = makeRealPool({
    dbPath: path.join(rootDir, "dev.sqlite"),
    machineId: "development",
    peerId: "P_dev_catlink_bridge",
  });
  const devCert = generateSelfSignedCert("catlink-lan.internal");

  const devGw = new LocalAppGateway({
    pool: devPool,
    authToken,
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "dev-work"),
    uploadRoot: path.join(rootDir, "dev-uploads"),
    transferRoot: path.join(rootDir, "dev-transfer"),
    chatThumbsRoot: path.join(rootDir, "dev-thumbs"),
    bundleCacheRoot: path.join(rootDir, "dev-bundles"),
    tempOriginRoots: [path.join(rootDir, "dev-temp")],
  });
  await devGw.start();
  const devLanServer = https.createServer({ key: devCert.keyPem, cert: devCert.certPem }, (req, res) => {
    devGw.handleClientHttpRequest(req, res, { source: "lan_tls" }).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    devLanServer.once("error", reject);
    devLanServer.listen(0, "127.0.0.1", () => {
      devLanServer.off("error", reject);
      resolve();
    });
  });
  const devLanPort = devLanServer.address().port;

  const { pool: trainPool, ringStore: trainRing } = makeRealPool({
    dbPath: path.join(rootDir, "train.sqlite"),
    machineId: "training",
    peerId: "P_train_catlink_bridge",
  });
  const trainGw = new LocalAppGateway({
    pool: trainPool,
    authToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "train-work"),
    uploadRoot: path.join(rootDir, "train-uploads"),
    transferRoot: path.join(rootDir, "train-transfer"),
    chatThumbsRoot: path.join(rootDir, "train-thumbs"),
    bundleCacheRoot: path.join(rootDir, "train-bundles"),
    lanTlsInfoProvider: () => ({ lan_ips: ["127.0.0.1"], is_loopback: true }),
  });
  await trainGw.start();

  t.after(async () => {
    await new Promise((resolve) => devLanServer.close(() => resolve()));
    await trainGw.close().catch(() => {});
    await devGw.close().catch(() => {});
    await trainPool.close().catch(() => {});
    await devPool.close().catch(() => {});
    trainRing.close();
    devRing.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // Register development peer on training gateway with pinned LAN TLS info
  trainGw.peerSync.ingestDevicePresence({
    device_id: "dev_development",
    machine_id: "development",
    peer_id: "P_dev_catlink_bridge",
    display_name: "开发机",
    online: true,
    lan_ips: ["127.0.0.1"],
    lan_tls_port: devLanPort,
    lan_cert_sha256: devCert.certSha256,
    updated_at_ms: Date.now(),
  });

  // Ingest 4 AI attachments on development (including image with auto-generated live thumb), then wipe development's uploads/
  const outRes = await httpJson(`${devGw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_xpeer_1",
      delivery_id: "del_xpeer_1",
      text: "跨机回源测试",
      source: { host: "antigravity", machine_id: "development", conversation_id: "conv_xpeer" },
      attachments: [
        { name: "cross_ok.mp3", bytes: mp3OkBuf.length, sha256: sha256Hex(mp3OkBuf), staged_path: mp3OkPath, mime_type: "audio/mpeg" },
        { name: "cross_mod.mp3", bytes: mp3ModBuf.length, sha256: sha256Hex(mp3ModBuf), staged_path: mp3ModPath, mime_type: "audio/mpeg" },
        { name: "cross_miss.mp3", bytes: mp3MissBuf.length, sha256: sha256Hex(mp3MissBuf), staged_path: mp3MissPath, mime_type: "audio/mpeg" },
        { name: "cross_thumb_mod.png", bytes: VALID_PNG_1X1.length, sha256: sha256Hex(VALID_PNG_1X1), staged_path: imgModPath, mime_type: "image/png" },
      ],
    },
  });
  assert.equal(outRes.status, 200, outRes.text);
  const [okAtt, modAtt, missAtt, imgModAtt] = devPool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0].payload.meta.attachments;

  await httpJson(`${devGw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "all_uploads" },
  });
  assert.equal((await fs.readdir(devGw.uploadRoot)).length, 0);

  // 1. Cross-machine fetch triggers source-host rehydration over LAN TLS (direct_only=1)
  const crossOkRes = await fetch(
    `${trainGw.baseUrl}/api/v1/files/${okAtt.file_id}?source_machine=development`,
    { headers: { Authorization: `Bearer ${authToken}` } }
  );
  assert.equal(crossOkRes.status, 200);
  assert.equal(sha256Hex(Buffer.from(await crossOkRes.arrayBuffer())), sha256Hex(mp3OkBuf));

  // 2. Modified origin on development propagates 409 ORIGIN_FILE_MODIFIED through training (and propagates has_thumb: true when source has live thumb)
  await fs.writeFile(mp3ModPath, Buffer.from("MODIFIED-CONTENT-DIFFERENT-LENGTH"));
  const crossModRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${modAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(crossModRes.status, 409);
  assert.equal(crossModRes.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(crossModRes.json.source_machine, "development");

  const tamperedCrossImg = Buffer.from(VALID_PNG_1X1);
  tamperedCrossImg[tamperedCrossImg.length - 1] ^= 0x55;
  await fs.writeFile(imgModPath, tamperedCrossImg);
  assert.equal((await fs.readdir(trainGw.chatThumbsRoot)).length, 0);
  const crossImgModRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${imgModAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(crossImgModRes.status, 409);
  assert.equal(crossImgModRes.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(crossImgModRes.json.source_machine, "development");
  assert.equal(crossImgModRes.json.has_thumb, true);
  assert.equal(crossImgModRes.json.thumb_url, `/api/v1/files/${imgModAtt.file_id}?variant=thumb`);

  // 3. Deleted origin on development propagates 404 ORIGIN_FILE_MISSING through training
  await fs.unlink(mp3MissPath);
  const crossMissRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${missAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(crossMissRes.status, 404);
  assert.equal(crossMissRes.json.error_code, "ORIGIN_FILE_MISSING");
  assert.equal(crossMissRes.json.source_machine, "development");

  // 4. Cloud RPC fallback path (when LAN unreachable) also propagates ORIGIN_FILE_MODIFIED / ORIGIN_FILE_MISSING
  trainGw.peerSync.ingestDevicePresence({
    device_id: "dev_development",
    machine_id: "development",
    peer_id: "P_dev_catlink_bridge",
    display_name: "开发机",
    online: true,
    lan_ips: [],
    lan_tls_port: 0,
    lan_cert_sha256: "",
    updated_at_ms: Date.now() + 1000,
  });
  trainGw.peerSync.callPeerRpc = async (targetMachine, reqSpec) => {
    assert.equal(targetMachine, "development");
    return await devGw.dispatchInternal({
      method: reqSpec.method,
      path: reqSpec.path,
      query: reqSpec.query ?? {},
      body: reqSpec.body ?? null,
      authToken,
      context: { source: "remote_rpc", callerPeerId: "P_train_catlink_bridge" },
    });
  };
  const rpcModRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${modAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(rpcModRes.status, 409);
  assert.equal(rpcModRes.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(rpcModRes.json.source_machine, "development");

  const rpcMissRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${missAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(rpcMissRes.status, 404);
  assert.equal(rpcMissRes.json.error_code, "ORIGIN_FILE_MISSING");
  assert.equal(rpcMissRes.json.source_machine, "development");

  const rpcImgModRes = await httpJson(
    `${trainGw.baseUrl}/api/v1/files/${imgModAtt.file_id}?source_machine=development`,
    { token: authToken }
  );
  assert.equal(rpcImgModRes.status, 409);
  assert.equal(rpcImgModRes.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(rpcImgModRes.json.source_machine, "development");
  assert.equal(rpcImgModRes.json.has_thumb, true);
  assert.equal(rpcImgModRes.json.thumb_url, `/api/v1/files/${imgModAtt.file_id}?variant=thumb`);
});

test("v3.1.13 lockscreen rescue mode honestly disables origin_rehydrate_v1 and selective_clear_uploads_v1", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-rescue-"));
  const { pool, ringStore } = makeRealPool({ dbPath: ":memory:", peerId: "P_dev_catlink_bridge_prelogon" });
  const authToken = "catlink-rescue-token-v3113";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
    lockscreenRescue: true,
    prelogonInstanceId: "rescue-test-v3113",
  });
  await gw.start();
  t.after(async () => {
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  const boot = await httpJson(`${gw.baseUrl}/api/v1/bootstrap`, { token: authToken });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.data.bridge_version, "3.1.13");
  assert.equal(boot.json.data.capabilities.origin_rehydrate_v1, false);
  assert.equal(boot.json.data.capabilities.selective_clear_uploads_v1, false);
});

test("v3.1.13 deep security guards: ADS/root-relative paths, ancestor junction redirect, allowedStagedRoots, diagnosticsRoot/cleanup skip, sanitized write error", async (t) => {
  // 1. Path validator unit assertions (Windows ADS without drive letter & root-relative paths)
  if (process.platform === "win32") {
    assert.equal(isUncOrDevicePath("\\foo::$DATA"), true);
    assert.equal(isUncOrDevicePath("C:\\dir\\file.txt:ads"), true);
    assert.equal(isCleanLocalAbsolutePath("\\windows\\system32\\cmd.exe"), false);
    assert.equal(isCleanLocalAbsolutePath("C:relative\\file.txt"), false);
    assert.equal(isCleanLocalAbsolutePath("C:\\Users\\Alice\\song.mp3"), true);
  }
  assert.equal(isCleanLocalAbsolutePath("\\\\server\\share\\file.mp3"), false);
  assert.equal(isCleanLocalAbsolutePath("relative/file.mp3"), false);

  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-sec-"));
  const allowedDir = path.join(rootDir, "allowed");
  const outsideDir = path.join(rootDir, "outside");
  const diagDir = path.join(rootDir, "diagnostics");
  const targetDirA = path.join(allowedDir, "real-folder-a");
  const targetDirB = path.join(allowedDir, "real-folder-b");
  const junctionDir = path.join(allowedDir, "movable-folder");
  await fs.mkdir(targetDirA, { recursive: true });
  await fs.mkdir(targetDirB, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(diagDir, { recursive: true });

  const trackBuf = Buffer.from("ID3-junction-security-test-payload-001");
  const trackSha = sha256Hex(trackBuf);
  const trackInA = path.join(targetDirA, "song.mp3");
  const trackInB = path.join(targetDirB, "song.mp3");
  await fs.writeFile(trackInA, trackBuf);
  await fs.writeFile(trackInB, trackBuf);

  const outsideFile = path.join(outsideDir, "outside.mp3");
  const outsideBuf = Buffer.from("ID3-outside-allowed-root-payload");
  await fs.writeFile(outsideFile, outsideBuf);

  const diagFile = path.join(diagDir, "diag.log");
  const diagBuf = Buffer.from("diag-payload-inside-managed-root");
  await fs.writeFile(diagFile, diagBuf);

  const cleanupPerItemFile = path.join(allowedDir, "cleanup_item.mp3");
  const cleanupTopFile = path.join(allowedDir, "cleanup_top.mp3");
  const cleanBuf = Buffer.from("ID3-cleanup-after-accepted-payload");
  await fs.writeFile(cleanupPerItemFile, cleanBuf);
  await fs.writeFile(cleanupTopFile, cleanBuf);

  const errOriginFile = path.join(allowedDir, "rename_err_test.mp3");
  const errOriginBuf = Buffer.from("ID3-rename-error-sanitization-payload");
  await fs.writeFile(errOriginFile, errOriginBuf);

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "sec.sqlite") });
  const authToken = "catlink-sec-token-v3113-delta";
  const internalToken = "catlink-internal-sec-token-v3113-delta";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
    uploadRoot: path.join(rootDir, "uploads"),
    transferRoot: path.join(rootDir, "transfer"),
    chatThumbsRoot: path.join(rootDir, "thumbs"),
    bundleCacheRoot: path.join(rootDir, "bundles"),
    diagnosticsRoot: diagDir,
    allowedStagedRoots: [allowedDir, diagDir],
    tempOriginRoots: [path.join(rootDir, "fake-temp")],
  });
  await gw.start();
  t.after(async () => {
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // 2. Managed diagnosticsRoot & per-attachment cleanup_after_accepted MUST skip file_origin_refs
  const outSkip1 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_sec_skip_1",
      delivery_id: "del_sec_skip_1",
      text: "skip checks 1",
      attachments: [
        { name: "diag.log", bytes: diagBuf.length, sha256: sha256Hex(diagBuf), staged_path: diagFile, mime_type: "text/plain" },
        { name: "cleanup_item.mp3", bytes: cleanBuf.length, sha256: sha256Hex(cleanBuf), staged_path: cleanupPerItemFile, mime_type: "audio/mpeg", cleanup_after_accepted: true },
        { name: "rename_err_test.mp3", bytes: errOriginBuf.length, sha256: sha256Hex(errOriginBuf), staged_path: errOriginFile, mime_type: "audio/mpeg" },
      ],
    },
  });
  assert.equal(outSkip1.status, 200, outSkip1.text);
  const [diagAtt, cleanItemAtt, errAtt] = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0].payload.meta.attachments;
  assert.equal(ringStore.getFileOriginRef(diagAtt.file_id), null, "diagnosticsRoot file must not be indexed in file_origin_refs");
  assert.equal(ringStore.getFileOriginRef(cleanItemAtt.file_id), null, "per-item cleanup_after_accepted must skip file_origin_refs");
  assert.ok(ringStore.getFileOriginRef(errAtt.file_id));

  // 3. Top-level cleanup_after_accepted: true MUST propagate and skip file_origin_refs
  const outSkip2 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_sec_skip_2",
      delivery_id: "del_sec_skip_2",
      text: "skip checks 2",
      cleanup_after_accepted: true,
      attachments: [
        { name: "cleanup_top.mp3", bytes: cleanBuf.length, sha256: sha256Hex(cleanBuf), staged_path: cleanupTopFile, mime_type: "audio/mpeg" },
      ],
    },
  });
  assert.equal(outSkip2.status, 200, outSkip2.text);
  const cleanTopAtt = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 1 })[0].payload.meta.attachments[0];
  assert.equal(ringStore.getFileOriginRef(cleanTopAtt.file_id), null, "top-level cleanup_after_accepted must skip file_origin_refs");

  // 4. Ancestor directory Junction/symlink redirection MUST be rejected with 403 ORIGIN_FILE_FORBIDDEN
  await fs.symlink(targetDirB, junctionDir, process.platform === "win32" ? "junction" : "dir");
  const junctionFilePath = path.join(junctionDir, "song.mp3");
  ringStore.upsertFileOriginRef({
    file_id: "f_junction_attack_01",
    origin_path: junctionFilePath,
    name: "song.mp3",
    mime_type: "audio/mpeg",
    bytes: trackBuf.length,
    sha256: trackSha,
    created_at_ms: Date.now(),
  });
  const juncRes = await httpJson(`${gw.baseUrl}/api/v1/files/f_junction_attack_01`, { token: authToken });
  assert.equal(juncRes.status, 403);
  assert.equal(juncRes.json.error_code, "ORIGIN_FILE_FORBIDDEN");
  assert.equal(juncRes.text.includes("movable-folder"), false);
  assert.equal(juncRes.text.includes("real-folder-b"), false);

  // 5. allowedStagedRoots boundary enforcement on tampered DB row -> 403 ORIGIN_FILE_FORBIDDEN
  ringStore.upsertFileOriginRef({
    file_id: "f_outside_root_01",
    origin_path: outsideFile,
    name: "outside.mp3",
    mime_type: "audio/mpeg",
    bytes: outsideBuf.length,
    sha256: sha256Hex(outsideBuf),
    created_at_ms: Date.now(),
  });
  const outRootRes = await httpJson(`${gw.baseUrl}/api/v1/files/f_outside_root_01`, { token: authToken });
  assert.equal(outRootRes.status, 403);
  assert.equal(outRootRes.json.error_code, "ORIGIN_FILE_FORBIDDEN");
  assert.equal(outRootRes.text.includes("outside.mp3"), false);

  // 6. Tampered DB row with ADS / root-relative path -> 403 ORIGIN_FILE_FORBIDDEN
  ringStore.upsertFileOriginRef({
    file_id: "f_ads_attack_0001",
    origin_path: "\\evil_ads::$DATA",
    name: "ads.txt",
    mime_type: "text/plain",
    bytes: 12,
    sha256: "a".repeat(64),
    created_at_ms: Date.now(),
  });
  const adsRes = await httpJson(`${gw.baseUrl}/api/v1/files/f_ads_attack_0001`, { token: authToken });
  assert.equal(adsRes.status, 403);
  assert.equal(adsRes.json.error_code, "ORIGIN_FILE_FORBIDDEN");
  assert.equal(adsRes.text.includes("evil_ads"), false);

  // 7. Write/rename failure during Phase 2 commit returns sanitized 500 ORIGIN_REHYDRATE_FAILED without leaking host paths or leaving .rehyd.tmp.
  await waitClearAllUploads(gw.baseUrl, authToken, 1);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);
  const origFsRename = fs.rename;
  fs.rename = async function patchedRename(src, dst) {
    if (String(src).includes(".rehyd.tmp.")) {
      const e = new Error(`EPERM: operation not permitted, rename '${src}' -> '${dst}'`);
      e.code = "EPERM";
      throw e;
    }
    return await origFsRename.call(this, src, dst);
  };
  let renameFailRes;
  try {
    renameFailRes = await httpJson(`${gw.baseUrl}/api/v1/files/${errAtt.file_id}`, { token: authToken });
  } finally {
    fs.rename = origFsRename;
  }
  assert.equal(renameFailRes.status, 500);
  assert.equal(renameFailRes.json.error_code, "ORIGIN_REHYDRATE_FAILED");
  assert.equal(renameFailRes.text.includes(rootDir), false, "Must NEVER leak host temp/upload root path");
  assert.equal(renameFailRes.text.includes("rehyd.tmp"), false, "Must NEVER leak internal temp filename");
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0, "Failed commit must clean up .rehyd.tmp. file");
});

test("v3.1.13 real 5G CatLinkRpcResponder <-> CatLinkRpcClient end-to-end selective clear-cache and origin rehydrate export-bundle", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3113-5grpc-"));
  const originDir = path.join(rootDir, "host-docs");
  await fs.mkdir(originDir, { recursive: true });
  const audioBuf = Buffer.from("ID3-5g-rpc-rehydrate-track-payload-abcdef0123456789");
  const audioPath = path.join(originDir, "5g_track.mp3");
  await fs.writeFile(audioPath, audioBuf);

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "rpc.sqlite") });
  const authToken = "catlink-5g-rpc-token-v3113";
  const internalToken = "catlink-internal-5g-rpc-token-v3113";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
    uploadRoot: path.join(rootDir, "uploads"),
    transferRoot: path.join(rootDir, "transfer"),
    chatThumbsRoot: path.join(rootDir, "thumbs"),
    bundleCacheRoot: path.join(rootDir, "bundles"),
    tempOriginRoots: [path.join(rootDir, "fake-temp")],
  });
  await gw.start();

  const responder = new CatLinkRpcResponder({
    pool,
    gateway: gw,
    authToken,
    rpcEntities: [CATLINK_RPC_ENTITY, `${CATLINK_RPC_ENTITY}:development`],
  });
  responder.start();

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

  const origPoolSend = pool.sendMessage.bind(pool);
  pool.sendMessage = async (opts) => {
    if (opts.payload?.op === "catlink_rpc_reply") {
      const env = {
        msg_id: opts.msgId || `env_${crypto.randomBytes(6).toString("hex")}`,
        target_entity: opts.targetEntity,
        from_machine: pool.machineId,
        from_peer: pool.peerId,
        created_at_ms: Date.now(),
        payload: opts.payload ?? {},
      };
      queueMicrotask(() => mobilePool.emit("message", env));
      return { msg_id: env.msg_id, envelope: env };
    }
    return await origPoolSend(opts);
  };

  const rpcClient = new CatLinkRpcClient({
    pool: mobilePool,
    authToken,
    rpcEntity: CATLINK_RPC_ENTITY,
    replyEntity: CATLINK_OWNER_ENTITY,
  });
  rpcClient.start();

  t.after(async () => {
    rpcClient.stop();
    responder.stop();
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // Ingest 1 MP3 via owner-outbound + 1 old PNG via HTTP upload
  const outRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "cm_5grpc_1",
      delivery_id: "del_5grpc_1",
      text: "5G RPC 测试附件",
      attachments: [
        { name: "5g_track.mp3", bytes: audioBuf.length, sha256: sha256Hex(audioBuf), staged_path: audioPath, mime_type: "audio/mpeg" },
      ],
    },
  });
  assert.equal(outRes.status, 200);
  const mp3Att = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0].payload.meta.attachments[0];

  const imgUpload = await fetch(`${gw.baseUrl}/api/v1/files/upload?filename=old_5g.png&scope=upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "image/png" },
    body: VALID_PNG_1X1,
  });
  assert.equal(imgUpload.status, 200);

  // 1. 5G RPC negative: invalid min_age_ms returns 400 INVALID_PARAMS over CatLinkRpc wire
  const rpcBad = await rpcClient.request({
    method: "POST",
    path: "/api/v1/storage/clear-cache",
    body: { clear_uploads_mode: "older_images", min_age_ms: "1e3" },
    timeoutMs: 10_000,
  });
  assert.equal(rpcBad.status, 400);
  assert.equal(rpcBad.body.error_code, "INVALID_PARAMS");

  // 2. 5G RPC positive: older_images with min_age_ms=0 deletes PNG, keeps MP3
  const rpcOlder = await rpcClient.request({
    method: "POST",
    path: "/api/v1/storage/clear-cache",
    body: { clear_uploads_mode: "older_images", min_age_ms: 0 },
    timeoutMs: 10_000,
  });
  assert.equal(rpcOlder.status, 200);
  assert.equal(rpcOlder.body.data.clear_uploads_mode, "older_images");
  assert.equal(rpcOlder.body.data.cleared_upload_items, 1);
  assert.equal(rpcOlder.body.data.kept_upload_items, 1);

  // 3. 5G RPC clear all_uploads, then 5G RPC export-bundle triggers origin rehydration seamlessly
  const rpcAll = await rpcClient.request({
    method: "POST",
    path: "/api/v1/storage/clear-cache",
    body: { clear_uploads_mode: "all_uploads" },
    timeoutMs: 10_000,
  });
  assert.equal(rpcAll.status, 200);
  assert.equal(rpcAll.body.data.cleared_upload_items, 1);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);

  const rpcExport = await rpcClient.request({
    method: "POST",
    path: `/api/v1/files/${mp3Att.file_id}/export-bundle`,
    body: { direct_only: true },
    timeoutMs: 10_000,
  });
  assert.equal(rpcExport.status, 200);
  assert.equal(rpcExport.body.data.mode, "inline");
  assert.equal(rpcExport.body.data.rehydrated, true);
  assert.equal(rpcExport.body.data.plain_sha256, sha256Hex(audioBuf));
});
