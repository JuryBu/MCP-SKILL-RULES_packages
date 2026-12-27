import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { startCatLinkBridge } from "../src/catlink-bridge.mjs";
import { SocialStore } from "../src/social/social-store.mjs";
import { DomainStore } from "../src/domain/domain-store.mjs";
import { generateSelfSignedCert } from "../src/index.mjs";
import {
  FRAME_TYPES,
  PROTOCOL_VERSION,
  WIRE_PREFACE,
  WireFrameDecoder,
  decodeJsonFramePayload,
  encodeJsonFrame,
} from "../src/protocol.mjs";
import { computeAuthHmac, signClusterManifest } from "../src/crypto.mjs";
import {
  PrelogonRescueController,
  formatLoopbackUrlHost,
  formatPrelogonPeerId,
  isPrelogonPeerId,
  parseSchtasksListEnabled,
  parseSchtasksXmlEnabled,
  probePrelogonRescueTaskInstalled,
  readPrelogonControlFile,
  removePrelogonControlFileIfOwner,
  requestPrelogonHandoff,
  writePrelogonControlFileAtomic,
} from "../src/gateway/prelogon-rescue.mjs";

const execFileAsync = promisify(execFile);

const CLUSTER_SECRET = "crs_v1_test_v3111_prelogon_rescue_secret_0123456789abcdef";
const AUTH_TOKEN = "v3111_auth_token_abcdef0123456789";
const INTERNAL_TOKEN = "v3111_internal_token_9876543210fedcba";

