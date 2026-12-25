import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  generateSelfSignedCert,
} from "../src/index.mjs";
import { CatLinkPeerSync } from "../src/gateway/peer-sync.mjs";
import { CatLinkMediaStore } from "../src/gateway/media-store.mjs";

const CLUSTER_SECRET = "crs_v1_test_v317_cross_city_secret_0123456789abcdef";
const AUTH_TOKEN = "cl_tok_v317_cross_city_0123456789abcdef";
const SAMPLE_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x0e, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x00, 0x34, 0x25, 0x9f,
]);
const SAMPLE_WEBP_V2 = Buffer.concat([SAMPLE_WEBP, Buffer.from("v2")]);

async function startTcpBlackholeServer() {
  const sockets = new Set();
  let attempts = 0;
  const server = net.createServer((sock) => {
    attempts += 1;
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    // Intentionally never respond -> simulates cross-city RFC1918 packet blackhole during TLS handshake
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    get attempts() {
      return attempts;
    },
    resetAttempts() {
      attempts = 0;
    },
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function startPinnedHttpsStatusServer(cert, statusCode = 500) {
  let requests = 0;
  const server = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (_req, res) => {
    requests += 1;
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error_code: "INTERNAL_ERR" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    get requests() {
      return requests;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function makeFakePool(dir) {
  const ring = new RelayRingStore({ dbPath: path.join(dir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_v317",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore: ring,
    subscribedEntities: ["P_owner", "L_catlink_rpc", "L_catlink_rpc:development"],
    autoRangeSync: false,
  });
  pool.getAuthenticatedNodeIds = () => ["aliyun-sh-1"];
  return { ring, pool };
}

test("v3.1.7 LAN unreachable negative cache: blackhole LAN IP triggers once then bypasses across all peer-sync paths, auto-recovers on cooldown/network change, and never poisons on HTTP 500", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v317-negcache-"));
  const blackhole = await startTcpBlackholeServer();
  const peerCert = generateSelfSignedCert("peer-lan-500");
  const status500Server = await startPinnedHttpsStatusServer(peerCert, 500);
  const { ring, pool } = makeFakePool(dir);
  const mediaStore = new CatLinkMediaStore({
    pool,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfers"),
    chatThumbsRoot: path.join(dir, "thumbs"),
    bundleCacheRoot: path.join(dir, "bundle-cache"),
    bundleWorkDir: path.join(dir, "bundles"),
  });

  let localLanIps = ["192.168.1.6"];
  const peerSync = new CatLinkPeerSync({
    pool,
    authToken: AUTH_TOKEN,
    mediaStore,
    lanTlsInfoProvider: () => ({ lan_ips: localLanIps, port: 19843, cert_sha256: peerCert.certSha256, is_loopback: true }),
    lanHandshakeTimeoutMs: 220,
    lanUnreachableCooldownMs: 650,
    wallpaperCacheTtlMs: 80,
    wallpaperEtagCacheTtlMs: 10_000,
  });

  t.after(async () => {
    peerSync.close();
    await pool.close({ closeRingStore: true }).catch(() => {});
    try { ring.close(); } catch {}
    await blackhole.close().catch(() => {});
    await status500Server.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const rpcCalls = [];
  peerSync.callPeerRpc = async (machineId, req) => {
    rpcCalls.push({ machineId, path: req.path, query: req.query ?? {} });
    if (req.path === "/api/v1/remote/devices" && req.query?.refresh === "1") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            updated_at_ms: Date.now(),
            devices: [
              {
                device_id: "dev_training",
                machine_id: "training",
                apollo_running: true,
                active_session_count: 1,
                wallpaper_etag: "wp_etag_v1",
                wallpaper_mime: "image/webp",
                wallpaper_bytes: SAMPLE_WEBP.length,
              },
            ],
          },
        },
      };
    }
    if (req.path === "/api/v1/remote/devices" && req.query?.include_wallpaper_b64 === "1") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            devices: [
              {
                device_id: "dev_training",
                machine_id: "training",
                wallpaper_etag: "wp_etag_v1",
                wallpaper_mime: "image/webp",
                wallpaper_thumb_b64: SAMPLE_WEBP.toString("base64"),
              },
            ],
          },
        },
      };
    }
    if (req.path === "/api/v1/directory") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            sections: {
              conversations: [{ entity_id: "conv:training:ag:1", machine_id: "training", title: "训练机测试对话", online: true }],
              boards: [],
            },
          },
        },
      };
    }
    if (req.path.endsWith("/export-bundle")) {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            mode: "inline",
            mime_type: "image/webp",
            data_b64: SAMPLE_WEBP.toString("base64"),
          },
        },
      };
    }
    return { status: 404, body: { ok: false } };
  };

  peerSync.ingestDevicePresence(
    {
      device_id: "dev_training",
      machine_id: "training",
      peer_id: "P_training_catlink_bridge",
      lan_ips: ["127.0.0.1"],
      lan_tls_port: blackhole.port,
      lan_cert_sha256: peerCert.certSha256,
      wallpaper_etag: "wp_etag_v1",
      wallpaper_mime: "image/webp",
      updated_at_ms: Date.now(),
    },
    { fromPeer: "P_training_catlink_bridge", fromMachine: "training" }
  );

  // 1. Ingesting a new peer triggers background reconcileFromPeer (which probes LAN once and warms negative cache);
  //    wait briefly for initial probe or run first refresh so the blackhole endpoint is deterministically negative-cached.
  const refreshed1 = await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  assert.equal(refreshed1, 1);
  // Wait for any concurrent initial reconcileFromPeer LAN probe triggered by ingestDevicePresence to settle
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(blackhole.attempts >= 1, "initial cold probe must attempt LAN at least once");
  assert.equal(peerSync.getLanReachabilityDiagnostics().unreachable.length, 1);
  assert.equal(peerSync.getRemotePeer("training")?.apollo_running, true);
  const attemptsAfterColdProbe = blackhole.attempts;

  // 2. Subsequent calls across ALL peer-sync paths must skip blackhole LAN (0 extra TCP attempts) and finish fast via cloud RPC
  const tFastStart = Date.now();
  const refreshed2 = await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  const wp = await peerSync.fetchRemoteDeviceWallpaper("dev_training");
  const dirSnap = await peerSync.refreshPeerDirectory("training", { force: true });
  const thumb = await peerSync.ensureRemoteTransferFile("f_v317_thumb_1", {
    variant: "thumb",
    sourceMachineHint: "training",
  });
  const fastElapsedMs = Date.now() - tFastStart;

  assert.equal(refreshed2, 1);
  assert.ok(wp?.buf?.equals(SAMPLE_WEBP));
  assert.equal(dirSnap?.conversations?.length, 1);
  assert.ok(thumb?.filePath);
  assert.equal(
    blackhole.attempts,
    attemptsAfterColdProbe,
    "all 4 calls during cooldown must bypass blackhole LAN completely"
  );
  assert.ok(fastElapsedMs < 250, `bypassed cross-city calls should finish quickly, got ${fastElapsedMs}ms`);

  // 3. Cooldown expiry naturally allows re-probing LAN
  await new Promise((r) => setTimeout(r, 720));
  await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  assert.equal(blackhole.attempts, attemptsAfterColdProbe + 1, "expired cooldown must allow re-probing LAN");
  assert.equal(peerSync.getLanReachabilityDiagnostics().unreachable.length, 1);

  // 4. Local network IP change (e.g. moving laptop back onto same Wi-Fi) clears negative cache immediately
  localLanIps = ["192.168.2.10"];
  await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  assert.equal(
    blackhole.attempts,
    attemptsAfterColdProbe + 2,
    "local LAN IP change must immediately invalidate stale negative cache"
  );

  // 5. Remote peer presence with new port clears negative cache; HTTP 500 from reachable TLS peer must NOT poison negative cache
  peerSync.ingestDevicePresence(
    {
      device_id: "dev_training",
      machine_id: "training",
      peer_id: "P_training_catlink_bridge",
      lan_ips: ["127.0.0.1"],
      lan_tls_port: status500Server.port,
      lan_cert_sha256: peerCert.certSha256,
      wallpaper_etag: "wp_etag_v1",
      wallpaper_mime: "image/webp",
      updated_at_ms: Date.now() + 100,
    },
    { fromPeer: "P_training_catlink_bridge", fromMachine: "training" }
  );
  assert.equal(peerSync.getLanReachabilityDiagnostics().unreachable.length, 0);
  await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  assert.equal(status500Server.requests, 1, "reachable TLS peer must be probed via LAN");
  assert.equal(
    peerSync.getLanReachabilityDiagnostics().unreachable.length,
    0,
    "HTTP 500 on reachable LAN TLS peer must never write unreachable negative cache"
  );
  assert.equal(peerSync.getLanReachabilityDiagnostics().preferred_lan_ips.training, "127.0.0.1");
});

