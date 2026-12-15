import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  BUNDLE_UPLOAD_CHUNK_BYTES,
  CloudNodeConnection,
  CloudRelayPool,
  CloudRelayTransport,
  LanDirectMesh,
  computeDynamicBundleTimeoutMs,
  discoverLocalLanAddresses,
  extractPureDataBundle,
  generateSelfSignedCert,
  isPrivateLanIpv4,
  isSafeLanBundleId,
  packPureDataBundle,
} from "../src/index.mjs";
import {
  FRAME_TYPES,
  PROTOCOL_VERSION,
  WIRE_PREFACE,
  WireFrameDecoder,
  decodeHybridFramePayload,
  decodeJsonFramePayload,
  encodeHybridFrame,
  encodeJsonFrame,
} from "../src/protocol.mjs";
import { computeAuthHmac, sha256Hex, signClusterManifest } from "../src/crypto.mjs";

const CLUSTER_SECRET = "crs_v1_test_lan_bandwidth_secret_0123456789abcdef";

function makeComputeAuthMac(secret) {
  return (domain, msg) => crypto.createHmac("sha256", secret).update(`${domain}|${msg}`, "utf8").digest("hex");
}

async function waitFor(predicate, timeoutMs = 6_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function startMockCloudNode({
  nodeId = "mock-cloud-1",
  secret = CLUSTER_SECRET,
  cert = null,
  stallOnChunkCount = null,
  rejectAuth = false,
  recordUploads = null,
  requiredSni = null,
} = {}) {
  const effectiveCert = cert ?? generateSelfSignedCert(nodeId);
  const bundles = new Map();
  const clients = new Set();
  const state = { dropPings: false, dropEnvelopes: false };
  let seq = 0;

  const server = tls.createServer({ key: effectiveCert.keyPem, cert: effectiveCert.certPem, minVersion: "TLSv1.3" }, (sock) => {
    const decoder = new WireFrameDecoder();
    let prefaceSeen = false;
    let prefaceBuf = Buffer.alloc(0);
    const challenge = crypto.randomBytes(16).toString("hex");
    const clientState = { sock, peerId: null, subscribed: new Set(), uploads: new Map(), chunksSeen: 0 };
    clients.add(clientState);

    sock.on("data", (chunk) => {
      let body = chunk;
      if (!prefaceSeen) {
        prefaceBuf = Buffer.concat([prefaceBuf, chunk]);
        if (prefaceBuf.length < WIRE_PREFACE.length) return;
        prefaceSeen = true;
        body = prefaceBuf.subarray(WIRE_PREFACE.length);
        prefaceBuf = Buffer.alloc(0);
        if (requiredSni && sock.servername !== requiredSni) {
          sock.destroy();
          return;
        }
        sock.write(encodeJsonFrame(FRAME_TYPES.SERVER_HELLO, {
          protocol: PROTOCOL_VERSION,
          node_id: nodeId,
          node_state: "ACTIVE",
          epoch: 1,
          challenge,
        }));
        if (body.length === 0) return;
      }

      let frames;
      try {
        frames = decoder.push(body);
      } catch {
        sock.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.frameType === FRAME_TYPES.CLIENT_AUTH) {
          if (rejectAuth) {
            sock.write(encodeJsonFrame(FRAME_TYPES.AUTH_OK, { ok: false, node_id: nodeId }));
            sock.destroy();
            return;
          }
          const auth = decodeJsonFramePayload(frame.payload);
          const expected = computeAuthHmac(secret, {
            challenge,
            peer_id: auth.peer_id,
            machine_id: auth.machine_id,
            role: auth.role,
            timestamp_ms: auth.timestamp_ms,
          });
          if (auth.hmac !== expected) {
            sock.destroy();
            return;
          }
          clientState.peerId = auth.peer_id;
          for (const e of auth.subscribed_entities ?? []) clientState.subscribed.add(e);
          sock.write(encodeJsonFrame(FRAME_TYPES.AUTH_OK, {
            ok: true,
            node_id: nodeId,
            node_state: "ACTIVE",
            epoch: 1,
          }));
        } else if (frame.frameType === FRAME_TYPES.PING) {
          if (state.dropPings) continue;
          const p = decodeJsonFramePayload(frame.payload);
          sock.write(encodeJsonFrame(FRAME_TYPES.PONG, {
            seq: p.seq,
            client_ts_ms: p.client_ts_ms,
            server_ts_ms: Date.now(),
            node_state: "ACTIVE",
            free_bytes: 2 * 1024 * 1024 * 1024,
          }));
        } else if (frame.frameType === FRAME_TYPES.RELAY_ENVELOPE) {
          const env = decodeJsonFramePayload(frame.payload);
          seq += 1;
          env.server_seq = seq;
          sock.write(encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
            req_id: env.req_id,
            msg_id: env.msg_id,
            status: "STORED",
            server_seq: seq,
          }));
          if (!state.dropEnvelopes) {
            for (const peer of clients) {
              if (peer.subscribed.has(env.target_entity)) {
                peer.sock.write(encodeJsonFrame(FRAME_TYPES.RELAY_ENVELOPE, env));
              }
            }
          }
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_UPLOAD_INIT) {
          const init = decodeJsonFramePayload(frame.payload);
          clientState.uploads.set(init.bundle_id, {
            chunks: [],
            totalBytes: init.total_bytes,
            sha256: init.bundle_sha256,
          });
          sock.write(encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
            req_id: init.req_id,
            bundle_id: init.bundle_id,
            status: "READY_TO_STREAM",
          }));
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_CHUNK) {
          const { header, data } = decodeHybridFramePayload(frame.payload);
          clientState.chunksSeen += 1;
          if (stallOnChunkCount !== null && clientState.chunksSeen >= stallOnChunkCount) {
            sock.pause();
            return;
          }
          const up = clientState.uploads.get(header.bundle_id);
          if (up) up.chunks.push(Buffer.from(data));
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_COMPLETE) {
          const fin = decodeJsonFramePayload(frame.payload);
          const up = clientState.uploads.get(fin.bundle_id);
          const full = up ? Buffer.concat(up.chunks) : Buffer.alloc(0);
          bundles.set(fin.bundle_id, full);
          if (recordUploads) recordUploads.push({ nodeId, bundleId: fin.bundle_id, bytes: full.length });
          sock.write(encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
            req_id: fin.req_id,
            bundle_id: fin.bundle_id,
            status: "STORED",
            total_bytes: full.length,
            bundle_sha256: sha256Hex(full),
          }));
        } else if (frame.frameType === FRAME_TYPES.BUNDLE_DOWNLOAD_REQ) {
          const dl = decodeJsonFramePayload(frame.payload);
          const data = bundles.get(dl.bundle_id) ?? Buffer.alloc(0);
          const hdr = { req_id: dl.req_id, bundle_id: dl.bundle_id, offset: 0, total_bytes: data.length, eof: true };
          sock.write(encodeHybridFrame(FRAME_TYPES.BUNDLE_DOWNLOAD_RES, hdr, data));
        }
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => clients.delete(clientState));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    nodeId,
    host: "127.0.0.1",
    port,
    cert: effectiveCert,
    certSha256: effectiveCert.certSha256,
    bundles,
    setDropPings(flag) {
      state.dropPings = Boolean(flag);
    },
    setDropEnvelopes(flag) {
      state.dropEnvelopes = Boolean(flag);
    },
    async close() {
      for (const c of clients) {
        try { c.sock.destroy(); } catch {}
      }
      await new Promise((r) => server.close(() => r()));
    },
  };
}