async function waitFor(predicate, timeoutMs = 6_000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeMockHostAdapter({
  apolloRunning = false,
  activeApolloStream = false,
  uacServiceInstalled = true,
  rescueStrict = false,
  ensureDelayMs = 0,
} = {}) {
  let running = apolloRunning;
  let streamActive = activeApolloStream;
  const calls = {
    ensureApolloRunning: 0,
    stopApollo: 0,
    getWallpaperThumbnail: 0,
    queryInputFocus: 0,
    warmupInputFocus: 0,
    readClipboardSnapshot: 0,
    setApolloDisplayDeviceOption: 0,
  };
  return {
    calls,
    setActiveApolloStream: (v) => {
      streamActive = Boolean(v);
    },
    apolloPorts: { https: 47984, http: 47989, web: 47990, rtsp: 48010 },
    isApolloInstalled: () => true,
    getLanIps: () => ["192.168.1.50"],
    getHostCapabilities: async () => ({
      hostname: "TEST-PRELOGON-PC",
      os: "Windows 11",
      gpus: ["RTX 5070 Ti"],
      gpu_encoders: ["hevc_nvenc"],
      displays: [{ name: "DISPLAY1", width: 2560, height: 1440, refresh_hz: 120, primary: true }],
      uac_service_installed: uacServiceInstalled,
      sudovda_installed: true,
    }),
    getApolloStatus: async () => ({
      installed: true,
      running,
      http_ready: running,
      web_ready: running,
      ports: { https: 47984, http: 47989, web: 47990, rtsp: 48010 },
    }),
    getWallpaperThumbnail: async () => {
      calls.getWallpaperThumbnail += 1;
      if (rescueStrict) {
        throw new Error("getWallpaperThumbnail MUST NOT be called in lockscreen rescue mode");
      }
      return null;
    },
    warmupInputFocus: () => {
      calls.warmupInputFocus += 1;
    },
    stopInputFocusProbe: () => {},
    queryInputFocus: async () => {
      calls.queryInputFocus += 1;
      if (rescueStrict) {
        throw new Error("queryInputFocus MUST NOT be called in lockscreen rescue mode");
      }
      return { ok: true, editable: false, control_type: "Pane" };
    },
    readClipboardSnapshot: async () => {
      calls.readClipboardSnapshot += 1;
      if (rescueStrict) {
        throw new Error("readClipboardSnapshot MUST NOT be called in lockscreen rescue mode");
      }
      return { kind: "empty", text: "" };
    },
    readClipboardText: async () => "",
    setApolloDisplayDeviceOption: async () => {
      calls.setApolloDisplayDeviceOption += 1;
      if (rescueStrict) {
        throw new Error("setApolloDisplayDeviceOption MUST NOT be called in lockscreen rescue mode");
      }
      return { ok: true, changed: false };
    },
    ensureApolloRunning: async () => {
      calls.ensureApolloRunning += 1;
      if (ensureDelayMs > 0) {
        await new Promise((r) => setTimeout(r, ensureDelayMs));
      }
      running = true;
      return {
        installed: true,
        running: true,
        launched: true,
        http_ready: true,
        web_ready: true,
        ports: { https: 47984, http: 47989, web: 47990, rtsp: 48010 },
      };
    },
    stopApollo: async () => {
      calls.stopApollo += 1;
      running = false;
      return { stopped: true };
    },
    listApolloApps: async () => [{ name: "Desktop", id: 1 }],
    isClientPaired: async () => true,
    ensureCatLinkClientsFullPerm: async () => ({ ok: true }),
    hasActiveApolloStream: async () => streamActive,
    close: () => {},
  };
}

async function startMockCloudRelay(nodeId = "mock-cloud-v3111") {
  const cert = await generateSelfSignedCert({ commonName: nodeId });
  const clients = new Map(); // peerId -> { sock, machineId, role, subscribed, rpcEntities }
  let seq = 0;

  const buildOnlinePeers = () =>
    [...clients.entries()].map(([peerId, c]) => ({
      peer_id: peerId,
      machine_id: c.machineId,
      role: c.role,
      rpc_entities: c.rpcEntities,
    }));

  const broadcastPresence = (peerId, machineId, role, rpcEntities, online) => {
    const frame = encodeJsonFrame(FRAME_TYPES.PEER_PRESENCE, {
      peer_id: peerId,
      machine_id: machineId,
      role,
      rpc_entities: rpcEntities,
      online,
      ts_ms: Date.now(),
    });
    for (const [otherId, other] of clients.entries()) {
      if (otherId !== peerId && !other.sock.destroyed) {
        try {
          other.sock.write(frame);
        } catch {}
      }
    }
  };

  const server = tls.createServer({ key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.3" }, (sock) => {
    let prefaceBuf = Buffer.alloc(0);
    let prefaceDone = false;
    const challenge = crypto.randomBytes(16).toString("hex");
    let authedPeer = null;

    const decoder = new WireFrameDecoder();
    const handleFrame = (frame) => {
      if (frame.frameType === FRAME_TYPES.PING) {
        const p = decodeJsonFramePayload(frame.payload);
        sock.write(
          encodeJsonFrame(FRAME_TYPES.PONG, {
            seq: p.seq,
            client_ts_ms: p.client_ts_ms,
            server_ts_ms: Date.now(),
            node_state: "ACTIVE",
          })
        );
        return;
      }
      if (frame.frameType === FRAME_TYPES.CLIENT_AUTH) {
        const req = decodeJsonFramePayload(frame.payload);
        const expected = computeAuthHmac(CLUSTER_SECRET, {
          challenge,
          peer_id: req.peer_id,
          machine_id: req.machine_id || "",
          role: req.role || "machine",
          timestamp_ms: req.timestamp_ms,
        });
        if (expected !== req.hmac) {
          sock.destroy();
          return;
        }
        const subscribed = Array.isArray(req.subscribed_entities) ? req.subscribed_entities : [];
        const rpcEntities = subscribed.filter((e) => e === "L_catlink_rpc" || e.startsWith("L_catlink_rpc:"));
        authedPeer = {
          peerId: req.peer_id,
          machineId: req.machine_id || "",
          role: req.role || "machine",
          subscribed: new Set(subscribed),
          rpcEntities,
          sock,
        };
        clients.set(req.peer_id, authedPeer);
        sock.write(
          encodeJsonFrame(FRAME_TYPES.AUTH_OK, {
            ok: true,
            node_id: nodeId,
            node_state: "ACTIVE",
            epoch: 1,
            online_peers: buildOnlinePeers(),
          })
        );
        broadcastPresence(authedPeer.peerId, authedPeer.machineId, authedPeer.role, authedPeer.rpcEntities, true);
        return;
      }
      if (frame.frameType === FRAME_TYPES.RELAY_ENVELOPE && authedPeer) {
        const env = decodeJsonFramePayload(frame.payload);
        seq += 1;
        const msgId = env.msg_id || `m_${seq}`;
        sock.write(encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, { msg_id: msgId, stage: 1, seq, node_id: nodeId }));
        const outFrame = encodeJsonFrame(FRAME_TYPES.RELAY_ENVELOPE, {
          ...env,
          msg_id: msgId,
          seq,
          from_peer: authedPeer.peerId,
          from_machine: authedPeer.machineId,
          node_id: nodeId,
        });
        for (const [otherId, other] of clients.entries()) {
          if (otherId === authedPeer.peerId || other.sock.destroyed) continue;
          if (env.target_entity && other.subscribed.has(env.target_entity)) {
            try {
              other.sock.write(outFrame);
            } catch {}
          }
        }
      }
    };

    sock.on("data", (chunk) => {
      let body = chunk;
      if (!prefaceDone) {
        prefaceBuf = Buffer.concat([prefaceBuf, chunk]);
        if (prefaceBuf.length < WIRE_PREFACE.length) return;
        prefaceDone = true;
        body = prefaceBuf.subarray(WIRE_PREFACE.length);
        prefaceBuf = Buffer.alloc(0);
        sock.write(
          encodeJsonFrame(FRAME_TYPES.SERVER_HELLO, {
            protocol: PROTOCOL_VERSION,
            node_id: nodeId,
            node_state: "ACTIVE",
            epoch: 1,
            challenge,
          })
        );
        if (body.length === 0) return;
      }
      for (const frame of decoder.push(body)) {
        handleFrame(frame);
      }
    });

    sock.on("close", () => {
      if (authedPeer && clients.get(authedPeer.peerId)?.sock === sock) {
        clients.delete(authedPeer.peerId);
        broadcastPresence(authedPeer.peerId, authedPeer.machineId, authedPeer.role, authedPeer.rpcEntities, false);
      }
    });
    sock.on("error", () => {});
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    nodeId,
    port: server.address().port,
    certSha256: cert.certSha256 || cert.sha256Hex,
    clients,
    close: async () => {
      for (const c of clients.values()) {
        try {
          c.sock.destroy();
        } catch {}
      }
      clients.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("v3.1.11 Pre-logon rescue mode: zero user-dir pollution, strict route & rpc_primary gates, XML schtasks parser, and graceful remote degradation", async (t) => {
  assert.equal(formatPrelogonPeerId("P_dev_catlink_bridge"), "P_dev_catlink_bridge_prelogon");
  assert.equal(isPrelogonPeerId("P_dev_catlink_bridge_prelogon"), true);
  assert.equal(isPrelogonPeerId("P_dev_catlink_bridge"), false);
  assert.equal(formatLoopbackUrlHost("::1"), "[::1]");
  assert.equal(formatLoopbackUrlHost("0.0.0.0"), "127.0.0.1");

  // Locale- and codepage-independent XML parser (UTF-16LE BOM, UTF-8, disabled Settings, disabled BootTrigger)
  const xmlEnabledUtf8 = `<?xml version="1.0" encoding="UTF-16"?><Task version="1.4"><Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers><Settings><Enabled>true</Enabled></Settings></Task>`;
  const xmlUtf16LeBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlEnabledUtf8, "utf16le")]);
  assert.equal(parseSchtasksXmlEnabled(xmlUtf16LeBom), true);
  assert.equal(parseSchtasksXmlEnabled(Buffer.from(xmlEnabledUtf8, "utf8")), true);
  assert.equal(
    parseSchtasksXmlEnabled(`<Task><Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers><Settings><Enabled>false</Enabled></Settings></Task>`),
    false
  );
  assert.equal(
    parseSchtasksXmlEnabled(`<Task><Triggers><BootTrigger><Enabled>false</Enabled></BootTrigger></Triggers><Settings><Enabled>true</Enabled></Settings></Task>`),
    false
  );
  // Chinese Win11 LIST parser fallback (covers 模式: 就绪 / 模式: 已禁用)
  assert.equal(parseSchtasksListEnabled("任务名: \\CatLink-Bridge-PreLogon-Dev\n模式: 就绪\n"), true);
  assert.equal(parseSchtasksListEnabled("任务名: \\CatLink-Bridge-PreLogon-Dev\n模式: 已禁用\n"), false);
  assert.equal(parseSchtasksListEnabled("TaskName: \\CatLink-Bridge-PreLogon-Dev\nStatus: Disabled\n"), false);

  if (process.platform === "win32") {
    // Real schtasks /XML probe against a guaranteed non-existent task returns false cleanly
    const nonExistent = await probePrelogonRescueTaskInstalled({
      machineId: "test_nonexistent",
      taskNames: ["CatLink-NonExistent-Task-999999"],
      forceRefresh: true,
    });
    assert.equal(nonExistent, false);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-rescue-"));
  const primaryWorkDir = path.join(tmpDir, "primary-user-work");
  const rescueWorkDir = path.join(tmpDir, "rescue-work");
  const controlFile = path.join(tmpDir, "state", "rescue-runtime-test.json");
  const primaryRuntimeFile = path.join(primaryWorkDir, "bridge-runtime.json");
  const primaryBootstrapFile = path.join(primaryWorkDir, "bootstrap.json");
  await fs.mkdir(primaryWorkDir, { recursive: true });

  const mockAdapter = makeMockHostAdapter({ apolloRunning: false, rescueStrict: true });
  const bridge = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    rpc_primary: true, // Even if config has rpc_primary: true, prelogon rescue MUST force rpc_primary=false!
    connect_cloud: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: primaryWorkDir,
    runtime_file: primaryRuntimeFile,
    bootstrap_file: primaryBootstrapFile,
    listen_port: 19800,
    prelogon_rescue: true,
    skip_primary_probe: true,
    prelogon_rescue_work_dir: rescueWorkDir,
    prelogon_rescue_runtime_file: controlFile,
    remote_host_adapter: mockAdapter,
    remote_control: { device_id: "dev_development", display_name: "开发机", rate_limit_disabled: true },
  });

  t.after(async () => {
    await bridge.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Isolation & anti-hijack proof: zero primary-dir files, rpc_primary forced false (never subscribes L_catlink_rpc!)
  const primaryEntries = await fs.readdir(primaryWorkDir);
  assert.deepEqual(primaryEntries, [], "Pre-logon rescue MUST NOT touch primary user workDir");
  assert.equal(bridge.runtimeInfo.lockscreen_rescue, true);
  assert.equal(bridge.runtimeInfo.rpc_primary, false, "Pre-logon rescue MUST NOT claim global L_catlink_rpc");
  assert.deepEqual(bridge.runtimeInfo.rpc_entities, ["L_catlink_rpc:development"]);
  assert.equal(bridge.runtimeInfo.peer_id, "P_development_catlink_bridge_prelogon");
  assert.notEqual(bridge.runtimeInfo.port, 19800);

  const ctrlRaw = await fs.readFile(controlFile, "utf8");
  assert.ok(!ctrlRaw.includes(AUTH_TOKEN) && !ctrlRaw.includes(INTERNAL_TOKEN) && !ctrlRaw.includes(CLUSTER_SECRET));
  const ctrl = await readPrelogonControlFile(controlFile);
  assert.equal(ctrl.port, bridge.runtimeInfo.port);
  assert.ok(ctrl.instance_id.length >= 16, "Control file must carry unique instance_id");

  const baseUrl = bridge.runtimeInfo.base_url;
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };

  // 2. Contracts & honest capability advertisement
  const health = await (await fetch(`${baseUrl}/api/v1/health`)).json();
  assert.equal(health.lockscreen_rescue, true);
  assert.equal(health.bridge_version, "3.1.12");
  assert.equal(health.instance_id, ctrl.instance_id);

  const boot = await (await fetch(`${baseUrl}/api/v1/bootstrap`, { headers })).json();
  assert.equal(boot.data.bridge_version, "3.1.12");
  assert.equal(Object.keys(boot.data.capabilities).length, 27);
  assert.equal(boot.data.capabilities.prelogon_rescue_v1, true);
  assert.equal(boot.data.capabilities.remote_control, true);
  assert.equal(boot.data.capabilities.communication_core, false);
  assert.equal(boot.data.capabilities.remote_terminal, false);
  assert.equal(boot.data.capabilities.wireless_adb, false);
  assert.equal(boot.data.capabilities.profile_avatars_v1, false);
  assert.equal(boot.data.capabilities.chunked_transfer_v1, false);
  assert.equal(boot.data.capabilities.adb_auto_pair_v1, false);
  assert.equal(boot.data.capabilities.adb_upgrade_to_pair_v1, false);
  assert.equal(boot.data.lockscreen_rescue, true);
  assert.equal(boot.data.prelogon_rescue_installed, true);

  // 3. Strict non-remote route gate: chat/message/file/profile/sync/directory/ADB MUST fail fast with 503!
  const blockedRoutes = [
    ["POST", "/api/v1/messages", { target_entity: "conv:x", body: "hello" }],
    ["GET", "/api/v1/directory", null],
    ["PUT", "/api/v1/profile/sync", { profile: { custom_stickers: [] } }],
    ["POST", "/api/v1/files/import-bundle", { bundle_id: "b1" }],
    ["POST", "/api/v1/files/uploads/init", { filename: "a.mp4", total_bytes: 1024, part_size: 1024, total_parts: 1 }],
    ["POST", "/api/v1/sync", {}],
    ["GET", "/api/v1/adb/devices", null],
  ];
  for (const [method, reqPath, body] of blockedRoutes) {
    const r = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(r.status, 503, `${method} ${reqPath} MUST be blocked with 503 in lockscreen rescue mode`);
    const j = await r.json();
    assert.equal(j.error_code, "LOCKSCREEN_RESCUE_UNSUPPORTED");
  }

  // 4. Remote device snapshot & graceful prepare / signal / wallpaper / clipboard / privacy degradation
  const devRes = await (await fetch(`${baseUrl}/api/v1/remote/devices`, { headers })).json();
  const dev = devRes.data.devices[0];
  assert.equal(dev.online, true);
  assert.equal(dev.lockscreen_rescue, true);
  assert.equal(dev.remote_ready, true);
  assert.equal(dev.uac_service_installed, true);
  assert.equal(dev.privacy_supported, false);
  assert.equal(dev.wallpaper_url, null);
  assert.equal(dev.ssh_user, "", "Must not leak SYSTEM username when ssh_supported=false");
  assert.equal(mockAdapter.calls.getWallpaperThumbnail, 0);

  const wpRes = await fetch(`${baseUrl}/api/v1/remote/devices/dev_development/wallpaper`, { headers });
  assert.equal(wpRes.status, 404);
  assert.equal(mockAdapter.calls.getWallpaperThumbnail, 0);

  const prepResp = await fetch(`${baseUrl}/api/v1/remote/session/prepare`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ device_id: "dev_development", privacy_mode: "virtual_exclusive", client_name: "CatLink-Mobile" }),
  });
  assert.equal(prepResp.status, 200);
  const prepJson = await prepResp.json();
  assert.equal(prepJson.data.lockscreen_rescue, true);
  assert.equal(prepJson.data.privacy_mode, "none");
  assert.equal(prepJson.data.privacy_warning, "lockscreen_rescue_privacy_unsupported");
  assert.equal(mockAdapter.calls.ensureApolloRunning, 1);
  assert.equal(mockAdapter.calls.setApolloDisplayDeviceOption, 0);

  const focusResp = await (
    await fetch(`${baseUrl}/api/v1/remote/signal`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "query_input_focus", device_id: "dev_development" }),
    })
  ).json();
  assert.equal(focusResp.data.editable, true);
  assert.equal(focusResp.data.control_type, "LockScreen");
  assert.equal(mockAdapter.calls.queryInputFocus, 0);

  for (const [m, p] of [
    ["GET", "/api/v1/remote/clipboard"],
    ["POST", "/api/v1/remote/clipboard"],
    ["GET", "/api/v1/remote/clipboard/image"],
    ["POST", "/api/v1/remote/clipboard/image"],
  ]) {
    const cr = await fetch(`${baseUrl}${p}`, {
      method: m,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(m === "POST" ? { body: JSON.stringify({ text: "x" }) } : {}),
    });
    assert.equal(cr.status, 503);
    assert.equal((await cr.json()).error_code, "LOCKSCREEN_RESCUE_UNSUPPORTED");
  }

  const privPost = await fetch(`${baseUrl}/api/v1/remote/privacy`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true, mode: "virtual_exclusive" }),
  });
  assert.equal(privPost.status, 409);
  assert.equal((await privPost.json()).error_code, "LOCKSCREEN_RESCUE_UNSUPPORTED");
});

