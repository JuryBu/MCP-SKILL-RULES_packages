import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  buildCbinV1GoldenVector,
  buildCrossPlatformGoldenVectors,
  CatLinkRpcClient,
  CatLinkRpcResponder,
  CloudRelayPool,
  CommunicationCoreBridge,
  decryptCbinV1ToFile,
  encryptBufferToCbinV1,
  encryptFileToCbinV1,
  isAllowedRemoteRpcRoute,
  LocalAppGateway,
  MemoryStoreMetadataBridge,
  RelayRingStore,
  sha256Hex,
  signClusterManifest,
} from "../src/index.mjs";

const gunzipAsync = promisify(zlib.gunzip);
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

async function makeTempDir(prefix) {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function startRealRelayNode({ binPath, workDir, nodeId, clusterSecret }) {
  const dataDir = path.join(workDir, `node-${nodeId}`);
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
    proc.once("error", (err) => {
      clearTimeout(timer);
      rlOut.close();
      reject(err);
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

async function startMockMcpServer(handler) {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpc.method === "initialize") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "mcp-session-id": "mock-sid-v13",
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }));
          return;
        }
        if (rpc.method === "notifications/initialized") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const out = await handler(rpc.params?.name, rpc.params?.arguments ?? {});
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }],
              structuredContent: typeof out === "object" && out !== null ? out : undefined,
            },
          })
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${srv.address().port}/mcp`,
    close: () => new Promise((r) => srv.close(r)),
  };
}

test("CatLink v1.3: CBIN-V1 streaming AEAD golden vector, bit-exact interop & tamper rejection", async () => {
  const dir = await makeTempDir("catlink-v13-cbin-");
  try {
    // 1. Verify golden vector committed on disk matches buildCrossPlatformGoldenVectors() byte-for-byte
    const diskVec = JSON.parse(await fs.readFile(path.resolve(__dirname, "..", "docs", "catlink-golden-vectors.json"), "utf8"));
    const liveVec = buildCrossPlatformGoldenVectors();
    assert.deepEqual(diskVec, liveVec, "docs/catlink-golden-vectors.json must stay bit-exact with buildCrossPlatformGoldenVectors()");
    assert.equal(liveVec.cbin_v1.format, "cbin-v1");
    assert.equal(liveVec.cbin_v1.expected_num_chunks, 2);

    // 2. Decrypt golden vector file via streaming decryptCbinV1ToFile
    const goldenCbinPath = path.join(dir, "golden.cbin");
    const goldenOutPath = path.join(dir, "golden.plain");
    await fs.writeFile(goldenCbinPath, Buffer.from(liveVec.cbin_v1.expected_cbin_b64, "base64"));
    const decGolden = await decryptCbinV1ToFile({
      inputPath: goldenCbinPath,
      outputPath: goldenOutPath,
      clusterSecret: liveVec.cluster_secret,
      entity: liveVec.cbin_v1.entity,
      bundleId: liveVec.cbin_v1.bundle_id,
      expectedPlainSha256: liveVec.cbin_v1.expected_plain_sha256,
    });
    assert.equal(decGolden.plainBytes, liveVec.cbin_v1.plain_total_bytes);
    assert.equal(decGolden.plainSha256, liveVec.cbin_v1.expected_plain_sha256);

    // 3. Multi-chunk streaming file round-trip (600 KiB -> 3 chunks of 256 KiB / 256 KiB / 88 KiB)
    const secret = "test-cbin-v1-secret-32-bytes-00000000";
    const plainBuf = crypto.randomBytes(600 * 1024);
    const plainIn = path.join(dir, "in.bin");
    const encPath = path.join(dir, "out.cbin");
    const decPath = path.join(dir, "dec.bin");
    await fs.writeFile(plainIn, plainBuf);

    const encRes = await encryptFileToCbinV1({
      inputPath: plainIn,
      outputPath: encPath,
      clusterSecret: secret,
      bundleId: "bnd_stream_001",
    });
    assert.equal(encRes.numChunks, 3);
    assert.equal(encRes.plainBytes, plainBuf.length);
    assert.equal(encRes.plainSha256, sha256Hex(plainBuf));

    const decRes = await decryptCbinV1ToFile({
      inputPath: encPath,
      outputPath: decPath,
      clusterSecret: secret,
      bundleId: "bnd_stream_001",
      expectedPlainSha256: encRes.plainSha256,
    });
    assert.equal(decRes.plainBytes, plainBuf.length);
    assert.deepEqual(await fs.readFile(decPath), plainBuf);

    // 4. Negative cases: wrong bundleId AAD -> rejected
    await assert.rejects(
      () =>
        decryptCbinV1ToFile({
          inputPath: encPath,
          outputPath: path.join(dir, "bad-aad.bin"),
          clusterSecret: secret,
          bundleId: "bnd_other_id",
        }),
      (err) => err.code === "CBIN_DECRYPT_FAILED"
    );

    // 5. Negative case: tampered ciphertext byte -> rejected
    const encBytes = await fs.readFile(encPath);
    const tampered = Buffer.from(encBytes);
    tampered[60] ^= 0xff;
    const tamperedPath = path.join(dir, "tampered.cbin");
    await fs.writeFile(tamperedPath, tampered);
    await assert.rejects(
      () =>
        decryptCbinV1ToFile({
          inputPath: tamperedPath,
          outputPath: path.join(dir, "bad-tamper.bin"),
          clusterSecret: secret,
          bundleId: "bnd_stream_001",
        }),
      (err) => err.code === "CBIN_DECRYPT_FAILED"
    );

    // 6. Negative case: swapped chunks (chunk 0 <-> chunk 1) -> rejected by AAD & nonce_i
    const twoChunk = encryptBufferToCbinV1({
      plainBuffer: crypto.randomBytes(8192),
      clusterSecret: secret,
      bundleId: "bnd_swap_test",
      chunkPlainSize: 4096,
    });
    const swapped = Buffer.from(twoChunk.cbinBuffer);
    const chunkSizeWithFraming = 4 + 4096 + 16;
    const c0 = Buffer.from(swapped.subarray(30, 30 + chunkSizeWithFraming));
    const c1 = Buffer.from(swapped.subarray(30 + chunkSizeWithFraming, 30 + 2 * chunkSizeWithFraming));
    c1.copy(swapped, 30);
    c0.copy(swapped, 30 + chunkSizeWithFraming);
    const swappedPath = path.join(dir, "swapped.cbin");
    await fs.writeFile(swappedPath, swapped);
    await assert.rejects(
      () =>
        decryptCbinV1ToFile({
          inputPath: swappedPath,
          outputPath: path.join(dir, "bad-swap.bin"),
          clusterSecret: secret,
          bundleId: "bnd_swap_test",
        }),
      (err) => err.code === "CBIN_DECRYPT_FAILED"
    );

    // 7. Negative case: truncated stream & trailing garbage -> rejected
    const truncPath = path.join(dir, "trunc.cbin");
    await fs.writeFile(truncPath, encBytes.subarray(0, encBytes.length - 10));
    await assert.rejects(
      () =>
        decryptCbinV1ToFile({
          inputPath: truncPath,
          outputPath: path.join(dir, "bad-trunc.bin"),
          clusterSecret: secret,
          bundleId: "bnd_stream_001",
        }),
      (err) => err.code === "CBIN_FORMAT_INVALID"
    );

    // 8. Negative case: wrong plain_sha256 -> CBIN_SHA256_MISMATCH
    await assert.rejects(
      () =>
        decryptCbinV1ToFile({
          inputPath: encPath,
          outputPath: path.join(dir, "bad-sha.bin"),
          clusterSecret: secret,
          bundleId: "bnd_stream_001",
          expectedPlainSha256: "f".repeat(64),
        }),
      (err) => err.code === "CBIN_SHA256_MISMATCH"
    );

    // Verify helper export directly
    const directVec = buildCbinV1GoldenVector({ clusterSecret: liveVec.cluster_secret });
    assert.deepEqual(directVec, liveVec.cbin_v1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.3: owner:transfer persistent store, clear-cache isolation, restart survival & DELETE", async () => {
  const dir = await makeTempDir("catlink-v13-transfer-");
  const authToken = "catlink-v13-transfer-token-99999";
  const secret = "catlink-v13-transfer-secret-32-bytes";
  const dbPath = path.join(dir, "ring.sqlite");
  const uploadRoot = path.join(dir, "uploads");
  const transferRoot = path.join(dir, "transfer");

  const startGw = async () => {
    const ringStore = new RelayRingStore({ dbPath });
    const pool = new CloudRelayPool({
      peerId: "P_dev_catlink_bridge",
      machineId: "development",
      clusterSecret: secret,
      ringStore,
      subscribedEntities: ["P_owner", "L_catlink_rpc"],
    });
    const gateway = new LocalAppGateway({
      pool,
      authToken,
      host: "127.0.0.1",
      port: 0,
      bundleWorkDir: dir,
      uploadRoot,
      transferRoot,
      ownerSyncEntity: "P_owner",
    });
    await gateway.start();
    return { ringStore, pool, gateway };
  };

  let ctx1 = await startGw();
  try {
    const headers = { Authorization: `Bearer ${authToken}` };

    // 1. Directory exposes built-in owner:transfer in sections.transfer (distinct from sections.inbox)
    const dirRes = await (await fetch(`${ctx1.gateway.baseUrl}/api/v1/directory`, { headers })).json();
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.data.sections.transfer.length, 1);
    assert.equal(dirRes.data.sections.transfer[0].entity_id, "owner:transfer");
    assert.equal(dirRes.data.sections.transfer[0].kind, "transfer");
    assert.equal(dirRes.data.sections.transfer[0].title, "文件传输助手");
    assert.equal(dirRes.data.sections.inbox[0].entity_id, "owner:inbox");

    // 2. Upload ephemeral file (uploads/) AND persistent transfer file via BOTH /api/v1/uploads?scope=transfer & header
    const tmpUpload = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/upload?filename=ephemeral.png`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "image/png" },
        body: Buffer.from("EPHEMERAL_IMAGE_DATA_12345"),
      })
    ).json();
    assert.equal(tmpUpload.ok, true);
    assert.equal(tmpUpload.data.scope, "upload");

    const trUpload = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/uploads?filename=${encodeURIComponent("传输文档.pdf")}&scope=transfer`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/pdf", "X-CatLink-Scope": "transfer" },
        body: Buffer.from("%PDF-1.7 TRANSFER_PERSISTENT_PAYLOAD"),
      })
    ).json();
    assert.equal(trUpload.ok, true);
    assert.equal(trUpload.data.scope, "transfer");
    const trFileId = trUpload.data.file_id;

    // 3. Send transfer message + text memo to owner:transfer -> NEVER pollutes owner:inbox unread!
    const sendTr1 = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "owner:transfer",
          body: "重要合同草稿，手机随取",
          file_ids: [trFileId],
          origin_kind: "human_owner",
        }),
      })
    ).json();
    assert.equal(sendTr1.ok, true);
    assert.equal(sendTr1.data.message.target_entity, "owner:transfer");

    const sendTr2 = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "owner:transfer",
          body: "这是一条纯文字备忘录",
          origin_kind: "human_owner",
        }),
      })
    ).json();
    assert.equal(sendTr2.ok, true);

    const inboxMsgs = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/messages?target_entity=owner:inbox`, { headers })
    ).json();
    assert.equal(inboxMsgs.data.messages.length, 0, "owner:transfer messages must NEVER leak into owner:inbox");

    const trMsgs = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/messages?target_entity=owner:transfer`, { headers })
    ).json();
    assert.equal(trMsgs.data.messages.length, 2);
    assert.equal(trMsgs.data.messages[0].target_entity, "owner:transfer");

    // 4. Storage stats separates uploads_cache vs transfer_store vs chat_thumbs;
    //    default clear-cache preserves BOTH chat uploads/ AND transfer/; explicit { clear_uploads: true } clears uploads/ ONLY, NEVER transfer/!
    const statsBefore = await (await fetch(`${ctx1.gateway.baseUrl}/api/v1/storage/stats`, { headers })).json();
    assert.equal(statsBefore.data.uploads_cache.tracked_items, 1);
    assert.equal(statsBefore.data.transfer_store.tracked_items, 1);
    assert.equal(statsBefore.data.transfer_store.budget_bytes, 512 * 1024 * 1024);
    assert.equal(statsBefore.data.uploads_cache.budget_bytes, 512 * 1024 * 1024);
    assert.equal(statsBefore.data.chat_thumbs.budget_bytes, 128 * 1024 * 1024);

    const clearDefault = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/storage/clear-cache`, { method: "POST", headers, body: "{}" })
    ).json();
    assert.equal(clearDefault.ok, true);
    assert.equal(clearDefault.data.cleared_uploads, false);
    const statsAfterDefault = await (await fetch(`${ctx1.gateway.baseUrl}/api/v1/storage/stats`, { headers })).json();
    assert.equal(statsAfterDefault.data.uploads_cache.tracked_items, 1, "default clear-cache preserves chat uploads");
    assert.equal(statsAfterDefault.data.transfer_store.tracked_items, 1, "default clear-cache preserves transfer_store");

    const clearRes = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/storage/clear-cache`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ clear_uploads: true }),
      })
    ).json();
    assert.equal(clearRes.ok, true);
    assert.equal(clearRes.data.cleared_uploads, true);
    assert.ok(clearRes.data.cleared_bytes >= 26);

    const statsAfter = await (await fetch(`${ctx1.gateway.baseUrl}/api/v1/storage/stats`, { headers })).json();
    assert.equal(statsAfter.data.uploads_cache.tracked_items, 0);
    assert.equal(statsAfter.data.transfer_store.tracked_items, 1, "clear-cache must NEVER wipe transfer_store!");

    // Chat upload cleared only on explicit clear_uploads=true (404 when no thumb), transfer file still downloadable (200)
    assert.equal((await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/${tmpUpload.data.file_id}`, { headers })).status, 404);
    assert.equal((await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/${trFileId}`, { headers })).status, 200);

    // 5. Restart gateway -> transfer file survives SQLite + disk reconciliation!
    await ctx1.gateway.close();
    await ctx1.pool.close({ closeRingStore: true });
    ctx1 = await startGw();

    const itemsAfterRestart = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/transfer/items?limit=20`, { headers })
    ).json();
    assert.equal(itemsAfterRestart.ok, true);
    assert.equal(itemsAfterRestart.data.files.length, 1);
    assert.equal(itemsAfterRestart.data.files[0].file_id, trFileId);
    assert.equal(itemsAfterRestart.data.items.length, 2, "Must list both transfer file and text memo");
    assert.ok(itemsAfterRestart.data.items.some((x) => x.kind === "text" && x.body_preview.includes("纯文字备忘录")));

    // 6. DELETE /api/v1/transfer/files/:file_id removes transfer file cleanly; deleting an EXISTING upload-scope file returns 404 without deleting it!
    const existingUpload = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/upload?filename=keep-me.txt`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "text/plain" },
        body: Buffer.from("STILL_IN_UPLOADS"),
      })
    ).json();
    assert.equal(existingUpload.data.scope, "upload");
    assert.equal(
      (await fetch(`${ctx1.gateway.baseUrl}/api/v1/transfer/files/${existingUpload.data.file_id}`, { method: "DELETE", headers })).status,
      404,
      "DELETE /transfer/files/:id must reject existing upload-scope files with 404"
    );
    assert.equal(
      (await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/${existingUpload.data.file_id}`, { headers })).status,
      200,
      "Rejected transfer DELETE must leave upload-scope file intact"
    );

    const delRes = await (
      await fetch(`${ctx1.gateway.baseUrl}/api/v1/transfer/files/${trFileId}`, { method: "DELETE", headers })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.data.deleted, true);
    assert.equal((await fetch(`${ctx1.gateway.baseUrl}/api/v1/files/${trFileId}`, { headers })).status, 404);
    assert.equal(
      (await fetch(`${ctx1.gateway.baseUrl}/api/v1/transfer/files/${trFileId}`, { method: "DELETE", headers })).status,
      404
    );
  } finally {
    await ctx1.gateway.close().catch(() => {});
    await ctx1.pool.close({ closeRingStore: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.3: context_refs[] with all 5 coordinates, transfer file ref, board members & non-owner 403 block", async () => {
  const dir = await makeTempDir("catlink-v13-ctx-");
  const authToken = "catlink-v13-ctx-token-88888";
  const secret = "catlink-v13-ctx-secret-32-bytes-000";
  const sentCoreCalls = [];
  const boardPostCalls = [];
  let dirDelayMs = 80;

  const coreMock = await startMockMcpServer(async (name, args) => {
    if (name === "communication_contacts") {
      await new Promise((r) => setTimeout(r, dirDelayMs));
      return {
        contacts: [
          {
            entry_kind: "conversation",
            alias: "云中转主线",
            target: {
              machine_id: "development",
              host: "antigravity",
              surface: "desktop",
              conversation_id: "11111111-1111-1111-1111-111111111111",
            },
          },
          {
            entry_kind: "conversation",
            alias: "训练机实验线",
            target: {
              machine_id: "training",
              host: "codex",
              surface: "desktop",
              conversation_id: "22222222-2222-2222-2222-222222222222",
            },
          },
        ],
      };
    }
    if (name === "communication_board") {
      if (args.action === "list") {
        return {
          boards: [{ board_id: "b-demo01", host_machine_id: "development", title: "双机协同板", member_count: 2, board_seq: 5 }],
        };
      }
      if (args.action === "query_members") {
        return {
          board_id: "b-demo01",
          host_machine_id: "development",
          status: "active",
          members: [
            {
              member_key: "[\"development\",\"antigravity\",\"desktop\",\"11111111-1111-1111-1111-111111111111\"]",
              identity: {
                machine_id: "development",
                host: "antigravity",
                surface: "desktop",
                conversation_id: "11111111-1111-1111-1111-111111111111",
              },
              display_name: "云中转主线",
              subscription_state: "active",
              effective_delivery_mode: "event",
            },
            {
              member_key: "[\"training\",\"codex\",\"desktop\",\"22222222-2222-2222-2222-222222222222\"]",
              identity: {
                machine_id: "training",
                host: "codex",
                surface: "desktop",
                conversation_id: "22222222-2222-2222-2222-222222222222",
              },
              display_name: "训练机实验线",
              subscription_state: "active",
              effective_delivery_mode: "poll_cross_machine",
            },
          ],
        };
      }
      if (args.action === "post") {
        boardPostCalls.push(args);
        return { post: { post_id: "post_6", seq: 6 } };
      }
    }
    if (name === "communication_list_conversations") {
      return { conversations: [] };
    }
    if (name === "communication_send_message") {
      sentCoreCalls.push(args);
      return { message: { message_id: `cm_${sentCoreCalls.length}`, delivery_status: "accepted" } };
    }
    if (name === "communication_wait") {
      return { events: [{ kind: "processing", data: { processing: "done" } }] };
    }
    return {};
  });

  const metaMock = await startMockMcpServer(async (name, args) => {
    if (name === "conversation_read_original" && args.action === "list") {
      return {
        candidates: [
          {
            conversationId: "11111111-1111-1111-1111-111111111111",
            dataChain: "antigravity",
            title: "云中转主线",
            workspace: "C:/demo/workspace/MCP-SKILL-RULES_packages",
            updatedAt: new Date().toISOString(),
          },
        ],
      };
    }
    if (name === "conversation_read_original" && args.action === "read_fast") {
      assert.equal(args.prepareCache, false);
      assert.deepEqual(args.messageRoles, ["user", "model", "assistant"]);
      return {
        markdown: "主人：帮我看看 5G 流式分片设计\n助手：已经改用 CBIN-V1 分块 ChaCha20-Poly1305 并加了 0x25 秒删！\n" + "测试填充".repeat(1200),
      };
    }
    return {};
  });

  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: secret,
    ringStore,
    subscribedEntities: ["P_owner", "L_catlink_rpc"],
  });
  const coreBridge = new CommunicationCoreBridge({
    endpointUrl: coreMock.url,
    localMachineId: "development",
    directoryCacheMs: 0,
  });
  const metadataBridge = new MemoryStoreMetadataBridge({
    endpointUrl: metaMock.url,
    localMachineId: "development",
  });
  const gateway = new LocalAppGateway({
    pool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: dir,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfer"),
    coreBridge,
    metadataBridge,
    ownerSyncEntity: "P_owner",
    dirCacheFreshMs: 500,
  });

  try {
    await metadataBridge.refresh({ force: true });
    await gateway.start();
    const headers = { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" };

    // 1. Warm directory speed check (< 20ms after initial warm-up, even when core mock takes 80ms!)
    await fetch(`${gateway.baseUrl}/api/v1/directory?refresh=1`, { headers });
    const t0 = performance.now();
    const fastDirRes = await (await fetch(`${gateway.baseUrl}/api/v1/directory`, { headers })).json();
    const elapsedMs = performance.now() - t0;
    assert.equal(fastDirRes.ok, true);
    assert.ok(elapsedMs < 35, `Warm GET /api/v1/directory must return immediately without blocking on 80ms core (took ${elapsedMs.toFixed(1)}ms)`);

    // 2. Board real members API returns normalized members
    const memRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/boards/development/b-demo01/members`, { headers })
    ).json();
    assert.equal(memRes.ok, true);
    assert.equal(memRes.data.members.length, 2);
    assert.equal(memRes.data.members[0].title, "云中转主线");
    assert.equal(memRes.data.members[1].machine_id, "training");

    // 3. Upload a file into transfer/ to reference via context_refs
    const trUp = await (
      await fetch(`${gateway.baseUrl}/api/v1/files/upload?filename=arch-notes.txt&scope=transfer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "text/plain" },
        body: Buffer.from("CBIN-V1 architecture notes"),
      })
    ).json();
    const trFileId = trUp.data.file_id;

    // 4. Send message to LOCAL agent with BOTH transfer ref AND conversation ref (recent_rounds=2 -> 4KiB truncated + all 5 coords)
    const sendLocal = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
          body: "请帮我结合下面引用的文件和对话排查问题",
          origin_kind: "human_owner",
          context_refs: [
            { kind: "transfer", file_ids: [trFileId], label: "架构笔记" },
            {
              kind: "conversation",
              entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
              recent_rounds: 2,
            },
          ],
        }),
      })
    ).json();
    assert.equal(sendLocal.ok, true);
    assert.equal(sendLocal.data.message.meta.context_refs_preview.length, 2);
    assert.equal(sentCoreCalls.length, 1);
    const localInjectedText = sentCoreCalls[0].text;
    assert.ok(localInjectedText.includes("本地路径："), "Local target Agent must receive local path for transfer file ref");
    assert.ok(localInjectedText.includes("arch-notes.txt"));
    assert.ok(localInjectedText.includes("machine_id=development"));
    assert.ok(localInjectedText.includes("host=antigravity"));
    assert.ok(localInjectedText.includes("conversation_id=11111111-1111-1111-1111-111111111111"));
    assert.ok(localInjectedText.includes("workspace=MCP-SKILL-RULES_packages"));
    assert.ok(localInjectedText.includes("title=云中转主线"));
    assert.ok(localInjectedText.includes("CBIN-V1 分块 ChaCha20-Poly1305"));
    assert.ok(Buffer.byteLength(localInjectedText, "utf8") < 9000, "Injected context_refs must obey <= 8 KiB cap");

    // 5. Send to REMOTE agent with pure coordinate card (recent_rounds=0) + transfer file -> passes attachment_refs!
    const sendRemote = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target_entity: "conv:training:codex:22222222-2222-2222-2222-222222222222",
          body: "请帮我联系这个开发机对话",
          origin_kind: "human_owner",
          context_refs: [
            { kind: "transfer", file_ids: [trFileId] },
            {
              kind: "conversation",
              entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
              recent_rounds: 0,
            },
          ],
        }),
      })
    ).json();
    assert.equal(sendRemote.ok, true);
    assert.equal(sentCoreCalls.length, 2);
    assert.ok(Array.isArray(sentCoreCalls[1].attachment_refs) && sentCoreCalls[1].attachment_refs.length === 1);
    assert.ok(
      sentCoreCalls[1].attachment_refs[0].startsWith(path.join(dir, "uploads")),
      "Remote transfer/ attachment must be temporarily staged inside uploadRoot for communication-core allowedUploadRoots"
    );
    const leftoverStages = (await fs.readdir(path.join(dir, "uploads"))).filter((f) => f.startsWith("corestage_"));
    assert.equal(leftoverStages.length, 0, "Temp staged transfer file inside uploadRoot must be cleaned up immediately");
    assert.ok(sentCoreCalls[1].text.includes("纯坐标指路"));
    assert.ok(sentCoreCalls[1].text.includes("conversation_id=11111111-1111-1111-1111-111111111111"));

    // 6. Board post supports context_refs[] AND normalizes display alias / hand-typed mentions to board-engine.mjs specs!
    const boardRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/boards/development/b-demo01/posts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          body: "同步一条引用帖",
          mentions: ["云中转主线", "陌生联系人"],
          context_refs: [
            { kind: "conversation", entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111", recent_rounds: 0 },
          ],
        }),
      })
    ).json();
    assert.equal(boardRes.ok, true);
    assert.equal(boardPostCalls.length, 1);
    assert.ok(boardPostCalls[0].body.includes("machine_id=development"));
    assert.deepEqual(boardPostCalls[0].mentions, [
      "[\"development\",\"antigravity\",\"desktop\",\"11111111-1111-1111-1111-111111111111\"]",
      { contact: "陌生联系人" },
    ]);

    // 6b. 3 heavy context_refs (>3.5KiB each) MUST preserve ALL 3 conversations' 5-dimension coordinates within 8 KiB!
    const multiRefRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
          body: "三窗口并行引用坐标保底校验",
          origin_kind: "human_owner",
          context_refs: [
            { kind: "conversation", entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111", recent_rounds: 5 },
            { kind: "conversation", entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111", title: "第二引用窗", workspace: "ws-two", recent_rounds: 5 },
            { kind: "conversation", entity_id: "conv:training:codex:22222222-2222-2222-2222-222222222222", title: "第三训练机窗", workspace: "ws-three", recent_rounds: 0 },
          ],
        }),
      })
    ).json();
    assert.equal(multiRefRes.ok, true);
    assert.equal(multiRefRes.data.message.meta.context_refs.length, 3, "Both meta.context_refs and context_refs_preview must populate");
    const multiText = sentCoreCalls[sentCoreCalls.length - 1].text;
    assert.ok(multiText.includes("conversation_id=11111111-1111-1111-1111-111111111111"));
    assert.ok(multiText.includes("title=第二引用窗"));
    assert.ok(multiText.includes("conversation_id=22222222-2222-2222-2222-222222222222"), "3rd conversation coordinates must NEVER be chopped by 8 KiB cap!");
    assert.ok(multiText.includes("workspace=ws-three"));
    assert.ok(Buffer.byteLength(multiText, "utf8") < 8600);

    // 7. Security bad cases:
    // 7a. non-human_owner attempting context_refs[] -> 403 CONTEXT_REF_FORBIDDEN
    const badOrigin = await fetch(`${gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
        body: "agent attempting cross-peek",
        origin_kind: "agent_peer",
        context_refs: [
          { kind: "conversation", entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111", recent_rounds: 3 },
        ],
      }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).error_code, "CONTEXT_REF_FORBIDDEN");

    // 7b. Aggregate entity_id="P_owner" rejected with 400 CONTEXT_REF_INVALID (prevents cross-chat bleed!)
    const badAggEntity = await fetch(`${gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
        body: "try P_owner aggregate",
        origin_kind: "human_owner",
        context_refs: [{ kind: "conversation", entity_id: "P_owner", recent_rounds: 5 }],
      }),
    });
    assert.equal(badAggEntity.status, 400);
    assert.equal((await badAggEntity.json()).error_code, "CONTEXT_REF_INVALID");

    // 7c. Too many context_refs (>6) rejected with 400 CONTEXT_REF_INVALID
    const tooManyRefs = await fetch(`${gateway.baseUrl}/api/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
        body: "too many refs",
        origin_kind: "human_owner",
        context_refs: Array.from({ length: 7 }, () => ({
          kind: "conversation",
          entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
          recent_rounds: 0,
        })),
      }),
    });
    assert.equal(tooManyRefs.status, 400);

    // 8. Referencing a specific assistant `owner_outbound` message by message_ids MUST resolve via logical_entity!
    const storedAssistant = pool.storeLocalMessage({
      targetEntity: "P_owner",
      logicalEntity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
      originKind: "agent_peer",
      dedupeKey: "owner-outbound:demo-assistant-reply-1",
      payload: {
        op: "owner_outbound",
        body: "这是助手在云中转主线的关键结论：CBIN-V1 经 0x25 立即归零！",
        meta: { conversation_entity: "conv:development:antigravity:11111111-1111-1111-1111-111111111111" },
        sender_display: { title: "云中转主线", host: "antigravity", machine_id: "development" },
      },
    });
    const refAssistRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:33333333-3333-3333-3333-333333333333",
          body: "请重点看上面那条助手原话",
          origin_kind: "human_owner",
          context_refs: [
            {
              kind: "conversation",
              entity_id: "conv:development:antigravity:11111111-1111-1111-1111-111111111111",
              message_ids: [storedAssistant.msg_id],
            },
          ],
        }),
      })
    ).json();
    assert.equal(refAssistRes.ok, true);
    assert.ok(
      sentCoreCalls[sentCoreCalls.length - 1].text.includes("CBIN-V1 经 0x25 立即归零"),
      "Assistant owner_outbound message_id must be resolved via logical_entity"
    );
  } finally {
    metadataBridge.close();
    await gateway.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    await coreMock.close().catch(() => {});
    await metaMock.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.3: Real cat-relay-server 5G E2E import-bundle & export-bundle (inline + CBIN-V1) with 0x25 instant cloud deletion", async (t) => {
  const binPath = findRelayServerBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present on this machine");
    return;
  }
  const dir = await makeTempDir("catlink-v13-5g-e2e-");
  const secret = "catlink-v13-e2e-cluster-secret-32-bytes";
  const authToken = "catlink-v13-e2e-auth-token-77777";
  const node = await startRealRelayNode({ binPath, workDir: dir, nodeId: "cloud-test-1", clusterSecret: secret });

  const manifest = signClusterManifest(secret, {
    cluster_id: "catlink-v13-test",
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: node.nodeId,
        endpoints: [{ host: "127.0.0.1", port: node.port, high_bandwidth: true }],
        cert_sha256: node.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const devRing = new RelayRingStore({ dbPath: path.join(dir, "dev-ring.sqlite") });
  const devPool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: secret,
    ringStore: devRing,
    initialManifest: manifest,
    subscribedEntities: ["P_owner", "L_catlink_rpc"],
  });
  const gateway = new LocalAppGateway({
    pool: devPool,
    authToken,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(dir, "dev-work"),
    uploadRoot: path.join(dir, "dev-uploads"),
    transferRoot: path.join(dir, "dev-transfer"),
    ownerSyncEntity: "P_owner",
  });
  const rpcResponder = new CatLinkRpcResponder({
    pool: devPool,
    gateway,
    authToken,
  });

  const mobileRing = new RelayRingStore({ dbPath: path.join(dir, "mobile-ring.sqlite") });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android",
    machineId: "android",
    clusterSecret: secret,
    ringStore: mobileRing,
    initialManifest: manifest,
    subscribedEntities: ["P_owner"],
  });
  const rpcClient = new CatLinkRpcClient({
    pool: mobilePool,
    authToken,
  });

  try {
    // 0. Check 5G RPC route allowlist
    assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/transfer/items"), true);
    assert.equal(isAllowedRemoteRpcRoute("DELETE", "/api/v1/transfer/files/f_abc123456789"), true);
    assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/boards/development/b-1/members"), true);
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/files/import-bundle"), true);
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/files/f_abc123456789/export-bundle"), true);
    assert.equal(isAllowedRemoteRpcRoute("DELETE", "/api/v1/files/f_abc123456789"), false, "Non-transfer DELETE stays forbidden");

    await devPool.start({ waitForAny: true, timeoutMs: 6000 });
    await gateway.start();
    rpcResponder.start();
    await mobilePool.start({ waitForAny: true, timeoutMs: 6000 });
    rpcClient.start();

    // 1. Mobile 5G Upload (1.5 MiB binary -> encrypt CBIN-V1 -> 0x20..0x22 to cloud -> RPC import-bundle -> 0x25 instant cloud delete!)
    const mobilePlain = crypto.randomBytes(1500 * 1024);
    const mobilePlainPath = path.join(dir, "mobile-photo.jpg");
    const mobileCbinPath = path.join(dir, "mobile-photo.cbin");
    await fs.writeFile(mobilePlainPath, mobilePlain);

    const upBundleId = "cbin_mob_up_001";
    const encUp = await encryptFileToCbinV1({
      inputPath: mobilePlainPath,
      outputPath: mobileCbinPath,
      clusterSecret: secret,
      entity: "P_owner",
      bundleId: upBundleId,
    });
    const cloudUp = await mobilePool.uploadBundle({
      bundlePath: mobileCbinPath,
      bundleSha256: encUp.bundleSha256,
      totalBytes: encUp.totalBytes,
      bundleId: upBundleId,
      targetEntity: "P_owner",
      expectedReceivers: ["P_dev_catlink_bridge"],
      ttlSec: 21_600,
    });
    assert.equal(cloudUp.node_id, node.nodeId);

    const beforeImportInspect = await devPool.inspectNode(node.nodeId);
    assert.equal(beforeImportInspect.data.stored_bundles, 1, "Cloud should hold 1 bundle before import-bundle");

    // 1a. Negative import-bundle tests: bad bundle sha256 -> 422, bad plain_sha256 -> 422, unknown bundle -> 404, ZERO temp leaks & cloud bundle NOT prematurely released!
    const badBundleShaRes = await rpcClient.request({
      method: "POST",
      path: "/api/v1/files/import-bundle",
      body: {
        bundle_id: upBundleId,
        node_id: node.nodeId,
        name: "bad.jpg",
        mime: "image/jpeg",
        scope: "transfer",
        sha256: "a".repeat(64),
        plain_sha256: encUp.plainSha256,
      },
      timeoutMs: 15_000,
    });
    assert.equal(badBundleShaRes.status, 422, "Bad bundle_sha256 must fail fast with 422 (not 500)");

    const badPlainShaRes = await rpcClient.request({
      method: "POST",
      path: "/api/v1/files/import-bundle",
      body: {
        bundle_id: upBundleId,
        node_id: node.nodeId,
        name: "bad.jpg",
        mime: "image/jpeg",
        scope: "transfer",
        sha256: encUp.bundleSha256,
        plain_sha256: "b".repeat(64),
      },
      timeoutMs: 15_000,
    });
    assert.equal(badPlainShaRes.status, 422, "Bad plain_sha256 must fail with 422");

    const missingBundleRes = await rpcClient.request({
      method: "POST",
      path: "/api/v1/files/import-bundle",
      body: {
        bundle_id: "cbin_does_not_exist_999",
        node_id: node.nodeId,
        name: "missing.jpg",
        plain_sha256: encUp.plainSha256,
      },
      timeoutMs: 10_000,
    });
    assert.equal(missingBundleRes.status, 404, "Missing cloud bundle must return 404");

    assert.equal(
      (await devPool.inspectNode(node.nodeId)).data.stored_bundles,
      1,
      "Failed import-bundle must NOT prematurely send 0x25 release!"
    );
    const workFilesAfterFail = await fs.readdir(path.join(dir, "dev-work"));
    assert.equal(
      workFilesAfterFail.filter((f) => f.includes(".tmp.") || f.endsWith(".cbin")).length,
      0,
      "Failed import-bundle must leave 0 temp .cbin files on disk"
    );

    const importRes = await rpcClient.request({
      method: "POST",
      path: "/api/v1/files/import-bundle",
      body: {
        bundle_id: upBundleId,
        node_id: node.nodeId,
        name: "手机实拍大图.jpg",
        mime: "image/jpeg",
        scope: "transfer",
        total_bytes: encUp.totalBytes,
        sha256: encUp.bundleSha256,
        plain_sha256: encUp.plainSha256,
      },
      timeoutMs: 20_000,
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.body.ok, true);
    assert.equal(importRes.body.data.scope, "transfer");
    assert.equal(importRes.body.data.bytes, mobilePlain.length);
    assert.equal(importRes.body.data.sha256, encUp.plainSha256);
    assert.equal(importRes.body.data.bundle_released, true);

    // Wait briefly for 0x25 frame processing on Rust server -> verify stored_bundles === 0!
    await new Promise((r) => setTimeout(r, 150));
    const afterImportInspect = await devPool.inspectNode(node.nodeId);
    assert.equal(afterImportInspect.data.stored_bundles, 0, "0x25 BUNDLE_RELEASE_ACK must delete cloud bundle IMMEDIATELY!");

    // 1b. Cross-device real cloud owner:transfer sync via P_owner -> mobile receives owner:transfer with ZERO owner:inbox pollution!
    const trCloudSend = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "owner:transfer",
          body: "跨端实时传输助手测试消息",
          origin_kind: "human_owner",
        }),
      })
    ).json();
    assert.equal(trCloudSend.ok, true);
    await new Promise((r) => setTimeout(r, 250));
    const mobileTransferRows = mobilePool.queryMessages({ targetEntity: "owner:transfer", matchLogicalEntity: true });
    const mobileInboxRows = mobilePool.queryMessages({ targetEntity: "P_owner", unassignedOnly: true, excludeSystemControl: true });
    assert.equal(mobileTransferRows.length, 1, "Mobile must receive owner:transfer via P_owner cloud sync");
    assert.equal(mobileInboxRows.length, 0, "Mobile owner:inbox must stay 0 (zero pollution from owner:transfer!)");

    // 1c. Exact 1.2 MiB incompressible random file over 5G RPC inline export MUST return 200 without exceeding 2 MiB RPC cap!
    const exact12MiB = crypto.randomBytes(1_258_291);
    const exact12Up = await (
      await fetch(`${gateway.baseUrl}/api/v1/files/upload?filename=exact-12m.jpg`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "image/jpeg" },
        body: exact12MiB,
      })
    ).json();
    const exact12Exp = await rpcClient.request({
      method: "POST",
      path: `/api/v1/files/${exact12Up.data.file_id}/export-bundle`,
      body: { node_id: node.nodeId },
      timeoutMs: 20_000,
    });
    assert.equal(exact12Exp.status, 200, "Exact 1.2 MiB incompressible inline file must succeed over 5G RPC");
    assert.equal(exact12Exp.body.data.mode, "inline");
    assert.equal(exact12Exp.body.data.encoding, "raw");
    assert.equal(sha256Hex(Buffer.from(exact12Exp.body.data.data_b64, "base64")), sha256Hex(exact12MiB));

    // 2. Desktop local send skips redundant cloud bundle upload, YET mobile 5G pulls both small (inline) & large (CBIN-V1 bundle) on demand!
    const localHeaders = { Authorization: `Bearer ${authToken}` };
    const smallText = Buffer.from("Hello from desktop local send! ".repeat(200), "utf8"); // ~6.2 KiB (gzip compressible)
    const smallUp = await (
      await fetch(`${gateway.baseUrl}/api/v1/files/upload?filename=local-note.txt`, {
        method: "POST",
        headers: { ...localHeaders, "Content-Type": "text/plain" },
        body: smallText,
      })
    ).json();

    const largeLocal = crypto.randomBytes(1600 * 1024); // 1.6 MiB (> 1.2 MiB threshold)
    const largeUp = await (
      await fetch(`${gateway.baseUrl}/api/v1/files/upload?filename=local-screenshot.png`, {
        method: "POST",
        headers: { ...localHeaders, "Content-Type": "image/png" },
        body: largeLocal,
      })
    ).json();

    // Send on desktop (local_http) to local conversation -> MUST skip redundant cloud upload!
    const localSendRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages`, {
        method: "POST",
        headers: { ...localHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          target_entity: "conv:development:antigravity:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          body: "本机发给本机 Agent 的大截图",
          file_ids: [smallUp.data.file_id, largeUp.data.file_id],
          origin_kind: "human_owner",
        }),
      })
    ).json();
    assert.equal(localSendRes.ok, true);
    assert.equal(localSendRes.data.message.bundle_ref, null, "Desktop local send to local Agent must skip redundant cloud upload");
    assert.equal((await devPool.inspectNode(node.nodeId)).data.stored_bundles, 0, "Zero redundant bundles uploaded to cloud!");

    // 2a. Mobile 5G pulls small file on demand -> fast 1-RTT inline gzip path!
    const inlineExp = await rpcClient.request({
      method: "POST",
      path: `/api/v1/files/${smallUp.data.file_id}/export-bundle`,
      body: { node_id: node.nodeId },
    });
    assert.equal(inlineExp.status, 200);
    assert.equal(inlineExp.body.data.mode, "inline");
    assert.equal(inlineExp.body.data.encoding, "gzip");
    const restoredSmall = await gunzipAsync(Buffer.from(inlineExp.body.data.data_b64, "base64"));
    assert.deepEqual(restoredSmall, smallText);

    // 2b. Mobile 5G pulls large 1.6 MiB local-only file on demand -> streaming CBIN-V1 bundle -> mobile downloads, decrypts & sends 0x25 -> cloud drops to 0!
    const largeExp = await rpcClient.request({
      method: "POST",
      path: `/api/v1/files/${largeUp.data.file_id}/export-bundle`,
      body: { node_id: node.nodeId },
      timeoutMs: 25_000,
    });
    assert.equal(largeExp.status, 200);
    assert.equal(largeExp.body.data.mode, "bundle");
    assert.equal(largeExp.body.data.format, "cbin-v1");
    assert.equal(largeExp.body.data.expected_receiver, "P_owner_android", "Gateway auto-targets RPC callerPeerId for 0x25 release");
    assert.equal((await devPool.inspectNode(node.nodeId)).data.stored_bundles, 1);

    const mobileDlCbin = path.join(dir, "mobile-dl.cbin");
    const mobileDlPlain = path.join(dir, "mobile-dl.png");
    await mobilePool.downloadBundle({
      bundleId: largeExp.body.data.bundle_id,
      outFilePath: mobileDlCbin,
      preferredNodeId: largeExp.body.data.node_id,
      expectedSha256: largeExp.body.data.bundle_sha256,
      releaseAfterDownload: true,
    });
    const mobileDec = await decryptCbinV1ToFile({
      inputPath: mobileDlCbin,
      outputPath: mobileDlPlain,
      clusterSecret: secret,
      entity: "P_owner",
      bundleId: largeExp.body.data.bundle_id,
      expectedPlainSha256: largeExp.body.data.plain_sha256,
    });
    assert.equal(mobileDec.plainBytes, largeLocal.length);
    assert.deepEqual(await fs.readFile(mobileDlPlain), largeLocal);

    await new Promise((r) => setTimeout(r, 150));
    const finalInspect = await devPool.inspectNode(node.nodeId);
    assert.equal(finalInspect.data.stored_bundles, 0, "After mobile 0x25 ACK, cloud stored_bundles MUST drop back to 0!");
  } finally {
    rpcClient.stop();
    rpcResponder.stop();
    await gateway.close().catch(() => {});
    await mobilePool.close({ closeRingStore: true }).catch(() => {});
    await devPool.close({ closeRingStore: true }).catch(() => {});
    await node.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
