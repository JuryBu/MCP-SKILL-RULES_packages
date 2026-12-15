import crypto from "node:crypto";
import zlib from "node:zlib";
import { createRelayError, ZERO_XOR_HEX } from "./protocol.mjs";

const HEX_64_RE = /^[a-f0-9]{64}$/i;
const HEX_24_RE = /^[a-f0-9]{24}$/i;

const LZ4_MIN_MATCH = 4;
const LZ4_MF_LIMIT = 12;
const LZ4_LAST_LITERALS = 5;
const LZ4_MAX_DISTANCE = 65535;
const LZ4_HASH_LOG = 16;
const LZ4_HASH_SIZE = 1 << LZ4_HASH_LOG;
const LZ4_HASH_SHIFT = 32 - LZ4_HASH_LOG;
const LZ4_PRIME_4 = 2654435761;

export function sha256Bytes(data) {
  return crypto.createHash("sha256").update(data).digest();
}

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function hmacSha256Hex(secret, message) {
  return crypto.createHmac("sha256", Buffer.from(String(secret), "utf8"))
    .update(Buffer.from(String(message), "utf8"))
    .digest("hex");
}

export function timingSafeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  if (!/^[a-f0-9]+$/.test(a) || !/^[a-f0-9]+$/.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function computeAuthHmac(clusterSecret, { challenge, peer_id, machine_id, role, timestamp_ms }) {
  const payload = `CAT-AUTH-V1|${challenge}|${peer_id}|${machine_id}|${role}|${String(timestamp_ms)}`;
  return hmacSha256Hex(clusterSecret, payload);
}

export function verifyAuthHmac(clusterSecret, params, expectedHmac) {
  const computed = computeAuthHmac(clusterSecret, params);
  return timingSafeEqualHex(computed, expectedHmac);
}

export function computeHealthAuthToken(clusterSecret) {
  return sha256Hex(Buffer.from(`CAT-HEALTH|${clusterSecret}`, "utf8"));
}

export function deriveEntityAeadKey(clusterSecret, targetEntity) {
  return sha256Bytes(Buffer.from(`CAT-AEAD-KEY-V1|${clusterSecret}|${targetEntity}`, "utf8"));
}

export function buildEnvelopeAad({ msg_id, from_peer, target_entity, origin_kind, created_at_ms }) {
  return Buffer.from(
    `CAT-ENV-V1|${msg_id}|${from_peer}|${target_entity}|${origin_kind}|${String(created_at_ms)}`,
    "utf8"
  );
}

export function deriveAccessPinToken(entityId, pin) {
  return sha256Hex(Buffer.from(`CAT-PIN-V1|${entityId}|${pin}`, "utf8"));
}

export function derivePinVerifierHash(accessToken) {
  return sha256Hex(Buffer.from(`CAT-VERIFY-V1|${accessToken}`, "utf8"));
}

export function verifyAccessToken(accessToken, pinVerifierHash) {
  if (!pinVerifierHash) return true;
  if (typeof accessToken !== "string" || !accessToken) return false;
  return timingSafeEqualHex(derivePinVerifierHash(accessToken), pinVerifierHash);
}

export function canonicalizeJsonValue(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  const sorted = {};
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalizeJsonValue(value[key]);
    }
  }
  return sorted;
}

function sanitizeManifestNodeForCanonical(node) {
  if (!node || typeof node !== "object") return node;
  const out = { ...node };
  if (out.remote_relay === null || out.remote_relay === undefined) {
    delete out.remote_relay;
  }
  if (Array.isArray(out.endpoints)) {
    out.endpoints = out.endpoints.map((ep) => {
      if (!ep || typeof ep !== "object") return ep;
      if (ep.servername === null || ep.servername === undefined) {
        const epOut = { ...ep };
        delete epOut.servername;
        return epOut;
      }
      return ep;
    });
  }
  return out;
}

