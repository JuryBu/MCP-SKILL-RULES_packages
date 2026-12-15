import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  BUNDLE_UPLOAD_CHUNK_BYTES,
  LAN_FRAME_TYPES,
  LAN_PROTOCOL_VERSION,
  LAN_WIRE_PREFACE,
  WireFrameDecoder,
  computeDynamicBundleTimeoutMs,
  createRelayError,
  decodeHybridFramePayload,
  decodeJsonFramePayload,
  encodeHybridFrame,
  encodeJsonFrame,
} from "./protocol.mjs";
import { sha256Hex, timingSafeEqualHex } from "./crypto.mjs";
import { deriveLanAuthKeyV3 } from "./domain/domain-crypto.mjs";

/**
 * Creates a `computeAuthMac(domain, msg)` callback for secretless tenant v3 LAN Direct Mesh
 * using HKDF-derived `lan_auth_key = HKDF(tenant_root_key, "CAT-LAN-SALT-V3", "CAT-LAN-AUTH-V3|" + uid)`.
 */
export function createTenantLanAuthMac(accountMasterSeed32, uid) {
  const key32 = deriveLanAuthKeyV3(accountMasterSeed32, uid);
  return (domain, message) =>
    crypto
      .createHmac("sha256", key32)
      .update(`${String(domain)}|${String(message)}`, "utf8")
      .digest("hex");
}

const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/iu;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const VIRTUAL_IFACE_RE = /vmware|vmnet|virtualbox|vbox|hyper-v|vethernet|wsl|docker|tap|tun|catcloud|mihomo|zerotier|tailscale|wireguard|bluetooth|loopback|isatap|teredo/iu;

const DEFAULT_LISTEN_PORT = 19443;
const DEFAULT_CONNECT_TIMEOUT_MS = 800;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_BUNDLE_TTL_MS = 2 * 3600 * 1000;
const DEFAULT_ANNOUNCE_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_EVICT_PROTECT_MS = 5 * 60 * 1000;
const DEFAULT_RECONNECT_DELAY_MS = 2_000;
const DEFAULT_RECONNECT_INTERVAL_MS = 30_000;
const MAX_UNAUTH_SOCKETS = 16;
const MAX_UNAUTH_FRAME_BYTES = 8 * 1024;
const MAX_CONCURRENT_INBOUND_UPLOADS = 4;
const MAX_MISSED_PONGS = 2;
const AUTH_CLOCK_SKEW_MS = 5 * 60 * 1000;
const RECV_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const RECV_LOW_WATER_BYTES = 512 * 1024;

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

export function isSafeLanBundleId(bundleId) {
  if (typeof bundleId !== "string") return false;
  if (!SAFE_BUNDLE_ID_RE.test(bundleId)) return false;
  if (bundleId === "." || bundleId === ".." || bundleId.endsWith(".")) return false;
  if (WINDOWS_RESERVED_RE.test(bundleId)) return false;
  return true;
}

function normalizeRemoteIpv4(addr) {
  if (typeof addr !== "string") return "";
  const trimmed = addr.trim();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice(7);
  if (trimmed === "::1") return "127.0.0.1";
  return trimmed;
}

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derInt(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}

function derOid(nums) {
  const out = [nums[0] * 40 + nums[1]];
  for (let i = 2; i < nums.length; i += 1) {
    let v = nums[i];
    const enc = [v & 0x7f];
    while (v >= 128) {
      v >>= 7;
      enc.unshift((v & 0x7f) | 0x80);
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const s = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, "ascii"));
}

/**
 * Generates an ephemeral in-memory self-signed ECDSA P-256 X.509 v3 certificate
 * using pure Node.js crypto (zero external openssl dependency).
 */
