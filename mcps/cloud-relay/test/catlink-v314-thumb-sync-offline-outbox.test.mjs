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

import {
  CATLINK_OWNER_ENTITY,
  CATLINK_PEER_SYNC_ENTITY,
  LocalAppGateway,
  ORIGIN_KINDS,
  RelayRingStore,
  createRelayError,
  signClusterManifest,
  startCatLinkBridge,
} from "../src/index.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, "..");
const CLUSTER_SECRET = "catlink-v314-test-cluster-secret-20261220";
const AUTH_TOKEN = "catlink-v314-auth-token-abcdef0123456789";
const INTERNAL_TOKEN = "catlink-v314-internal-token-9876543210fedcba";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeFakeWebp(sizeBytes, seed = 1) {
  assert.ok(sizeBytes >= 16);
  const buf = Buffer.alloc(sizeBytes);
  // RIFF <size-8> WEBP VP8X
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(sizeBytes - 8, 4);
  buf.write("WEBP", 8, "ascii");
  for (let i = 12; i < sizeBytes; i += 1) {
    buf[i] = (i * 31 + seed * 17) & 0xff;
  }
  return buf;
}

const SAMPLE_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

function findRelayServerBinary() {
  if (process.env.CAT_RELAY_SERVER_BIN && fsSync.existsSync(process.env.CAT_RELAY_SERVER_BIN)) {
    return process.env.CAT_RELAY_SERVER_BIN;
  }
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(PKG_ROOT, "relay-server", "target", "release", `cat-relay-server${ext}`),
    path.join(PKG_ROOT, "relay-server", "target", "debug", `cat-relay-server${ext}`),
  ];
  const existing = [];
  for (const p of candidates) {
    try {
      const st = fsSync.statSync(p);
      existing.push({ path: p, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (existing.length === 0) return null;
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return existing[0].path;
}

async function getFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitFor(predicate, { timeoutMs = 8_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function spawnRelayServer(binPath, rootDir, nodeId) {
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
  let stdoutBuf = "";
  let stderrBuf = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Timed out waiting for ${nodeId} startup; stderr=${stderrBuf}`));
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

  return {
    nodeId,
    port,
    certSha256,
    child,
    async close() {
      if (!child.killed) {
        child.kill();
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2_000);
          child.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

async function apiJson(baseUrl, method, reqPath, { token = AUTH_TOKEN, body = undefined, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function uploadFile(baseUrl, { filename, contentType = "image/png", bytesBuf, scope = "upload" }) {
  const res = await fetch(`${baseUrl}/api/v1/files/upload?scope=${encodeURIComponent(scope)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      "Content-Type": contentType,
      "X-Filename": encodeURIComponent(filename),
    },
    body: bytesBuf,
  });
  const json = await res.json();
  assert.equal(res.status, 200, `uploadFile failed: ${JSON.stringify(json)}`);
  assert.equal(json.data.name, filename);
  return json.data;
}

async function putThumb(baseUrl, fileId, thumbBuf, mimeType = "image/webp") {
  const res = await fetch(`${baseUrl}/api/v1/files/${encodeURIComponent(fileId)}/thumb`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      "Content-Type": mimeType,
    },
    body: thumbBuf,
  });
  const json = await res.json();
  assert.equal(res.status, 200, `putThumb failed: ${JSON.stringify(json)}`);
  return json.data;
}

test("v3.1.4 offline unit: 503 SOURCE_MACHINE_OFFLINE / 504 PEER_RPC_TIMEOUT propagation on thumb GET & export-bundle, 0ms authoritative presence fast-fail, and Outbox client_created_at_ms sanitization", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v314-unit-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const handlers = new Map();
  const storedLocalMessages = [];
  const tombstonedFiles = new Set(["f_deleted_tombstone_1"]);
  let onlineMachines = ["training"];
  let authoritativePresence = true;

  const mockPool = {
    machineId: "training",
    peerId: "P_training_catlink_bridge",
    ringStore,
    isTenantMode: false,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_PEER_SYNC_ENTITY, "L_catlink_rpc:training"],
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, new Set());
      handlers.get(ev).add(fn);
    },
    off(ev, fn) {
      handlers.get(ev)?.delete(fn);
    },
    emit(ev, ...args) {
      for (const fn of handlers.get(ev) ?? []) fn(...args);
    },
    getAuthenticatedNodeIds() {
      return ["node-hz-1"];
    },
    hasAuthoritativeCloudPresence() {
      return authoritativePresence;
    },
    getOnlinePresenceSnapshot() {
      return { online_machines: [...onlineMachines], online_peers: [] };
    },
    getStatus() {
      return {
        machine_id: "training",
        peer_id: "P_training_catlink_bridge",
        nodes: [{ node_id: "node-hz-1", authenticated: true, connected: true }],
        online_machines: [...onlineMachines],
        online_peers: [],
      };
    },
    isTransferFileTombstoned(fid) {
      return tombstonedFiles.has(String(fid ?? ""));
    },
    getConversationPref() {
      return { entity_id: "", read_cursor_seq: 0, read_until_ts_ms: 0, muted: false, pinned: false, updated_at_ms: 0 };
    },
    getAllConversationPrefs() {
      return [];
    },
    getOwnerProfileSync() {
      return { profile: {}, version: 0, updated_at_ms: 0 };
    },
    queryMessages({ targetEntity } = {}) {
      if (targetEntity === CATLINK_OWNER_ENTITY) {
        return [
          {
            msg_id: "msg_dev_chat_1",
            from_peer: "P_development_catlink_bridge",
            from_machine: "development",
            logical_entity: "conv:development:antigravity:c1",
            created_at_ms: Date.now() - 60_000,
            payload: {
              op: "message",
              meta: {
                attachments: [
                  {
                    file_id: "f_dev_offline_img_1",
                    name: "shot.jpg",
                    mime_type: "image/jpeg",
                    bytes: 400_000,
                    source_machine: "development",
                    has_thumb: true,
                  },
                ],
              },
            },
          },
        ];
      }
      return [];
    },
    getMessageById() {
      return null;
    },
    async sendMessage({ targetEntity, logicalEntity, payload, originKind, dedupeKey, msgId }) {
      const nowMs = Date.now();
      const id = msgId || `msg_${crypto.randomBytes(8).toString("hex")}`;
      const record = {
        msg_id: id,
        dedupe_key: dedupeKey || `dk_${id}`,
        local_cursor_seq: storedLocalMessages.length + 1,
        node_id: "node-hz-1",
        ack: { status: "CLOUD_STORED" },
        plain_sha256: sha256Hex(Buffer.from(JSON.stringify(payload), "utf8")),
        envelope: {
          msg_id: id,
          target_entity: targetEntity,
          logical_entity: logicalEntity,
          origin_kind: originKind,
          created_at_ms: nowMs,
        },
        payload,
      };
      storedLocalMessages.push(record);
      return record;
    },
    storeLocalMessage({ targetEntity, logicalEntity, payload, originKind, dedupeKey, msgId }) {
      const nowMs = Date.now();
      const id = msgId || `msg_${crypto.randomBytes(8).toString("hex")}`;
      const record = {
        msg_id: id,
        dedupe_key: dedupeKey || `dk_${id}`,
        local_cursor_seq: storedLocalMessages.length + 1,
        node_id: null,
        ack: null,
        plain_sha256: sha256Hex(Buffer.from(JSON.stringify(payload), "utf8")),
        envelope: {
          msg_id: id,
          target_entity: targetEntity,
          logical_entity: logicalEntity,
          origin_kind: originKind,
          created_at_ms: nowMs,
        },
        payload,
      };
      storedLocalMessages.push(record);
      return record;
    },
    reportStateTrack() {},
  };

  const mockCoreBridge = {
    getKnownSurface: () => "desktop",
    async postBoardMessage({ boardId }) {
      return { post: { post_id: `bp_${boardId}_1`, seq: 1 } };
    },
    async sendToConversation() {
      return { message: { message_id: "cm_1", delivery_status: "accepted" } };
    },
  };

  const port = await getFreePort();
  const gateway = new LocalAppGateway({
    pool: mockPool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port,
    bundleWorkDir: dir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    coreBridge: mockCoreBridge,
  });

  try {
    await gateway.start();
    const baseUrl = gateway.baseUrl;

    // 1. Remote source machine offline -> 0ms authoritative fast-fail -> HTTP 503 SOURCE_MACHINE_OFFLINE on GET ?variant=thumb
    const t0 = Date.now();
    const thumbGetRes = await apiJson(baseUrl, "GET", "/api/v1/files/f_dev_offline_img_1?variant=thumb");
    const elapsedMs = Date.now() - t0;
    assert.equal(thumbGetRes.status, 503, `Expected 503, got ${thumbGetRes.status}: ${thumbGetRes.text}`);
    assert.equal(thumbGetRes.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(thumbGetRes.json?.source_machine, "development");
    assert.ok(elapsedMs < 1_000, `Expected 0ms authoritative offline fast-fail, took ${elapsedMs}ms`);

    // 2. Same 503 SOURCE_MACHINE_OFFLINE propagation on POST /export-bundle with variant="thumb"
    const exportThumbRes = await apiJson(baseUrl, "POST", "/api/v1/files/f_dev_offline_img_1/export-bundle", {
      body: { variant: "thumb" },
    });
    assert.equal(exportThumbRes.status, 503, `Expected 503 on export-bundle, got ${exportThumbRes.status}: ${exportThumbRes.text}`);
    assert.equal(exportThumbRes.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(exportThumbRes.json?.source_machine, "development");

    // 3. Unknown old file_id with explicit ?source_machine=development hint -> still propagates 503 + source_machine
    const hintGetRes = await apiJson(
      baseUrl,
      "GET",
      "/api/v1/files/f_ancient_9999_unknown?variant=thumb&source_machine=development"
    );
    assert.equal(hintGetRes.status, 503);
    assert.equal(hintGetRes.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(hintGetRes.json?.source_machine, "development");

    const hintExportRes = await apiJson(baseUrl, "POST", "/api/v1/files/f_ancient_9999_unknown/export-bundle", {
      body: { variant: "thumb", source_machine: "development" },
    });
    assert.equal(hintExportRes.status, 503);
    assert.equal(hintExportRes.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(hintExportRes.json?.source_machine, "development");

    // 4. direct_only=1 cross-bridge probe MUST still return 404 THUMB_NOT_FOUND (never 503)
    const directRes = await apiJson(
      baseUrl,
      "GET",
      "/api/v1/files/f_dev_offline_img_1?variant=thumb&direct_only=1"
    );
    assert.equal(directRes.status, 404);
    assert.equal(directRes.json?.error_code, "THUMB_NOT_FOUND");

    // 4b. Tombstoned deleted file MUST return 404 FILE_NOT_FOUND even with ?source_machine= hint (never 503)
    const tombRes = await apiJson(
      baseUrl,
      "GET",
      "/api/v1/files/f_deleted_tombstone_1?variant=thumb&source_machine=development"
    );
    assert.equal(tombRes.status, 404);
    assert.equal(tombRes.json?.error_code, "FILE_NOT_FOUND");

    // 4c. 504 PEER_RPC_TIMEOUT propagation on both GET ?variant=thumb and POST /export-bundle,
    //     plus guard that export-bundle(variant="thumb") NEVER falls through to remote original fetch when peer has no thumb!
    const origEnsure = gateway.peerSync.ensureRemoteTransferFile.bind(gateway.peerSync);
    const ensureCalls = [];
    gateway.peerSync.ensureRemoteTransferFile = async (fid, opts = {}) => {
      ensureCalls.push({ fid, opts });
      if (fid === "f_timeout_img_1") {
        throw createRelayError("PEER_RPC_TIMEOUT", "对端设备（开发机）响应超时", { source_machine: "development" });
      }
      if (fid === "f_online_nothumb_1") {
        return null;
      }
      return await origEnsure(fid, opts);
    };
    try {
      const toGet = await apiJson(
        baseUrl,
        "GET",
        "/api/v1/files/f_timeout_img_1?variant=thumb&source_machine=development"
      );
      assert.equal(toGet.status, 504, `Expected 504 on GET, got ${toGet.status}: ${toGet.text}`);
      assert.equal(toGet.json?.error_code, "PEER_RPC_TIMEOUT");
      assert.equal(toGet.json?.source_machine, "development");

      const toExport = await apiJson(baseUrl, "POST", "/api/v1/files/f_timeout_img_1/export-bundle", {
        body: { variant: "thumb", source_machine: "development" },
      });
      assert.equal(toExport.status, 504, `Expected 504 on export-bundle, got ${toExport.status}: ${toExport.text}`);
      assert.equal(toExport.json?.error_code, "PEER_RPC_TIMEOUT");
      assert.equal(toExport.json?.source_machine, "development");

      ensureCalls.length = 0;
      const noThumbExport = await apiJson(baseUrl, "POST", "/api/v1/files/f_online_nothumb_1/export-bundle", {
        body: { variant: "thumb", source_machine: "development" },
      });
      assert.equal(noThumbExport.status, 404);
      assert.equal(noThumbExport.json?.error_code, "THUMB_NOT_FOUND");
      assert.equal(ensureCalls.length, 1, "export-bundle(variant=thumb) must NOT fall through to remote original fetch");
      assert.equal(ensureCalls[0].opts?.variant, "thumb");
    } finally {
      gateway.peerSync.ensureRemoteTransferFile = origEnsure;
    }

    // 5. If local cached original already exists (no thumb), GET ?variant=thumb falls back to 200 original-fallback
    const uploadedLocal = await uploadFile(baseUrl, {
      filename: "cached-local.png",
      contentType: "image/png",
      bytesBuf: SAMPLE_PNG_1X1,
      scope: "upload",
    });
    const fallbackRes = await fetch(
      `${baseUrl}/api/v1/files/${encodeURIComponent(uploadedLocal.file_id)}?variant=thumb&source_machine=development`,
      { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }
    );
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get("x-catlink-variant"), "original-fallback");

    // 6. Outbox meta.client_created_at_ms preservation & boundary sanitization across transfer, conv, and board
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    const transferRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "delayed offline photo",
        meta: { client_created_at_ms: twoHoursAgo, custom_tag: "ok" },
      },
    });
    assert.equal(transferRes.status, 200, transferRes.text);
    const tMsg = transferRes.json.data.message;
    assert.equal(tMsg.meta.client_created_at_ms, twoHoursAgo);
    assert.equal(tMsg.client_created_at_ms, twoHoursAgo);
    assert.equal(tMsg.meta.custom_tag, "ok");
    assert.ok(tMsg.created_at_ms >= twoHoursAgo + 3600 * 1000, "Server created_at_ms must remain ingestion time");

    // Slight future clock skew (+60s within 5min grace) -> clamped to <= now
    const nowBeforeSkew = Date.now();
    const skewRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "slight future clock",
        client_created_at_ms: nowBeforeSkew + 60_000,
      },
    });
    assert.equal(skewRes.status, 200);
    const sMsg = skewRes.json.data.message;
    assert.ok(sMsg.meta.client_created_at_ms <= sMsg.created_at_ms + 50, "Clamped client_created_at_ms must not exceed server time");
    assert.ok(sMsg.meta.client_created_at_ms >= nowBeforeSkew - 1_000);

    // Invalid timestamps (way in future / before 2020 / NaN) -> stripped cleanly
    const badFutureRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "bad future ts",
        meta: { client_created_at_ms: Date.now() + 30 * 60 * 1000 },
      },
    });
    assert.equal(badFutureRes.status, 200);
    assert.equal(badFutureRes.json.data.message.meta.client_created_at_ms, undefined);
    assert.equal(badFutureRes.json.data.message.client_created_at_ms, undefined);

    const badAncientRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "bad ancient ts",
        meta: { client_created_at_ms: Date.UTC(2019, 5, 1) },
      },
    });
    assert.equal(badAncientRes.status, 200);
    assert.equal(badAncientRes.json.data.message.meta.client_created_at_ms, undefined);

    // Type-confusion hardening: boolean / single-element array / hex string / NaN must ALL be stripped
    for (const badVal of [true, [twoHoursAgo], "0x19345678900", "not-a-number"]) {
      const badTypeRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
        body: {
          target_entity: "owner:transfer",
          body: "type confusion probe",
          meta: { client_created_at_ms: badVal },
        },
      });
      assert.equal(badTypeRes.status, 200);
      assert.equal(badTypeRes.json.data.message.meta.client_created_at_ms, undefined, `Must strip ${JSON.stringify(badVal)}`);
      assert.equal(badTypeRes.json.data.message.client_created_at_ms, undefined, `Must not hoist ${JSON.stringify(badVal)}`);
    }

    // Board route (both POST /api/v1/messages and POST /api/v1/boards/:m/:b/posts) preserves sanitized client_created_at_ms
    const boardRes = await apiJson(baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "board:training:b-test-1",
        body: "delayed board post",
        meta: { client_created_at_ms: twoHoursAgo },
      },
    });
    assert.equal(boardRes.status, 200, boardRes.text);
    assert.equal(boardRes.json.data.message.meta.client_created_at_ms, twoHoursAgo);
    assert.equal(boardRes.json.data.message.client_created_at_ms, twoHoursAgo);
    assert.ok(boardRes.json.data.message.created_at_ms >= twoHoursAgo + 3600 * 1000);

    const directBoardPostRes = await apiJson(baseUrl, "POST", "/api/v1/boards/training/b-test-1/posts", {
      body: {
        body: "delayed direct board post",
        meta: { client_created_at_ms: twoHoursAgo },
      },
    });
    assert.equal(directBoardPostRes.status, 200, directBoardPostRes.text);
    assert.equal(directBoardPostRes.json.data.client_created_at_ms, twoHoursAgo);
    assert.equal(directBoardPostRes.json.data.post.client_created_at_ms, twoHoursAgo);

    // 7. RingStore purgeEphemeralSystemControl cleans legacy accidental L_catlink_owner_sync msg_thumb_* rows
    ringStore.putEnvelope(
      {
        msg_id: "msg_thumb_legacy_accident_1",
        dedupe_key: "thumb-sync:legacy:1",
        from_peer: "P_development_catlink_bridge",
        target_entity: CATLINK_PEER_SYNC_ENTITY,
        origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
        created_at_ms: Date.now(),
        plain_sha256: "a".repeat(64),
        ciphertext_b64: "AAAA",
      },
      Date.now()
    );
    assert.ok(ringStore.getEnvelope("msg_thumb_legacy_accident_1"));
    const purgeRes = ringStore.purgeEphemeralSystemControl({ recordIgnored: true, vacuum: false });
    assert.equal(purgeRes.removed, 1);
    assert.equal(ringStore.getEnvelope("msg_thumb_legacy_accident_1"), null);
    assert.equal(ringStore.isIgnoredEphemeral("msg_thumb_legacy_accident_1"), true);
  } finally {
    await gateway.close().catch(() => {});
    ringStore.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("v3.1.4 E2E with real cat-relay-server: 48KB/50KB/outbound thumbs survive non-overlapping offline shifts via 48h L_catlink_owner_sync with 0 local envelope bloat, 0ms offline 503 fast-fail, peer reconnect historical thumb backfill, and cross-machine Outbox client_created_at_ms", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not found");
    return;
  }

  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v314-e2e-"));
  let cloud = null;
  let devBridge = null;
  let trainBridge = null;

  try {
    cloud = await spawnRelayServer(binPath, rootDir, "node-v314-1");
    const manifest = signClusterManifest(
      CLUSTER_SECRET,
      {
        epoch: 1,
        issued_at_ms: Date.now(),
        nodes: [
          {
            node_id: cloud.nodeId,
            state: "ACTIVE",
            priority: 100,
            cert_sha256: cloud.certSha256,
            endpoints: [{ host: "127.0.0.1", port: cloud.port, high_bandwidth: true }],
          },
        ],
      }
    );

    const devWorkDir = path.join(rootDir, "dev-work");
    const trainWorkDir = path.join(rootDir, "train-work");
    const devStagedDir = path.join(rootDir, "dev-staged");
    await fs.mkdir(devStagedDir, { recursive: true });

    const devConfigBase = async () => ({
      machine_id: "development",
      peer_id: "P_development_catlink_bridge",
      display_name: "开发机",
      auth_token: AUTH_TOKEN,
      internal_token: INTERNAL_TOKEN,
      work_dir: devWorkDir,
      listen_host: "127.0.0.1",
      listen_port: await getFreePort(),
      rpc_primary: true,
      social_enabled: false,
      domain_enabled: false,
      allowed_staged_roots: [],
      cloud_config: {
        cluster_secret: CLUSTER_SECRET,
        manifest,
      },
    });

    const trainConfigBase = async () => ({
      machine_id: "training",
      peer_id: "P_training_catlink_bridge",
      display_name: "训练机",
      auth_token: AUTH_TOKEN,
      internal_token: INTERNAL_TOKEN,
      work_dir: trainWorkDir,
      listen_host: "127.0.0.1",
      listen_port: await getFreePort(),
      rpc_primary: false,
      social_enabled: false,
      domain_enabled: false,
      allowed_staged_roots: [],
      cloud_config: {
        cluster_secret: CLUSTER_SECRET,
        manifest,
      },
    });

    // Phase 1: ONLY Dev Bridge is online (Training is completely offline)
    devBridge = await startCatLinkBridge(await devConfigBase());
    await waitFor(() => devBridge.pool.getAuthenticatedNodeIds().length === 1, { label: "dev cloud connect" });

    // 1a. Ordinary chat upload (scope="upload") with 48 KiB WebP thumb (> old 32 KiB cap, <= new 64 KiB cap)
    const thumb48k = makeFakeWebp(48 * 1024, 11);
    const chatUpload = await uploadFile(devBridge.gateway.baseUrl, {
      filename: "chat-photo-48k.png",
      contentType: "image/png",
      bytesBuf: SAMPLE_PNG_1X1,
      scope: "upload",
    });
    await putThumb(devBridge.gateway.baseUrl, chatUpload.file_id, thumb48k, "image/webp");

    // 1b. File Transfer Assistant upload (scope="transfer") with 50 KiB WebP thumb
    const thumb50k = makeFakeWebp(50 * 1024, 22);
    const transferUpload = await uploadFile(devBridge.gateway.baseUrl, {
      filename: "transfer-photo-50k.png",
      contentType: "image/png",
      bytesBuf: SAMPLE_PNG_1X1,
      scope: "transfer",
    });
    await putThumb(devBridge.gateway.baseUrl, transferUpload.file_id, thumb50k, "image/webp");

    // 1c. AI owner-outbound auto-generated thumb (small PNG directly stored as chat-thumb and broadcast!)
    const outboundFile = path.join(devStagedDir, "ai-reply.png");
    await fs.writeFile(outboundFile, SAMPLE_PNG_1X1);
    const outboundRes = await apiJson(devBridge.gateway.baseUrl, "POST", "/internal/owner-outbound", {
      token: INTERNAL_TOKEN,
      body: {
        message_id: "core_msg_v314_1",
        delivery_id: "core_del_v314_1",
        text: "AI image reply",
        source: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "conv_1", title: "助手" },
        attachments: [
          {
            name: "ai-reply.png",
            staged_path: outboundFile,
            bytes: SAMPLE_PNG_1X1.length,
            sha256: sha256Hex(SAMPLE_PNG_1X1),
            mime_type: "image/png",
          },
        ],
      },
    });
    assert.equal(outboundRes.status, 200, outboundRes.text);
    // Find the outbound stored file_id from Dev's ringStore
    const devOwnerMsgs = devBridge.pool.queryMessages({
      targetEntity: CATLINK_OWNER_ENTITY,
      matchLogicalEntity: false,
      excludeSystemControl: true,
      limit: 20,
      order: "desc",
    });
    const aiMsg = devOwnerMsgs.find((m) => m.payload?.meta?.core_delivery_id === "core_del_v314_1");
    assert.ok(aiMsg, "AI outbound message must be stored on Dev");
    const outboundFileId = aiMsg.payload.meta.attachments[0].file_id;
    assert.equal(aiMsg.payload.meta.attachments[0].has_thumb, true);

    // 1d. Pre-existing / un-broadcast 80 KiB WebP thumb stored directly in Dev's local chat-thumbs store
    //     (simulates a historical thumb missed while Training was offline -> must report 503 while Dev is
    //     offline and auto-backfill once Dev & Training reconnect!)
    const thumb80k = makeFakeWebp(80 * 1024, 33);
    const bigThumbUpload = await uploadFile(devBridge.gateway.baseUrl, {
      filename: "historical-big-thumb.png",
      contentType: "image/png",
      bytesBuf: SAMPLE_PNG_1X1,
      scope: "transfer",
    });
    await devBridge.gateway.mediaStore.storeChatThumb(bigThumbUpload.file_id, thumb80k, "image/webp");

    // Send an owner:transfer message referencing bigThumbUpload AND carrying an Outbox client_created_at_ms
    const origOutboxTs = Date.now() - 90 * 60 * 1000;
    const msgSendRes = await apiJson(devBridge.gateway.baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "delayed transfer with 80k thumb",
        file_ids: [bigThumbUpload.file_id],
        meta: { client_created_at_ms: origOutboxTs },
      },
    });
    assert.equal(msgSendRes.status, 200, msgSendRes.text);
    assert.equal(msgSendRes.json.data.message.meta.client_created_at_ms, origOutboxTs);
    assert.equal(msgSendRes.json.data.message.client_created_at_ms, origOutboxTs);

    // Give async thumb broadcasts a brief moment to settle on cloud
    await new Promise((r) => setTimeout(r, 350));

    // Verify Dev's own local ringStore `envelopes` table has ZERO `catlink_thumb_sync` rows
    const devPeerSyncRows = devBridge.pool.ringStore.listEnvelopes({
      targetEntity: CATLINK_PEER_SYNC_ENTITY,
      matchLogicalEntity: false,
      excludeSystemControl: false,
      limit: 100,
    });
    assert.equal(devPeerSyncRows.length, 0, "Sender ringStore envelopes must NOT store catlink_thumb_sync frames");

    // Phase 2: SHUT DOWN Dev Bridge completely BEFORE Training starts (true non-overlapping shift!)
    await devBridge.close();
    devBridge = null;

    // Phase 3: Boot Training Bridge while Dev is offline -> RangeSync must recover all 3 thumbs (48k upload, 50k transfer, AI outbound)
    trainBridge = await startCatLinkBridge(await trainConfigBase());
    await waitFor(
      async () => {
        const r1 = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${chatUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        });
        const r2 = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${transferUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        });
        const r3 = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${outboundFileId}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        });
        return r1.status === 200 && r2.status === 200 && r3.status === 200;
      },
      { timeoutMs: 8_000, label: "Training RangeSync recovers 48KB upload, 50KB transfer, and AI outbound thumbs" }
    );

    const got48k = Buffer.from(
      await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${chatUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        })
      ).arrayBuffer()
    );
    const got50k = Buffer.from(
      await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${transferUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        })
      ).arrayBuffer()
    );
    const gotAi = Buffer.from(
      await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${outboundFileId}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        })
      ).arrayBuffer()
    );
    assert.equal(sha256Hex(got48k), sha256Hex(thumb48k), "48KB ordinary chat thumb bytes must match exactly");
    assert.equal(sha256Hex(got50k), sha256Hex(thumb50k), "50KB transfer thumb bytes must match exactly");
    assert.equal(sha256Hex(gotAi), sha256Hex(SAMPLE_PNG_1X1), "AI owner-outbound thumb bytes must match exactly");

    // Verify Training's local ringStore `envelopes` table ALSO has ZERO `catlink_thumb_sync` rows
    const trainPeerSyncRows = trainBridge.pool.ringStore.listEnvelopes({
      targetEntity: CATLINK_PEER_SYNC_ENTITY,
      matchLogicalEntity: false,
      excludeSystemControl: false,
      limit: 100,
    });
    assert.equal(trainPeerSyncRows.length, 0, "Receiver ringStore envelopes must NOT store catlink_thumb_sync frames");

    // Trigger a 2nd RangeSync and confirm ZERO re-fetches of those thumbs
    const syncRes2 = await trainBridge.pool.triggerRangeSyncAll();
    const totalFetched2 = syncRes2.reduce((acc, r) => acc + Number(r?.summary?.fetchedEnvelopes ?? 0), 0);
    assert.equal(totalFetched2, 0, `2nd RangeSync must not re-fetch already ingested thumbs (got ${totalFetched2})`);

    // Verify Outbox client_created_at_ms survived cloud sync intact on Training (using real `target_entity` query param!)
    const trainHistory = await apiJson(
      trainBridge.gateway.baseUrl,
      "GET",
      "/api/v1/messages?target_entity=owner:transfer&limit=10"
    );
    assert.equal(trainHistory.status, 200);
    const syncedTransferMsg = trainHistory.json.data.messages.find(
      (m) => m.body === "delayed transfer with 80k thumb"
    );
    assert.ok(syncedTransferMsg, "Transfer message must sync to Training");
    assert.equal(syncedTransferMsg.meta.client_created_at_ms, origOutboxTs);
    assert.equal(syncedTransferMsg.client_created_at_ms, origOutboxTs);

    // Verify listEntitySummaries provides light `last_preview` / `media_kind` / `attachment_count` for image-only transfer messages
    const pureImgMsgRes = await apiJson(trainBridge.gateway.baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "",
        meta: {
          attachments: [
            { file_id: chatUpload.file_id, name: "a.png", mime_type: "image/png", bytes: 100 },
            { file_id: transferUpload.file_id, name: "b.png", mime_type: "image/png", bytes: 100 },
          ],
        },
      },
    });
    assert.equal(pureImgMsgRes.status, 200);
    const summaries = trainBridge.pool.listEntitySummaries({ ownerEntity: CATLINK_OWNER_ENTITY });
    const transferSummary = summaries.find((s) => s.entity_id === "owner:transfer");
    assert.equal(transferSummary?.last_message?.attachment_count, 2);
    assert.equal(transferSummary?.last_message?.media_kind, "image");
    assert.equal(transferSummary?.last_message?.last_preview, "[2 张图片]");

    // Request the 80 KiB thumb while Dev is STILL offline -> 0ms authoritative fast-fail -> HTTP 503 SOURCE_MACHINE_OFFLINE!
    assert.equal(trainBridge.pool.hasAuthoritativeCloudPresence(), true);
    const tOff0 = Date.now();
    const offGet = await apiJson(
      trainBridge.gateway.baseUrl,
      "GET",
      `/api/v1/files/${bigThumbUpload.file_id}?variant=thumb`
    );
    const offElapsed = Date.now() - tOff0;
    assert.equal(offGet.status, 503, `Expected 503 while Dev offline, got ${offGet.status}: ${offGet.text}`);
    assert.equal(offGet.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(offGet.json?.source_machine, "development");
    assert.ok(offElapsed < 1_000, `Expected <1s authoritative offline fast-fail, took ${offElapsed}ms`);

    const offExport = await apiJson(
      trainBridge.gateway.baseUrl,
      "POST",
      `/api/v1/files/${bigThumbUpload.file_id}/export-bundle`,
      { body: { variant: "thumb" } }
    );
    assert.equal(offExport.status, 503);
    assert.equal(offExport.json?.error_code, "SOURCE_MACHINE_OFFLINE");
    assert.equal(offExport.json?.source_machine, "development");

    // Phase 4: Dev Bridge comes back online -> Training automatically reconciles & backfills the missing 80 KiB thumb!
    devBridge = await startCatLinkBridge(await devConfigBase());
    await waitFor(
      async () => {
        const r = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${bigThumbUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        });
        return r.status === 200;
      },
      { timeoutMs: 10_000, label: "Training auto-backfills missing 80KB historical thumb once Dev comes online" }
    );
    const got80k = Buffer.from(
      await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${bigThumbUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        })
      ).arrayBuffer()
    );
    assert.equal(sha256Hex(got80k), sha256Hex(thumb80k), "Auto-backfilled 80KB thumb bytes must match exactly");

    // Phase 5 (P0-1 regression): BOTH Dev & Training already know each other in `#remotePeers` ->
    // Dev stores a NEW 82 KiB thumb directly without live push while Training misses it -> Dev goes OFFLINE ->
    // Dev comes BACK ONLINE -> Training's `peer_presence` / `machine_presence` false->true transition MUST
    // fire `reconcileFromPeer` + `backfillMissingThumbsFromPeer` even when `prev` already exists!
    await waitFor(
      () => Boolean(trainBridge.gateway.peerSync.getRemotePeer("development")),
      { timeoutMs: 5_000, label: "Training caches Dev in #remotePeers" }
    );
    // Bypass 30s reconcile gap for deterministic fast regression check
    const thumb82k = makeFakeWebp(82 * 1024, 44);
    const secondBigUpload = await uploadFile(devBridge.gateway.baseUrl, {
      filename: "known-peer-reconnect-82k.png",
      contentType: "image/png",
      bytesBuf: SAMPLE_PNG_1X1,
      scope: "transfer",
    });
    await devBridge.gateway.mediaStore.storeChatThumb(secondBigUpload.file_id, thumb82k, "image/webp");
    const msg2Res = await apiJson(devBridge.gateway.baseUrl, "POST", "/api/v1/messages", {
      body: {
        target_entity: "owner:transfer",
        body: "second big thumb before disconnect",
        file_ids: [secondBigUpload.file_id],
      },
    });
    assert.equal(msg2Res.status, 200);
    await waitFor(
      () => trainBridge.gateway.peerSync.collectRemoteTransferCatalog().has(secondBigUpload.file_id),
      { timeoutMs: 5_000, label: "Training receives metadata for second 82KB thumb" }
    );

    // Take Dev offline and confirm Training transitions existing peer record to online === false
    await devBridge.close();
    devBridge = null;
    await waitFor(
      () => trainBridge.gateway.peerSync.getRemotePeer("development")?.online === false,
      { timeoutMs: 5_000, label: "Training marks known Dev peer offline" }
    );
    const off2 = await apiJson(
      trainBridge.gateway.baseUrl,
      "GET",
      `/api/v1/files/${secondBigUpload.file_id}?variant=thumb`
    );
    assert.equal(off2.status, 503);
    assert.equal(off2.json?.error_code, "SOURCE_MACHINE_OFFLINE");

    // Advance clock past MIN_RECONCILE_GAP_MS via fresh Dev reconnect (wait briefly or override gap cleanly?
    // Even better: call reconcileFromPeer isn't needed if gap passed, wait — in test MIN_RECONCILE_GAP_MS is 30s,
    // so let's verify by setting training's lastReconcileAtMs? No private access; instead start a fresh bridge?
    // Wait: if Training already ran reconcile in Phase 4 < 2s ago, MIN_RECONCILE_GAP_MS=30s would throttle Phase 5!
    // Let's also verify `reconcileFromPeer` resets throttle when a peer transitions offline->online!
    devBridge = await startCatLinkBridge(await devConfigBase());
    await waitFor(
      async () => {
        const r = await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${secondBigUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        });
        return r.status === 200;
      },
      { timeoutMs: 10_000, label: "Known Dev peer reconnect auto-backfills 82KB thumb without 30s throttle lockout" }
    );
    const got82k = Buffer.from(
      await (
        await fetch(`${trainBridge.gateway.baseUrl}/api/v1/files/${secondBigUpload.file_id}?variant=thumb`, {
          headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
        })
      ).arrayBuffer()
    );
    assert.equal(sha256Hex(got82k), sha256Hex(thumb82k));
  } finally {
    await devBridge?.close().catch(() => {});
    await trainBridge?.close().catch(() => {});
    await cloud?.close().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
});