export function canonicalManifestBody(manifest) {
  const nodes = Array.isArray(manifest?.nodes)
    ? manifest.nodes
        .map((n) => sanitizeManifestNodeForCanonical(n))
        .sort((a, b) => {
          const ka = String(a?.node_id ?? "");
          const kb = String(b?.node_id ?? "");
          return ka < kb ? -1 : ka > kb ? 1 : 0;
        })
    : [];
  const entities = manifest?.entities && typeof manifest.entities === "object" && !Array.isArray(manifest.entities)
    ? manifest.entities
    : {};
  const tombstones = Array.isArray(manifest?.tombstones)
    ? [...manifest.tombstones].sort((a, b) => {
        const ka = String(a?.kind ?? "");
        const kb = String(b?.kind ?? "");
        if (ka !== kb) return ka < kb ? -1 : 1;
        const ta = String(a?.target_id ?? "");
        const tb = String(b?.target_id ?? "");
        if (ta !== tb) return ta < tb ? -1 : 1;
        return Number(a?.deleted_at_ms ?? 0) - Number(b?.deleted_at_ms ?? 0);
      })
    : [];
  return JSON.stringify(canonicalizeJsonValue({ entities, nodes, tombstones }));
}

export function computeManifestHmac(clusterSecret, epoch, canonicalBodyOrManifest) {
  const canonicalBody = typeof canonicalBodyOrManifest === "string"
    ? canonicalBodyOrManifest
    : canonicalManifestBody(canonicalBodyOrManifest);
  return hmacSha256Hex(clusterSecret, `CAT-MANIFEST-V1|${String(epoch)}|${canonicalBody}`);
}

export function signClusterManifest(clusterSecret, manifest) {
  const canonicalBody = canonicalManifestBody(manifest);
  const signature_hmac = computeManifestHmac(clusterSecret, manifest.epoch, canonicalBody);
  return {
    ...manifest,
    signature_hmac,
  };
}

export function verifyClusterManifest(clusterSecret, manifest) {
  if (typeof clusterSecret !== "string" || clusterSecret.trim().length === 0) return false;
  if (!manifest || typeof manifest !== "object") return false;
  if (!Number.isSafeInteger(manifest.epoch) || manifest.epoch < 0) return false;
  if (typeof manifest.signature_hmac !== "string" || !HEX_64_RE.test(manifest.signature_hmac)) {
    return false;
  }
  const expected = computeManifestHmac(clusterSecret, manifest.epoch, manifest);
  return timingSafeEqualHex(expected, manifest.signature_hmac);
}

export function computeItemDigestBytes(msgId, plainSha256) {
  return sha256Bytes(Buffer.from(`${msgId}|${plainSha256}`, "utf8"));
}

export function computeItemDigestHex(msgId, plainSha256) {
  return computeItemDigestBytes(msgId, plainSha256).toString("hex");
}

export function computeStateDigestBytes(st) {
  const msgId = String(st?.msg_id ?? "");
  const reporterPeer = String(st?.reporter_peer ?? "");
  const stage = Number(st?.stage ?? 0);
  const ackSeq = Number(st?.ack_seq ?? 0);
  const result = st?.result ? String(st.result) : "";
  return sha256Bytes(
    Buffer.from(`CAT-STATE-DIGEST-V1|${msgId}|${reporterPeer}|${stage}|${ackSeq}|${result}`, "utf8"),
  );
}

export function xorDigestInto(target32, item32) {
  for (let i = 0; i < 32; i++) {
    target32[i] ^= item32[i];
  }
  return target32;
}

export function xorDigestsHex(digests) {
  if (!digests || digests.length === 0) return ZERO_XOR_HEX;
  const acc = Buffer.alloc(32, 0);
  for (const item of digests) {
    const buf = Buffer.isBuffer(item)
      ? item
      : Buffer.from(item, "hex");
    if (buf.length !== 32) {
      throw createRelayError("DIGEST_LENGTH_INVALID", `Expected 32-byte digest, got ${buf.length}`);
    }
    xorDigestInto(acc, buf);
  }
  return acc.toString("hex");
}

function lz4Hash4(buf, pos) {
  const v = (buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16) | (buf[pos + 3] << 24)) >>> 0;
  return (Math.imul(v, LZ4_PRIME_4) >>> LZ4_HASH_SHIFT) & (LZ4_HASH_SIZE - 1);
}

/**
 * Pure-JS standard LZ4 Block encoder with 4-byte little-endian uncompressed size prefix.
 * Wire-compatible with Rust `lz4_flex::block::compress_prepend_size`.
 */