export function generateSelfSignedCert(commonName = "cat-relay-lan") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const serial = derInt(crypto.randomBytes(12));
  const sigAlg = derTag(0x30, derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const cnAttr = derTag(0x30, Buffer.concat([derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(String(commonName), "utf8"))]));
  const name = derTag(0x30, derTag(0x31, cnAttr));
  const now = new Date(Date.now() - 60_000);
  const exp = new Date(Date.now() + 365 * 86400_000);
  const validity = derTag(0x30, Buffer.concat([derUtcTime(now), derUtcTime(exp)]));
  const version = derTag(0xa0, derInt(Buffer.from([2])));
  const tbs = derTag(0x30, Buffer.concat([version, serial, sigAlg, name, validity, name, spki]));
  const sig = crypto.sign("sha256", tbs, privateKey);
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, derBitString(sig)]));
  const b64 = certDer.toString("base64");
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  const certPem = `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
  const certSha256 = sha256Hex(certDer);
  return { certPem, keyPem, certDer, certSha256 };
}

export function isPrivateLanIpv4(ip, { allowLoopback = false } = {}) {
  if (typeof ip !== "string" || net.isIPv4(ip) === false) return false;
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (allowLoopback && a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * Discovers local physical RFC1918 IPv4 addresses, strictly excluding loopback,
 * Fake-IP (198.18/15), APIPA (169.254/16), CGNAT (100.64/10), and virtual adapters.
 */
export function discoverLocalLanAddresses({ includeVirtual = false } = {}) {
  const ifaces = os.networkInterfaces();
  const physical = [];
  const virtual = [];
  const seen = new Set();

  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    const isVirtual = VIRTUAL_IFACE_RE.test(name);
    for (const info of list) {
      if (!info || info.internal) continue;
      const fam = typeof info.family === "number" ? (info.family === 4 ? "IPv4" : "IPv6") : info.family;
      if (fam !== "IPv4") continue;
      if (!isPrivateLanIpv4(info.address, { allowLoopback: false })) continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      if (isVirtual) virtual.push(info.address);
      else physical.push(info.address);
    }
  }
  return includeVirtual ? [...physical, ...virtual] : physical;
}

async function writeChunkWithBackpressure(socket, buf, signal) {
  signal?.throwIfAborted();
  if (!socket || socket.destroyed || !socket.writable) {
    throw createRelayError("LAN_CONNECTION_CLOSED", "LAN TLS socket is not writable");
  }
  const ok = socket.write(buf);
  if (ok) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(createRelayError("LAN_CONNECTION_CLOSED", "LAN socket closed while draining")); };
    const onError = (err) => { cleanup(); reject(err); };
    const onAbort = () => { cleanup(); reject(signal.reason ?? createRelayError("ABORT_ERR", "LAN write aborted")); };
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function moveOrCopyFile(srcPath, destPath) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.rename(srcPath, destPath);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    await fs.copyFile(srcPath, destPath);
    await fs.unlink(srcPath).catch(() => {});
  }
}

async function hashFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fh = await fs.open(filePath, "r");
  const buf = Buffer.allocUnsafe(256 * 1024);
  try {
    let off = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, off);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      off += bytesRead;
    }
    return { sha256: hash.digest("hex"), bytes: off };
  } finally {
    await fh.close();
  }
}

function isAbortError(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
}

/**
 * Symmetric full-duplex TLS 1.3 LAN session.
 * Once authenticated (regardless of which side initiated TCP), either peer can push
 * PURE-DATA-V2 bundles directly over this socket with strict frame ordering, heartbeat
 * liveness detection, serialized inbound control handling, and deterministic cleanup.
 */
class LanDirectSession extends EventEmitter {
  #socket;
  #direction; // "outbound" | "inbound"
  #remoteAddr;
  #remoteMachineId;
  #remotePeerId;
  #mesh;
  #idleTimeoutMs;
  #heartbeatIntervalMs;

  #decoder = new WireFrameDecoder();
  #pendingRequests = new Map(); // req_id -> { resolve, reject, timer }
  #activeInboundUploads = new Map(); // bundle_id -> upload state
  #inboundControlChain = Promise.resolve();
  #pendingCleanupPromises = new Set();
  #closeController = new AbortController();
  #heartbeatTimer = null;
  #pingSeq = 0;
  #missedPongs = 0;
  #lastRttMs = null;
  #connectedAtMs = Date.now();
  #closed = false;
  #closingPromise = null;
  #pausedForBackpressure = false;
  #totalPendingWriteBytes = 0;
  #activeOutboundPushes = 0;

  constructor({
    socket,
    direction,
    remoteAddr,
    remoteMachineId,
    remotePeerId,
    mesh,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    initialFrames = null,
    initialBuffer = null,
  }) {
    super();
    this.#socket = socket;
    this.#direction = direction;
    this.#remoteAddr = remoteAddr;
    this.#remoteMachineId = remoteMachineId;
    this.#remotePeerId = remotePeerId;
    this.#mesh = mesh;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#heartbeatIntervalMs = heartbeatIntervalMs;

    this.#socket.setNoDelay?.(true);
    this.#socket.setKeepAlive?.(true, 15_000);

    this.#socket.on("data", (chunk) => this.#onData(chunk));
    this.#socket.on("error", () => {});
    this.#socket.on("close", () => this.#onSocketClose());

    if (Array.isArray(initialFrames) && initialFrames.length > 0) {
      for (const frame of initialFrames) {
        if (this.#closed) break;
        this.#handleFrame(frame);
      }
    }
    if (!this.#closed && initialBuffer && initialBuffer.length > 0) {
      this.#onData(initialBuffer);
    }

    if (!this.#closed) {
      this.#startHeartbeat();
    }
  }

  get remoteMachineId() { return this.#remoteMachineId; }
  get remotePeerId() { return this.#remotePeerId; }
  get direction() { return this.#direction; }
  get remoteAddr() { return this.#remoteAddr; }
  get isOpen() { return !this.#closed && !this.#socket.destroyed && this.#socket.writable; }
  get isIdle() { return this.#activeOutboundPushes === 0 && this.#activeInboundUploads.size === 0 && this.#pendingRequests.size === 0; }

  getDiagnostics() {
    return {
      remote_machine: this.#remoteMachineId,
      direction: this.#direction,
      remote_addr: this.#remoteAddr,
      connected_at_ms: this.#connectedAtMs,
      last_rtt_ms: this.#lastRttMs,
      active_outbound_pushes: this.#activeOutboundPushes,
      active_inbound_uploads: this.#activeInboundUploads.size,
    };
  }

  #startHeartbeat() {
    if (this.#heartbeatIntervalMs <= 0) return;
    this.#heartbeatTimer = setInterval(() => {
      if (!this.isOpen) return;
      if (this.#missedPongs >= MAX_MISSED_PONGS) {
        this.close();
        return;
      }
      this.#missedPongs += 1;
      this.#pingSeq += 1;
      try {
        this.#socket.write(encodeJsonFrame(LAN_FRAME_TYPES.PING, { seq: this.#pingSeq, ts_ms: Date.now() }));
      } catch {
        this.close();
      }
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();
  }

  #onData(chunk) {
    if (this.#closed) return;
    this.#missedPongs = 0;
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.close();
      return;
    }
    for (const frame of frames) {
      if (this.#closed) break;
      this.#handleFrame(frame);
    }
  }

  #sendJsonSafe(frameType, obj) {
    if (!this.isOpen) return;
    try {
      this.#socket.write(encodeJsonFrame(frameType, obj));
    } catch {
      this.close();
    }
  }

  #sendJsonRequest(reqId, frameType, payload, timeoutMs, signal) {
    if (!this.isOpen) {
      return Promise.reject(createRelayError("LAN_CONNECTION_CLOSED", "LAN session is closed"));
    }
    const combined = signal
      ? AbortSignal.any([this.#closeController.signal, signal])
      : this.#closeController.signal;
    if (combined.aborted) {
      return Promise.reject(combined.reason ?? createRelayError("ABORT_ERR", "LAN request aborted"));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.#pendingRequests.delete(reqId);
        clearTimeout(timer);
        combined.removeEventListener("abort", onAbort);
      };
      const finishResolve = (val) => { if (!settled) { settled = true; cleanup(); resolve(val); } };
      const finishReject = (err) => { if (!settled) { settled = true; cleanup(); reject(err); } };
      const onAbort = () => finishReject(combined.reason ?? createRelayError("ABORT_ERR", "LAN request aborted"));
      const timer = setTimeout(() => {
        finishReject(createRelayError("LAN_REQUEST_TIMEOUT", `LAN request ${reqId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      combined.addEventListener("abort", onAbort, { once: true });
      this.#pendingRequests.set(reqId, { resolve: finishResolve, reject: finishReject, timer });
      try {
        this.#socket.write(encodeJsonFrame(frameType, payload));
      } catch (err) {
        finishReject(createRelayError("LAN_WRITE_ERROR", err.message, { cause: err }));
      }
    });
  }

  #enqueueControl(fn) {
    const p = this.#inboundControlChain.then(fn, fn);
    this.#inboundControlChain = p.catch(() => {});
    this.#pendingCleanupPromises.add(p);
    p.finally(() => this.#pendingCleanupPromises.delete(p));
    return p;
  }

  #handleFrame({ frameType, payload }) {
    if (frameType === LAN_FRAME_TYPES.PING) {
      try {
        const ping = decodeJsonFramePayload(payload);
        this.#sendJsonSafe(LAN_FRAME_TYPES.PONG, { seq: ping.seq, ts_ms: ping.ts_ms });
      } catch {}
      return;
    }
    if (frameType === LAN_FRAME_TYPES.PONG) {
      try {
        const pong = decodeJsonFramePayload(payload);
        this.#missedPongs = 0;
        if (Number.isFinite(pong?.ts_ms)) {
          this.#lastRttMs = Math.max(0, Date.now() - Number(pong.ts_ms));
        }
      } catch {}
      return;
    }

    if (
      frameType === LAN_FRAME_TYPES.BUNDLE_READY ||
      frameType === LAN_FRAME_TYPES.BUNDLE_ACK ||
      frameType === LAN_FRAME_TYPES.ERROR
    ) {
      let obj;
      try {
        obj = decodeJsonFramePayload(payload);
      } catch {
        return;
      }
      const reqId = obj?.req_id;
      if (reqId && this.#pendingRequests.has(reqId)) {
        const waiter = this.#pendingRequests.get(reqId);
        if (frameType === LAN_FRAME_TYPES.ERROR) {
          waiter.reject(createRelayError(obj.error_code ?? "LAN_REMOTE_ERROR", obj.error_message ?? "LAN remote error"));
        } else {
          waiter.resolve(obj);
        }
      }
      return;
    }

    if (frameType === LAN_FRAME_TYPES.BUNDLE_INIT) {
      void this.#enqueueControl(() => this.#handleInboundInit(payload));
      return;
    }
    if (frameType === LAN_FRAME_TYPES.BUNDLE_CHUNK) {
      this.#handleInboundChunk(payload);
      return;
    }
    if (frameType === LAN_FRAME_TYPES.BUNDLE_FINISH) {
      void this.#enqueueControl(() => this.#handleInboundFinish(payload));
      return;
    }
    if (frameType === LAN_FRAME_TYPES.BUNDLE_CANCEL) {
      void this.#enqueueControl(() => this.#handleInboundCancel(payload));
    }
  }

  #maybeUpdateBackpressure(deltaBytes) {
    this.#totalPendingWriteBytes = Math.max(0, this.#totalPendingWriteBytes + deltaBytes);
    if (!this.#pausedForBackpressure && this.#totalPendingWriteBytes >= RECV_HIGH_WATER_BYTES) {
      this.#pausedForBackpressure = true;
      try { this.#socket.pause(); } catch {}
    } else if (this.#pausedForBackpressure && this.#totalPendingWriteBytes <= RECV_LOW_WATER_BYTES) {
      this.#pausedForBackpressure = false;
      try { this.#socket.resume(); } catch {}
    }
  }

  async #abortInboundUpload(bundleId) {
    const up = this.#activeInboundUploads.get(bundleId);
    if (!up) return;
    this.#activeInboundUploads.delete(bundleId);
    up.aborted = true;
    if (up.idleTimer) {
      clearTimeout(up.idleTimer);
      up.idleTimer = null;
    }
    this.#mesh.releaseReservedBytes(up.reserveKey);
    try { await up.writeChain; } catch {}
    if (up.handle) {
      const h = up.handle;
      up.handle = null;
      await h.close().catch(() => {});
    }
    if (up.partPath) {
      await fs.unlink(up.partPath).catch(() => {});
    }
  }

  async #handleInboundInit(payload) {
    if (this.#closed) return;
    let init;
    try {
      init = decodeJsonFramePayload(payload);
    } catch {
      return;
    }
    const reqId = typeof init?.req_id === "string" ? init.req_id.slice(0, 128) : "";
    const bundleId = String(init?.bundle_id ?? "");
    const bundleSha256 = String(init?.bundle_sha256 ?? "").toLowerCase();
    const totalBytes = Number(init?.total_bytes ?? -1);
    const ttlSec = Math.max(60, Math.min(86_400, Number(init?.ttl_sec) || Math.round(DEFAULT_BUNDLE_TTL_MS / 1000)));

    if (!isSafeLanBundleId(bundleId) || !SHA256_RE.test(bundleSha256) || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: "LAN_BUNDLE_INVALID",
        error_message: "Invalid bundle metadata",
      });
      return;
    }
    if (totalBytes > this.#mesh.maxBundleBytes) {
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: "LAN_BUNDLE_TOO_LARGE",
        error_message: `Bundle size ${totalBytes} exceeds maxBundleBytes ${this.#mesh.maxBundleBytes}`,
      });
      return;
    }

    const existing = await this.#mesh.hasValidCachedBundle(bundleId, bundleSha256);
    if (this.#closed) return;
    if (existing) {
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ALREADY_EXISTS",
      });
      return;
    }

    if (this.#activeInboundUploads.has(bundleId)) {
      await this.#abortInboundUpload(bundleId);
      if (this.#closed) return;
    }
    if (this.#activeInboundUploads.size >= MAX_CONCURRENT_INBOUND_UPLOADS) {
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: "LAN_TOO_MANY_UPLOADS",
        error_message: "Too many concurrent LAN bundle uploads",
      });
      return;
    }

    const reserveKey = makeId("res");
    let partPath = null;
    let handle = null;
    try {
      await this.#mesh.reserveCacheCapacity(reserveKey, totalBytes);
      if (this.#closed) {
        this.#mesh.releaseReservedBytes(reserveKey);
        return;
      }
      partPath = this.#mesh.makePartPath(bundleId);
      handle = await fs.open(partPath, "wx", 0o600);
      if (this.#closed) {
        await handle.close().catch(() => {});
        await fs.unlink(partPath).catch(() => {});
        this.#mesh.releaseReservedBytes(reserveKey);
        return;
      }
      const up = {
        bundleId,
        bundleSha256,
        totalBytes,
        ttlMs: ttlSec * 1000,
        reserveKey,
        partPath,
        handle,
        hasher: crypto.createHash("sha256"),
        receivedBytes: 0,
        expectedOffset: 0,
        writeChain: Promise.resolve(),
        failedError: null,
        aborted: false,
        idleTimer: null,
      };
      const resetTimer = () => {
        if (up.idleTimer) clearTimeout(up.idleTimer);
        up.idleTimer = setTimeout(() => {
          void this.#enqueueControl(() => this.#abortInboundUpload(bundleId));
        }, Math.max(30_000, this.#idleTimeoutMs));
        up.idleTimer.unref?.();
      };
      up.resetTimer = resetTimer;
      resetTimer();
      this.#activeInboundUploads.set(bundleId, up);

      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "READY",
      });
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (partPath) await fs.unlink(partPath).catch(() => {});
      this.#mesh.releaseReservedBytes(reserveKey);
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_READY, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: err.code ?? "LAN_INIT_FAILED",
        error_message: err.message,
      });
    }
  }

  #handleInboundChunk(payload) {
    let decoded;
    try {
      decoded = decodeHybridFramePayload(payload);
    } catch {
      return;
    }
    const bundleId = String(decoded?.header?.bundle_id ?? "");
    const offset = Number(decoded?.header?.offset ?? -1);
    const data = decoded?.data;
    const up = this.#activeInboundUploads.get(bundleId);
    if (!up || up.aborted || up.failedError || !Buffer.isBuffer(data)) return;

    up.resetTimer?.();
    const chunkLen = data.length;
    this.#maybeUpdateBackpressure(chunkLen);

    up.writeChain = up.writeChain.then(async () => {
      try {
        if (up.aborted || up.failedError) return;
        if (offset !== up.expectedOffset) {
          throw createRelayError("LAN_OFFSET_MISMATCH", `Expected offset ${up.expectedOffset}, got ${offset}`);
        }
        if (up.receivedBytes + chunkLen > up.totalBytes) {
          throw createRelayError("LAN_SIZE_OVERFLOW", `Received bytes exceed total_bytes ${up.totalBytes}`);
        }
        let written = 0;
        while (written < chunkLen) {
          const { bytesWritten } = await up.handle.write(data, written, chunkLen - written, offset + written);
          if (!bytesWritten) throw createRelayError("LAN_DISK_WRITE_FAILED", "Zero bytes written to disk");
          written += bytesWritten;
        }
        up.hasher.update(data);
        up.expectedOffset += chunkLen;
        up.receivedBytes += chunkLen;
      } catch (err) {
        up.failedError = err;
      } finally {
        this.#maybeUpdateBackpressure(-chunkLen);
      }
    });
  }

  async #handleInboundFinish(payload) {
    if (this.#closed) return;
    let fin;
    try {
      fin = decodeJsonFramePayload(payload);
    } catch {
      return;
    }
    const reqId = typeof fin?.req_id === "string" ? fin.req_id.slice(0, 128) : "";
    const bundleId = String(fin?.bundle_id ?? "");
    const up = this.#activeInboundUploads.get(bundleId);
    if (!up) {
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_ACK, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: "LAN_UPLOAD_NOT_FOUND",
        error_message: `No active LAN upload for ${bundleId}`,
      });
      return;
    }

    this.#activeInboundUploads.delete(bundleId);
    if (up.idleTimer) {
      clearTimeout(up.idleTimer);
      up.idleTimer = null;
    }

    try {
      await up.writeChain;
      if (up.aborted || this.#closed) {
        throw createRelayError("LAN_CONNECTION_CLOSED", "LAN session closed during finalize");
      }
      if (up.failedError) throw up.failedError;
      if (up.receivedBytes !== up.totalBytes) {
        throw createRelayError(
          "LAN_SIZE_MISMATCH",
          `Incomplete LAN bundle ${bundleId}: got ${up.receivedBytes}, expected ${up.totalBytes}`
        );
      }
      const actualSha = up.hasher.digest("hex");
      if (!timingSafeEqualHex(actualSha, up.bundleSha256)) {
        throw createRelayError(
          "LAN_HASH_MISMATCH",
          `SHA-256 mismatch for LAN bundle ${bundleId}: expected ${up.bundleSha256}, got ${actualSha}`
        );
      }
      await up.handle.sync();
      const h = up.handle;
      up.handle = null;
      await h.close();

      await this.#mesh.commitReceivedBundle({
        bundleId,
        partPath: up.partPath,
        bundleSha256: actualSha,
        totalBytes: up.totalBytes,
        ttlMs: up.ttlMs,
        fromMachine: this.#remoteMachineId,
        reserveKey: up.reserveKey,
      });

      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_ACK, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "STORED",
        bundle_sha256: actualSha,
        total_bytes: up.totalBytes,
      });
    } catch (err) {
      this.#mesh.releaseReservedBytes(up.reserveKey);
      if (up.handle) {
        const h = up.handle;
        up.handle = null;
        await h.close().catch(() => {});
      }
      await fs.unlink(up.partPath).catch(() => {});
      this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_ACK, {
        req_id: reqId,
        bundle_id: bundleId,
        status: "ERROR",
        error_code: err.code ?? "LAN_FINALIZE_FAILED",
        error_message: err.message,
      });
    }
  }

  async #handleInboundCancel(payload) {
    try {
      const obj = decodeJsonFramePayload(payload);
      if (obj?.bundle_id) {
        await this.#abortInboundUpload(String(obj.bundle_id));
      }
    } catch {}
  }

  async pushBundleFile({
    bundleId,
    bundlePath,
    bundleSha256,
    totalBytes,
    ttlSec = 7200,
    timeoutMs = undefined,
    idleTimeoutMs = this.#idleTimeoutMs,
    signal,
  }) {
    if (!this.isOpen) {
      throw createRelayError("LAN_CONNECTION_CLOSED", "LAN session is not open");
    }
    const effectiveTotalMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Number(timeoutMs)
      : computeDynamicBundleTimeoutMs(totalBytes, { baseMs: 30_000, floorBytesPerSec: 1024 * 1024, maxMs: 300_000 });
    const effectiveIdleMs = Math.max(2_000, Math.min(effectiveTotalMs, Number(idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS));

    const idleController = new AbortController();
    const totalController = new AbortController();
    const parts = [this.#closeController.signal, idleController.signal, totalController.signal];
    if (signal) parts.push(signal);
    const combined = AbortSignal.any(parts);
    combined.throwIfAborted();

    let totalTimer = setTimeout(() => {
      totalController.abort(createRelayError("LAN_UPLOAD_TIMEOUT", `LAN push ${bundleId} exceeded ${effectiveTotalMs}ms`));
    }, effectiveTotalMs);
    totalTimer.unref?.();

    let idleTimer = null;
    const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        idleController.abort(createRelayError("LAN_UPLOAD_STALLED", `LAN push ${bundleId} stalled for ${effectiveIdleMs}ms`));
      }, effectiveIdleMs);
      idleTimer.unref?.();
    };

    this.#activeOutboundPushes += 1;
    let initAccepted = false;
    try {
      const initReqId = makeId("linit");
      const ready = await this.#sendJsonRequest(
        initReqId,
        LAN_FRAME_TYPES.BUNDLE_INIT,
        {
          req_id: initReqId,
          bundle_id: bundleId,
          bundle_sha256: bundleSha256,
          total_bytes: totalBytes,
          ttl_sec: ttlSec,
        },
        Math.min(10_000, effectiveIdleMs),
        combined
      );
      if (ready.status === "ALREADY_EXISTS") {
        return { status: "ALREADY_EXISTS", skippedUpload: true, durationMs: 0 };
      }
      if (ready.status !== "READY") {
        throw createRelayError(ready.error_code ?? "LAN_INIT_REJECTED", ready.error_message ?? "LAN init rejected");
      }
      initAccepted = true;

      const startedAt = Date.now();
      const handle = await fs.open(bundlePath, "r");
      const chunkBuf = Buffer.allocUnsafe(BUNDLE_UPLOAD_CHUNK_BYTES);
      let offset = 0;
      try {
        resetIdle();
        while (offset < totalBytes) {
          combined.throwIfAborted();
          const toRead = Math.min(BUNDLE_UPLOAD_CHUNK_BYTES, totalBytes - offset);
          const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
          if (bytesRead <= 0) {
            throw createRelayError("LAN_READ_EOF", `Unexpected EOF reading ${bundlePath} at ${offset}`);
          }
          const frame = encodeHybridFrame(
            LAN_FRAME_TYPES.BUNDLE_CHUNK,
            { bundle_id: bundleId, offset },
            chunkBuf.subarray(0, bytesRead)
          );
          await writeChunkWithBackpressure(this.#socket, frame, combined);
          offset += bytesRead;
          resetIdle();
        }
      } finally {
        clearIdle();
        await handle.close();
      }

      const finReqId = makeId("lfin");
      const ack = await this.#sendJsonRequest(
        finReqId,
        LAN_FRAME_TYPES.BUNDLE_FINISH,
        {
          req_id: finReqId,
          bundle_id: bundleId,
          bundle_sha256: bundleSha256,
        },
        Math.max(30_000, effectiveIdleMs),
        combined
      );
      if (ack.status !== "STORED" && ack.status !== "ALREADY_EXISTS") {
        throw createRelayError(ack.error_code ?? "LAN_FINISH_REJECTED", ack.error_message ?? "LAN finish rejected");
      }
      initAccepted = false;
      return {
        status: ack.status,
        skippedUpload: false,
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (err) {
      const isSocketFatal =
        err?.code === "LAN_UPLOAD_STALLED" ||
        err?.code === "LAN_UPLOAD_TIMEOUT" ||
        err?.code === "LAN_REQUEST_TIMEOUT" ||
        err?.code === "LAN_WRITE_ERROR";
      if (isSocketFatal) {
        this.close();
      } else if (initAccepted && this.isOpen) {
        this.#sendJsonSafe(LAN_FRAME_TYPES.BUNDLE_CANCEL, { bundle_id: bundleId });
      }
      throw err;
    } finally {
      this.#activeOutboundPushes = Math.max(0, this.#activeOutboundPushes - 1);
      clearIdle();
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    }
  }

  #onSocketClose() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    this.#closeController.abort(createRelayError("LAN_CONNECTION_CLOSED", "LAN session closed"));
    for (const waiter of this.#pendingRequests.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(createRelayError("LAN_CONNECTION_CLOSED", "LAN session closed"));
    }
    this.#pendingRequests.clear();
    for (const bundleId of [...this.#activeInboundUploads.keys()]) {
      const p = this.#abortInboundUpload(bundleId);
      this.#pendingCleanupPromises.add(p);
      p.finally(() => this.#pendingCleanupPromises.delete(p));
    }
    this.emit("close");
  }

  close() {
    if (!this.#closed) {
      try { this.#socket.destroy(); } catch {}
      this.#onSocketClose();
    }
  }

  async closeAsync() {
    if (this.#closingPromise) return await this.#closingPromise;
    this.close();
    this.#closingPromise = (async () => {
      await Promise.allSettled([this.#inboundControlChain, ...this.#pendingCleanupPromises]);
    })();
    return await this.#closingPromise;
  }
}

/**
 * Symmetric full-duplex LAN-Direct TLS 1.3 bundle mesh.
 */
export class LanDirectMesh extends EventEmitter {
  #localMachineId;
  #localPeerId;
  #allowedPeers;
  #computeAuthMac;
  #stagingDir;
  #listenHost;
  #requestedPort;
  #strictPort;
  #connectTimeoutMs;
  #handshakeTimeoutMs;
  #idleTimeoutMs;
  #heartbeatIntervalMs;
  #maxBundleBytes;
  #maxCacheBytes;
  #bundleTtlMs;
  #announceMaxAgeMs;
  #evictProtectMs;
  #reconnectDelayMs;
  #reconnectIntervalMs;
  #explicitAddresses;
  #allowLoopback;

  #cert = null;
  #server = null;
  #boundPort = 0;
  #portFallback = false;
  #rawConnSockets = new Set();
  #unauthSockets = new Set();
  #sessionsByMachine = new Map();
  #retiringSessions = new Set();
  #peerAnnouncements = new Map();
  #dialInFlight = new Map();
  #dialBackoff = new Map();
  #cacheIndex = new Map();
  #cacheTotalBytes = 0;
  #reservedBytesByKey = new Map();
  #totalReservedBytes = 0;
  #ttlSweepTimer = null;
  #reconnectTimer = null;
  #peerRetryTimers = new Map();
  #closeController = new AbortController();

  #started = false;
  #closed = false;
  #closingPromise = null;

  #stats = {
    lan_bundles_sent: 0,
    lan_bytes_sent: 0,
    lan_bundles_received: 0,
    lan_bytes_received: 0,
    lan_fallback_count: 0,
    last_push_bps: null,
    auth_rejections: 0,
  };

  constructor({
    localMachineId,
    localPeerId = null,
    allowedPeers = [],
    computeAuthMac,
    stagingDir,
    listenHost = "0.0.0.0",
    listenPort = DEFAULT_LISTEN_PORT,
    strictPort = false,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
    bundleTtlMs = DEFAULT_BUNDLE_TTL_MS,
    announceMaxAgeMs = DEFAULT_ANNOUNCE_MAX_AGE_MS,
    evictProtectMs = DEFAULT_EVICT_PROTECT_MS,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    reconnectIntervalMs = DEFAULT_RECONNECT_INTERVAL_MS,
    explicitAddresses = null,
    allowLoopback = false,
  } = {}) {
    super();
    if (!localMachineId || typeof localMachineId !== "string") {
      throw createRelayError("LAN_CONFIG_INVALID", "LanDirectMesh requires localMachineId");
    }
    if (typeof computeAuthMac !== "function") {
      throw createRelayError("LAN_CONFIG_INVALID", "LanDirectMesh requires computeAuthMac(domain, msg)");
    }
    if (!stagingDir || typeof stagingDir !== "string") {
      throw createRelayError("LAN_CONFIG_INVALID", "LanDirectMesh requires stagingDir");
    }
    this.#localMachineId = localMachineId;
    this.#localPeerId = String(localPeerId ?? `M_${localMachineId}`);
    this.#allowedPeers = new Map();
    for (const p of Array.isArray(allowedPeers) ? allowedPeers : []) {
      if (typeof p === "string") {
        this.#allowedPeers.set(p, `M_${p}`);
      } else if (p && typeof p.machine_id === "string") {
        this.#allowedPeers.set(p.machine_id, String(p.peer_id ?? `M_${p.machine_id}`));
      }
    }
    this.#computeAuthMac = computeAuthMac;
    this.#stagingDir = path.resolve(stagingDir);
    this.#listenHost = String(listenHost || "0.0.0.0");
    this.#requestedPort = Number.isInteger(listenPort) && listenPort >= 0 && listenPort <= 65535
      ? listenPort
      : DEFAULT_LISTEN_PORT;
    this.#strictPort = Boolean(strictPort);
    this.#connectTimeoutMs = Math.max(150, Number(connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS);
    this.#handshakeTimeoutMs = Math.max(500, Number(handshakeTimeoutMs) || DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.#idleTimeoutMs = Math.max(2_000, Number(idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);
    this.#heartbeatIntervalMs = Math.max(0, Number(heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS));
    this.#maxCacheBytes = Math.max(1024 * 1024, Number(maxCacheBytes) || DEFAULT_MAX_CACHE_BYTES);
    this.#maxBundleBytes = Math.min(
      this.#maxCacheBytes,
      Math.max(1024 * 1024, Number(maxBundleBytes) || DEFAULT_MAX_BUNDLE_BYTES)
    );
    this.#bundleTtlMs = Math.max(5_000, Number(bundleTtlMs) || DEFAULT_BUNDLE_TTL_MS);
    this.#announceMaxAgeMs = Math.max(10_000, Number(announceMaxAgeMs) || DEFAULT_ANNOUNCE_MAX_AGE_MS);
    this.#evictProtectMs = Math.max(0, Number(evictProtectMs ?? DEFAULT_EVICT_PROTECT_MS));
    this.#reconnectDelayMs = Number.isFinite(Number(reconnectDelayMs))
      ? Math.max(0, Number(reconnectDelayMs))
      : DEFAULT_RECONNECT_DELAY_MS;
    this.#reconnectIntervalMs = Number.isFinite(Number(reconnectIntervalMs))
      ? Math.max(0, Number(reconnectIntervalMs))
      : DEFAULT_RECONNECT_INTERVAL_MS;
    this.#explicitAddresses = Array.isArray(explicitAddresses) ? [...explicitAddresses] : null;
    this.#allowLoopback = Boolean(allowLoopback);
  }

  get maxBundleBytes() { return this.#maxBundleBytes; }
  get listenPort() { return this.#boundPort; }
  get certSha256() { return this.#cert?.certSha256 ?? null; }
  get isStarted() { return this.#started && !this.#closed; }

  makePartPath(bundleId) {
    if (!isSafeLanBundleId(bundleId)) {
      throw createRelayError("LAN_BUNDLE_ID_INVALID", `Unsafe LAN bundleId: ${bundleId}`);
    }
    const suffix = crypto.randomBytes(8).toString("hex");
    const candidate = path.resolve(this.#stagingDir, `${bundleId}.${suffix}.part`);
    if (path.dirname(candidate) !== this.#stagingDir) {
      throw createRelayError("LAN_PATH_TRAVERSAL", "Part path escaped stagingDir");
    }
    return candidate;
  }

  #bundleFilePath(bundleId) {
    return path.resolve(this.#stagingDir, `${bundleId}.v2`);
  }

  #bundleMetaPath(bundleId) {
    return path.resolve(this.#stagingDir, `${bundleId}.meta.json`);
  }

  async start() {
    if (this.#closed) {
      throw createRelayError("LAN_CLOSED", "Cannot start a closed LanDirectMesh");
    }
    if (this.#started) return { ...this.getLocalAnnouncement(), port_fallback: this.#portFallback, requested_port: this.#requestedPort };

    await fs.mkdir(this.#stagingDir, { recursive: true });
    await this.#scanExistingCache();

    this.#cert = generateSelfSignedCert(`cat-relay-lan-${this.#localMachineId}`);
    const createServerAndListen = (port) =>
      new Promise((resolve, reject) => {
        const srv = tls.createServer(
          {
            key: this.#cert.keyPem,
            cert: this.#cert.certPem,
            minVersion: "TLSv1.3",
            handshakeTimeout: this.#handshakeTimeoutMs,
          },
          (tlsSock) => {
            void this.#handleInboundSocket(tlsSock);
          }
        );
        srv.on("connection", (rawSock) => {
          const remoteIp = normalizeRemoteIpv4(rawSock.remoteAddress);
          if (
            this.#closed ||
            this.#rawConnSockets.size >= MAX_UNAUTH_SOCKETS * 2 ||
            !isPrivateLanIpv4(remoteIp, { allowLoopback: this.#allowLoopback })
          ) {
            this.#stats.auth_rejections += 1;
            try { rawSock.destroy(); } catch {}
            return;
          }
          this.#rawConnSockets.add(rawSock);
          rawSock.once("close", () => this.#rawConnSockets.delete(rawSock));
        });
        const onError = (err) => {
          srv.removeListener("listening", onListening);
          try { srv.close(); } catch {}
          reject(err);
        };
        const onListening = () => {
          srv.removeListener("error", onError);
          resolve(srv);
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, this.#listenHost);
      });

    this.#portFallback = false;
    try {
      this.#server = await createServerAndListen(this.#requestedPort);
    } catch (err) {
      if (err?.code === "EADDRINUSE" && !this.#strictPort && this.#requestedPort !== 0) {
        this.#server = await createServerAndListen(0);
        this.#portFallback = true;
      } else {
        throw err;
      }
    }

    this.#server.on("error", () => {});
    const addr = this.#server.address();
    this.#boundPort = typeof addr === "object" && addr ? addr.port : this.#requestedPort;
    this.#started = true;

    this.#ttlSweepTimer = setInterval(() => {
      void this.#sweepExpiredCache();
    }, Math.min(60_000, Math.max(5_000, Math.floor(this.#bundleTtlMs / 4))));
    this.#ttlSweepTimer.unref?.();

    if (this.#reconnectIntervalMs > 0) {
      this.#reconnectTimer = setInterval(() => {
        this.reconcileDisconnectedPeers();
      }, this.#reconnectIntervalMs);
      this.#reconnectTimer.unref?.();
    }

    return {
      ...this.getLocalAnnouncement(),
      port_fallback: this.#portFallback,
      requested_port: this.#requestedPort,
    };
  }

  getLocalAnnouncement() {
    if (!this.#started || this.#closed || !this.#cert || !this.#boundPort) return null;
    const rawAddrs = this.#explicitAddresses
      ? this.#explicitAddresses
      : discoverLocalLanAddresses({ includeVirtual: false });
    const addrs = rawAddrs.filter((ip) => isPrivateLanIpv4(ip, { allowLoopback: this.#allowLoopback }));
    return {
      v: 1,
      machine_id: this.#localMachineId,
      peer_id: this.#localPeerId,
      addrs,
      port: this.#boundPort,
      cert_sha256: this.#cert.certSha256,
      ts_ms: Date.now(),
    };
  }

  updatePeerAnnouncement(raw, { autoDial = true } = {}) {
    if (this.#closed || !raw || typeof raw !== "object") return false;
    const machineId = typeof raw.machine_id === "string" ? raw.machine_id : "";
    if (!machineId || machineId === this.#localMachineId || !this.#allowedPeers.has(machineId)) {
      return false;
    }
    const port = Number(raw.port);
    const certSha256 = typeof raw.cert_sha256 === "string" ? raw.cert_sha256.toLowerCase() : "";
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !SHA256_RE.test(certSha256)) {
      return false;
    }
    const addrs = (Array.isArray(raw.addrs) ? raw.addrs : [])
      .filter((ip) => isPrivateLanIpv4(ip, { allowLoopback: this.#allowLoopback }))
      .slice(0, 8);
    if (addrs.length === 0) return false;

    const now = Date.now();
    const tsMs = Number.isFinite(raw.ts_ms) ? Number(raw.ts_ms) : now;
    if (now - tsMs > this.#announceMaxAgeMs) {
      return false;
    }

    const prev = this.#peerAnnouncements.get(machineId);
    if (prev && tsMs < prev.ts_ms) {
      // Reject stale replayed announcement (e.g. from RangeSync backfill of older messages).
      return false;
    }

    const changed =
      !prev ||
      prev.port !== port ||
      prev.cert_sha256 !== certSha256 ||
      prev.addrs.join(",") !== addrs.join(",");

    this.#peerAnnouncements.set(machineId, {
      v: 1,
      machine_id: machineId,
      peer_id: typeof raw.peer_id === "string" ? raw.peer_id : this.#allowedPeers.get(machineId),
      addrs,
      port,
      cert_sha256: certSha256,
      ts_ms: tsMs,
      received_at_ms: now,
    });

    if (changed) {
      this.#dialBackoff.delete(machineId);
      this.#clearPeerRetryTimer(machineId);
      // If the peer rotated its ephemeral self-signed LAN certificate (process restart),
      // any open session still pinned to the old cert is guaranteed stale/half-open.
      if (prev && prev.cert_sha256 !== certSha256) {
        const staleSession = this.#sessionsByMachine.get(machineId);
        if (staleSession?.isOpen) {
          this.#sessionsByMachine.delete(machineId);
          this.#retireSession(staleSession);
        }
      }
    }

    if (autoDial && this.#started && !this.#closed && !this.hasActiveSession(machineId)) {
      const bo = this.#dialBackoff.get(machineId);
      if (!bo || now >= bo.nextAllowedAtMs) {
        void this.#dialPeer(machineId).catch(() => {});
      }
    }
    return true;
  }

  hasActiveSession(machineId) {
    const sess = this.#sessionsByMachine.get(machineId);
    return Boolean(sess?.isOpen);
  }

  #clearPeerRetryTimer(machineId) {
    const timer = this.#peerRetryTimers.get(machineId);
    if (timer) {
      clearTimeout(timer);
      this.#peerRetryTimers.delete(machineId);
    }
  }

  #schedulePeerReconnect(machineId, delayMs = this.#reconnectDelayMs) {
    if (
      this.#closed ||
      !this.#started ||
      delayMs <= 0 ||
      !this.#allowedPeers.has(machineId) ||
      this.hasActiveSession(machineId) ||
      this.#peerRetryTimers.has(machineId)
    ) {
      return;
    }
    const bo = this.#dialBackoff.get(machineId);
    const waitMs = Math.max(delayMs, bo ? Math.max(0, bo.nextAllowedAtMs - Date.now()) : 0);
    const timer = setTimeout(() => {
      this.#peerRetryTimers.delete(machineId);
      this.#reconcilePeer(machineId);
    }, waitMs);
    timer.unref?.();
    this.#peerRetryTimers.set(machineId, timer);
  }

  #reconcilePeer(machineId) {
    if (this.#closed || !this.#started || !this.#allowedPeers.has(machineId)) return;
    if (this.hasActiveSession(machineId) || this.#dialInFlight.has(machineId)) return;
    const ann = this.#peerAnnouncements.get(machineId);
    if (!ann || Date.now() - ann.received_at_ms > this.#announceMaxAgeMs) {
      this.emit("peer_reannounce_needed", {
        machine_id: machineId,
        reason: ann ? "announcement_expired" : "announcement_missing",
      });
      return;
    }
    const bo = this.#dialBackoff.get(machineId);
    if (bo && Date.now() < bo.nextAllowedAtMs) return;
    void this.#dialPeer(machineId).catch(() => {});
  }

  reconcileDisconnectedPeers() {
    if (this.#closed || !this.#started) return;
    for (const machineId of this.#allowedPeers.keys()) {
      if (!this.hasActiveSession(machineId)) {
        this.#reconcilePeer(machineId);
      }
    }
  }

  #retireSession(existing) {
    this.#retiringSessions.add(existing);
    existing.once("close", () => this.#retiringSessions.delete(existing));
    if (existing.isIdle) {
      existing.close();
    } else {
      const drainTimer = setTimeout(() => existing.close(), 15_000);
      drainTimer.unref?.();
      existing.once("close", () => clearTimeout(drainTimer));
    }
  }

  #registerSession(session) {
    const machineId = session.remoteMachineId;
    const existing = this.#sessionsByMachine.get(machineId);
    if (existing && existing !== session && existing.isOpen) {
      if (existing.direction === session.direction) {
        // Same-direction reconnect ALWAYS supersedes a possibly half-open prior session!
        this.#retireSession(existing);
      } else {
        // Opposite-direction simultaneous dial: deterministic tie-breaker keeps the session
        // initiated by the lexicographically smaller machine_id (unless existing is actively pushing).
        const keepExisting =
          !existing.isIdle ||
          (existing.direction === "outbound" && this.#localMachineId < machineId) ||
          (existing.direction === "inbound" && machineId < this.#localMachineId);
        if (keepExisting) {
          session.close();
          return existing;
        }
        this.#retireSession(existing);
      }
    }

    this.#sessionsByMachine.set(machineId, session);
    this.#dialBackoff.delete(machineId);
    this.#clearPeerRetryTimer(machineId);
    session.once("close", () => {
      const wasActive = this.#sessionsByMachine.get(machineId) === session;
      const wasRetiring = this.#retiringSessions.has(session);
      if (wasActive) {
        this.#sessionsByMachine.delete(machineId);
      }
      this.emit("peer_disconnected", { machine_id: machineId, retired: wasRetiring || !wasActive });
      if (wasActive && !wasRetiring && !this.#closed && this.#started) {
        this.#schedulePeerReconnect(machineId);
      }
    });
    this.emit("peer_connected", {
      machine_id: machineId,
      direction: session.direction,
      remote_addr: session.remoteAddr,
    });
    return session;
  }

  #computeClientHmac({ serverNonce, clientNonce, serverCertSha256, peerId, machineId, tsMs }) {
    return this.#computeAuthMac(
      "LAN-AUTH-C",
      `${serverNonce}|${clientNonce}|${serverCertSha256}|${peerId}|${machineId}|${tsMs}`
    );
  }

  #computeServerHmac({ serverNonce, clientNonce, serverCertSha256, peerId, machineId }) {
    return this.#computeAuthMac(
      "LAN-AUTH-S",
      `${serverNonce}|${clientNonce}|${serverCertSha256}|${peerId}|${machineId}`
    );
  }

  async #handleInboundSocket(tlsSock) {
    const remoteIp = normalizeRemoteIpv4(tlsSock.remoteAddress);
    if (
      this.#closed ||
      this.#unauthSockets.size >= MAX_UNAUTH_SOCKETS ||
      !isPrivateLanIpv4(remoteIp, { allowLoopback: this.#allowLoopback })
    ) {
      this.#stats.auth_rejections += 1;
      try { tlsSock.destroy(); } catch {}
      return;
    }
    this.#unauthSockets.add(tlsSock);
    tlsSock.setNoDelay?.(true);

    const serverNonce = crypto.randomBytes(24).toString("hex");
    const decoder = new WireFrameDecoder(MAX_UNAUTH_FRAME_BYTES);
    let prefaceSeen = false;
    let prefaceBuf = Buffer.alloc(0);
    let settled = false;

    const cleanup = (destroySocket) => {
      this.#unauthSockets.delete(tlsSock);
      clearTimeout(timer);
      tlsSock.off("data", onData);
      tlsSock.off("error", onError);
      tlsSock.off("close", onClose);
      if (destroySocket && !tlsSock.destroyed) {
        try { tlsSock.destroy(); } catch {}
      }
    };

    const fail = (countRejection = false) => {
      if (settled) return;
      settled = true;
      if (countRejection) this.#stats.auth_rejections += 1;
      cleanup(true);
    };

    const timer = setTimeout(() => fail(false), this.#handshakeTimeoutMs);
    timer.unref?.();

    const onError = () => fail(false);
    const onClose = () => fail(false);

    const onData = (chunk) => {
      if (settled) return;
      let frameBytes = chunk;
      if (!prefaceSeen) {
        prefaceBuf = Buffer.concat([prefaceBuf, chunk]);
        if (prefaceBuf.length < LAN_WIRE_PREFACE.length) return;
        if (!prefaceBuf.subarray(0, LAN_WIRE_PREFACE.length).equals(LAN_WIRE_PREFACE)) {
          fail(true);
          return;
        }
        prefaceSeen = true;
        frameBytes = prefaceBuf.subarray(LAN_WIRE_PREFACE.length);
        prefaceBuf = Buffer.alloc(0);
        try {
          tlsSock.write(
            encodeJsonFrame(LAN_FRAME_TYPES.HELLO, {
              protocol: LAN_PROTOCOL_VERSION,
              machine_id: this.#localMachineId,
              peer_id: this.#localPeerId,
              server_nonce: serverNonce,
              server_cert_sha256: this.#cert.certSha256,
              ts_ms: Date.now(),
            })
          );
        } catch {
          fail(false);
          return;
        }
        if (frameBytes.length === 0) return;
      }

      let frames;
      try {
        frames = decoder.push(frameBytes);
      } catch {
        fail(true);
        return;
      }
      if (frames.length === 0) return;

      const first = frames[0];
      if (first.frameType !== LAN_FRAME_TYPES.AUTH) {
        fail(true);
        return;
      }
      let auth;
      try {
        auth = decodeJsonFramePayload(first.payload);
      } catch {
        fail(true);
        return;
      }

      const remoteMachineId = String(auth?.machine_id ?? "");
      const remotePeerId = String(auth?.peer_id ?? "");
      const clientNonce = String(auth?.client_nonce ?? "");
      const tsMs = Number(auth?.ts_ms ?? 0);
      const clientHmac = String(auth?.client_hmac ?? "").toLowerCase();

      if (
        auth?.protocol !== LAN_PROTOCOL_VERSION ||
        !this.#allowedPeers.has(remoteMachineId) ||
        remoteMachineId === this.#localMachineId ||
        clientNonce.length < 16 ||
        !Number.isFinite(tsMs) ||
        Math.abs(Date.now() - tsMs) > AUTH_CLOCK_SKEW_MS
      ) {
        fail(true);
        return;
      }

      const expectedClientHmac = this.#computeClientHmac({
        serverNonce,
        clientNonce,
        serverCertSha256: this.#cert.certSha256,
        peerId: remotePeerId,
        machineId: remoteMachineId,
        tsMs,
      });
      if (!timingSafeEqualHex(clientHmac, expectedClientHmac)) {
        fail(true);
        return;
      }

      const serverHmac = this.#computeServerHmac({
        serverNonce,
        clientNonce,
        serverCertSha256: this.#cert.certSha256,
        peerId: this.#localPeerId,
        machineId: this.#localMachineId,
      });

      const trailingFrames = frames.slice(1);
      const remainderBuf = decoder.drainRemainder();
      settled = true;
      cleanup(false);
      try {
        tlsSock.write(
          encodeJsonFrame(LAN_FRAME_TYPES.AUTH_OK, {
            ok: true,
            machine_id: this.#localMachineId,
            peer_id: this.#localPeerId,
            server_hmac: serverHmac,
          })
        );
      } catch {
        try { tlsSock.destroy(); } catch {}
        return;
      }

      const session = new LanDirectSession({
        socket: tlsSock,
        direction: "inbound",
        remoteAddr: remoteIp || "unknown",
        remoteMachineId,
        remotePeerId,
        mesh: this,
        idleTimeoutMs: this.#idleTimeoutMs,
        heartbeatIntervalMs: this.#heartbeatIntervalMs,
        initialFrames: trailingFrames,
        initialBuffer: remainderBuf,
      });
      this.#registerSession(session);
    };

    tlsSock.on("data", onData);
    tlsSock.once("error", onError);
    tlsSock.once("close", onClose);
  }

  async #dialAddress(targetMachine, ip, port, expectedCertSha256) {
    const meshSignal = this.#closeController.signal;
    return await new Promise((resolve, reject) => {
      let settled = false;
      let rawSocket = null;
      let tlsSocket = null;
      const decoder = new WireFrameDecoder(MAX_UNAUTH_FRAME_BYTES);
      let stage = "hello";
      const clientNonce = crypto.randomBytes(24).toString("hex");
      let expectedServerHmac = null;
      let serverPeerId = this.#allowedPeers.get(targetMachine) ?? `M_${targetMachine}`;

      let connectTimer = null;
      const cleanupListeners = () => {
        clearTimeout(timer);
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        meshSignal.removeEventListener("abort", onAbort);
        if (tlsSocket) {
          tlsSocket.off("data", onData);
          tlsSocket.off("error", onTlsError);
          tlsSocket.off("close", onTlsClose);
        }
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
        if (rawSocket && !rawSocket.destroyed) rawSocket.destroy();
        reject(err);
      };
      const finishResolve = (session) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(session);
      };

      const onAbort = () => finishReject(createRelayError("LAN_CLOSED", "LanDirectMesh closed during dial"));
      if (meshSignal.aborted) {
        onAbort();
        return;
      }
      meshSignal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finishReject(createRelayError("LAN_CONNECT_TIMEOUT", `LAN handshake timeout to ${ip}:${port}`));
      }, this.#connectTimeoutMs + this.#handshakeTimeoutMs);
      timer.unref?.();

      connectTimer = setTimeout(() => {
        finishReject(createRelayError("LAN_CONNECT_TIMEOUT", `LAN TCP connect timeout to ${ip}:${port}`));
      }, this.#connectTimeoutMs);
      connectTimer.unref?.();

      rawSocket = net.connect({
        host: ip,
        port,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 15_000,
      });
      rawSocket.once("error", (err) => {
        finishReject(createRelayError("LAN_TCP_ERROR", err.message, { cause: err }));
      });
      rawSocket.once("connect", () => {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        if (settled) return;
        if (this.#closed) {
          finishReject(createRelayError("LAN_CLOSED", "LanDirectMesh closed during connect"));
          return;
        }
        rawSocket.setNoDelay(true);
        tlsSocket = tls.connect({
          socket: rawSocket,
          minVersion: "TLSv1.3",
          rejectUnauthorized: false,
          checkServerIdentity: () => undefined,
        });
        tlsSocket.setNoDelay?.(true);
        tlsSocket.once("error", onTlsError);
        tlsSocket.once("close", onTlsClose);
        tlsSocket.once("secureConnect", () => {
          if (settled) return;
          if (this.#closed) {
            finishReject(createRelayError("LAN_CLOSED", "LanDirectMesh closed during TLS"));
            return;
          }
          const peerCert = tlsSocket.getPeerCertificate(false);
          if (!peerCert || !Buffer.isBuffer(peerCert.raw) || peerCert.raw.length === 0) {
            this.#stats.auth_rejections += 1;
            finishReject(createRelayError("LAN_CERT_MISSING", "LAN peer presented no certificate"));
            return;
          }
          const actualSha = sha256Hex(peerCert.raw);
          if (!timingSafeEqualHex(actualSha, expectedCertSha256)) {
            this.#stats.auth_rejections += 1;
            finishReject(
              createRelayError("LAN_CERT_PIN_MISMATCH", `LAN cert mismatch for ${targetMachine}: expected ${expectedCertSha256}, got ${actualSha}`)
            );
            return;
          }
          tlsSocket.on("data", onData);
          try {
            tlsSocket.write(LAN_WIRE_PREFACE);
          } catch (err) {
            finishReject(createRelayError("LAN_WRITE_ERROR", err.message, { cause: err }));
          }
        });
      });

      const onTlsError = (err) => finishReject(createRelayError("LAN_TLS_ERROR", err.message, { cause: err }));
      const onTlsClose = () => finishReject(createRelayError("LAN_CONNECTION_CLOSED", "LAN TLS closed during handshake"));

      const onData = (chunk) => {
        if (settled) return;
        try {
          const frames = decoder.push(chunk);
          for (let i = 0; i < frames.length; i += 1) {
            const frame = frames[i];
            if (stage === "hello") {
              if (frame.frameType !== LAN_FRAME_TYPES.HELLO) {
                finishReject(createRelayError("LAN_HANDSHAKE_ERROR", "Expected LAN_HELLO"));
                return;
              }
              const hello = decodeJsonFramePayload(frame.payload);
              if (
                hello?.protocol !== LAN_PROTOCOL_VERSION ||
                hello?.machine_id !== targetMachine ||
                !timingSafeEqualHex(String(hello?.server_cert_sha256 ?? "").toLowerCase(), expectedCertSha256) ||
                typeof hello?.server_nonce !== "string" ||
                hello.server_nonce.length < 16
              ) {
                this.#stats.auth_rejections += 1;
                finishReject(createRelayError("LAN_HELLO_INVALID", `Invalid LAN_HELLO from ${targetMachine}`));
                return;
              }
              serverPeerId = String(hello.peer_id ?? serverPeerId);
              const tsMs = Date.now();
              const clientHmac = this.#computeClientHmac({
                serverNonce: hello.server_nonce,
                clientNonce,
                serverCertSha256: expectedCertSha256,
                peerId: this.#localPeerId,
                machineId: this.#localMachineId,
                tsMs,
              });
              expectedServerHmac = this.#computeServerHmac({
                serverNonce: hello.server_nonce,
                clientNonce,
                serverCertSha256: expectedCertSha256,
                peerId: serverPeerId,
                machineId: targetMachine,
              });
              stage = "auth_ok";
              tlsSocket.write(
                encodeJsonFrame(LAN_FRAME_TYPES.AUTH, {
                  protocol: LAN_PROTOCOL_VERSION,
                  machine_id: this.#localMachineId,
                  peer_id: this.#localPeerId,
                  client_nonce: clientNonce,
                  ts_ms: tsMs,
                  client_hmac: clientHmac,
                })
              );
            } else if (stage === "auth_ok") {
              if (frame.frameType !== LAN_FRAME_TYPES.AUTH_OK) {
                finishReject(createRelayError("LAN_AUTH_REJECTED", "Expected LAN_AUTH_OK"));
                return;
              }
              const ok = decodeJsonFramePayload(frame.payload);
              if (
                !ok?.ok ||
                ok.machine_id !== targetMachine ||
                !timingSafeEqualHex(String(ok.server_hmac ?? "").toLowerCase(), expectedServerHmac)
              ) {
                this.#stats.auth_rejections += 1;
                finishReject(createRelayError("LAN_SERVER_HMAC_INVALID", `Invalid LAN_AUTH_OK HMAC from ${targetMachine}`));
                return;
              }
              const trailingFrames = frames.slice(i + 1);
              const remainderBuf = decoder.drainRemainder();
              cleanupListeners();
              const session = new LanDirectSession({
                socket: tlsSocket,
                direction: "outbound",
                remoteAddr: `${ip}:${port}`,
                remoteMachineId: targetMachine,
                remotePeerId: serverPeerId,
                mesh: this,
                idleTimeoutMs: this.#idleTimeoutMs,
                heartbeatIntervalMs: this.#heartbeatIntervalMs,
                initialFrames: trailingFrames,
                initialBuffer: remainderBuf,
              });
              finishResolve(this.#registerSession(session));
              return;
            }
          }
        } catch (err) {
          finishReject(err);
        }
      };
    });
  }

  async #dialPeer(targetMachine, { signal = null, ignoreBackoff = false } = {}) {
    if (this.#closed || !this.#started) {
      throw createRelayError("LAN_NOT_STARTED", "LanDirectMesh is not running");
    }
    const existing = this.#sessionsByMachine.get(targetMachine);
    if (existing?.isOpen) return existing;

    let sharedPromise = this.#dialInFlight.get(targetMachine);
    if (!sharedPromise) {
      const ann = this.#peerAnnouncements.get(targetMachine);
      if (!ann || Date.now() - ann.received_at_ms > this.#announceMaxAgeMs) {
        throw createRelayError("LAN_PEER_UNKNOWN", `No fresh LAN announcement for ${targetMachine}`);
      }
      if (!ignoreBackoff) {
        const bo = this.#dialBackoff.get(targetMachine);
        if (bo && Date.now() < bo.nextAllowedAtMs) {
          throw createRelayError("LAN_BACKOFF_ACTIVE", `LAN dial backoff active for ${targetMachine}`);
        }
      }

      sharedPromise = (async () => {
        const errors = [];
        let authMismatchCode = null;
        for (const ip of ann.addrs) {
          if (this.#closed) break;
          const already = this.#sessionsByMachine.get(targetMachine);
          if (already?.isOpen) return already;
          try {
            return await this.#dialAddress(targetMachine, ip, ann.port, ann.cert_sha256);
          } catch (err) {
            if (err?.code === "LAN_CLOSED") throw err;
            errors.push(`${ip}:${ann.port}:${err.code ?? err.message}`);
            if (err.code === "LAN_CERT_PIN_MISMATCH" || err.code === "LAN_SERVER_HMAC_INVALID") {
              authMismatchCode = err.code;
              break;
            }
          }
        }
        if (!this.#closed) {
          const prev = this.#dialBackoff.get(targetMachine) ?? { failures: 0, nextAllowedAtMs: 0 };
          const failures = Math.min(prev.failures + 1, 6);
          const delayMs = Math.min(60_000, 2_000 * (2 ** (failures - 1)));
          this.#dialBackoff.set(targetMachine, { failures, nextAllowedAtMs: Date.now() + delayMs });
          if (authMismatchCode) {
            this.emit("peer_reannounce_needed", { machine_id: targetMachine, reason: authMismatchCode });
          } else if (failures >= 2) {
            this.emit("peer_reannounce_needed", { machine_id: targetMachine, reason: "dial_failures", failures });
          } else if (failures === 1 && this.#reconnectDelayMs > 0 && !this.hasActiveSession(targetMachine)) {
            this.#schedulePeerReconnect(targetMachine, delayMs);
          }
        }
        throw createRelayError("LAN_UNREACHABLE", `Failed to reach ${targetMachine} over LAN (${errors.join(", ")})`);
      })().finally(() => {
        this.#dialInFlight.delete(targetMachine);
      });
      this.#dialInFlight.set(targetMachine, sharedPromise);
      sharedPromise.catch(() => {});
    }

    if (!signal) return await sharedPromise;
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? createRelayError("ABORT_ERR", "LAN dial wait aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      sharedPromise.then(
        (sess) => { signal.removeEventListener("abort", onAbort); resolve(sess); },
        (err) => { signal.removeEventListener("abort", onAbort); reject(err); }
      );
    });
  }

  async pushBundleFile({
    targetMachine,
    bundleId,
    bundlePath,
    bundleSha256,
    totalBytes,
    ttlSec = 7200,
    timeoutMs = undefined,
    idleTimeoutMs = undefined,
    signal,
  }) {
    if (!this.#started || this.#closed) {
      throw createRelayError("LAN_NOT_STARTED", "LanDirectMesh is not started");
    }
    if (!isSafeLanBundleId(bundleId)) {
      throw createRelayError("LAN_BUNDLE_ID_INVALID", `Invalid bundleId: ${bundleId}`);
    }
    let session = this.#sessionsByMachine.get(targetMachine);
    if (!session?.isOpen) {
      session = await this.#dialPeer(targetMachine, { signal, ignoreBackoff: false });
    }
    const res = await session.pushBundleFile({
      bundleId,
      bundlePath,
      bundleSha256,
      totalBytes,
      ttlSec,
      timeoutMs,
      idleTimeoutMs,
      signal,
    });
    this.#stats.lan_bundles_sent += 1;
    if (!res.skippedUpload) {
      this.#stats.lan_bytes_sent += totalBytes;
      this.#stats.last_push_bps = Math.round((totalBytes * 1000) / Math.max(1, res.durationMs));
    }
    return {
      bundle_id: bundleId,
      bundle_sha256: bundleSha256,
      total_bytes: totalBytes,
      transport: "lan_direct",
      remote_addr: session.remoteAddr,
      status: res.status,
      skipped_upload: res.skippedUpload,
      duration_ms: res.durationMs,
    };
  }

  recordFallback() {
    this.#stats.lan_fallback_count += 1;
  }

  releaseReservedBytes(reserveKey) {
    if (!reserveKey) return;
    const prev = this.#reservedBytesByKey.get(reserveKey);
    if (prev !== undefined) {
      this.#reservedBytesByKey.delete(reserveKey);
      this.#totalReservedBytes = Math.max(0, this.#totalReservedBytes - prev);
    }
  }

  async reserveCacheCapacity(reserveKey, incomingBytes) {
    await this.#sweepExpiredCache();
    if (incomingBytes > this.#maxCacheBytes) {
      throw createRelayError("LAN_CACHE_QUOTA_EXCEEDED", `Bundle ${incomingBytes} exceeds maxCacheBytes ${this.#maxCacheBytes}`);
    }
    const now = Date.now();
    if (this.#cacheTotalBytes + this.#totalReservedBytes + incomingBytes > this.#maxCacheBytes) {
      const evictable = [...this.#cacheIndex.values()]
        .filter((entry) => now - entry.createdAtMs >= this.#evictProtectMs)
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
      for (const entry of evictable) {
        if (this.#cacheTotalBytes + this.#totalReservedBytes + incomingBytes <= this.#maxCacheBytes) break;
        await this.#deleteCacheEntry(entry.bundleId);
      }
    }
    if (this.#cacheTotalBytes + this.#totalReservedBytes + incomingBytes > this.#maxCacheBytes) {
      throw createRelayError(
        "LAN_CACHE_QUOTA_EXCEEDED",
        `LAN cache quota full (${this.#cacheTotalBytes + this.#totalReservedBytes}+${incomingBytes} > ${this.#maxCacheBytes})`
      );
    }
    this.#reservedBytesByKey.set(reserveKey, incomingBytes);
    this.#totalReservedBytes += incomingBytes;
  }

  async #scanExistingCache() {
    this.#cacheIndex.clear();
    this.#cacheTotalBytes = 0;
    const now = Date.now();
    let names;
    try {
      names = await fs.readdir(this.#stagingDir);
    } catch {
      return;
    }
    const validBundleFiles = new Set();
    for (const name of names) {
      const full = path.join(this.#stagingDir, name);
      if (name.endsWith(".part") || name.endsWith(".tmp")) {
        await fs.unlink(full).catch(() => {});
        continue;
      }
      if (!name.endsWith(".meta.json")) continue;
      try {
        const meta = JSON.parse(await fs.readFile(full, "utf8"));
        const bundleId = String(meta?.bundle_id ?? "");
        const sha = String(meta?.bundle_sha256 ?? "").toLowerCase();
        const bytes = Number(meta?.total_bytes ?? -1);
        const expiresAtMs = Number(meta?.expires_at_ms ?? 0);
        const filePath = this.#bundleFilePath(bundleId);
        if (!isSafeLanBundleId(bundleId) || !SHA256_RE.test(sha) || expiresAtMs <= now) {
          await fs.unlink(full).catch(() => {});
          await fs.unlink(filePath).catch(() => {});
          continue;
        }
        const st = await fs.stat(filePath);
        if (!st.isFile() || st.size !== bytes) {
          await fs.unlink(full).catch(() => {});
          await fs.unlink(filePath).catch(() => {});
          continue;
        }
        validBundleFiles.add(path.basename(filePath));
        this.#cacheIndex.set(bundleId, {
          bundleId,
          filePath,
          metaPath: full,
          sha256: sha,
          bytes,
          expiresAtMs,
          createdAtMs: Number(meta?.created_at_ms ?? now),
        });
        this.#cacheTotalBytes += bytes;
      } catch {
        await fs.unlink(full).catch(() => {});
      }
    }
    // Clean any orphaned .v2 files that have no valid .meta.json counterpart.
    for (const name of names) {
      if (name.endsWith(".v2") && !validBundleFiles.has(name)) {
        await fs.unlink(path.join(this.#stagingDir, name)).catch(() => {});
      }
    }
    if (this.#cacheTotalBytes > this.#maxCacheBytes) {
      const entries = [...this.#cacheIndex.values()].sort((a, b) => a.createdAtMs - b.createdAtMs);
      for (const entry of entries) {
        if (this.#cacheTotalBytes <= this.#maxCacheBytes) break;
        await this.#deleteCacheEntry(entry.bundleId);
      }
    }
  }

  async #deleteCacheEntry(bundleId) {
    const entry = this.#cacheIndex.get(bundleId);
    if (!entry) return;
    this.#cacheIndex.delete(bundleId);
    this.#cacheTotalBytes = Math.max(0, this.#cacheTotalBytes - entry.bytes);
    await fs.unlink(entry.filePath).catch(() => {});
    await fs.unlink(entry.metaPath).catch(() => {});
  }

  async #sweepExpiredCache() {
    if (this.#closed) return;
    const now = Date.now();
    for (const [bundleId, entry] of [...this.#cacheIndex.entries()]) {
      if (entry.expiresAtMs <= now) {
        await this.#deleteCacheEntry(bundleId);
      }
    }
  }

  async hasValidCachedBundle(bundleId, expectedSha256) {
    const entry = this.#cacheIndex.get(bundleId);
    if (!entry) return false;
    if (entry.expiresAtMs <= Date.now()) {
      await this.#deleteCacheEntry(bundleId);
      return false;
    }
    if (!timingSafeEqualHex(entry.sha256, expectedSha256)) return false;
    try {
      const st = await fs.stat(entry.filePath);
      return st.isFile() && st.size === entry.bytes;
    } catch {
      await this.#deleteCacheEntry(bundleId);
      return false;
    }
  }

  async commitReceivedBundle({ bundleId, partPath, bundleSha256, totalBytes, ttlMs, fromMachine, reserveKey = null }) {
    const filePath = this.#bundleFilePath(bundleId);
    const metaPath = this.#bundleMetaPath(bundleId);
    const metaTmp = `${metaPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    let movedToFinal = false;
    try {
      if (this.#cacheIndex.has(bundleId)) {
        await this.#deleteCacheEntry(bundleId);
      }
      await fs.rename(partPath, filePath);
      movedToFinal = true;
      const now = Date.now();
      const meta = {
        bundle_id: bundleId,
        bundle_sha256: bundleSha256,
        total_bytes: totalBytes,
        from_machine: fromMachine,
        created_at_ms: now,
        expires_at_ms: now + Math.max(5_000, ttlMs || this.#bundleTtlMs),
      };
      await fs.writeFile(metaTmp, JSON.stringify(meta), "utf8");
      await fs.rename(metaTmp, metaPath);

      this.releaseReservedBytes(reserveKey);
      this.#cacheIndex.set(bundleId, {
        bundleId,
        filePath,
        metaPath,
        sha256: bundleSha256,
        bytes: totalBytes,
        expiresAtMs: meta.expires_at_ms,
        createdAtMs: now,
      });
      this.#cacheTotalBytes += totalBytes;
      this.#stats.lan_bundles_received += 1;
      this.#stats.lan_bytes_received += totalBytes;
    } catch (err) {
      this.releaseReservedBytes(reserveKey);
      await fs.unlink(metaTmp).catch(() => {});
      if (movedToFinal) await fs.unlink(filePath).catch(() => {});
      throw err;
    }
  }

  async consumeStoredBundle(bundleId, expectedSha256, destPath) {
    if (!isSafeLanBundleId(bundleId)) return null;
    const entry = this.#cacheIndex.get(bundleId);
    if (!entry) return null;
    if (expectedSha256 && !timingSafeEqualHex(entry.sha256, String(expectedSha256).toLowerCase())) {
      return null;
    }
    try {
      const actual = await hashFileSha256(entry.filePath);
      if (expectedSha256 && !timingSafeEqualHex(actual.sha256, String(expectedSha256).toLowerCase())) {
        await this.#deleteCacheEntry(bundleId);
        return null;
      }
      await moveOrCopyFile(entry.filePath, destPath);
      this.#cacheIndex.delete(bundleId);
      this.#cacheTotalBytes = Math.max(0, this.#cacheTotalBytes - entry.bytes);
      await fs.unlink(entry.metaPath).catch(() => {});
      return { bundleId, sha256: actual.sha256, bytes: actual.bytes };
    } catch {
      await this.#deleteCacheEntry(bundleId);
      return null;
    }
  }

  getDiagnostics() {
    const ann = this.getLocalAnnouncement();
    return {
      enabled: true,
      started: this.#started && !this.#closed,
      listen_port: this.#boundPort || null,
      port_fallback: this.#portFallback,
      local_addrs: ann?.addrs ?? [],
      cert_sha256_prefix: this.#cert?.certSha256?.slice(0, 16) ?? null,
      sessions: [...this.#sessionsByMachine.values()].map((s) => s.getDiagnostics()),
      announced_peers: [...this.#peerAnnouncements.values()].map((a) => ({
        machine_id: a.machine_id,
        addrs: a.addrs,
        port: a.port,
        age_ms: Math.max(0, Date.now() - a.received_at_ms),
      })),
      cache_entries: this.#cacheIndex.size,
      cache_bytes: this.#cacheTotalBytes,
      reserved_bytes: this.#totalReservedBytes,
      stats: { ...this.#stats },
    };
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;

    this.#closingPromise = (async () => {
      this.#closeController.abort(createRelayError("LAN_CLOSED", "LanDirectMesh closed"));
      if (this.#ttlSweepTimer) {
        clearInterval(this.#ttlSweepTimer);
        this.#ttlSweepTimer = null;
      }
      if (this.#reconnectTimer) {
        clearInterval(this.#reconnectTimer);
        this.#reconnectTimer = null;
      }
      for (const timer of this.#peerRetryTimers.values()) {
        clearTimeout(timer);
      }
      this.#peerRetryTimers.clear();
      for (const sock of this.#rawConnSockets) {
        try { sock.destroy(); } catch {}
      }
      this.#rawConnSockets.clear();
      for (const sock of this.#unauthSockets) {
        try { sock.destroy(); } catch {}
      }
      this.#unauthSockets.clear();

      const allSessions = [...this.#sessionsByMachine.values(), ...this.#retiringSessions];
      this.#sessionsByMachine.clear();
      this.#retiringSessions.clear();
      await Promise.allSettled(allSessions.map((s) => s.closeAsync()));

      this.#peerAnnouncements.clear();
      this.#dialBackoff.clear();
      this.#reservedBytesByKey.clear();
      this.#totalReservedBytes = 0;

      if (this.#server) {
        const srv = this.#server;
        this.#server = null;
        await new Promise((resolve) => {
          try { srv.close(() => resolve()); } catch { resolve(); }
        });
      }
    })();

    return await this.#closingPromise;
  }
}
