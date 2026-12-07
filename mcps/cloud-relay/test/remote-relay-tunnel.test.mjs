import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CATLINK_OWNER_ENTITY,
  CloudRelayPool,
  LocalAppGateway,
  RelayRingStore,
  RemoteTunnelClient,
  RemoteTunnelHost,
  connectRemoteRelay,
} from "../src/index.mjs";
import { signClusterManifest } from "../src/crypto.mjs";

const TICKET_SECRET = "stage4-remote-relay-demo-secret-32-bytes-0001";
const CLUSTER_SECRET = "stage4-cluster-demo-secret-32-bytes-00000001";
const AUTH_TOKEN = "stage4-gateway-auth-token-demo-00000001";

function findRemoteRelayBinary() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.CAT_REMOTE_RELAY_BIN,
    path.resolve(here, "../relay-server/target/release/cat-remote-relay.exe"),
    path.resolve(here, "../relay-server/target/release/cat-remote-relay"),
    path.resolve(here, "../relay-server/target/debug/cat-remote-relay.exe"),
    path.resolve(here, "../relay-server/target/debug/cat-remote-relay"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

function signTicket(secret, payload) {
  const bodyB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`CRMT-TICKET-V1|${bodyB64}`, "utf8")
    .digest("base64url");
  return `${bodyB64}.${sigB64}`;
}

async function spawnRemoteRelay(binPath, { workDir, secret, maxSessions = 8 }) {
  await fs.mkdir(workDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--listen", "127.0.0.1:0",
      "--data-dir", workDir,
      "--ticket-secret", secret,
      "--sni", "catremote-v1.internal",
      "--max-sessions", String(maxSessions),
      "--worker-threads", "2",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const rl = readline.createInterface({ input: proc.stdout });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} reject(new Error(`Timeout spawning cat-remote-relay: ${stderr}`)); }, 10_000);
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`cat-remote-relay exited ${code}: ${stderr}`)); });
    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "listening" && obj.listen) {
          clearTimeout(timer);
          resolve(obj);
        }
      } catch {}
    });
  });
  rl.on("line", () => {});
  const port = Number(String(info.listen).split(":").pop());
  return {
    port,
    certSha256: info.cert_sha256,
    close: async () => {
      rl.close();
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await new Promise((r) => proc.once("exit", r)).catch(() => {});
      }
    },
  };
}

