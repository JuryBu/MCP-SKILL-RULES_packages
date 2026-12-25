import crypto from "node:crypto";
import dgram from "node:dgram";
import EventEmitter from "node:events";
import net from "node:net";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { createRelayError } from "./protocol.mjs";
import { sha256Hex, timingSafeEqualHex } from "./crypto.mjs";

export const REMOTE_WIRE_MAGIC = Buffer.from("CRMT1\0", "ascii");
export const FLAG_HIGH_PRIO = 0x00;
export const FLAG_VIDEO_DROPPABLE = 0x01;
export const FLAG_PING = 0x80;
export const FLAG_PONG = 0x81;

export const MUX_OP_TCP_OPEN = 0x01;
export const MUX_OP_TCP_DATA = 0x02;
export const MUX_OP_TCP_CLOSE = 0x03;
export const MUX_OP_UDP_DGRAM = 0x04;

export const MAX_DATA_FRAME_BYTES = 65_536;
export const MUX_HEADER_BYTES = 8;
export const MAX_MUX_BODY_BYTES = MAX_DATA_FRAME_BYTES - MUX_HEADER_BYTES;
export const MAX_UDP_PAYLOAD_BYTES = 65_507; // IPv4 UDP safe payload max

// Strict loopback-only Apollo/Sunshine port allowlists (zero arbitrary internal port forwarding!)
export const DEFAULT_ALLOWED_TCP_PORTS = Object.freeze([47984, 47989, 48010]);
export const DEFAULT_ALLOWED_UDP_PORTS = Object.freeze([47998, 47999, 48000, 48002, 48010]);
export const DEFAULT_VIDEO_UDP_PORT = 47998;

export const UDP_SOCKET_BUFFER_TIERS = Object.freeze([
  4 * 1024 * 1024,
  2 * 1024 * 1024,
  1 * 1024 * 1024,
  512 * 1024,
]);
export const TLS_SOCKET_WRITE_HIGH_WATER_BYTES = 64 * 1024;
export const TLS_SOCKET_READ_HIGH_WATER_BYTES = 256 * 1024;
export const SENDER_MAX_VIDEO_FRAMES = 512;
export const SENDER_MAX_VIDEO_BYTES = 1536 * 1024; // 1.5 MiB (~7.5x full 2K IDR burst)

const SENDER_MAX_HIGH_FRAMES = 256;
const SENDER_FLUSH_BATCH_FRAMES = 32;
const SENDER_FLUSH_BATCH_BYTES = 32 * 1024;
const SENDER_VIDEO_MICROBATCH_BYTES = 16 * 1024;
const MAX_UDP_PREBIND_QUEUE = 64;
const KEEPALIVE_PING_MS = 25_000;
const DEFAULT_INBOUND_TIMEOUT_MS = 60_000;
const UDP_IDLE_REAP_MS = 15 * 60 * 1000; // 15m (never kills silent audio streams during pauses)

/**
 * Enlarges UDP SO_RCVBUF / SO_SNDBUF on an already-bound dgram socket using graceful tier fallback.
 * Must be called strictly AFTER bind/listening completes (Windows throws EBADF on unbound sockets).
 */
export function applyUdpSocketBuffers(sock, tiers = UDP_SOCKET_BUFFER_TIERS) {
  let recvBytes = 0;
  let sendBytes = 0;
  for (const size of tiers) {
    try {
      sock.setRecvBufferSize(size);
      break;
    } catch {}
  }
  for (const size of tiers) {
    try {
      sock.setSendBufferSize(size);
      break;
    } catch {}
  }
  try {
    recvBytes = sock.getRecvBufferSize();
  } catch {}
  try {
    sendBytes = sock.getSendBufferSize();
  } catch {}
  return { recvBytes, sendBytes };
}

function filterValidPorts(ports) {
  const out = new Set();
  for (const raw of ports ?? []) {
    const p = Number(raw);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) out.add(p);
  }
  return out;
}

export function encodeRelayFrame(flags, payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? "");
  if (buf.length > MAX_DATA_FRAME_BYTES) {
    throw createRelayError("FRAME_TOO_LARGE", `Remote relay frame (${buf.length}B) exceeds ${MAX_DATA_FRAME_BYTES}B`);
  }
  const out = Buffer.allocUnsafe(5 + buf.length);
  out[0] = flags & 0xff;
  out.writeUInt32BE(buf.length, 1);
  if (buf.length > 0) buf.copy(out, 5);
  return out;
}

export function encodeMuxPayload(op, targetPort, streamId, bodyBuf = null) {
  const body = bodyBuf ? (Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf)) : Buffer.alloc(0);
  if (body.length > MAX_MUX_BODY_BYTES) {
    throw createRelayError("MUX_BODY_TOO_LARGE", `Mux payload (${body.length}B) exceeds ${MAX_MUX_BODY_BYTES}B`);
  }
  const out = Buffer.allocUnsafe(MUX_HEADER_BYTES + body.length);
  out[0] = op & 0xff;
  out[1] = 0;
  out.writeUInt16BE(targetPort & 0xffff, 2);
  out.writeUInt32BE(streamId >>> 0, 4);
  if (body.length > 0) body.copy(out, MUX_HEADER_BYTES);
  return out;
}

/** Single-allocation relay+mux encoder for hot 120fps streaming path. */
export function encodeMuxRelayFrame(flags, op, targetPort, streamId, bodyBuf = null) {
  const body = bodyBuf ? (Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf)) : Buffer.alloc(0);
  if (body.length > MAX_MUX_BODY_BYTES) {
    throw createRelayError("MUX_BODY_TOO_LARGE", `Mux payload (${body.length}B) exceeds ${MAX_MUX_BODY_BYTES}B`);
  }
  const payloadLen = MUX_HEADER_BYTES + body.length;
  const out = Buffer.allocUnsafe(5 + payloadLen);
  out[0] = flags & 0xff;
  out.writeUInt32BE(payloadLen, 1);
  out[5] = op & 0xff;
  out[6] = 0;
  out.writeUInt16BE(targetPort & 0xffff, 7);
  out.writeUInt32BE(streamId >>> 0, 9);
  if (body.length > 0) body.copy(out, 13);
  return out;
}

export function decodeMuxPayload(payloadBuf) {
  if (!Buffer.isBuffer(payloadBuf) || payloadBuf.length < MUX_HEADER_BYTES) return null;
  return {
    op: payloadBuf[0],
    targetPort: payloadBuf.readUInt16BE(2),
    streamId: payloadBuf.readUInt32BE(4),
    body: payloadBuf.subarray(MUX_HEADER_BYTES),
  };
}

/**
 * Chunk-list frame decoder avoiding O(N^2) Buffer.concat CPU/GC amplification on fragmented inputs.
 */
class RelayFrameDecoder {
  #chunks = [];
  #total = 0;
  #offset = 0;

  #peekBytes(count) {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    let chunkIdx = 0;
    let off = this.#offset;
    while (written < count) {
      const c = this.#chunks[chunkIdx];
      const avail = c.length - off;
      const take = Math.min(avail, count - written);
      c.copy(out, written, off, off + take);
      written += take;
      chunkIdx += 1;
      off = 0;
    }
    return out;
  }

  #consume(count) {
    let rem = count;
    while (rem > 0) {
      const first = this.#chunks[0];
      const avail = first.length - this.#offset;
      if (rem < avail) {
        this.#offset += rem;
        this.#total -= rem;
        return;
      }
      rem -= avail;
      this.#total -= avail;
      this.#chunks.shift();
      this.#offset = 0;
    }
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return [];
    this.#chunks.push(chunk);
    this.#total += chunk.length;
    const frames = [];
    while (this.#total >= 5) {
      const hdr = this.#peekBytes(5);
      const flags = hdr[0];
      const len = hdr.readUInt32BE(1);
      if (len > MAX_DATA_FRAME_BYTES) {
        throw createRelayError("FRAME_TOO_LARGE", `Inbound relay frame length ${len} exceeds max ${MAX_DATA_FRAME_BYTES}`);
      }
      if (this.#total < 5 + len) break;
      this.#consume(5);
      const payload = len > 0 ? this.#peekBytes(len) : Buffer.alloc(0);
      if (len > 0) this.#consume(len);
      frames.push({ flags, payload });
    }
    return frames;
  }
}

