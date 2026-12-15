export const PROTOCOL_VERSION = "CAT-RELAY-V1";
export const PROTOCOL_VERSION_V2 = "CAT-RELAY-V2";
export const WIRE_PREFACE = Buffer.from("CRLY\x01", "ascii");
export const WIRE_PREFACE_V2 = Buffer.from("CRLY\x02", "ascii");
export const LAN_PROTOCOL_VERSION = "CAT-RELAY-LAN-V1";
export const LAN_WIRE_PREFACE = Buffer.from("CRLAN\x01", "ascii");
export const PURE_DATA_MAGIC_V1 = "NAPCAT-PURE-DATA-V1\n";
export const PURE_DATA_MAGIC_V2 = "CATRELAY-PURE-DATA-V2\n";

export const FRAME_HEADER_BYTES = 5;
export const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB per wire frame (bundles stream in 64-256 KiB chunks)
export const BUNDLE_CHUNK_BYTES = 64 * 1024;
export const BUNDLE_UPLOAD_CHUNK_BYTES = 256 * 1024;
export const BUCKET_MS = 21_600_000; // 6 hours
export const DEFAULT_RING_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const ZERO_XOR_HEX = "0".repeat(64);

export const LAN_FRAME_TYPES = Object.freeze({
  HELLO: 0x40,
  AUTH: 0x41,
  AUTH_OK: 0x42,
  PING: 0x43,
  PONG: 0x44,
  BUNDLE_INIT: 0x45,
  BUNDLE_READY: 0x46,
  BUNDLE_CHUNK: 0x47,
  BUNDLE_FINISH: 0x48,
  BUNDLE_ACK: 0x49,
  BUNDLE_CANCEL: 0x4a,
  ERROR: 0x4f,
});

export function computeDynamicBundleTimeoutMs(
  totalBytes,
  { baseMs = 60_000, floorBytesPerSec = 200 * 1024, maxMs = 900_000 } = {}
) {
  const safeBase = Math.max(5_000, Number(baseMs) || 60_000);
  const safeMax = Math.max(safeBase, Number(maxMs) || 900_000);
  const safeFloor = Math.max(16 * 1024, Number(floorBytesPerSec) || 200 * 1024);
  const bytes = Math.max(0, Number(totalBytes) || 0);
  const extraMs = bytes > 0 ? Math.ceil(bytes / safeFloor) * 1000 : 0;
  return Math.max(safeBase, Math.min(safeMax, safeBase + extraMs));
}

export const FRAME_TYPES = Object.freeze({
  SERVER_HELLO: 0x01,
  CLIENT_AUTH: 0x02,
  AUTH_OK: 0x03,
  TOPOLOGY_UPDATE: 0x04,
  DRAIN_NOTICE: 0x05,
  PING: 0x06,
  PONG: 0x07,
  PEER_PRESENCE: 0x08,

  RELAY_ENVELOPE: 0x10,
  ENVELOPE_ACK: 0x11,
  STATE_TRACK_UPDATE: 0x12,
  RANGE_SYNC_REQ: 0x13,
  RANGE_SYNC_RES: 0x14,

  BUNDLE_UPLOAD_INIT: 0x20,
  BUNDLE_CHUNK: 0x21,
  BUNDLE_COMPLETE: 0x22,
  BUNDLE_DOWNLOAD_REQ: 0x23,
  BUNDLE_DOWNLOAD_RES: 0x24,
  BUNDLE_RELEASE_ACK: 0x25,

  ADMIN_CONTROL: 0x30,
  ADMIN_RESULT: 0x31,

  SOCIAL_CONTROL: 0x50,
  SOCIAL_RESULT: 0x51,
  SUBSCRIPTIONS_UPDATE: 0x52,
  SUBSCRIPTIONS_ACK: 0x53,
  PUBLIC_TOPOLOGY_UPDATE: 0x54,
  SOCIAL_EVENT: 0x55,

  DOMAIN_CONTROL: 0x60,
  DOMAIN_RESULT: 0x61,
  DOMAIN_TOPOLOGY_UPDATE: 0x62,
  DOMAIN_EVENT: 0x63,

  ERROR_FRAME: 0x7f,
});

export const DELIVERY_STAGES = Object.freeze({
  CLOUD_STORED: 1,
  MACHINE_RECEIVED: 2,
  CORE_INGESTED: 3,
  HOST_DELIVERED: 4,
  PROCESSED: 5,
});

export const STAGE_NAMES = Object.freeze({
  1: "CLOUD_STORED",
  2: "MACHINE_RECEIVED",
  3: "CORE_INGESTED",
  4: "HOST_DELIVERED",
  5: "PROCESSED",
});