test("v3.1.11 Handoff security: spoofed/reused port receives ZERO Bearer token, instance_id guards control file, unauthorized POST 401, duplicate rescue skipped", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-sec-"));
  const controlFile = path.join(tmpDir, "rescue-runtime-sec.json");

  // 1. Spoofed / reused-port HTTP server: requestPrelogonHandoff MUST probe /api/v1/health first and NEVER send Authorization!
  let receivedAuthHeader = null;
  let receivedHandoffPost = false;
  const attackerSrv = http.createServer((req, res) => {
    if (req.headers.authorization) receivedAuthHeader = req.headers.authorization;
    if (req.url === "/internal/prelogon-handoff") receivedHandoffPost = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "some-other-service" }));
  });
  await new Promise((r) => attackerSrv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await new Promise((r) => attackerSrv.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  await writePrelogonControlFileAtomic(controlFile, {
    instance_id: "inst_fake_1234",
    machine_id: "development",
    peer_id: "P_development_catlink_bridge_prelogon",
    pid: 999999,
    host: "127.0.0.1",
    port: attackerSrv.address().port,
  });
  const badHandoff = await requestPrelogonHandoff({
    controlFilePath: controlFile,
    authToken: AUTH_TOKEN,
    internalToken: INTERNAL_TOKEN,
    machineId: "development",
  });
  assert.equal(badHandoff.handed_off, false);
  assert.equal(badHandoff.reason, "identity_mismatch");
  assert.equal(receivedAuthHeader, null, "MUST NEVER leak internalToken/authToken to an unverified port!");
  assert.equal(receivedHandoffPost, false);

  // 2. instance_id ABA guard prevents deleting a newer instance's control file even if PID matches
  await writePrelogonControlFileAtomic(controlFile, {
    instance_id: "inst_new_999",
    machine_id: "development",
    peer_id: "P_development_catlink_bridge_prelogon",
    pid: process.pid,
    host: "127.0.0.1",
    port: 41234,
  });
  const wrongRemove = await removePrelogonControlFileIfOwner(controlFile, process.pid, "inst_old_111");
  assert.equal(wrongRemove, false);
  assert.ok(await readPrelogonControlFile(controlFile));
  const rightRemove = await removePrelogonControlFileIfOwner(controlFile, process.pid, "inst_new_999");
  assert.equal(rightRemove, true);
  assert.equal(await readPrelogonControlFile(controlFile), null);

  // 3. Real unauthorized handoff 401 + primary boot triggers idle rescue exit & cleans control file + duplicate rescue skipped
  let exitReason = null;
  const rescue = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    connect_cloud: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: path.join(tmpDir, "primary-work"),
    listen_port: 0,
    prelogon_rescue: true,
    skip_primary_probe: true,
    prelogon_rescue_work_dir: path.join(tmpDir, "rescue-work"),
    prelogon_rescue_runtime_file: controlFile,
    remote_host_adapter: makeMockHostAdapter({ rescueStrict: true }),
    on_prelogon_exit: ({ reason }) => {
      exitReason = reason;
    },
  });
  t.after(async () => {
    await rescue.close().catch(() => {});
  });

  const unauth = await fetch(`${rescue.runtimeInfo.base_url}/internal/prelogon-handoff`, {
    method: "POST",
    headers: { Authorization: "Bearer wrong_token", "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "forged" }),
  });
  assert.equal(unauth.status, 401);

  // Patch pid to a distinct synthetic non-self pid ONLY to test requestPrelogonHandoff from same Node test process,
  // while keeping instance_id identical, then assert rescue closes cleanly.
  const ctrlNow = await readPrelogonControlFile(controlFile);
  await fs.writeFile(controlFile, JSON.stringify({ ...ctrlNow, pid: process.pid + 12345 }, null, 2));

  const primary = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    connect_cloud: false,
    social_enabled: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: path.join(tmpDir, "primary-work"),
    listen_port: 0,
    prelogon_rescue_runtime_file: controlFile,
    prelogon_rescue_installed_override: true,
    remote_host_adapter: makeMockHostAdapter(),
  });
  t.after(async () => {
    await primary.close().catch(() => {});
  });

  await waitFor(() => exitReason !== null, 3_000);
  assert.equal(exitReason, "primary_bridge_started");

  const dupRescue = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    connect_cloud: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: path.join(tmpDir, "primary-work"),
    listen_port: primary.runtimeInfo.port,
    prelogon_rescue: true,
    prelogon_rescue_work_dir: path.join(tmpDir, "rescue-work-2"),
    prelogon_rescue_runtime_file: path.join(tmpDir, "unused-ctrl.json"),
  });
  assert.equal(dupRescue.skipped, true);
  assert.equal(dupRescue.reason, "primary_bridge_already_running");
});