export function lz4CompressPrependSize(input) {
  const src = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const srcLen = src.length;
  if (srcLen > 0xffffffff) {
    throw createRelayError("LZ4_INPUT_TOO_LARGE", "LZ4 block input exceeds uint32 size limit");
  }
  if (srcLen === 0) {
    const empty = Buffer.alloc(4, 0);
    return empty;
  }

  // Worst-case LZ4 bound: srcLen + (srcLen / 255) + 16, plus 4-byte size prefix.
  const maxDst = 4 + srcLen + Math.floor(srcLen / 255) + 32;
  const out = Buffer.allocUnsafe(maxDst);
  out.writeUInt32LE(srcLen >>> 0, 0);
  let op = 4;

  const hashTable = new Int32Array(LZ4_HASH_SIZE);
  hashTable.fill(-1);

  let anchor = 0;
  let ip = 0;
  const mfLimit = srcLen - LZ4_MF_LIMIT;
  const matchLimit = srcLen - LZ4_LAST_LITERALS;

  if (srcLen >= LZ4_MF_LIMIT) {
    hashTable[lz4Hash4(src, 0)] = 0;
    ip = 1;

    while (ip <= mfLimit) {
      let forwardIp = ip;
      let step = 1;
      let searchMatchNb = 1 << 6;
      let ref = -1;

      while (true) {
        ip = forwardIp;
        forwardIp += step;
        step = searchMatchNb >>> 6;
        searchMatchNb += 1;
        if (forwardIp > mfLimit) {
          ref = -1;
          break;
        }
        const h = lz4Hash4(src, ip);
        ref = hashTable[h];
        hashTable[h] = ip;
        const dist = ip - ref;
        if (
          ref >= 0 &&
          dist >= 1 &&
          dist <= LZ4_MAX_DISTANCE &&
          src[ref] === src[ip] &&
          src[ref + 1] === src[ip + 1] &&
          src[ref + 2] === src[ip + 2] &&
          src[ref + 3] === src[ip + 3]
        ) {
          break;
        }
      }

      if (ref < 0) break;

      // Backtrack match start to improve ratio when skipping accelerated steps.
      while (ip > anchor && ref > 0 && src[ip - 1] === src[ref - 1]) {
        ip -= 1;
        ref -= 1;
      }

      // Compute literal length and match length.
      const litLen = ip - anchor;
      const offset = ip - ref;
      let matchEnd = ip + LZ4_MIN_MATCH;
      let refEnd = ref + LZ4_MIN_MATCH;
      while (matchEnd < matchLimit && src[matchEnd] === src[refEnd]) {
        matchEnd += 1;
        refEnd += 1;
      }
      const matchLen = matchEnd - ip;
      const matchCode = matchLen - LZ4_MIN_MATCH;

      // Emit token.
      const litToken = litLen >= 15 ? 15 : litLen;
      const matchToken = matchCode >= 15 ? 15 : matchCode;
      out[op++] = (litToken << 4) | matchToken;

      // Emit extended literal length.
      if (litLen >= 15) {
        let rem = litLen - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }

      // Emit literals.
      if (litLen > 0) {
        src.copy(out, op, anchor, anchor + litLen);
        op += litLen;
      }

      // Emit 16-bit LE match offset.
      out[op++] = offset & 0xff;
      out[op++] = (offset >>> 8) & 0xff;

      // Emit extended match length.
      if (matchCode >= 15) {
        let rem = matchCode - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }

      ip = matchEnd;
      anchor = ip;
      if (ip > mfLimit) break;

      // Seed hash table with positions near the end of match for tighter chaining.
      if (ip >= 2) {
        hashTable[lz4Hash4(src, ip - 2)] = ip - 2;
      }
    }
  }

  // Emit final literals sequence (no offset/match per LZ4 block specification).
  const lastLiterals = srcLen - anchor;
  const lastLitToken = lastLiterals >= 15 ? 15 : lastLiterals;
  out[op++] = lastLitToken << 4;
  if (lastLiterals >= 15) {
    let rem = lastLiterals - 15;
    while (rem >= 255) {
      out[op++] = 255;
      rem -= 255;
    }
    out[op++] = rem;
  }
  if (lastLiterals > 0) {
    src.copy(out, op, anchor, srcLen);
    op += lastLiterals;
  }

  return out.subarray(0, op);
}

/**
 * Pure-JS standard LZ4 Block decoder with 4-byte little-endian uncompressed size prefix.
 * Wire-compatible with Rust `lz4_flex::block::decompress_size_prepended`.
 */