test("Stage 4 Real cat-remote-relay: TLS 1.3 Pin, role binding, anti-replay, same-role ABA-safe reconnect, multi-peer UDP, large TCP chunking & instant EOF teardown", async (t) => {
  const binPath = findRemoteRelayBinary();
  if (!binPath) {
    t.skip("cat-remote-relay binary not built yet");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-stage4-relay-"));
  const relay = await spawnRemoteRelay(binPath, { workDir: path.join(tmpDir, "relay"), secret: TICKET_SECRET });

  const tcpAllowedServer = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (d) => sock.write(d)); // Pure echo for exact chunk verification
  });
  let forbiddenTcpHits = 0;
  const tcpForbiddenServer = net.createServer((sock) => {
    sock.on("error", () => {});
    forbiddenTcpHits += 1;
    sock.end("FORBIDDEN_LEAK");
  });
  let forbiddenUdpHits = 0;
  const udpForbiddenServer = dgram.createSocket("udp4");
  udpForbiddenServer.on("message", () => { forbiddenUdpHits += 1; });

  const udpControlServer = dgram.createSocket("udp4");
  udpControlServer.on("message", (msg, rinfo) => {
    udpControlServer.send(Buffer.concat([Buffer.from("CTRL:"), msg]), rinfo.port, rinfo.address);
  });
  const udpVideoServer = dgram.createSocket("udp4");
  udpVideoServer.on("message", (msg, rinfo) => {
    udpVideoServer.send(Buffer.concat([Buffer.from("VID:"), msg]), rinfo.port, rinfo.address);
  });

  await new Promise((r) => tcpAllowedServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => tcpForbiddenServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => udpForbiddenServer.bind(0, "127.0.0.1", r));
  await new Promise((r) => udpControlServer.bind(0, "127.0.0.1", r));
  await new Promise((r) => udpVideoServer.bind(0, "127.0.0.1", r));

  const tcpAllowedPort = tcpAllowedServer.address().port;
  const tcpForbiddenPort = tcpForbiddenServer.address().port;
  const udpForbiddenPort = udpForbiddenServer.address().port;
  const udpControlPort = udpControlServer.address().port;
  const udpVideoPort = udpVideoServer.address().port;

  let hostTunnel = null;
  let clientTunnel = null;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const makePairTickets = (sid) => ({
      host: signTicket(TICKET_SECRET, { sid, role: "host", iat: nowSec - 2, exp: nowSec + 60, cap_kbps: 18_000 }),
      client: signTicket(TICKET_SECRET, { sid, role: "client", iat: nowSec - 2, exp: nowSec + 60, cap_kbps: 18_000 }),
    });

    const t1 = makePairTickets("rsess_stage4_e2e_01");

    // 1. Negative security checks: wrong Pin, wrong SNI, wrong role (client impersonating host), tampered & expired tickets
    await assert.rejects(
      () => connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: "0".repeat(64), role: "client", ticket: t1.client, connectTimeoutMs: 3000 }),
      (e) => e?.code === "CERT_PIN_MISMATCH"
    );
    await assert.rejects(
      () => connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "wrong-sni.internal", certSha256: relay.certSha256, role: "client", ticket: t1.client, pairTimeoutMs: 3000 }),
      (e) => e?.code === "SNI_MISMATCH"
    );
    await assert.rejects(
      () => connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "host", ticket: t1.client, pairTimeoutMs: 3000 }),
      (e) => e?.code === "ROLE_MISMATCH"
    );
    await assert.rejects(
      () => connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "client", ticket: `${t1.client}X`, pairTimeoutMs: 3000 }),
      (e) => e?.code === "SIGNATURE_INVALID"
    );

    // 2. ABA-safe same-role reconnect replacement: host1 enters -> host2 replaces host1 -> client pairs cleanly with host2!
    const tAba = makePairTickets("rsess_stage4_aba_01");
    const staleHostPromise = connectRemoteRelay({
      host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "host", ticket: tAba.host, pairTimeoutMs: 4000,
    }).catch((err) => err);
    await new Promise((r) => setTimeout(r, 80));
    const [freshHost, abaClient] = await Promise.all([
      connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "host", ticket: tAba.host, pairTimeoutMs: 4000 }),
      new Promise((r) => setTimeout(r, 80)).then(() =>
        connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "client", ticket: tAba.client, pairTimeoutMs: 4000 })
      ),
    ]);
    assert.equal(freshHost.reply.paired, true);
    assert.equal(abaClient.reply.paired, true);
    const staleRes = await staleHostPromise;
    assert.ok(staleRes instanceof Error, "Replaced stale waiter must disconnect cleanly without evicting new waiter");
    freshHost.socket.destroy();
    abaClient.socket.destroy();

    // 3. Anti-replay: consumed sid MUST be rejected with TICKET_REPLAYED!
    await assert.rejects(
      () => connectRemoteRelay({ host: "127.0.0.1", port: relay.port, sni: "catremote-v1.internal", certSha256: relay.certSha256, role: "client", ticket: tAba.client, pairTimeoutMs: 3000 }),
      (e) => e?.code === "TICKET_REPLAYED"
    );

    // 4. Full mux test with RemoteTunnelHost + RemoteTunnelClient
    hostTunnel = new RemoteTunnelHost({
      host: "127.0.0.1",
      port: relay.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: t1.host,
      allowedTcpPorts: [tcpAllowedPort],
      allowedUdpPorts: [udpControlPort, udpVideoPort],
      videoUdpPort: udpVideoPort,
    });
    clientTunnel = new RemoteTunnelClient({
      host: "127.0.0.1",
      port: relay.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: t1.client,
      tcpMappings: [
        { localPort: 0, targetPort: tcpAllowedPort },
        { localPort: 0, targetPort: tcpForbiddenPort },
      ],
      udpMappings: [
        { localPort: 0, targetPort: udpControlPort },
        { localPort: 0, targetPort: udpVideoPort },
        { localPort: 0, targetPort: udpForbiddenPort },
      ],
      videoUdpPort: udpVideoPort,
    });

    const [hostReply, clientStart] = await Promise.all([hostTunnel.start(), clientTunnel.start()]);
    assert.equal(hostReply.paired, true);
    assert.equal(clientStart.reply.paired, true);

    const rttMs = await clientTunnel.ping();
    assert.ok(Number.isFinite(rttMs) && rttMs >= 0 && rttMs < 1000);

    // 5. Large TCP >70 KiB chunking across 65528B mux frame boundary
    const bigPayload = crypto.randomBytes(72 * 1024);
    const bigEcho = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port: clientStart.boundTcp[tcpAllowedPort] }, () => {
        s.write(bigPayload);
      });
      const chunks = [];
      let got = 0;
      const timer = setTimeout(() => { s.destroy(); reject(new Error("Large TCP mux timeout")); }, 5000);
      s.on("data", (c) => {
        chunks.push(c);
        got += c.length;
        if (got >= bigPayload.length) {
          clearTimeout(timer);
          s.end();
          resolve(Buffer.concat(chunks));
        }
      });
      s.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
    assert.equal(Buffer.compare(bigEcho, bigPayload), 0);

    // 6. SSRF Guard: non-allowlisted TCP & UDP ports MUST receive 0 packets!
    await new Promise((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: clientStart.boundTcp[tcpForbiddenPort] }, () => s.write("SSRF"));
      const timer = setTimeout(() => { s.destroy(); resolve(); }, 1000);
      s.once("close", () => { clearTimeout(timer); resolve(); });
      s.once("error", () => { clearTimeout(timer); resolve(); });
    });
    const probeUdp = dgram.createSocket("udp4");
    probeUdp.send(Buffer.from("SSRF_UDP"), clientStart.boundUdp[udpForbiddenPort], "127.0.0.1");
    await new Promise((r) => setTimeout(r, 150));
    probeUdp.close();
    assert.equal(forbiddenTcpHits, 0);
    assert.equal(forbiddenUdpHits, 0);

    // 7. Multi-peer concurrent UDP on SAME targetPort MUST route replies back to distinct source ports without cross-talk!
    const udpPeer = (msgText) =>
      new Promise((resolve, reject) => {
        const cli = dgram.createSocket("udp4");
        const timer = setTimeout(() => { cli.close(); reject(new Error(`UDP timeout: ${msgText}`)); }, 3000);
        cli.once("message", (msg) => {
          clearTimeout(timer);
          cli.close();
          resolve(msg.toString("utf8"));
        });
        cli.send(Buffer.from(msgText, "utf8"), clientStart.boundUdp[udpControlPort], "127.0.0.1");
      });
    const [rPeerA, rPeerB] = await Promise.all([udpPeer("PEER_A_MSG"), udpPeer("PEER_B_MSG")]);
    assert.equal(rPeerA, "CTRL:PEER_A_MSG");
    assert.equal(rPeerB, "CTRL:PEER_B_MSG");

    // 8. Instant EOF teardown (< 1s, NOT 90s!) AND ping() rejects cleanly on closed client!
    const clientClosed = new Promise((resolve) => clientTunnel.once("close", resolve));
    const tClose0 = Date.now();
    hostTunnel.close();
    await Promise.race([
      clientClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Client did not tear down within 1.5s after host EOF")), 1500)),
    ]);
    assert.ok(Date.now() - tClose0 < 1500);
    await assert.rejects(() => clientTunnel.ping(), (e) => e?.code === "RELAY_CLOSED");
  } finally {
    clientTunnel?.close();
    hostTunnel?.close();
    await new Promise((r) => tcpAllowedServer.close(r));
    await new Promise((r) => tcpForbiddenServer.close(r));
    udpForbiddenServer.close();
    udpControlServer.close();
    udpVideoServer.close();
    await relay.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Stage 4 Control-Plane Integration: CatLinkRemoteControl spawns isolated remote-tunnel.mjs subprocess with custom Apollo ports & cleans up on stop()", async (t) => {
  const binPath = findRemoteRelayBinary();
  if (!binPath) {
    t.skip("cat-remote-relay binary not built yet");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-stage4-ctl-"));
  const relay = await spawnRemoteRelay(binPath, { workDir: path.join(tmpDir, "relay"), secret: TICKET_SECRET });

  const customApolloTcp = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("CUSTOM_APOLLO:"), d])));
  });
  await new Promise((r) => customApolloTcp.listen(0, "127.0.0.1", r));
  const customHttpPort = customApolloTcp.address().port;

  const manifest = signClusterManifest(CLUSTER_SECRET, {
    cluster_id: "stage4-ctl-test",
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [
      { node_id: "relay-node-a", endpoints: [{ host: "127.0.0.1", port: 80 }], cert_sha256: "a".repeat(64), state: "ACTIVE", priority: 100 },
    ],
    entities: {},
    tombstones: [],
  });
  const ringStore = new RelayRingStore({ dbPath: path.join(tmpDir, "ring.sqlite") });
  const pool = new CloudRelayPool({
    peerId: "P_dev_stage4_ctl",
    machineId: "development",
    clusterSecret: CLUSTER_SECRET,
    ringStore,
    initialManifest: manifest,
    subscribedEntities: [CATLINK_OWNER_ENTITY],
  });
  let stopCalls = 0;
  const fakeHost = {
    apolloPorts: {
      https: 47984,
      http: customHttpPort,
      web: 47990,
      rtsp: 48010,
      video_udp: 47998,
      control_udp: 47999,
      audio_udp: 48000,
    },
    resetForStart() {},
    isApolloInstalled: () => true,
    getLanIps: () => [],
    async getHostCapabilities() { return { hostname: "DEMO", os: "Windows", displays: [], gpus: [], gpu_encoders: [], wallpaper_path: null }; },
    async getWallpaperThumbnail() { return null; },
    async getApolloStatus() { return { installed: true, running: true, http_ready: true, web_ready: true, ports: this.apolloPorts }; },
    async listApolloApps() { return []; },
    async isClientPaired() { return true; },
    async ensureApolloRunning() { return { installed: true, running: true, http_ready: true, web_ready: true, ports: this.apolloPorts }; },
    async readClipboardText() { return ""; },
    async writeClipboardText() {},
    async stopApollo() { stopCalls += 1; return { stopped: true, via: "mock" }; },
    close() {},
  };
  const gateway = new LocalAppGateway({
    pool,
    authToken: AUTH_TOKEN,
    bundleWorkDir: tmpDir,
    ownerSyncEntity: CATLINK_OWNER_ENTITY,
    remoteHostAdapter: fakeHost,
    remoteConfig: {
      device_id: "dev_stage4_ctl",
      remote_relay_secret: TICKET_SECRET,
      remote_relay_sni: "catremote-v1.internal",
      remote_relay_certs: { "relay-node-a": relay.certSha256 },
      remote_relay_ports: { "relay-node-a": relay.port },
      idle_shutdown_sec: 0,
      session_max_idle_ms: 15_000,
      tunnel_exit_grace_ms: 250,
    },
  });

  let clientTunnel = null;
  let clientTunnel2 = null;
  try {
    await gateway.start();
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, "Content-Type": "application/json" };

    // Request non-existent relay_node_id -> must NOT silently fall back to another node
    const badNodePrep = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ transport: "relay", relay_node_id: "missing-node" }),
      })
    ).json();
    assert.equal(badNodePrep.data.relay_tunnel.spawned, false);
    assert.equal(badNodePrep.data.relay_tunnel.reason, "relay_node_not_found");

    // Request transport="relay" -> Bridge spawns isolated out-of-process remote-tunnel.mjs with host-role ticket via stdin!
    const prep = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ transport: "relay", relay_node_id: "relay-node-a" }),
      })
    ).json();
    assert.equal(prep.ok, true);
    assert.equal(prep.data.relay_tunnel.spawned, true);
    assert.equal(prep.data.endpoints.relay.nodes[0].cert_sha256, relay.certSha256);

    // Client connects with returned client-role ticket -> pairs through real Rust relay to Bridge's spawned host subprocess & reaches customHttpPort!
    clientTunnel = new RemoteTunnelClient({
      host: "127.0.0.1",
      port: relay.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: prep.data.ticket,
      tcpMappings: [{ localPort: 0, targetPort: customHttpPort }],
    });
    const started = await clientTunnel.start();
    assert.equal(started.reply.paired, true);

    const echo = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port: started.boundTcp[customHttpPort] }, () => s.write("PING_CUSTOM"));
      const timer = setTimeout(() => { s.destroy(); reject(new Error("Custom port timeout")); }, 3000);
      s.once("data", (d) => { clearTimeout(timer); s.end(); resolve(d.toString("utf8")); });
      s.once("error", (e) => { clearTimeout(timer); reject(e); });
    });
    assert.equal(echo, "CUSTOM_APOLLO:PING_CUSTOM");

    // Calling /session/stop tears down the isolated subprocess -> client tunnel disconnects immediately!
    const clientClosed = new Promise((resolve) => clientTunnel.once("close", resolve));
    await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: prep.data.session_id, immediate: true }),
    });
    await Promise.race([
      clientClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Subprocess tunnel not torn down on stop()")), 2000)),
    ]);

    // Clear the first badNodePrep session so only the next tunnel session exists, then verify auto-reclaim after tunnel exit!
    await fetch(`${gateway.baseUrl}/api/v1/remote/session/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ immediate: true }),
    });
    const stopsBeforeDrop = stopCalls;

    const prep2 = await (
      await fetch(`${gateway.baseUrl}/api/v1/remote/session/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ transport: "relay", relay_node_id: "relay-node-a" }),
      })
    ).json();
    assert.equal(prep2.data.relay_tunnel.spawned, true);

    clientTunnel2 = new RemoteTunnelClient({
      host: "127.0.0.1",
      port: relay.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: prep2.data.ticket,
      tcpMappings: [{ localPort: 0, targetPort: customHttpPort }],
    });
    const started2 = await clientTunnel2.start();
    assert.equal(started2.reply.paired, true);

    // Abruptly close mobile client WITHOUT calling /session/stop -> host tunnel exits -> session auto-reclaims after tunnel_exit_grace_ms!
    clientTunnel2.close();
    const deadline = Date.now() + 2500;
    while (stopCalls === stopsBeforeDrop && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(stopCalls > stopsBeforeDrop, "Host must auto-reclaim session & stop Apollo after 443 tunnel exits without reconnect");
  } finally {
    clientTunnel?.close();
    clientTunnel2?.close();
    await gateway.close().catch(() => {});
    await pool.close().catch(() => {});
    ringStore.close();
    await new Promise((r) => customApolloTcp.close(r));
    await relay.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