test("Pure-Node cert, private IP & safe bundleId guards, WireFrameDecoder remainder, and dynamic timeout scaling", () => {
  const cert = generateSelfSignedCert("unit-test");
  assert.match(cert.certSha256, /^[a-f0-9]{64}$/);
  assert.ok(cert.certPem.includes("BEGIN CERTIFICATE"));
  assert.ok(cert.keyPem.includes("BEGIN PRIVATE KEY"));

  // RFC1918 & Fake-IP / RFC5737 guards
  assert.equal(isPrivateLanIpv4("192.168.50.10"), true);
  assert.equal(isPrivateLanIpv4("10.0.1.5"), true);
  assert.equal(isPrivateLanIpv4("172.16.0.1"), true);
  assert.equal(isPrivateLanIpv4("198.18.0.2"), false);
  assert.equal(isPrivateLanIpv4("169.254.1.1"), false);
  assert.equal(isPrivateLanIpv4("100.64.0.1"), false);
  assert.equal(isPrivateLanIpv4("203.0.113.10"), false);
  assert.equal(isPrivateLanIpv4("127.0.0.1", { allowLoopback: false }), false);
  assert.equal(isPrivateLanIpv4("127.0.0.1", { allowLoopback: true }), true);

  // Safe bundle ID guards (reject traversal & Windows reserved device names)
  assert.equal(isSafeLanBundleId("bnd_crly_0123abcd"), true);
  assert.equal(isSafeLanBundleId("."), false);
  assert.equal(isSafeLanBundleId(".."), false);
  assert.equal(isSafeLanBundleId("bad."), false);
  assert.equal(isSafeLanBundleId("CON"), false);
  assert.equal(isSafeLanBundleId("nul.bin"), false);
  assert.equal(isSafeLanBundleId("../escape"), false);

  // WireFrameDecoder maxPayloadBytes + drainRemainder
  const dec = new WireFrameDecoder(512);
  const f1 = encodeJsonFrame(0x41, { ok: 1 });
  const f2 = encodeJsonFrame(0x42, { ok: 2 });
  const sticky = Buffer.concat([f1, f2.subarray(0, 4)]);
  const out = dec.push(sticky);
  assert.equal(out.length, 1);
  const rem = dec.drainRemainder();
  assert.ok(rem.equals(f2.subarray(0, 4)));
  assert.equal(dec.bufferedBytes, 0);
  const dec2 = new WireFrameDecoder(512);
  assert.equal(dec2.push(Buffer.concat([rem, f2.subarray(4)])).length, 1);
  assert.throws(() => dec2.push(encodeJsonFrame(0x41, { pad: "x".repeat(600) })), /too large/i);

  const localAddrs = discoverLocalLanAddresses();
  for (const ip of localAddrs) {
    assert.equal(isPrivateLanIpv4(ip, { allowLoopback: false }), true);
  }

  assert.equal(computeDynamicBundleTimeoutMs(0), 60_000);
  assert.ok(computeDynamicBundleTimeoutMs(44 * 1024 * 1024) >= 250_000);
  assert.ok(computeDynamicBundleTimeoutMs(64 * 1024 * 1024) >= 350_000);
  assert.equal(computeDynamicBundleTimeoutMs(512 * 1024 * 1024), 900_000);
});