export function lz4DecompressSizePrepended(compressed, maxOutputBytes = 64 * 1024 * 1024) {
  const src = Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed);
  if (src.length < 4) {
    throw createRelayError("LZ4_TRUNCATED", "LZ4 payload shorter than 4-byte size prefix");
  }
  const uncompressedSize = src.readUInt32LE(0);
  if (uncompressedSize > maxOutputBytes) {
    throw createRelayError(
      "LZ4_OUTPUT_TOO_LARGE",
      `Declared LZ4 uncompressed size (${uncompressedSize}) exceeds limit (${maxOutputBytes})`
    );
  }
  if (uncompressedSize === 0) {
    if (src.length !== 4) {
      throw createRelayError("LZ4_CORRUPT_DATA", "Unexpected trailing bytes for empty LZ4 payload");
    }
    return Buffer.alloc(0);
  }

  const out = Buffer.allocUnsafe(uncompressedSize);
  const srcLen = src.length;
  let ip = 4;
  let op = 0;

  while (ip < srcLen) {
    const token = src[ip++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      while (true) {
        if (ip >= srcLen) {
          throw createRelayError("LZ4_TRUNCATED", "Truncated LZ4 extended literal length");
        }
        const add = src[ip++];
        litLen += add;
        if (add !== 255) break;
        if (litLen > uncompressedSize) {
          throw createRelayError("LZ4_CORRUPT_DATA", "LZ4 literal length exceeds output size");
        }
      }
    }

    if (ip + litLen > srcLen) {
      throw createRelayError("LZ4_TRUNCATED", "LZ4 literals extend past compressed input");
    }
    if (op + litLen > uncompressedSize) {
      throw createRelayError("LZ4_OUTPUT_OVERFLOW", "LZ4 literals overflow declared uncompressed size");
    }
    if (litLen > 0) {
      src.copy(out, op, ip, ip + litLen);
      ip += litLen;
      op += litLen;
    }

    // Last sequence contains only literals.
    if (ip === srcLen) break;

    if (ip + 2 > srcLen) {
      throw createRelayError("LZ4_TRUNCATED", "Truncated LZ4 match offset");
    }
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw createRelayError("LZ4_CORRUPT_DATA", `Invalid LZ4 match offset: ${offset} at out pos ${op}`);
    }

    let matchLen = (token & 0x0f) + LZ4_MIN_MATCH;
    if ((token & 0x0f) === 15) {
      while (true) {
        if (ip >= srcLen) {
          throw createRelayError("LZ4_TRUNCATED", "Truncated LZ4 extended match length");
        }
        const add = src[ip++];
        matchLen += add;
        if (add !== 255) break;
        if (op + matchLen > uncompressedSize) {
          throw createRelayError("LZ4_OUTPUT_OVERFLOW", "LZ4 match overflows declared uncompressed size");
        }
      }
    }

    if (op + matchLen > uncompressedSize) {
      throw createRelayError("LZ4_OUTPUT_OVERFLOW", "LZ4 match extends past declared uncompressed size");
    }

    // Byte-by-byte copy preserves overlapping RLE semantics (offset < matchLen).
    let matchPos = op - offset;
    for (let i = 0; i < matchLen; i++) {
      out[op++] = out[matchPos++];
    }
  }

  if (op !== uncompressedSize) {
    throw createRelayError(
      "LZ4_SIZE_MISMATCH",
      `LZ4 decoded length (${op}) does not match declared size (${uncompressedSize})`
    );
  }
  return out;
}

export function compressPayload(rawBytes, algorithm = "none") {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  switch (algorithm) {
    case "none":
      return buf;
    case "lz4":
      return lz4CompressPrependSize(buf);
    case "deflate":
      return zlib.deflateRawSync(buf, { level: zlib.constants.Z_BEST_SPEED });
    default:
      throw createRelayError("UNSUPPORTED_COMPRESSION", `Unsupported compression algorithm: ${algorithm}`);
  }
}

export function decompressPayload(compressedBytes, algorithm = "none", maxOutputBytes = 64 * 1024 * 1024) {
  const buf = Buffer.isBuffer(compressedBytes) ? compressedBytes : Buffer.from(compressedBytes);
  switch (algorithm) {
    case "none":
      if (buf.length > maxOutputBytes) {
        throw createRelayError("PAYLOAD_TOO_LARGE", `Payload exceeds limit: ${buf.length} > ${maxOutputBytes}`);
      }
      return buf;
    case "lz4":
      return lz4DecompressSizePrepended(buf, maxOutputBytes);
    case "deflate":
      try {
        return zlib.inflateRawSync(buf, { maxOutputLength: maxOutputBytes });
      } catch (err) {
        throw createRelayError("DEFLATE_CORRUPT_DATA", `Failed to inflate payload: ${err.message}`);
      }
    default:
      throw createRelayError("UNSUPPORTED_COMPRESSION", `Unsupported compression algorithm: ${algorithm}`);
  }
}

