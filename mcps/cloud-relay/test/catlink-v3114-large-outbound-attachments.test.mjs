import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  decryptCbinV1ToFile,
  generateSelfSignedCert,
} from "../src/index.mjs";
import { CATLINK_BRIDGE_VERSION } from "../src/gateway/routes-social.mjs";
import {
  OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES,
  OWNER_OUTBOUND_MAX_ATTACHMENTS,
  OWNER_OUTBOUND_MAX_FILE_BYTES,
  OWNER_OUTBOUND_MAX_TOTAL_BYTES,
} from "../src/gateway/media-store.mjs";

const CLUSTER_SECRET = "v3114-test-cluster-secret-0123456789abcdef";

const VALID_PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002010100e893f80b0000000049454e44ae426082",
  "hex"
);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeRealPool({ dbPath, machineId = "development", peerId = "P_dev_catlink_bridge" }) {
  const ringStore = new RelayRingStore({ dbPath });
  const pool = new CloudRelayPool({
    peerId,
    machineId,
    clusterSecret: CLUSTER_SECRET,
    nodes: [],
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, `${CATLINK_RPC_ENTITY}:${machineId}`],
    autoRangeSync: false,
  });
  return { pool, ringStore };
}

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

async function writeDeterministicLargeFile(filePath, sizeBytes) {
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < chunk.length; i += 4) {
    chunk.writeUInt32BE((i * 2654435761) >>> 0, i);
  }
  const fh = await fs.open(filePath, "w");
  const fullHash = crypto.createHash("sha256");
  const headHash = crypto.createHash("sha256");
  let headLeft = Math.min(64 * 1024, sizeBytes);
  let firstByte = 0;
  let written = 0;
  try {
    let idx = 0;
    while (written < sizeBytes) {
      const len = Math.min(chunk.length, sizeBytes - written);
      chunk[0] = (0x42 + idx) & 0xff;
      const slice = len === chunk.length ? chunk : chunk.subarray(0, len);
      if (written === 0) firstByte = slice[0];
      await fh.write(slice, 0, len, written);
      fullHash.update(slice);
      if (headLeft > 0) {
        const take = Math.min(headLeft, len);
        headHash.update(take === len ? slice : slice.subarray(0, take));
        headLeft -= take;
      }
      written += len;
      idx += 1;
    }
  } finally {
    await fh.close();
  }
  return {
    bytes: written,
    sha256: fullHash.digest("hex"),
    headSha256: headHash.digest("hex"),
    firstByte,
  };
}

