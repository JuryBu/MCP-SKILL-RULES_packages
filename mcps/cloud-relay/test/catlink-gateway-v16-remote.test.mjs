import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CATLINK_OP_REMOTE_CLIPBOARD,
  CATLINK_OP_REMOTE_SIGNAL,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcResponder,
  CloudRelayPool,
  LocalAppGateway,
  ORIGIN_KINDS,
  RelayRingStore,
  computeRpcTokenProofV2,
  computeSyncProofV2,
  decodeWsFrames,
} from "../src/index.mjs";
import { sha256Hex, signClusterManifest } from "../src/crypto.mjs";
import { RemoteHostAdapter } from "../src/gateway/remote-host-adapter.mjs";
import { WindowsInputFocusProbe, evaluateInputFocus } from "../src/gateway/remote-input-focus.mjs";
import { generateSelfSignedCert } from "../src/lan-direct.mjs";

const CLUSTER_SECRET = "catlink-v16-remote-cluster-secret-32-bytes-000";
const AUTH_TOKEN = "catlink-v16-remote-auth-token-00000001";

function makeValidWebp(sizeBytes = 128) {
  const buf = Buffer.alloc(sizeBytes, 0x3b);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(sizeBytes - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  return buf;
}

function createFakeRemoteHostAdapter({ wallpaperPath = null, initialInstalled = true } = {}) {
  let installed = initialInstalled;
  let running = false;
  let clipboard = "初始宿主机剪贴板内容";
  let stopCalls = 0;
  let launchCalls = 0;
  let stopDelayMs = 0;
  let focusWarmups = 0;
  let focusStops = 0;
  let focusResult = {
    editable: true,
    cursor_kind: "ibeam",
    control_type: "Edit",
    reason: "uia_edit",
    has_caret: true,
    caret_blinking: true,
    elapsed_ms: 4,
  };
  const pairedClients = new Set();
  const pairCalls = [];
  const clipReads = { count: 0 };

  return {
    state: {
      setInstalled: (v) => { installed = Boolean(v); },
      setRunning: (v) => { running = Boolean(v); },
      setStopDelayMs: (ms) => { stopDelayMs = Number(ms) || 0; },
      setFocusResult: (res) => { focusResult = { ...res }; },
      getFocusWarmups: () => focusWarmups,
      getFocusStops: () => focusStops,
      setClipboardExternal: (txt) => { clipboard = String(txt); },
      getClipboard: () => clipboard,
      getStopCalls: () => stopCalls,
      getLaunchCalls: () => launchCalls,
      getPairCalls: () => pairCalls,
      getClipReadCount: () => clipReads.count,
    },
    apolloPorts: {
      https: 47984,
      http: 47989,
      web: 47990,
      rtsp: 48010,
      video_udp: 47998,
      control_udp: 47999,
      audio_udp: 48000,
    },
    resetForStart() {},
    isApolloInstalled: () => installed,
    getLanIps: () => ["198.51.100.10"],
    async getHostCapabilities() {
      return {
        hostname: "DEMO-DEV-HOST",
        os: "Windows 10.0.22631",
        displays: [
          { id: "\\\\.\\DISPLAY1", name: "Integrated Panel", primary: true, width: 1920, height: 1080, refresh_hz: 120, x: 0, y: 0 },
        ],
        gpus: ["Demo Integrated GPU (AMD)", "Demo Discrete GPU (NVIDIA)"],
        gpu_encoders: ["amf", "nvenc"],
        wallpaper_path: wallpaperPath,
      };
    },
    async getWallpaperThumbnail() {
      if (!wallpaperPath || !existsSync(wallpaperPath)) return null;
      const st = await fs.stat(wallpaperPath);
      return { etag: "wp_demo_etag_001", filePath: wallpaperPath, bytes: st.size, mime: "image/webp" };
    },
    async readClipboardText() {
      clipReads.count += 1;
      return clipboard;
    },
    async writeClipboardText(txt) {
      clipboard = String(txt);
    },
    async getApolloStatus() {
      return {
        installed,
        running,
        http_ready: running,
        web_ready: running,
        ports: this.apolloPorts,
      };
    },
    async listApolloApps() {
      return [
        { name: "Desktop", uuid: "app-desktop-01", virtual_display: false },
        { name: "Virtual Desktop (20:9)", uuid: "app-vdisp-02", virtual_display: true },
      ];
    },
    async isClientPaired({ clientUuid = "", clientName = "" } = {}) {
      if (clientUuid) return pairedClients.has(clientUuid);
      return Boolean(clientName && pairedClients.has(clientName));
    },
    async ensureApolloRunning({ displayMode }) {
      if (!installed) return { installed: false, running: false, error_code: "APOLLO_NOT_INSTALLED", ports: this.apolloPorts };
      let launched = false;
      if (!running) {
        running = true;
        launchCalls += 1;
        launched = true;
      }
      return { installed: true, running: true, http_ready: true, web_ready: true, launched, displayMode, ports: this.apolloPorts };
    },
    async pairApolloPin({ pin, clientName }) {
      if (!/^\d{4}$/.test(String(pin ?? ""))) {
        const err = new Error("PIN must be 4 digits");
        err.code = "PIN_INVALID";
        throw err;
      }
      pairCalls.push({ pin, clientName });
      pairedClients.add(clientName);
      return { accepted: true, status_code: 200, message: "paired" };
    },
    async stopApollo() {
      if (stopDelayMs > 0) await new Promise((r) => setTimeout(r, stopDelayMs));
      stopCalls += 1;
      running = false;
      return { stopped: true, via: "mock" };
    },
    warmupInputFocus() {
      focusWarmups += 1;
    },
    async queryInputFocus() {
      return { ...focusResult };
    },
    stopInputFocusProbe() {
      focusStops += 1;
    },
    close() {},
  };
}

async function connectTestWs(baseUrl, token) {
  const parsed = new URL(baseUrl);
  const events = [];
  const decoderState = { buffer: Buffer.alloc(0) };
  let upgraded = false;
  let headBuf = Buffer.alloc(0);

  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: parsed.hostname, port: Number(parsed.port) }, () => {
      const key = crypto.randomBytes(16).toString("base64");
      s.write(
        `GET /api/v1/ws?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
          `Host: ${parsed.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    s.on("error", reject);
    s.on("data", (chunk) => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk]);
        const idx = headBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = headBuf.subarray(0, idx).toString("utf8");
        if (!headerText.includes("101")) {
          reject(new Error(`WS upgrade failed: ${headerText.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        const rest = headBuf.subarray(idx + 4);
        if (rest.length > 0) {
          for (const f of decodeWsFrames(decoderState, rest)) {
            if (f.opcode === 0x1) {
              try { events.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
            }
          }
        }
        resolve(s);
        return;
      }
      for (const f of decodeWsFrames(decoderState, chunk)) {
        if (f.opcode === 0x1) {
          try { events.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
        }
      }
    });
  });

  return {
    events,
    close: () => {
      try { socket.destroy(); } catch {}
    },
  };
}

async function waitUntil(fn, timeoutMs = 4000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test("CatLink v1.6 Remote Control: devices, wallpaper ETag/304 & no-store, pre-validated PIN, NaN/null guards, grace reclaim, concurrent lifecycle & clipboard", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v16-remote-"));
  const wpFile = path.join(tmpDir, "demo-wallpaper.webp");
  await fs.writeFile(wpFile, makeValidWebp(512));

  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const fakeHost = createFakeRemoteHostAdapter({ wallpaperPath: wpFile, initialInstalled: false });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHost,
    remoteConfig: {
      device_id: "dev_demo_host",
      remote_relay_secret: "demo-remote-relay-hmac-secret-32-bytes",
      remote_relay_sni: "catremote-v1.internal",
      idle_shutdown_sec: 1,
      clipboard_poll_ms: 180,
    },
  });

  let ws;
  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. Health reports version 2.0 and directory reflects remote_desktop_ready=false before install
    const health = await (await fetch(`${gateway.baseUrl}/api/v1/health`)).json();
    assert.equal(health.version, "3.0");
    const dirBefore = await (await fetch(`${gateway.baseUrl}/api/v1/directory?refresh=1`, { headers })).json();
    assert.equal(dirBefore.data.sections.devices[0].remote_desktop_ready, false);

    // 2. GET /api/v1/remote/devices & wallpaper binary + exact dev.wallpaper_etag 304 + query-token no-store
    const devRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/devices?include_wallpaper_b64=1`, { headers })
    ).json();
    assert.equal(devRes.ok, true);
    const dev = devRes.data.devices[0];
    assert.equal(dev.device_id, "dev_demo_host");
    assert.equal(dev.displays[0].refresh_hz, 120);
    assert.deepEqual(dev.gpu_encoders, ["amf", "nvenc"]);
    assert.ok(dev.wallpaper_thumb_b64 && Buffer.from(dev.wallpaper_thumb_b64, "base64").length === 512);

    const wpHttp1 = await fetch(`${gateway.baseUrl}${dev.wallpaper_url}?token=${encodeURIComponent(AUTH_TOKEN)}`);
    assert.equal(wpHttp1.status, 200);
    assert.equal(wpHttp1.headers.get("content-type"), "image/webp");
    assert.equal(wpHttp1.headers.get("cache-control"), "private, no-store");
    assert.equal(wpHttp1.headers.get("etag"), `"${dev.wallpaper_etag}"`);
    assert.equal((await wpHttp1.arrayBuffer()).byteLength, 512);

    // Using dev.wallpaper_etag directly in If-None-Match MUST return 304!
    const wpHttp304 = await fetch(`${gateway.baseUrl}/api/v1/remote/devices/${encodeURIComponent(pool.peerId)}/wallpaper`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "If-None-Match": dev.wallpaper_etag },
    });
    assert.equal(wpHttp304.status, 304);

    // 3. Negative case: prepare when Apollo is NOT installed -> 503 APOLLO_NOT_INSTALLED
    const notInst = await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ display_mode: "virtual_20_9", fps: 120 }),
    });
    assert.equal(notInst.status, 503);
    assert.equal((await notInst.json()).error_code, "APOLLO_NOT_INSTALLED");

    // 4. Negative case: invalid 3-digit PIN -> 400 PIN_INVALID and MUST NOT wake Apollo (launchCalls === 0!)
    fakeHost.state.setInstalled(true);
    const dirAfter = await (await fetch(`${gateway.baseUrl}/api/v1/directory?refresh=1`, { headers })).json();
    assert.equal(dirAfter.data.sections.devices[0].remote_desktop_ready, true);

    const badPin = await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pin: "123", client_name: "CatLink-Phone-Demo" }),
    });
    assert.equal(badPin.status, 400);
    assert.equal((await badPin.json()).error_code, "PIN_INVALID");
    assert.equal(fakeHost.state.getLaunchCalls(), 0, "Invalid PIN must never wake Apollo");

    // 5. Prepare with NaN ticket_ttl_sec falls back safely to valid numeric exp, wakes Apollo, lists apps & auto-pairs PIN
    ws = await connectTestWs(gateway.baseUrl, AUTH_TOKEN);
    const prepRes = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          display_mode: "virtual_20_9",
          fps: 120,
          bitrate_kbps: 25_000,
          ticket_ttl_sec: "not_a_number",
          client_name: "CatLink-Phone-Demo",
          pin: "4829",
        }),
      })
    ).json();
    assert.equal(prepRes.ok, true);
    assert.equal(prepRes.data.width, 2480);
    assert.equal(prepRes.data.height, 1116);
    assert.equal(prepRes.data.apollo.running, true);
    assert.equal(prepRes.data.apollo.apps.length, 2);
    assert.equal(prepRes.data.pairing.auto_paired, true);
    assert.equal(fakeHost.state.getPairCalls().length, 1);

    const vOk = gateway.remoteControl.verifySessionTicket(prepRes.data.ticket, undefined, { expectedDeviceId: "dev_demo_host" });
    assert.equal(vOk.valid, true);
    assert.equal(vOk.payload.cap_kbps, 18_000);
    assert.equal(gateway.remoteControl.verifySessionTicket(prepRes.data.ticket, undefined, { expectedDeviceId: "other_dev" }).reason, "DEVICE_MISMATCH");
    assert.equal(gateway.remoteControl.verifySessionTicket(prepRes.data.ticket + "x").valid, false);
    assert.equal(
      gateway.remoteControl.verifySessionTicket(prepRes.data.ticket, Math.floor(Date.now() / 1000) + 9999).reason,
      "TICKET_EXPIRED"
    );

    // 6. Bidirectional clipboard + 413 guard + loop-free idempotency + host WS push
    const tooBig = await fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "x".repeat(260 * 1024) }),
    });
    assert.equal(tooBig.status, 413);

    const setClip = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "手机拖选复制的中文测试文本喵～", origin_device_id: "android_phone_demo" }),
      })
    ).json();
    assert.equal(setClip.data.applied, true);
    assert.equal(fakeHost.state.getClipboard(), "手机拖选复制的中文测试文本喵～");

    const dupClip = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "手机拖选复制的中文测试文本喵～", origin_device_id: "android_phone_demo" }),
      })
    ).json();
    assert.equal(dupClip.data.applied, false);
    assert.equal(dupClip.data.seq, setClip.data.seq);

    fakeHost.state.setClipboardExternal("电脑端刚复制的代码片段 const x = 42;");
    await waitUntil(
      () => ws.events.some((e) => e.type === "remote_clipboard" && e.data?.text === "电脑端刚复制的代码片段 const x = 42;"),
      2500
    );

    // 7. Stop with idle_shutdown_sec: null MUST keep default grace window (NOT immediate kill!)
    const stopNullIdle = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: prepRes.data.session_id, immediate: false, idle_shutdown_sec: null }),
      })
    ).json();
    assert.equal(stopNullIdle.data.apollo_stop_action, "scheduled_in_1s");
    assert.equal(fakeHost.state.getStopCalls(), 0);

    // Re-prepare cancels pending grace shutdown
    const prep2 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ display_mode: "primary", client_name: "CatLink-Phone-Demo" }),
      })
    ).json();
    assert.equal(prep2.data.pairing.paired, true);
    await new Promise((r) => setTimeout(r, 1150));
    assert.equal(fakeHost.state.getStopCalls(), 0, "Re-prepare during grace window must cancel idle Apollo stop");

    // 8. Concurrent stop(immediate) + prepare MUST serialize cleanly so Apollo ends running!
    fakeHost.state.setStopDelayMs(120);
    const [stopConc, prepConc] = await Promise.all([
      fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: prep2.data.session_id, immediate: true }),
      }).then((r) => r.json()),
      new Promise((r) => setTimeout(r, 20)).then(() =>
        fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
          method: "POST",
          headers,
          body: JSON.stringify({ display_mode: "primary", client_name: "CatLink-Phone-Demo" }),
        }).then((r) => r.json())
      ),
    ]);
    fakeHost.state.setStopDelayMs(0);
    assert.equal(stopConc.ok, true);
    assert.equal(prepConc.ok, true);
    assert.equal((await fakeHost.getApolloStatus()).running, true, "Serialized lifecycle must leave Apollo running after concurrent stop+prepare");

    // 9. Immediate stop reclaims Apollo & stops clipboard polling; idle POST clipboard does NOT silently drop old text after host local copy
    const stopNow = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: prepConc.data.session_id, immediate: true }),
      })
    ).json();
    assert.equal(stopNow.data.apollo_stop_action, "stopped_immediately");
    const readsAfterStop = fakeHost.state.getClipReadCount();
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(fakeHost.state.getClipReadCount(), readsAfterStop, "Clipboard monitor must stop completely when idle");

    fakeHost.state.setClipboardExternal("IDLE_LOCAL_CHANGE");
    const reapplyOld = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "电脑端刚复制的代码片段 const x = 42;", origin_device_id: "android_phone_demo" }),
      })
    ).json();
    assert.equal(reapplyOld.data.applied, true);
    assert.equal(fakeHost.state.getClipboard(), "电脑端刚复制的代码片段 const x = 42;");
  } finally {
    ws?.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

function findRelayBinary() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.CAT_RELAY_SERVER_BIN,
    path.resolve(here, "../server/target/release/cat-relay-server.exe"),
    path.resolve(here, "../server/target/release/cat-relay-server"),
    path.resolve(here, "../relay-server/target/release/cat-relay-server.exe"),
    path.resolve(here, "../relay-server/target/release/cat-relay-server"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function spawnRelayServer(binPath, { nodeId, workDir, clusterSecret, priority = 100 }) {
  await fs.mkdir(workDir, { recursive: true });
  const proc = spawn(
    binPath,
    ["--node-id", nodeId, "--listen", "127.0.0.1:0", "--data-dir", workDir, "--cluster-secret", clusterSecret, "--priority", String(priority), "--worker-threads", "2"],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
  );
  const rl = readline.createInterface({ input: proc.stdout });
  const listening = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} reject(new Error(`Timeout ${nodeId}`)); }, 10_000);
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`${nodeId} exit ${code}`)); });
    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "listening" && obj.listen) { clearTimeout(timer); resolve(obj); }
      } catch {}
    });
  });
  rl.on("line", () => {});
  const port = Number(String(listening.listen).split(":").pop());
  return {
    port,
    certSha256: listening.cert_sha256,
    close: async () => {
      rl.close();
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await new Promise((r) => proc.once("exit", r)).catch(() => {});
      }
    },
  };
}