/**
 * Dual-priority outbound writer matching Rust `PriorityQueue` semantics on Node.js side:
 * - Prevents Node TLSSocket FIFO write buffer bloat / OOM under 5G congestion.
 * - Preserves full 2K@120fps IDR bursts (512 frames / 1.5 MiB) while still evicting stale video under real congestion.
 * - Coalesces burst video frames via cork()/uncork() & microbatching so each TLS 1.3 record carries up to 16-32 KiB.
 * - Applies pause/resume backpressure to local TCP producers when high-priority queue fills.
 */
export class DualPrioritySender {
  #socket;
  #highQueue = [];
  #highHead = 0;
  #videoQueue = [];
  #videoHead = 0;
  #videoBytes = 0;
  #draining = false;
  #flushImmediateId = null;
  #closed = false;
  #onBackpressureChange;
  #backpressured = false;
  #droppedVideoCount = 0;
  #sentVideoCount = 0;
  #sentHighCount = 0;
  #corkBatches = 0;
  #peakVideoQueueLen = 0;
  #peakVideoQueueBytes = 0;
  #onDrainBound;

  constructor(socket, { onBackpressureChange = null } = {}) {
    this.#socket = socket;
    this.#onBackpressureChange = typeof onBackpressureChange === "function" ? onBackpressureChange : null;
    this.#onDrainBound = () => {
      this.#draining = false;
      this.#flush();
    };
    socket.on("drain", this.#onDrainBound);
  }