test("Smart 64 KiB compressibility probe compresses repetitive unknown binaries, skips incompressible data, and validates compress option", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cr-smart-comp-"));
  try {
    const compressiblePath = path.join(tmpDir, "dump.sqlite");
    const incompressiblePath = path.join(tmpDir, "archive.part01");
    const repeatBuf = Buffer.from("CATRELAY_SQLITE_PAGE_HEADER_0000111122223333".repeat(6000), "utf8");
    const randomBuf = crypto.randomBytes(256 * 1024);
    await fs.writeFile(compressiblePath, repeatBuf);
    await fs.writeFile(incompressiblePath, randomBuf);

    // Invalid compress option must reject cleanly (even for unknown extension)
    await assert.rejects(
      () => packPureDataBundle({ workDir: tmpDir, files: [{ name: "dump.sqlite", filePath: compressiblePath }], compress: "bogus" }),
      (err) => err?.code === "RELAY_BUNDLE_COMPRESSION_INVALID"
    );

    const packed = await packPureDataBundle({
      workDir: tmpDir,
      files: [
        { name: "dump.sqlite", filePath: compressiblePath },
        { name: "archive.part01", filePath: incompressiblePath },
      ],
      compress: true,
    });

    const sqliteEntry = packed.entries.find((e) => e.name === "dump.sqlite");
    const partEntry = packed.entries.find((e) => e.name === "archive.part01");
    assert.equal(sqliteEntry.compression, "deflate");
    assert.ok(sqliteEntry.stored_bytes < sqliteEntry.raw_bytes * 0.15);
    assert.equal(partEntry.compression, "none");
    assert.equal(partEntry.stored_bytes, partEntry.raw_bytes);

    const outDir = path.join(tmpDir, "out");
    const extracted = await extractPureDataBundle({
      bundlePath: packed.bundlePath,
      outDir,
      expected: { sha256: packed.bundleSha256, bytes: packed.totalBytes },
    });
    assert.equal(extracted.files.length, 2);
    assert.ok((await fs.readFile(path.join(outDir, "dump.sqlite"))).equals(repeatBuf));
    assert.ok((await fs.readFile(path.join(outDir, "archive.part01"))).equals(randomBuf));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Symmetric full-duplex LanDirectMesh: bidirectional pushes, eviction protection, LRU eviction, stale replay rejection, reconnect replacement, and security rejection", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cr-lan-mesh-"));
  const mac = makeComputeAuthMac(CLUSTER_SECRET);
  const devCacheDir = path.join(tmpDir, "dev-cache");
  const devMesh = new LanDirectMesh({
    localMachineId: "development",
    allowedPeers: ["training"],
    computeAuthMac: mac,
    stagingDir: devCacheDir,
    listenHost: "127.0.0.1",
    listenPort: 0,
    explicitAddresses: ["127.0.0.1"],
    allowLoopback: true,
    maxCacheBytes: 4 * 1024 * 1024,
    evictProtectMs: 60_000, // Protect recent unconsumed entries!
  });
  const trainMesh = new LanDirectMesh({
    localMachineId: "training",
    allowedPeers: ["development"],
    computeAuthMac: mac,
    stagingDir: path.join(tmpDir, "train-cache"),
    listenHost: "127.0.0.1",
    listenPort: 0,
    explicitAddresses: ["127.0.0.1"],
    allowLoopback: true,
    maxCacheBytes: 16 * 1024 * 1024,
    evictProtectMs: 0,
  });

  try {
    await devMesh.start();
    const trainAnn = await trainMesh.start();

    // Only Dev learns Training's address and dials outbound (simulating one-way Public firewall).
    assert.equal(devMesh.updatePeerAnnouncement(trainAnn, { autoDial: true }), true);
    // Stale announcement with older ts_ms MUST be rejected!
    assert.equal(devMesh.updatePeerAnnouncement({ ...trainAnn, port: 1, ts_ms: trainAnn.ts_ms - 10_000 }, { autoDial: false }), false);
    await waitFor(() => devMesh.hasActiveSession("training") && trainMesh.hasActiveSession("development"));

    // 1. Dev -> Training 3 MiB push
    const f1Path = path.join(tmpDir, "dev_to_train_3m.bin");
    const f1Buf = crypto.randomBytes(3 * 1024 * 1024);
    await fs.writeFile(f1Path, f1Buf);
    const f1Sha = sha256Hex(f1Buf);
    const r1 = await devMesh.pushBundleFile({
      targetMachine: "training",
      bundleId: "bnd_d2t_1",
      bundlePath: f1Path,
      bundleSha256: f1Sha,
      totalBytes: f1Buf.length,
    });
    assert.equal(r1.status, "STORED");
    assert.equal(r1.transport, "lan_direct");
    const consumed1 = await trainMesh.consumeStoredBundle("bnd_d2t_1", f1Sha, path.join(tmpDir, "got1.bin"));
    assert.equal(consumed1?.sha256, f1Sha);

    // 2. Training -> Dev 3 MiB push over SAME reverse full-duplex socket!
    const f2Path = path.join(tmpDir, "train_to_dev_3m.bin");
    const f2Buf = crypto.randomBytes(3 * 1024 * 1024);
    await fs.writeFile(f2Path, f2Buf);
    const f2Sha = sha256Hex(f2Buf);
    const r2 = await trainMesh.pushBundleFile({
      targetMachine: "development",
      bundleId: "bnd_t2d_1",
      bundlePath: f2Path,
      bundleSha256: f2Sha,
      totalBytes: f2Buf.length,
    });
    assert.equal(r2.status, "STORED");

    // 3. Eviction protection: pushing 2.5 MiB while recent unconsumed 3 MiB fills 4 MiB cap MUST fail with LAN_CACHE_QUOTA_EXCEEDED (preserving bnd_t2d_1!)
    const f3Path = path.join(tmpDir, "train_to_dev_2_5m.bin");
    const f3Buf = crypto.randomBytes(Math.floor(2.5 * 1024 * 1024));
    await fs.writeFile(f3Path, f3Buf);
    const f3Sha = sha256Hex(f3Buf);
    await assert.rejects(
      () => trainMesh.pushBundleFile({
        targetMachine: "development",
        bundleId: "bnd_t2d_2",
        bundlePath: f3Path,
        bundleSha256: f3Sha,
        totalBytes: f3Buf.length,
      }),
      (err) => err?.code === "LAN_CACHE_QUOTA_EXCEEDED"
    );
    assert.equal(devMesh.getDiagnostics().cache_entries, 1);
    assert.equal(devMesh.getDiagnostics().reserved_bytes, 0);

    // 4. Verify zero leftover .part files and corrupted SHA-256 rejection on push
    await assert.rejects(
      () => devMesh.pushBundleFile({
        targetMachine: "training",
        bundleId: "bnd_bad_sha",
        bundlePath: f1Path,
        bundleSha256: "b".repeat(64),
        totalBytes: f1Buf.length,
      }),
      (err) => err?.code === "LAN_HASH_MISMATCH"
    );
    const trainFiles = await fs.readdir(path.join(tmpDir, "train-cache"));
    assert.equal(trainFiles.filter((n) => n.endsWith(".part")).length, 0);

    // 5. Same-direction reconnect replacement (B-P0-2): second Dev instance dials Training while first Dev session is still open;
    //    Training MUST accept the new same-direction session instead of kicking it dead!
    const devMesh2 = new LanDirectMesh({
      localMachineId: "development",
      allowedPeers: ["training"],
      computeAuthMac: mac,
      stagingDir: path.join(tmpDir, "dev2-cache"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
    });
    try {
      await devMesh2.start();
      devMesh2.updatePeerAnnouncement(trainAnn, { autoDial: true });
      await waitFor(() => devMesh2.hasActiveSession("training"));
      const rReconn = await devMesh2.pushBundleFile({
        targetMachine: "training",
        bundleId: "bnd_reconn_ok",
        bundlePath: f3Path,
        bundleSha256: f3Sha,
        totalBytes: f3Buf.length,
      });
      assert.equal(rReconn.status, "STORED");
    } finally {
      await devMesh2.close();
    }

    // 6. Adversarial bad-case RED tests: forged cert pin & wrong cluster secret
    const rogueCertMesh = new LanDirectMesh({
      localMachineId: "development",
      allowedPeers: ["training"],
      computeAuthMac: mac,
      stagingDir: path.join(tmpDir, "rogue1"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
    });
    try {
      await rogueCertMesh.start();
      rogueCertMesh.updatePeerAnnouncement({ ...trainAnn, cert_sha256: "f".repeat(64) }, { autoDial: false });
      await assert.rejects(
        () => rogueCertMesh.pushBundleFile({
          targetMachine: "training",
          bundleId: "bnd_bad_cert",
          bundlePath: f1Path,
          bundleSha256: f1Sha,
          totalBytes: f1Buf.length,
        }),
        (err) => err?.code === "LAN_UNREACHABLE" && /LAN_CERT_PIN_MISMATCH/.test(err.message)
      );
      assert.ok(rogueCertMesh.getDiagnostics().stats.auth_rejections >= 1);
    } finally {
      await rogueCertMesh.close();
    }

    const wrongSecretMesh = new LanDirectMesh({
      localMachineId: "development",
      allowedPeers: ["training"],
      computeAuthMac: makeComputeAuthMac("crs_v1_wrong_secret_999999"),
      stagingDir: path.join(tmpDir, "rogue2"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      handshakeTimeoutMs: 1_000,
    });
    try {
      await wrongSecretMesh.start();
      const prevRej = trainMesh.getDiagnostics().stats.auth_rejections;
      wrongSecretMesh.updatePeerAnnouncement(trainAnn, { autoDial: false });
      await assert.rejects(
        () => wrongSecretMesh.pushBundleFile({
          targetMachine: "training",
          bundleId: "bnd_bad_hmac",
          bundlePath: f1Path,
          bundleSha256: f1Sha,
          totalBytes: f1Buf.length,
        }),
        (err) => err?.code === "LAN_UNREACHABLE"
      );
      await waitFor(() => trainMesh.getDiagnostics().stats.auth_rejections > prevRej);
    } finally {
      await wrongSecretMesh.close();
    }

    // 7. Persistence across close(): bnd_t2d_1 still exists on disk and reloads after restart!
    await devMesh.close();
    const devMeshReload = new LanDirectMesh({
      localMachineId: "development",
      allowedPeers: ["training"],
      computeAuthMac: mac,
      stagingDir: devCacheDir,
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      maxCacheBytes: 4 * 1024 * 1024,
      evictProtectMs: 0,
    });
    try {
      await devMeshReload.start();
      assert.equal(devMeshReload.getDiagnostics().cache_entries, 1);
      const gotReload = await devMeshReload.consumeStoredBundle("bnd_t2d_1", f2Sha, path.join(tmpDir, "got_reload.bin"));
      assert.equal(gotReload?.sha256, f2Sha);
    } finally {
      await devMeshReload.close();
    }
  } finally {
    await devMesh.close();
    await trainMesh.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("CloudRelayTransport end-to-end: zero ringStore pollution, LAN direct fastpath + single fallback count + _lan-bundles survival across close()", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cr-e2e-lan-"));
  const cloudUploads = [];
  const cloudNode = await startMockCloudNode({ nodeId: "mock-hz-1", recordUploads: cloudUploads });

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: cloudNode.nodeId,
        endpoints: [{ host: cloudNode.host, port: cloudNode.port, high_bandwidth: true }],
        cert_sha256: cloudNode.certSha256,
        state: "ACTIVE",
        priority: 120,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const devPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_development",
    machineId: "development",
    subscribedEntities: ["M_development"],
    initialManifest: manifest,
    autoRangeSync: false,
  });
  const trainPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_training",
    machineId: "training",
    subscribedEntities: ["M_training"],
    initialManifest: manifest,
    autoRangeSync: false,
  });

  const devStageRoot = path.join(tmpDir, "dev-stage");
  const devTransport = new CloudRelayTransport({
    pool: devPool,
    ownsPool: true,
    localMachineId: "development",
    peers: [{ machine_id: "training", peer_id: "M_training" }],
    stagingRoot: devStageRoot,
    lanDirect: {
      enabled: true,
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      connectTimeoutMs: 500,
    },
  });
  const trainTransport = new CloudRelayTransport({
    pool: trainPool,
    ownsPool: true,
    localMachineId: "training",
    peers: [{ machine_id: "development", peer_id: "M_development" }],
    stagingRoot: path.join(tmpDir, "train-stage"),
    lanDirect: {
      enabled: true,
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      connectTimeoutMs: 500,
    },
  });

  try {
    await devPool.start({ waitForAny: true, timeoutMs: 3_000 });
    await trainPool.start({ waitForAny: true, timeoutMs: 3_000 });
    await devTransport.startLanDirect();
    await trainTransport.startLanDirect();

    await waitFor(() => devTransport.lanMesh.hasActiveSession("training") && trainTransport.lanMesh.hasActiveSession("development"));

    // Verify LAN control announcements did NOT leak to core text events AND did NOT pollute ringStore!
    assert.equal((await devTransport.readEvents()).events.length, 0);
    assert.equal(devPool.ringStore.getStats().envelopes, 0, "SYSTEM_CONTROL LAN announces must not pollute ringStore");
    assert.equal(devPool.ringStore.getStats().stateTracks, 0, "SYSTEM_CONTROL LAN announces must not emit stage-2 stateTracks");
    assert.equal(trainPool.ringStore.getStats().envelopes, 0, "ephemeral LAN announces must not pollute sender ringStore");

    // 1. Send 2 MiB binary file Training -> Dev via LAN direct (ZERO cloud bundle upload!)
    const bigFile = path.join(tmpDir, "payload_2m.dat");
    const bigBuf = crypto.randomBytes(2 * 1024 * 1024);
    await fs.writeFile(bigFile, bigBuf);

    const res1 = await trainTransport.sendBundle({
      target_machine: "development",
      dedupe_key: "dk-lan-1",
      op: "message",
      source: "antigravity/desktop/train",
      recipients: ["antigravity/desktop/dev"],
      payload_json: { body: "LAN fastpath payload" },
      attachments: [{ name: "payload_2m.dat", filePath: bigFile }],
    });
    assert.equal(res1.ok, true);
    assert.equal(cloudUploads.length, 0);
    assert.equal(trainTransport.getLanDiagnostics().stats.lan_bundles_sent, 1);

    const ev1 = await waitFor(async () => {
      await devTransport.pollBundles();
      const b = await devTransport.readBundleEvents();
      return b.events.find((e) => e.payload_json?.body === "LAN fastpath payload");
    });
    assert.ok((await fs.readFile(ev1.staged_files[0].filePath)).equals(bigBuf));
    await devTransport.ackBundleEvents({ event_ids: [ev1.event_id] });

    // 2. Kill Dev's LAN listener -> MUST transparently fall back to cloud AND increment lan_fallback_count by EXACTLY 1!
    await devTransport.lanMesh.close();
    const res2 = await trainTransport.sendBundle({
      target_machine: "development",
      dedupe_key: "dk-cloud-fallback-2",
      op: "message",
      source: "antigravity/desktop/train",
      recipients: ["antigravity/desktop/dev"],
      payload_json: { body: "Cloud fallback payload" },
      attachments: [{ name: "payload_2m.dat", filePath: bigFile }],
    });
    assert.equal(res2.ok, true);
    assert.equal(cloudUploads.length, 1);
    assert.equal(trainTransport.getLanDiagnostics().stats.lan_fallback_count, 1, "Fallback must be counted once, not twice");

    const ev2 = await waitFor(async () => {
      await devTransport.pollBundles();
      const b = await devTransport.readBundleEvents();
      return b.events.find((e) => e.payload_json?.body === "Cloud fallback payload");
    });
    assert.ok((await fs.readFile(ev2.staged_files[0].filePath)).equals(bigBuf));
    await devTransport.ackBundleEvents({ event_ids: [ev2.event_id] });

    // 3. Verify _lan-bundles directory survives devTransport.close()
    await devTransport.close();
    const lanDirStat = await fs.stat(path.join(devStageRoot, "_lan-bundles"));
    assert.equal(lanDirStat.isDirectory(), true, "_lan-bundles must survive transport close() for restart recovery");
  } finally {
    await devTransport.close();
    await trainTransport.close();
    await cloudNode.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("True endpointOverrides proof, TLS-then-auth-fail endpoint fallback without corrupting healthy connection, preferredNodeId, and strict BUNDLE_UPLOAD_STALLED", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cr-ep-stall-"));
  const uploads = [];
  const sharedCertA = generateSelfSignedCert("node-a");
  // Primary endpoint accepts TLS with matching cert, then rejects CLIENT_AUTH (tests B-P0-5!)
  const nodeABadPrimary = await startMockCloudNode({ nodeId: "node-a", cert: sharedCertA, rejectAuth: true });
  const nodeA = await startMockCloudNode({ nodeId: "node-a", cert: sharedCertA, requiredSni: "catrelay-v1.internal", recordUploads: uploads });
  const nodeB = await startMockCloudNode({ nodeId: "node-b", recordUploads: uploads });
  const stallNode = await startMockCloudNode({ nodeId: "node-stall", stallOnChunkCount: 1 });

  const closedSrv = net.createServer();
  await new Promise((r) => closedSrv.listen(0, "127.0.0.1", r));
  const deadPort = closedSrv.address().port;
  await new Promise((r) => closedSrv.close(r));

  // Manifest ONLY has deadPort for node-a! Connection succeeds ONLY if endpointOverrides genuinely overrides manifest!
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-a",
        endpoints: [{ host: "127.0.0.1", port: deadPort, high_bandwidth: true }],
        cert_sha256: nodeA.certSha256,
        state: "ACTIVE",
        priority: 120,
      },
      {
        node_id: "node-b",
        endpoints: [{ host: "127.0.0.1", port: nodeB.port, high_bandwidth: true }],
        cert_sha256: nodeB.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  const pool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_dev",
    machineId: "dev",
    subscribedEntities: ["M_dev"],
    initialManifest: manifest,
    endpointOverrides: [
      {
        node_id: "node-a",
        cert_sha256: nodeA.certSha256,
        endpoints: [
          // First endpoint completes TLS then fails auth; must fall back cleanly to SNI endpoint without polluting failures!
          { host: "127.0.0.1", port: nodeABadPrimary.port, high_bandwidth: true },
          { host: "127.0.0.1", port: nodeA.port, servername: "catrelay-v1.internal", high_bandwidth: true },
        ],
      },
      {
        // Stale override with mismatched cert_sha256 MUST be ignored (protects hot-swap!).
        node_id: "node-b",
        cert_sha256: "0".repeat(64),
        endpoints: [{ host: "127.0.0.1", port: deadPort, high_bandwidth: true }],
      },
    ],
    autoRangeSync: false,
    connectTimeoutMs: 1_500,
  });

  const stallConn = new CloudNodeConnection({
    nodeId: "node-stall",
    host: "127.0.0.1",
    port: stallNode.port,
    expectedCertSha256: stallNode.certSha256,
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_dev",
    machineId: "dev",
    autoRangeSync: false,
  });

  try {
    await pool.start({ waitForAll: true, timeoutMs: 4_000 });
    await new Promise((r) => setTimeout(r, 150)); // Wait for any delayed close events from failed primary
    const st = pool.getPoolStatus();
    const infoA = st.nodes.find((n) => n.node_id === "node-a");
    assert.equal(infoA?.authenticated, true, "node-a must authenticate via endpointOverrides fallback");
    assert.equal(infoA?.port, nodeA.port);
    assert.equal(infoA?.failures, 0, "failed primary endpoint close event must NOT corrupt healthy fallback node");
    assert.equal(st.nodes.find((n) => n.node_id === "node-b")?.authenticated, true);

    const sampleFile = path.join(tmpDir, "pref.bin");
    await fs.writeFile(sampleFile, crypto.randomBytes(64 * 1024));
    const up = await pool.uploadBundle({
      bundlePath: sampleFile,
      targetEntity: "M_training",
      preferredNodeId: "node-b",
    });
    assert.equal(up.node_id, "node-b");

    // Strict BUNDLE_UPLOAD_STALLED verification: MUST abort in <5s with BUNDLE_UPLOAD_STALLED AND close dead socket!
    await stallConn.connect({ deferAutoRangeSync: true });
    const hugeFile = path.join(tmpDir, "stall_16m.bin");
    await fs.writeFile(hugeFile, crypto.randomBytes(16 * 1024 * 1024));
    const t0 = Date.now();
    await assert.rejects(
      () => stallConn.uploadBundleFile({
        bundleId: "bnd_stall_test",
        bundlePath: hugeFile,
        bundleSha256: "a".repeat(64),
        totalBytes: 16 * 1024 * 1024,
        targetEntity: "M_training",
        timeoutMs: 15_000,
        idleTimeoutMs: 1_200,
        chunkBytes: BUNDLE_UPLOAD_CHUNK_BYTES,
      }),
      (err) => err?.code === "BUNDLE_UPLOAD_STALLED"
    );
    const stallDt = Date.now() - t0;
    assert.ok(stallDt < 5_000, `Expected stall abort < 5s, got ${stallDt}ms`);
    await waitFor(() => !stallConn.isAuthenticated, 1_000);
  } finally {
    await stallConn.close();
    await pool.close();
    await nodeABadPrimary.close();
    await nodeA.close();
    await nodeB.close();
    await stallNode.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Heartbeat timeout drop emits disconnected and CloudRelayPool auto-reconnects without watchdog, and watchdog heals silent drops", async () => {
  const node = await startMockCloudNode({ nodeId: "node-hb" });
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-hb",
        endpoints: [{ host: "127.0.0.1", port: node.port, high_bandwidth: true }],
        cert_sha256: node.certSha256,
        state: "ACTIVE",
        priority: 100,
      },
    ],
    entities: {},
    tombstones: [],
  });

  // Part 1: Heartbeat 2x timeout MUST emit disconnected and trigger automatic reconnect even with watchdog disabled!
  const poolA = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_hb_a",
    machineId: "hb_a",
    subscribedEntities: ["M_hb_a"],
    initialManifest: manifest,
    autoRangeSync: false,
    pingIntervalMs: 80,
    pingTimeoutMs: 60,
    reconnectBaseMs: 40,
    reconnectMaxMs: 120,
    watchdogIntervalMs: 0,
  });

  // Part 2: Watchdog MUST heal an entry whose connection closed silently without emitting disconnected!
  const poolB = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_hb_b",
    machineId: "hb_b",
    subscribedEntities: ["M_hb_b"],
    initialManifest: manifest,
    autoRangeSync: false,
    pingIntervalMs: 60_000,
    reconnectBaseMs: 30,
    reconnectMaxMs: 100,
    watchdogIntervalMs: 80,
  });

  try {
    let disconnectedCount = 0;
    let connectedCount = 0;
    poolA.on("node_disconnected", () => {
      disconnectedCount += 1;
      // Restore server PONG right when client drops so the reconnect attempt succeeds cleanly.
      node.setDropPings(false);
    });
    poolA.on("node_connected", () => {
      connectedCount += 1;
    });

    await poolA.start({ waitForAll: true, timeoutMs: 3_000 });
    assert.equal(connectedCount, 1);
    assert.deepEqual(poolA.getAuthenticatedNodeIds(), ["node-hb"]);

    // Simulate laptop sleep / blackholed half-open TCP: server stops replying to PINGs.
    node.setDropPings(true);
    await waitFor(() => disconnectedCount >= 1, 3_000);
    await waitFor(() => connectedCount >= 2 && poolA.getAuthenticatedNodeIds().includes("node-hb"), 3_000);
    assert.equal(disconnectedCount, 1, "Must emit disconnected exactly once per heartbeat drop");
    const pong = await poolA.getConnection("node-hb").ping({ timeoutMs: 1_000 });
    assert.ok(pong.rttMs >= 0);

    // Part 2: Silently close underlying connection (default close() does not emit disconnected) -> Watchdog must heal it!
    await poolB.start({ waitForAll: true, timeoutMs: 3_000 });
    const oldConn = poolB.getConnection("node-hb");
    assert.ok(oldConn?.isAuthenticated);
    await oldConn.close(); // Silent external close simulating any missed-event zombie state
    assert.deepEqual(poolB.getAuthenticatedNodeIds(), []);
    await waitFor(() => {
      const cur = poolB.getConnection("node-hb");
      return Boolean(cur && cur !== oldConn && cur.isAuthenticated);
    }, 3_000);
  } finally {
    await poolA.close();
    await poolB.close();
    await node.close();
  }
});

