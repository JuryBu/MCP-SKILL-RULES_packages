import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { startCatLinkBridge } from "../src/catlink-bridge.mjs";
import { isAllowedRemoteRpcRoute } from "../src/catlink-rpc.mjs";
import { buildCbinChunkAad } from "../src/catlink-bin-crypto.mjs";
import { decodePairingQrV3 } from "../src/domain/domain-crypto.mjs";
import { ed25519PublicFromSeed } from "../src/social/identity-crypto.mjs";
import { signClusterManifest, verifyClusterManifest } from "../src/crypto.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_BIN =
  process.env.CAT_RELAY_SERVER_BIN ||
  path.resolve(__dirname, "../relay-server/target/release", process.platform === "win32" ? "cat-relay-server.exe" : "cat-relay-server");

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.connect({ host: "127.0.0.1", port }, () => {
          s.destroy();
          resolve();
        });
        s.on("error", reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(`Timed out waiting for port ${port}`);
}

async function fetchLeafCertSha256(port) {
  return await new Promise((resolve, reject) => {
    const sock = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const der = sock.getPeerCertificate(true)?.raw;
      sock.destroy();
      if (!der) return reject(new Error("Missing peer certificate"));
      resolve(crypto.createHash("sha256").update(der).digest("hex"));
    });
    sock.on("error", reject);
  });
}

async function startRealCloudNode({ nodeId, dataDir, clusterSecret }) {
  await fs.mkdir(dataDir, { recursive: true });
  const port = await findFreePort();
  const proc = spawn(
    RELAY_BIN,
    [
      "--listen",
      `127.0.0.1:${port}`,
      "--data-dir",
      dataDir,
      "--node-id",
      nodeId,
      "--cluster-secret",
      clusterSecret,
      "--max-disk-mb",
      "64",
      "--social-max-disk-mb",
      "128",
      "--tenant-default-quota-mb",
      "64",
      "--guest-pool-quota-mb",
      "256",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });
  await waitForPort(port);
  const certSha256 = await fetchLeafCertSha256(port);
  return {
    nodeId,
    port,
    certSha256,
    proc,
    getStderr: () => stderr,
    descriptor() {
      return {
        node_id: nodeId,
        endpoints: [{ host: "127.0.0.1", port, high_bandwidth: true, servername: "catrelay-v1.internal" }],
        cert_sha256: certSha256,
        state: "ACTIVE",
        priority: 100,
      };
    },
    async stop() {
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              proc.kill("SIGKILL");
            } catch {}
            resolve();
          }, 2000);
          proc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

async function waitUntil(fn, timeoutMs = 8_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return lastVal;
}