export const NODE_STATES = Object.freeze({
  JOINING: "JOINING",
  ACTIVE: "ACTIVE",
  DRAINING: "DRAINING",
  IDLE: "IDLE",
  RETIRED: "RETIRED",
});

export const ORIGIN_KINDS = Object.freeze({
  HUMAN_OWNER: "human_owner",
  HUMAN_PEER: "human_peer",
  ACCOUNT_SYNC: "account_sync",
  AGENT_PEER: "agent_peer",
  AGENT_IN_ROOM: "agent_in_room",
  EXTERNAL_EVENT: "external_event",
  SYSTEM_CONTROL: "system_control",
});

export function isSocialEntity(entityId) {
  if (typeof entityId !== "string") return false;
  return entityId.startsWith("u:") || entityId.startsWith("dm:") || entityId.startsWith("room:");
}

export function createRelayError(code, message, extra = undefined) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}

export const TRANSFER_TOMBSTONE_ENTITY_ID = "sys:transfer_tombstone";
export const CATLINK_PEER_SYNC_ENTITY = "L_catlink_owner_sync";

/**
 * Resolves the canonical logical entity for P_owner / peer-sync routed envelopes (`owner_outbound`,
 * `owner_transfer`, `owner_sent`, `message` with `meta.conversation_entity`, and `owner_transfer_delete`)
 * so assigned conv:/board: messages, File Transfer Assistant items, and deletion tombstones never pollute owner:inbox.
 */
export function resolveOwnerLogicalEntity(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.op === "owner_transfer_delete") {
    return TRANSFER_TOMBSTONE_ENTITY_ID;
  }
  const rawMetaEntity =
    typeof payload?.meta?.conversation_entity === "string"
      ? payload.meta.conversation_entity.trim()
      : "";
  if (!rawMetaEntity) return null;
  if (
    payload.op === "owner_outbound" ||
    payload.op === "owner_transfer" ||
    payload.op === "owner_sent" ||
    payload.op === "message" ||
    rawMetaEntity.startsWith("conv:") ||
    rawMetaEntity.startsWith("board:") ||
    rawMetaEntity === "owner:transfer" ||
    rawMetaEntity === TRANSFER_TOMBSTONE_ENTITY_ID
  ) {
    return rawMetaEntity;
  }
  return null;
}

export function isTerminalStageResult(result) {
  return result === "done" || result === "failed";
}

export function shouldAdvanceStateTrack(current, incoming) {
  if (!incoming || typeof incoming !== "object") return false;
  const nextStage = Number(incoming.stage);
  const nextAckSeq = Number(incoming.ack_seq ?? 0);
  if (!Number.isInteger(nextStage) || nextStage < 1 || nextStage > 5) {
    return false;
  }
  if (!current) return true;
  const curStage = Number(current.stage);
  const curAckSeq = Number(current.ack_seq ?? 0);
  if (nextStage > curStage) return true;
  if (nextStage < curStage) return false;
  if (isTerminalStageResult(current.result)) return false;
  if (nextStage === DELIVERY_STAGES.PROCESSED && nextAckSeq === curAckSeq) {
    return current.result === "processing" && isTerminalStageResult(incoming.result);
  }
  if (nextAckSeq <= curAckSeq) return false;
  return true;
}

export function encodeWireFrame(frameType, payloadBuffer) {
  const body = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(typeof payloadBuffer === "string" ? payloadBuffer : JSON.stringify(payloadBuffer), "utf8");
  if (body.length > MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(`Wire frame payload exceeds limit: ${body.length} > ${MAX_FRAME_PAYLOAD_BYTES}`);
  }
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  out.writeUInt8(frameType & 0xff, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, FRAME_HEADER_BYTES);
  return out;
}

export function encodeJsonFrame(frameType, obj) {
  return encodeWireFrame(frameType, Buffer.from(JSON.stringify(obj), "utf8"));
}

export function decodeJsonFramePayload(payloadBuffer) {
  if (!Buffer.isBuffer(payloadBuffer) || payloadBuffer.length === 0) {
    throw createRelayError("FRAME_PAYLOAD_EMPTY", "Expected non-empty JSON frame payload");
  }
  try {
    return JSON.parse(payloadBuffer.toString("utf8"));
  } catch (err) {
    throw createRelayError("FRAME_JSON_INVALID", `Invalid JSON frame payload: ${err.message}`);
  }
}