test("v3.1.11 Zero-drop handoff drain: in-flight warmup NEVER stops Apollo on handoff, maxDrainMs cap works, and primary heartbeat adopts live Apollo stream", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-drain-"));
  const rescueAdapter = makeMockHostAdapter({ apolloRunning: false, rescueStrict: true, ensureDelayMs: 120 });
  const rescue = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    connect_cloud: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: path.join(tmpDir, "primary-work"),
    listen_port: 0,
    prelogon_rescue: true,
    skip_primary_probe: true,
    prelogon_rescue_work_dir: path.join(tmpDir, "rescue-work"),
    prelogon_rescue_runtime_file: path.join(tmpDir, "ctrl.json"),
    remote_host_adapter: rescueAdapter,
  });
  t.after(async () => {
    await rescue.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  // Trigger /warmup while ensureApolloRunning takes 120ms, immediately enterHandoffDrainMode -> MUST NOT stop Apollo!
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
  const warmRes = await fetch(`${rescue.runtimeInfo.base_url}/api/v1/remote/session/warmup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ device_id: "dev_development", ttl_sec: 30 }),
  });
  assert.equal(warmRes.status, 200);
  rescue.gateway.remoteControl.enterHandoffDrainMode();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(rescueAdapter.calls.ensureApolloRunning, 1);
  assert.equal(rescueAdapter.calls.stopApollo, 0, "In-flight /warmup completion during handoff drain MUST NEVER kill ApolloService!");

  // Controller active tunnel drain + maxDrainMs safety timeout
  let maxDrainReason = null;
  const ctrlTimeout = new PrelogonRescueController({
    primaryPort: 0,
    drainPollMs: 100,
    maxDrainMs: 550,
    yieldCloudControl: async () => {},
    hasActiveRemoteWork: () => true,
    getActiveRemoteWorkCount: () => 2,
    onReadyToExit: ({ reason }) => {
      maxDrainReason = reason;
    },
  });
  t.after(() => ctrlTimeout.close());
  const hRes = await ctrlTimeout.triggerHandoff({ reason: "primary_started" });
  assert.equal(hRes.status, "draining_for_handoff");
  assert.equal(hRes.active_tunnels, 2);
  await waitFor(() => maxDrainReason !== null, 2_000);
  assert.equal(maxDrainReason, "handoff_drain_timeout");

  // Full primary Bridge heartbeat adoption: unknown rescue session_id while Apollo stream is live -> active=true, expired=false
  const primaryAdapter = makeMockHostAdapter({ apolloRunning: true, activeApolloStream: true });
  const primary = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    connect_cloud: false,
    social_enabled: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest: null },
    work_dir: path.join(tmpDir, "primary-work-2"),
    listen_port: 0,
    skip_prelogon_handoff: true,
    prelogon_rescue_installed_override: true,
    remote_host_adapter: primaryAdapter,
    remote_control: { device_id: "dev_development", rate_limit_disabled: true },
  });
  t.after(async () => {
    await primary.close().catch(() => {});
  });
  const hbRes = await (
    await fetch(`${primary.runtimeInfo.base_url}/api/v1/remote/signal`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "heartbeat", device_id: "dev_development", session_id: "rsess_from_rescue_1" }),
    })
  ).json();
  assert.equal(hbRes.data.active, true);
  assert.equal(hbRes.data.expired, false);
  assert.equal(hbRes.data.handoff_adopted, true);
});

test("v3.1.11 Cross-machine real TLS E2E: Dev sees Training rescue without thumb/avatar backfill, seamless live handoff flips to full with zero offline flash & rejects late rescue packet", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-cross-"));
  const cloud = await startMockCloudRelay("aliyun-test-1");
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "aliyun-test-1",
        endpoints: [{ host: "127.0.0.1", port: cloud.port, high_bandwidth: true }],
        cert_sha256: cloud.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const devBridge = await startCatLinkBridge({
    machine_id: "development",
    peer_id: "P_development_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    rpc_primary: true,
    social_enabled: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    work_dir: path.join(tmpDir, "dev-work"),
    listen_port: 0,
    skip_prelogon_handoff: true,
    prelogon_rescue_installed_override: true,
    remote_host_adapter: makeMockHostAdapter(),
    remote_control: { device_id: "dev_development", display_name: "开发机", rate_limit_disabled: true },
  });

  // Seed a real profile & avatar on Dev to verify Training rescue NEVER reconciles/downloads them!
  const devHeaders = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
  const devUrl = devBridge.runtimeInfo.base_url;
  const tinyPngB64 =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
  await fetch(`${devUrl}/api/v1/profile/avatars/conv%3Adev%3A1`, {
    method: "PUT",
    headers: devHeaders,
    body: JSON.stringify({ data_url: tinyPngB64 }),
  });

  const trainControlFile = path.join(tmpDir, "train-state", "rescue-runtime-training.json");
  const trainRescueWorkDir = path.join(tmpDir, "train-rescue-work");
  let rescueExitReason = null;
  const trainRescue = await startCatLinkBridge({
    machine_id: "training",
    peer_id: "P_training_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    // Deliberately omit rpc_primary (defaults true) to prove prelogon rescue forces rpc_primary=false
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    work_dir: path.join(tmpDir, "train-primary-work"),
    listen_port: 0,
    prelogon_rescue: true,
    skip_primary_probe: true,
    prelogon_rescue_work_dir: trainRescueWorkDir,
    prelogon_rescue_runtime_file: trainControlFile,
    remote_host_adapter: makeMockHostAdapter({ rescueStrict: true }),
    remote_control: { device_id: "dev_training", display_name: "训练机", rate_limit_disabled: true },
    on_prelogon_exit: ({ reason }) => {
      rescueExitReason = reason;
    },
  });

  let trainFull = null;
  t.after(async () => {
    await trainFull?.close().catch(() => {});
    await trainRescue.close().catch(() => {});
    await devBridge.close().catch(() => {});
    await cloud.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Wait until Dev sees Training in lockscreen_rescue=true via both /devices and /status online_peers[]
  await waitFor(async () => {
    const d = await (await fetch(`${devUrl}/api/v1/remote/devices`, { headers: devHeaders })).json();
    const tr = d.data?.devices?.find((x) => x.machine_id === "training");
    return Boolean(tr?.online && tr?.lockscreen_rescue === true);
  }, 5_000);

  const st1 = await (await fetch(`${devUrl}/api/v1/status`, { headers: devHeaders })).json();
  const trPeer1 = st1.data.online_peers.find((p) => p.machine_id === "training");
  assert.equal(trPeer1?.peer_id, "P_training_catlink_bridge_prelogon");
  assert.equal(trPeer1?.lockscreen_rescue, true);
  assert.deepEqual(trPeer1?.rpc_entities, ["L_catlink_rpc:training"], "Rescue peer MUST NOT subscribe L_catlink_rpc");

  // Verify Training rescue did NOT pull Dev's avatars or write any chat-thumbs to disk
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(trainRescue.pool.getOwnerEntityAvatarStats().count, 0, "Rescue MUST NOT reconcile avatars from Dev");
  const thumbFiles = await fs.readdir(path.join(trainRescueWorkDir, "chat-thumbs")).catch(() => []);
  assert.deepEqual(thumbFiles, [], "Rescue MUST NOT backfill chat-thumbs to disk");

  // 2. Real live handoff WITHOUT manually closing trainRescue first:
  //    adjust pid in control file only because both instances share one Node test PID.
  const trCtrl = await readPrelogonControlFile(trainControlFile);
  await fs.writeFile(trainControlFile, JSON.stringify({ ...trCtrl, pid: process.pid + 54321 }, null, 2));

  trainFull = await startCatLinkBridge({
    machine_id: "training",
    peer_id: "P_training_catlink_bridge",
    auth_token: AUTH_TOKEN,
    internal_token: INTERNAL_TOKEN,
    rpc_primary: false,
    social_enabled: false,
    cloud_config: { cluster_secret: CLUSTER_SECRET, manifest },
    work_dir: path.join(tmpDir, "train-primary-work"),
    listen_port: 0,
    prelogon_rescue_runtime_file: trainControlFile,
    prelogon_rescue_installed_override: true,
    remote_host_adapter: makeMockHostAdapter(),
    remote_control: { device_id: "dev_training", display_name: "训练机", rate_limit_disabled: true },
  });

  await waitFor(() => rescueExitReason !== null, 3_000);
  assert.equal(rescueExitReason, "primary_bridge_started");

  await waitFor(async () => {
    const d = await (await fetch(`${devUrl}/api/v1/remote/devices`, { headers: devHeaders })).json();
    const tr = d.data?.devices?.find((x) => x.machine_id === "training");
    return Boolean(tr?.online && tr?.lockscreen_rescue === false && tr?.peer_id === "P_training_catlink_bridge");
  }, 5_000);

  const st2 = await (await fetch(`${devUrl}/api/v1/status`, { headers: devHeaders })).json();
  const trPeers2 = st2.data.online_peers.filter((p) => p.machine_id === "training");
  assert.equal(trPeers2.length, 1);
  assert.equal(trPeers2[0].peer_id, "P_training_catlink_bridge");
  assert.equal(trPeers2[0].lockscreen_rescue, false);

  // 3. Late-arriving rescue presence packet MUST be rejected while full Training peer is online
  const poisoned = devBridge.gateway.peerSync.ingestDevicePresence(
    {
      machine_id: "training",
      device_id: "dev_training",
      peer_id: "P_training_catlink_bridge_prelogon",
      lockscreen_rescue: true,
      updated_at_ms: Date.now() + 5_000,
    },
    { fromPeer: "P_training_catlink_bridge_prelogon", fromMachine: "training", fromNodeId: "aliyun-test-1" }
  );
  assert.equal(poisoned, false, "Late rescue presence packet MUST NOT overwrite online full peer");
});

test("v3.1.11 Windows PowerShell 5.1 launcher regression: UTF-8 BOM non-ASCII paths & stderr JSON lines NEVER trigger RemoteException termination", { skip: process.platform !== "win32" }, async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-ps51-中文路径-"));
  const runtimeDir = path.join(tmpDir, "runtime-test");
  const entryDir = path.join(runtimeDir, "src");
  const cfgPath = path.join(tmpDir, "fake-config.json");
  const logFile = path.join(tmpDir, "prelogon-test.log");
  const launcherPath = path.join(tmpDir, "launch-test.ps1");
  await fs.mkdir(entryDir, { recursive: true });
  await fs.writeFile(cfgPath, "{}\n", "utf8");

  // Fake bridge entry that writes 5 JSON lines to stderr & stdout (same as catlink-bridge.mjs) and exits 0
  await fs.writeFile(
    path.join(entryDir, "catlink-bridge.mjs"),
    `
for (let i = 1; i <= 5; i++) {
  console.error(JSON.stringify({ event: "cloud_node_connected", seq: i, label: "中文测试" }));
}
console.log(JSON.stringify({ event: "catlink_prelogon_rescue_ready", ok: true }));
setTimeout(() => process.exit(0), 150);
`.trim() + "\n",
    "utf8"
  );

  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  // Extract the exact launcherTemplate from scripts/install-prelogon-rescue-task.ps1 so the test validates real production code!
  const installerSrc = await fs.readFile(path.resolve("scripts/install-prelogon-rescue-task.ps1"), "utf8");
  const m = installerSrc.match(/\$launcherTemplate = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(m, "installer script must contain $launcherTemplate here-string");
  const rendered = m[1]
    .replace("__PINNED_RUNTIME_DIR__", `'${runtimeDir.replace(/'/g, "''")}'`)
    .replace("__PRIV_CFG__", `'${cfgPath.replace(/'/g, "''")}'`)
    .replace("__NODE_EXE__", `'${process.execPath.replace(/'/g, "''")}'`)
    .replace("__LOG_FILE__", `'${logFile.replace(/'/g, "''")}'`);
  // Write with UTF-8 BOM just like install-prelogon-rescue-task.ps1
  await fs.writeFile(launcherPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(rendered, "utf8")]));

  const psExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout, stderr } = await execFileAsync(
    psExe,
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
    { timeout: 15_000, windowsHide: true }
  );
  assert.equal(stderr.trim(), "", `Launcher must not emit PowerShell RemoteException to stderr (got: ${stderr})`);
  const logText = await fs.readFile(logFile, "utf8");
  assert.ok(!logText.includes("RemoteException"), `Log must not contain RemoteException (got: ${logText})`);
  assert.ok(logText.includes('"seq":5'), `All 5 stderr JSON lines must survive without killing node.exe (got: ${logText})`);
  assert.ok(logText.includes("中文测试"), `UTF-8 Chinese characters must remain intact (got: ${logText})`);
  assert.ok(logText.includes("catlink_prelogon_rescue_ready"), `Stdout must also be captured (got: ${logText})`);
});