test("Transient CERT_PIN_MISMATCH never permanently wedges reconnects: rejects bad cert, falls back to pinned alternate, and auto-recovers when real server returns", async () => {
  const realNode = await startMockCloudNode({ nodeId: "node-pin-recover" });
  const rogueNode = await startMockCloudNode({ nodeId: "node-pin-recover" }); // Distinct self-signed cert!
  assert.notEqual(realNode.certSha256, rogueNode.certSha256);

  // Part 1: Hijacked primary endpoint + valid secondary endpoint -> emits security_warning, still falls back and connects to real pinned endpoint!
  const dualEpManifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-pin-recover",
        state: "ACTIVE",
        priority: 100,
        cert_sha256: realNode.certSha256,
        endpoints: [
          { host: "127.0.0.1", port: rogueNode.port, high_bandwidth: true },
          { host: "127.0.0.1", port: realNode.port, high_bandwidth: false },
        ],
      },
    ],
    entities: {},
    tombstones: [],
  });
  const poolFallback = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_pin_fb",
    machineId: "pin_fb",
    subscribedEntities: ["M_pin_fb"],
    initialManifest: dualEpManifest,
    autoRangeSync: false,
    connectTimeoutMs: 1_500,
    reconnectBaseMs: 30,
    reconnectMaxMs: 90,
    watchdogIntervalMs: 80,
  });

  // Part 2: Single endpoint temporarily hijacked during WAN flap -> strict rejection, exposes last_error_code in getPoolStatus,
  // schedules conservative probe, and auto-recovers 100% once the real pinned server returns on the same port!
  let serveRogue = true;
  const proxySockets = new Set();
  const switchingServer = net.createServer((clientSock) => {
    const upstream = net.connect({ host: "127.0.0.1", port: serveRogue ? rogueNode.port : realNode.port });
    proxySockets.add(clientSock);
    proxySockets.add(upstream);
    const cleanup = () => {
      proxySockets.delete(clientSock);
      proxySockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstream.on("close", cleanup);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
  });
  await new Promise((resolve) => switchingServer.listen(0, "127.0.0.1", resolve));
  const switchPort = switchingServer.address().port;

  const singleEpManifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-pin-recover",
        state: "ACTIVE",
        priority: 100,
        cert_sha256: realNode.certSha256,
        endpoints: [{ host: "127.0.0.1", port: switchPort, servername: "catrelay-v1.internal", high_bandwidth: true }],
      },
    ],
    entities: {},
    tombstones: [],
  });
  const poolRecover = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_pin_rec",
    machineId: "pin_rec",
    subscribedEntities: ["M_pin_rec"],
    initialManifest: singleEpManifest,
    autoRangeSync: false,
    connectTimeoutMs: 1_500,
    reconnectBaseMs: 30,
    reconnectMaxMs: 100,
    watchdogIntervalMs: 80,
  });

  try {
    const fbWarnings = [];
    poolFallback.on("security_warning", (w) => fbWarnings.push(w));
    await poolFallback.start({ waitForAll: true, timeoutMs: 3_000 });
    assert.deepEqual(poolFallback.getAuthenticatedNodeIds(), ["node-pin-recover"]);
    assert.ok(fbWarnings.some((w) => w.code === "CERT_PIN_MISMATCH"), "Must emit security_warning for rogue endpoint");

    // Part 2: Start while endpoint is hijacked -> MUST NOT authenticate, MUST report CERT_PIN_MISMATCH & schedule reconnect!
    const recWarnings = [];
    poolRecover.on("security_warning", (w) => recWarnings.push(w));
    await poolRecover.start({ waitForAny: false });
    await waitFor(() => {
      const st = poolRecover.getPoolStatus().nodes.find((n) => n.node_id === "node-pin-recover");
      return st && st.failures >= 1 && st.last_error_code === "CERT_PIN_MISMATCH";
    }, 3_000);
    const badStatus = poolRecover.getPoolStatus().nodes.find((n) => n.node_id === "node-pin-recover");
    assert.equal(badStatus.authenticated, false);
    assert.equal(badStatus.last_error_code, "CERT_PIN_MISMATCH");
    assert.ok(badStatus.reconnect_scheduled || badStatus.connecting, "Must keep conservative probe alive instead of wedging permanently");
    assert.ok(recWarnings.some((w) => w.code === "CERT_PIN_MISMATCH"));

    // WAN recovers -> real pinned certificate returns on the same port -> MUST auto-heal without restart!
    serveRogue = false;
    await waitFor(() => poolRecover.getAuthenticatedNodeIds().includes("node-pin-recover"), 3_000);
    const healedStatus = poolRecover.getPoolStatus().nodes.find((n) => n.node_id === "node-pin-recover");
    assert.equal(healedStatus.authenticated, true);
    assert.equal(healedStatus.failures, 0);
    assert.equal(healedStatus.last_error_code, null);
  } finally {
    await poolFallback.close();
    await poolRecover.close();
    for (const s of [...proxySockets]) s.destroy();
    await new Promise((r) => switchingServer.close(() => r()));
    await realNode.close();
    await rogueNode.close();
  }
});