  get #highLen() {
    return this.#highQueue.length - this.#highHead;
  }

  get #videoLen() {
    return this.#videoQueue.length - this.#videoHead;
  }

  #shiftHigh() {
    const item = this.#highQueue[this.#highHead];
    this.#highQueue[this.#highHead] = undefined;
    this.#highHead += 1;
    if (this.#highHead === this.#highQueue.length) {
      this.#highQueue.length = 0;
      this.#highHead = 0;
    } else if (this.#highHead >= 64 && this.#highHead * 2 >= this.#highQueue.length) {
      this.#highQueue = this.#highQueue.slice(this.#highHead);
      this.#highHead = 0;
    }
    return item;
  }

  #shiftVideo() {
    const buf = this.#videoQueue[this.#videoHead];
    this.#videoQueue[this.#videoHead] = undefined;
    this.#videoHead += 1;
    if (this.#videoHead === this.#videoQueue.length) {
      this.#videoQueue.length = 0;
      this.#videoHead = 0;
    } else if (this.#videoHead >= 64 && this.#videoHead * 2 >= this.#videoQueue.length) {
      this.#videoQueue = this.#videoQueue.slice(this.#videoHead);
      this.#videoHead = 0;
    }
    return buf;
  }

  get droppedVideoCount() {
    return this.#droppedVideoCount;
  }

  get isBackpressured() {
    return this.#backpressured;
  }

  getStats() {
    return {
      droppedVideoCount: this.#droppedVideoCount,
      sentVideoCount: this.#sentVideoCount,
      sentHighCount: this.#sentHighCount,
      corkBatches: this.#corkBatches,
      peakVideoQueueLen: this.#peakVideoQueueLen,
      peakVideoQueueBytes: this.#peakVideoQueueBytes,
    };
  }

  #setBackpressure(active) {
    if (this.#backpressured === active) return;
    this.#backpressured = active;
    try { this.#onBackpressureChange?.(active); } catch {}
  }

  #cancelMicrobatchFlush() {
    if (this.#flushImmediateId !== null) {
      clearImmediate(this.#flushImmediateId);
      this.#flushImmediateId = null;
    }
  }

  #scheduleMicrobatchFlush() {
    if (this.#flushImmediateId !== null || this.#closed || this.#draining) return;
    // Use setImmediate (libuv check phase) rather than queueMicrotask so all UDP datagrams
    // drained in the same I/O poll cycle coalesce into one cork()/uncork() TLS batch (~0.05ms overhead).
    this.#flushImmediateId = setImmediate(() => {
      this.#flushImmediateId = null;
      this.#flush();
    });
    this.#flushImmediateId.unref?.();
  }

  enqueue(flags, encodedFrameBuf, dropStreamId = null) {
    if (this.#closed || !this.#socket || this.#socket.destroyed) return false;
    if (flags === FLAG_VIDEO_DROPPABLE) {
      const len = encodedFrameBuf.length;
      while (
        this.#videoLen >= SENDER_MAX_VIDEO_FRAMES ||
        (this.#videoBytes + len > SENDER_MAX_VIDEO_BYTES && this.#videoLen > 0)
      ) {
        const evicted = this.#shiftVideo();
        this.#videoBytes = Math.max(0, this.#videoBytes - evicted.length);
        this.#droppedVideoCount += 1;
      }
      this.#videoQueue.push(encodedFrameBuf);
      this.#videoBytes += len;
      if (this.#videoLen > this.#peakVideoQueueLen) this.#peakVideoQueueLen = this.#videoLen;
      if (this.#videoBytes > this.#peakVideoQueueBytes) this.#peakVideoQueueBytes = this.#videoBytes;
      if (!this.#draining) {
        if (this.#videoBytes >= SENDER_VIDEO_MICROBATCH_BYTES || this.#videoLen >= SENDER_FLUSH_BATCH_FRAMES) {
          this.#flush();
        } else {
          this.#scheduleMicrobatchFlush();
        }
      }
      return true;
    }

    this.#highQueue.push({ buf: encodedFrameBuf, dropStreamId });
    if (this.#highLen >= SENDER_MAX_HIGH_FRAMES) {
      this.#setBackpressure(true);
    }
    this.#flush();
    return true;
  }

  dropStreamData(streamId) {
    if (this.#closed || streamId == null || this.#highLen === 0) return 0;
    let dropped = 0;
    const kept = [];
    for (let i = this.#highHead; i < this.#highQueue.length; i += 1) {
      const item = this.#highQueue[i];
      if (item.dropStreamId === streamId) {
        dropped += 1;
      } else {
        kept.push(item);
      }
    }
    this.#highQueue = kept;
    this.#highHead = 0;
    if (this.#backpressured && this.#highLen < Math.floor(SENDER_MAX_HIGH_FRAMES / 4)) {
      this.#setBackpressure(false);
    }
    return dropped;
  }

  #flush() {
    this.#cancelMicrobatchFlush();
    if (this.#closed || this.#draining || !this.#socket || this.#socket.destroyed) return;
    const canCork = typeof this.#socket.cork === "function" && typeof this.#socket.uncork === "function";
    while (this.#highLen > 0 || this.#videoLen > 0) {
      if (this.#socket.writableNeedDrain) {
        this.#draining = true;
        if (this.#highLen >= Math.floor(SENDER_MAX_HIGH_FRAMES / 2)) {
          this.#setBackpressure(true);
        }
        return;
      }
      // Never mix high-priority control/audio/PONG frames into a large video TLS record
      const batchIsHigh = this.#highLen > 0;
      const eligibleCount = batchIsHigh ? this.#highLen : this.#videoLen;
      const useCork = canCork && eligibleCount >= 2;
      let batchFrames = 0;
      let batchBytes = 0;
      let hitBackpressure = false;
      let failed = false;

      if (useCork) {
        this.#socket.cork();
        this.#corkBatches += 1;
      }
      try {
        while (
          (batchIsHigh ? this.#highLen > 0 : this.#videoLen > 0 && this.#highLen === 0) &&
          batchFrames < SENDER_FLUSH_BATCH_FRAMES &&
          batchBytes < SENDER_FLUSH_BATCH_BYTES
        ) {
          let nextBuf;
          if (batchIsHigh) {
            nextBuf = this.#shiftHigh().buf;
            this.#sentHighCount += 1;
          } else {
            nextBuf = this.#shiftVideo();
            this.#videoBytes = Math.max(0, this.#videoBytes - nextBuf.length);
            this.#sentVideoCount += 1;
          }
          batchFrames += 1;
          batchBytes += nextBuf.length;
          const ok = this.#socket.write(nextBuf);
          if (!ok || this.#socket.writableNeedDrain) {
            hitBackpressure = true;
            break;
          }
          if (!useCork) break;
        }
      } catch {
        failed = true;
      } finally {
        if (useCork && this.#socket && !this.#socket.destroyed) {
          try { this.#socket.uncork(); } catch {}
        }
      }

      if (failed) {
        this.close();
        return;
      }
      if (hitBackpressure && this.#socket.writableNeedDrain) {
        this.#draining = true;
        if (this.#highLen >= Math.floor(SENDER_MAX_HIGH_FRAMES / 2)) {
          this.#setBackpressure(true);
        }
        return;
      }
    }
    this.#setBackpressure(false);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelMicrobatchFlush();
    this.#socket?.off?.("drain", this.#onDrainBound);
    this.#highQueue.length = 0;
    this.#highHead = 0;
    this.#videoQueue.length = 0;
    this.#videoHead = 0;
    this.#videoBytes = 0;
    this.#setBackpressure(false);
  }
}

/**
 * Connects to `cat-remote-relay` over TLS 1.3 with mandatory leaf cert SHA-256 pinning,
 * registers data handlers strictly AFTER pin verification, sends the stateless handshake,
 * and resolves once paired with the remote peer.
 */
export async function connectRemoteRelay({
  host,
  port = 443,
  sni = "catremote-v1.internal",
  certSha256,
  role,
  ticket,
  connectTimeoutMs = 8_000,
  pairTimeoutMs = 30_000,
  signal = null,
}) {
  const expectedPin = String(certSha256 ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedPin)) {
    throw createRelayError("CERT_PIN_INVALID", "connectRemoteRelay requires a valid 64-hex certSha256 pin");
  }
  const cleanSni = String(sni ?? "").trim();
  if (!cleanSni || net.isIP(cleanSni) !== 0) {
    throw createRelayError("SNI_INVALID", "connectRemoteRelay requires a valid DNS SNI hostname");
  }
  if (role !== "host" && role !== "client") {
    throw createRelayError("ROLE_INVALID", "role must be 'host' or 'client'");
  }
  if (signal?.aborted) {
    throw createRelayError("RELAY_ABORTED", "Remote relay connection aborted");
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let pinVerified = false;
    let paired = false;
    let handshakeBuf = Buffer.alloc(0);
    let activeTimer = null;

    let socket = null;
    const onAbort = () => {
      fail(createRelayError("RELAY_ABORTED", "Remote relay connection aborted"), socket);
    };
    const detachAbort = () => {
      if (signal && typeof signal.removeEventListener === "function") {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
    };

    const fail = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(activeTimer);
      detachAbort();
      try { sock?.destroy(); } catch {}
      reject(err);
    };

    socket = tls.connect({
      host,
      port: Number(port),
      servername: cleanSni,
      minVersion: "TLSv1.3",
      rejectUnauthorized: false, // Enforced below via strict leaf certificate SHA-256 pin before any I/O
      ALPNProtocols: [],
      writableHighWaterMark: TLS_SOCKET_WRITE_HIGH_WATER_BYTES,
      readableHighWaterMark: TLS_SOCKET_READ_HIGH_WATER_BYTES,
    });

    activeTimer = setTimeout(
      () => fail(createRelayError("RELAY_CONNECT_TIMEOUT", "Timed out connecting to remote relay"), socket),
      connectTimeoutMs
    );
    activeTimer.unref?.();

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    const onHandshakeData = (chunk) => {
      if (!pinVerified || paired || settled) return;
      if (handshakeBuf.length + chunk.length > 8192) {
        fail(createRelayError("RELAY_HANDSHAKE_INVALID", "Handshake reply exceeded 8 KiB cap"), socket);
        return;
      }
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      if (handshakeBuf.length < 4) return;
      const replyLen = handshakeBuf.readUInt32BE(0);
      if (replyLen === 0 || replyLen > 4096) {
        fail(createRelayError("RELAY_HANDSHAKE_INVALID", "Invalid remote relay reply length"), socket);
        return;
      }
      if (handshakeBuf.length < 4 + replyLen) return;
      const jsonBytes = handshakeBuf.subarray(4, 4 + replyLen);
      const trailing = Buffer.from(handshakeBuf.subarray(4 + replyLen));
      let reply;
      try {
        reply = JSON.parse(jsonBytes.toString("utf8"));
      } catch {
        fail(createRelayError("RELAY_HANDSHAKE_INVALID", "Malformed remote relay handshake reply"), socket);
        return;
      }
      if (!reply?.ok || !reply?.paired) {
        fail(
          createRelayError(reply?.error_code || "RELAY_REJECTED", reply?.error_message || "Remote relay rejected session"),
          socket
        );
        return;
      }
      paired = true;
      settled = true;
      clearTimeout(activeTimer);
      detachAbort();
      socket.off("data", onHandshakeData);
      resolve({ socket, reply, trailing });
    };

    socket.once("error", (err) => fail(err, socket));
    socket.once("close", () => {
      if (!settled) fail(createRelayError("RELAY_CLOSED_PREMATURELY", "Remote relay closed before pairing"), socket);
    });

    socket.once("secureConnect", () => {
      if (settled) return;
      const peerCert = socket.getPeerCertificate(false);
      const rawDer = peerCert?.raw;
      if (!Buffer.isBuffer(rawDer) || rawDer.length === 0) {
        fail(createRelayError("CERT_PIN_MISSING", "Remote relay did not present a leaf certificate"), socket);
        return;
      }
      const actualPin = sha256Hex(rawDer);
      if (!timingSafeEqualHex(actualPin, expectedPin)) {
        fail(
          createRelayError("CERT_PIN_MISMATCH", `Remote relay cert pin mismatch (expected ${expectedPin.slice(0, 12)}, got ${actualPin.slice(0, 12)})`),
          socket
        );
        return;
      }
      pinVerified = true;
      socket.setNoDelay(true);
      clearTimeout(activeTimer);
      activeTimer = setTimeout(
        () => fail(createRelayError("RELAY_PAIR_TIMEOUT", "Timed out waiting for peer pairing on remote relay"), socket),
        pairTimeoutMs
      );
      activeTimer.unref?.();

      // Bind data handler strictly AFTER certificate pin verification succeeds!
      socket.on("data", onHandshakeData);

      const hsBody = Buffer.from(JSON.stringify({ role, ticket }), "utf8");
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32BE(hsBody.length, 0);
      socket.write(Buffer.concat([REMOTE_WIRE_MAGIC, lenBuf, hsBody]));
    });
  });
}

/**
 * Pure user-space zero-TUN Host Tunnel agent (runs as an isolated short-lived process per 5G relay session,
 * strictly outside CatLink-Bridge's 96 MiB memory cap).
 */
export class RemoteTunnelHost extends EventEmitter {
  #relayOpts;
  #allowedTcpPorts;
  #allowedUdpPorts;
  #videoUdpPort;
  #maxTcpStreams;
  #maxUdpSockets;
  #socket = null;
  #sender = null;
  #decoder = new RelayFrameDecoder();
  #tcpStreams = new Map(); // streamId -> net.Socket
  #pausedStreams = new Map(); // streamId -> { sock, onDrain } (ref-counted backpressure on #socket)
  #closingTcp = new Set(); // half-closed sockets tracked until full close
  #udpSockets = new Map(); // `${targetPort}:${streamId}` -> { sock, targetPort, streamId, lastActiveMs, bound, pendingSends, udpBuffers }
  #udpBufferStats = { recvBytes: 0, sendBytes: 0 };
  #lastSenderStats = { droppedVideoCount: 0, sentVideoCount: 0, sentHighCount: 0, corkBatches: 0, peakVideoQueueLen: 0, peakVideoQueueBytes: 0 };
  #udpSweepTimer = null;
  #keepaliveTimer = null;
  #watchdogTimer = null;
  #keepalivePingMs;
  #inboundTimeoutMs;
  #lastInboundAtMs = 0;
  #abortController = new AbortController();
  #closed = false;

  constructor({
    host,
    port = 443,
    sni = "catremote-v1.internal",
    certSha256,
    ticket,
    allowedTcpPorts = DEFAULT_ALLOWED_TCP_PORTS,
    allowedUdpPorts = DEFAULT_ALLOWED_UDP_PORTS,
    videoUdpPort = DEFAULT_VIDEO_UDP_PORT,
    maxTcpStreams = 32,
    maxUdpSockets = 32,
    connectTimeoutMs = 8_000,
    pairTimeoutMs = 30_000,
    keepalivePingMs = KEEPALIVE_PING_MS,
    inboundTimeoutMs = DEFAULT_INBOUND_TIMEOUT_MS,
  }) {
    super();
    this.#relayOpts = { host, port, sni, certSha256, role: "host", ticket, connectTimeoutMs, pairTimeoutMs };
    this.#allowedTcpPorts = filterValidPorts(allowedTcpPorts);
    this.#allowedUdpPorts = filterValidPorts(allowedUdpPorts);
    this.#videoUdpPort = Number(videoUdpPort);
    this.#maxTcpStreams = Math.max(4, Math.min(128, Number(maxTcpStreams) || 32));
    this.#maxUdpSockets = Math.max(4, Math.min(128, Number(maxUdpSockets) || 32));
    this.#keepalivePingMs = Math.max(100, Number(keepalivePingMs) || KEEPALIVE_PING_MS);
    this.#inboundTimeoutMs = Number(inboundTimeoutMs) === 0 ? 0 : Math.max(200, Number(inboundTimeoutMs) || DEFAULT_INBOUND_TIMEOUT_MS);
  }

  get droppedVideoCount() {
    return this.#sender?.droppedVideoCount ?? this.#lastSenderStats.droppedVideoCount;
  }

  getTelemetry() {
    const s = this.#sender ? this.#sender.getStats() : this.#lastSenderStats;
    return {
      ...s,
      udpRecvBufferBytes: this.#udpBufferStats.recvBytes,
      udpSendBufferBytes: this.#udpBufferStats.sendBytes,
    };
  }

  get isClosed() {
    return this.#closed;
  }

  get pausedStreamCount() {
    return this.#pausedStreams.size;
  }

  get isRelayPaused() {
    return Boolean(this.#socket?.isPaused?.());
  }

  #pauseRelayForStream(streamId, sock) {
    if (this.#closed || !this.#socket || this.#socket.destroyed) return;
    if (!sock || sock.destroyed || sock.writableEnded || sock.writableFinished || sock.errored) return;
    if (this.#tcpStreams.get(streamId) !== sock) return;
    if (this.#pausedStreams.has(streamId)) return;
    const onDrain = () => this.#releaseRelayPause(streamId, sock);
    this.#pausedStreams.set(streamId, { sock, onDrain });
    sock.once("drain", onDrain);
    if (this.#pausedStreams.size === 1) {
      this.#socket.pause();
    }
  }

  #releaseRelayPause(streamId, expectedSock = null) {
    const paused = this.#pausedStreams.get(streamId);
    if (!paused) return;
    if (expectedSock && paused.sock !== expectedSock) return;
    this.#pausedStreams.delete(streamId);
    try { paused.sock?.off?.("drain", paused.onDrain); } catch {}
    if (this.#pausedStreams.size === 0 && !this.#closed && this.#socket && !this.#socket.destroyed) {
      this.#socket.resume();
    }
  }

  async start() {
    try {
      if (this.#closed) {
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelHost is already closed");
      }
      const { socket, reply, trailing } = await connectRemoteRelay({
        ...this.#relayOpts,
        signal: this.#abortController.signal,
      });
      if (this.#closed || socket.destroyed) {
        try { socket.destroy(); } catch {}
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelHost closed during startup");
      }
      this.#socket = socket;
      this.#sender = new DualPrioritySender(socket, {
        onBackpressureChange: (paused) => {
          for (const s of this.#tcpStreams.values()) {
            if (!s.destroyed) {
              if (paused) s.pause();
              else s.resume();
            }
          }
        },
      });
      socket.on("data", (chunk) => this.#onRelayData(chunk));
      socket.once("close", () => this.close());
      socket.once("error", () => this.close());

      this.#udpSweepTimer = setInterval(() => {
        const now = Date.now();
        for (const [k, entry] of this.#udpSockets.entries()) {
          if (now - entry.lastActiveMs > UDP_IDLE_REAP_MS) {
            this.#udpSockets.delete(k);
            try { entry.sock.close(); } catch {}
          }
        }
      }, 60_000);
      this.#udpSweepTimer.unref?.();

      this.#keepaliveTimer = setInterval(() => {
        if (!this.#closed) {
          this.#sender?.enqueue(FLAG_PING, encodeRelayFrame(FLAG_PING, Buffer.from("ka")));
        }
      }, this.#keepalivePingMs);
      this.#keepaliveTimer.unref?.();

      this.#lastInboundAtMs = Date.now();
      if (this.#inboundTimeoutMs > 0) {
        const checkMs = Math.max(50, Math.min(10_000, Math.floor(this.#inboundTimeoutMs / 3)));
        this.#watchdogTimer = setInterval(() => {
          if (this.#closed) return;
          const idleMs = Date.now() - this.#lastInboundAtMs;
          if (idleMs > this.#inboundTimeoutMs) {
            this.emit("inbound_timeout", { idleMs, timeoutMs: this.#inboundTimeoutMs });
            this.close();
          }
        }, checkMs);
        this.#watchdogTimer.unref?.();
      }

      if (trailing.length > 0) this.#onRelayData(trailing);
      if (this.#closed) {
        this.#disposeResources();
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelHost closed while processing trailing frames");
      }
      return reply;
    } catch (err) {
      this.#disposeResources();
      this.close();
      throw err;
    }
  }

  #sendMux(flags, op, targetPort, streamId, body = null) {
    if (this.#closed || !this.#sender) return false;
    const dropId = op === MUX_OP_TCP_DATA ? streamId : null;
    return this.#sender.enqueue(flags, encodeMuxRelayFrame(flags, op, targetPort, streamId, body), dropId);
  }

  #onRelayData(chunk) {
    if (this.#closed) return;
    this.#lastInboundAtMs = Date.now();
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.close();
      return;
    }
    for (const f of frames) {
      if (this.#closed) break;
      if (f.flags === FLAG_PONG) {
        this.emit("pong", f.payload);
        continue;
      }
      if (f.flags === FLAG_PING) continue;
      const mux = decodeMuxPayload(f.payload);
      if (!mux) continue;
      if (mux.op === MUX_OP_TCP_OPEN) {
        this.#handleTcpOpen(mux.targetPort, mux.streamId);
      } else if (mux.op === MUX_OP_TCP_DATA) {
        const s = this.#tcpStreams.get(mux.streamId);
        if (s && !s.destroyed && mux.body.length > 0) {
          const ok = s.write(mux.body);
          if (!ok) {
            this.#pauseRelayForStream(mux.streamId, s);
          }
        }
      } else if (mux.op === MUX_OP_TCP_CLOSE) {
        this.#releaseRelayPause(mux.streamId);
        this.#sender?.dropStreamData(mux.streamId);
        const s = this.#tcpStreams.get(mux.streamId);
        if (s) {
          this.#tcpStreams.delete(mux.streamId);
          s.removeAllListeners("data");
          this.#closingTcp.add(s);
          const killer = setTimeout(() => { try { s.destroy(); } catch {} }, 2_000);
          killer.unref?.();
          s.once("close", () => {
            clearTimeout(killer);
            this.#closingTcp.delete(s);
          });
          try { s.end(); } catch { try { s.destroy(); } catch {} }
        }
      } else if (mux.op === MUX_OP_UDP_DGRAM) {
        this.#handleUdpFromClient(mux.targetPort, mux.streamId, mux.body);
      }
    }
  }

  #handleTcpOpen(targetPort, streamId) {
    if (!this.#allowedTcpPorts.has(targetPort) || this.#tcpStreams.size >= this.#maxTcpStreams) {
      this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_CLOSE, targetPort, streamId);
      return;
    }
    const existing = this.#tcpStreams.get(streamId);
    if (existing) {
      this.#releaseRelayPause(streamId);
      this.#sender?.dropStreamData(streamId);
      this.#tcpStreams.delete(streamId);
      try { existing.destroy(); } catch {}
    }

    const localSock = net.connect({ host: "127.0.0.1", port: targetPort });
    localSock.setNoDelay(true);
    this.#tcpStreams.set(streamId, localSock);

    localSock.on("data", (data) => {
      for (let off = 0; off < data.length; off += MAX_MUX_BODY_BYTES) {
        const slice = data.subarray(off, Math.min(data.length, off + MAX_MUX_BODY_BYTES));
        this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_DATA, targetPort, streamId, slice);
      }
    });
    if (this.#sender?.isBackpressured) localSock.pause();
    const cleanup = () => {
      this.#releaseRelayPause(streamId, localSock);
      if (this.#tcpStreams.get(streamId) === localSock) {
        this.#tcpStreams.delete(streamId);
        this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_CLOSE, targetPort, streamId);
      }
    };
    localSock.once("close", cleanup);
    localSock.once("error", cleanup);
  }

  #handleUdpFromClient(targetPort, streamId, body) {
    if (this.#closed || !this.#allowedUdpPorts.has(targetPort) || body.length === 0 || body.length > MAX_UDP_PAYLOAD_BYTES) return;
    const key = `${targetPort}:${streamId}`;
    let entry = this.#udpSockets.get(key);
    if (!entry) {
      if (this.#udpSockets.size >= this.#maxUdpSockets) {
        // Evict least-recently-used UDP socket
        let oldestKey = null;
        let oldestTs = Infinity;
        for (const [k, v] of this.#udpSockets.entries()) {
          if (v.lastActiveMs < oldestTs) {
            oldestTs = v.lastActiveMs;
            oldestKey = k;
          }
        }
        if (oldestKey) {
          const evicted = this.#udpSockets.get(oldestKey);
          this.#udpSockets.delete(oldestKey);
          try { evicted?.sock?.close(); } catch {}
        }
      }
      const sock = dgram.createSocket("udp4");
      entry = {
        sock,
        targetPort,
        streamId,
        lastActiveMs: Date.now(),
        bound: false,
        pendingSends: [],
        udpBuffers: null,
      };
      this.#udpSockets.set(key, entry);
      const outFlags = targetPort === this.#videoUdpPort ? FLAG_VIDEO_DROPPABLE : FLAG_HIGH_PRIO;
      sock.on("message", (msg) => {
        entry.lastActiveMs = Date.now();
        if (msg.length <= MAX_UDP_PAYLOAD_BYTES) {
          this.#sendMux(outFlags, MUX_OP_UDP_DGRAM, targetPort, streamId, msg);
        }
      });
      sock.on("error", (err) => {
        // Ignore transient Windows ICMP Port Unreachable ECONNRESET without killing stream socket
        if (err?.code === "ECONNRESET") return;
        entry.pendingSends.length = 0;
        if (this.#udpSockets.get(key) === entry) {
          this.#udpSockets.delete(key);
        }
        try { sock.close(); } catch {}
      });
      sock.bind(0, "127.0.0.1", () => {
        if (this.#closed || this.#udpSockets.get(key) !== entry) {
          entry.pendingSends.length = 0;
          if (this.#udpSockets.get(key) === entry) {
            this.#udpSockets.delete(key);
          }
          try { sock.close(); } catch {}
          return;
        }
        const bufInfo = applyUdpSocketBuffers(sock);
        entry.udpBuffers = bufInfo;
        if (bufInfo.recvBytes > this.#udpBufferStats.recvBytes) this.#udpBufferStats.recvBytes = bufInfo.recvBytes;
        if (bufInfo.sendBytes > this.#udpBufferStats.sendBytes) this.#udpBufferStats.sendBytes = bufInfo.sendBytes;
        entry.bound = true;
        const queued = entry.pendingSends;
        entry.pendingSends = [];
        for (const pkt of queued) {
          try {
            sock.send(pkt, targetPort, "127.0.0.1", () => {});
          } catch {}
        }
      });
    }
    entry.lastActiveMs = Date.now();
    if (!entry.bound) {
      if (entry.pendingSends.length < MAX_UDP_PREBIND_QUEUE) {
        entry.pendingSends.push(Buffer.from(body));
      }
      return;
    }
    try {
      entry.sock.send(body, targetPort, "127.0.0.1", () => {});
    } catch {}
  }

  #disposeResources() {
    if (this.#udpSweepTimer) {
      clearInterval(this.#udpSweepTimer);
      this.#udpSweepTimer = null;
    }
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = null;
    }
    if (this.#watchdogTimer) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
    for (const paused of this.#pausedStreams.values()) {
      try { paused.sock?.off?.("drain", paused.onDrain); } catch {}
    }
    this.#pausedStreams.clear();
    if (this.#sender) {
      this.#lastSenderStats = this.#sender.getStats();
      this.#sender.close();
      this.#sender = null;
    }
    for (const s of this.#tcpStreams.values()) {
      try { s.destroy(); } catch {}
    }
    this.#tcpStreams.clear();
    for (const s of this.#closingTcp) {
      try { s.destroy(); } catch {}
    }
    this.#closingTcp.clear();
    for (const entry of this.#udpSockets.values()) {
      try { entry.sock.close(); } catch {}
    }
    this.#udpSockets.clear();
    try { this.#socket?.destroy(); } catch {}
    this.#socket = null;
  }

  close() {
    const firstClose = !this.#closed;
    this.#closed = true;
    try { this.#abortController.abort(); } catch {}
    this.#disposeResources();
    if (firstClose) {
      this.emit("close");
    }
  }
}

/**
 * Pure user-space zero-TUN Client Tunnel (reference implementation & 1:1 protocol guide for Android Kotlin).
 * Supports multi-peer/port-switching UDP via per-peer streamId LRU table & full dual-priority backpressure.
 */
export class RemoteTunnelClient extends EventEmitter {
  #relayOpts;
  #tcpMappings;
  #udpMappings;
  #videoUdpPort;
  #maxTcpStreams;
  #socket = null;
  #sender = null;
  #decoder = new RelayFrameDecoder();
  #tcpServers = [];
  #tcpStreams = new Map(); // streamId -> { sock, targetPort }
  #pausedStreams = new Map(); // streamId -> { sock, onDrain } (ref-counted backpressure on #socket)
  #closingTcp = new Set();
  #nextStreamId = 1;
  #udpListeners = new Map(); // targetPort -> { sock, peerToStream: Map, streamToPeer: Map, udpBuffers }
  #udpBufferStats = { recvBytes: 0, sendBytes: 0 };
  #lastSenderStats = { droppedVideoCount: 0, sentVideoCount: 0, sentHighCount: 0, corkBatches: 0, peakVideoQueueLen: 0, peakVideoQueueBytes: 0 };
  #pendingPings = new Map(); // nonce -> { resolve, reject, timer }
  #keepaliveTimer = null;
  #watchdogTimer = null;
  #keepalivePingMs;
  #inboundTimeoutMs;
  #lastInboundAtMs = 0;
  #abortController = new AbortController();
  #closed = false;

  constructor({
    host,
    port = 443,
    sni = "catremote-v1.internal",
    certSha256,
    ticket,
    tcpMappings = [],
    udpMappings = [],
    videoUdpPort = DEFAULT_VIDEO_UDP_PORT,
    maxTcpStreams = 32,
    connectTimeoutMs = 8_000,
    pairTimeoutMs = 30_000,
    keepalivePingMs = KEEPALIVE_PING_MS,
    inboundTimeoutMs = DEFAULT_INBOUND_TIMEOUT_MS,
  }) {
    super();
    this.#relayOpts = { host, port, sni, certSha256, role: "client", ticket, connectTimeoutMs, pairTimeoutMs };
    this.#tcpMappings = tcpMappings;
    this.#udpMappings = udpMappings;
    this.#videoUdpPort = Number(videoUdpPort);
    this.#maxTcpStreams = Math.max(4, Math.min(128, Number(maxTcpStreams) || 32));
    this.#keepalivePingMs = Math.max(100, Number(keepalivePingMs) || KEEPALIVE_PING_MS);
    this.#inboundTimeoutMs = Number(inboundTimeoutMs) === 0 ? 0 : Math.max(200, Number(inboundTimeoutMs) || DEFAULT_INBOUND_TIMEOUT_MS);
  }

  get droppedVideoCount() {
    return this.#sender?.droppedVideoCount ?? this.#lastSenderStats.droppedVideoCount;
  }

  getTelemetry() {
    const s = this.#sender ? this.#sender.getStats() : this.#lastSenderStats;
    return {
      ...s,
      udpRecvBufferBytes: this.#udpBufferStats.recvBytes,
      udpSendBufferBytes: this.#udpBufferStats.sendBytes,
    };
  }

  get isClosed() {
    return this.#closed;
  }

  get pausedStreamCount() {
    return this.#pausedStreams.size;
  }

  get isRelayPaused() {
    return Boolean(this.#socket?.isPaused?.());
  }

  #pauseRelayForStream(streamId, sock) {
    if (this.#closed || !this.#socket || this.#socket.destroyed) return;
    if (!sock || sock.destroyed || sock.writableEnded || sock.writableFinished || sock.errored) return;
    if (this.#tcpStreams.get(streamId)?.sock !== sock) return;
    if (this.#pausedStreams.has(streamId)) return;
    const onDrain = () => this.#releaseRelayPause(streamId, sock);
    this.#pausedStreams.set(streamId, { sock, onDrain });
    sock.once("drain", onDrain);
    if (this.#pausedStreams.size === 1) {
      this.#socket.pause();
    }
  }

  #releaseRelayPause(streamId, expectedSock = null) {
    const paused = this.#pausedStreams.get(streamId);
    if (!paused) return;
    if (expectedSock && paused.sock !== expectedSock) return;
    this.#pausedStreams.delete(streamId);
    try { paused.sock?.off?.("drain", paused.onDrain); } catch {}
    if (this.#pausedStreams.size === 0 && !this.#closed && this.#socket && !this.#socket.destroyed) {
      this.#socket.resume();
    }
  }

  async start() {
    try {
      if (this.#closed) {
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient is already closed");
      }
      const { socket, reply, trailing } = await connectRemoteRelay({
        ...this.#relayOpts,
        signal: this.#abortController.signal,
      });
      if (this.#closed || socket.destroyed) {
        try { socket.destroy(); } catch {}
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during startup");
      }
      this.#socket = socket;
      this.#sender = new DualPrioritySender(socket, {
        onBackpressureChange: (paused) => {
          for (const entry of this.#tcpStreams.values()) {
            if (!entry.sock.destroyed) {
              if (paused) entry.sock.pause();
              else entry.sock.resume();
            }
          }
        },
      });
      socket.on("data", (chunk) => this.#onRelayData(chunk));
      socket.once("close", () => this.close());
      socket.once("error", () => this.close());

      const boundTcp = {};
      for (const m of this.#tcpMappings) {
        if (this.#closed) {
          this.#disposeResources();
          throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during TCP bind");
        }
        const server = net.createServer((clientSock) => {
          if (this.#closed || this.#tcpStreams.size >= this.#maxTcpStreams) {
            try { clientSock.destroy(); } catch {}
            return;
          }
          clientSock.setNoDelay(true);
          const streamId = (this.#nextStreamId = (this.#nextStreamId + 1) >>> 0 || 1);
          this.#tcpStreams.set(streamId, { sock: clientSock, targetPort: m.targetPort });
          this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_OPEN, m.targetPort, streamId);
          clientSock.on("data", (data) => {
            for (let off = 0; off < data.length; off += MAX_MUX_BODY_BYTES) {
              const slice = data.subarray(off, Math.min(data.length, off + MAX_MUX_BODY_BYTES));
              this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_DATA, m.targetPort, streamId, slice);
            }
          });
          if (this.#sender?.isBackpressured) clientSock.pause();
          const cleanup = () => {
            this.#releaseRelayPause(streamId, clientSock);
            if (this.#tcpStreams.get(streamId)?.sock === clientSock) {
              this.#tcpStreams.delete(streamId);
              this.#sendMux(FLAG_HIGH_PRIO, MUX_OP_TCP_CLOSE, m.targetPort, streamId);
            }
          };
          clientSock.once("close", cleanup);
          clientSock.once("error", cleanup);
        });
        this.#tcpServers.push(server);
        await new Promise((resolve, reject) => {
          let done = false;
          const finish = (err = null) => {
            if (done) return;
            done = true;
            server.off("error", onErr);
            server.off("close", onClose);
            if (err) {
              reject(err);
            } else {
              server.on("error", () => {});
              resolve();
            }
          };
          const onErr = (err) => finish(err);
          const onClose = () =>
            finish(createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during TCP bind"));
          server.once("error", onErr);
          server.once("close", onClose);
          server.listen(m.localPort ?? 0, "127.0.0.1", () => finish(null));
        });
        if (this.#closed) {
          try { server.close(); } catch {}
          this.#disposeResources();
          throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during TCP bind");
        }
        const tcpAddr = server.address();
        if (!tcpAddr || typeof tcpAddr !== "object") {
          try { server.close(); } catch {}
          this.#disposeResources();
          throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient TCP server closed before address ready");
        }
        boundTcp[m.targetPort] = tcpAddr.port;
      }

      const boundUdp = {};
      for (const m of this.#udpMappings) {
        if (this.#closed) {
          this.#disposeResources();
          throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during UDP bind");
        }
        const sock = dgram.createSocket("udp4");
        const entry = {
          sock,
          targetPort: m.targetPort,
          peerToStream: new Map(), // "ip:port" -> { streamId, address, port, lastSeenMs }
          streamToPeer: new Map(), // streamId -> { key, address, port }
          nextUdpStreamId: 1,
        };
        const prevUdp = this.#udpListeners.get(m.targetPort);
        if (prevUdp && prevUdp.sock !== sock) {
          try { prevUdp.sock.close(); } catch {}
        }
        this.#udpListeners.set(m.targetPort, entry);
        const outFlags = m.targetPort === this.#videoUdpPort ? FLAG_VIDEO_DROPPABLE : FLAG_HIGH_PRIO;
        sock.on("message", (msg, rinfo) => {
          if (msg.length === 0 || msg.length > MAX_UDP_PAYLOAD_BYTES) return;
          const peerKey = `${rinfo.address}:${rinfo.port}`;
          let mapping = entry.peerToStream.get(peerKey);
          if (!mapping) {
            if (entry.peerToStream.size >= 32) {
              let oldestKey = null;
              let oldestTs = Infinity;
              for (const [k, v] of entry.peerToStream.entries()) {
                if (v.lastSeenMs < oldestTs) {
                  oldestTs = v.lastSeenMs;
                  oldestKey = k;
                }
              }
              if (oldestKey) {
                const ev = entry.peerToStream.get(oldestKey);
                entry.peerToStream.delete(oldestKey);
                if (ev) entry.streamToPeer.delete(ev.streamId);
              }
            }
            const sid = (entry.nextUdpStreamId = (entry.nextUdpStreamId + 1) >>> 0 || 1);
            mapping = { streamId: sid, address: rinfo.address, port: rinfo.port, lastSeenMs: Date.now() };
            entry.peerToStream.set(peerKey, mapping);
            entry.streamToPeer.set(sid, { key: peerKey, address: rinfo.address, port: rinfo.port });
          } else {
            mapping.lastSeenMs = Date.now();
          }
          this.#sendMux(outFlags, MUX_OP_UDP_DGRAM, m.targetPort, mapping.streamId, msg);
        });
        await new Promise((resolve, reject) => {
          let done = false;
          const finish = (err = null) => {
            if (done) return;
            done = true;
            sock.off("error", onErr);
            sock.off("close", onClose);
            if (err) {
              reject(err);
            } else {
              sock.on("error", () => {}); // Permanent error guard prevents Windows WSAECONNRESET crashes
              resolve();
            }
          };
          const onErr = (err) => finish(err);
          const onClose = () =>
            finish(createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during UDP bind"));
          sock.once("error", onErr);
          sock.once("close", onClose);
          sock.bind(m.localPort ?? 0, "127.0.0.1", () => {
            const bufInfo = applyUdpSocketBuffers(sock);
            entry.udpBuffers = bufInfo;
            if (bufInfo.recvBytes > this.#udpBufferStats.recvBytes) this.#udpBufferStats.recvBytes = bufInfo.recvBytes;
            if (bufInfo.sendBytes > this.#udpBufferStats.sendBytes) this.#udpBufferStats.sendBytes = bufInfo.sendBytes;
            finish(null);
          });
        });
        if (this.#closed) {
          try { sock.close(); } catch {}
          this.#disposeResources();
          throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during UDP bind");
        }
        boundUdp[m.targetPort] = sock.address().port;
      }

      if (this.#closed) {
        this.#disposeResources();
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed during bind");
      }

      this.#keepaliveTimer = setInterval(() => {
        if (!this.#closed) {
          this.#sender?.enqueue(FLAG_PING, encodeRelayFrame(FLAG_PING, Buffer.from("ka")));
        }
      }, this.#keepalivePingMs);
      this.#keepaliveTimer.unref?.();

      this.#lastInboundAtMs = Date.now();
      if (this.#inboundTimeoutMs > 0) {
        const checkMs = Math.max(50, Math.min(10_000, Math.floor(this.#inboundTimeoutMs / 3)));
        this.#watchdogTimer = setInterval(() => {
          if (this.#closed) return;
          const idleMs = Date.now() - this.#lastInboundAtMs;
          if (idleMs > this.#inboundTimeoutMs) {
            this.emit("inbound_timeout", { idleMs, timeoutMs: this.#inboundTimeoutMs });
            this.close();
          }
        }, checkMs);
        this.#watchdogTimer.unref?.();
      }

      if (trailing.length > 0) this.#onRelayData(trailing);
      if (this.#closed) {
        this.#disposeResources();
        throw createRelayError("RELAY_CLOSED_PREMATURELY", "RemoteTunnelClient closed while processing trailing frames");
      }
      return { reply, boundTcp, boundUdp };
    } catch (err) {
      this.#disposeResources();
      this.close();
      throw err;
    }
  }

  async ping(timeoutMs = 3_000) {
    if (this.#closed || !this.#sender) {
      throw createRelayError("RELAY_CLOSED", "RemoteTunnelClient is closed");
    }
    const nonce = crypto.randomBytes(8).toString("hex");
    const t0 = performance.now();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingPings.delete(nonce);
        reject(createRelayError("RELAY_PING_TIMEOUT", "Remote relay ping timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.#pendingPings.set(nonce, {
        resolve: () => {
          clearTimeout(timer);
          resolve(Number((performance.now() - t0).toFixed(2)));
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      });
      this.#sender.enqueue(FLAG_PING, encodeRelayFrame(FLAG_PING, Buffer.from(nonce, "utf8")));
    });
  }

  #sendMux(flags, op, targetPort, streamId, body = null) {
    if (this.#closed || !this.#sender) return false;
    const dropId = op === MUX_OP_TCP_DATA ? streamId : null;
    return this.#sender.enqueue(flags, encodeMuxRelayFrame(flags, op, targetPort, streamId, body), dropId);
  }

  #onRelayData(chunk) {
    if (this.#closed) return;
    this.#lastInboundAtMs = Date.now();
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.close();
      return;
    }
    for (const f of frames) {
      if (this.#closed) break;
      if (f.flags === FLAG_PONG) {
        const key = f.payload.toString("utf8");
        const pending = this.#pendingPings.get(key);
        if (pending) {
          this.#pendingPings.delete(key);
          pending.resolve();
        }
        continue;
      }
      if (f.flags === FLAG_PING) continue;
      const mux = decodeMuxPayload(f.payload);
      if (!mux) continue;
      if (mux.op === MUX_OP_TCP_DATA) {
        const entry = this.#tcpStreams.get(mux.streamId);
        if (entry && !entry.sock.destroyed && mux.body.length > 0) {
          const ok = entry.sock.write(mux.body);
          if (!ok) {
            this.#pauseRelayForStream(mux.streamId, entry.sock);
          }
        }
      } else if (mux.op === MUX_OP_TCP_CLOSE) {
        this.#releaseRelayPause(mux.streamId);
        this.#sender?.dropStreamData(mux.streamId);
        const entry = this.#tcpStreams.get(mux.streamId);
        if (entry) {
          this.#tcpStreams.delete(mux.streamId);
          entry.sock.removeAllListeners("data");
          this.#closingTcp.add(entry.sock);
          const killer = setTimeout(() => { try { entry.sock.destroy(); } catch {} }, 2_000);
          killer.unref?.();
          entry.sock.once("close", () => {
            clearTimeout(killer);
            this.#closingTcp.delete(entry.sock);
          });
          try { entry.sock.end(); } catch { try { entry.sock.destroy(); } catch {} }
        }
      } else if (mux.op === MUX_OP_UDP_DGRAM) {
        const entry = this.#udpListeners.get(mux.targetPort);
        const peer = entry?.streamToPeer.get(mux.streamId);
        if (peer && mux.body.length > 0 && mux.body.length <= MAX_UDP_PAYLOAD_BYTES) {
          try {
            entry.sock.send(mux.body, peer.port, peer.address, () => {});
          } catch {}
        }
      }
    }
  }

  #disposeResources() {
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = null;
    }
    if (this.#watchdogTimer) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
    for (const paused of this.#pausedStreams.values()) {
      try { paused.sock?.off?.("drain", paused.onDrain); } catch {}
    }
    this.#pausedStreams.clear();
    if (this.#sender) {
      this.#lastSenderStats = this.#sender.getStats();
      this.#sender.close();
      this.#sender = null;
    }
    for (const pending of this.#pendingPings.values()) {
      pending.reject(createRelayError("RELAY_CLOSED", "RemoteTunnelClient closed before pong arrived"));
    }
    this.#pendingPings.clear();
    for (const s of this.#tcpServers) {
      try { s.close(); } catch {}
    }
    this.#tcpServers = [];
    for (const entry of this.#tcpStreams.values()) {
      try { entry.sock.destroy(); } catch {}
    }
    this.#tcpStreams.clear();
    for (const s of this.#closingTcp) {
      try { s.destroy(); } catch {}
    }
    this.#closingTcp.clear();
    for (const entry of this.#udpListeners.values()) {
      try { entry.sock.close(); } catch {}
    }
    this.#udpListeners.clear();
    try { this.#socket?.destroy(); } catch {}
    this.#socket = null;
  }

  close() {
    const firstClose = !this.#closed;
    this.#closed = true;
    try { this.#abortController.abort(); } catch {}
    this.#disposeResources();
    if (firstClose) {
      this.emit("close");
    }
  }
}

function parseStrictCliArgs(argv) {
  const map = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const val = argv[i + 1];
    if (!flag || !flag.startsWith("--") || val === undefined || val.startsWith("--")) {
      throw new Error(`Invalid CLI argument pair near '${flag ?? ""}'`);
    }
    map.set(flag, val);
  }
  return map;
}

async function readTicketFromStdinOrEnv() {
  const fromEnv = process.env.CATLINK_REMOTE_TICKET;
  if (fromEnv) {
    delete process.env.CATLINK_REMOTE_TICKET;
    return fromEnv.trim();
  }
  return await new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onClose);
      process.stdin.off("error", onError);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Timed out reading ticket from stdin"));
    }, 5_000);
    const onData = (chunk) => {
      if (settled) return;
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        settled = true;
        cleanup();
        resolve(buf.slice(0, nl).trim());
      } else if (buf.length > 4096) {
        settled = true;
        cleanup();
        reject(new Error("Ticket from stdin exceeded 4 KiB"));
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf.trim());
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf.trim());
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onClose);
    process.stdin.once("error", onError);
  });
}

// Standalone isolated CLI entrypoint (host mode):
// Reads session ticket once from stdin (zero cmdline exposure) and exits automatically if parent closes stdin!
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const cli = parseStrictCliArgs(process.argv.slice(2));
    const host = cli.get("--host") || "";
    const port = Number(cli.get("--port") || "443");
    const sni = cli.get("--sni") || "catremote-v1.internal";
    const certSha256 = cli.get("--cert-sha256") || "";
    const allowedTcpPorts = cli.has("--allowed-tcp-ports")
      ? cli.get("--allowed-tcp-ports").split(",").map(Number)
      : DEFAULT_ALLOWED_TCP_PORTS;
    const allowedUdpPorts = cli.has("--allowed-udp-ports")
      ? cli.get("--allowed-udp-ports").split(",").map(Number)
      : DEFAULT_ALLOWED_UDP_PORTS;
    const videoUdpPort = cli.has("--video-udp-port") ? Number(cli.get("--video-udp-port")) : DEFAULT_VIDEO_UDP_PORT;

    const ticket = await readTicketFromStdinOrEnv();
    if (!host || !certSha256 || !ticket) {
      console.error("Usage: node src/remote-tunnel.mjs --host IP --port 443 --sni SNI --cert-sha256 HEX (ticket on stdin line 1)");
      process.exit(2);
    }

    const tunnel = new RemoteTunnelHost({
      host,
      port,
      sni,
      certSha256,
      ticket,
      allowedTcpPorts,
      allowedUdpPorts,
      videoUdpPort,
    });
    let lastReportedDropped = 0;
    const telemetryTimer = setInterval(() => {
      if (tunnel.isClosed) return;
      const stats = tunnel.getTelemetry();
      if (stats.droppedVideoCount > lastReportedDropped) {
        const delta = stats.droppedVideoCount - lastReportedDropped;
        lastReportedDropped = stats.droppedVideoCount;
        console.error(
          JSON.stringify({
            event: "telemetry",
            dropped_video: stats.droppedVideoCount,
            delta_dropped: delta,
            peak_q_len: stats.peakVideoQueueLen,
            peak_q_bytes: stats.peakVideoQueueBytes,
            udp_recv_bytes: stats.udpRecvBufferBytes,
            udp_send_bytes: stats.udpSendBufferBytes,
          })
        );
      }
    }, 10_000);
    telemetryTimer.unref?.();

    tunnel.on("close", () => {
      clearInterval(telemetryTimer);
      const stats = tunnel.getTelemetry();
      console.error(
        JSON.stringify({
          event: "closed",
          dropped_video: stats.droppedVideoCount,
          sent_video: stats.sentVideoCount,
          sent_high: stats.sentHighCount,
          cork_batches: stats.corkBatches,
          peak_q_len: stats.peakVideoQueueLen,
          udp_recv_bytes: stats.udpRecvBufferBytes,
          udp_send_bytes: stats.udpSendBufferBytes,
        })
      );
      process.exit(0);
    });
    // Parent-death guard: closing stdin pipe immediately tears down orphan tunnel child!
    // Keep stdin actively draining in flowing mode so Windows anonymous pipe EOF/close always fires
    // even after readTicketFromStdinOrEnv() detaches its data listener.
    const onParentPipeGone = () => tunnel.close();
    if (process.stdin.destroyed || process.stdin.readableEnded) {
      tunnel.close();
      return;
    }
    process.stdin.once("close", onParentPipeGone);
    process.stdin.once("end", onParentPipeGone);
    process.stdin.on("error", onParentPipeGone);
    process.stdin.on("data", () => {});
    process.stdin.resume();
    process.on("SIGTERM", () => tunnel.close());
    process.on("SIGINT", () => tunnel.close());

    const reply = await tunnel.start();
    console.log(JSON.stringify({ event: "paired", sid: reply.sid, cap_kbps: reply.cap_kbps ?? null }));
  })().catch((err) => {
    console.error(JSON.stringify({ event: "error", code: err?.code ?? "TUNNEL_ERROR", message: err?.message ?? String(err) }));
    process.exit(1);
  });
}
