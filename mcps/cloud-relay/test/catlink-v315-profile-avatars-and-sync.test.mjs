import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CATLINK_OP_AVATAR_SYNC,
  CATLINK_OP_PROFILE_SYNC,
  CATLINK_OP_RPC_REQ,
  CATLINK_OP_RPC_RES,
  CATLINK_OP_THUMB_SYNC,
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcResponder,
  LocalAppGateway,
  MAX_AVATAR_BATCH_ITEMS,
  MAX_OWNER_ENTITY_AVATARS,
  ORIGIN_KINDS,
  RelayRingStore,
  buildAvatarSyncProofPayload,
  computeSyncProofV2,
  isAllowedRemoteRpcRoute,
  mapGatewayErrorToStatus,
} from "../src/index.mjs";
import { CatLinkPeerSync } from "../src/gateway/peer-sync.mjs";
import { runRangeSync } from "../src/range-sync.mjs";

const AUTH_TOKEN = "catlink-v315-test-token-0123456789abcdef";

function makeFakeWebpDataUrl(rawBytes = 1024, seed = 1) {
  const buf = Buffer.alloc(Math.max(16, rawBytes));
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write("WEBP", 8, "ascii");
  for (let i = 12; i < buf.length; i += 1) {
    buf[i] = (i * 29 + seed * 13) & 0xff;
  }
  return `data:image/webp;base64,${buf.toString("base64")}`;
}

function sha256Hex(strOrBuf) {
  return crypto
    .createHash("sha256")
    .update(Buffer.isBuffer(strOrBuf) ? strOrBuf : Buffer.from(String(strOrBuf), "utf8"))
    .digest("hex");
}

function createFakePool({ machineId = "development", peerId = "P_dev_test", ringStore }) {
  const ee = new EventEmitter();
  const sentMessages = [];
  const pool = Object.assign(ee, {
    machineId,
    peerId,
    epoch: 14,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_PEER_SYNC_ENTITY, CATLINK_RPC_ENTITY],
    sentMessages,
    getAuthenticatedNodeIds: () => ["aliyun-sh-1", "aliyun-hz-2"],
    getPoolStatus: () => ({ epoch: 14, nodes: [], manifest_nodes: [], online_machines: [machineId] }),
    getContacts: () => ({}),
    saveContacts: (c) => c,
    listConversationPrefs: () => [],
    getConversationPref: () => ({ read_cursor_seq: 0, read_until_ts_ms: 0, read_msg_id: "", muted: false, pinned: false, updated_at_ms: 0 }),
    updateConversationPref: (_e, p) => p,
    listEntitySummaries: () => [],
    getOwnerProfileSync: () => ringStore.getOwnerProfileSync(),
    listOwnerProfileHistory: () => ringStore.listOwnerProfileHistory(),
    saveOwnerProfileSync: (input) => ringStore.saveOwnerProfileSync(input),
    seedOwnerEntityAvatarsFromMap: (m, ts, opts) => ringStore.seedOwnerEntityAvatarsFromMap(m, ts, opts),
    getOwnerEntityAvatarStats: () => ringStore.getOwnerEntityAvatarStats(),
    getOwnerEntityAvatarManifest: (opts) => ringStore.getOwnerEntityAvatarManifest(opts),
    getOwnerEntityAvatarsByKeys: (keys, opts) => ringStore.getOwnerEntityAvatarsByKeys(keys, opts),
    getLegacyFallbackEntityAvatars: (opts) => ringStore.getLegacyFallbackEntityAvatars(opts),
    upsertOwnerEntityAvatars: (items, opts) => ringStore.upsertOwnerEntityAvatars(items, opts),
    deleteOwnerEntityAvatars: (items, opts) => ringStore.deleteOwnerEntityAvatars(items, opts),
    applyInboundOwnerEntityAvatarSync: (items, opts) => ringStore.applyInboundOwnerEntityAvatarSync(items, opts),
    isTransferFileTombstoned: () => false,
    upsertTransferTombstone: () => {},
    hasAuthoritativeCloudPresence: () => true,
    sendMessage: async (opts) => {
      sentMessages.push(opts);
      return { ok: true, msg_id: opts.msgId ?? `msg_sent_${sentMessages.length}` };
    },
  });
  return pool;
}