test("v3.1.11 Task priority hardening & real Windows DPAPI batch unprotect roundtrip (SocialStore + DomainStore)", { skip: process.platform !== "win32" }, async (t) => {
  const installerSrc = await fs.readFile(path.resolve("scripts/install-prelogon-rescue-task.ps1"), "utf8");
  assert.match(installerSrc, /\$settings\.Priority\s*=\s*4\b/, "Pre-logon task installer MUST set Priority = 4 (NORMAL + Normal I/O + PagePriority 5)");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v3111-dpapi-"));
  const socialDb = path.join(tmpDir, "social.sqlite");
  const domainDb = path.join(tmpDir, "domain.sqlite");
  const prevDisable = process.env.CATLINK_DISABLE_DPAPI;
  delete process.env.CATLINK_DISABLE_DPAPI;

  let s1 = null;
  let s2 = null;
  let d1 = null;
  let d2 = null;
  t.after(async () => {
    if (prevDisable !== undefined) process.env.CATLINK_DISABLE_DPAPI = prevDisable;
    try { s1?.close(); } catch {}
    try { s2?.close(); } catch {}
    try { d1?.close(); } catch {}
    try { d2?.close(); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. SocialStore: protect seed + device_sk via real Windows DPAPI, reopen and batch-unprotect in one PowerShell call
  const seed = crypto.randomBytes(32);
  s1 = new SocialStore({ dbPath: socialDb, mediaDir: path.join(tmpDir, "social-media"), secretSalt: "test-dpapi-salt" });
  const id1 = s1.ensureIdentity({ masterSeed: seed, displayName: "DPAPI Test" });
  const origDevSkHex = Buffer.from(id1.device_sk_raw).toString("hex");
  s1.close();
  s1 = null;

  s2 = new SocialStore({ dbPath: socialDb, mediaDir: path.join(tmpDir, "social-media"), secretSalt: "test-dpapi-salt" });
  const id2 = s2.getIdentity({ includeSecrets: true });
  assert.ok(id2);
  assert.equal(Buffer.from(id2.master_seed).toString("hex"), seed.toString("hex"), "Batch DPAPI must roundtrip master_seed bit-exact");
  assert.equal(Buffer.from(id2.device_sk_raw).toString("hex"), origDevSkHex, "Batch DPAPI must roundtrip device_sk_raw bit-exact");
  s2.close();
  s2 = null;

  // 2. DomainStore: protect domain_root_sk via real Windows DPAPI, reopen and unprotect bit-exact
  const rootSeed = crypto.randomBytes(32);
  d1 = new DomainStore({ dbPath: domainDb, secretSalt: "test-domain-salt" });
  const rec = d1.ensureOrImportRootKey({ seed32: rootSeed, displayName: "DPAPI Domain" });
  d1.close();
  d1 = null;

  d2 = new DomainStore({ dbPath: domainDb, secretSalt: "test-domain-salt" });
  const unwrapped = d2.getRootSeed(rec.domain_id);
  assert.equal(Buffer.from(unwrapped).toString("hex"), rootSeed.toString("hex"), "DomainStore DPAPI must roundtrip root seed bit-exact");
  d2.close();
  d2 = null;
});
