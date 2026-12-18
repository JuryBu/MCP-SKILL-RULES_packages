import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { RelayRingStore } from "../src/ring-store.mjs";
import { CatLinkMediaStore, isSensitiveAttachmentPath } from "../src/gateway/media-store.mjs";
import { CatLinkOwnerOutboundBridge } from "../src/gateway/owner-outbound.mjs";
import { CATLINK_OWNER_ENTITY, mapGatewayErrorToStatus } from "../src/catlink-rpc.mjs";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test("v3.1.3 Plan 16 alignment: empty allowedStagedRoots permits arbitrary non-sensitive local files while strictly blocking sensitive paths, hard-link aliases, and preserving explicit allowlist compatibility", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v313-plan16-"));
  const scratchLikeDir = path.join(dir, "brain", "conv-demo", "scratch");
  const sshDir = path.join(dir, ".ssh");
  const geminiPrivateDir = path.join(dir, ".gemini", "private");
  const restrictedRoot = path.join(dir, "only-allowed");
  await Promise.all([
    fs.mkdir(scratchLikeDir, { recursive: true }),
    fs.mkdir(sshDir, { recursive: true }),
    fs.mkdir(geminiPrivateDir, { recursive: true }),
    fs.mkdir(restrictedRoot, { recursive: true }),
  ]);

  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
  );
  const scratchImg = path.join(scratchLikeDir, "chart.png");
  const envFile = path.join(scratchLikeDir, ".env");
  const sshKeyFile = path.join(sshDir, "id_ed25519");
  const privateCfgFile = path.join(geminiPrivateDir, "bridge-config.private.json");
  const sqliteWalFile = path.join(scratchLikeDir, "catlink-ring.sqlite-wal");
  const pemFile = path.join(scratchLikeDir, "server.pem");
  const hardlinkTarget = path.join(scratchLikeDir, "original.txt");
  const hardlinkAlias = path.join(scratchLikeDir, "alias.txt");

  await Promise.all([
    fs.writeFile(scratchImg, samplePng),
    fs.writeFile(envFile, "SECRET=123\n"),
    fs.writeFile(sshKeyFile, "dummy-key-data"),
    fs.writeFile(privateCfgFile, '{"token":"dummy"}'),
    fs.writeFile(sqliteWalFile, "wal-bytes"),
    fs.writeFile(pemFile, "pem-bytes"),
    fs.writeFile(hardlinkTarget, "hardlink-body"),
  ]);
  await fs.link(hardlinkTarget, hardlinkAlias);

  // Unit assertions for sensitive path blacklist parity with communication-core Plan 16
  assert.equal(isSensitiveAttachmentPath(scratchImg), false);
  assert.equal(isSensitiveAttachmentPath(envFile), true);
  assert.equal(isSensitiveAttachmentPath(sshKeyFile), true);
  assert.equal(isSensitiveAttachmentPath(privateCfgFile), true);
  assert.equal(isSensitiveAttachmentPath(sqliteWalFile), true);
  assert.equal(isSensitiveAttachmentPath(pemFile), true);
  assert.equal(isSensitiveAttachmentPath("\\\\fileserver\\share\\a.png"), true);
  assert.equal(isSensitiveAttachmentPath("C:\\temp\\a.png:hidden"), true);
  assert.equal(isSensitiveAttachmentPath("C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data"), true);
  assert.equal(isSensitiveAttachmentPath("C:\\Windows\\System32\\config\\SAM"), true);

  const ringStore = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const fakePool = {
    peerId: "P_dev_v313",
    machineId: "development",
    isTenantMode: false,
    ringStore,
    getAuthenticatedNodeIds: () => ["aliyun-hz-1"],
    async sendMessage(opts) {
      return {
        envelope: {
          msg_id: opts.msgId,
          dedupe_key: opts.dedupeKey,
          from_peer: "P_dev_v313",
          from_machine: "development",
          target_entity: opts.targetEntity,
          origin_kind: opts.originKind,
          created_at_ms: Date.now(),
        },
        nodes: ["aliyun-hz-1"],
      };
    },
  };

  // 1. Empty allowedStagedRoots: [] -> allows arbitrary non-sensitive local file (e.g. brain/<id>/scratch/chart.png)
  const mediaStoreOpen = new CatLinkMediaStore({
    pool: fakePool,
    bundleWorkDir: dir,
    uploadRoot: path.join(dir, "uploads-open"),
    transferRoot: path.join(dir, "transfer-open"),
    chatThumbsRoot: path.join(dir, "thumbs-open"),
    bundleCacheRoot: path.join(dir, "cache-open"),
    allowedStagedRoots: [],
  });
  await mediaStoreOpen.reconcileOnStartup();

  const internalToken = "v313-internal-token-test";
  const bridge = new CatLinkOwnerOutboundBridge({
    pool: fakePool,
    mediaStore: mediaStoreOpen,
    broadcastWs: () => {},
    internalToken,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    bundleWorkDir: dir,
    catlinkBundleTtlSec: 3600,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/internal/owner-outbound") {
        await bridge.handlePost(req, res);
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const postAtt = async (id, filePath, buf) => {
    return await fetch(`${baseUrl}/internal/owner-outbound`, {
      method: "POST",
      headers: { Authorization: `Bearer ${internalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: `msg-${id}`,
        delivery_id: `del-${id}`,
        text: `test ${id}`,
        attachments: [
          {
            name: path.basename(filePath),
            staged_path: filePath,
            mime_type: "image/png",
            bytes: buf.length,
            sha256: sha256Hex(buf),
          },
        ],
      }),
    });
  };

  try {
    // Normal scratch image passes 200 accepted!
    const okRes = await postAtt("ok-scratch", scratchImg, samplePng);
    assert.equal(okRes.status, 200, "Ordinary non-sensitive local file must pass when allowedStagedRoots=[]");
    const okJson = await okRes.json();
    assert.equal(okJson.status, "accepted");
    assert.equal([...mediaStoreOpen.listAllUploadedFiles()].length, 1);

    // Every sensitive path & hard-link alias MUST fail 422 and leave zero staged artifacts
    const blockedCases = [
      ["env", envFile, Buffer.from("SECRET=123\n")],
      ["ssh", sshKeyFile, Buffer.from("dummy-key-data")],
      ["private-json", privateCfgFile, Buffer.from('{"token":"dummy"}')],
      ["sqlite-wal", sqliteWalFile, Buffer.from("wal-bytes")],
      ["pem", pemFile, Buffer.from("pem-bytes")],
      ["hardlink", hardlinkAlias, Buffer.from("hardlink-body")],
    ];
    for (const [label, fp, buf] of blockedCases) {
      const res = await postAtt(`blocked-${label}`, fp, buf);
      assert.equal(res.status, 422, `Expected 422 for blocked case '${label}', got ${res.status}`);
    }
    assert.equal([...mediaStoreOpen.listAllUploadedFiles()].length, 1, "Blocked attachments must not leave files in uploadRoot");

    // 2. Explicit non-empty allowedStagedRoots still strictly enforces allowlist compatibility
    const mediaStoreNarrow = new CatLinkMediaStore({
      pool: fakePool,
      bundleWorkDir: dir,
      uploadRoot: path.join(dir, "uploads-narrow"),
      transferRoot: path.join(dir, "transfer-narrow"),
      chatThumbsRoot: path.join(dir, "thumbs-narrow"),
      bundleCacheRoot: path.join(dir, "cache-narrow"),
      allowedStagedRoots: [restrictedRoot],
    });
    await mediaStoreNarrow.reconcileOnStartup();
    await assert.rejects(
      () =>
        mediaStoreNarrow.copyVerifiedStagedAttachment({
          name: "chart.png",
          staged_path: scratchImg,
          bytes: samplePng.length,
          sha256: sha256Hex(samplePng),
        }),
      (err) => err?.code === "ATTACHMENT_VERIFY_FAILED" && /outside allowed roots/i.test(err.message)
    );
    const insideAllowed = path.join(restrictedRoot, "allowed.png");
    await fs.writeFile(insideAllowed, samplePng);
    const copied = await mediaStoreNarrow.copyVerifiedStagedAttachment({
      name: "allowed.png",
      staged_path: insideAllowed,
      bytes: samplePng.length,
      sha256: sha256Hex(samplePng),
    });
    const storedMeta = mediaStoreNarrow.getUploadedFile(copied.file_id);
    assert.ok(storedMeta && fsSync.existsSync(storedMeta.filePath));
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(() => resolve()));
    ringStore.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