test("v3.1.5 unit: decoupled owner_entity_avatars breaks 64 cap (75+ avatars), validates magic/size/keys, preserves LWW tombstones & legacy compat", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v315-avatars-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const dbPath = path.join(tmpDir, "ring.sqlite");
  const initialStore = new RelayRingStore({ dbPath });
  // Seed legacy v3.1.4 profile with exactly 64 avatars (reproducing Owner's 64-cap wall!)
  const legacyAvatars = {};
  for (let i = 1; i <= 64; i += 1) {
    legacyAvatars[`conv:development:antigravity:legacy-${String(i).padStart(3, "0")}`] = makeFakeWebpDataUrl(6_000, i);
  }
  const legacySticker = {
    id: "stk_1",
    label: "开心猫猫",
    data_url: makeFakeWebpDataUrl(2_048, 200),
    created_at_ms: 1798000000000,
  };
  initialStore.saveOwnerProfileSync({
    profile: {
      version: 2,
      owner_display_name: "主人",
      owner_avatar_data_url: makeFakeWebpDataUrl(2_048, 201),
      entity_avatars: legacyAvatars,
      entity_aliases: { "conv:development:antigravity:legacy-001": "对话1" },
      custom_stickers: [legacySticker],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox", "owner:transfer"],
      theme_mode: "auto",
    },
    updatedAtMs: 1798010000000,
    forceReplace: true,
  });
  initialStore.close();

  // Re-open store -> constructor MUST auto-seed all 64 legacy avatars into `owner_entity_avatars`!
  const store = new RelayRingStore({ dbPath });
  t.after(() => store.close());
  assert.equal(store.getOwnerEntityAvatarStats().count, 64, "Auto-migration must import all 64 legacy avatars");

  const pool = createFakePool({ ringStore: store });
  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    workDir: tmpDir,
  });
  const wsEvents = [];
  const origBroadcast = gw.broadcastExternalEvent.bind(gw);
  // Capture WS broadcasts by listening through a mock or spying on dispatchInternal + internal broadcast
  gw.broadcastExternalEvent = (type, data, targetEntity) => {
    wsEvents.push({ type, data, targetEntity });
    return origBroadcast(type, data, targetEntity);
  };
  t.after(() => gw.close());

  const call = (method, reqPath, { query = {}, body = null } = {}) =>
    gw.dispatchInternal({ method, path: reqPath, query, body, authToken: AUTH_TOKEN, context: { source: "local_http" } });

  // 1. Bootstrap advertises v3.1.10 & 24 capabilities including profile_avatars_v1
  const boot = await call("GET", "/api/v1/bootstrap");
  assert.equal(boot.status, 200);
  assert.equal(boot.body.data.bridge_version, "3.1.10");
  assert.equal(Object.keys(boot.body.data.capabilities).length, 24);
  assert.equal(boot.body.data.capabilities.profile_avatars_v1, true);

  // 2. Append avatars #65..#75 (11 new avatars, breaking the old 64 cap!)
  const newItems = [];
  const baseTs = 1798020000000;
  for (let i = 65; i <= 75; i += 1) {
    newItems.push({
      entity_id: `conv:development:antigravity:new-${String(i).padStart(3, "0")}`,
      data_url: makeFakeWebpDataUrl(8_000, i),
      updated_at_ms: baseTs + i,
    });
  }
  const putRes = await call("PUT", "/api/v1/profile/avatars", { body: { items: newItems } });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.data.applied.length, 11);
  assert.equal(putRes.body.data.count, 75, "Total active avatars must now be 75 (> 64)");

  // Verify dual-track cloud sync was emitted (durable 48h L_catlink_owner_sync + real-time P_owner)
  // 11 items chunked into 4 + 4 + 3 = 3 durable frames + 3 real-time frames (<= 4/frame fits v3 256 KiB cap)
  const durableAvatarFrames = pool.sentMessages.filter(
    (m) => m.targetEntity === CATLINK_PEER_SYNC_ENTITY && m.payload?.op === CATLINK_OP_AVATAR_SYNC
  );
  const rtAvatarFrames = pool.sentMessages.filter(
    (m) => m.targetEntity === CATLINK_OWNER_ENTITY && m.payload?.op === CATLINK_OP_AVATAR_SYNC
  );
  assert.equal(durableAvatarFrames.length, 3, "11 avatars must chunk into 3 frames of <=4 (v3 256 KiB cap)");
  assert.equal(rtAvatarFrames.length, 3);
  for (const frame of durableAvatarFrames) {
    const items = JSON.parse(frame.payload.body).items;
    assert.ok(items.length >= 1 && items.length <= 4, `Each cloud avatar chunk must be <=4, got ${items.length}`);
  }
  assert.equal(durableAvatarFrames[0].originKind, ORIGIN_KINDS.HUMAN_OWNER);
  assert.equal(durableAvatarFrames[0].ttlSec, 48 * 3600);
  assert.equal(durableAvatarFrames[0].ephemeral, true);
  assert.ok(durableAvatarFrames[0].msgId.startsWith("msg_avatar_"));

  // 3. Manifest & batch fetch (POST /fetch + GET ?keys=)
  const manifestRes = await call("GET", "/api/v1/profile/avatars", { query: { manifest: "1" } });
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.body.data.count, 75);
  assert.equal(manifestRes.body.data.max_avatars, MAX_OWNER_ENTITY_AVATARS);
  assert.equal(manifestRes.body.data.max_batch_items, MAX_AVATAR_BATCH_ITEMS);
  assert.equal(Object.keys(manifestRes.body.data.manifest).length, 75);

  const fetchPost = await call("POST", "/api/v1/profile/avatars/fetch", {
    body: {
      keys: [
        "conv:development:antigravity:new-065",
        "conv:development:antigravity:legacy-001",
        "conv:development:antigravity:nonexistent",
      ],
    },
  });
  assert.equal(fetchPost.status, 200);
  assert.equal(Object.keys(fetchPost.body.data.items).length, 2);
  assert.equal(fetchPost.body.data.items["conv:development:antigravity:new-065"].data_url, newItems[0].data_url);
  assert.deepEqual(fetchPost.body.data.missing, ["conv:development:antigravity:nonexistent"]);

  const fetchGet = await call("GET", "/api/v1/profile/avatars", {
    query: { keys: "conv:development:antigravity:new-075,conv:development:antigravity:missing-x" },
  });
  assert.equal(fetchGet.status, 200);
  assert.equal(fetchGet.body.data.items["conv:development:antigravity:new-075"].data_url, newItems[10].data_url);
  assert.deepEqual(fetchGet.body.data.missing, ["conv:development:antigravity:missing-x"]);

  // 4. Negative security tests: bogus magic, >32KiB, prototype key, >32 batch
  await assert.rejects(
    () =>
      call("PUT", "/api/v1/profile/avatars", {
        body: {
          entity_id: "conv:dev:bad",
          data_url: `data:image/webp;base64,${Buffer.from("NOT_A_REAL_IMAGE_123456").toString("base64")}`,
        },
      }),
    (err) => err?.code === "AVATAR_INVALID" && mapGatewayErrorToStatus(err) === 400
  );

  await assert.rejects(
    () =>
      call("PUT", "/api/v1/profile/avatars", {
        body: { entity_id: "conv:dev:big", data_url: makeFakeWebpDataUrl(28_000, 99) }, // >32 KiB after base64
      }),
    (err) => err?.code === "AVATAR_TOO_LARGE" && mapGatewayErrorToStatus(err) === 413
  );

  await assert.rejects(
    () =>
      call("PUT", "/api/v1/profile/avatars", {
        body: { entity_id: "__proto__", data_url: makeFakeWebpDataUrl(128, 7) },
      }),
    (err) => err?.code === "AVATAR_INVALID" && mapGatewayErrorToStatus(err) === 400
  );

  const tooMany = await call("PUT", "/api/v1/profile/avatars", {
    body: {
      items: Array.from({ length: MAX_AVATAR_BATCH_ITEMS + 1 }, (_, idx) => ({
        entity_id: `conv:dev:over-${idx}`,
        data_url: makeFakeWebpDataUrl(64, idx),
      })),
    },
  });
  assert.equal(tooMany.status, 400);

  // 5. LWW Delete tombstone blocks stale resurrection, allows newer update
  const delTs = baseTs + 5_000;
  const delRes = await call("DELETE", "/api/v1/profile/avatars", {
    body: { entity_id: "conv:development:antigravity:new-065", updated_at_ms: delTs },
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.data.deleted.length, 1);
  assert.equal(delRes.body.data.count, 74);

  const mNoDel = await call("GET", "/api/v1/profile/avatars", { query: { manifest: "1" } });
  assert.equal(mNoDel.body.data.manifest["conv:development:antigravity:new-065"], undefined);
  const mWithDel = await call("GET", "/api/v1/profile/avatars", { query: { manifest: "1", include_deleted: "1" } });
  assert.equal(mWithDel.body.data.manifest["conv:development:antigravity:new-065"].deleted, true);

  // Stale upsert MUST be skipped (cannot resurrect deleted avatar!)
  const staleRes = await call("PUT", "/api/v1/profile/avatars", {
    body: {
      entity_id: "conv:development:antigravity:new-065",
      data_url: makeFakeWebpDataUrl(256, 88),
      updated_at_ms: delTs - 1,
    },
  });
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.body.data.applied.length, 0);
  assert.equal(staleRes.body.data.skipped[0].reason, "stale_timestamp");
  assert.equal(staleRes.body.data.count, 74);

  // Newer upsert cleanly restores
  const newerDataUrl = makeFakeWebpDataUrl(256, 89);
  const restoreRes = await call("PUT", "/api/v1/profile/avatars", {
    body: {
      entity_id: "conv:development:antigravity:new-065",
      data_url: newerDataUrl,
      updated_at_ms: delTs + 100,
    },
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.data.applied.length, 1);
  assert.equal(restoreRes.body.data.count, 75);

  // 6. Legacy PUT /api/v1/profile/sync slimming with avatars_managed_separately: true
  const slimTs = delTs + 200;
  const slimPut = await call("PUT", "/api/v1/profile/sync", {
    body: {
      avatars_managed_separately: true,
      updated_at_ms: slimTs,
      profile: {
        version: 2,
        owner_display_name: "主人新版",
        owner_avatar_data_url: makeFakeWebpDataUrl(2_048, 201),
        entity_avatars: {},
        entity_aliases: { "conv:development:antigravity:legacy-001": "对话1" },
        custom_stickers: [legacySticker],
        my_contact_ids: ["owner:inbox"],
        pinned_entities: ["owner:inbox", "owner:transfer"],
        theme_mode: "auto",
      },
    },
  });
  assert.equal(slimPut.status, 200, "avatars_managed_separately: true must bypass entity_avatars wipe block");
  assert.equal(slimPut.body.data.applied, true);
  assert.deepEqual(slimPut.body.data.profile.entity_avatars, {});
  assert.equal(slimPut.body.data.profile.avatars_managed_separately, true);
  assert.equal(store.getOwnerEntityAvatarStats().count, 75, "Slimming main profile must NEVER lose avatars in dedicated table");

  // Verify durable 48h L_catlink_owner_sync profile frame was also broadcast
  const durableProfFrames = pool.sentMessages.filter(
    (m) => m.targetEntity === CATLINK_PEER_SYNC_ENTITY && m.payload?.op === CATLINK_OP_PROFILE_SYNC
  );
  assert.ok(durableProfFrames.length >= 1, "Profile sync must fan out durable 48h L_catlink_owner_sync frame");
  assert.ok(durableProfFrames[0].msgId.startsWith("msg_prof_"));

  // Anti-wipe guard STILL blocks wiping other categories (aliases + stickers) even when avatars_managed_separately=true
  await assert.rejects(
    () =>
      call("PUT", "/api/v1/profile/sync", {
        body: {
          avatars_managed_separately: true,
          updated_at_ms: slimTs + 100,
          profile: {
            version: 2,
            owner_display_name: "空壳",
            entity_avatars: {},
            entity_aliases: {},
            custom_stickers: [],
            my_contact_ids: [],
            pinned_entities: ["owner:inbox"],
            theme_mode: "auto",
          },
        },
      }),
    (err) => err?.code === "PROFILE_DESTRUCTIVE_WIPE_REJECTED"
  );

  // GET ?omit_avatars=1 returns slim profile; legacy GET without omit_avatars backfills up to 64 newest avatars!
  const getSlim = await call("GET", "/api/v1/profile/sync", { query: { omit_avatars: "1" } });
  assert.equal(getSlim.status, 200);
  assert.equal(getSlim.body.data.avatars_managed_separately, true);
  assert.equal(getSlim.body.data.avatar_count, 75);
  assert.deepEqual(getSlim.body.data.profile.entity_avatars, {});

  const getLegacy = await call("GET", "/api/v1/profile/sync");
  assert.equal(getLegacy.status, 200);
  const legacyBackfillKeys = Object.keys(getLegacy.body.data.profile.entity_avatars);
  assert.equal(legacyBackfillKeys.length, 64, "Legacy clients without omit_avatars=1 must still receive newest 64 avatars");
  assert.ok(legacyBackfillKeys.includes("conv:development:antigravity:new-075"), "Backfill must prioritize newest avatars");
});