async function apiReq(baseUrl, authToken, method, reqPath, body = null) {
  const headers = { Authorization: `Bearer ${authToken}` };
  const init = { method, headers };
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${reqPath}`, init);
  const json = await resp.json().catch(() => null);
  return { status: resp.status, body: json };
}

async function postTlsWebhook(port, hookPath, jsonObj) {
  const bodyBuf = Buffer.from(JSON.stringify(jsonObj), "utf8");
  return await new Promise((resolve, reject) => {
    const sock = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const req =
        `POST ${hookPath} HTTP/1.1\r\n` +
        `Host: localhost\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${bodyBuf.length}\r\n` +
        `Connection: close\r\n\r\n`;
      sock.write(req);
      sock.write(bodyBuf);
    });
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
}

test("CatLink v3.0.0 Full Dual-Cloud E2E: init_domain, secretless tenant a1# join, p2#(v:3), v3_tenant_aead, CBIN-V2 import/export, sealed thk_ webhook & leave-preserving-history", async (t) => {
  if (!existsSync(RELAY_BIN)) {
    t.skip(`cat-relay-server binary not present at ${RELAY_BIN}`);
    return;
  }
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3-e2e-"));
  const clusterSecret = `v3-e2e-secret-${crypto.randomBytes(24).toString("hex")}`;
  const ownerAuthToken = `own_tok_${crypto.randomBytes(16).toString("hex")}`;
  const tenantAuthToken = `ten_tok_${crypto.randomBytes(16).toString("hex")}`;

  let cloudA = null;
  let cloudB = null;
  let ownerBridge = null;
  let tenantBridge = null;

  try {
    cloudA = await startRealCloudNode({ nodeId: "cloud-sh-test", dataDir: path.join(tmpRoot, "cloud-a"), clusterSecret });
    cloudB = await startRealCloudNode({ nodeId: "cloud-hz-test", dataDir: path.join(tmpRoot, "cloud-b"), clusterSecret });

    const manifest = signClusterManifest(clusterSecret, {
      epoch: 10,
      updated_at_ms: Date.now(),
      nodes: [cloudA.descriptor(), cloudB.descriptor()],
      entities: {},
      tombstones: [],
    });

    // 1. Start Owner Bridge (holds cluster_secret -> owner_dual_v2)
    ownerBridge = await startCatLinkBridge({
      machine_id: "dev_owner_v3",
      peer_id: "P_dev_owner_v3",
      display_name: "OwnerPC",
      listen_host: "127.0.0.1",
      listen_port: 0,
      auth_token: ownerAuthToken,
      work_dir: path.join(tmpRoot, "owner-work"),
      cloud_config: { cluster_secret: clusterSecret, manifest },
      startup_cloud_wait_ms: 4000,
    });

    // Wait for BOTH clouds to authenticate on v2 with node_ed25519_pk and sync dual-node manifest to both clouds
    const bothReady = await waitUntil(
      () => ownerBridge.pool.getNodeHelloMetadata().filter((n) => n.authenticated && n.is_v2 && n.node_ed25519_pk).length === 2,
      8_000
    );
    assert.ok(bothReady, "Owner Bridge must connect to both v3 clouds with node_ed25519_pk");
    await ownerBridge.pool.sendAdminControl("sync_manifest", { manifest }, { targetNodeId: cloudA.nodeId });
    await ownerBridge.pool.sendAdminControl("sync_manifest", { manifest }, { targetNodeId: cloudB.nodeId });

    // 2. Verify GET /api/v1/bootstrap advertises v3.0 / 24 capabilities / array_summary
    const bootRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "GET", "/api/v1/bootstrap");
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.body.data.protocol_version, "3.0");
    assert.equal(bootRes.body.data.bridge_version, "3.1.11");
    assert.equal(Object.keys(bootRes.body.data.capabilities).length, 25);
    assert.equal(bootRes.body.data.capabilities.profile_avatars_v1, true);
    assert.equal(bootRes.body.data.capabilities.logical_array_v3, true);
    assert.equal(bootRes.body.data.capabilities.tenant_isolation_v3, true);
    assert.equal(bootRes.body.data.capabilities.domain_admin_console, true);
    assert.equal(bootRes.body.data.capabilities.array_access_pass_v3, true);
    assert.equal(bootRes.body.data.capabilities.remote_relay_tenant_tickets, false);
    assert.ok(bootRes.body.data.array_summary);

    // 3. Initialize Logical Array Domain on loopback HTTP -> anchors root pk across BOTH clouds
    const initRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/init", {
      display_name: "星尘逻辑阵列",
    });
    assert.equal(initRes.status, 200, `init_domain failed: ${JSON.stringify(initRes.body)}`);
    const domainId = initRes.body.data.domain_id;
    assert.match(domainId, /^dom_[a-f0-9]{16}$/);
    assert.equal(initRes.body.data.epoch, 1);
    assert.equal(initRes.body.data.nodes_count, 2);

    // Give dual-cloud peer replication a brief beat so cloudB also has the topology
    await new Promise((r) => setTimeout(r, 350));

    // 4. Issue a full_tenant a1# Access Pass
    const passRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/passes", {
      label: "给小明的通行证",
      scope: "full_tenant",
      allow_remote_relay: false,
      quota_mb: 128,
      max_uses: 2,
      ttl_sec: 3600,
    });
    assert.equal(passRes.status, 200, `create pass failed: ${JSON.stringify(passRes.body)}`);
    const a1Uri = passRes.body.data.uri;
    assert.ok(a1Uri.startsWith("catlink://a1#"));
    assert.equal(passRes.body.data.registered_on_cloud, true);

    // 5. Start a COMPLETELY SECRETLESS Friend/Tenant Bridge (ZERO cluster_secret!)
    tenantBridge = await startCatLinkBridge({
      machine_id: "friend_pc_v3",
      peer_id: "P_friend_pc_v3",
      display_name: "FriendPC",
      listen_host: "127.0.0.1",
      listen_port: 0,
      auth_token: tenantAuthToken,
      work_dir: path.join(tmpRoot, "tenant-work"),
      domain_mode: "tenant",
      cloud_config: {},
      startup_cloud_wait_ms: 2000,
    });
    assert.equal(tenantBridge.pool.hasClusterSecret, false);
    assert.equal(tenantBridge.pool.isTenantMode, true);

    // Offline inspect via Bridge (zero side effects)
    const inspRes = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/array/pass/inspect", {
      access_pass_a1: a1Uri,
    });
    assert.equal(inspRes.status, 200);
    assert.equal(inspRes.body.data.valid, true);
    assert.equal(inspRes.body.data.domain_id, domainId);
    assert.equal(inspRes.body.data.domain_name, "星尘逻辑阵列");
    assert.equal(inspRes.body.data.label, "给小明的通行证");
    assert.equal(inspRes.body.data.scope, "full_tenant");
    assert.equal(inspRes.body.data.bootstrap_nodes.length, 2);

    // 6. Tenant joins the logical array via a1# on loopback HTTP
    const joinRes = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/array/join", {
      access_pass_a1: a1Uri,
    });
    assert.equal(joinRes.status, 200, `tenant join failed: ${JSON.stringify(joinRes.body)}`);
    assert.equal(joinRes.body.data.joined, true);
    assert.equal(joinRes.body.data.domain_id, domainId);
    assert.equal(joinRes.body.data.scope, "full_tenant");
    assert.ok(joinRes.body.data.connected_nodes_count >= 1);
    assert.ok(joinRes.body.data.grant_cert?.grant_id?.startsWith("tg_"));

    // 7. Tenant pairing QR emits secretless catlink://p2# (v: 3) with ZERO cluster_secret!
    const qrRes = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "GET", "/api/v1/pairing/qr");
    assert.equal(qrRes.status, 200, `pairing qr failed: ${JSON.stringify(qrRes.body)}`);
    assert.equal(qrRes.body.data.version, 3);
    assert.equal(qrRes.body.data.cluster_secret, undefined);
    assert.ok(qrRes.body.data.compact_uri.startsWith("catlink://p2#"));
    const decodedQr = decodePairingQrV3(qrRes.body.data.compact_uri);
    assert.equal(decodedQr.v, 3);
    assert.equal(decodedQr.d, domainId);
    assert.equal(decodedQr.u, tenantBridge.socialService.uid);
    assert.equal(decodedQr.t, tenantAuthToken);
    assert.equal(decodedQr.s, undefined);

    // 8. Tenant sends zero-knowledge v3_tenant_aead message; Owner NEVER sees tenant's private space!
    const tenantMsg = await tenantBridge.pool.sendMessage({
      targetEntity: "P_owner",
      originKind: "human_owner",
      payload: { body: "亲友的端到端私密笔记", meta: { conversation_entity: "owner:inbox" } },
    });
    assert.equal(tenantMsg.envelope.enc_scheme, "v3_tenant_aead");
    assert.equal(tenantMsg.envelope.from_uid, tenantBridge.socialService.uid);
    assert.ok(tenantMsg.envelope.sender_sig_hex);

    const tenantHist = tenantBridge.pool.queryMessages({ targetEntity: "P_owner", limit: 20 });
    assert.ok(tenantHist.some((m) => m.payload?.body === "亲友的端到端私密笔记"));
    // Owner's ring store must remain 100% isolated from tenant private messages
    await new Promise((r) => setTimeout(r, 250));
    const ownerHist = ownerBridge.pool.queryMessages({ targetEntity: "P_owner", limit: 20 });
    assert.equal(
      ownerHist.some((m) => m.payload?.body === "亲友的端到端私密笔记"),
      false,
      "Owner Bridge MUST NEVER receive tenant private-space messages"
    );

    // 9. Locked Tenant CBIN-V2 Attachment Contract: upload -> export-bundle (cbin-v2 + namespace=tenant + file_key_hex) -> import-bundle roundtrip
    const sampleBytes = crypto.randomBytes(96 * 1024);
    const sampleSha = crypto.createHash("sha256").update(sampleBytes).digest("hex");
    const upResp = await fetch(`${tenantBridge.gateway.baseUrl}/api/v1/files/upload?filename=tenant-doc.bin`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tenantAuthToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: sampleBytes,
    });
    const upJson = await upResp.json();
    assert.equal(upResp.status, 200);
    const uploadedFileId = upJson.data.file_id;

    const expRes = await apiReq(
      tenantBridge.gateway.baseUrl,
      tenantAuthToken,
      "POST",
      `/api/v1/files/${uploadedFileId}/export-bundle`,
      { force_bundle: true }
    );
    assert.equal(expRes.status, 200, `export-bundle failed: ${JSON.stringify(expRes.body)}`);
    assert.equal(expRes.body.data.format, "cbin-v2");
    assert.equal(expRes.body.data.cbin_version, 2);
    assert.equal(expRes.body.data.namespace, "tenant");
    assert.match(expRes.body.data.file_key_hex, /^[a-f0-9]{64}$/);

    const impRes = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/files/import-bundle", {
      bundle_id: expRes.body.data.bundle_id,
      node_id: expRes.body.data.node_id,
      plain_sha256: sampleSha,
      bundle_sha256: expRes.body.data.bundle_sha256,
      total_bytes: expRes.body.data.total_bytes,
      cbin_version: 2,
      file_key_hex: expRes.body.data.file_key_hex,
      namespace: "tenant",
      name: "tenant-roundtrip.bin",
    });
    assert.equal(impRes.status, 200, `import-bundle failed: ${JSON.stringify(impRes.body)}`);
    assert.equal(impRes.body.data.sha256, sampleSha);
    assert.equal(impRes.body.data.bytes, sampleBytes.length);
    assert.equal(impRes.body.data.bundle_released, true);

    // 10. Tenant Sealed Webhook (thk_*) -> real TLS POST -> unsealed into tenant history as external_untrusted
    const whReg = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/webhooks", {
      target_entity: "P_owner",
    });
    assert.equal(whReg.status, 200, `tenant webhook register failed: ${JSON.stringify(whReg.body)}`);
    const hookPath = whReg.body.data.hook_path;
    assert.ok(hookPath.startsWith("/hook/thk_"));

    // Determine which cloud node registered the webhook (or post to the primary connected node)
    const connectedId = tenantBridge.pool.getAuthenticatedNodeIds()[0];
    const whPort = connectedId === "cloud-sh-test" ? cloudA.port : cloudB.port;
    const whHttpResp = await postTlsWebhook(whPort, hookPath, {
      op: "catlink_rpc",
      event: "github_push",
      note: "sealed-alert-ok",
    });
    assert.ok(
      whHttpResp.startsWith("HTTP/1.1 202") || whHttpResp.startsWith("HTTP/1.1 200"),
      `unexpected webhook HTTP response: ${whHttpResp}`
    );

    const gotSealed = await waitUntil(() => {
      const list = tenantBridge.pool.queryMessages({ targetEntity: "P_owner", limit: 30 });
      return list.find((m) => m.enc_scheme === "v3_webhook_sealed" && JSON.stringify(m.payload).includes("sealed-alert-ok"));
    }, 6_000);
    assert.ok(gotSealed, "Tenant Bridge must receive and unseal v3_webhook_sealed webhook event");
    assert.equal(gotSealed.external_untrusted, true);
    assert.equal(gotSealed.historical_read_only, true);
    // R3 B-P0-5: getMessageById must preserve external_untrusted & route to owner:inbox
    const sealedById = tenantBridge.pool.getMessageById(gotSealed.msg_id);
    assert.equal(sealedById?.external_untrusted, true);
    assert.equal(sealedById?.logical_entity, "owner:inbox");

    // R3 B-P1-5: /api/v1/files/import-bundle & export-bundle MUST reject disallowed namespace="social" with 403
    const badNsExp = await apiReq(
      tenantBridge.gateway.baseUrl,
      tenantAuthToken,
      "POST",
      `/api/v1/files/${uploadedFileId}/export-bundle`,
      { force_bundle: true, namespace: "social" }
    );
    assert.equal(badNsExp.status, 403);
    assert.equal(badNsExp.body.error_code, "NAMESPACE_FORBIDDEN");
    const badNsImp = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/files/import-bundle", {
      bundle_id: expRes.body.data.bundle_id,
      plain_sha256: sampleSha,
      cbin_version: 2,
      file_key_hex: expRes.body.data.file_key_hex,
      namespace: "social",
    });
    assert.equal(badNsImp.status, 403);
    assert.equal(badNsImp.body.error_code, "NAMESPACE_FORBIDDEN");

    // 11. Admin lists tenants & updates tenant quota (accepts quota_mb)
    const tenantsRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "GET", "/api/v1/admin/domain/tenants");
    assert.equal(tenantsRes.status, 200);
    const tenantUid = tenantBridge.socialService.uid;
    assert.ok(tenantsRes.body.data.tenants.some((t) => t.uid === tenantUid));

    const patchRes = await apiReq(
      ownerBridge.gateway.baseUrl,
      ownerAuthToken,
      "PATCH",
      `/api/v1/admin/domain/tenants/${encodeURIComponent(tenantUid)}`,
      { quota_mb: 192 }
    );
    assert.equal(patchRes.status, 200, `patch tenant failed: ${JSON.stringify(patchRes.body)}`);

    // 12. Tenant self-service leave preserves 100% of local chat history while disconnecting clouds
    const leaveRes = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/array/leave", {});
    assert.equal(leaveRes.status, 200, `leave failed: ${JSON.stringify(leaveRes.body)}`);
    assert.equal(leaveRes.body.data.left, true);
    assert.equal(leaveRes.body.data.local_history_preserved, true);
    assert.equal(tenantBridge.pool.getAuthenticatedNodeIds().length, 0);
    // R3 A-P0-3: after leaving, active domain_id must be null (never resurrect old left domain)
    const statusAfterLeave = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "GET", "/api/v1/array/status");
    assert.equal(statusAfterLeave.status, 200);
    assert.equal(statusAfterLeave.body.data.domain_id, null);
    assert.equal(statusAfterLeave.body.data.status, "unjoined");

    const histAfterLeave = tenantBridge.pool.queryMessages({ targetEntity: "P_owner", limit: 30 });
    assert.ok(
      histAfterLeave.some((m) => m.payload?.body === "亲友的端到端私密笔记"),
      "Local tenant chat history MUST survive POST /api/v1/array/leave"
    );
  } finally {
    if (tenantBridge) await tenantBridge.close().catch(() => {});
    if (ownerBridge) await ownerBridge.close().catch(() => {});
    if (cloudB) await cloudB.stop().catch(() => {});
    if (cloudA) await cloudA.stop().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v3.0.0 Red-Team Security: loopback-only root key fence, RPC allowlist, delegation issue/revoke & tenant kick anti-resurrection", async () => {
  // 0. R3 crypto boundary checks: empty clusterSecret HMAC bypass blocked + CBIN AAD pipe injection blocked
  const forgedEmptyManifest = signClusterManifest("", { epoch: 99, updated_at_ms: Date.now(), nodes: [], entities: {}, tombstones: [] });
  assert.equal(verifyClusterManifest("", forgedEmptyManifest), false, "verifyClusterManifest MUST reject empty clusterSecret");
  assert.throws(() => buildCbinChunkAad("bad|bundle", 0, true, 2), (err) => err?.code === "CBIN_INVALID_BUNDLE_ID");

  // 1. Static RPC allowlist audit: ONLY read-only array/status & offline pass/inspect permitted over 5G RPC
  assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/array/status"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/array/pass/inspect"), true);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/array/join"), false);
  assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/array/leave"), false);
  for (const [m, p] of [
    ["POST", "/api/v1/admin/domain/init"],
    ["GET", "/api/v1/admin/domain/overview"],
    ["POST", "/api/v1/admin/domain/passes"],
    ["POST", "/api/v1/admin/domain/passes/ap_123/revoke"],
    ["GET", "/api/v1/admin/domain/tenants"],
    ["PATCH", "/api/v1/admin/domain/tenants/u_00000000000000000000"],
    ["POST", "/api/v1/admin/domain/tenants/u_00000000000000000000/kick"],
    ["POST", "/api/v1/admin/domain/delegations"],
    ["POST", "/api/v1/admin/domain/operators"],
    ["POST", "/api/v1/admin/domain/delegations/dlg_1234567890abcdef/revoke"],
    ["POST", "/api/v1/admin/domain/topology/sync"],
  ]) {
    assert.equal(isAllowedRemoteRpcRoute(m, p), false, `5G RPC allowlist MUST reject ${m} ${p}`);
  }

  if (!existsSync(RELAY_BIN)) {
    return;
  }
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3-redteam-"));
  const clusterSecret = `v3-rt-secret-${crypto.randomBytes(24).toString("hex")}`;
  const ownerAuthToken = `own_rt_${crypto.randomBytes(16).toString("hex")}`;
  const tenantAuthToken = `ten_rt_${crypto.randomBytes(16).toString("hex")}`;

  let cloudA = null;
  let ownerBridge = null;
  let tenantBridge = null;

  try {
    cloudA = await startRealCloudNode({ nodeId: "cloud-rt-1", dataDir: path.join(tmpRoot, "cloud-a"), clusterSecret });
    const manifest = signClusterManifest(clusterSecret, {
      epoch: 10,
      updated_at_ms: Date.now(),
      nodes: [cloudA.descriptor()],
      entities: {},
      tombstones: [],
    });

    ownerBridge = await startCatLinkBridge({
      machine_id: "dev_rt_owner",
      peer_id: "P_dev_rt_owner",
      listen_host: "127.0.0.1",
      listen_port: 0,
      auth_token: ownerAuthToken,
      work_dir: path.join(tmpRoot, "owner-work"),
      cloud_config: { cluster_secret: clusterSecret, manifest },
      startup_cloud_wait_ms: 4000,
    });
    const ready = await waitUntil(
      () => ownerBridge.pool.getNodeHelloMetadata().some((n) => n.authenticated && n.is_v2 && n.node_ed25519_pk),
      6_000
    );
    assert.ok(ready);

    // 2. Non-loopback sources (lan_tls & remote_rpc) MUST be blocked with LOOPBACK_ONLY on all admin/join/leave routes
    for (const src of ["lan_tls", "remote_rpc"]) {
      for (const [m, p, b] of [
        ["POST", "/api/v1/admin/domain/init", { display_name: "Evil" }],
        ["POST", "/api/v1/admin/domain/passes", { label: "Evil" }],
        ["POST", "/api/v1/admin/domain/delegations", { delegatee_pk: "11".repeat(32) }],
        ["POST", "/api/v1/admin/domain/operators", { delegatee_pk: "11".repeat(32) }],
        ["POST", "/api/v1/admin/domain/topology/sync", {}],
        ["POST", "/api/v1/array/join", { access_pass_a1: "catlink://a1#abc" }],
        ["POST", "/api/v1/array/leave", {}],
      ]) {
        await assert.rejects(
          () =>
            ownerBridge.gateway.dispatchInternal({
              method: m,
              path: p,
              body: b,
              authToken: ownerAuthToken,
              context: { source: src },
            }),
          (err) => err?.code === "LOOPBACK_ONLY",
          `${src} MUST get LOOPBACK_ONLY on ${m} ${p}`
        );
      }
    }

    // Initialize domain on loopback
    const initRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/init", {
      display_name: "RedTeamArray",
    });
    assert.equal(initRes.status, 200);

    // 3. Operator delegation: reject manage_delegations (bit6), accept normal operator via alias `/operators`, then revoke & bump epoch
    const mobileSeed = crypto.randomBytes(32);
    const mobilePkHex = ed25519PublicFromSeed(mobileSeed).toString("hex");
    const badDel = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/delegations", {
      delegatee_pk: mobilePkHex,
      permissions: ["issue_pass", "manage_delegations"],
    });
    assert.equal(badDel.status, 400);
    assert.equal(badDel.body.error_code, "INVALID_PERMISSION_MASK");

    const goodDel = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/operators", {
      delegatee_pk: mobilePkHex,
      label: "RedMagic Phone",
      permissions: ["issue_pass", "revoke_pass", "set_quota", "kick_tenant"],
    });
    assert.equal(goodDel.status, 200, `issue operator failed: ${JSON.stringify(goodDel.body)}`);
    const delId = goodDel.body.data.delegation.delegation_id;
    assert.match(delId, /^dlg_[a-f0-9]{16}$/);

    // Revoke delegation -> cloud revokes & bumps topology epoch to 2
    const revDel = await apiReq(
      ownerBridge.gateway.baseUrl,
      ownerAuthToken,
      "POST",
      `/api/v1/admin/domain/delegations/${delId}/revoke`,
      {}
    );
    assert.equal(revDel.status, 200, `revoke delegation failed: ${JSON.stringify(revDel.body)}`);
    assert.equal(revDel.body.data.revoked, true);
    assert.equal(revDel.body.data.domain_topology?.epoch, 2);
    assert.ok(revDel.body.data.domain_topology?.revoked_delegations?.includes(delId));

    // 4. Tenant joins, gets kicked by admin, and old a1# is blocked with 403 TENANT_PASS_PREDATES_KICK!
    const passRes = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/passes", {
      label: "KickTestPass",
      scope: "full_tenant",
      max_uses: 5,
      ttl_sec: 3600,
    });
    assert.equal(passRes.status, 200);
    const oldPassUri = passRes.body.data.uri;

    tenantBridge = await startCatLinkBridge({
      machine_id: "friend_kick_pc",
      peer_id: "P_friend_kick_pc",
      listen_host: "127.0.0.1",
      listen_port: 0,
      auth_token: tenantAuthToken,
      work_dir: path.join(tmpRoot, "tenant-kick-work"),
      domain_mode: "tenant",
      cloud_config: {},
      startup_cloud_wait_ms: 2000,
    });
    const join1 = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/array/join", {
      access_pass_a1: oldPassUri,
    });
    assert.equal(join1.status, 200);
    const kickedUid = tenantBridge.socialService.uid;

    // Sleep 15ms so kicked_at_ms > pass.issued_at_sec * 1000 cleanly
    await new Promise((r) => setTimeout(r, 15));
    const kickRes = await apiReq(
      ownerBridge.gateway.baseUrl,
      ownerAuthToken,
      "POST",
      `/api/v1/admin/domain/tenants/${encodeURIComponent(kickedUid)}/kick`,
      { purge_cloud_data: true }
    );
    assert.equal(kickRes.status, 200, `kick failed: ${JSON.stringify(kickRes.body)}`);
    assert.equal(kickRes.body.data.kicked, true);

    // Wait for tenant bridge to receive cryptographically verified 0x63 tenant_kicked, mark kicked & disconnect
    const kickedCleanly = await waitUntil(
      () =>
        tenantBridge.pool.getAuthenticatedNodeIds().length === 0 &&
        tenantBridge.domainService.getActiveDomainId() === null,
      5_000
    );
    assert.ok(kickedCleanly, "Kicked tenant Bridge must verify 0x63 kick_notice, mark kicked & disconnect");

    // Verify delegation by device_id resolves DeviceCert verified against local account_ed25519_pk (R3 A-P0-4 & B-P0-3)
    const selfDevId = ownerBridge.socialService.deviceId;
    const byDevIdDel = await apiReq(ownerBridge.gateway.baseUrl, ownerAuthToken, "POST", "/api/v1/admin/domain/delegations", {
      device_id: selfDevId,
      label: "Owner Self Verified Device",
      permissions: ["issue_pass", "revoke_pass"],
    });
    assert.equal(byDevIdDel.status, 200, `delegation by verified device_id failed: ${JSON.stringify(byDevIdDel.body)}`);
    assert.equal(byDevIdDel.body.data.delegation.delegatee_pk, ownerBridge.socialService.store.getIdentity().device_cert.device_ed25519_pk);

    // Rejoining with the SAME old a1# MUST fail with 403 TENANT_PASS_PREDATES_KICK!
    const rejoinOld = await apiReq(tenantBridge.gateway.baseUrl, tenantAuthToken, "POST", "/api/v1/array/join", {
      access_pass_a1: oldPassUri,
    });
    assert.equal(rejoinOld.status, 403, `rejoin with stale pass should be 403, got ${rejoinOld.status}: ${JSON.stringify(rejoinOld.body)}`);
    assert.equal(rejoinOld.body.error_code, "TENANT_PASS_PREDATES_KICK");
  } finally {
    if (tenantBridge) await tenantBridge.close().catch(() => {});
    if (ownerBridge) await ownerBridge.close().catch(() => {});
    if (cloudA) await cloudA.stop().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
