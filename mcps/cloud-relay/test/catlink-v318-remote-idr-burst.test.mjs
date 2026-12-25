import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import EventEmitter from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { CATLINK_BRIDGE_VERSION } from "../src/gateway/routes-social.mjs";
import {
  DualPrioritySender,
  FLAG_HIGH_PRIO,
  FLAG_VIDEO_DROPPABLE,
  RemoteTunnelClient,
  RemoteTunnelHost,
  SENDER_MAX_VIDEO_BYTES,
  SENDER_MAX_VIDEO_FRAMES,
  applyUdpSocketBuffers,
  encodeRelayFrame,
} from "../src/remote-tunnel.mjs";

const TICKET_SECRET = "v318-remote-idr-burst-test-secret-32-bytes";
const MIN_EXPECTED_UDP_BUF = process.platform === "win32" ? 512 * 1024 : 200 * 1024;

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

async function spawnRemoteRelay(binPath, { workDir, secret }) {
  await fs.mkdir(workDir, { recursive: true });
  const proc = spawn(
    binPath,
    [
      "--listen", "127.0.0.1:0",
      "--data-dir", workDir,
      "--ticket-secret", secret,
      "--sni", "catremote-v1.internal",
      "--max-sessions", "4",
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

/**
 * Simple TCP pacing proxy simulating a real cross-city WAN bottleneck (e.g., 12 Mbps = 1.5 MB/s)
 * on the client->upstream direction (Host -> Relay) so real TCP backpressure & priority queues activate.
 */
async function startRateLimitedTcpProxy(targetPort, bytesPerSec) {
  const conns = new Set();
  const srv = net.createServer((downstream) => {
    const upstream = net.connect({ host: "127.0.0.1", port: targetPort });
    conns.add(downstream);
    conns.add(upstream);
    downstream.setNoDelay(true);
    upstream.setNoDelay(true);
    const cleanup = () => {
      conns.delete(downstream);
      conns.delete(upstream);
      try { downstream.destroy(); } catch {}
      try { upstream.destroy(); } catch {}
    };
    downstream.on("error", cleanup);
    upstream.on("error", cleanup);
    downstream.once("close", cleanup);
    upstream.once("close", cleanup);

    // Reverse direction (Relay -> Host) unthrottled; forward direction paced by token bucket
    upstream.pipe(downstream);

    const sliceBytes = Math.max(4096, Math.floor(bytesPerSec / 100)); // ~10ms quantum
    const queue = [];
    let pumping = false;
    let tokens = sliceBytes * 2;
    let lastRefill = performance.now();

    const pump = () => {
      if (pumping || downstream.destroyed || upstream.destroyed) return;
      pumping = true;
      const step = () => {
        if (downstream.destroyed || upstream.destroyed) {
          pumping = false;
          return;
        }
        const now = performance.now();
        tokens = Math.min(sliceBytes * 4, tokens + ((now - lastRefill) / 1000) * bytesPerSec);
        lastRefill = now;
        while (queue.length > 0 && tokens >= 1024) {
          const head = queue[0];
          const take = Math.min(head.length, Math.floor(tokens));
          const chunk = take < head.length ? head.subarray(0, take) : head;
          if (take < head.length) queue[0] = head.subarray(take);
          else queue.shift();
          tokens -= chunk.length;
          upstream.write(chunk);
        }
        if (queue.length > 0) {
          setTimeout(step, 5);
        } else {
          pumping = false;
          if (!downstream.destroyed) downstream.resume();
        }
      };
      step();
    };

    downstream.on("data", (chunk) => {
      queue.push(chunk);
      if (queue.reduce((a, b) => a + b.length, 0) > sliceBytes * 2) {
        downstream.pause();
      }
      pump();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    port: srv.address().port,
    close: async () => {
      for (const s of conns) { try { s.destroy(); } catch {} }
      await new Promise((r) => srv.close(r));
    },
  };
}

test("v3.1.8 version & applyUdpSocketBuffers enlarges bound UDP socket with tier fallback", async () => {
  assert.equal(CATLINK_BRIDGE_VERSION, "3.1.11");

  const sock = dgram.createSocket("udp4");
  try {
    await new Promise((resolve, reject) => {
      sock.once("error", reject);
      sock.bind(0, "127.0.0.1", resolve);
    });
    const res = applyUdpSocketBuffers(sock);
    assert.ok(res.recvBytes >= MIN_EXPECTED_UDP_BUF, `expected recvBytes >= ${MIN_EXPECTED_UDP_BUF}, got ${res.recvBytes}`);
    assert.ok(res.sendBytes >= MIN_EXPECTED_UDP_BUF, `expected sendBytes >= ${MIN_EXPECTED_UDP_BUF}, got ${res.sendBytes}`);
  } finally {
    sock.close();
  }

  // Verify graceful tier fallback when first tiers throw (e.g., restricted kernel rmem_max)
  let recvApplied = 0;
  let sendApplied = 0;
  const fakeSock = {
    setRecvBufferSize(n) {
      if (n > 1024 * 1024) throw new Error("ENOBUFS");
      recvApplied = n;
    },
    setSendBufferSize(n) {
      if (n > 512 * 1024) throw new Error("ENOBUFS");
      sendApplied = n;
    },
    getRecvBufferSize: () => recvApplied,
    getSendBufferSize: () => sendApplied,
  };
  const fb = applyUdpSocketBuffers(fakeSock);
  assert.equal(fb.recvBytes, 1024 * 1024);
  assert.equal(fb.sendBytes, 512 * 1024);
});

test("v3.1.8 DualPrioritySender: 200-pkt IDR 0 drops, isolated high/video cork batching, byte+frame eviction, large-HWM no-deadlock & safe uncork", async () => {
  class MockSocket extends EventEmitter {
    destroyed = false;
    writableNeedDrain = false;
    writableLength = 0;
    corkDepth = 0;
    corkCalls = 0;
    uncorkCalls = 0;
    batches = [];
    currentBatch = null;
    written = [];
    stallNextWrite = false;
    throwOnWrite = false;
    cork() {
      this.corkDepth += 1;
      this.corkCalls += 1;
      this.currentBatch = [];
    }
    uncork() {
      this.corkDepth -= 1;
      this.uncorkCalls += 1;
      if (this.currentBatch) {
        this.batches.push(this.currentBatch);
        this.currentBatch = null;
      }
    }
    write(buf) {
      if (this.throwOnWrite) throw new Error("EPIPE");
      this.written.push(buf);
      if (this.currentBatch) this.currentBatch.push(buf[0]);
      if (this.stallNextWrite) {
        this.writableNeedDrain = true;
        return false;
      }
      return true;
    }
  }

  // 1. Backpressured 200-pkt 2K IDR burst + 2 high-prio frames -> 0 drops, high frames isolated from video cork batch!
  const sock = new MockSocket();
  const sender = new DualPrioritySender(sock);
  sock.stallNextWrite = true;
  sender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("INIT")));
  assert.equal(sock.written.length, 1);

  for (let i = 0; i < 200; i += 1) {
    const payload = Buffer.alloc(1040);
    payload.writeUInt32BE(i, 0);
    sender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, payload));
  }
  assert.equal(sender.droppedVideoCount, 0, "200-pkt IDR burst must never evict under 512-frame / 1.5 MiB cap");

  sender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("CTRL1")));
  sender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("CTRL2")));

  sock.stallNextWrite = false;
  sock.writableNeedDrain = false;
  sock.emit("drain");

  assert.equal(sock.corkDepth, 0, "cork/uncork must remain strictly balanced");
  assert.ok(sock.corkCalls >= 1 && sock.corkCalls === sock.uncorkCalls);
  assert.equal(sock.written.length, 203);
  assert.equal(sock.written[1].subarray(5).toString("utf8"), "CTRL1");
  assert.equal(sock.written[2].subarray(5).toString("utf8"), "CTRL2");
  // First cork batch must contain ONLY high-prio frames (never mixed with video!)
  assert.deepEqual(sock.batches[0], [FLAG_HIGH_PRIO, FLAG_HIGH_PRIO]);
  // Subsequent batches must contain ONLY video frames
  assert.ok(sock.batches.slice(1).every((b) => b.every((f) => f === FLAG_VIDEO_DROPPABLE)));
  assert.equal(sock.written[3].readUInt32BE(5), 0);
  assert.equal(sock.written[202].readUInt32BE(5), 199);

  // 2. Exceeding SENDER_MAX_VIDEO_FRAMES (512) evicts oldest video cleanly
  sock.stallNextWrite = true;
  sender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("STALL2")));
  for (let i = 0; i < SENDER_MAX_VIDEO_FRAMES + 20; i += 1) {
    const payload = Buffer.alloc(64);
    payload.writeUInt32BE(i, 0);
    sender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, payload));
  }
  assert.equal(sender.droppedVideoCount, 20);
  sender.close();

  // 3. Exceeding SENDER_MAX_VIDEO_BYTES (1.5 MiB) with large frames (<512 count) MUST trigger byte eviction!
  const byteSock = new MockSocket();
  const byteSender = new DualPrioritySender(byteSock);
  byteSock.stallNextWrite = true;
  byteSender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("STALL_BYTES")));
  const bigFrameSize = 48 * 1024;
  const countOverBytes = Math.ceil(SENDER_MAX_VIDEO_BYTES / bigFrameSize) + 5; // ~37 frames << 512
  for (let i = 0; i < countOverBytes; i += 1) {
    byteSender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, Buffer.alloc(bigFrameSize, i & 0xff)));
  }
  assert.ok(byteSender.droppedVideoCount >= 5, `expected >= 5 byte-cap evictions, got ${byteSender.droppedVideoCount}`);
  byteSender.close();

  // 4. Large-highWaterMark (1 MiB) Node Writable MUST NOT deadlock when writableLength > 512 KiB with writableNeedDrain=false
  const receivedFrames = [];
  const bigHwmWritable = new Writable({
    highWaterMark: 1024 * 1024,
    write(chunk, _enc, cb) {
      receivedFrames.push(chunk.length);
      setImmediate(cb);
    },
  });
  const bigSender = new DualPrioritySender(bigHwmWritable);
  for (let i = 0; i < 25; i += 1) {
    bigSender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, Buffer.alloc(32 * 1024)));
  }
  bigSender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("AFTER_LARGE_HWM")));
  const bigDeadline = Date.now() + 2_000;
  while (receivedFrames.length < 26 && Date.now() < bigDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(receivedFrames.length, 26, `DualPrioritySender deadlocked on 1MiB HWM writable (${receivedFrames.length}/26)`);
  bigSender.close();

  // 5. Socket.write() exception inside cork batch MUST still uncork cleanly
  const errSock = new MockSocket();
  const errSender = new DualPrioritySender(errSock);
  errSock.stallNextWrite = true;
  errSender.enqueue(FLAG_HIGH_PRIO, encodeRelayFrame(FLAG_HIGH_PRIO, Buffer.from("A")));
  errSender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, Buffer.from("V1")));
  errSender.enqueue(FLAG_VIDEO_DROPPABLE, encodeRelayFrame(FLAG_VIDEO_DROPPABLE, Buffer.from("V2")));
  errSock.stallNextWrite = false;
  errSock.writableNeedDrain = false;
  errSock.throwOnWrite = true;
  errSock.emit("drain");
  assert.equal(errSock.corkDepth, 0, "corkDepth must return to 0 even if write throws");
  errSender.close();
});