test("v3.1.14 bootstrap 30 caps, owner_outbound_limits, lockscreen rescue disable & v3.1.13 head_sha256 SQLite migration", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3114-boot-"));
  const dbPath = path.join(rootDir, "legacy-v3113.sqlite");
  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // Seed legacy v3.1.13 file_origin_refs table WITHOUT head_sha256 column
  {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE file_origin_refs (
        file_id TEXT PRIMARY KEY,
        origin_path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        last_rehydrated_at_ms INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO file_origin_refs (file_id, origin_path, name, mime_type, bytes, sha256, created_at_ms, last_rehydrated_at_ms)
      VALUES ('f_legacy_origin_001', 'C:\\legacy\\song.mp3', 'song.mp3', 'audio/mpeg', 1234, '${"a".repeat(64)}', 1700000000000, 0);
    `);
    legacyDb.close();
  }

  const { pool, ringStore } = makeRealPool({ dbPath });
  const authToken = "catlink-v3114-boot-token-012345";
  const gw = new LocalAppGateway({
    pool,
    authToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "work"),
  });
  await gw.start();
  t.after(async () => {
    await gw.close();
    await pool.close().catch(() => {});
    ringStore.close();
  });

  const legacyRow = ringStore.getFileOriginRef("f_legacy_origin_001");
  assert.ok(legacyRow);
  assert.equal(legacyRow.head_sha256, "");

  const boot = await httpJson(`${gw.baseUrl}/api/v1/bootstrap`, { token: authToken });
  assert.equal(boot.status, 200);
  assert.equal(CATLINK_BRIDGE_VERSION, "3.1.14");
  assert.equal(boot.json.data.bridge_version, "3.1.14");
  assert.equal(Object.keys(boot.json.data.capabilities).length, 30);
  assert.equal(boot.json.data.capabilities.large_outbound_attachments_v1, true);
  assert.deepEqual(boot.json.data.owner_outbound_limits, {
    max_attachments: OWNER_OUTBOUND_MAX_ATTACHMENTS,
    max_file_bytes: OWNER_OUTBOUND_MAX_FILE_BYTES,
    max_total_bytes: OWNER_OUTBOUND_MAX_TOTAL_BYTES,
    direct_origin_threshold_bytes: OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES,
  });

  // Lockscreen rescue disables large_outbound_attachments_v1 honestly
  const { pool: rPool, ringStore: rRing } = makeRealPool({ dbPath: ":memory:", peerId: "P_dev_rescue" });
  const rescueGw = new LocalAppGateway({
    pool: rPool,
    authToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: path.join(rootDir, "rescue-work"),
    lockscreenRescue: true,
    prelogonInstanceId: "rescue-v3114",
  });
  await rescueGw.start();
  t.after(async () => {
    await rescueGw.close();
    await rPool.close().catch(() => {});
    rRing.close();
  });
  const rBoot = await httpJson(`${rescueGw.baseUrl}/api/v1/bootstrap`, { token: authToken });
  assert.equal(rBoot.status, 200);
  assert.equal(rBoot.json.data.capabilities.large_outbound_attachments_v1, false);
});

test("v3.1.14 owner-outbound limits (<=32 items, <=8GiB total), 32-item concurrent ordered pack skips cloud uploadBundle & atomic rollback", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3114-32att-"));
  const originDir = path.join(rootDir, "bundle-files");
  await fs.mkdir(originDir, { recursive: true });

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "ring.sqlite") });
  const authToken = "catlink-v3114-32-token-012345";
  const internalToken = "catlink-internal-v3114-32-0123456789";

  let cloudBundleUploads = 0;
  pool.getAuthenticatedNodeIds = () => ["aliyun-sh-1"];
  pool.uploadBundle = async (opts) => {
    cloudBundleUploads += 1;
    return {
      bundle_id: `bnd_${cloudBundleUploads}`,
      bundle_sha256: "b".repeat(64),
      total_bytes: 1234,
      node_id: "aliyun-sh-1",
      entries: opts.files.map((f) => ({ name: f.name })),
    };
  };
  pool.sendMessage = async (opts) => {
    const saved = pool.storeLocalMessage({
      targetEntity: opts.targetEntity,
      logicalEntity: opts.logicalEntity,
      payload: opts.payload,
      originKind: opts.originKind,
      dedupeKey: opts.dedupeKey,
      msgId: opts.msgId,
      fromMachine: pool.machineId,
      createdAtMs: Date.now(),
    });
    return { msg_id: saved.msg_id, local_cursor_seq: saved.local_cursor_seq };
  };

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

  // 1. Non-array attachments -> 400
  const nonArr = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: { message_id: "m_bad_arr", delivery_id: "d_bad_arr", text: "bad", attachments: "nope" },
  });
  assert.equal(nonArr.status, 400);
  assert.equal(nonArr.json.error_code, "OWNER_OUTBOUND_INVALID");

  // 2. 33 attachments -> 413 ATTACHMENT_LIMIT_EXCEEDED
  const thirtyThree = Array.from({ length: 33 }, (_, i) => ({
    name: `f_${i}.txt`,
    bytes: 10,
    sha256: "a".repeat(64),
    staged_path: path.join(originDir, `f_${i}.txt`),
  }));
  const overCount = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: { message_id: "m_33", delivery_id: "d_33", text: "too many", attachments: thirtyThree },
  });
  assert.equal(overCount.status, 413);
  assert.equal(overCount.json.error_code, "ATTACHMENT_LIMIT_EXCEEDED");

  // 3. Declared total > 8 GiB -> 413 ATTACHMENT_TOTAL_TOO_LARGE before any disk I/O
  const threeGiB = 3 * 1024 * 1024 * 1024;
  const overTotal = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_9g",
      delivery_id: "d_9g",
      text: "too big total",
      attachments: [
        { name: "a.mp4", bytes: threeGiB, sha256: "a".repeat(64), staged_path: path.join(originDir, "a.mp4") },
        { name: "b.mp4", bytes: threeGiB, sha256: "a".repeat(64), staged_path: path.join(originDir, "b.mp4") },
        { name: "c.mp4", bytes: threeGiB, sha256: "a".repeat(64), staged_path: path.join(originDir, "c.mp4") },
      ],
    },
  });
  assert.equal(overTotal.status, 413);
  assert.equal(overTotal.json.error_code, "ATTACHMENT_TOTAL_TOO_LARGE");

  // 4. Create 32 mixed files (PNGs + MP3s + PDFs) and deliver in one outbound message
  const files32 = [];
  for (let i = 0; i < 32; i += 1) {
    const isImg = i % 4 === 0;
    const name = isImg ? `img_${String(i).padStart(2, "0")}.png` : `track_${String(i).padStart(2, "0")}.mp3`;
    const buf = isImg ? VALID_PNG_1X1 : Buffer.from(`ID3-pack-item-${i}-${"x".repeat(64)}`);
    const p = path.join(originDir, name);
    await fs.writeFile(p, buf);
    files32.push({
      name,
      bytes: buf.length,
      sha256: sha256Hex(buf),
      staged_path: p,
      mime_type: isImg ? "image/png" : "audio/mpeg",
    });
  }

  const pack32Res = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_pack32",
      delivery_id: "d_pack32",
      text: "32 件大礼包测试",
      source: { host: "antigravity", machine_id: "development", conversation_id: "conv_2piano", title: "2Piano" },
      attachments: files32,
    },
  });
  assert.equal(pack32Res.status, 200, pack32Res.text);
  assert.equal(cloudBundleUploads, 0, ">4 attachments MUST skip monolithic cloud uploadBundle");

  const storedMsg = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0];
  const atts = storedMsg.payload.meta.attachments;
  assert.equal(atts.length, 32);
  // Strict original ordering preserved despite 4-way concurrency
  for (let i = 0; i < 32; i += 1) {
    assert.equal(atts[i].name, files32[i].name);
    if (i % 4 === 0) assert.equal(atts[i].has_thumb, true);
  }
  assert.equal(storedMsg.payload.bundle_ref, null);
  assert.ok(Buffer.byteLength(JSON.stringify(storedMsg.payload), "utf8") < 32 * 1024);

  // 5. Small pack (<=4 items & <=56 MiB) STILL pre-uploads bundle_ref
  const smallRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_small2",
      delivery_id: "d_small2",
      text: "2 件小礼包",
      attachments: files32.slice(0, 2),
    },
  });
  assert.equal(smallRes.status, 200);
  assert.equal(cloudBundleUploads, 1, "<=4 items & <=56 MiB keeps monolithic pre-upload bundle");

  // 6. Malformed attachment entries MUST fail fast (never silently dropped) & single >4 GiB returns unified 413 FILE_TOO_LARGE
  for (const badAtts of [[null], ["C:\\fake.mp4"], [[]]]) {
    const badEntry = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      token: internalToken,
      body: { message_id: `m_bad_${Math.random()}`, delivery_id: `d_bad_${Math.random()}`, text: "bad entry", attachments: badAtts },
    });
    assert.equal(badEntry.status, 400);
    assert.equal(badEntry.json.error_code, "OWNER_OUTBOUND_INVALID");
  }
  const negBytes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_neg_b",
      delivery_id: "d_neg_b",
      text: "neg bytes",
      attachments: [{ ...files32[0], bytes: -1 }],
    },
  });
  assert.equal(negBytes.status, 422);
  assert.equal(negBytes.json.error_code, "ATTACHMENT_VERIFY_FAILED");

  const over4g = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_over4g",
      delivery_id: "d_over4g",
      text: "single over 4 GiB",
      attachments: [{ ...files32[0], bytes: 4 * 1024 * 1024 * 1024 + 1 }],
    },
  });
  assert.equal(over4g.status, 413);
  assert.equal(over4g.json.error_code, "FILE_TOO_LARGE");

  // 7. Concurrent failure rollback: 6 items where item #4 has wrong sha256 -> zero orphan uploads, thumbs, or origin_refs
  const uploadsBefore = (await fs.readdir(gw.uploadRoot)).length;
  const thumbsBefore = (await fs.readdir(gw.chatThumbsRoot)).length;
  const refsBefore = ringStore.countFileOriginRefs();
  const brokenPack = files32.slice(0, 6).map((f, idx) => (idx === 4 ? { ...f, sha256: "0".repeat(64) } : f));
  const failRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_fail_conc",
      delivery_id: "d_fail_conc",
      text: "rollback concurrent",
      attachments: brokenPack,
    },
  });
  assert.equal(failRes.status, 422);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, uploadsBefore);
  assert.equal((await fs.readdir(gw.chatThumbsRoot)).length, thumbsBefore);
  assert.equal(ringStore.countFileOriginRefs(), refsBefore);
});

test("v3.1.14 real 66 MiB zero-copy origin_only outbound, 413 fast discovery, 1-byte fast CBIN probe, tamper guards & ranged/GET rehydrate", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3114-66m-"));
  const originDir = path.join(rootDir, "piano-exports");
  const cloudBundlesDir = path.join(rootDir, "mock-cloud-cbin");
  await fs.mkdir(originDir, { recursive: true });
  await fs.mkdir(cloudBundlesDir, { recursive: true });

  const bigMp4Path = path.join(originDir, "concert_60fps.mp4");
  const bigSize = 66 * 1024 * 1024; // Real 66 MiB (> 64 MiB regular cutoff!)
  const bigInfo = await writeDeterministicLargeFile(bigMp4Path, bigSize);

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "ring66.sqlite") });
  const authToken = "catlink-v3114-66m-token-012345";
  const internalToken = "catlink-internal-v3114-66m-01234567";

  const uploadedCloudBundles = new Map();
  let outboundMonolithicCalls = 0;
  pool.getAuthenticatedNodeIds = () => ["aliyun-sh-1"];
  pool.uploadBundle = async (opts) => {
    if (Array.isArray(opts.files)) {
      outboundMonolithicCalls += 1;
    }
    const savedPath = path.join(cloudBundlesDir, `${opts.bundleId}.cbin`);
    if (opts.bundlePath) {
      await fs.copyFile(opts.bundlePath, savedPath);
    }
    uploadedCloudBundles.set(opts.bundleId, { path: savedPath, sha256: opts.bundleSha256, bytes: opts.totalBytes });
    return {
      bundle_id: opts.bundleId,
      node_id: "aliyun-sh-1",
      total_bytes: opts.totalBytes,
      bundle_sha256: opts.bundleSha256,
    };
  };
  pool.sendMessage = async (opts) => {
    const saved = pool.storeLocalMessage({
      targetEntity: opts.targetEntity,
      logicalEntity: opts.logicalEntity,
      payload: opts.payload,
      originKind: opts.originKind,
      dedupeKey: opts.dedupeKey,
      msgId: opts.msgId,
      fromMachine: pool.machineId,
      createdAtMs: Date.now(),
    });
    return { msg_id: saved.msg_id, local_cursor_seq: saved.local_cursor_seq };
  };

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

  // 1. Outbound 66 MiB persistent host file -> ZERO copy to uploads/, ZERO monolithic cloud upload, indexed with head_sha256!
  const outRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_66m",
      delivery_id: "d_66m",
      text: "66 MiB 60fps MP4 成品",
      source: { host: "antigravity", machine_id: "development", conversation_id: "conv_2piano", title: "2Piano" },
      attachments: [
        {
          name: "concert_60fps.mp4",
          bytes: bigInfo.bytes,
          sha256: bigInfo.sha256,
          staged_path: bigMp4Path,
          mime_type: "video/mp4",
        },
      ],
    },
  });
  assert.equal(outRes.status, 200, outRes.text);
  assert.equal(outboundMonolithicCalls, 0, "Oversized origin_only outbound MUST skip monolithic uploadBundle");
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0, "Zero-copy origin_only MUST NOT duplicate 66 MiB into uploads/");

  const mp4Att = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0].payload.meta.attachments[0];
  assert.equal(mp4Att.bytes, bigSize);
  const originRef = ringStore.getFileOriginRef(mp4Att.file_id);
  assert.ok(originRef);
  assert.equal(originRef.sha256, bigInfo.sha256);
  assert.equal(originRef.head_sha256, bigInfo.headSha256);

  // 2. Fast path B: 1-byte Android 5G player probe (range_offset=0, range_length=1) responds immediately with probe_fast_path=true
  //    and valid encrypted 1-byte CBIN-V1 bundle matching byte 0!
  const probe1b = await httpJson(`${gw.baseUrl}/api/v1/files/${mp4Att.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { range_offset: 0, range_length: 1, direct_only: true },
  });
  assert.equal(probe1b.status, 200, probe1b.text);
  assert.equal(probe1b.json.data.probe_fast_path, true);
  assert.equal(probe1b.json.data.is_partial, true);
  assert.equal(probe1b.json.data.range_offset, 0);
  assert.equal(probe1b.json.data.range_length, 1);
  assert.equal(probe1b.json.data.file_total_bytes, bigSize);
  assert.equal(probe1b.json.data.file_sha256, bigInfo.sha256);
  assert.equal(probe1b.json.data.has_more, true);

  const cbin1bEntry = uploadedCloudBundles.get(probe1b.json.data.bundle_id);
  assert.ok(cbin1bEntry);
  const dec1bPath = path.join(rootDir, "dec_1b.bin");
  await decryptCbinV1ToFile({
    inputPath: cbin1bEntry.path,
    outputPath: dec1bPath,
    key32: pool.deriveEntityKey(CATLINK_OWNER_ENTITY),
    bundleId: probe1b.json.data.bundle_id,
    expectedPlainSha256: probe1b.json.data.plain_sha256,
  });
  const dec1bBuf = await fs.readFile(dec1bPath);
  assert.equal(dec1bBuf.length, 1);
  assert.equal(dec1bBuf[0], bigInfo.firstByte);

  // 3. Subsequent 8 MiB slice seamlessly uses/joins background single-flight full-SHA-256 rehydration and serves exact 8 MiB slice
  const sliceLen = 8 * 1024 * 1024;
  const sliceRes = await httpJson(`${gw.baseUrl}/api/v1/files/${mp4Att.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { range_offset: 0, range_length: sliceLen, direct_only: true },
  });
  assert.equal(sliceRes.status, 200, sliceRes.text);
  assert.equal(sliceRes.json.data.range_length, sliceLen);
  assert.equal(sliceRes.json.data.file_total_bytes, bigSize);
  assert.equal(sliceRes.json.data.file_sha256, bigInfo.sha256);
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 1, "Full rehydration should now populate uploads/ oversized bucket");

  // 4. Clear uploads/, test Fast path A: un-ranged discovery returns 413 FILE_TOO_LARGE_USE_RANGE immediately
  const clr1 = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "all_uploads" },
  });
  assert.equal(clr1.status, 200);
  const unRanged = await httpJson(`${gw.baseUrl}/api/v1/files/${mp4Att.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { direct_only: true },
  });
  assert.equal(unRanged.status, 413);
  assert.equal(unRanged.json.error_code, "FILE_TOO_LARGE_USE_RANGE");
  assert.equal(unRanged.json.file_total_bytes, bigSize);

  // Wait for background rehydration from un-ranged probe to settle (up to 10s), then clear cleanly before tamper tests
  for (let i = 0; i < 125; i += 1) {
    const files = await fs.readdir(gw.uploadRoot);
    if (files.length === 1 && !files[0].includes(".tmp.")) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "all_uploads" },
  });
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);

  // 5. Security tamper guard 1: flip byte 0 (same 66 MiB length!) -> 1-byte probe MUST reject 409 ORIGIN_FILE_MODIFIED
  {
    const fh = await fs.open(bigMp4Path, "r+");
    try {
      await fh.write(Buffer.from([bigInfo.firstByte ^ 0xff]), 0, 1, 0);
    } finally {
      await fh.close();
    }
  }
  const tamperedProbe = await httpJson(`${gw.baseUrl}/api/v1/files/${mp4Att.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { range_offset: 0, range_length: 1, direct_only: true },
  });
  assert.equal(tamperedProbe.status, 409);
  assert.equal(tamperedProbe.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal(tamperedProbe.text.includes("concert_60fps.mp4"), false);

  // 6. Security tamper guard 2: restore byte 0, flip LAST byte (head_sha256 still matches!) -> 8 MiB slice MUST reject 409 via full SHA-256
  {
    const fh = await fs.open(bigMp4Path, "r+");
    try {
      await fh.write(Buffer.from([bigInfo.firstByte]), 0, 1, 0);
      const last = Buffer.alloc(1);
      await fh.read(last, 0, 1, bigSize - 1);
      await fh.write(Buffer.from([last[0] ^ 0xff]), 0, 1, bigSize - 1);
    } finally {
      await fh.close();
    }
  }
  const tamperedSlice = await httpJson(`${gw.baseUrl}/api/v1/files/${mp4Att.file_id}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { range_offset: 0, range_length: 1024 * 1024, direct_only: true },
  });
  assert.equal(tamperedSlice.status, 409);
  assert.equal(tamperedSlice.json.error_code, "ORIGIN_FILE_MODIFIED");
  assert.equal((await fs.readdir(gw.uploadRoot)).length, 0);
});