test("v3.1.7 wallpaper cache: single-flight deduplication, extended ETag-validated TTL, instant invalidation on refresh ETag change, and short fallback TTL without ETag", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v317-wpcache-"));
  const { ring, pool } = makeFakePool(dir);
  const mediaStore = new CatLinkMediaStore({
    pool,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfers"),
    chatThumbsRoot: path.join(dir, "thumbs"),
    bundleCacheRoot: path.join(dir, "bundle-cache"),
    bundleWorkDir: path.join(dir, "bundles"),
  });
  const peerSync = new CatLinkPeerSync({
    pool,
    authToken: AUTH_TOKEN,
    mediaStore,
    wallpaperCacheTtlMs: 80,
    wallpaperEtagCacheTtlMs: 10_000,
  });

  t.after(async () => {
    peerSync.close();
    await pool.close({ closeRingStore: true }).catch(() => {});
    try { ring.close(); } catch {}
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  let currentEtag = "etag_v1";
  let currentBuf = SAMPLE_WEBP;
  let wpRpcCount = 0;

  peerSync.callPeerRpc = async (_machineId, req) => {
    if (req.path === "/api/v1/remote/devices" && req.query?.include_wallpaper_b64 === "1") {
      wpRpcCount += 1;
      await new Promise((r) => setTimeout(r, 60));
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            devices: [
              {
                device_id: "dev_training",
                machine_id: "training",
                wallpaper_etag: currentEtag,
                wallpaper_mime: "image/webp",
                wallpaper_thumb_b64: currentBuf.toString("base64"),
              },
            ],
          },
        },
      };
    }
    if (req.path === "/api/v1/remote/devices" && req.query?.refresh === "1") {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            updated_at_ms: Date.now() + 500,
            devices: [
              {
                device_id: "dev_training",
                machine_id: "training",
                wallpaper_etag: currentEtag,
                wallpaper_mime: "image/webp",
                wallpaper_bytes: currentBuf.length,
              },
            ],
          },
        },
      };
    }
    return { status: 404, body: { ok: false } };
  };

  peerSync.ingestDevicePresence(
    {
      device_id: "dev_training",
      machine_id: "training",
      peer_id: "P_training_catlink_bridge",
      lan_ips: [],
      wallpaper_etag: "etag_v1",
      wallpaper_mime: "image/webp",
      updated_at_ms: Date.now(),
    },
    { fromPeer: "P_training_catlink_bridge", fromMachine: "training" }
  );

  // 1. 3 concurrent wallpaper requests coalesce into 1 RPC (single-flight)
  const [w1, w2, w3] = await Promise.all([
    peerSync.fetchRemoteDeviceWallpaper("dev_training"),
    peerSync.fetchRemoteDeviceWallpaper("dev_training"),
    peerSync.fetchRemoteDeviceWallpaper("dev_training"),
  ]);
  assert.equal(wpRpcCount, 1);
  assert.ok(w1?.buf?.equals(SAMPLE_WEBP));
  assert.ok(w2?.buf?.equals(SAMPLE_WEBP));
  assert.ok(w3?.buf?.equals(SAMPLE_WEBP));

  // 2. Past short no-ETag TTL (80ms), ETag-validated cache still hits with 0 RPC
  await new Promise((r) => setTimeout(r, 120));
  const wCached = await peerSync.fetchRemoteDeviceWallpaper("dev_training");
  assert.equal(wpRpcCount, 1, "ETag-validated wallpaper cache must remain warm past short TTL");
  assert.ok(wCached?.buf?.equals(SAMPLE_WEBP));

  // 3. Remote refresh reporting a new wallpaper_etag immediately invalidates cache
  currentEtag = "etag_v2";
  currentBuf = SAMPLE_WEBP_V2;
  await peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_000 });
  const wUpdated = await peerSync.fetchRemoteDeviceWallpaper("dev_training");
  assert.equal(wpRpcCount, 2, "new wallpaper_etag must trigger fresh fetch");
  assert.equal(wUpdated?.etag, "etag_v2");
  assert.ok(wUpdated?.buf?.equals(SAMPLE_WEBP_V2));

  // 4. Without peer wallpaper_etag, short fallback TTL (80ms) still expires conservatively
  peerSync.patchRemoteDeviceState("training", { wallpaper_etag: null });
  await peerSync.fetchRemoteDeviceWallpaper("dev_training");
  assert.equal(wpRpcCount, 3);
  await new Promise((r) => setTimeout(r, 120));
  await peerSync.fetchRemoteDeviceWallpaper("dev_training");
  assert.equal(wpRpcCount, 4, "without peer wallpaper_etag, short fallback TTL must expire");
});