test("Fallback endpoint (:80) automatically Make-Before-Break promotes back to primary (:443 SNI) once recovered, with zero disconnect gap", async () => {
  const sharedCert = generateSelfSignedCert("node-promote");
  const primaryReal = await startMockCloudNode({
    nodeId: "node-promote",
    cert: sharedCert,
    requiredSni: "catrelay-v1.internal",
  });
  const fallbackReal = await startMockCloudNode({
    nodeId: "node-promote",
    cert: sharedCert,
  });
  const roguePrimary = await startMockCloudNode({ nodeId: "node-promote" });
  const sharedSha256 = primaryReal.certSha256;
  assert.notEqual(sharedSha256, roguePrimary.certSha256);

  // TCP proxy standing in for primary :443 endpoint: initially hijacked (rogue cert), later recovers to primaryReal!
  let primaryHijacked = true;
  const proxySockets = new Set();
  const primaryProxy = net.createServer((clientSock) => {
    const upstream = net.connect({
      host: "127.0.0.1",
      port: primaryHijacked ? roguePrimary.port : primaryReal.port,
    });
    proxySockets.add(clientSock);
    proxySockets.add(upstream);
    const cleanup = () => {
      proxySockets.delete(clientSock);
      proxySockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstream.on("close", cleanup);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
  });
  await new Promise((resolve) => primaryProxy.listen(0, "127.0.0.1", resolve));
  const primaryPort = primaryProxy.address().port;

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-promote",
        state: "ACTIVE",
        priority: 100,
        cert_sha256: sharedSha256,
        endpoints: [
          { host: "127.0.0.1", port: fallbackReal.port, high_bandwidth: false },
        ],
      },
    ],
    entities: {},
    tombstones: [],
  });

  const pool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_promote_dev",
    machineId: "development",
    subscribedEntities: ["M_promote_dev"],
    initialManifest: manifest,
    endpointOverrides: [
      {
        node_id: "node-promote",
        cert_sha256: sharedSha256,
        endpoints: [
          { host: "127.0.0.1", port: primaryPort, servername: "catrelay-v1.internal", high_bandwidth: true },
          { host: "127.0.0.1", port: fallbackReal.port, high_bandwidth: false },
        ],
      },
    ],
    autoRangeSync: false,
    connectTimeoutMs: 1_500,
    watchdogIntervalMs: 40,
    primaryPromoteBaseMs: 80,
    primaryPromoteMaxMs: 160,
  });

  try {
    const promotedEvents = [];
    const disconnectedEvents = [];
    const warnings = [];
    const probeErrors = [];
    pool.on("node_endpoint_promoted", (ev) => promotedEvents.push(ev));
    pool.on("node_disconnected", (ev) => disconnectedEvents.push(ev));
    pool.on("security_warning", (w) => warnings.push(w));
    pool.on("primary_probe_error", (ev) => probeErrors.push(ev));

    // 1. Starts during WAN flap: primary fails CERT_PIN_MISMATCH -> immediately connects to fallback (:80)!
    await pool.start({ waitForAll: true, timeoutMs: 3_000 });
    const fbStatus = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote");
    assert.equal(fbStatus.authenticated, true);
    assert.equal(fbStatus.port, fallbackReal.port);
    assert.equal(fbStatus.on_fallback_endpoint, true);
    assert.ok(fbStatus.next_primary_probe_at_ms > 0);
    assert.ok(warnings.length >= 1);

    // 2. While primary is STILL hijacked, background probe fails conservatively WITHOUT dropping healthy fallback!
    const warningsAfterConnect = warnings.length;
    await waitFor(() => warnings.length > warningsAfterConnect, 2_000);
    const stillHealthy = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote");
    assert.equal(stillHealthy.authenticated, true);
    assert.equal(stillHealthy.port, fallbackReal.port);
    assert.equal(stillHealthy.failures, 0, "Failed primary promotion probe must never penalize healthy fallback connection");
    assert.equal(disconnectedEvents.length, 0);
    assert.ok(probeErrors.length >= 1, "primary_probe_error event must fire on failed primary probe");
    assert.equal(stillHealthy.last_primary_probe_error_code, "CERT_PIN_MISMATCH");
    assert.ok(stillHealthy.last_primary_probe_at_ms > 0);
    assert.ok(stillHealthy.primary_probe_failures >= 1);

    // 3. WAN recovers: primary returns real pinned cert -> pool automatically Make-Before-Break promotes back to primary!
    primaryHijacked = false;
    await waitFor(() => {
      const cur = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote");
      return cur && cur.authenticated && cur.port === primaryPort;
    }, 3_000);

    const promotedStatus = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote");
    assert.equal(promotedStatus.port, primaryPort);
    assert.equal(promotedStatus.on_fallback_endpoint, false);
    assert.equal(promotedStatus.next_primary_probe_at_ms, null);
    assert.equal(promotedStatus.primary_probe_failures, 0);
    assert.equal(promotedStatus.last_primary_probe_error_code, null);
    assert.equal(promotedStatus.last_primary_probe_error_message, null);
    assert.equal(promotedEvents.length, 1);
    assert.equal(promotedEvents[0].fromEndpoint.port, fallbackReal.port);
    assert.equal(promotedEvents[0].toEndpoint.port, primaryPort);
    assert.equal(disconnectedEvents.length, 0, "Make-Before-Break promotion must produce zero node_disconnected events");

    // Verify new primary connection is live & responsive
    const pong = await pool.getConnection("node-promote").ping({ timeoutMs: 1_000 });
    assert.ok(pong.rttMs >= 0);
  } finally {
    await pool.close();
    for (const s of [...proxySockets]) s.destroy();
    await new Promise((r) => primaryProxy.close(() => r()));
    await primaryReal.close();
    await fallbackReal.close();
    await roguePrimary.close();
  }
});