test("v3.1.14 oversized ephemeral/cleanup_after_accepted files MUST cache into uploads/ instead of zero-copy origin_only, and cross-machine LAN pulls origin_only cleanly", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3114-ephem-"));
  const originDir = path.join(rootDir, "host-files");
  const fakeTempDir = path.join(rootDir, "fake-temp");
  await fs.mkdir(originDir, { recursive: true });
  await fs.mkdir(fakeTempDir, { recursive: true });

  const bufClean = crypto.randomBytes(180 * 1024);
  const cleanPath = path.join(originDir, "cleanup_big.wav");
  await fs.writeFile(cleanPath, bufClean);

  const bufTemp = crypto.randomBytes(180 * 1024);
  const tempPath = path.join(fakeTempDir, "temp_big.wav");
  await fs.writeFile(tempPath, bufTemp);

  const bufPersist = crypto.randomBytes(180 * 1024);
  const persistPath = path.join(originDir, "persist_big.wav");
  await fs.writeFile(persistPath, bufPersist);

  const authToken = "catlink-v3114-ephem-token-01234";
  const internalToken = "catlink-internal-v3114-ephem-0123456";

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
    tempOriginRoots: [fakeTempDir],
    directOriginThresholdBytes: 128 * 1024, // 128 KiB test threshold to exercise exact >threshold branch without 65 MiB copies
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

  // 1. Top-level cleanup_after_accepted: true -> MUST cache into uploads/ and skip file_origin_refs
  const cleanRes = await httpJson(`${devGw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_clean_big",
      delivery_id: "d_clean_big",
      text: "cleanup big",
      cleanup_after_accepted: true,
      attachments: [
        { name: "cleanup_big.wav", bytes: bufClean.length, sha256: sha256Hex(bufClean), staged_path: cleanPath, mime_type: "audio/wav" },
      ],
    },
  });
  assert.equal(cleanRes.status, 200);
  const cleanAtt = devPool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5 })[0].payload.meta.attachments[0];
  assert.equal(devRing.getFileOriginRef(cleanAtt.file_id), null);
  assert.ok(devRing.getUploadCacheEntry(cleanAtt.file_id));

  // Delete source file (simulating communication-core cleanup_after_accepted) -> download STILL returns 200 from uploads/!
  await fs.unlink(cleanPath);
  const cleanGet = await fetch(`${devGw.baseUrl}/api/v1/files/${cleanAtt.file_id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(cleanGet.status, 200);
  assert.equal(sha256Hex(Buffer.from(await cleanGet.arrayBuffer())), sha256Hex(bufClean));

  // 2. Temp-dir >threshold file -> MUST also cache into uploads/ and skip file_origin_refs;
  //    Persistent >threshold file -> MUST go zero-copy origin_only (NOT in uploads/, YES in file_origin_refs)
  const mixedRes = await httpJson(`${devGw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_mix_big",
      delivery_id: "d_mix_big",
      text: "temp + persist big",
      attachments: [
        { name: "temp_big.wav", bytes: bufTemp.length, sha256: sha256Hex(bufTemp), staged_path: tempPath, mime_type: "audio/wav" },
        { name: "persist_big.wav", bytes: bufPersist.length, sha256: sha256Hex(bufPersist), staged_path: persistPath, mime_type: "audio/wav" },
      ],
    },
  });
  assert.equal(mixedRes.status, 200);
  const [tempAtt, persistAtt] = devPool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 5, order: "desc" })[0].payload.meta.attachments;
  assert.equal(devRing.getFileOriginRef(tempAtt.file_id), null);
  assert.ok(devRing.getUploadCacheEntry(tempAtt.file_id));
  assert.ok(devRing.getFileOriginRef(persistAtt.file_id));
  assert.equal(devRing.getUploadCacheEntry(persistAtt.file_id), null, "Persistent >threshold file must be origin_only (not copied to uploads/)");

  // 3. Cross-machine LAN TLS fetch from training pulls development's origin_only file transparently!
  const crossRes = await fetch(`${trainGw.baseUrl}/api/v1/files/${persistAtt.file_id}?source_machine=development`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(crossRes.status, 200);
  assert.equal(sha256Hex(Buffer.from(await crossRes.arrayBuffer())), sha256Hex(bufPersist));
});

test("v3.1.14 adversarial hardening: 24h unique-copy LRU shield (virtual clock), source_kind=temp, 507 disk guard, origin_only mixed rollback, thumb broadcast, empty head_sha256 fallback & probe1b GC", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3114-hard-"));
  const workDir = path.join(rootDir, "work");
  const persistDir = path.join(rootDir, "persist");
  const cloudBundlesDir = path.join(rootDir, "cloud-cbin");
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(persistDir, { recursive: true });
  await fs.mkdir(cloudBundlesDir, { recursive: true });

  const { pool, ringStore } = makeRealPool({ dbPath: path.join(rootDir, "ring.sqlite") });
  const authToken = "catlink-v3114-hard-token-012345";
  const internalToken = "catlink-internal-v3114-hard-012345";
  pool.getAuthenticatedNodeIds = () => ["aliyun-sh-1"];
  const uploadedCloudBundles = new Map();
  pool.uploadBundle = async (opts) => {
    const bid = opts.bundleId ?? `b_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    const dest = path.join(cloudBundlesDir, `${bid}.cbin`);
    if (opts.bundlePath) {
      await fs.copyFile(opts.bundlePath, dest);
      uploadedCloudBundles.set(bid, dest);
      return { bundle_id: bid, node_id: "aliyun-sh-1", total_bytes: opts.totalBytes, bundle_sha256: opts.bundleSha256 };
    }
    return { bundle_id: bid, node_id: "aliyun-sh-1", total_bytes: 64, bundle_sha256: "a".repeat(64), entries: [] };
  };

  // Custom low threshold (64 KiB) + small upload cache budget (256 KiB) for deterministic unique-copy LRU & rollback tests
  const gw = new LocalAppGateway({
    pool,
    authToken,
    internalToken,
    bundleWorkDir: path.join(workDir, "work"),
    uploadRoot: path.join(workDir, "uploads"),
    transferRoot: path.join(workDir, "transfer"),
    chatThumbsRoot: path.join(workDir, "thumbs"),
    bundleCacheRoot: path.join(workDir, "cache"),
    maxUploadBytes: 256 * 1024,
    uploadCacheBudgetBytes: 256 * 1024,
    maxStagedAttachmentBytes: 2 * 1024 * 1024,
    directOriginThresholdBytes: 64 * 1024,
    skipTempOriginRefs: true,
    tempOriginRoots: [path.join(rootDir, "fake-temp")],
  });
  await gw.start({ port: 0, host: "127.0.0.1" });
  t.after(async () => {
    await gw.close();
    ringStore.close();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Bootstrap reflects custom configured maxStagedAttachmentBytes & directOriginThresholdBytes
  const boot = await httpJson(`${gw.baseUrl}/api/v1/bootstrap`, { token: authToken });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.data.owner_outbound_limits.max_file_bytes, 2 * 1024 * 1024);
  assert.equal(boot.json.data.owner_outbound_limits.direct_origin_threshold_bytes, 64 * 1024);

  // 2. Two cleanup_after_accepted=true unique copies (2 x 160 KiB = 320 KiB > 256 KiB budget!)
  //    Using virtual clock: MUST both survive LRU at +2h (within 24h shield), then evict cleanly at +25h!
  const realDateNow = Date.now;
  let fakeNow = realDateNow();
  Date.now = () => fakeNow;
  try {
    const u1Path = path.join(persistDir, "unique1.bin");
    const u2Path = path.join(persistDir, "unique2.bin");
    const u3Path = path.join(persistDir, "regular3.bin");
    const u1Buf = crypto.randomBytes(160 * 1024);
    const u2Buf = crypto.randomBytes(160 * 1024);
    const u3Buf = crypto.randomBytes(120 * 1024);
    await fs.writeFile(u1Path, u1Buf);
    await fs.writeFile(u2Path, u2Buf);
    await fs.writeFile(u3Path, u3Buf);

    const r1 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      token: internalToken,
      body: {
        message_id: "m_u1",
        delivery_id: "d_u1",
        text: "unique copy 1",
        cleanup_after_accepted: true,
        attachments: [{ name: "unique1.bin", bytes: u1Buf.length, sha256: sha256Hex(u1Buf), staged_path: u1Path }],
      },
    });
    assert.equal(r1.status, 200);
    await fs.unlink(u1Path); // Source deleted by communication-core after accepted!

    fakeNow += 2 * 60 * 60 * 1000; // +2 hours (still well inside 24h unique-copy shield)
    const r2 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      token: internalToken,
      body: {
        message_id: "m_u2",
        delivery_id: "d_u2",
        text: "unique copy 2",
        cleanup_after_accepted: true,
        attachments: [{ name: "unique2.bin", bytes: u2Buf.length, sha256: sha256Hex(u2Buf), staged_path: u2Path }],
      },
    });
    assert.equal(r2.status, 200);
    await fs.unlink(u2Path);

    const msgs = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 10, order: "desc" });
    const u2Fid = msgs[0].payload.meta.attachments[0].file_id;
    const u1Fid = msgs[1].payload.meta.attachments[0].file_id;
    assert.ok(ringStore.getUploadCacheEntry(u1Fid), "Unique copy 1 MUST survive LRU at +2h despite 320 KiB > 256 KiB budget");
    assert.ok(ringStore.getUploadCacheEntry(u2Fid), "Unique copy 2 MUST survive LRU at +2h");
    const getU1 = await fetch(`${gw.baseUrl}/api/v1/files/${u1Fid}`, { headers: { Authorization: `Bearer ${authToken}` } });
    assert.equal(getU1.status, 200);
    assert.equal(sha256Hex(Buffer.from(await getU1.arrayBuffer())), sha256Hex(u1Buf));

    // Advance virtual clock past 24h shield (+25h) and push a new file -> oldest unique copy is now eligible for LRU cleanup
    fakeNow += 25 * 60 * 60 * 1000;
    const r3 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      token: internalToken,
      body: {
        message_id: "m_u3",
        delivery_id: "d_u3",
        text: "after 24h",
        cleanup_after_accepted: true,
        attachments: [{ name: "regular3.bin", bytes: u3Buf.length, sha256: sha256Hex(u3Buf), staged_path: u3Path }],
      },
    });
    assert.equal(r3.status, 200);
    assert.equal(ringStore.getUploadCacheEntry(u1Fid), null, "Expired >24h unique copy should be evicted under LRU");
  } finally {
    Date.now = realDateNow;
  }

  // 3. source_kind="temp" outside %TEMP% MUST cache into uploads/ and skip file_origin_refs
  const srcTempPath = path.join(persistDir, "custom_temp.bin");
  const srcTempBuf = crypto.randomBytes(96 * 1024);
  await fs.writeFile(srcTempPath, srcTempBuf);
  const srcTempRes = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_srctemp",
      delivery_id: "d_srctemp",
      text: "source_kind temp",
      attachments: [
        { name: "custom_temp.bin", bytes: srcTempBuf.length, sha256: sha256Hex(srcTempBuf), staged_path: srcTempPath, source_kind: "temp" },
      ],
    },
  });
  assert.equal(srcTempRes.status, 200);
  const srcTempFid = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 1, order: "desc" })[0].payload.meta.attachments[0].file_id;
  assert.equal(ringStore.getFileOriginRef(srcTempFid), null);
  assert.ok(ringStore.getUploadCacheEntry(srcTempFid));

  // 4. Mixed concurrent rollback containing origin_only + cached + broken item -> rolls back origin_only ref too
  const origRollPath = path.join(persistDir, "orig_roll.mp4");
  const origRollBuf = crypto.randomBytes(96 * 1024);
  await fs.writeFile(origRollPath, origRollBuf);
  const refsBeforeMix = ringStore.countFileOriginRefs();
  const mixFail = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_mix_roll",
      delivery_id: "d_mix_roll",
      text: "mix rollback",
      attachments: [
        { name: "orig_roll.mp4", bytes: origRollBuf.length, sha256: sha256Hex(origRollBuf), staged_path: origRollPath, mime_type: "video/mp4" },
        { name: "bad.bin", bytes: origRollBuf.length, sha256: "f".repeat(64), staged_path: origRollPath },
      ],
    },
  });
  assert.equal(mixFail.status, 422);
  assert.equal(ringStore.countFileOriginRefs(), refsBeforeMix, "origin_only ref must be rolled back on sibling failure");

  // 5. Insufficient free disk space -> sanitized 507 INSUFFICIENT_STORAGE (no host path leak)
  const origStatfs = fs.statfs;
  fs.statfs = async () => ({ bavail: 1, bsize: 4096 });
  try {
    const noSpacePath = path.join(persistDir, "nospace.bin");
    const noSpaceBuf = crypto.randomBytes(8 * 1024);
    await fs.writeFile(noSpacePath, noSpaceBuf);
    const r507 = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
      method: "POST",
      token: internalToken,
      body: {
        message_id: "m_507",
        delivery_id: "d_507",
        text: "no disk",
        cleanup_after_accepted: true,
        attachments: [{ name: "nospace.bin", bytes: noSpaceBuf.length, sha256: sha256Hex(noSpaceBuf), staged_path: noSpacePath }],
      },
    });
    assert.equal(r507.status, 507);
    assert.equal(r507.json.error_code, "INSUFFICIENT_STORAGE");
    assert.equal(r507.text.includes("nospace.bin"), false);
  } finally {
    fs.statfs = origStatfs;
  }

  // 6. origin_only thumb upload broadcasts to peerSync, AND legacy empty head_sha256 row safely falls back to full rehydrate
  const origThumbPath = path.join(persistDir, "orig_thumb.mp4");
  const origThumbBuf = crypto.randomBytes(96 * 1024);
  await fs.writeFile(origThumbPath, origThumbBuf);
  const origThumbOut = await httpJson(`${gw.baseUrl}/internal/owner-outbound`, {
    method: "POST",
    token: internalToken,
    body: {
      message_id: "m_othumb",
      delivery_id: "d_othumb",
      text: "origin only thumb test",
      attachments: [
        { name: "orig_thumb.mp4", bytes: origThumbBuf.length, sha256: sha256Hex(origThumbBuf), staged_path: origThumbPath, mime_type: "video/mp4" },
      ],
    },
  });
  assert.equal(origThumbOut.status, 200);
  const oThumbFid = pool.queryMessages({ targetEntity: CATLINK_OWNER_ENTITY, limit: 1, order: "desc" })[0].payload.meta.attachments[0].file_id;
  assert.equal(ringStore.getUploadCacheEntry(oThumbFid), null);
  let broadcastedThumbFid = null;
  gw.peerSync.broadcastTransferThumb = async (fid) => {
    broadcastedThumbFid = fid;
  };
  const thumbPut = await httpJson(`${gw.baseUrl}/api/v1/files/${oThumbFid}/thumb`, {
    method: "PUT",
    token: authToken,
    body: { data_b64: VALID_PNG_1X1.toString("base64"), mime_type: "image/png" },
  });
  assert.equal(thumbPut.status, 200);
  assert.equal(broadcastedThumbFid, oThumbFid, "origin_only file thumb upload must trigger cross-machine broadcast");

  // Legacy empty head_sha256 row on 1-byte probe -> skips Fast Path B and falls back to full rehydrate cleanly
  ringStore.upsertFileOriginRef({
    file_id: oThumbFid,
    origin_path: origThumbPath,
    name: "orig_thumb.mp4",
    mime_type: "video/mp4",
    bytes: origThumbBuf.length,
    sha256: "b".repeat(64), // change sha256 with empty head_sha256 to verify ring-store resets stale head_sha256
    head_sha256: "",
    created_at_ms: Date.now(),
  });
  assert.equal(ringStore.getFileOriginRef(oThumbFid).head_sha256, "", "changing sha256 without head_sha256 must clear stale head_sha256");
  // Restore true sha256 with empty head_sha256 to test full-rehydrate fallback on 1-byte probe
  ringStore.upsertFileOriginRef({
    file_id: oThumbFid,
    origin_path: origThumbPath,
    name: "orig_thumb.mp4",
    mime_type: "video/mp4",
    bytes: origThumbBuf.length,
    sha256: sha256Hex(origThumbBuf),
    head_sha256: "",
    created_at_ms: Date.now(),
  });
  const fallbackProbe = await httpJson(`${gw.baseUrl}/api/v1/files/${oThumbFid}/export-bundle`, {
    method: "POST",
    token: authToken,
    body: { range_offset: 0, range_length: 1, direct_only: true },
  });
  assert.equal(fallbackProbe.status, 200);
  assert.notEqual(fallbackProbe.json.data.probe_fast_path, true, "empty head_sha256 must fall back to full rehydrate");
  assert.equal(fallbackProbe.json.data.rehydrated, true);
  assert.ok(ringStore.getUploadCacheEntry(oThumbFid), "fallback full rehydrate populated uploads/");

  // 7. Orphan probe1b_*.tmp.*.bin in bundleWorkDir is cleaned by clearCache
  const orphanProbeFile = path.join(workDir, "work", "probe1b_cbin_dead.tmp.1234.abcd.bin");
  await fs.mkdir(path.dirname(orphanProbeFile), { recursive: true });
  await fs.writeFile(orphanProbeFile, Buffer.from([0x42]));
  const clrOrphan = await httpJson(`${gw.baseUrl}/api/v1/storage/clear-cache`, {
    method: "POST",
    token: authToken,
    body: { clear_uploads_mode: "none" },
  });
  assert.equal(clrOrphan.status, 200);
  await assert.rejects(() => fs.stat(orphanProbeFile), /ENOENT/);
});