test("v3.1.5 unit: 5G RPC route allowlist, explicit 413 for >2MiB RPC request, inbound CATLINK_OP_AVATAR_SYNC HMAC & 128KiB thumb alignment", async (t) => {
  assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/profile/avatars"), true);
  assert.equal(isAllowedRemoteRpcRoute("PUT", "/api/v1/profile/avatars"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/profile/avatars/fetch"), true);
  assert.equal(isAllowedRemoteRpcRoute("DELETE", "/api/v1/profile/avatars"), true);
  assert.equal(isAllowedRemoteRpcRoute("DELETE", "/api/v1/profile/avatars/conv%3Adev%3A1"), true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v315-rpc-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const store = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  t.after(() => store.close());
  const pool = createFakePool({ ringStore: store });
  const wsEvents = [];
  const ingestedThumbs = [];
  const fakeGateway = {
    broadcastExternalEvent: (type, data, targetEntity) => wsEvents.push({ type, data, targetEntity }),
    dispatchInternal: async () => ({ status: 200, body: { ok: true } }),
    peerSync: {
      ingestTransferThumb: async (info) => {
        ingestedThumbs.push(info);
        return true;
      },
    },
  };

  const responder = new CatLinkRpcResponder({
    pool,
    gateway: fakeGateway,
    authToken: AUTH_TOKEN,
    rpcEntity: CATLINK_RPC_ENTITY,
    ownerEntity: CATLINK_OWNER_ENTITY,
  });
  responder.start();
  t.after(() => responder.stop());

  // 1. Oversize > 2 MiB 5G RPC request MUST reply with explicit 413 RPC_REQUEST_TOO_LARGE (never silent 15s hang!)
  const bigBody = `{"req_id":"rpc_oversize_413_test","method":"PUT","path":"/api/v1/profile/sync","pad":"${"x".repeat(2 * 1024 * 1024 + 512)}"}`;
  pool.emit("message", {
    msg_id: "msg_rpc_oversize_1",
    from_peer: "P_owner_mobile",
    from_machine: "android",
    target_entity: CATLINK_RPC_ENTITY,
    node_id: "aliyun-sh-1",
    payload: {
      op: CATLINK_OP_RPC_REQ,
      body: bigBody,
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  const reply413 = pool.sentMessages.find(
    (m) => m.payload?.op === CATLINK_OP_RPC_RES && m.payload?.meta?.req_id === "rpc_oversize_413_test"
  );
  assert.ok(reply413, "Oversize RPC request must emit explicit 413 reply instead of silent drop");
  assert.equal(reply413.payload.meta.status, 413);
  assert.equal(JSON.parse(reply413.payload.body).error_code, "RPC_REQUEST_TOO_LARGE");

  // 2. Inbound CATLINK_OP_AVATAR_SYNC on L_catlink_owner_sync: bad proof dropped, valid proof applied + WS + marked ignored
  const avData = makeFakeWebpDataUrl(512, 33);
  const avSha = sha256Hex(Buffer.from(avData, "utf8"));
  const avTs = Date.now() - 1_000;
  const avItems = [
    {
      entity_id: "conv:training:antigravity:peer-av-1",
      data_url: avData,
      sha256: avSha,
      bytes: Buffer.byteLength(avData, "utf8"),
      updated_at_ms: avTs,
      deleted: false,
    },
  ];
  // 2a. Forged proof -> rejected + marked ignored
  pool.emit("message", {
    msg_id: "msg_avatar_forged_1",
    from_peer: "P_train_bridge",
    from_machine: "training",
    target_entity: CATLINK_PEER_SYNC_ENTITY,
    payload: {
      op: CATLINK_OP_AVATAR_SYNC,
      body: JSON.stringify({ items: avItems }),
      meta: { updated_at_ms: avTs, sync_proof_v2: "0".repeat(64) },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getOwnerEntityAvatarStats().count, 0);
  assert.equal(store.isIgnoredEphemeral("msg_avatar_forged_1"), true);

  // 2b. Valid proof -> stored + WS emitted + marked ignored
  const validProof = computeSyncProofV2(
    AUTH_TOKEN,
    CATLINK_OP_AVATAR_SYNC,
    "avatars",
    String(avTs),
    buildAvatarSyncProofPayload(avItems)
  );
  pool.emit("message", {
    msg_id: "msg_avatar_valid_1",
    from_peer: "P_train_bridge",
    from_machine: "training",
    target_entity: CATLINK_PEER_SYNC_ENTITY,
    payload: {
      op: CATLINK_OP_AVATAR_SYNC,
      body: JSON.stringify({ items: avItems }),
      meta: { updated_at_ms: avTs, sync_proof_v2: validProof },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getOwnerEntityAvatarStats().count, 1);
  assert.equal(store.isIgnoredEphemeral("msg_avatar_valid_1"), true);
  assert.ok(wsEvents.some((e) => e.type === "profile_avatars_updated" && e.data.count === 1));

  // 3. 110 KiB raw thumb (~147 KiB base64) now passes CATLINK_OP_THUMB_SYNC (aligned with 128 KiB MAX_CHAT_THUMB_BYTES)
  const bigThumbBuf = Buffer.alloc(110 * 1024, 0x42);
  const bigThumbSha = sha256Hex(bigThumbBuf);
  const thumbTs = Date.now() - 500;
  const thumbProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_THUMB_SYNC, "f_big_thumb_110k", String(thumbTs), {
    mime_type: "image/webp",
    sha256: bigThumbSha,
  });
  pool.emit("message", {
    msg_id: "msg_thumb_110k_1",
    from_peer: "P_train_bridge",
    from_machine: "training",
    target_entity: CATLINK_PEER_SYNC_ENTITY,
    payload: {
      op: CATLINK_OP_THUMB_SYNC,
      body: bigThumbBuf.toString("base64"),
      meta: {
        file_id: "f_big_thumb_110k",
        mime_type: "image/webp",
        sha256: bigThumbSha,
        updated_at_ms: thumbTs,
        sync_proof_v2: thumbProof,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ingestedThumbs.length, 1, "110 KiB thumb must not be dropped by old 96 KiB base64 cap");
  assert.equal(store.isIgnoredEphemeral("msg_thumb_110k_1"), true);

  // 4. RingStore purgeEphemeralSystemControl cleans legacy accidental msg_avatar_* / msg_prof_* rows
  for (const accId of ["msg_avatar_acc_1", "msg_prof_acc_1"]) {
    store.putEnvelope({
      msg_id: accId,
      dedupe_key: accId,
      from_peer: "P_train",
      target_entity: CATLINK_PEER_SYNC_ENTITY,
      origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
      created_at_ms: Date.now(),
      plain_sha256: "a".repeat(64),
      ciphertext_b64: "AA==",
      nonce_hex: "00".repeat(12),
    });
  }
  const purged = store.purgeEphemeralSystemControl();
  assert.equal(purged.removed, 2);
  assert.equal(store.getEnvelope("msg_avatar_acc_1"), null);
  assert.equal(store.getEnvelope("msg_prof_acc_1"), null);
  assert.equal(store.isIgnoredEphemeral("msg_avatar_acc_1"), true);
  assert.equal(store.isIgnoredEphemeral("msg_prof_acc_1"), true);
});

test("v3.1.5 unit: reconcileFromPeer converges legitimate sticker clear (allowed_empty_categories), delta avatars + delete tombstones, and schedules retry on timeout", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v315-reconcile-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const localStore = new RelayRingStore({ dbPath: path.join(tmpDir, "local.sqlite") });
  t.after(() => localStore.close());

  const oldTs = Date.now() - 60_000;
  const avKeepUrl = makeFakeWebpDataUrl(400, 1);
  const avDelUrl = makeFakeWebpDataUrl(400, 2);
  const avNewUrl = makeFakeWebpDataUrl(500, 3);

  // Local has 1 sticker and 2 avatars (av-keep + av-to-del)
  localStore.saveOwnerProfileSync({
    profile: {
      version: 2,
      owner_display_name: "旧名称",
      owner_avatar_data_url: makeFakeWebpDataUrl(300, 10),
      entity_avatars: {},
      avatars_managed_separately: true,
      entity_aliases: { "conv:dev:1": "一号" },
      custom_stickers: [{ id: "stk_old", label: "旧表情", data_url: makeFakeWebpDataUrl(300, 11), created_at_ms: oldTs }],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
    updatedAtMs: oldTs,
    forceReplace: true,
    allowedEmptyCategories: ["entity_avatars"],
  });
  localStore.upsertOwnerEntityAvatars([
    {
      entity_id: "conv:dev:keep",
      data_url: avKeepUrl,
      sha256: sha256Hex(avKeepUrl),
      bytes: Buffer.byteLength(avKeepUrl, "utf8"),
      updated_at_ms: oldTs,
    },
    {
      entity_id: "conv:dev:to-del",
      data_url: avDelUrl,
      sha256: sha256Hex(avDelUrl),
      bytes: Buffer.byteLength(avDelUrl, "utf8"),
      updated_at_ms: oldTs,
    },
  ]);

  const pool = createFakePool({ machineId: "training", peerId: "P_train", ringStore: localStore });
  const wsEvents = [];
  const peerSync = new CatLinkPeerSync({
    pool,
    authToken: AUTH_TOKEN,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    mediaStore: {},
    broadcastWs: (ev) => wsEvents.push(ev),
  });
  t.after(() => peerSync.close());

  const newerTs = Date.now() - 5_000;
  let simulateTimeout = false;
  let fetchedBatches = [];
  peerSync.callPeerRpc = async (_mId, { method, path: reqPath, body }) => {
    if (simulateTimeout && reqPath === "/api/v1/profile/sync") {
      throw new Error("RPC_TIMEOUT");
    }
    if (method === "GET" && reqPath === "/api/v1/profile/sync") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            sync_version: 5,
            updated_at_ms: newerTs,
            avatars_managed_separately: true,
            allowed_empty_categories: ["custom_stickers", "entity_avatars"],
            profile: {
              version: 2,
              owner_display_name: "新名称",
              owner_avatar_data_url: makeFakeWebpDataUrl(300, 10),
              entity_avatars: {},
              avatars_managed_separately: true,
              entity_aliases: { "conv:dev:1": "一号" },
              custom_stickers: [],
              my_contact_ids: ["owner:inbox"],
              pinned_entities: ["owner:inbox"],
              theme_mode: "dark",
            },
          },
        },
      };
    }
    if (method === "GET" && reqPath === "/api/v1/profile/avatars") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            manifest: {
              "conv:dev:keep": { sha256: sha256Hex(avKeepUrl), bytes: Buffer.byteLength(avKeepUrl, "utf8"), updated_at_ms: oldTs, deleted: false },
              "conv:dev:to-del": { sha256: "", bytes: 0, updated_at_ms: newerTs, deleted: true },
              "conv:dev:new-65": { sha256: sha256Hex(avNewUrl), bytes: Buffer.byteLength(avNewUrl, "utf8"), updated_at_ms: newerTs, deleted: false },
            },
          },
        },
      };
    }
    if (method === "POST" && reqPath === "/api/v1/profile/avatars/fetch") {
      fetchedBatches.push(body.keys);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            items: {
              "conv:dev:new-65": {
                data_url: avNewUrl,
                sha256: sha256Hex(avNewUrl),
                bytes: Buffer.byteLength(avNewUrl, "utf8"),
                updated_at_ms: newerTs,
                deleted: false,
              },
            },
            missing: [],
          },
        },
      };
    }
    return { status: 200, body: { ok: true, data: { prefs: [], files: [], tombstones: [] } } };
  };
  peerSync.refreshPeerDirectory = async () => null;
  peerSync.backfillMissingThumbsFromPeer = async () => ({ attempted: 0 });

  const rec = await peerSync.reconcileFromPeer("development", { force: true });
  assert.equal(rec.ok, true);
  assert.equal(rec.profileUpdated, true, "Legitimate empty custom_stickers with allowed_empty_categories must apply cleanly");
  assert.equal(rec.avatarsUpdated, 2, "Must apply 1 tombstone delete + 1 new avatar while skipping unchanged av-keep");
  assert.deepEqual(fetchedBatches, [["conv:dev:new-65"]], "Delta fetch must request ONLY missing/changed active avatars");

  const localProf = localStore.getOwnerProfileSync();
  assert.equal(localProf.profile.owner_display_name, "新名称");
  assert.deepEqual(localProf.profile.custom_stickers, []);

  const localManifest = localStore.getOwnerEntityAvatarManifest({ includeDeleted: true }).manifest;
  assert.equal(localManifest["conv:dev:keep"].deleted, false);
  assert.equal(localManifest["conv:dev:to-del"].deleted, true);
  assert.equal(localManifest["conv:dev:new-65"].deleted, false);
  assert.equal(localStore.getOwnerEntityAvatarStats().count, 2);
  assert.ok(wsEvents.some((e) => e.type === "profile_avatars_updated" && e.data.items.length === 2));

  // Timeout failure schedules retry cleanly and close() cancels without unhandled leak
  simulateTimeout = true;
  const recTimeout = await peerSync.reconcileFromPeer("development", { force: true });
  assert.equal(recTimeout.ok, true);
  assert.equal(recTimeout.profileUpdated, false);
});

test("v3.1.5 real HTTP loopback & audit regressions: DELETE JSON body, chunked WS, v3.1.4 sync_proof_v2 compat, atomic profile/avatar migration, legacy non-resurrection, allowed_empty_categories & Case 3 wipe guard", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v315-http-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const store = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  t.after(() => store.close());
  const pool = createFakePool({ ringStore: store });
  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpDir,
  });
  const wsEvents = [];
  const origBroadcast = gw.broadcastExternalEvent.bind(gw);
  gw.broadcastExternalEvent = (type, data, targetEntity) => {
    wsEvents.push({ type, data, targetEntity });
    return origBroadcast(type, data, targetEntity);
  };
  await gw.start();
  t.after(() => gw.close());

  const httpJson = async (method, reqPath, body = undefined) => {
    const res = await fetch(`${gw.baseUrl}${reqPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };

  // 1. Seed initial rich profile (legacy mode with 2 avatars, stickers, aliases)
  const t0 = Date.now() - 60_000;
  const av1 = makeFakeWebpDataUrl(1024, 1);
  const av2 = makeFakeWebpDataUrl(1024, 2);
  const initPut = await httpJson("PUT", "/api/v1/profile/sync", {
    updated_at_ms: t0,
    profile: {
      version: 2,
      owner_display_name: "主人",
      owner_avatar_data_url: makeFakeWebpDataUrl(512, 9),
      entity_avatars: { "conv:dev:a1": av1, "conv:dev:a2": av2 },
      entity_aliases: { "conv:dev:a1": "一号", "conv:dev:a2": "二号", "conv:dev:a3": "三号" },
      custom_stickers: [{ id: "s1", label: "贴纸", data_url: makeFakeWebpDataUrl(512, 10), created_at_ms: t0 }],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
  });
  assert.equal(initPut.status, 200);
  assert.equal(store.getOwnerEntityAvatarStats().count, 2);

  // 2. Switch to avatars_managed_separately=true + check v3.1.4 sync_proof_v2 compat (P0-3!)
  pool.sentMessages.length = 0;
  const t1 = t0 + 1_000;
  const switchPut = await httpJson("PUT", "/api/v1/profile/sync", {
    avatars_managed_separately: true,
    updated_at_ms: t1,
    profile: {
      version: 2,
      owner_display_name: "主人",
      owner_avatar_data_url: makeFakeWebpDataUrl(512, 9),
      entity_avatars: {},
      entity_aliases: { "conv:dev:a1": "一号", "conv:dev:a2": "二号", "conv:dev:a3": "三号" },
      custom_stickers: [{ id: "s1", label: "贴纸", data_url: makeFakeWebpDataUrl(512, 10), created_at_ms: t0 }],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
  });
  assert.equal(switchPut.status, 200);
  const emittedProf = pool.sentMessages.find((m) => m.payload?.op === CATLINK_OP_PROFILE_SYNC);
  assert.ok(emittedProf);
  // v3.1.4 receiver filters allowed_empty_categories to ["custom_stickers"] only -> proof MUST verify without "entity_avatars"!
  const v314ExpectedProof = computeSyncProofV2(
    AUTH_TOKEN,
    CATLINK_OP_PROFILE_SYNC,
    "profile",
    String(t1),
    { profile: JSON.parse(emittedProf.payload.body), replace: true }
  );
  assert.equal(emittedProf.payload.meta.sync_proof_v2, v314ExpectedProof, "v3.1.4 sync_proof_v2 must NOT include entity_avatars");
  assert.equal(emittedProf.payload.meta.allowed_empty_categories, undefined);

  // 3. Real HTTP DELETE /api/v1/profile/avatars with JSON body (P0-1!) & path + query updated_at_ms
  const delTs = t1 + 1_000;
  const realDelBody = await httpJson("DELETE", "/api/v1/profile/avatars", {
    entity_id: "conv:dev:a1",
    updated_at_ms: delTs,
  });
  assert.equal(realDelBody.status, 200, `Real HTTP DELETE with JSON body must succeed, got: ${realDelBody.text}`);
  assert.equal(realDelBody.json.data.deleted.length, 1);
  assert.equal(realDelBody.json.data.count, 1);

  const realDelPath = await httpJson(
    "DELETE",
    `/api/v1/profile/avatars/${encodeURIComponent("conv:dev:a2")}?updated_at_ms=${delTs + 10}`
  );
  assert.equal(realDelPath.status, 200);
  assert.equal(realDelPath.json.data.count, 0);

  // 4. Real HTTP wrapped Base64 (Android Base64.DEFAULT with \r\n) near 32 KiB (P2-1!) + literal % key (P2-4!)
  const rawWebp = Buffer.alloc(22_000, 0x55);
  rawWebp.write("RIFF", 0, "ascii");
  rawWebp.writeUInt32LE(rawWebp.length - 8, 4);
  rawWebp.write("WEBP", 8, "ascii");
  const wrappedB64 = rawWebp.toString("base64").replace(/.{76}/g, "$&\r\n");
  const pctKey = "conv:dev:pct%25key";
  const wrappedPut = await httpJson("PUT", "/api/v1/profile/avatars", {
    entity_id: pctKey,
    data_url: `data:image/webp;base64,${wrappedB64}`,
    updated_at_ms: delTs + 50,
  });
  assert.equal(wrappedPut.status, 200, `Wrapped base64 near 32 KiB must normalize cleanly: ${wrappedPut.text}`);
  const canonicalUrl = `data:image/webp;base64,${rawWebp.toString("base64")}`;
  assert.equal(wrappedPut.json.data.applied[0].sha256, sha256Hex(canonicalUrl));

  // GET ?keys= with percent-encoded literal % key must NOT double-decode
  const pctGet = await httpJson("GET", `/api/v1/profile/avatars?keys=${encodeURIComponent(pctKey)}`);
  assert.equal(pctGet.status, 200);
  assert.equal(pctGet.json.data.items[pctKey]?.data_url, canonicalUrl);

  // Bad magic -> real HTTP 400; >32KiB -> real HTTP 413
  const badMagicHttp = await httpJson("PUT", "/api/v1/profile/avatars", {
    entity_id: "conv:dev:badmagic",
    data_url: `data:image/webp;base64,${Buffer.from("NOT_WEBP_DATA_123456").toString("base64")}`,
  });
  assert.equal(badMagicHttp.status, 400);
  const oversizeHttp = await httpJson("PUT", "/api/v1/profile/avatars", {
    entity_id: "conv:dev:huge",
    data_url: makeFakeWebpDataUrl(28_000, 77),
  });
  assert.equal(oversizeHttp.status, 413);

  // 5. P1-2: Failed (409) or stale (applied=false) PUT /profile/sync MUST NOT mutate avatar table!
  const beforeCount = store.getOwnerEntityAvatarStats().count;
  const stalePut = await httpJson("PUT", "/api/v1/profile/sync", {
    updated_at_ms: t0 - 500, // stale
    profile: {
      version: 2,
      owner_display_name: "陈旧",
      entity_avatars: { "conv:dev:stale-sneak": makeFakeWebpDataUrl(256, 33) },
      entity_aliases: { "conv:dev:a1": "一号" },
      custom_stickers: [],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
  });
  assert.equal(stalePut.status, 200);
  assert.equal(stalePut.json.data.applied, false);
  assert.equal(store.getOwnerEntityAvatarStats().count, beforeCount, "Stale PUT must NOT seed avatars");

  const wipe409Put = await httpJson("PUT", "/api/v1/profile/sync", {
    updated_at_ms: delTs + 100,
    profile: {
      version: 2,
      owner_display_name: "空壳",
      entity_avatars: { "conv:dev:wipe-sneak": makeFakeWebpDataUrl(256, 34) },
      entity_aliases: {},
      custom_stickers: [],
      my_contact_ids: [],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
  });
  assert.equal(wipe409Put.status, 409);
  assert.equal(store.getOwnerEntityAvatarStats().count, beforeCount, "Rejected 409 PUT must NOT seed avatars");

  // 6. P1-2: Legacy client PUT after decoupled mode MUST NOT resurrect tombstoned conv:dev:a1 or overwrite pctKey!
  const legacyWriteBack = await httpJson("PUT", "/api/v1/profile/sync", {
    updated_at_ms: delTs + 200,
    profile: {
      version: 2,
      owner_display_name: "老端仅改昵称",
      owner_avatar_data_url: makeFakeWebpDataUrl(512, 9),
      entity_avatars: {
        "conv:dev:a1": av1, // tombstoned at delTs -> MUST stay deleted!
        [pctKey]: makeFakeWebpDataUrl(256, 99), // already exists -> MUST NOT overwrite!
        "conv:dev:legacy-brand-new": makeFakeWebpDataUrl(256, 100), // genuinely absent -> gently seeded
      },
      entity_aliases: { "conv:dev:a1": "一号", "conv:dev:a2": "二号", "conv:dev:a3": "三号" },
      custom_stickers: [{ id: "s1", label: "贴纸", data_url: makeFakeWebpDataUrl(512, 10), created_at_ms: t0 }],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "auto",
    },
  });
  assert.equal(legacyWriteBack.status, 200);
  assert.equal(legacyWriteBack.json.data.profile.avatars_managed_separately, true);
  assert.deepEqual(legacyWriteBack.json.data.profile.entity_avatars, {});
  const afterLegacyManifest = store.getOwnerEntityAvatarManifest({ includeDeleted: true }).manifest;
  assert.equal(afterLegacyManifest["conv:dev:a1"].deleted, true, "Legacy PUT must NOT resurrect tombstone");
  assert.equal(afterLegacyManifest[pctKey].sha256, sha256Hex(canonicalUrl), "Legacy PUT must NOT overwrite existing avatar");
  assert.equal(afterLegacyManifest["conv:dev:legacy-brand-new"].deleted, false, "Brand-new key from legacy PUT is gently preserved");

  // 7. Explicit flat-body allowed_empty_categories clears stickers, strips field from profile, and persists across next edit
  const clearStickersRes = await httpJson("PUT", "/api/v1/profile/sync", {
    version: 2,
    owner_display_name: "删光表情",
    owner_avatar_data_url: makeFakeWebpDataUrl(512, 9),
    entity_avatars: {},
    avatars_managed_separately: true,
    entity_aliases: { "conv:dev:a1": "一号", "conv:dev:a2": "二号", "conv:dev:a3": "三号" },
    custom_stickers: [],
    my_contact_ids: ["owner:inbox"],
    pinned_entities: ["owner:inbox"],
    theme_mode: "auto",
    allowed_empty_categories: ["custom_stickers"],
    updated_at_ms: delTs + 300,
  });
  assert.equal(clearStickersRes.status, 200);
  assert.equal(clearStickersRes.json.data.applied, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(clearStickersRes.json.data.profile, "allowed_empty_categories"),
    false,
    "allowed_empty_categories must be stripped from persisted profile JSON"
  );
  assert.ok(clearStickersRes.json.data.allowed_empty_categories.includes("custom_stickers"));

  // Next edit without re-sending allowed_empty_categories keeps "custom_stickers" preserved while still empty
  const nextEditRes = await httpJson("PUT", "/api/v1/profile/sync", {
    avatars_managed_separately: true,
    updated_at_ms: delTs + 400,
    profile: {
      version: 2,
      owner_display_name: "改主题不丢豁免",
      owner_avatar_data_url: makeFakeWebpDataUrl(512, 9),
      entity_avatars: {},
      entity_aliases: { "conv:dev:a1": "一号", "conv:dev:a2": "二号", "conv:dev:a3": "三号" },
      custom_stickers: [],
      my_contact_ids: ["owner:inbox"],
      pinned_entities: ["owner:inbox"],
      theme_mode: "dark",
    },
  });
  assert.equal(nextEditRes.status, 200);
  assert.ok(nextEditRes.json.data.allowed_empty_categories.includes("custom_stickers"));

  // 8. P1-1: Case 3 single remaining substantial core category wipe MUST STILL return 409 under avatars_managed_separately!
  const oneCatBase = await httpJson("PUT", "/api/v1/profile/sync", {
    confirm_wipe: true,
    avatars_managed_separately: true,
    updated_at_ms: delTs + 500,
    profile: {
      version: 2,
      owner_display_name: "仅剩备注",
      owner_avatar_data_url: "",
      entity_avatars: {},
      entity_aliases: { a: "1", b: "2", c: "3" },
      custom_stickers: [],
      my_contact_ids: [],
      pinned_entities: ["owner:inbox"],
      theme_mode: "dark",
    },
  });
  assert.equal(oneCatBase.status, 200);
  const case3Wipe = await httpJson("PUT", "/api/v1/profile/sync", {
    avatars_managed_separately: true,
    updated_at_ms: delTs + 600,
    profile: {
      version: 2,
      owner_display_name: "清空唯一备注",
      owner_avatar_data_url: "",
      entity_avatars: {},
      entity_aliases: {},
      custom_stickers: [],
      my_contact_ids: [],
      pinned_entities: ["owner:inbox"],
      theme_mode: "dark",
    },
  });
  assert.equal(case3Wipe.status, 409, "Wiping sole remaining >=3-item core category must still trigger 409 Case 3");
});

test("v3.1.5 audit regressions: RangeSync isolated batch sizes, LWW deterministic tie-breakers, 1023+1 inbound convergence, tail req_id 413 rate-limit & fallback strict budget", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v315-reg-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const store = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  t.after(() => store.close());

  // 1. P1-3: seedOwnerEntityAvatarsFromMap rejects SVG/invalid magic & normalizes image/jpg -> image/jpeg
  const jpgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x11)]);
  const regBaseTs = Date.now() - 60_000;
  const seedRes = store.seedOwnerEntityAvatarsFromMap(
    {
      "conv:dev:svg": `data:image/svg+xml;base64,${Buffer.from("<svg></svg>").toString("base64")}`,
      "conv:dev:bad": `data:image/png;base64,${Buffer.from("NOT_PNG_HEADER_1234").toString("base64")}`,
      "conv:dev:jpg": `data:image/jpg;base64,${jpgBuf.toString("base64")}`,
    },
    regBaseTs
  );
  assert.equal(seedRes.seeded, 1);
  assert.equal(seedRes.seededItems[0].entity_id, "conv:dev:jpg");
  assert.ok(seedRes.seededItems[0].data_url.startsWith("data:image/jpeg;base64,"));

  // 2. P1-7: Same-ms deterministic tie-breaker (delete > active; higher sha256 wins active-vs-active regardless of order)
  const tieTs = regBaseTs + 5_000;
  const imgA = makeFakeWebpDataUrl(128, 1);
  const imgB = makeFakeWebpDataUrl(128, 2);
  const shaA = sha256Hex(imgA);
  const shaB = sha256Hex(imgB);
  const [lowImg, lowSha, highImg, highSha] = shaA < shaB ? [imgA, shaA, imgB, shaB] : [imgB, shaB, imgA, shaA];

  // Insert high first, then try low at same ts -> low loses!
  store.upsertOwnerEntityAvatars([
    { entity_id: "conv:tie:1", data_url: highImg, sha256: highSha, bytes: highImg.length, updated_at_ms: tieTs },
  ]);
  const tieLose = store.upsertOwnerEntityAvatars([
    { entity_id: "conv:tie:1", data_url: lowImg, sha256: lowSha, bytes: lowImg.length, updated_at_ms: tieTs },
  ]);
  assert.equal(tieLose.applied.length, 0);
  assert.equal(tieLose.skipped[0].reason, "tie_breaker_lost");

  // Delete at exact same ts beats active, and active at exact same ts cannot overwrite tombstone!
  const tieDel = store.deleteOwnerEntityAvatars([{ entity_id: "conv:tie:1", updated_at_ms: tieTs }]);
  assert.equal(tieDel.deleted.length, 1);
  const tieAfterDel = store.upsertOwnerEntityAvatars([
    { entity_id: "conv:tie:1", data_url: highImg, sha256: highSha, bytes: highImg.length, updated_at_ms: tieTs },
  ]);
  assert.equal(tieAfterDel.applied.length, 0);

  // 3. dot P1: 1023 + 1 concurrent offline additions converge via inbound headroom (local PUT still enforces hard maxActive)
  const smallMax = 4;
  const capStore = new RelayRingStore({ dbPath: path.join(tmpDir, "cap.sqlite") });
  t.after(() => capStore.close());
  for (let i = 1; i <= smallMax; i += 1) {
    const u = makeFakeWebpDataUrl(64, i);
    capStore.upsertOwnerEntityAvatars(
      [{ entity_id: `conv:cap:${i}`, data_url: u, sha256: sha256Hex(u), bytes: u.length, updated_at_ms: tieTs + i }],
      { maxActive: smallMax }
    );
  }
  const extraU = makeFakeWebpDataUrl(64, 99);
  assert.throws(
    () =>
      capStore.upsertOwnerEntityAvatars(
        [{ entity_id: "conv:cap:5", data_url: extraU, sha256: sha256Hex(extraU), bytes: extraU.length, updated_at_ms: tieTs + 5 }],
        { maxActive: smallMax }
      ),
    (err) => err?.code === "PROFILE_TOO_LARGE"
  );
  // Authenticated inbound peer sync merges the concurrent 5th avatar cleanly so both PCs converge identically!
  const inboundMerge = capStore.applyInboundOwnerEntityAvatarSync(
    [{ entity_id: "conv:cap:5", data_url: extraU, sha256: sha256Hex(extraU), bytes: extraU.length, updated_at_ms: tieTs + 5, deleted: false }],
    { maxActive: smallMax }
  );
  assert.equal(inboundMerge.applied.length, 1);
  assert.equal(inboundMerge.count, 5);

  // 4. P2-3: getLegacyFallbackEntityAvatars strictly respects maxTotalBytes even on entry #1
  const tightFallback = capStore.getLegacyFallbackEntityAvatars({ maxEntries: 64, maxTotalBytes: 40 });
  assert.equal(Object.keys(tightFallback).length, 0, "Entry #1 exceeding maxTotalBytes must NOT be included");

  // 5. P0-2: runRangeSync isolates msg_prof_* (batch=1) and msg_avatar_* (batch=4) from regular batches
  const fetchCallBatches = [];
  const fakeConnection = {
    sendRangeSyncReq: async (req) => {
      if (req.phase === "summary") {
        return {
          in_sync: false,
          diff_buckets: {
            1: [
              "msg_prof_1",
              "msg_prof_2",
              "msg_avatar_1",
              "msg_avatar_2",
              "msg_avatar_3",
              "msg_avatar_4",
              "msg_avatar_5",
              "msg_thumb_1",
            ],
          },
        };
      }
      if (req.phase === "fetch") {
        fetchCallBatches.push([...req.want_msg_ids]);
        return { envelopes: [] };
      }
      return {};
    },
  };
  await runRangeSync({
    connection: fakeConnection,
    ringStore: capStore,
    entities: [CATLINK_PEER_SYNC_ENTITY],
  });
  assert.deepEqual(fetchCallBatches, [
    ["msg_thumb_1"],
    ["msg_avatar_1", "msg_avatar_2", "msg_avatar_3", "msg_avatar_4"],
    ["msg_avatar_5"],
    ["msg_prof_1"],
    ["msg_prof_2"],
  ]);

  // 6. P1-6 & P1-5: Tail req_id 413 + dedupe/rate-limit + payload.meta oversize + non-string body marked ignored
  const pool = createFakePool({ ringStore: store });
  const responder = new CatLinkRpcResponder({
    pool,
    gateway: { broadcastExternalEvent: () => {}, dispatchInternal: async () => ({ status: 200, body: { ok: true } }) },
    authToken: AUTH_TOKEN,
    rpcEntity: CATLINK_RPC_ENTITY,
    ownerEntity: CATLINK_OWNER_ENTITY,
  });
  responder.start();
  t.after(() => responder.stop());

  // Tail req_id (Android/Rust sorted JSON puts "body" before "req_id")
  const tailBody = `{"body":"${"z".repeat(2 * 1024 * 1024 + 128)}","method":"PUT","path":"/api/v1/profile/sync","req_id":"rpc_tail_413_id"}`;
  pool.emit("message", {
    msg_id: "msg_tail_1",
    from_peer: "P_owner_mobile",
    target_entity: CATLINK_RPC_ENTITY,
    node_id: "aliyun-sh-1",
    payload: { op: CATLINK_OP_RPC_REQ, body: tailBody },
  });
  // Duplicate same oversize req_id MUST be deduped (only 1 reply)
  pool.emit("message", {
    msg_id: "msg_tail_2",
    from_peer: "P_owner_mobile",
    target_entity: CATLINK_RPC_ENTITY,
    node_id: "aliyun-sh-1",
    payload: { op: CATLINK_OP_RPC_REQ, body: tailBody },
  });
  // Oversize payload.meta fallback MUST also emit 413
  pool.emit("message", {
    msg_id: "msg_meta_big_1",
    from_peer: "P_owner_mobile",
    target_entity: CATLINK_RPC_ENTITY,
    node_id: "aliyun-sh-1",
    payload: {
      op: CATLINK_OP_RPC_REQ,
      meta: { req_id: "rpc_meta_oversize_413", pad: "m".repeat(2 * 1024 * 1024 + 64) },
    },
  });
  // Malformed non-string body on CATLINK_OP_AVATAR_SYNC & CATLINK_OP_THUMB_SYNC MUST be marked ignored (P1-5)
  pool.emit("message", {
    msg_id: "msg_avatar_nonstring_1",
    from_peer: "P_train",
    target_entity: CATLINK_PEER_SYNC_ENTITY,
    payload: { op: CATLINK_OP_AVATAR_SYNC, body: { bogus: true }, meta: { updated_at_ms: tieTs } },
  });
  pool.emit("message", {
    msg_id: "msg_thumb_nonstring_1",
    from_peer: "P_train",
    target_entity: CATLINK_PEER_SYNC_ENTITY,
    payload: { op: CATLINK_OP_THUMB_SYNC, body: 12345, meta: { updated_at_ms: tieTs } },
  });
  await new Promise((r) => setTimeout(r, 40));

  const tailReplies = pool.sentMessages.filter((m) => m.payload?.meta?.req_id === "rpc_tail_413_id");
  assert.equal(tailReplies.length, 1, "Tail req_id must trigger exactly 1 deduped 413 reply");
  assert.equal(tailReplies[0].payload.meta.status, 413);
  const metaReplies = pool.sentMessages.filter((m) => m.payload?.meta?.req_id === "rpc_meta_oversize_413");
  assert.equal(metaReplies.length, 1);
  assert.equal(metaReplies[0].payload.meta.status, 413);
  assert.equal(store.isIgnoredEphemeral("msg_avatar_nonstring_1"), true);
  assert.equal(store.isIgnoredEphemeral("msg_thumb_nonstring_1"), true);

  // Burst > 10 distinct oversize req_ids in 10s MUST be rate-limited at 10 total replies (already used 2 above -> max 8 more)
  for (let i = 0; i < 15; i += 1) {
    pool.emit("message", {
      msg_id: `msg_burst_${i}`,
      from_peer: "P_owner_mobile",
      target_entity: CATLINK_RPC_ENTITY,
      node_id: "aliyun-sh-1",
      payload: {
        op: CATLINK_OP_RPC_REQ,
        meta: { req_id: `rpc_burst_${i}` },
        body: "x".repeat(2 * 1024 * 1024 + 16),
      },
    });
  }
  await new Promise((r) => setTimeout(r, 40));
  const total413 = pool.sentMessages.filter((m) => m.payload?.meta?.status === 413);
  assert.equal(total413.length, 10, "Oversize 413 replies must be rate-limited to 10 per 10s window");
});
