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
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  CommunicationCoreBridge,
  LocalAppGateway,
  NODE_STATES,
  ORIGIN_KINDS,
  RelayRingStore,
  buildCrossPlatformGoldenVectors,
  computeAuthHmac,
  computeRpcTokenProof,
  computeRpcTokenProofV2,
  computeSyncProof,
  decryptRelayPayload,
  discoverPhysicalLanIpv4s,
  signClusterManifest,
  startCatLinkBridge,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_RELAY_ROOT = path.resolve(__dirname, "..");

function findRelayServerBinary() {
  const exe = process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server";
  const candidates = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "release", exe),
    path.join(os.tmpdir(), "cloud-relay-cargo-target", "debug", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "release", exe),
    path.join(CLOUD_RELAY_ROOT, "relay-server", "target", "debug", exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function startRealRelayNode({ binPath, nodeId, dataDir, clusterSecret }) {
  await fs.mkdir(dataDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--node-id",
      nodeId,
      "--listen",
      "127.0.0.1:0",
      "--data-dir",
      dataDir,
      "--cluster-secret",
      clusterSecret,
      "--priority",
      "100",
      "--worker-threads",
      "2",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  const stderrLines = [];
  const rlErr = readline.createInterface({ input: proc.stderr });
  rlErr.on("line", (l) => stderrLines.push(l));

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout starting ${nodeId}: ${stderrLines.join(" | ")}`)), 10_000);
    const rlOut = readline.createInterface({ input: proc.stdout });
    rlOut.on("line", (line) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed?.event === "listening") {
          clearTimeout(timer);
          rlOut.close();
          resolve(parsed);
        }
      } catch {}
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rlOut.close();
      reject(new Error(`${nodeId} exited (${code}): ${stderrLines.join(" | ")}`));
    });
  });

  const parts = String(info.listen).split(":");
  const port = Number(parts[parts.length - 1]);
  return {
    nodeId,
    port,
    certSha256: info.cert_sha256,
    descriptor: {
      node_id: nodeId,
      endpoints: [{ host: "127.0.0.1", port, high_bandwidth: true }],
      cert_sha256: info.cert_sha256,
      state: NODE_STATES.ACTIVE,
      priority: 100,
    },
    async stop() {
      rlErr.close();
      if (proc.exitCode === null) {
        proc.kill();
        await new Promise((r) => {
          const t = setTimeout(r, 2000);
          proc.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
  };
}

async function waitFor(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(40);
  }
  throw new Error("waitFor timeout");
}

test("CatLink v1.1 Gateway: pagination, streaming upload/multipart/XSS, restart anti-bloat, owner-outbound hardening & inbox badge reset", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v11-local-"));
  const stagedRoot = path.join(tmpDir, "allowed-staged");
  const outsideDir = path.join(tmpDir, "outside-forbidden");
  const uploadRoot = path.join(tmpDir, "uploads");
  const bundleCacheRoot = path.join(tmpDir, "preview-cache");
  await fs.mkdir(stagedRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  const clusterSecret = "demo-catlink-test-secret-000000000000";
  const authToken = "demo-app-token-00000000";
  const internalToken = "demo-internal-core-token-0000000000";

  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret,
    ringStore: ring,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });

  const makeGateway = () =>
    new LocalAppGateway({
      pool,
      authToken,
      internalToken,
      host: "127.0.0.1",
      port: 0,
      bundleWorkDir: tmpDir,
      uploadRoot,
      bundleCacheRoot,
      maxUploadBytes: 32 * 1024,
      uploadCacheBudgetBytes: 44 * 1024, // intentionally tight to prove LRU eviction
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      allowedStagedRoots: [stagedRoot],
      pairingProvider: async ({ epoch }) => ({
        version: 1,
        endpoints: [],
        auth_token: authToken,
        owner_peer_id: CATLINK_OWNER_ENTITY,
        qr_text: JSON.stringify({ version: 1, endpoints: [], auth_token: authToken }),
        uri: "catlink://pair/v1?cluster=demo#k=demo",
        payload: { v: 1, epoch, sni: "catrelay-v1.internal" },
      }),
    });

  let gateway = makeGateway();

  try {
    await gateway.start();
    const base = gateway.baseUrl;
    const headers = { Authorization: `Bearer ${authToken}` };

    // 1. Health, Pairing, and Query-Token Prohibition on JSON APIs
    const health = await (await fetch(`${base}/api/v1/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, "1.7");

    const queryTokenJsonApi = await fetch(`${base}/api/v1/status?token=${authToken}`);
    assert.equal(queryTokenJsonApi.status, 401, "Standard JSON API must reject ?token= query auth");

    const statusRes = await (await fetch(`${base}/api/v1/status`, { headers })).json();
    assert.equal(statusRes.ok, true);
    assert.ok(statusRes.data.ring_stats, "ring_stats alias must be present for UI");
    assert.ok(statusRes.data.lan_mesh, "lan_mesh field must be present for UI");

    const pairRes = await (await fetch(`${base}/api/v1/pairing/qr`, { headers })).json();
    assert.equal(pairRes.ok, true);
    assert.equal(pairRes.data.payload.sni, "catrelay-v1.internal");
    assert.equal(pairRes.data.version, 1);

    // 2. Pagination with before_cursor & latest=1
    for (let i = 1; i <= 7; i++) {
      pool.storeLocalMessage({
        targetEntity: "conv:development:antigravity:demo-chat",
        payload: { op: "message", body: `msg-${i}` },
        originKind: ORIGIN_KINDS.HUMAN_OWNER,
        createdAtMs: 1796390000000 + i * 1000,
      });
    }
    const page1 = await (
      await fetch(`${base}/api/v1/messages?target_entity=conv:development:antigravity:demo-chat&limit=3&latest=1`, { headers })
    ).json();
    assert.deepEqual(page1.data.messages.map((m) => m.body), ["msg-5", "msg-6", "msg-7"]);
    assert.equal(page1.data.has_more, true);

    const page2 = await (
      await fetch(
        `${base}/api/v1/messages?target_entity=conv:development:antigravity:demo-chat&limit=3&before_cursor=${page1.data.oldest_cursor}`,
        { headers }
      )
    ).json();
    assert.deepEqual(page2.data.messages.map((m) => m.body), ["msg-2", "msg-3", "msg-4"]);
    assert.equal(page2.data.has_more, true);

    const page3 = await (
      await fetch(
        `${base}/api/v1/messages?target_entity=conv:development:antigravity:demo-chat&limit=3&before_cursor=${page2.data.oldest_cursor}`,
        { headers }
      )
    ).json();
    assert.deepEqual(page3.data.messages.map((m) => m.body), ["msg-1"]);
    assert.equal(page3.data.has_more, false);

    // 3. Streaming raw binary upload with encoded CJK X-File-Name + preserved .png extension + Range 206 + CSP/Referrer headers
    const pngPayload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(16 * 1024, 0x41)]);
    const up1 = await (
      await fetch(`${base}/api/v1/files/upload`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "image/png",
          "X-File-Name": encodeURIComponent("测试截图.png"),
        },
        body: pngPayload,
      })
    ).json();
    assert.equal(up1.ok, true);
    assert.equal(up1.data.name, "测试截图.png");
    assert.equal(up1.data.mime_type, "image/png");
    const diskFilesAfterUp1 = await fs.readdir(uploadRoot);
    assert.ok(diskFilesAfterUp1.some((fn) => fn === `${up1.data.file_id}.png`), "Stored file must preserve safe extension");

    const rangeResp = await fetch(`${base}${up1.data.preview_url}?token=${authToken}`, {
      headers: { Range: "bytes=0-3" },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get("x-content-type-options"), "nosniff");
    assert.equal(rangeResp.headers.get("referrer-policy"), "no-referrer");
    assert.match(rangeResp.headers.get("content-security-policy"), /sandbox/);
    assert.equal(Buffer.from(await rangeResp.arrayBuffer()).toString("hex"), "89504e47");
    const etag = rangeResp.headers.get("etag");
    const notMod = await fetch(`${base}${up1.data.preview_url}?token=${authToken}`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(notMod.status, 304);

    // 4. Multipart strict RFC 7578: CJK filename*= + embedded `--boundary` bytes inside payload (no truncation!) + SVG/PDF attachment defense
    const boundary = "----CatLinkBoundary123";
    const trickyContent = `hello\n--${boundary}NOT_A_DELIM\n<svg><script>alert(1)</script></svg>`;
    const multipartBody = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''%E6%B5%8B%E8%AF%95.svg\r\nContent-Type: image/svg+xml\r\n\r\n${trickyContent}\r\n--${boundary}--\r\n`,
      "utf8"
    );
    const upSvg = await (
      await fetch(`${base}/api/v1/files/upload`, {
        method: "POST",
        headers: { ...headers, "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body: multipartBody,
      })
    ).json();
    assert.equal(upSvg.ok, true);
    assert.equal(upSvg.data.name, "测试.svg");
    const svgResp = await fetch(`${base}${upSvg.data.preview_url}?token=${authToken}`);
    assert.equal(svgResp.status, 200);
    assert.match(svgResp.headers.get("content-type"), /^text\/plain/i);
    assert.match(svgResp.headers.get("content-disposition"), /^attachment;/i);
    assert.equal(await svgResp.text(), trickyContent, "Embedded --boundary bytes inside file must NEVER truncate payload");

    const upPdf = await (
      await fetch(`${base}/api/v1/files/upload?filename=spec.pdf`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/pdf" },
        body: Buffer.from("%PDF-1.7 demo", "utf8"),
      })
    ).json();
    const pdfResp = await fetch(`${base}${upPdf.data.preview_url}?token=${authToken}`);
    assert.match(pdfResp.headers.get("content-disposition"), /^attachment;/i, "PDF must force attachment download");

    // 5. Restart persistence + Orphan disk sweep (anti-bloat proof!)
    await gateway.close();
    // Simulate crashed leftover .tmp and untracked orphan junk on disk
    await fs.writeFile(path.join(uploadRoot, "orphan-junk.bin"), Buffer.alloc(4096, 0x7f));
    await fs.writeFile(path.join(uploadRoot, "crashed.tmp.9999"), Buffer.alloc(2048, 0x7e));

    gateway = makeGateway();
    await gateway.start();
    const base2 = gateway.baseUrl;

    // Orphans swept automatically on boot; persisted valid preview STILL returns 200!
    const filesPostRestart = await fs.readdir(uploadRoot);
    assert.equal(filesPostRestart.includes("orphan-junk.bin"), false, "Orphan file must be swept on restart");
    assert.equal(filesPostRestart.includes("crashed.tmp.9999"), false, "Leftover .tmp must be swept on restart");
    const persistedPreview = await fetch(`${base2}${up1.data.preview_url}?token=${authToken}`);
    assert.equal(persistedPreview.status, 200, "Valid upload must survive gateway restart without 404");
    await persistedPreview.arrayBuffer();

    // Eviction & physical clear-cache sweep (v1.4: default clear-cache preserves tracked uploads and sweeps stray debris; explicit clear_uploads wipes tracked uploads)
    await fs.writeFile(path.join(uploadRoot, "manual-stray.dat"), Buffer.alloc(1024, 0x33));
    const clearedDefault = await (
      await fetch(`${base2}/api/v1/storage/clear-cache`, { method: "POST", headers, body: "{}" })
    ).json();
    assert.equal(clearedDefault.ok, true);
    assert.equal(clearedDefault.data.cleared_uploads, false);
    assert.ok(clearedDefault.data.cleared_bytes >= 1024, "default clear-cache must still sweep untracked stray files");
    const statsAfterDefault = await (await fetch(`${base2}/api/v1/storage/stats`, { headers })).json();
    assert.equal(statsAfterDefault.data.uploads_cache.tracked_items, 3, "default clear-cache must NOT delete tracked chat uploads");
    const previewAlive = await fetch(`${base2}${up1.data.preview_url}?token=${authToken}`);
    assert.equal(previewAlive.status, 200);
    await previewAlive.arrayBuffer();
    // Allow server-side stream close / unpin microtask to settle before explicit clear_uploads
    await new Promise((r) => setTimeout(r, 25));

    const clearedExplicit = await (
      await fetch(`${base2}/api/v1/storage/clear-cache`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ clear_uploads: true }),
      })
    ).json();
    assert.equal(clearedExplicit.ok, true);
    assert.equal(clearedExplicit.data.cleared_uploads, true);
    const statsAfter = await (await fetch(`${base2}/api/v1/storage/stats`, { headers })).json();
    assert.equal(statsAfter.data.uploads_cache.bytes, 0, "explicit clear_uploads=true must clear tracked chat uploads");

    // 6. Conversation pref monotonic + NaN/LWW safety
    const read1 = await (
      await fetch(`${base2}/api/v1/conversations/${encodeURIComponent("conv:development:antigravity:demo-chat")}/read`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ read_cursor_seq: 6 }),
      })
    ).json();
    assert.equal(read1.data.read_cursor_seq, 6);
    const readLower = await (
      await fetch(`${base2}/api/v1/conversations/${encodeURIComponent("conv:development:antigravity:demo-chat")}/read`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ read_cursor_seq: 2 }),
      })
    ).json();
    assert.equal(readLower.data.read_cursor_seq, 6);

    // Direct LWW & NaN guard on ringStore
    const prefNew = pool.updateConversationPref("conv:lww:test", { muted: true, updatedAtMs: 2000 });
    assert.equal(prefNew.muted, true);
    const prefOld = pool.updateConversationPref("conv:lww:test", { muted: false, updatedAtMs: 1000 });
    assert.equal(prefOld.muted, true, "Out-of-order older timestamp must NOT overwrite newer mute pref");
    const prefNan = pool.updateConversationPref("conv:lww:test", { pinned: true, updatedAtMs: "bad-ts" });
    assert.equal(prefNan.pinned, true);

    // 7. Internal owner-outbound: strict staged validation, 422 rollback, collision-free delivery_id, dual conv/inbox query & badge clear
    const badAuth = await fetch(`${base2}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token-1234567890123456", "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, message_id: "m1", delivery_id: "d1", text: "hi" }),
    });
    assert.equal(badAuth.status, 401);

    const stagedGood1 = path.join(stagedRoot, "note1.txt");
    const stagedGood2 = path.join(stagedRoot, "note2.txt");
    const outsideFile = path.join(outsideDir, "secret.txt");
    const bytes1 = Buffer.from("CatLink attachment one", "utf8");
    const bytes2 = Buffer.from("CatLink attachment two", "utf8");
    await fs.writeFile(stagedGood1, bytes1);
    await fs.writeFile(stagedGood2, bytes2);
    await fs.writeFile(outsideFile, Buffer.from("forbidden", "utf8"));
    const sha1 = crypto.createHash("sha256").update(bytes1).digest("hex");

    // Outside allowedStagedRoots -> 422
    const outsideRes = await fetch(`${base2}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 1,
        message_id: "core-msg-outside",
        delivery_id: "core-del-outside",
        text: "escape attempt",
        attachments: [{ ref: "r1", name: "secret.txt", bytes: 9, sha256: crypto.createHash("sha256").update("forbidden").digest("hex"), staged_path: outsideFile }],
      }),
    });
    assert.equal(outsideRes.status, 422);

    // Omitted sha256 -> 422
    const noShaRes = await fetch(`${base2}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 1,
        message_id: "core-msg-nosha",
        delivery_id: "core-del-nosha",
        text: "missing sha",
        attachments: [{ ref: "r1", name: "note1.txt", bytes: bytes1.length, staged_path: stagedGood1 }],
      }),
    });
    assert.equal(noShaRes.status, 422);

    // Multi-attachment partial failure (att1 valid, att2 bad sha) -> 422 AND att1 rolled back leaving 0 bytes in uploadRoot!
    const partialFailRes = await fetch(`${base2}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 1,
        message_id: "core-msg-partial",
        delivery_id: "core-del-partial",
        text: "partial rollback",
        attachments: [
          { ref: "r1", name: "note1.txt", bytes: bytes1.length, sha256: sha1, staged_path: stagedGood1 },
          { ref: "r2", name: "note2.txt", bytes: bytes2.length, sha256: "0".repeat(64), staged_path: stagedGood2 },
        ],
      }),
    });
    assert.equal(partialFailRes.status, 422);
    const uploadsAfterRollback = await fs.readdir(uploadRoot);
    assert.equal(uploadsAfterRollback.length, 0, "Failed multi-attachment outbound must roll back earlier files");

    // Two delivery_ids sharing >32-char prefix MUST NOT collide!
    const longPrefix = "delivery_20261204_very_long_shared_prefix_0123456789_";
    const mkPayload = (suffix, text) => ({
      version: 1,
      message_id: `core-msg-${suffix}`,
      delivery_id: `${longPrefix}${suffix}`,
      dedupe_key: `dedupe-${suffix}`,
      route_key: "owner-private",
      target_surface: "private",
      source: { machine_id: "development", host: "antigravity", surface: "desktop", conversation_id: "demo-conv", title: "主力协作线" },
      text,
      formatted_summary: text,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      attachments: [{ ref: "r1", name: "note1.txt", bytes: bytes1.length, sha256: sha1, staged_path: stagedGood1 }],
    });

    // Concurrent duplicate submission of A must return identical receipt
    const payloadA = mkPayload("A", "第一条长前缀通知");
    const [rA1, rA2] = await Promise.all([
      fetch(`${base2}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(payloadA),
      }).then((r) => r.json()),
      fetch(`${base2}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(payloadA),
      }).then((r) => r.json()),
    ]);
    assert.equal(rA1.status, "accepted");
    assert.deepEqual(rA2, rA1);
    assert.match(rA1.persisted_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);

    const rB = await (
      await fetch(`${base2}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(mkPayload("B", "第二条同前缀通知")),
      })
    ).json();
    assert.equal(rB.status, "accepted");
    assert.notEqual(rB.receipt_id, rA1.receipt_id, "Long shared-prefix delivery_ids must produce distinct msg_ids");

    // GET reconciliation
    const lookupHit = await (
      await fetch(`${base2}/internal/owner-outbound/${encodeURIComponent(payloadA.delivery_id)}`, {
        headers: { Authorization: `Bearer ${internalToken}` },
      })
    ).json();
    assert.deepEqual(lookupHit, rA1);

    // Query by conv:... returns both messages with zero staged_path leakage!
    const convHistory = await (
      await fetch(`${base2}/api/v1/messages?target_entity=${encodeURIComponent("conv:development:antigravity:demo-conv")}`, { headers })
    ).json();
    assert.equal(convHistory.data.messages.length, 2, "Conversation history must include owner-outbound messages from this conv");
    assert.equal(JSON.stringify(convHistory).includes("allowed-staged"), false, "Must NEVER leak host staged_path");

    // v1.2: Assigned conv:... outbound MUST NOT duplicate into owner:inbox by default (include_all=1 still exposes raw P_owner stream)
    const inboxDefault = await (
      await fetch(`${base2}/api/v1/messages?target_entity=${encodeURIComponent("owner:inbox")}`, { headers })
    ).json();
    assert.equal(inboxDefault.data.messages.length, 0, "Assigned conv:... outbound must NOT mirror into owner:inbox");
    const inboxAll = await (
      await fetch(`${base2}/api/v1/messages?target_entity=${encodeURIComponent("owner:inbox")}&include_all=1`, { headers })
    ).json();
    assert.equal(inboxAll.data.messages.length, 2, "include_all=1 should still inspect full P_owner stream");

    const dirAssignedOnly = await (await fetch(`${base2}/api/v1/directory`, { headers })).json();
    assert.equal(dirAssignedOnly.data.sections.inbox[0].unread_count, 0, "owner:inbox badge must stay 0 for assigned conv:... replies");

    // Unassigned system notification (no source.conversation_id) DOES land in owner:inbox and clears on /read!
    const sysRes = await (
      await fetch(`${base2}/internal/owner-outbound`, {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          version: 1,
          message_id: "core-msg-sys-1",
          delivery_id: "core-del-sys-1",
          route_key: "owner-private",
          target_surface: "private",
          source: { machine_id: "development", title: "系统巡查提醒" },
          text: "无归属系统级巡查告警",
          created_at: new Date().toISOString(),
        }),
      })
    ).json();
    assert.equal(sysRes.status, "accepted");

    const inboxSys = await (
      await fetch(`${base2}/api/v1/messages?target_entity=${encodeURIComponent("owner:inbox")}`, { headers })
    ).json();
    assert.equal(inboxSys.data.messages.length, 1);

    const dirBefore = await (await fetch(`${base2}/api/v1/directory`, { headers })).json();
    assert.equal(dirBefore.data.sections.inbox[0].unread_count, 1);
    await fetch(`${base2}/api/v1/conversations/${encodeURIComponent("owner:inbox")}/read`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const dirAfter = await (await fetch(`${base2}/api/v1/directory`, { headers })).json();
    assert.equal(dirAfter.data.sections.inbox[0].unread_count, 0, "Marking owner:inbox read must clear unread badge to 0");
  } finally {
    await gateway.close();
    await pool.close();
    ring.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CommunicationCoreBridge + Gateway: real core contacts/targets/boards schema, board routing, 5-stage tracking & hot-swap reload", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-core-bridge-"));
  const endpointFile = path.join(tmpDir, "active-service.endpoint.json");
  const receivedCalls = [];
  const boardPosts = [
    {
      seq: 1,
      author_key: '["development","antigravity","desktop","demo-ag-1"]',
      author_display: "演示主力对话",
      body: "交流板 1 楼公约",
      created_at: new Date().toISOString(),
      files: [],
    },
  ];
  let waitPollCount = 0;

  const makeMockCore = async () => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const { name, arguments: args } = rpc.params;
      receivedCalls.push({ name, args });
      let structured;
      if (name === "communication_contacts") {
        // Real communication-core schema: top-level `contacts[]`
        structured = {
          contacts: [
            {
              entry_kind: "group",
              alias: "维护分组",
            },
            {
              entry_kind: "contact",
              alias: "演示对话",
              note: "开发主线",
              target: { machine_id: "development", host: "antigravity", surface: "cli", conversation_id: "demo-ag-1" },
            },
          ],
        };
      } else if (name === "communication_list_conversations") {
        // Real communication-core schema: top-level `targets[]`
        structured = {
          targets: [
            { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "demo-train-1", title: "训练机对话" },
          ],
        };
      } else if (name === "communication_board") {
        if (args.action === "list") {
          structured = {
            boards: [
              {
                board_id: "b-demo0001",
                host_machine_id: "development",
                title: "演示协作板",
                alias: "协作总板",
                status: "active",
                board_seq: boardPosts.length,
                unread_count: 1,
                delivery_mode: "event",
              },
            ],
          };
        } else if (args.action === "read") {
          structured = {
            board_id: "b-demo0001",
            host_machine_id: "development",
            posts: boardPosts,
            has_more: false,
          };
        } else if (args.action === "post") {
          const nextSeq = boardPosts.length + 1;
          const post = {
            seq: nextSeq,
            author_key: '["development","catlink","bridge","owner-catlink"]',
            author_display: "主人",
            body: args.body,
            created_at: new Date().toISOString(),
            files: [],
          };
          boardPosts.push(post);
          structured = { post, seq: nextSeq };
        }
      } else if (name === "communication_send_message") {
        structured = { message: { message_id: "m-sent-track-1", delivery_status: "prepared" }, next_cursor: "c1" };
      } else if (name === "communication_wait") {
        waitPollCount += 1;
        if (waitPollCount === 1) {
          structured = {
            message: { message_id: args.message_id, delivery_status: "accepted", processing: "pending" },
            next_cursor: "c2",
          };
        } else {
          structured = {
            message: { message_id: args.message_id, delivery_status: "accepted", processing: "done", processing_note: "已办妥" },
            next_cursor: "c3",
          };
        }
      } else {
        structured = {};
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: structured } }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return srv;
  };

  const srv1 = await makeMockCore();
  const srv2 = await makeMockCore();
  const ring = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret: "demo-secret-core-bridge-0000000000",
    ringStore: ring,
  });
  const authToken = "demo-core-bridge-token-000000";

  let gateway = null;
  try {
    await fs.writeFile(endpointFile, JSON.stringify({ version: 1, state: "listening", url: `http://127.0.0.1:${srv1.address().port}/mcp` }));

    const bridge = new CommunicationCoreBridge({
      endpointFile,
      bearerToken: "demo-bridge-token",
      localMachineId: "development",
      directoryCacheMs: 0,
    });

    gateway = new LocalAppGateway({
      pool,
      authToken,
      host: "127.0.0.1",
      port: 0,
      bundleWorkDir: tmpDir,
      coreBridge: bridge,
    });
    await gateway.start();
    const base = gateway.baseUrl;
    const headers = { Authorization: `Bearer ${authToken}` };

    // 1. Directory reads real `contacts[]` and `targets[]` and `boards[]`
    const dirRes = await (await fetch(`${base}/api/v1/directory`, { headers })).json();
    assert.equal(dirRes.data.sections.conversations.length, 2, "Must parse both contacts[] and targets[]");
    assert.equal(dirRes.data.sections.boards.length, 1);
    assert.equal(dirRes.data.sections.boards[0].latest_floor, 1);
    assert.equal(dirRes.data.sections.boards[0].unread_count, 1);

    // 2. Transparent board read/post via /api/v1/messages + unknown file_id rejection on /api/v1/boards/.../posts
    const boardMsgs = await (
      await fetch(`${base}/api/v1/messages?target_entity=${encodeURIComponent("board:development:b-demo0001")}`, { headers })
    ).json();
    assert.equal(boardMsgs.data.messages.length, 1);
    assert.equal(boardMsgs.data.messages[0].floor_number, 1);
    assert.equal(boardMsgs.data.messages[0].sender_display.title, "演示主力对话");

    const badBoardFile = await fetch(`${base}/api/v1/boards/development/b-demo0001/posts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "bad file", file_ids: ["f_nonexistent_1234"] }),
    });
    assert.equal(badBoardFile.status, 400);

    const postBoardViaMsg = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ target_entity: "board:development:b-demo0001", body: "二楼测试发帖" }),
      })
    ).json();
    assert.equal(postBoardViaMsg.ok, true);
    assert.equal(postBoardViaMsg.data.message.floor_number, 2);

    // 3. Hot-swap core to srv2 & verify auto-reload + known `surface: "cli"` preservation + 5-stage async tracking to stage 5!
    await new Promise((r) => srv1.close(r));
    await fs.writeFile(endpointFile, JSON.stringify({ version: 1, state: "listening", url: `http://127.0.0.1:${srv2.address().port}/mcp` }));

    const sendConvRes = await (
      await fetch(`${base}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:demo-ag-1",
          body: "热切后测试发信",
        }),
      })
    ).json();
    assert.equal(sendConvRes.ok, true);
    const sendCall = receivedCalls.find((c) => c.name === "communication_send_message");
    assert.equal(sendCall.args.target.surface, "cli", "Must preserve real surface discovered in directory");
    assert.equal(sendCall.args.origin.kind, "human_message");
    assert.equal(sendCall.args.origin.channel, "catlink");

    // Wait for async tracker to reach stage 5 (done)
    const msgId = sendConvRes.data.message.msg_id;
    const finalStates = await waitFor(() => {
      const st = ring.getStatesForMessage(msgId);
      return st.some((s) => s.stage === 5 && s.result === "done") ? st : null;
    });
    assert.ok(finalStates.some((s) => s.stage === 5 && s.result === "done"));

    // Remote conversation attachment_refs rule
    await bridge.sendToConversation({
      target: { machine_id: "training", host: "antigravity", surface: "desktop", conversation_id: "demo-train-1" },
      text: "跨机附件",
      attachments: [{ name: "report.md", filePath: path.join(tmpDir, "report.md"), bytes: 120, sha256: "a".repeat(64) }],
    });
    const remoteCall = receivedCalls[receivedCalls.length - 1];
    assert.deepEqual(remoteCall.args.attachment_refs, [path.join(tmpDir, "report.md")]);
  } finally {
    if (gateway) await gateway.close();
    await pool.close();
    ring.close();
    await new Promise((r) => srv1.close(r)).catch(() => {});
    await new Promise((r) => srv2.close(r)).catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink 5G Remote RPC (allowlist, V2 anti-tamper/anti-replay, zero ring pollution) & Golden Vector Disk Lock", async (t) => {
  // 1. Verify golden vectors on disk match runtime generator bit-for-bit
  const gv = buildCrossPlatformGoldenVectors();
  const diskGv = JSON.parse(
    await fs.readFile(path.join(CLOUD_RELAY_ROOT, "docs", "catlink-golden-vectors.json"), "utf8")
  );
  assert.deepEqual(diskGv, gv, "docs/catlink-golden-vectors.json must exactly match buildCrossPlatformGoldenVectors()");
  assert.equal(gv.wire_preface_hex, "43524c5901");
  assert.equal(
    computeAuthHmac(gv.cluster_secret, {
      challenge: gv.handshake.challenge,
      peer_id: gv.handshake.peer_id,
      machine_id: gv.handshake.machine_id,
      role: gv.handshake.role,
      timestamp_ms: gv.handshake.timestamp_ms,
    }),
    gv.handshake.expected_auth_hmac_hex
  );
  assert.equal(
    computeRpcTokenProof(gv.auth_token, gv.catlink_rpc_proof.req_id),
    gv.catlink_rpc_proof.expected_token_proof_hex
  );
  assert.equal(
    computeRpcTokenProofV2(gv.auth_token, {
      reqId: gv.catlink_rpc_proof_v2.req_id,
      tsMs: gv.catlink_rpc_proof_v2.ts_ms,
      method: gv.catlink_rpc_proof_v2.method,
      path: gv.catlink_rpc_proof_v2.path,
      query: gv.catlink_rpc_proof_v2.query,
      body: gv.catlink_rpc_proof_v2.body,
      replyEntity: gv.catlink_rpc_proof_v2.reply_entity,
    }),
    gv.catlink_rpc_proof_v2.expected_token_proof_v2_hex
  );
  const dec = decryptRelayPayload({
    clusterSecret: gv.cluster_secret,
    envelope: {
      msg_id: gv.aead_chacha20_poly1305.msg_id,
      target_entity: gv.aead_chacha20_poly1305.target_entity,
      from_peer: gv.aead_chacha20_poly1305.from_peer,
      origin_kind: gv.aead_chacha20_poly1305.origin_kind,
      created_at_ms: gv.aead_chacha20_poly1305.created_at_ms,
      compression: gv.aead_chacha20_poly1305.compression,
      nonce_hex: gv.aead_chacha20_poly1305.nonce_hex,
      ciphertext_b64: gv.aead_chacha20_poly1305.expected_ciphertext_b64,
      plain_sha256: gv.aead_chacha20_poly1305.expected_plain_sha256,
    },
    parseJson: true,
  });
  assert.equal(dec.payload.body, "你好猫猫连线 CatLink 🐾");

  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v11-5g-e2e-"));
  const clusterSecret = "demo-5g-rpc-cluster-secret-000000000";
  const authToken = "demo-5g-rpc-auth-token-00000000";
  const node = await startRealRelayNode({
    binPath,
    nodeId: "cloud-test-1",
    dataDir: path.join(tmpDir, "cloud-data"),
    clusterSecret,
  });

  const manifest = signClusterManifest(clusterSecret, {
    cluster_id: "catlink-e2e-test",
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [node.descriptor],
    entities: {},
    tombstones: [],
  });

  const devRing = new RelayRingStore({ dbPath: path.join(tmpDir, "dev-ring.sqlite") });
  const mobileRing = new RelayRingStore({ dbPath: path.join(tmpDir, "mobile-ring.sqlite") });

  const devPool = new CloudRelayPool({
    peerId: "P_dev_bridge",
    machineId: "development",
    clusterSecret,
    ringStore: devRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY, "conv:dev:demo"],
  });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_mobile",
    machineId: "android_5g",
    clusterSecret,
    ringStore: mobileRing,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, "conv:dev:demo"],
  });

  const gateway = new LocalAppGateway({
    pool: devPool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(tmpDir, "gw-work"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    pairingProvider: async () => ({ uri: "catlink://secret", payload: { cluster_secret: "TOP_SECRET" } }),
  });
  const responder = new CatLinkRpcResponder({ pool: devPool, gateway, authToken });
  const mobileRpcGood = new CatLinkRpcClient({ pool: mobilePool, authToken });
  const mobileRpcBad = new CatLinkRpcClient({ pool: mobilePool, authToken: "wrong-token-12345678" });

  try {
    await devPool.start({ waitForAny: true, timeoutMs: 8000 });
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    await gateway.start();
    responder.start();
    mobileRpcGood.start();
    mobileRpcBad.start();

    // 1. Bad token proof rejected 401
    const unauthRes = await mobileRpcBad.request({ method: "GET", path: "/api/v1/directory" });
    assert.equal(unauthRes.status, 401);

    // 2. Forbidden routes over 5G RPC MUST return 403 (pairing QR, bundles/download, /internal/*, host files[])
    const qrBlocked = await mobileRpcGood.request({ method: "GET", path: "/api/v1/pairing/qr" });
    assert.equal(qrBlocked.status, 403);
    assert.equal(qrBlocked.body.error_code, "REMOTE_RPC_FORBIDDEN");

    const dlBlocked = await mobileRpcGood.request({
      method: "POST",
      path: "/api/v1/bundles/download",
      body: { bundle_id: "b1", out_file_path: path.join(tmpDir, "pwn.bin") },
    });
    assert.equal(dlBlocked.status, 403);

    const internalBlocked = await mobileRpcGood.request({ method: "GET", path: "/internal/owner-outbound/x" });
    assert.equal(internalBlocked.status, 403);

    const hostFileBlocked = await mobileRpcGood.request({
      method: "POST",
      path: "/api/v1/messages",
      body: { target_entity: "conv:dev:demo", body: "exfil", files: [{ name: "a.txt", filePath: path.join(tmpDir, "a.txt") }] },
    });
    assert.equal(hostFileBlocked.status, 403);
    assert.equal(hostFileBlocked.body.error_code, "REMOTE_HOST_PATHS_FORBIDDEN");

    // 3. Replay detection with identical req_id -> 409
    const fixedReqId = "rpc_replay_fixed_0001";
    const firstDir = await mobileRpcGood.request({ method: "GET", path: "/api/v1/directory", reqId: fixedReqId });
    assert.equal(firstDir.status, 200);
    const replayDir = await mobileRpcGood.request({ method: "GET", path: "/api/v1/directory", reqId: fixedReqId });
    assert.equal(replayDir.status, 409);
    assert.equal(replayDir.body.error_code, "RPC_REPLAY_DETECTED");

    // 4. Expired timestamp -> 401 & Tampered path with valid proof for another path -> 401
    const expiredRes = await mobileRpcGood.request({
      method: "GET",
      path: "/api/v1/directory",
      tsMs: Date.now() - 10 * 60 * 1000,
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.body.error_code, "RPC_TIMESTAMP_EXPIRED");

    const tamperReqId = "rpc_tamper_test_0001";
    const tamperTs = Date.now();
    const proofForHealth = computeRpcTokenProofV2(authToken, {
      reqId: tamperReqId,
      tsMs: tamperTs,
      method: "GET",
      path: "/api/v1/health",
      query: {},
      body: null,
      replyEntity: CATLINK_OWNER_ENTITY,
    });
    const tamperPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("tamper reply timeout")), 5000);
      const onMsg = (rec) => {
        if (rec?.payload?.op === "catlink_rpc_reply" && rec?.payload?.meta?.req_id === tamperReqId) {
          clearTimeout(timer);
          mobilePool.off("message", onMsg);
          resolve({ status: rec.payload.meta.status, body: JSON.parse(rec.payload.body) });
        }
      };
      mobilePool.on("message", onMsg);
    });
    await mobilePool.sendMessage({
      targetEntity: CATLINK_RPC_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: "catlink_rpc",
        source: "P_owner_mobile",
        recipients: [CATLINK_RPC_ENTITY],
        body: JSON.stringify({
          req_id: tamperReqId,
          ts_ms: tamperTs,
          method: "GET",
          path: "/api/v1/directory", // tampered path!
          query: {},
          body: null,
          reply_entity: CATLINK_OWNER_ENTITY,
          token_proof_v2: proofForHealth,
        }),
      },
    });
    const tamperRes = await tamperPromise;
    assert.equal(tamperRes.status, 401, "Tampered RPC path reusing another path's proof must fail 401");

    // 5. Valid large message + compressed reply + bundle preview entry test
    const bigBody = "CatLink-5G-Payload-".repeat(1200);
    const sendRes = await mobileRpcGood.request({
      method: "POST",
      path: "/api/v1/messages",
      body: { target_entity: "conv:dev:demo", body: bigBody },
    });
    assert.equal(sendRes.status, 200);

    const listRes = await mobileRpcGood.request({
      method: "GET",
      path: "/api/v1/messages",
      query: { target_entity: "conv:dev:demo", limit: 10 },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.messages[0].body, bigBody);

    // 6. Verify ZERO L_catlink_rpc envelopes polluted either devRing or mobileRing!
    assert.equal(
      devRing.listEnvelopes({ targetEntity: CATLINK_RPC_ENTITY }).length,
      0,
      "5G RPC must NEVER pollute dev 7-day ringStore"
    );
    assert.equal(
      mobileRing.listEnvelopes({ targetEntity: CATLINK_RPC_ENTITY }).length,
      0,
      "5G RPC must NEVER pollute mobile 7-day ringStore"
    );

    // 7. Cross-device read sync requires valid sync_proof
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: "catlink_read_sync",
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: "",
        meta: { entity_id: "conv:dev:demo", read_cursor_seq: 500, updated_at_ms: Date.now(), sync_proof: "0".repeat(64) },
      },
    });
    await delay(150);
    assert.equal(devPool.getConversationPref("conv:dev:demo").read_cursor_seq, 0, "Forged read_sync must be ignored");

    const validSyncProof = computeSyncProof(authToken, "catlink_read_sync", "conv:dev:demo", 99);
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: "catlink_read_sync",
        source: "P_owner_mobile",
        recipients: [CATLINK_OWNER_ENTITY],
        body: "",
        meta: { entity_id: "conv:dev:demo", read_cursor_seq: 99, updated_at_ms: Date.now(), sync_proof: validSyncProof },
      },
    });
    const synced = await waitFor(() => {
      const p = devPool.getConversationPref("conv:dev:demo");
      return p.read_cursor_seq === 99 ? p : null;
    });
    assert.equal(synced.read_cursor_seq, 99);

    // 8. Bundle entry preview endpoint (including missing entry -> 404, not 500!)
    const sampleFile = path.join(tmpDir, "preview-sample.txt");
    await fs.writeFile(sampleFile, "bundle-entry-content-ok", "utf8");
    const upBundle = await devPool.uploadBundle({
      files: [{ name: "hello.txt", filePath: sampleFile }],
      workDir: tmpDir,
      targetEntity: "conv:dev:demo",
      expectedReceivers: [],
    });
    const entryHit = await fetch(
      `${gateway.baseUrl}/api/v1/bundles/${encodeURIComponent(upBundle.bundle_id)}/entries/hello.txt?token=${authToken}`
    );
    assert.equal(entryHit.status, 200);
    assert.equal(await entryHit.text(), "bundle-entry-content-ok");

    const entryMiss = await fetch(
      `${gateway.baseUrl}/api/v1/bundles/${encodeURIComponent(upBundle.bundle_id)}/entries/missing.txt?token=${authToken}`
    );
    assert.equal(entryMiss.status, 404, "Missing bundle entry must return 404, not 500");

    // 9. CatLinkRpcClient failure on closed pool must cleanly reject without leaking timers
    const offlineRing = new RelayRingStore({ dbPath: ":memory:" });
    const offlinePool = new CloudRelayPool({ peerId: "P_off", machineId: "off", clusterSecret, ringStore: offlineRing });
    const offlineRpc = new CatLinkRpcClient({ pool: offlinePool, authToken });
    await assert.rejects(() => offlineRpc.request({ method: "GET", path: "/api/v1/health", timeoutMs: 200 }), {
      code: "NO_ACTIVE_CLOUD_NODES",
    });
    offlineRpc.stop();
    await offlinePool.close();
    offlineRing.close();
  } finally {
    mobileRpcBad.stop();
    mobileRpcGood.stop();
    responder.stop();
    await gateway.close();
    await mobilePool.close();
    await devPool.close();
    mobileRing.close();
    devRing.close();
    await node.stop();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("startCatLinkBridge: standalone daemon boot, secret-free runtime file, desktop bootstrap & SettingsPage-compatible pairing QR", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-bridge-boot-"));
  const runtimeFile = path.join(tmpDir, "bridge-runtime.json");
  const bootstrapFile = path.join(tmpDir, "catlink-bootstrap.json");
  const bridge = await startCatLinkBridge({
    listen_host: "127.0.0.1",
    listen_port: 0,
    work_dir: tmpDir,
    runtime_file: runtimeFile,
    bootstrap_file: bootstrapFile,
    auth_token: "demo-standalone-auth-token-0000",
    internal_token: "demo-standalone-internal-token-0000",
    connect_cloud: false,
    cloud_config: {
      cluster_secret: "demo-standalone-cluster-secret-000000",
      manifest: null,
    },
  });
  try {
    assert.equal(bridge.runtimeInfo.state, "listening");
    const rtText = await fs.readFile(runtimeFile, "utf8");
    assert.equal(rtText.includes("demo-standalone-auth-token"), false, "runtime file must NEVER contain auth_token");
    assert.equal(rtText.includes("demo-standalone-cluster-secret"), false, "runtime file must NEVER contain cluster_secret");

    const bootJson = JSON.parse(await fs.readFile(bootstrapFile, "utf8"));
    assert.equal(bootJson.gateway_url, bridge.runtimeInfo.base_url);
    assert.equal(bootJson.auth_token, "demo-standalone-auth-token-0000");

    const qrRes = await (
      await fetch(`${bridge.runtimeInfo.base_url}/api/v1/pairing/qr`, {
        headers: { Authorization: "Bearer demo-standalone-auth-token-0000" },
      })
    ).json();
    assert.equal(qrRes.ok, true);
    assert.equal(qrRes.data.version, 1);
    assert.ok(Array.isArray(qrRes.data.endpoints));
    assert.equal(qrRes.data.auth_token, "demo-standalone-auth-token-0000");
    assert.equal(typeof qrRes.data.qr_text, "string");
    assert.match(qrRes.data.uri, /^catlink:\/\/pair\/v1\?/);
    assert.equal(qrRes.data.payload.sni, "catrelay-v1.internal");
    assert.ok(Array.isArray(discoverPhysicalLanIpv4s()));
  } finally {
    await bridge.close();
    const stoppedRt = JSON.parse(await fs.readFile(runtimeFile, "utf8"));
    assert.equal(stoppedRt.state, "stopped");
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