test("v3.1.8 Real cat-remote-relay E2E: 3x200-pkt IDR 0% loss, real setImmediate cork batching & 12Mbps WAN backpressure low control RTT", async (t) => {
  const binPath = findRemoteRelayBinary();
  if (!binPath) {
    t.skip("cat-remote-relay binary not built yet");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-v318-idr-"));
  const relay = await spawnRemoteRelay(binPath, { workDir: path.join(tmpDir, "relay"), secret: TICKET_SECRET });
  // Pace Host -> Relay uplink at 12 Mbps (1.5 MB/s) so 200-pkt 2K IDR bursts genuinely exercise TCP backpressure & priority queues
  const pacedProxy = await startRateLimitedTcpProxy(relay.port, 1_500_000);

  const sunshineVideoUdp = dgram.createSocket("udp4");
  const sunshineCtrlUdp = dgram.createSocket("udp4");
  const moonlightVideoUdp = dgram.createSocket("udp4");
  const moonlightCtrlUdp = dgram.createSocket("udp4");
  let hostTunnel = null;
  let clientTunnel = null;

  try {
    await Promise.all([
      new Promise((r) => sunshineVideoUdp.bind(0, "127.0.0.1", r)),
      new Promise((r) => sunshineCtrlUdp.bind(0, "127.0.0.1", r)),
      new Promise((r) => moonlightVideoUdp.bind(0, "127.0.0.1", r)),
      new Promise((r) => moonlightCtrlUdp.bind(0, "127.0.0.1", r)),
    ]);
    applyUdpSocketBuffers(sunshineVideoUdp);
    applyUdpSocketBuffers(sunshineCtrlUdp);
    applyUdpSocketBuffers(moonlightVideoUdp);
    applyUdpSocketBuffers(moonlightCtrlUdp);

    const videoPort = sunshineVideoUdp.address().port;
    const ctrlPort = sunshineCtrlUdp.address().port;
    const prebindReceived = [];
    let hostVideoPeer = null;
    sunshineVideoUdp.on("message", (msg, rinfo) => {
      hostVideoPeer = rinfo;
      if (msg.subarray(0, 4).toString("ascii") === "PRE:") {
        prebindReceived.push(msg.toString("ascii"));
      }
    });
    // High-priority control UDP echoes immediately from Host -> Relay -> Client
    sunshineCtrlUdp.on("message", (msg, rinfo) => {
      sunshineCtrlUdp.send(msg, rinfo.port, rinfo.address);
    });

    const receivedIds = new Set();
    moonlightVideoUdp.on("message", (msg) => {
      if (msg.length >= 8 && msg.subarray(0, 4).toString("ascii") === "IDR_") {
        receivedIds.add(msg.readUInt32BE(4));
      }
    });

    const ctrlSentAt = new Map();
    const ctrlRtts = [];
    moonlightCtrlUdp.on("message", (msg) => {
      if (msg.length >= 8 && msg.subarray(0, 4).toString("ascii") === "CTL_") {
        const id = msg.readUInt32BE(4);
        const t0 = ctrlSentAt.get(id);
        if (t0 !== undefined) {
          ctrlRtts.push(performance.now() - t0);
          ctrlSentAt.delete(id);
        }
      }
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const sid = `rsess_v318_idr_${crypto.randomBytes(4).toString("hex")}`;
    const hostTicket = signTicket(TICKET_SECRET, { sid, role: "host", iat: nowSec - 2, exp: nowSec + 60, cap_kbps: 20_000 });
    const clientTicket = signTicket(TICKET_SECRET, { sid, role: "client", iat: nowSec - 2, exp: nowSec + 60, cap_kbps: 20_000 });

    hostTunnel = new RemoteTunnelHost({
      host: "127.0.0.1",
      port: pacedProxy.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: hostTicket,
      allowedTcpPorts: [],
      allowedUdpPorts: [videoPort, ctrlPort],
      videoUdpPort: videoPort,
    });
    clientTunnel = new RemoteTunnelClient({
      host: "127.0.0.1",
      port: relay.port,
      sni: "catremote-v1.internal",
      certSha256: relay.certSha256,
      ticket: clientTicket,
      tcpMappings: [],
      udpMappings: [
        { localPort: 0, targetPort: videoPort },
        { localPort: 0, targetPort: ctrlPort },
      ],
      videoUdpPort: videoPort,
    });

    const [, clientStart] = await Promise.all([hostTunnel.start(), clientTunnel.start()]);
    const localVideoPort = clientStart.boundUdp[videoPort];
    const localCtrlPort = clientStart.boundUdp[ctrlPort];

    // 1. Fire 5 immediate pre-bind packets to prove ordered delivery strictly after bind + 4MiB buffer setup
    for (let i = 0; i < 5; i += 1) {
      moonlightVideoUdp.send(Buffer.from(`PRE:${i}`), localVideoPort, "127.0.0.1");
    }
    const preDeadline = Date.now() + 3_000;
    while (prebindReceived.length < 5 && Date.now() < preDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(prebindReceived, ["PRE:0", "PRE:1", "PRE:2", "PRE:3", "PRE:4"]);
    assert.ok(hostVideoPeer, "Sunshine must see host tunnel UDP peer");

    const hostTeleBefore = hostTunnel.getTelemetry();
    const clientTeleBefore = clientTunnel.getTelemetry();
    assert.ok(hostTeleBefore.udpRecvBufferBytes >= MIN_EXPECTED_UDP_BUF, `host udpRecv=${hostTeleBefore.udpRecvBufferBytes}`);
    assert.ok(clientTeleBefore.udpSendBufferBytes >= MIN_EXPECTED_UDP_BUF, `client udpSend=${clientTeleBefore.udpSendBufferBytes}`);

    // Warm up control UDP mapping
    const warmBuf = Buffer.alloc(8);
    warmBuf.write("CTL_", 0, "ascii");
    warmBuf.writeUInt32BE(999999, 4);
    ctrlSentAt.set(999999, performance.now());
    moonlightCtrlUdp.send(warmBuf, localCtrlPort, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 40));
    ctrlRtts.length = 0;

    // 2. Fire 3 consecutive 200-packet (208 KiB each) 2K IDR bursts under 12 Mbps uplink cap while probing high-prio control RTT
    let seq = 0;
    let ctrlId = 0;
    for (let burst = 0; burst < 3; burst += 1) {
      for (let i = 0; i < 200; i += 1) {
        const pkt = Buffer.alloc(1040, 0x5a);
        pkt.write("IDR_", 0, "ascii");
        pkt.writeUInt32BE(seq, 4);
        seq += 1;
        sunshineVideoUdp.send(pkt, hostVideoPeer.port, hostVideoPeer.address);
      }
      // Probe high-priority control RTT right in the middle of the video burst drain!
      for (let c = 0; c < 3; c += 1) {
        await new Promise((r) => setTimeout(r, 45));
        const cid = ctrlId++;
        const cbuf = Buffer.alloc(64);
        cbuf.write("CTL_", 0, "ascii");
        cbuf.writeUInt32BE(cid, 4);
        ctrlSentAt.set(cid, performance.now());
        moonlightCtrlUdp.send(cbuf, localCtrlPort, "127.0.0.1");
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    const rxDeadline = Date.now() + 5_000;
    while ((receivedIds.size < 600 || ctrlRtts.length < 9) && Date.now() < rxDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const hostTele = hostTunnel.getTelemetry();
    const maxCtrlRtt = Math.max(...ctrlRtts);
    assert.equal(receivedIds.size, 600, `Expected 600/600 IDR packets (0% loss), got ${receivedIds.size}/600`);
    assert.equal(hostTele.droppedVideoCount, 0, `Expected 0 sender drops, got ${hostTele.droppedVideoCount}`);
    assert.ok(hostTele.corkBatches >= 3, `Expected real setImmediate cork/uncork batching (>=3), got ${hostTele.corkBatches}`);
    assert.equal(ctrlRtts.length, 9, `Expected all 9 high-prio control probes to return, got ${ctrlRtts.length}`);
    assert.ok(
      maxCtrlRtt < 140,
      `High-prio control RTT must stay bounded under 12Mbps video burst (64KiB TLS write HWM), got max=${maxCtrlRtt.toFixed(1)}ms [${ctrlRtts.map((x) => x.toFixed(0)).join(",")}]`
    );
  } finally {
    clientTunnel?.close();
    hostTunnel?.close();
    sunshineVideoUdp.close();
    sunshineCtrlUdp.close();
    moonlightVideoUdp.close();
    moonlightCtrlUdp.close();
    await pacedProxy.close();
    await relay.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