export function encryptRelayPayload({
  clusterSecret,
  msg_id,
  from_peer,
  target_entity,
  origin_kind,
  created_at_ms,
  payload,
  compression = "auto",
  compressThresholdBytes = 1024,
  defaultCompression = "lz4",
}) {
  const rawBytes = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  const plain_sha256 = sha256Hex(rawBytes);

  let usedCompression = "none";
  let bodyToEncrypt = rawBytes;
  if (compression === "auto") {
    if (rawBytes.length >= compressThresholdBytes && defaultCompression !== "none") {
      const candidate = compressPayload(rawBytes, defaultCompression);
      if (candidate.length < rawBytes.length) {
        usedCompression = defaultCompression;
        bodyToEncrypt = candidate;
      }
    }
  } else if (compression && compression !== "none") {
    usedCompression = compression;
    bodyToEncrypt = compressPayload(rawBytes, compression);
  }

  const key32 = deriveEntityAeadKey(clusterSecret, target_entity);
  const aad = buildEnvelopeAad({ msg_id, from_peer, target_entity, origin_kind, created_at_ms });
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("chacha20-poly1305", key32, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(bodyToEncrypt), cipher.final(), cipher.getAuthTag()]);

  return {
    compression: usedCompression,
    nonce_hex: nonce.toString("hex"),
    ciphertext_b64: encrypted.toString("base64"),
    plain_sha256,
  };
}

export function decryptRelayPayload({
  clusterSecret,
  envelope,
  parseJson = true,
  maxPlainBytes = 16 * 1024 * 1024,
}) {
  if (!envelope || typeof envelope !== "object") {
    throw createRelayError("ENVELOPE_INVALID", "Envelope object is required");
  }
  const {
    msg_id,
    from_peer,
    target_entity,
    origin_kind,
    created_at_ms,
    compression = "none",
    nonce_hex,
    ciphertext_b64,
    plain_sha256,
  } = envelope;

  if (typeof nonce_hex !== "string" || !HEX_24_RE.test(nonce_hex)) {
    throw createRelayError("AEAD_NONCE_INVALID", "Envelope nonce_hex must be 24 hex characters");
  }
  if (typeof ciphertext_b64 !== "string" || ciphertext_b64.length === 0) {
    throw createRelayError("AEAD_CIPHERTEXT_INVALID", "Envelope ciphertext_b64 is required");
  }
  const combined = Buffer.from(ciphertext_b64, "base64");
  if (combined.length < 16) {
    throw createRelayError("AEAD_CIPHERTEXT_TRUNCATED", "Ciphertext shorter than 16-byte Poly1305 auth tag");
  }

  const key32 = deriveEntityAeadKey(clusterSecret, target_entity);
  const aad = buildEnvelopeAad({ msg_id, from_peer, target_entity, origin_kind, created_at_ms });
  const nonce = Buffer.from(nonce_hex, "hex");
  const ciphertext = combined.subarray(0, combined.length - 16);
  const authTag = combined.subarray(combined.length - 16);

  let decrypted;
  try {
    const decipher = crypto.createDecipheriv("chacha20-poly1305", key32, nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw createRelayError("AEAD_AUTH_FAILED", `AEAD authentication failed for ${msg_id}: ${err.message}`);
  }

  const rawBytes = decompressPayload(decrypted, compression, maxPlainBytes);
  const computedHash = sha256Hex(rawBytes);
  if (typeof plain_sha256 === "string" && !timingSafeEqualHex(computedHash, plain_sha256)) {
    throw createRelayError(
      "PLAIN_SHA256_MISMATCH",
      `Decrypted payload SHA-256 mismatch for ${msg_id}: expected ${plain_sha256}, got ${computedHash}`
    );
  }

  if (!parseJson) {
    return { rawBytes, plainSha256: computedHash };
  }
  try {
    const payload = JSON.parse(rawBytes.toString("utf8"));
    return { payload, rawBytes, plainSha256: computedHash };
  } catch (err) {
    throw createRelayError("PLAIN_JSON_INVALID", `Decrypted payload is not valid JSON: ${err.message}`);
  }
}