test("CatLink v1.6 Remote Control 5G E2E: Real dual-cloud RPC allowlist, payload-bound signal sync_proof_v2, inbound 5G frames & tamper/amplification rejection", async (t) => {
  const binPath = findRelayBinary();
  if (!binPath) {
    t.skip("cat-relay-server binary not present");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v16-remote-5g-"));
  const nodeA = await spawnRelayServer(binPath, { nodeId: "relay-node-a", workDir: path.join(tmpDir, "a"), clusterSecret: CLUSTER_SECRET, priority: 100 });
  const nodeB = await spawnRelayServer(binPath, { nodeId: "relay-node-b", workDir: path.join(tmpDir, "b"), clusterSecret: CLUSTER_SECRET, priority: 100 });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v16-remote-5g",
    epoch: 7,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "relay-node-a", endpoints: [{ host: "127.0.0.1", port: nodeA.port }], cert_sha256: nodeA.certSha256, state: "ACTIVE", priority: 100 },
      { node_id: "relay-node-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 100 },
    ],
    entities: {},
    tombstones: [],
  });
  const mobileManifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "catlink-v16-remote-5g",
    epoch: 7,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "relay-node-b", endpoints: [{ host: "127.0.0.1", port: nodeB.port }], cert_sha256: nodeB.certSha256, state: "ACTIVE", priority: 100 },
    ],
    entities: {},
    tombstones: [],
  });

  const bridgeStore = new RelayRingStore({ dbPath: path.join(tmpDir, "bridge.sqlite") });
  const mobileStore = new RelayRingStore({ dbPath: path.join(tmpDir, "mobile.sqlite") });
  const bridgePool = new CloudRelayPool({
    peerId: "P_dev_catlink_bridge",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: bridgeStore,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });
  const mobilePool = new CloudRelayPool({
    peerId: "P_owner_android_5g",
    machineId: "mobile",
    clusterSecret: CLUSTER_SECRET,
    ringStore: mobileStore,
    initialManifest: mobileManifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY, "L_victim_entity"],
  });
  const fakeHost = createFakeRemoteHostAdapter({ initialInstalled: true });
  const gateway = new LocalAppGateway({
    pool: bridgePool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHost,
    remoteConfig: {
      device_id: "dev_5g_host",
      preferred_relay_node_id: "relay-node-b",
    },
  });
  const rpcResponder = new CatLinkRpcResponder({
    pool: bridgePool,
    gateway,
    authToken: AUTH_TOKEN,
    rpcEntity: CATLINK_RPC_ENTITY,
    ownerEntity: CATLINK_OWNER_ENTITY,
  });

  const send5gRpc = async (method, reqPath, body = null, query = {}) => {
    const reqId = `rpc_v16_${crypto.randomBytes(4).toString("hex")}`;
    const tsMs = Date.now();
    const proof = computeRpcTokenProofV2(AUTH_TOKEN, {
      reqId,
      tsMs,
      method,
      path: reqPath,
      query,
      body,
      replyEntity: CATLINK_OWNER_ENTITY,
    });
    const replyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`5G RPC timeout ${method} ${reqPath}`)), 5000);
      const onMsg = (rec) => {
        if (rec?.payload?.op === "catlink_rpc_reply" && rec?.payload?.meta?.req_id === reqId) {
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
        source: "P_owner_android_5g",
        recipients: [CATLINK_RPC_ENTITY],
        body: JSON.stringify({ req_id: reqId, ts_ms: tsMs, method, path: reqPath, query, body, reply_entity: CATLINK_OWNER_ENTITY, token_proof_v2: proof }),
      },
    });
    return await replyPromise;
  };

  let hostWs;
  try {
    await bridgePool.start({ waitForAny: true, timeoutMs: 8000 });
    await waitUntil(() => bridgePool.getAuthenticatedNodeIds().length === 2, 6000);
    await mobilePool.start({ waitForAny: true, timeoutMs: 8000 });
    await gateway.start();
    rpcResponder.start();
    hostWs = await connectTestWs(gateway.baseUrl, AUTH_TOKEN);

    const receivedControl = [];
    const victimReceived = [];
    mobilePool.on("message", (rec) => {
      if (rec?.target_entity === "L_victim_entity") victimReceived.push(rec);
      if (rec?.payload?.op === CATLINK_OP_REMOTE_CLIPBOARD || rec?.payload?.op === CATLINK_OP_REMOTE_SIGNAL) {
        receivedControl.push(rec);
      }
    });

    // 1. preferred_relay_node_id ranks relay-node-b first (no hardcoded geo string!)
    const devRpc = await send5gRpc("GET", "/api/v1/remote/devices");
    assert.equal(devRpc.status, 200);
    assert.equal(devRpc.body.data.devices[0].relay_nodes[0].node_id, "relay-node-b");

    // 2. Prepare + signal + clipboard -> mobile receives payload-bound V2-authenticated control frames
    const prepRpc = await send5gRpc("POST", "/api/v1/remote/session/prepare", { display_mode: "virtual_20_9", fps: 120 });
    assert.equal(prepRpc.status, 200);
    const sid = prepRpc.body.data.session_id;

    const clipRpc = await send5gRpc("POST", "/api/v1/remote/clipboard", { text: "5G远控剪贴板内容", origin_device_id: "android_5g" });
    assert.equal(clipRpc.status, 200);

    const sigRpc = await send5gRpc("POST", "/api/v1/remote/signal", {
      session_id: sid,
      kind: "p2p_offer",
      from_device_id: "android_5g",
      payload: { ip: "198.51.100.44", port: 44444 },
    });
    assert.equal(sigRpc.status, 200);

    // 5G RPC query_input_focus works without session_id and returns both top-level and data fields without cloud spam
    const focusRpc = await send5gRpc("POST", "/api/v1/remote/signal", {
      host_id: "dev_5g_host",
      action: "query_input_focus",
      require_pointer_hit: true,
    });
    assert.equal(focusRpc.status, 200);
    assert.equal(focusRpc.body.ok, true);
    assert.equal(focusRpc.body.editable, true);
    assert.equal(focusRpc.body.cursor_kind, "ibeam");
    assert.equal(focusRpc.body.control_type, "Edit");
    assert.equal(focusRpc.body.data.editable, true);
    assert.equal(focusRpc.body.data.control_type, "Edit");

    // 5G RPC allowlists /api/v1/remote/session/warmup and signal action=heartbeat
    const warmupRpc = await send5gRpc("POST", "/api/v1/remote/session/warmup", {
      device_id: "dev_5g_host",
      ttl_sec: 45,
    });
    assert.equal(warmupRpc.status, 200);
    assert.equal(warmupRpc.body.ok, true);
    assert.equal(warmupRpc.body.warmed, true);

    const hbRpc = await send5gRpc("POST", "/api/v1/remote/signal", {
      host_id: "dev_5g_host",
      session_id: sid,
      action: "heartbeat",
    });
    assert.equal(hbRpc.status, 200);
    assert.equal(hbRpc.body.ok, true);
    assert.equal(hbRpc.body.active, true);
    assert.equal(hbRpc.body.data.active, true);

    await waitUntil(
      () =>
        receivedControl.some((r) => r.payload.op === CATLINK_OP_REMOTE_CLIPBOARD) &&
        receivedControl.some((r) => r.payload.op === CATLINK_OP_REMOTE_SIGNAL),
      5000
    );

    // Verify signal sync_proof_v2 cryptographically binds payload_sha256 + device_id + from_device_id!
    const sigMsg = receivedControl.find((r) => r.payload.op === CATLINK_OP_REMOTE_SIGNAL);
    const bodySha = sha256Hex(Buffer.from(sigMsg.payload.body, "utf8"));
    assert.equal(sigMsg.payload.meta.payload_sha256, bodySha);
    const expectedSigProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_REMOTE_SIGNAL, sid, sigMsg.payload.meta.signal_id, {
      device_id: "dev_5g_host",
      from_device_id: "android_5g",
      kind: "p2p_offer",
      payload_sha256: bodySha,
      ts_ms: sigMsg.payload.meta.ts_ms,
    });
    assert.equal(sigMsg.payload.meta.sync_proof_v2, expectedSigProof);

    // 3. Inbound 5G tamper rejection: attacker modifies signal payload.body keeping old sync_proof_v2 -> MUST be rejected!
    const wsBeforeTamper = hostWs.events.length;
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: CATLINK_OP_REMOTE_SIGNAL,
        source: "P_owner_android_5g",
        recipients: [CATLINK_OWNER_ENTITY],
        body: JSON.stringify({ ip: "203.0.113.99", port: 6666 }), // Tampered!
        meta: sigMsg.payload.meta,
      },
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      hostWs.events.slice(wsBeforeTamper).some((e) => e.type === "remote_signal" && e.data?.payload?.ip === "203.0.113.99"),
      false,
      "Tampered 5G remote_signal MUST be rejected"
    );

    // 4. Valid inbound 5G P_owner remote_clipboard & remote_signal ARE applied locally (and NOT echoed back to cloud!)
    const inboundText = "5G对称控制帧直写宿主机";
    const inSha = sha256Hex(Buffer.from(inboundText, "utf8"));
    const inTs = Date.now();
    const inClipProof = computeSyncProofV2(AUTH_TOKEN, CATLINK_OP_REMOTE_CLIPBOARD, "android_5g", "77", {
      origin_device_id: "android_5g",
      sha256: inSha,
      updated_at_ms: inTs,
    });
    const cloudClipsBefore = receivedControl.filter((r) => r.payload.op === CATLINK_OP_REMOTE_CLIPBOARD).length;
    await mobilePool.sendMessage({
      targetEntity: CATLINK_OWNER_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: CATLINK_OP_REMOTE_CLIPBOARD,
        source: "P_owner_android_5g",
        recipients: [CATLINK_OWNER_ENTITY],
        body: inboundText,
        meta: {
          device_id: "android_5g",
          origin_device_id: "android_5g",
          seq: 77,
          sha256: inSha,
          updated_at_ms: inTs,
          sync_proof_v2: inClipProof,
        },
      },
    });
    await waitUntil(() => fakeHost.state.getClipboard() === inboundText, 3000);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      receivedControl.filter((r) => r.payload.op === CATLINK_OP_REMOTE_CLIPBOARD).length,
      cloudClipsBefore,
      "Inbound 5G clipboard must NOT echo back to cloud nodes"
    );

    // 5. Unauthenticated arbitrary reply_entity amplification MUST be silently dropped
    await mobilePool.sendMessage({
      targetEntity: CATLINK_RPC_ENTITY,
      originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
      payload: {
        op: "catlink_rpc",
        source: "P_owner_android_5g",
        recipients: [CATLINK_RPC_ENTITY],
        body: JSON.stringify({
          req_id: "rpc_amp_attack",
          ts_ms: Date.now(),
          method: "GET",
          path: "/api/v1/health",
          reply_entity: "L_victim_entity",
          token_proof_v2: "bad",
        }),
      },
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(victimReceived.length, 0, "Unauthenticated arbitrary reply_entity MUST produce zero amplification replies");

    // 6. Wallpaper binary route blocked over 5G JSON RPC & zero ring pollution
    const blockedWp = await send5gRpc("GET", "/api/v1/remote/devices/dev_5g_host/wallpaper");
    assert.equal(blockedWp.status, 403);
    assert.equal(blockedWp.body.error_code, "REMOTE_RPC_FORBIDDEN");
    const inbox = await (
      await fetch(`${gateway.baseUrl}/api/v1/messages?target_entity=owner:inbox&include_all=1`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
    ).json();
    assert.equal(
      (inbox.data?.messages ?? []).some((m) => m.op === CATLINK_OP_REMOTE_CLIPBOARD || m.op === CATLINK_OP_REMOTE_SIGNAL),
      false
    );
  } finally {
    hostWs?.close();
    rpcResponder.stop();
    await gateway.close().catch(() => {});
    await mobilePool.close().catch(() => {});
    await bridgePool.close().catch(() => {});
    mobileStore.close();
    bridgeStore.close();
    await nodeA.close();
    await nodeB.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.6 Apollo v0.4.6 Cookie auth + fail-open rejection + Legacy Basic fallback + mid-write clipboard race gate + orphan expiry", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v16-apollo-"));
  const tlsIdentity = generateSelfSignedCert("127.0.0.1");

  // 1. Realistic Apollo v0.4.6 loopback HTTPS server: rejects Basic Auth (401), requires POST /api/login -> Cookie
  let cookieCounter = 0;
  let activeCookie = "";
  const apolloLog = [];
  const apolloServer = https.createServer({ key: tlsIdentity.keyPem, cert: tlsIdentity.certPem }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      apolloLog.push({ method: req.method, url: req.url, cookie: req.headers.cookie || "" });

      if (req.url === "/api/login" && req.method === "POST") {
        if (body.username === "catlink_admin" && body.password === "demo_pass_not_secret") {
          cookieCounter += 1;
          activeCookie = `auth=apollo_cookie_${cookieCounter}`;
          res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": `${activeCookie}; HttpOnly; Path=/` });
          res.end(JSON.stringify({ status: true }));
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: false, error: "Invalid credentials" }));
        return;
      }

      // Strictly require active Cookie (Basic Auth MUST fail with 401 like real Apollo v0.4.6!)
      if (!activeCookie || req.headers.cookie !== activeCookie) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: false, error: "Unauthorized" }));
        return;
      }

      if (req.url === "/api/clients/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ named_certs: [{ uuid: "client-uuid-demo-01", name: "CatLink-Phone-Demo" }] }));
        return;
      }
      if (req.url === "/api/apps") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ apps: [{ name: "Desktop", uuid: "u1" }, { name: "Virtual Desktop (20:9)", uuid: "u2", "virtual-display": true }] }));
        return;
      }
      if (req.url === "/api/pin") {
        if (body.pin === "8888") {
          // Non-JSON HTML 200 MUST NOT fail-open as accepted!
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body>Unexpected Error Page</body></html>");
          return;
        }
        if (body.pin === "9999") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: false, error: "PIN expired" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: true, message: "OK" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  // 2. Legacy Sunshine HTTPS server (/api/login returns 404 -> adapter falls back to HTTP Basic Auth)
  const legacyServer = https.createServer({ key: tlsIdentity.keyPem, cert: tlsIdentity.certPem }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/api/login") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers.authorization?.startsWith("Basic ") && req.url === "/api/pin") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "true" }));
        return;
      }
      res.writeHead(401);
      res.end();
    });
  });

  await new Promise((r) => apolloServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => legacyServer.listen(0, "127.0.0.1", r));
  const apolloPort = apolloServer.address().port;
  const legacyPort = legacyServer.address().port;

  // Test managed manifest auto-discovery
  const managedDir = path.join(tmpDir, "managed-apollo");
  await fs.mkdir(path.join(managedDir, "config"), { recursive: true });
  await fs.writeFile(
    path.join(managedDir, "config", "apollo-managed.private.json"),
    JSON.stringify({
      apollo_dir: managedDir,
      executable: path.join(managedDir, "sunshine.exe"),
      config_file: path.join(managedDir, "config", "sunshine.conf"),
      webui_port: apolloPort,
      webui_user: "catlink_admin",
      webui_pass: "demo_pass_not_secret",
    }),
    "utf8"
  );

  const apolloAdapter = new RemoteHostAdapter({ workDir: tmpDir, apolloDir: managedDir });
  const legacyAdapter = new RemoteHostAdapter({
    workDir: tmpDir,
    apolloApiUrl: `https://127.0.0.1:${legacyPort}`,
    apolloUsername: "legacy_u",
    apolloPassword: "legacy_p",
    loadManagedManifest: false,
  });
  const ssrfAdapter = new RemoteHostAdapter({ workDir: tmpDir, apolloApiUrl: "https://198.51.100.99:47990", loadManagedManifest: false });
  const httpSchemeAdapter = new RemoteHostAdapter({ workDir: tmpDir, apolloApiUrl: "http://127.0.0.1:47990", loadManagedManifest: false });

  // 3. Deterministic mid-write clipboard race test with explicit latches (zero timing flakes!)
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "race.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_race_test",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  let currentClip = "OLD_HOST_CLIP";
  let stopCount = 0;
  let armMidWritePoll = false;
  let writeEnteredResolve;
  const writeEntered = new Promise((r) => { writeEnteredResolve = r; });
  let releaseWrite;
  const writeGate = new Promise((r) => { releaseWrite = r; });
  let pollEnteredResolve;
  const pollEntered = new Promise((r) => { pollEnteredResolve = r; });
  let releasePoll;
  const pollGate = new Promise((r) => { releasePoll = r; });

  const racingAdapter = {
    apolloPorts: { http: 47989, https: 47984, web: 47990, rtsp: 48010, video_udp: 47998, control_udp: 47999, audio_udp: 48000 },
    resetForStart() {},
    isApolloInstalled: () => true,
    getLanIps: () => [],
    async getHostCapabilities() { return { hostname: "RACE-HOST", os: "Windows", displays: [], gpus: [], gpu_encoders: [], wallpaper_path: null }; },
    async getWallpaperThumbnail() { return null; },
    async getApolloStatus() { return { installed: true, running: true, http_ready: true, web_ready: true, ports: this.apolloPorts }; },
    async isClientPaired() { return true; },
    async ensureApolloRunning() { return { installed: true, running: true, http_ready: true, web_ready: true, ports: this.apolloPorts }; },
    async readClipboardText() {
      if (armMidWritePoll) {
        armMidWritePoll = false;
        pollEnteredResolve();
        await pollGate;
        return "OLD_HOST_CLIP";
      }
      return currentClip;
    },
    async writeClipboardText(txt) {
      writeEnteredResolve();
      await writeGate;
      currentClip = txt;
    },
    async stopApollo() {
      stopCount += 1;
      return { stopped: true, via: "mock" };
    },
    close() {},
  };

  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: racingAdapter,
    remoteConfig: {
      device_id: "dev_race_host",
      remote_relay_secret: "race-secret-32-bytes-000000000000",
      clipboard_poll_ms: 100,
      session_max_idle_ms: 600,
      idle_shutdown_sec: 0,
    },
  });

  try {
    // Verify Apollo v0.4.6 Cookie auth, apps list, client uuid pairing, re-login on 401 & HTML 200 fail-closed!
    assert.equal(await apolloAdapter.isClientPaired({ clientUuid: "client-uuid-demo-01" }), true);
    assert.equal(await apolloAdapter.isClientPaired({ clientName: "CatLink-Mobile" }), false, "Generic client name must not false-match");
    const apps = await apolloAdapter.listApolloApps();
    assert.equal(apps.length, 2);
    assert.equal(apps[1].virtual_display, true);

    const okPair = await apolloAdapter.pairApolloPin({ pin: "1234", clientName: "CatLink-Phone-Demo" });
    assert.equal(okPair.accepted, true);

    // Expire cookie on server -> next call MUST automatically re-login and succeed!
    activeCookie = "auth=rotated_force_401";
    const okAfterRotate = await apolloAdapter.pairApolloPin({ pin: "5678", clientName: "CatLink-Phone-Demo" });
    assert.equal(okAfterRotate.accepted, true);
    assert.equal(cookieCounter, 2, "Must auto re-login once on 401");

    // Non-JSON HTML 200 MUST be rejected (fail-closed!)
    const htmlFail = await apolloAdapter.pairApolloPin({ pin: "8888", clientName: "CatLink-Phone-Demo" });
    assert.equal(htmlFail.accepted, false);
    const expFail = await apolloAdapter.pairApolloPin({ pin: "9999", clientName: "CatLink-Phone-Demo" });
    assert.equal(expFail.accepted, false);
    assert.equal(expFail.message, "PIN expired");

    // Legacy Sunshine Basic Auth fallback works seamlessly
    const legacyPair = await legacyAdapter.pairApolloPin({ pin: "2468", clientName: "CatLink-Phone-Demo" });
    assert.equal(legacyPair.accepted, true);

    // Non-loopback & non-https URLs strictly rejected
    await assert.rejects(() => ssrfAdapter.pairApolloPin({ pin: "1234", clientName: "X" }), (e) => e?.code === "LOOPBACK_ONLY");
    await assert.rejects(() => httpSchemeAdapter.pairApolloPin({ pin: "1234", clientName: "X" }), (e) => e?.code === "REMOTE_CONFIG_INVALID");

    // Deterministic mid-write clipboard race: start a slow read -> start POST write -> write finishes -> slow old read returns -> MUST NOT revert!
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    await (await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, { method: "POST", headers, body: "{}" })).json();

    armMidWritePoll = true;
    await pollEntered; // Poll is deterministically paused inside readClipboardText()!

    const postPromise = fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "NEW_MOBILE_CLIP", origin_device_id: "phone_demo" }),
    }).then((r) => r.json());
    await writeEntered;
    releaseWrite();
    const postRes = await postPromise;
    assert.equal(postRes.data.applied, true);
    const seqAfterPost = postRes.data.seq;

    // Now release the stale poll read returning OLD_HOST_CLIP -> MUST be discarded!
    releasePoll();
    await new Promise((r) => setTimeout(r, 150));

    const clipCheck = await (await fetch(`${gateway.baseUrl}/api/v1/remote/clipboard`, { headers })).json();
    assert.equal(clipCheck.data.text, "NEW_MOBILE_CLIP");
    assert.equal(clipCheck.data.seq, seqAfterPost);

    // Wait for orphan session expiry -> auto-reclaim stops Apollo
    await waitUntil(() => stopCount >= 1, 2000);
    assert.ok(stopCount >= 1);
  } finally {
    apolloAdapter.close();
    legacyAdapter.close();
    ssrfAdapter.close();
    httpSchemeAdapter.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await new Promise((r) => apolloServer.close(r));
    await new Promise((r) => legacyServer.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.6+ Input Focus Classifier: accurate editable vs read-only matrix across Chrome, Electron, Win32, Terminal & fallback", () => {
  // 1. Real Electron/Antigravity chat composer (ComboBox + TextEditPattern + writable ValuePattern) -> TRUE
  const agComposer = evaluateInputFocus({
    cursor_kind: "arrow",
    has_caret: false,
    caret_blinking: false,
    fg_proc: "Antigravity",
    uia_ok: true,
    control_type_id: 50003,
    is_enabled: true,
    has_value_pattern: true,
    value_read_only: false,
    has_text_pattern: true,
    has_text_edit_pattern: true,
    aria_role: "combobox",
  });
  assert.equal(agComposer.editable, true);
  assert.equal(agComposer.control_type, "ComboBox");

  // 2. Electron/Antigravity chat reading pane -> FALSE
  const agPane = evaluateInputFocus({
    cursor_kind: "arrow",
    uia_ok: true,
    control_type_id: 50033,
    is_enabled: true,
    has_value_pattern: false,
    has_text_edit_pattern: false,
  });
  assert.equal(agPane.editable, false);
  assert.equal(agPane.control_type, "Pane");

  // 3. Chrome/Edge read-only web article even with IDC_IBEAM cursor -> FALSE (critical anti-false-positive!)
  const chromeArticle = evaluateInputFocus({
    cursor_kind: "ibeam",
    has_caret: false,
    uia_ok: true,
    control_type_id: 50030, // Document
    is_enabled: true,
    has_value_pattern: false,
    has_text_pattern: true,
    has_text_edit_pattern: false,
    legacy_state: 0x40,
  });
  assert.equal(chromeArticle.editable, false);
  assert.equal(chromeArticle.cursor_kind, "ibeam");
  assert.equal(chromeArticle.control_type, "Document");

  // 4. Standard Edit input -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: true,
      has_value_pattern: true,
      value_read_only: false,
    }).editable,
    true
  );

  // 5. Password field -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: true,
      is_password: true,
    }).editable,
    true
  );

  // 6. Read-only <input readonly> -> FALSE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: true,
      has_value_pattern: true,
      value_read_only: true,
    }).editable,
    false
  );

  // 7. Disabled <input disabled> -> FALSE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: false,
      has_value_pattern: true,
      value_read_only: false,
    }).editable,
    false
  );

  // 8. Win32 ES_READONLY Edit -> FALSE (and non-Edit class with 0x0800 bit NOT misclassified!)
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      focus_class: "Edit",
      focus_style: 0x50010800, // ES_READONLY
      has_caret: true,
      caret_blinking: true,
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: true,
    }).editable,
    false
  );
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      focus_class: "Chrome_WidgetWin_1",
      focus_style: 0x15c70800, // bit 0x0800 is NOT ES_READONLY on Chrome_WidgetWin_1!
      uia_ok: true,
      control_type_id: 50004,
      is_enabled: true,
      has_value_pattern: true,
      value_read_only: false,
    }).editable,
    true
  );

  // 9. Read-only DropDownList ComboBox -> FALSE vs editable ComboBox -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      uia_ok: true,
      control_type_id: 50003,
      is_enabled: true,
      has_value_pattern: true,
      value_read_only: false,
      has_text_pattern: false,
      has_text_edit_pattern: false,
      has_caret: false,
    }).editable,
    false
  );
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      uia_ok: true,
      control_type_id: 50003,
      is_enabled: true,
      has_value_pattern: true,
      value_read_only: false,
      has_caret: true,
    }).editable,
    true
  );

  // 10. Win11 Notepad / rich editable Document (TextEditPattern) -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      uia_ok: true,
      control_type_id: 50030,
      is_enabled: true,
      has_text_edit_pattern: true,
    }).editable,
    true
  );

  // 11. Web contenteditable div with aria_role=textbox -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      uia_ok: true,
      control_type_id: 50026, // Group
      is_enabled: true,
      aria_role: "textbox",
    }).editable,
    true
  );

  // 12. Windows Terminal text surface -> TRUE, but clicking terminal TabItem/Button -> FALSE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      fg_proc: "WindowsTerminal",
      uia_class: "TermControl",
      uia_ok: true,
      control_type_id: 50030,
      is_enabled: true,
    }).editable,
    true
  );
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      fg_proc: "WindowsTerminal",
      uia_ok: true,
      control_type_id: 50019, // TabItem
      is_enabled: true,
    }).editable,
    false
  );

  // 13. Desktop ListItem / Button -> FALSE even if stale caret exists
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "arrow",
      has_caret: true,
      caret_blinking: true,
      uia_ok: true,
      control_type_id: 50007, // ListItem
      is_enabled: true,
    }).editable,
    false
  );

  // 14. Custom self-drawn chat box with active blinking caret -> TRUE
  assert.equal(
    evaluateInputFocus({
      cursor_kind: "ibeam",
      has_caret: true,
      caret_blinking: true,
      caret_non_empty: true,
      uia_ok: true,
      control_type_id: 50025, // Custom
      is_enabled: true,
    }).editable,
    true
  );

    // 15. UIA unavailable fallback: ibeam alone -> FALSE, blinking caret -> TRUE
  assert.equal(
    evaluateInputFocus({ cursor_kind: "ibeam", has_caret: false, uia_ok: false }).editable,
    false
  );
  assert.equal(
    evaluateInputFocus({ cursor_kind: "arrow", has_caret: true, caret_blinking: true, caret_non_empty: true, uia_ok: false }).editable,
    true
  );

  // 16. v0.4.3 Antigravity stale bottom-composer focus guard: clicking chat body/images while focus stays on bottom input
  const agStaleBase = {
    cursor_kind: "arrow",
    pointer_pos: { x: 900, y: 400 }, // Clicked upper chat body / image area
    fg_proc: "Antigravity",
    uia_ok: true,
    control_type_id: 50003, // ComboBox (bottom composer)
    is_enabled: true,
    has_value_pattern: true,
    value_read_only: false,
    has_text_pattern: true,
    has_text_edit_pattern: true,
    aria_role: "combobox",
    focus_rect: { left: 400, top: 1380, width: 1200, height: 110 },
    point_uia_ok: true,
    point_control_type_id: 50033, // Pane (chat body)
    point_is_enabled: true,
    point_has_value_pattern: false,
    point_has_text_edit_pattern: false,
  };
  // Legacy call without requirePointerHit keeps backwards-compatible editable=true while exposing pointer_in_focus_rect=false
  const agLegacy = evaluateInputFocus(agStaleBase, { requirePointerHit: false });
  assert.equal(agLegacy.editable, true);
  assert.equal(agLegacy.pointer_in_focus_rect, false);
  assert.equal(agLegacy.point_editable, false);
  assert.deepEqual(agLegacy.focus_rect, { left: 400, top: 1380, width: 1200, height: 110 });

  // v0.4.3 call with requirePointerHit=true suppresses false keyboard popup!
  const agGuarded = evaluateInputFocus(agStaleBase, { requirePointerHit: true, pointerTolerancePx: 12 });
  assert.equal(agGuarded.editable, false);
  assert.equal(agGuarded.reason, "pointer_outside_focus_rect");
  assert.equal(agGuarded.pointer_in_focus_rect, false);
  assert.equal(agGuarded.point_editable, false);

  // Clicking inside bottom composer (even within 12px border tolerance, or on child Text span) -> STILL TRUE!
  const agInsideTol = evaluateInputFocus(
    { ...agStaleBase, pointer_pos: { x: 405, y: 1370 }, point_control_type_id: 50020 }, // 10px above top border, child Text node
    { requirePointerHit: true, pointerTolerancePx: 12 }
  );
  assert.equal(agInsideTol.editable, true);
  assert.equal(agInsideTol.pointer_in_focus_rect, true);

  // Clicking directly onto a second Edit box before focus settles -> TRUE via point_editable_hit!
  const agSecondInput = evaluateInputFocus(
    {
      ...agStaleBase,
      point_control_type_id: 50004, // Edit under pointer
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(agSecondInput.editable, true);
  assert.equal(agSecondInput.point_editable, true);
  assert.equal(agSecondInput.reason, "point_editable_hit");

  // Degenerate 1x1 hidden proxy textarea (Monaco/VS Code): does NOT misfire pointer_outside_focus_rect on code pane,
  // but DOES block explicit clicks on non-editable Button/TabItem chrome!
  const monacoBase = {
    cursor_kind: "ibeam",
    pointer_pos: { x: 800, y: 500 },
    uia_ok: true,
    control_type_id: 50004,
    is_enabled: true,
    has_text_edit_pattern: true,
    focus_rect: { left: 100, top: 100, width: 1, height: 1 },
    point_uia_ok: true,
    point_control_type_id: 50033, // Code editor Pane
    point_is_enabled: true,
  };
  const monacoCodeTap = evaluateInputFocus(monacoBase, { requirePointerHit: true });
  assert.equal(monacoCodeTap.editable, true);
  assert.equal(monacoCodeTap.pointer_in_focus_rect, null);
  const monacoTabTap = evaluateInputFocus(
    { ...monacoBase, point_control_type_id: 50019 }, // TabItem
    { requirePointerHit: true }
  );
  assert.equal(monacoTabTap.editable, false);
  assert.equal(monacoTabTap.reason, "pointer_on_non_editable");

  // 17. v1.10.3 Windows Explorer false-keyboard-popup regressions:
  // (a) Explorer DirectUI filename cell (ControlType=Edit, ClassName=UIProperty, valRo=false, kb=false, hasFocus=false)
  //     under pointer while focus is on ListItem (UIItem) -> MUST be FALSE (no spurious mobile IME when opening a folder!)
  const explorerFilenameCell = evaluateInputFocus(
    {
      cursor_kind: "arrow",
      fg_proc: "explorer",
      uia_ok: true,
      control_type_id: 50007, // ListItem
      uia_class: "UIItem",
      is_enabled: true,
      is_kb_focusable: true,
      has_kb_focus: true,
      point_in_foreground: true,
      point_uia_ok: true,
      point_control_type_id: 50004, // Edit (pseudo-edit filename cell!)
      point_uia_class: "UIProperty",
      point_is_enabled: true,
      point_is_kb_focusable: false,
      point_has_kb_focus: false,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(explorerFilenameCell.editable, false);
  assert.equal(explorerFilenameCell.point_editable, false);

  // (b) New Explorer window opens with unfocused SearchEditBox under pointer while focus is on ListItem -> MUST be FALSE!
  const explorerUnfocusedSearch = evaluateInputFocus(
    {
      cursor_kind: "arrow",
      fg_proc: "explorer",
      uia_ok: true,
      control_type_id: 50007, // ListItem
      uia_class: "UIItem",
      is_enabled: true,
      is_kb_focusable: true,
      has_kb_focus: true,
      point_in_foreground: true,
      point_uia_ok: true,
      point_control_type_id: 50004, // Edit (SearchEditBox)
      point_uia_class: "SearchEditBox",
      point_is_enabled: true,
      point_is_kb_focusable: true,
      point_has_kb_focus: false,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(explorerUnfocusedSearch.editable, false);
  assert.equal(explorerUnfocusedSearch.reason, "pointer_unfocused_in_non_editable");

  // (c) Pointer lands on a background (non-foreground) window's Edit box -> MUST be FALSE!
  const backgroundEditHover = evaluateInputFocus(
    {
      cursor_kind: "arrow",
      fg_proc: "explorer",
      uia_ok: true,
      control_type_id: 50008, // List
      is_enabled: true,
      is_kb_focusable: true,
      has_kb_focus: true,
      point_in_foreground: false,
      point_uia_ok: true,
      point_control_type_id: 50004, // Edit in background editor
      point_uia_class: "Edit",
      point_is_enabled: true,
      point_is_kb_focusable: true,
      point_has_kb_focus: false,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(backgroundEditHover.editable, false);
  assert.equal(backgroundEditHover.reason, "pointer_not_in_foreground");

  // (d) Generic non-focusable pseudo-Edit (kb=false, hasFocus=false) -> MUST be FALSE!
  const nonFocusableEdit = evaluateInputFocus(
    {
      cursor_kind: "arrow",
      fg_proc: "someapp",
      uia_ok: true,
      control_type_id: 50033, // Pane
      is_enabled: true,
      point_in_foreground: true,
      point_uia_ok: true,
      point_control_type_id: 50004,
      point_is_enabled: true,
      point_is_kb_focusable: false,
      point_has_kb_focus: false,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(nonFocusableEdit.editable, false);
  assert.equal(nonFocusableEdit.point_editable, false);

  // (e) Positive checks: actually clicking Explorer SearchEditBox / F2 rename Edit (focused!) -> STILL TRUE!
  const explorerRealSearchFocus = evaluateInputFocus(
    {
      cursor_kind: "ibeam",
      fg_proc: "explorer",
      pointer_pos: { x: 2150, y: 340 },
      focus_rect: { left: 2120, top: 332, width: 145, height: 24 },
      has_caret: true,
      caret_blinking: true,
      uia_ok: true,
      control_type_id: 50004,
      uia_class: "SearchEditBox",
      is_enabled: true,
      is_kb_focusable: true,
      has_kb_focus: true,
      has_value_pattern: true,
      value_read_only: false,
      point_in_foreground: true,
      point_uia_ok: true,
      point_control_type_id: 50004,
      point_uia_class: "SearchEditBox",
      point_is_enabled: true,
      point_is_kb_focusable: true,
      point_has_kb_focus: true,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(explorerRealSearchFocus.editable, true);
  assert.equal(explorerRealSearchFocus.reason, "uia_edit");

  // (f) Positive check: clicking a real Chrome/Electron input while focus is still settling from Document/Pane -> STILL TRUE!
  const chromeSettlingInput = evaluateInputFocus(
    {
      cursor_kind: "ibeam",
      fg_proc: "chrome",
      uia_ok: true,
      control_type_id: 50030, // Document (not in NON_EDITABLE_CONTROL_TYPES)
      is_enabled: true,
      is_kb_focusable: true,
      has_kb_focus: true,
      point_in_foreground: true,
      point_uia_ok: true,
      point_control_type_id: 50004, // Edit
      is_password: false,
      point_is_enabled: true,
      point_is_kb_focusable: true,
      point_has_kb_focus: false,
      point_has_value_pattern: true,
      point_value_read_only: false,
    },
    { requirePointerHit: true }
  );
  assert.equal(chromeSettlingInput.editable, true);
  assert.equal(chromeSettlingInput.reason, "point_editable_hit");
});

test("CatLink v1.6+ POST /api/v1/remote/signal query_input_focus: HTTP contract, warmup/stop lifecycle, zero WS spam & live Windows probe", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v16-focus-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_focus_test",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  const fakeHost = createFakeRemoteHostAdapter({ initialInstalled: true });
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHost,
    remoteConfig: { device_id: "dev_focus_host" },
  });

  let ws;
  const realProbe = process.platform === "win32" ? new WindowsInputFocusProbe({ idleExitMs: 15_000 }) : null;
  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };
    ws = await connectTestWs(gateway.baseUrl, AUTH_TOKEN);

    // 1. Query with matching host_id (no session_id needed), verify dual-level fields & zero remote_signal WS broadcast
    const wsBefore = ws.events.length;
    fakeHost.state.setFocusResult({
      editable: false,
      cursor_kind: "arrow",
      control_type: "Pane",
      reason: "uia_not_editable",
      has_caret: false,
      caret_blinking: false,
      elapsed_ms: 2,
    });
    const res1 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/signal`, {
        method: "POST",
        headers,
        body: JSON.stringify({ host_id: "dev_focus_host", action: "query_input_focus" }),
      })
    ).json();
    assert.equal(res1.ok, true);
    assert.equal(res1.editable, false);
    assert.equal(res1.cursor_kind, "arrow");
    assert.equal(res1.control_type, "Pane");
    assert.equal(res1.data.editable, false);
    assert.equal(res1.data.control_type, "Pane");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      ws.events.slice(wsBefore).some((e) => e.type === "remote_signal"),
      false,
      "query_input_focus must not spam remote_signal WebSocket events"
    );

    // 2. Mismatched host_id returns 404 DEVICE_NOT_FOUND
    const badHost = await fetch(`${gateway.baseUrl}/api/v1/remote/signal`, {
      method: "POST",
      headers,
      body: JSON.stringify({ host_id: "other_unknown_host", action: "query_input_focus" }),
    });
    assert.equal(badHost.status, 404);
    assert.equal((await badHost.json()).error_code, "DEVICE_NOT_FOUND");

    // 3. Session prepare triggers warmupInputFocus(); session stop triggers stopInputFocusProbe()
    assert.equal(fakeHost.state.getFocusWarmups(), 0);
    const prep = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ display_mode: "primary" }),
      })
    ).json();
    assert.equal(prep.ok, true);
    assert.equal(fakeHost.state.getFocusWarmups(), 1);
    const stop = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: prep.data.session_id, immediate: true }),
      })
    ).json();
    assert.equal(stop.ok, true);
    assert.equal(fakeHost.state.getFocusStops(), 1);

    // 4. Real Windows CUIAutomation8 probe smoke test (concurrent single-flight + fast warm queries + bounding rect & point fields + clean close)
    if (realProbe) {
      const [c1, c2, c3] = await Promise.all([
        realProbe.query({ requirePointerHit: false }),
        realProbe.query({ requirePointerHit: true }),
        realProbe.query({ requirePointerHit: false }),
      ]);
      assert.equal(typeof c1.editable, "boolean");
      assert.ok(["ibeam", "arrow", "other"].includes(c1.cursor_kind));
      assert.equal(typeof c1.control_type, "string");
      assert.equal(c1.degraded, undefined, "Live Windows focus probe should not degrade");
      assert.equal(c2.control_type, c1.control_type);
      assert.equal(c3.editable, c1.editable);
      assert.ok(c1.pointer_in_focus_rect === null || typeof c1.pointer_in_focus_rect === "boolean");
      assert.ok(c1.point_editable === null || typeof c1.point_editable === "boolean");
      assert.ok(c1.focus_rect === null || (typeof c1.focus_rect.width === "number" && c1.focus_rect.width > 0));

      const warm1 = await realProbe.query({ requirePointerHit: true });
      const warm2 = await realProbe.query({ requirePointerHit: true });
      assert.equal(warm1.degraded, undefined);
      assert.ok(warm2.elapsed_ms < 250, `Expected fast warm query, got ${warm2.elapsed_ms}ms`);
      realProbe.close();
    }
  } finally {
    realProbe?.close();
    ws?.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.6+ v0.4.3 Warmup TTL/Cancel, Non-Blocking Prepare Clipboard Seed, Heartbeat Lease & Fast Orphan Reclaim", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v16-warmup-hb-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_warmup_test",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });

  let slowClipStarted = false;
  const fakeHost = createFakeRemoteHostAdapter({ initialInstalled: true });
  const origReadClip = fakeHost.readClipboardText.bind(fakeHost);
  fakeHost.readClipboardText = async () => {
    slowClipStarted = true;
    await new Promise((r) => setTimeout(r, 450)); // Simulate slow PowerShell clipboard cold-start
    return await origReadClip();
  };

  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHost,
    remoteConfig: {
      device_id: "dev_warmup_host",
      idle_shutdown_sec: 0,
      session_max_idle_ms: 450,
      tunnel_exit_grace_ms: 250,
      clipboard_poll_ms: 120,
    },
  });

  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // 1. POST /session/warmup launches Apollo in background and auto-reclaims after short TTL when no session starts
    const w1 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_warmup_host", ttl_sec: 1 }),
      })
    ).json();
    assert.equal(w1.ok, true);
    assert.equal(w1.warmed, true);
    assert.equal(w1.launching, true);
    await waitUntil(() => fakeHost.state.getLaunchCalls() >= 1, 1500);
    // Hard TTL insurance (1s) must stop Apollo & focus probe when user never enters remote session
    await waitUntil(() => fakeHost.state.getStopCalls() >= 1, 2500);
    assert.ok(fakeHost.state.getFocusStops() >= 1);

    // 2. POST /session/warmup cancel=true immediately reclaims when idle, and preserves active session when busy
    await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_warmup_host", ttl_sec: 60 }),
      })
    ).json();
    await waitUntil(async () => (await fakeHost.getApolloStatus()).running, 1500);
    const stopsBeforeCancel = fakeHost.state.getStopCalls();
    const wCancel = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_warmup_host", cancel: true }),
      })
    ).json();
    assert.equal(wCancel.ok, true);
    assert.equal(wCancel.action, "cancelled_and_reclaimed");
    await waitUntil(() => fakeHost.state.getStopCalls() > stopsBeforeCancel, 1500);

    // 3. POST /session/prepare does NOT block on slow 450ms readClipboardText()!
    const tPrep = Date.now();
    const prep = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ display_mode: "primary" }),
      })
    ).json();
    const prepElapsed = Date.now() - tPrep;
    assert.equal(prep.ok, true);
    assert.equal(slowClipStarted, true);
    assert.ok(prepElapsed < 250, `Expected non-blocking prepare (<250ms), got ${prepElapsed}ms`);

    // Cancel warmup while session is active MUST NOT kill Apollo!
    const stopsWhileActive = fakeHost.state.getStopCalls();
    const wKeep = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/warmup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_warmup_host", cancel: true }),
      })
    ).json();
    assert.equal(wKeep.action, "kept_active_session");
    assert.equal(fakeHost.state.getStopCalls(), stopsWhileActive);

    // 4. Heartbeat extends session past 450ms idle timeout; stopping heartbeats triggers automatic idle reclaim!
    const sid = prep.data.session_id;
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 220));
      const hb = await (
        await fetch(`${gateway.baseUrl}/api/v1/remote/signal`, {
          method: "POST",
          headers,
          body: JSON.stringify({ host_id: "dev_warmup_host", session_id: sid, action: "heartbeat" }),
        })
      ).json();
      assert.equal(hb.ok, true);
      assert.equal(hb.active, true);
    }
    assert.equal(fakeHost.state.getStopCalls(), stopsWhileActive, "Active heartbeats must prevent idle reclaim");

    // Stop sending heartbeats -> orphan session expires & Apollo automatically shuts down!
    await waitUntil(() => fakeHost.state.getStopCalls() > stopsWhileActive, 2500);
    const hbExpired = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/signal`, {
        method: "POST",
        headers,
        body: JSON.stringify({ host_id: "dev_warmup_host", session_id: sid, action: "heartbeat" }),
      })
    ).json();
    assert.equal(hbExpired.ok, true);
    assert.equal(hbExpired.active, false);
    assert.equal(hbExpired.expired, true);
  } finally {
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("CatLink v1.7.3: POST /api/v1/remote/pair (validation, auto-wake + idle reclaim, 5G RPC allowlist) & Windows Service start/stop confirmation + capability flags", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v173-pair-svc-"));
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_v173",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    subscribedEntities: [CATLINK_OWNER_ENTITY, CATLINK_RPC_ENTITY],
  });

  // 1. Test RemoteHostAdapter with a real loopback HTTPS Apollo mock + Windows Service state machine
  const apolloCert = generateSelfSignedCert("127.0.0.1");
  let apolloServer = null;
  let apolloPort = 0;
  let receivedPins = [];
  let clientUpdates = [];
  let mockClients = [
    {
      uuid: "11111111-1111-1111-1111-111111111111",
      name: "CatLink-NX729J",
      display_mode: "",
      allow_client_commands: true,
      enable_legacy_ordering: true,
      always_use_virtual_display: false,
      perm: 119480064,
      do: [],
      undo: [],
    },
    {
      uuid: "22222222-2222-2222-2222-222222222222",
      name: "Other-Guest-Client",
      display_mode: "",
      allow_client_commands: false,
      enable_legacy_ordering: false,
      always_use_virtual_display: false,
      perm: 50331648,
      do: [],
      undo: [],
    },
  ];
  let svcState = "STOPPED";
  let svcStartCalls = 0;
  let svcStopCalls = 0;

  const startMockApolloHttp = async () => {
    if (apolloServer) return;
    const srv = https.createServer({ key: apolloCert.keyPem, cert: apolloCert.certPem }, (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.url === "/api/login") {
          res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "sid=v173cookie; HttpOnly" });
          res.end(JSON.stringify({ status: true }));
          return;
        }
        if (req.url === "/api/pin") {
          receivedPins.push(body);
          const ok = body.pin === "4321";
          if (ok && !mockClients.some((c) => c.name === body.name)) {
            // Simulate real Apollo v0.4.6 behavior: 2nd+ paired client gets restricted _default = 50331648!
            mockClients.push({
              uuid: "33333333-3333-3333-3333-333333333333",
              name: body.name,
              display_mode: "1920x1080x60",
              allow_client_commands: true,
              enable_legacy_ordering: true,
              always_use_virtual_display: false,
              perm: 50331648,
              do: [{ cmd: "echo hi", elevated: false }],
              undo: [{ cmd: "echo bye", elevated: false }],
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: ok, message: ok ? "paired" : "pin_rejected" }));
          return;
        }
        if (req.url === "/api/clients/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: true, named_certs: mockClients }));
          return;
        }
        if (req.url === "/api/clients/update") {
          clientUpdates.push(body);
          const target = mockClients.find((c) => c.uuid === body.uuid);
          if (target) {
            target.perm = body.perm;
            target.display_mode = body.display_mode;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: true }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => srv.listen(apolloPort, "127.0.0.1", resolve));
    apolloPort = srv.address().port;
    apolloServer = srv;
  };

  const stopMockApolloHttp = async () => {
    const srv = apolloServer;
    apolloServer = null;
    if (!srv) return;
    try { srv.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch { resolve(); }
    });
  };

  // Reserve a free port first so RemoteHostAdapter knows the exact port before service start
  await startMockApolloHttp();
  const reservedPort = apolloPort;
  await stopMockApolloHttp();

  const fakeExe = path.join(tmpDir, "sunshine.exe");
  await fs.writeFile(fakeExe, "stub", "utf8");

  const adapter = new RemoteHostAdapter({
    workDir: path.join(tmpDir, "remote"),
    apolloExe: fakeExe,
    apolloApiUrl: `https://127.0.0.1:${reservedPort}`,
    apolloPorts: {
      https: reservedPort,
      http: reservedPort,
      web: reservedPort,
      rtsp: 48010,
      video_udp: 47998,
      control_udp: 47999,
      audio_udp: 48000,
    },
    apolloUsername: "catlink",
    apolloPassword: "secret",
    apolloServiceName: "ApolloService",
    preferWindowsService: true,
    loadManagedManifest: false,
    startupWaitMs: 5_000,
    serviceController: {
      async getCapabilities() {
        return { uac_service_installed: true, sudovda_installed: true };
      },
      async queryState() {
        return { installed: true, state: svcState };
      },
      async start() {
        svcStartCalls += 1;
        svcState = "START_PENDING";
        setTimeout(() => {
          void startMockApolloHttp().then(() => {
            svcState = "RUNNING";
          });
        }, 120);
        return true;
      },
      async stop() {
        svcStopCalls += 1;
        svcState = "STOP_PENDING";
        // Simulate real Windows service stop latency: port closes + transitions to STOPPED after 250ms
        setTimeout(() => {
          void stopMockApolloHttp().then(() => {
            svcState = "STOPPED";
          });
        }, 250);
        return true;
      },
    },
  });

  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: path.join(tmpDir, "gw"),
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: adapter,
    remoteConfig: {
      device_id: "dev_v173_svc",
      idle_shutdown_sec: 1,
      rate_limit_disabled: true,
      aerodesk_handoff_enabled: false,
    },
  });

  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // A. GET /api/v1/remote/devices exposes uac_service_installed & sudovda_installed!
    const devRes = await (await fetch(`${gateway.baseUrl}/api/v1/remote/devices?refresh=1`, { headers })).json();
    assert.equal(devRes.ok, true);
    const localDev = devRes.data.devices[0];
    assert.equal(localDev.device_id, "dev_v173_svc");
    assert.equal(localDev.uac_service_installed, true);
    assert.equal(localDev.sudovda_installed, true);
    assert.equal(localDev.apollo_running, false);

    // B. Bad PIN rejected BEFORE waking service (0 start calls)!
    const badPinRes = await fetch(`${gateway.baseUrl}/api/v1/remote/pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_v173_svc", pin: "12a", client_name: "CatLink-Desktop" }),
    });
    assert.equal(badPinRes.status, 400);
    assert.equal((await badPinRes.json()).error_code, "PIN_INVALID");
    assert.equal(svcStartCalls, 0, "Invalid PIN must not wake ApolloService");

    // C. Valid PIN auto-wakes ApolloService, submits /api/pin, returns { paired: true, auto_paired: true }
    const okPairRes = await fetch(`${gateway.baseUrl}/api/v1/remote/pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_v173_svc", pin: "4321", client_name: "CatLink-Desktop-Win" }),
    });
    assert.equal(okPairRes.status, 200);
    const okPairJson = await okPairRes.json();
    assert.equal(okPairJson.ok, true);
    assert.equal(okPairJson.data.device_id, "dev_v173_svc");
    assert.equal(okPairJson.data.paired, true);
    assert.equal(okPairJson.data.auto_paired, true);
    assert.equal(svcStartCalls, 1, "POST /remote/pair must wake Apollo via Windows Service");
    assert.deepEqual(receivedPins[0], { pin: "4321", name: "CatLink-Desktop-Win" });

    // C2. v1.7.4 P0 regression: newly paired 2nd CatLink client MUST be promoted from 50331648 -> 119480064
    //     while preserving all fields and NEVER touching non-CatLink clients!
    const desktopClient = mockClients.find((c) => c.name === "CatLink-Desktop-Win");
    const guestClient = mockClients.find((c) => c.name === "Other-Guest-Client");
    assert.equal(desktopClient.perm, 119480064, "CatLink-Desktop-Win must be auto-promoted to full perm");
    assert.equal(guestClient.perm, 50331648, "Non-CatLink guest client perm must remain untouched");
    assert.equal(clientUpdates.length, 1);
    assert.equal(clientUpdates[0].display_mode, "1920x1080x60");
    assert.equal(clientUpdates[0].allow_client_commands, true);
    assert.deepEqual(clientUpdates[0].do, [{ cmd: "echo hi", elevated: false }]);
    assert.deepEqual(clientUpdates[0].undo, [{ cmd: "echo bye", elevated: false }]);

    // C3. Idempotency: re-running ensureCatLinkClientsFullPerm() does NOT send redundant /api/clients/update,
    //     and an already-paired pre-existing CatLink-Desktop with 50331648 IS upgraded during /prepare!
    const noopPerm = await adapter.ensureCatLinkClientsFullPerm();
    assert.equal(noopPerm.upgraded, 0);
    assert.equal(clientUpdates.length, 1);
    desktopClient.perm = 50331648; // simulate pre-v1.7.4 paired client on training host
    const prepUpgradeRes = await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_v173_svc", client_name: "CatLink-Desktop-Win", display_mode: "primary" }),
    });
    assert.equal(prepUpgradeRes.status, 200);
    assert.equal(desktopClient.perm, 119480064, "Pre-paired CatLink client must be promoted during /prepare without re-pairing");
    assert.equal(clientUpdates.length, 2);
    const prepSessionId = (await prepUpgradeRes.json()).data.session_id;
    await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_v173_svc", session_id: prepSessionId }),
    });

    // D. Rejected PIN from Apollo returns ok:true with paired:false (never lies!)
    const rejPairRes = await fetch(`${gateway.baseUrl}/api/v1/remote/pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev_v173_svc", pin: "9999", client_name: "CatLink-Desktop-Win" }),
    });
    assert.equal(rejPairRes.status, 200);
    const rejPairJson = await rejPairRes.json();
    assert.equal(rejPairJson.ok, true);
    assert.equal(rejPairJson.data.paired, false);
    assert.equal(rejPairJson.data.auto_paired, false);

    // E. Idle reclaim after /pair stops ApolloService & confirms STOPPED + port closed (zero idle VRAM!)
    await waitUntil(() => svcStopCalls >= 1 && svcState === "STOPPED" && apolloServer === null, 4_000);
    const stAfter = await adapter.getApolloStatus();
    assert.equal(stAfter.running, false);

    // F. Direct stopApollo() confirms wait until STOP_PENDING -> STOPPED
    const wakeRes = await adapter.ensureApolloRunning();
    assert.equal(wakeRes.running, true);
    assert.equal(svcState, "RUNNING");
    const stopRes = await adapter.stopApollo();
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.via, "windows_service");
    assert.equal(stopRes.service_state, "STOPPED");
    assert.equal(svcState, "STOPPED");
    assert.equal((await adapter.getApolloStatus()).running, false);

    // G. Verify 5G RPC route allowlist includes POST /api/v1/remote/pair
    const { isAllowedRemoteRpcRoute } = await import("../src/catlink-rpc.mjs");
    assert.equal(isAllowedRemoteRpcRoute("POST", "/api/v1/remote/pair"), true);
    assert.equal(isAllowedRemoteRpcRoute("GET", "/api/v1/remote/pair"), false);

    // H. Review A P0 regression: STOP_PENDING during stopApollo() must NOT re-send sc stop and must wait to STOPPED
    const wake2 = await adapter.ensureApolloRunning();
    assert.equal(wake2.running, true);
    const stopCallsBefore = svcStopCalls;
    svcState = "STOP_PENDING";
    setTimeout(() => {
      void stopMockApolloHttp().then(() => {
        svcState = "STOPPED";
      });
    }, 150);
    const stopPendingRes = await adapter.stopApollo();
    assert.equal(stopPendingRes.stopped, true);
    assert.equal(stopPendingRes.via, "windows_service");
    assert.equal(stopPendingRes.service_state, "STOPPED");
    assert.equal(svcStopCalls, stopCallsBefore, "stopApollo() must wait directly on STOP_PENDING without redundant sc stop");

    // I. Review A P0 regression: ensureApolloRunning() encountering STOP_PENDING waits cleanly before calling sc start
    svcState = "STOP_PENDING";
    setTimeout(() => {
      svcState = "STOPPED";
    }, 150);
    const startsBefore = svcStartCalls;
    const wakeAfterStopPending = await adapter.ensureApolloRunning();
    assert.equal(wakeAfterStopPending.running, true);
    assert.equal(svcStartCalls, startsBefore + 1);
    await adapter.stopApollo();
    assert.equal(svcState, "STOPPED");

    // J. Review A P0 regression: handleSessionPrepare timeout (!apollo.running) must immediately reclaim launched ApolloService
    let leakStopCalls = 0;
    const leakyAdapter = {
      apolloPorts: adapter.apolloPorts,
      isApolloInstalled: () => true,
      getLanIps: () => ["198.51.100.10"],
      async getHostCapabilities() {
        return { hostname: "LEAK-TEST", os: "Windows", displays: [], gpus: [], gpu_encoders: [], uac_service_installed: true, sudovda_installed: false };
      },
      async getApolloStatus() {
        return { installed: true, running: false, http_ready: false, web_ready: false, ports: adapter.apolloPorts };
      },
      async ensureApolloRunning() {
        return { installed: true, running: false, http_ready: false, web_ready: false, launched: true, error_code: "APOLLO_START_TIMEOUT" };
      },
      async stopApollo() {
        leakStopCalls += 1;
        return { stopped: true, via: "windows_service", service_state: "STOPPED" };
      },
      async isClientPaired() { return false; },
      close() {},
    };
    const gwLeak = new LocalAppGateway({
      pool,
      authToken: AUTH_TOKEN,
      host: "127.0.0.1",
      port: 0,
      bundleWorkDir: path.join(tmpDir, "gw-leak"),
      ownerSyncEntity: CATLINK_OWNER_ENTITY,
      remoteHostAdapter: leakyAdapter,
      remoteConfig: { device_id: "dev_leak_check", idle_shutdown_sec: 120, rate_limit_disabled: true },
    });
    await gwLeak.start();
    try {
      const prepFail = await fetch(`${gwLeak.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev_leak_check", display_mode: "primary" }),
      });
      assert.equal(prepFail.status, 503);
      // Must reclaim immediately (0s), NOT wait 120s!
      await waitUntil(() => leakStopCalls >= 1, 1_500);
    } finally {
      await gwLeak.close().catch(() => {});
    }
  } finally {
    await gateway.close().catch(() => {});
    await stopMockApolloHttp().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