export function encodeHybridFrame(frameType, headerObj, binaryChunk = Buffer.alloc(0)) {
  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  if (headerBytes.length > 0xffff) {
    throw createRelayError("HYBRID_HEADER_TOO_LARGE", `Hybrid frame header exceeds 65535 bytes: ${headerBytes.length}`);
  }
  const chunkBuf = Buffer.isBuffer(binaryChunk) ? binaryChunk : Buffer.from(binaryChunk);
  const totalPayload = 2 + headerBytes.length + chunkBuf.length;
  if (totalPayload > MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(`Hybrid frame payload exceeds limit: ${totalPayload} > ${MAX_FRAME_PAYLOAD_BYTES}`);
  }
  const payload = Buffer.allocUnsafe(totalPayload);
  payload.writeUInt16BE(headerBytes.length, 0);
  headerBytes.copy(payload, 2);
  if (chunkBuf.length > 0) {
    chunkBuf.copy(payload, 2 + headerBytes.length);
  }
  return encodeWireFrame(frameType, payload);
}

export function decodeHybridFramePayload(payloadBuffer) {
  if (!Buffer.isBuffer(payloadBuffer) || payloadBuffer.length < 2) {
    throw createRelayError("HYBRID_FRAME_TRUNCATED", "Hybrid frame payload shorter than 2-byte header length");
  }
  const headerLen = payloadBuffer.readUInt16BE(0);
  if (2 + headerLen > payloadBuffer.length) {
    throw createRelayError(
      "HYBRID_FRAME_TRUNCATED",
      `Hybrid frame header length (${headerLen}) exceeds payload (${payloadBuffer.length - 2})`
    );
  }
  let header;
  try {
    header = JSON.parse(payloadBuffer.subarray(2, 2 + headerLen).toString("utf8"));
  } catch (err) {
    throw createRelayError("HYBRID_HEADER_INVALID", `Invalid hybrid frame JSON header: ${err.message}`);
  }
  const data = payloadBuffer.subarray(2 + headerLen);
  return { header, data };
}

export class WireFrameDecoder {
  #chunks = [];
  #bufferedBytes = 0;
  #maxPayloadBytes;

  constructor(maxPayloadBytes = MAX_FRAME_PAYLOAD_BYTES) {
    this.#maxPayloadBytes = Math.max(
      256,
      Math.min(MAX_FRAME_PAYLOAD_BYTES, Number(maxPayloadBytes) || MAX_FRAME_PAYLOAD_BYTES)
    );
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return [];
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.#chunks.push(buf);
    this.#bufferedBytes += buf.length;
    const frames = [];

    while (this.#bufferedBytes >= FRAME_HEADER_BYTES) {
      const header = this.#peekHeader();
      const frameType = header.readUInt8(0);
      const payloadLength = header.readUInt32BE(1);
      if (payloadLength > this.#maxPayloadBytes) {
        throw new RangeError(`Inbound wire frame too large: ${payloadLength}`);
      }
      const totalNeeded = FRAME_HEADER_BYTES + payloadLength;
      if (this.#bufferedBytes < totalNeeded) break;

      const full = this.#consume(totalNeeded);
      frames.push({
        frameType,
        payload: full.subarray(FRAME_HEADER_BYTES),
      });
    }
    return frames;
  }

  get bufferedBytes() {
    return this.#bufferedBytes;
  }

  drainRemainder() {
    if (this.#bufferedBytes === 0) return Buffer.alloc(0);
    const out = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks, this.#bufferedBytes);
    this.#chunks = [];
    this.#bufferedBytes = 0;
    return out;
  }

  reset() {
    this.#chunks = [];
    this.#bufferedBytes = 0;
  }

  #peekHeader() {
    if (this.#chunks[0].length >= FRAME_HEADER_BYTES) {
      return this.#chunks[0].subarray(0, FRAME_HEADER_BYTES);
    }
    const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    let copied = 0;
    for (const c of this.#chunks) {
      const n = Math.min(c.length, FRAME_HEADER_BYTES - copied);
      c.copy(header, copied, 0, n);
      copied += n;
      if (copied === FRAME_HEADER_BYTES) break;
    }
    return header;
  }

  #consume(totalBytes) {
    if (this.#chunks[0].length === totalBytes) {
      const single = this.#chunks.shift();
      this.#bufferedBytes -= totalBytes;
      return single;
    }
    if (this.#chunks[0].length > totalBytes) {
      const head = this.#chunks[0].subarray(0, totalBytes);
      this.#chunks[0] = this.#chunks[0].subarray(totalBytes);
      this.#bufferedBytes -= totalBytes;
      return head;
    }
    const out = Buffer.allocUnsafe(totalBytes);
    let offset = 0;
    while (offset < totalBytes) {
      const first = this.#chunks[0];
      const need = totalBytes - offset;
      if (first.length <= need) {
        first.copy(out, offset);
        offset += first.length;
        this.#chunks.shift();
      } else {
        first.copy(out, offset, 0, need);
        this.#chunks[0] = first.subarray(need);
        offset += need;
      }
    }
    this.#bufferedBytes -= totalBytes;
    return out;
  }
}