test("CloudRelayPool records non-CERT_PIN primary promotion probe errors in status & primary_probe_error event without warning spam", async () => {
  const fallbackReal = await startMockCloudNode({ nodeId: "node-promote-err", clusterSecret: CLUSTER_SECRET });
  // Reserve an unreachable TCP port so primary probe fails with a non-CERT_PIN connection error (ECONNREFUSED)
  const deadSrv = net.createServer();
  await new Promise((resolve) => deadSrv.listen(0, "127.0.0.1", resolve));
  const deadPort = deadSrv.address().port;
  await new Promise((resolve) => deadSrv.close(resolve));

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: "node-promote-err",
        cert_sha256: fallbackReal.certSha256,
        state: "ACTIVE",
        priority: 100,
        endpoints: [
          { host: "127.0.0.1", port: deadPort, servername: "catrelay-v1.internal", high_bandwidth: true },
          { host: "127.0.0.1", port: fallbackReal.port, high_bandwidth: false },
        ],
      },
    ],
    entities: {},
    tombstones: [],
  });

  const pool = new CloudRelayPool({
    peerId: "P_dev_probe_err",
    machineId: "dev",
    role: "machine",
    clusterSecret: CLUSTER_SECRET,
    subscribedEntities: ["P_dev_probe_err"],
    initialManifest: manifest,
    autoRangeSync: false,
    connectTimeoutMs: 600,
    watchdogIntervalMs: 40,
    primaryPromoteBaseMs: 80,
    primaryPromoteMaxMs: 160,
  });

  try {
    const probeErrors = [];
    const warnings = [];
    pool.on("primary_probe_error", (ev) => probeErrors.push(ev));
    pool.on("security_warning", (w) => warnings.push(w));

    await pool.start({ waitForAll: true, timeoutMs: 3_000 });
    const fb = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote-err");
    assert.equal(fb.authenticated, true);
    assert.equal(fb.port, fallbackReal.port);
    assert.equal(fb.on_fallback_endpoint, true);

    await waitFor(() => probeErrors.length >= 1, 2_500);
    const st = pool.getPoolStatus().nodes.find((n) => n.node_id === "node-promote-err");
    assert.equal(st.authenticated, true);
    assert.equal(st.failures, 0);
    assert.equal(st.last_error_code, null, "Primary probe failure must not clobber healthy fallback last_error_code");
    assert.ok(st.primary_probe_failures >= 1);
    assert.ok(st.last_primary_probe_at_ms > 0);
    assert.ok(typeof st.last_primary_probe_error_code === "string" && st.last_primary_probe_error_code.length > 0);
    assert.ok(typeof st.last_primary_probe_error_message === "string" && st.last_primary_probe_error_message.length > 0);
    assert.equal(warnings.length, 0, "Non-CERT_PIN probe error must not emit security_warning");
  } finally {
    await pool.close();
    await fallbackReal.close();
  }
});