test("v3.1.7 handleGetDevices inline wallpaper short budget: slow remote wallpaper degrades without blocking device list, background single-flight warms cache, and bootstrap reports 3.1.10", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v317-devices-"));
  const { ring, pool } = makeFakePool(dir);

  const fakeHostAdapter = {
    getHostCapabilities: async () => ({
      hostname: "DEV-TEST-BOX",
      os: "Windows",
      gpus: [],
      gpu_encoders: [],
      displays: [],
      uac_service_installed: false,
      sudovda_installed: false,
    }),
    getApolloStatus: async () => ({ installed: true, running: false, ports: null }),
    getWallpaperThumbnail: async () => null,
    getLanIps: () => ["192.168.1.6"],
    isApolloInstalled: () => true,
    close: () => {},
  };

  const gw = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    host: "127.0.0.1",
    port: 0,
    uploadRoot: path.join(dir, "uploads"),
    transferRoot: path.join(dir, "transfers"),
    chatThumbsRoot: path.join(dir, "thumbs"),
    bundleWorkDir: path.join(dir, "bundles"),
    remoteHostAdapter: fakeHostAdapter,
    remoteConfig: {
      device_id: "dev_development",
      display_name: "开发机",
      inline_remote_wallpaper_budget_ms: 150,
      rate_limit_disabled: true,
    },
  });

  t.after(async () => {
    await gw.close().catch(() => {});
    await pool.close({ closeRingStore: true }).catch(() => {});
    try { ring.close(); } catch {}
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  await gw.start();
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };

  // Check bootstrap version 3.1.10 with 24 capabilities
  const bootRes = await (await fetch(`${gw.baseUrl}/api/v1/bootstrap`, { headers })).json();
  assert.equal(bootRes.ok, true);
  assert.equal(bootRes.data.bridge_version, "3.1.10");
  assert.equal(Object.keys(bootRes.data.capabilities).length, 24);

  const peerSync = gw.peerSync;
  peerSync.ingestDevicePresence(
    {
      device_id: "dev_training",
      machine_id: "training",
      peer_id: "P_training_catlink_bridge",
      display_name: "训练机",
      lan_ips: [],
      remote_ready: true,
      wallpaper_etag: "slow_wp_etag",
      wallpaper_mime: "image/webp",
      wallpaper_bytes: SAMPLE_WEBP.length,
      updated_at_ms: Date.now(),
    },
    { fromPeer: "P_training_catlink_bridge", fromMachine: "training" }
  );

  let slowWpRpcCalls = 0;
  peerSync.callPeerRpc = async (_machineId, req) => {
    if (req.path === "/api/v1/remote/devices" && req.query?.include_wallpaper_b64 === "1") {
      slowWpRpcCalls += 1;
      await new Promise((r) => setTimeout(r, 450));
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            devices: [
              {
                device_id: "dev_training",
                machine_id: "training",
                wallpaper_etag: "slow_wp_etag",
                wallpaper_mime: "image/webp",
                wallpaper_thumb_b64: SAMPLE_WEBP.toString("base64"),
              },
            ],
          },
        },
      };
    }
    return { status: 404, body: { ok: false } };
  };

  // 1. Cold inline wallpaper request must hit 150ms short budget and return full device list without waiting 450ms
  const t0 = Date.now();
  const r1 = await fetch(`${gw.baseUrl}/api/v1/remote/devices?include_wallpaper_b64=1`, { headers });
  const elapsed1 = Date.now() - t0;
  const j1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(j1.ok, true);
  assert.equal(j1.data.devices.length, 2, "must return both local and remote devices promptly");
  const remote1 = j1.data.devices.find((d) => d.device_id === "dev_training");
  assert.ok(remote1);
  assert.equal(remote1.online, true);
  assert.equal(remote1.wallpaper_etag, "slow_wp_etag");
  assert.equal(remote1.wallpaper_url, "/api/v1/remote/devices/dev_training/wallpaper");
  assert.equal(remote1.wallpaper_thumb_b64, undefined, "timed-out inline wallpaper must degrade cleanly");
  assert.ok(elapsed1 < 360, `short budget must bound list latency (<360ms), got ${elapsed1}ms`);

  // 2. Let background single-flight finish warming cache, then verify 0ms cache hit for both /wallpaper and ?include_wallpaper_b64=1
  await new Promise((r) => setTimeout(r, 420));
  const t1 = Date.now();
  const wpHttpRes = await fetch(`${gw.baseUrl}/api/v1/remote/devices/dev_training/wallpaper`, { headers });
  const wpBytes = Buffer.from(await wpHttpRes.arrayBuffer());
  const r2 = await fetch(`${gw.baseUrl}/api/v1/remote/devices?include_wallpaper_b64=1`, { headers });
  const j2 = await r2.json();
  const elapsed2 = Date.now() - t1;

  assert.equal(wpHttpRes.status, 200);
  assert.ok(wpBytes.equals(SAMPLE_WEBP));
  const remote2 = j2.data.devices.find((d) => d.device_id === "dev_training");
  assert.equal(remote2.wallpaper_thumb_b64, SAMPLE_WEBP.toString("base64"));
  assert.equal(slowWpRpcCalls, 1, "background single-flight should warm cache without issuing a second RPC");
  assert.ok(elapsed2 < 150, `warm cache requests should be sub-150ms, got ${elapsed2}ms`);
});