test("LanDirectMesh + CloudRelayTransport self-heal after TUN/TCP drop without cloud reconnect, and recover via cloud re-announce on peer cert rotation", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cr-lan-selfheal-"));
  const cloudUploads = [];
  const cloudNode = await startMockCloudNode({ nodeId: "mock-sh-1", recordUploads: cloudUploads });
  const manifest = signClusterManifest(CLUSTER_SECRET, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      {
        node_id: cloudNode.nodeId,
        endpoints: [{ host: cloudNode.host, port: cloudNode.port, high_bandwidth: true }],
        cert_sha256: cloudNode.certSha256,
        state: "ACTIVE",
        priority: 120,
      },
    ],
    entities: {},
    tombstones: [],
  });

  // Transparent TCP proxy simulating the LAN path (e.g. TUN/NIC hot-swap dropping active TCP while :443 stays up).
  let proxyTargetPort = 0;
  const proxySockets = new Set();
  const lanProxy = net.createServer((clientSock) => {
    const upstream = net.connect({ host: "127.0.0.1", port: proxyTargetPort });
    proxySockets.add(clientSock);
    proxySockets.add(upstream);
    const cleanup = () => {
      proxySockets.delete(clientSock);
      proxySockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstream.on("close", cleanup);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
  });
  await new Promise((resolve) => lanProxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = lanProxy.address().port;
  const dropAllProxySockets = () => {
    for (const s of [...proxySockets]) {
      try { s.destroy(); } catch {}
    }
    proxySockets.clear();
  };

  const mac = makeComputeAuthMac(CLUSTER_SECRET);
  const devPool = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_development",
    machineId: "development",
    subscribedEntities: ["M_development"],
    initialManifest: manifest,
    autoRangeSync: false,
  });
  const devTransport = new CloudRelayTransport({
    pool: devPool,
    ownsPool: true,
    localMachineId: "development",
    peers: [{ machine_id: "training", peer_id: "M_training" }],
    stagingRoot: path.join(tmpDir, "dev-stage"),
    lanDirect: {
      enabled: true,
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      connectTimeoutMs: 500,
      reconnectDelayMs: 80,
      reconnectIntervalMs: 150,
      reannounceMinIntervalMs: 120,
    },
  });

  // Peer #1 standalone LanDirectMesh behind lanProxy (simulates initial remote peer before restart)
  const trainMesh1 = new LanDirectMesh({
    localMachineId: "training",
    allowedPeers: ["development"],
    computeAuthMac: mac,
    stagingDir: path.join(tmpDir, "train1-cache"),
    listenHost: "127.0.0.1",
    listenPort: 0,
    explicitAddresses: ["127.0.0.1"],
    allowLoopback: true,
    reconnectDelayMs: 0,
    reconnectIntervalMs: 0,
  });

  // Peer #2 full CloudRelayTransport (simulates restarted peer with fresh self-signed ephemeral cert)
  const trainPool2 = new CloudRelayPool({
    clusterSecret: CLUSTER_SECRET,
    peerId: "M_training",
    machineId: "training",
    subscribedEntities: ["M_training"],
    initialManifest: manifest,
    autoRangeSync: false,
  });
  const trainTransport2 = new CloudRelayTransport({
    pool: trainPool2,
    ownsPool: true,
    localMachineId: "training",
    peers: [{ machine_id: "development", peer_id: "M_development" }],
    stagingRoot: path.join(tmpDir, "train2-stage"),
    lanDirect: {
      enabled: true,
      listenHost: "127.0.0.1",
      listenPort: 0,
      explicitAddresses: ["127.0.0.1"],
      allowLoopback: true,
      connectTimeoutMs: 500,
      reconnectDelayMs: 0, // Only dev dials (also tests asymmetric firewall!)
      reconnectIntervalMs: 0,
    },
  });

  try {
    let cloudReconnects = 0;
    devPool.on("node_connected", () => { cloudReconnects += 1; });
    const disconnects = [];
    const reannounceNeeds = [];
    devTransport.lanMesh.on("peer_disconnected", (ev) => disconnects.push(ev));
    devTransport.lanMesh.on("peer_reannounce_needed", (ev) => reannounceNeeds.push(ev));

    await devPool.start({ waitForAny: true, timeoutMs: 3_000 });
    assert.equal(cloudReconnects, 1);
    await devTransport.startLanDirect();
    const train1Ann = await trainMesh1.start();
    proxyTargetPort = train1Ann.port;

    // Seed dev with train1's LAN announcement routed through lanProxy.
    assert.equal(
      devTransport.lanMesh.updatePeerAnnouncement({ ...train1Ann, port: proxyPort }, { autoDial: true }),
      true
    );
    await waitFor(() => devTransport.lanMesh.hasActiveSession("training") && trainMesh1.hasActiveSession("development"));

    // Part 1: Abruptly sever :19443 TCP via proxy (simulating CatCloud TUN hot-swap) while :443 stays 100% healthy!
    const preDisconnectCount = disconnects.length;
    dropAllProxySockets();
    await waitFor(() => disconnects.length > preDisconnectCount, 2_000);
    assert.equal(disconnects[disconnects.length - 1].retired, false);

    // MUST self-heal automatically with ZERO cloud reconnects and ZERO re-announce traffic!
    await waitFor(() => devTransport.lanMesh.hasActiveSession("training") && trainMesh1.hasActiveSession("development"), 3_000);
    assert.equal(cloudReconnects, 1, "Cloud :443 must NOT have reconnected");
    assert.equal(reannounceNeeds.length, 0, "Direct same-cert drop must self-heal locally without cloud re-announce");

    // Stay healthy across >2 watchdog cycles -> verify ZERO extra re-announce traffic when session is active!
    await new Promise((r) => setTimeout(r, 360));
    assert.equal(reannounceNeeds.length, 0, "Healthy active session must emit zero peer_reannounce_needed events");

    // Part 2: Peer restarts with a brand-new ephemeral cert & its boot announcement is lost over cloud.
    // Drop cloud envelopes briefly while train2 boots so dev retains stale train1 cert pin.
    cloudNode.setDropEnvelopes(true);
    await trainPool2.start({ waitForAny: true, timeoutMs: 3_000 });
    const train2Ann = await trainTransport2.startLanDirect();
    assert.notEqual(train2Ann.cert_sha256, train1Ann.cert_sha256);
    await new Promise((r) => setTimeout(r, 120));
    cloudNode.setDropEnvelopes(false);

    // Point lanProxy to restarted train2 (fresh cert!) and sever old train1 connection.
    proxyTargetPort = train2Ann.port;
    await trainMesh1.close();
    dropAllProxySockets();

    // Dev redials proxyPort -> hits LAN_CERT_PIN_MISMATCH -> emits peer_reannounce_needed -> exchanges fresh
    // ephemeral LAN_ANNOUNCE_OP over healthy :443 -> auto-dials train2 directly and recovers Est=1!
    await waitFor(
      () => reannounceNeeds.some((ev) => ev.machine_id === "training" && ev.reason === "LAN_CERT_PIN_MISMATCH"),
      3_000
    );
    await waitFor(
      () => devTransport.lanMesh.hasActiveSession("training") && trainTransport2.lanMesh.hasActiveSession("development"),
      4_000
    );
    assert.equal(cloudReconnects, 1, "Recovery must succeed without any cloud :443 reconnect");

    // Prove recovered LAN session actually transfers files with ZERO cloud bundle uploads!
    const testFile = path.join(tmpDir, "healed_payload.bin");
    const testBuf = crypto.randomBytes(512 * 1024);
    await fs.writeFile(testFile, testBuf);
    const sendRes = await devTransport.sendBundle({
      target_machine: "training",
      dedupe_key: "dk-selfhealed-lan-1",
      op: "message",
      source: "antigravity/desktop/dev",
      recipients: ["antigravity/desktop/train"],
      payload_json: { body: "Healed LAN fastpath payload" },
      attachments: [{ name: "healed_payload.bin", filePath: testFile }],
    });
    assert.equal(sendRes.ok, true);
    assert.equal(cloudUploads.length, 0, "Healed LAN session must push bundle directly without cloud upload");
    const received = await waitFor(async () => {
      await trainTransport2.pollBundles();
      const b = await trainTransport2.readBundleEvents();
      return b.events.find((e) => e.payload_json?.body === "Healed LAN fastpath payload");
    });
    assert.ok((await fs.readFile(received.staged_files[0].filePath)).equals(testBuf));
    await trainTransport2.ackBundleEvents({ event_ids: [received.event_id] });
  } finally {
    dropAllProxySockets();
    await new Promise((r) => lanProxy.close(() => r()));
    await trainMesh1.close();
    await devTransport.close();
    await trainTransport2.close();
    await cloudNode.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
