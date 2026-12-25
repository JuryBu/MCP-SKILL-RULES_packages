import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createRelayError } from "./protocol.mjs";
import { deriveEntityAeadKey, sha256Hex, timingSafeEqualHex } from "./crypto.mjs";

export const CBIN_V1_MAGIC = Buffer.from("CBIN\x01", "ascii");
export const CBIN_V2_MAGIC = Buffer.from("CBIN\x02", "ascii");
export const CBIN_V1_FLAGS_RAW = 0x00;
export const CBIN_V1_HEADER_BYTES = 30;
export const CBIN_V1_CHUNK_FRAMING_BYTES = 4 + 16; // 4B cipher_len + 16B Poly1305 tag
export const CBIN_V1_DEFAULT_CHUNK_PLAIN_BYTES = 256 * 1024; // 256 KiB
export const CBIN_V1_MIN_CHUNK_PLAIN_BYTES = 4096;
export const CBIN_V1_MAX_CHUNK_PLAIN_BYTES = 1024 * 1024;
export const CBIN_V1_MAX_PLAIN_BYTES = 64 * 1024 * 1024; // 64 MiB

function resolveKey32({ key32 = null, clusterSecret = null, entity = "P_owner" }) {
  if (Buffer.isBuffer(key32)) {
    if (key32.length !== 32) {
      throw createRelayError("CBIN_KEY_INVALID", `CBIN-V1 key32 must be 32 bytes (got ${key32.length})`);
    }
    return key32;
  }
  if (typeof clusterSecret === "string" && clusterSecret.length > 0) {
    return deriveEntityAeadKey(clusterSecret, entity);
  }
  throw createRelayError("CBIN_KEY_INVALID", "CBIN-V1 requires either a 32-byte key32 or clusterSecret");
}

/**
 * Derives per-chunk 12-byte nonce by XORing the last 4 bytes (UInt32BE) of baseNonce with chunkIndex.
 * Identical across Node 24 and Android Kotlin CloudRelay5gTransport.
 */
export function deriveCbinChunkNonce(baseNonce12, chunkIndex) {
  if (!Buffer.isBuffer(baseNonce12) || baseNonce12.length !== 12) {
    throw createRelayError("CBIN_NONCE_INVALID", "CBIN-V1 baseNonce must be 12 bytes");
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffffffff) {
    throw createRelayError("CBIN_CHUNK_INDEX_INVALID", `Invalid CBIN-V1 chunk index: ${chunkIndex}`);
  }
  const out = Buffer.from(baseNonce12);
  const tail = out.readUInt32BE(8);
  out.writeUInt32BE((tail ^ (chunkIndex >>> 0)) >>> 0, 8);
  return out;
}

/**
 * Builds deterministic UTF-8 AAD binding bundleId, chunkIndex, and isLast flag so
 * chunks cannot be reordered, truncated, or transplanted across bundles.
 */
export function buildCbinChunkAad(bundleId, chunkIndex, isLast, version = 1) {
  const safeId = String(bundleId ?? "");
  if (!safeId || safeId.includes("|") || safeId.includes("\0")) {
    throw createRelayError("CBIN_INVALID_BUNDLE_ID", "Invalid bundleId in CBIN AAD");
  }
  const prefix = version === 2 ? "catlink-bin-v2" : "catlink-bin-v1";
  return Buffer.from(`${prefix}|${safeId}|${chunkIndex}|${isLast ? "1" : "0"}`, "utf8");
}

async function writeAll(handle, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, null);
    if (!bytesWritten) {
      throw createRelayError("CBIN_WRITE_FAILED", "No progress writing CBIN-V1 file");
    }
    offset += bytesWritten;
  }
}

async function writeAllAt(handle, buf, position) {
  let offset = 0;
  let pos = position;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, pos);
    if (!bytesWritten) {
      throw createRelayError("CBIN_WRITE_FAILED", "No progress writing CBIN plaintext at offset");
    }
    offset += bytesWritten;
    pos += bytesWritten;
  }
}

async function readExact(handle, buf, length) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, null);
    if (bytesRead <= 0) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Unexpected EOF reading CBIN-V1 stream (needed ${length}, got ${offset})`);
    }
    offset += bytesRead;
  }
  return offset;
}

async function readExactAt(handle, buf, length, position) {
  let offset = 0;
  let pos = position;
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, pos);
    if (bytesRead <= 0) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Unexpected EOF reading CBIN input at offset ${pos}`);
    }
    offset += bytesRead;
    pos += bytesRead;
  }
  return offset;
}

/**
 * Streams a plaintext file into a CBIN-V1 chunked ChaCha20-Poly1305 encrypted file
 * with constant <512 KiB heap usage and zero Base64 overhead.
 */
export async function encryptFileToCbinV1(opts) {
  return await encryptFileToCbinVersioned({ ...opts, version: 1 });
}

/**
 * Streams a plaintext file into a zero-knowledge CBIN-V2 chunked ChaCha20-Poly1305 encrypted file
 * using a per-file random 32-byte key (NEVER cluster_secret) with constant <512 KiB heap usage.
 */
export async function encryptFileToCbinV2({
  inputPath,
  outputPath,
  fileKey32 = null,
  fileKeyHex = null,
  bundleId,
  chunkPlainSize = CBIN_V1_DEFAULT_CHUNK_PLAIN_BYTES,
  baseNonce = null,
  maxPlainBytes = 32 * 1024 * 1024,
  rangeOffset = 0,
  rangeLength = null,
}) {
  const key32 = Buffer.isBuffer(fileKey32)
    ? fileKey32
    : typeof fileKeyHex === "string" && /^[0-9a-f]{64}$/i.test(fileKeyHex)
      ? Buffer.from(fileKeyHex, "hex")
      : crypto.randomBytes(32);
  const res = await encryptFileToCbinVersioned({
    inputPath,
    outputPath,
    key32,
    bundleId,
    chunkPlainSize,
    baseNonce,
    maxPlainBytes,
    rangeOffset,
    rangeLength,
    version: 2,
  });
  return { ...res, fileKeyHex: key32.toString("hex") };
}

async function encryptFileToCbinVersioned({
  inputPath,
  outputPath,
  key32 = null,
  clusterSecret = null,
  entity = "P_owner",
  bundleId,
  chunkPlainSize = CBIN_V1_DEFAULT_CHUNK_PLAIN_BYTES,
  baseNonce = null,
  maxPlainBytes = CBIN_V1_MAX_PLAIN_BYTES,
  rangeOffset = 0,
  rangeLength = null,
  version = 1,
}) {
  const label = version === 2 ? "CBIN-V2" : "CBIN-V1";
  const magic = version === 2 ? CBIN_V2_MAGIC : CBIN_V1_MAGIC;
  if (typeof bundleId !== "string" || !bundleId.trim()) {
    throw createRelayError("CBIN_INVALID", `bundleId is required for ${label} encryption`);
  }
  const safeBundleId = bundleId.trim();
  const safeChunkSize = Number(chunkPlainSize);
  if (
    !Number.isInteger(safeChunkSize) ||
    safeChunkSize < CBIN_V1_MIN_CHUNK_PLAIN_BYTES ||
    safeChunkSize > CBIN_V1_MAX_CHUNK_PLAIN_BYTES
  ) {
    throw createRelayError(
      "CBIN_INVALID",
      `chunkPlainSize must be integer in [${CBIN_V1_MIN_CHUNK_PLAIN_BYTES}, ${CBIN_V1_MAX_CHUNK_PLAIN_BYTES}]`
    );
  }
  const parsedMaxPlain = Number(maxPlainBytes);
  const safeMaxPlain =
    Number.isFinite(parsedMaxPlain) && parsedMaxPlain >= 1
      ? Math.min(CBIN_V1_MAX_PLAIN_BYTES, Math.floor(parsedMaxPlain))
      : CBIN_V1_MAX_PLAIN_BYTES;
  const key = version === 2 ? resolveKey32({ key32 }) : resolveKey32({ key32, clusterSecret, entity });
  const nonce12 = baseNonce
    ? Buffer.isBuffer(baseNonce)
      ? Buffer.from(baseNonce)
      : Buffer.from(String(baseNonce), "hex")
    : crypto.randomBytes(12);
  if (nonce12.length !== 12) {
    throw createRelayError("CBIN_NONCE_INVALID", "baseNonce must be exactly 12 bytes (24 hex chars)");
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tmpOutput = `${outputPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  let inHandle = null;
  let outHandle = null;

  try {
    inHandle = await fs.open(inputPath, "r");
    const st = await inHandle.stat();
    if (!st.isFile()) {
      throw createRelayError("CBIN_INVALID", "Input path is not a regular file");
    }
    const fileTotalBytes = st.size;
    if (fileTotalBytes <= 0) {
      throw createRelayError("FILE_EMPTY", `Cannot encrypt empty file to ${label}`);
    }
    const safeOffset = Number(rangeOffset ?? 0);
    if (!Number.isSafeInteger(safeOffset) || safeOffset < 0 || safeOffset >= fileTotalBytes) {
      throw createRelayError("RANGE_NOT_SATISFIABLE", `rangeOffset (${safeOffset}) out of bounds for file size ${fileTotalBytes}`);
    }
    let plainBytes = fileTotalBytes - safeOffset;
    if (rangeLength !== null && rangeLength !== undefined) {
      const reqLen = Number(rangeLength);
      if (!Number.isSafeInteger(reqLen) || reqLen <= 0) {
        throw createRelayError("RANGE_INVALID", `rangeLength must be a positive integer (got ${rangeLength})`);
      }
      plainBytes = Math.min(plainBytes, reqLen);
    }
    if (plainBytes <= 0) {
      throw createRelayError("FILE_EMPTY", `Cannot encrypt empty range to ${label}`);
    }
    if (plainBytes > safeMaxPlain) {
      throw createRelayError("CBIN_TOO_LARGE", `Plaintext size ${plainBytes} exceeds ${label} limit (${safeMaxPlain})`);
    }

    outHandle = await fs.open(tmpOutput, "wx", 0o600);
    const plainHasher = crypto.createHash("sha256");
    const bundleHasher = crypto.createHash("sha256");

    // 30-byte fixed header
    const header = Buffer.alloc(CBIN_V1_HEADER_BYTES);
    magic.copy(header, 0);
    header.writeUInt8(CBIN_V1_FLAGS_RAW, 5);
    header.writeUInt32BE(safeChunkSize, 6);
    header.writeBigUInt64BE(BigInt(plainBytes), 10);
    nonce12.copy(header, 18);

    await writeAll(outHandle, header);
    bundleHasher.update(header);

    const numChunks = Math.ceil(plainBytes / safeChunkSize);
    const readBuf = Buffer.allocUnsafe(safeChunkSize);
    const lenPrefix = Buffer.allocUnsafe(4);
    let totalRead = 0;
    let totalWritten = CBIN_V1_HEADER_BYTES;

    for (let i = 0; i < numChunks; i++) {
      const remaining = plainBytes - totalRead;
      const toRead = Math.min(safeChunkSize, remaining);
      await readExactAt(inHandle, readBuf, toRead, safeOffset + totalRead);
      const plainChunk = readBuf.subarray(0, toRead);
      plainHasher.update(plainChunk);

      const isLast = i === numChunks - 1;
      const chunkNonce = deriveCbinChunkNonce(nonce12, i);
      const aad = buildCbinChunkAad(safeBundleId, i, isLast, version);
      const cipher = crypto.createCipheriv("chacha20-poly1305", key, chunkNonce, { authTagLength: 16 });
      cipher.setAAD(aad);
      const encPart = cipher.update(plainChunk);
      const finalPart = cipher.final();
      const tag = cipher.getAuthTag();
      const cipherLen = encPart.length + finalPart.length + tag.length;

      lenPrefix.writeUInt32BE(cipherLen, 0);
      await writeAll(outHandle, lenPrefix);
      bundleHasher.update(lenPrefix);

      if (encPart.length > 0) {
        await writeAll(outHandle, encPart);
        bundleHasher.update(encPart);
      }
      if (finalPart.length > 0) {
        await writeAll(outHandle, finalPart);
        bundleHasher.update(finalPart);
      }
      await writeAll(outHandle, tag);
      bundleHasher.update(tag);

      totalRead += toRead;
      totalWritten += 4 + cipherLen;
    }

    await outHandle.sync();
    await outHandle.close();
    outHandle = null;
    await inHandle.close();
    inHandle = null;

    await fs.rename(tmpOutput, outputPath);
    return {
      format: version === 2 ? "cbin-v2" : "cbin-v1",
      bundleId: safeBundleId,
      plainBytes,
      totalBytes: totalWritten,
      plainSha256: plainHasher.digest("hex"),
      bundleSha256: bundleHasher.digest("hex"),
      chunkPlainSize: safeChunkSize,
      numChunks,
      baseNonceHex: nonce12.toString("hex"),
    };
  } catch (err) {
    if (outHandle) await outHandle.close().catch(() => {});
    if (inHandle) await inHandle.close().catch(() => {});
    await fs.unlink(tmpOutput).catch(() => {});
    throw err;
  }
}

/**
 * Streams a CBIN-V1 encrypted file to plaintext on disk while verifying:
 * - Magic, flags, chunk bounds, exact stream length (anti-truncation & anti-trailing-garbage)
 * - Per-chunk ChaCha20-Poly1305 AEAD tag bound to (bundleId, chunkIndex, isLast)
 * - Optional expectedPlainSha256 (constant-time compare)
 */
export async function decryptCbinV1ToFile(opts) {
  return await decryptCbinVersionedToFile({ ...opts, version: 1 });
}

export async function decryptCbinV2ToFile({
  inputPath,
  outputPath,
  fileKey32 = null,
  fileKeyHex = null,
  bundleId,
  expectedBaseNonceHex = null,
  expectedBundleSha256 = null,
  expectedPlainSha256 = null,
  maxPlainBytes = 32 * 1024 * 1024,
}) {
  const key32 = Buffer.isBuffer(fileKey32)
    ? fileKey32
    : typeof fileKeyHex === "string" && /^[0-9a-f]{64}$/i.test(fileKeyHex)
      ? Buffer.from(fileKeyHex, "hex")
      : null;
  if (!key32) throw createRelayError("CBIN_KEY_INVALID", "CBIN-V2 requires 32-byte fileKey32 or 64-hex fileKeyHex");
  return await decryptCbinVersionedToFile({
    inputPath,
    outputPath,
    key32,
    bundleId,
    expectedBaseNonceHex,
    expectedBundleSha256,
    expectedPlainSha256,
    maxPlainBytes,
    version: 2,
  });
}

async function decryptCbinVersionedToFile({
  inputPath,
  outputPath,
  key32 = null,
  clusterSecret = null,
  entity = "P_owner",
  bundleId,
  expectedBaseNonceHex = null,
  expectedBundleSha256 = null,
  expectedPlainSha256 = null,
  maxPlainBytes = CBIN_V1_MAX_PLAIN_BYTES,
  version = 1,
}) {
  const label = version === 2 ? "CBIN-V2" : "CBIN-V1";
  const magic = version === 2 ? CBIN_V2_MAGIC : CBIN_V1_MAGIC;
  if (typeof bundleId !== "string" || !bundleId.trim()) {
    throw createRelayError("CBIN_INVALID", `bundleId is required for ${label} decryption`);
  }
  const safeBundleId = bundleId.trim();
  const parsedMaxPlain = Number(maxPlainBytes);
  const safeMaxPlain =
    Number.isFinite(parsedMaxPlain) && parsedMaxPlain >= 1
      ? Math.min(CBIN_V1_MAX_PLAIN_BYTES, Math.floor(parsedMaxPlain))
      : CBIN_V1_MAX_PLAIN_BYTES;
  const key = version === 2 ? resolveKey32({ key32 }) : resolveKey32({ key32, clusterSecret, entity });

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tmpOutput = `${outputPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  let inHandle = null;
  let outHandle = null;

  try {
    inHandle = await fs.open(inputPath, "r");
    const st = await inHandle.stat();
    if (!st.isFile() || st.size < CBIN_V1_HEADER_BYTES + CBIN_V1_CHUNK_FRAMING_BYTES + 1) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} file too small (${st.size} bytes)`);
    }

    const bundleHasher = expectedBundleSha256 ? crypto.createHash("sha256") : null;
    const header = Buffer.allocUnsafe(CBIN_V1_HEADER_BYTES);
    await readExact(inHandle, header, CBIN_V1_HEADER_BYTES);
    bundleHasher?.update(header);

    if (!header.subarray(0, 5).equals(magic)) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Invalid ${label} magic header`);
    }
    const flags = header.readUInt8(5);
    if (flags !== CBIN_V1_FLAGS_RAW) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Unsupported ${label} flags: 0x${flags.toString(16)}`);
    }
    const chunkPlainSize = header.readUInt32BE(6);
    if (chunkPlainSize < CBIN_V1_MIN_CHUNK_PLAIN_BYTES || chunkPlainSize > CBIN_V1_MAX_CHUNK_PLAIN_BYTES) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} chunk_plain_size out of bounds: ${chunkPlainSize}`);
    }
    const plainTotalBig = header.readBigUInt64BE(10);
    if (plainTotalBig < 1n || plainTotalBig > BigInt(safeMaxPlain)) {
      throw createRelayError(
        plainTotalBig > BigInt(safeMaxPlain) ? "CBIN_TOO_LARGE" : "CBIN_FORMAT_INVALID",
        `${label} plain_total_bytes out of bounds: ${plainTotalBig.toString()}`
      );
    }
    const plainTotalBytes = Number(plainTotalBig);
    const numChunks = Math.ceil(plainTotalBytes / chunkPlainSize);
    const expectedStreamBytes = CBIN_V1_HEADER_BYTES + plainTotalBytes + numChunks * CBIN_V1_CHUNK_FRAMING_BYTES;
    if (st.size !== expectedStreamBytes) {
      throw createRelayError(
        "CBIN_FORMAT_INVALID",
        `${label} stream length mismatch: actual=${st.size}, expected=${expectedStreamBytes}`
      );
    }
    const baseNonce = Buffer.from(header.subarray(18, 30));
    if (expectedBaseNonceHex && !timingSafeEqualHex(baseNonce.toString("hex"), String(expectedBaseNonceHex).trim().toLowerCase())) {
      throw createRelayError("CBIN_NONCE_INVALID", `${label} header base_nonce mismatch`);
    }

    outHandle = await fs.open(tmpOutput, "wx", 0o600);
    const plainHasher = crypto.createHash("sha256");
    const lenPrefix = Buffer.allocUnsafe(4);
    const cipherBuf = Buffer.allocUnsafe(chunkPlainSize + 16);
    let plainWritten = 0;

    for (let i = 0; i < numChunks; i++) {
      const isLast = i === numChunks - 1;
      const expectedPlainLen = isLast ? plainTotalBytes - i * chunkPlainSize : chunkPlainSize;
      const expectedCipherLen = expectedPlainLen + 16;

      await readExact(inHandle, lenPrefix, 4);
      bundleHasher?.update(lenPrefix);
      const declaredCipherLen = lenPrefix.readUInt32BE(0);
      if (declaredCipherLen !== expectedCipherLen) {
        throw createRelayError(
          "CBIN_FORMAT_INVALID",
          `${label} chunk ${i} length mismatch: declared=${declaredCipherLen}, expected=${expectedCipherLen}`
        );
      }

      await readExact(inHandle, cipherBuf, declaredCipherLen);
      bundleHasher?.update(cipherBuf.subarray(0, declaredCipherLen));
      const ciphertext = cipherBuf.subarray(0, expectedPlainLen);
      const authTag = cipherBuf.subarray(expectedPlainLen, declaredCipherLen);

      const chunkNonce = deriveCbinChunkNonce(baseNonce, i);
      const aad = buildCbinChunkAad(safeBundleId, i, isLast, version);
      let plainChunk;
      try {
        const decipher = crypto.createDecipheriv("chacha20-poly1305", key, chunkNonce, { authTagLength: 16 });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        const p1 = decipher.update(ciphertext);
        const p2 = decipher.final();
        plainChunk = p2.length > 0 ? Buffer.concat([p1, p2]) : p1;
      } catch (authErr) {
        throw createRelayError(
          "CBIN_DECRYPT_FAILED",
          `${label} AEAD authentication failed on chunk ${i}: ${authErr.message}`
        );
      }

      if (plainChunk.length !== expectedPlainLen) {
        throw createRelayError("CBIN_DECRYPT_FAILED", `${label} chunk ${i} plaintext length mismatch`);
      }

      await writeAll(outHandle, plainChunk);
      plainHasher.update(plainChunk);
      plainWritten += plainChunk.length;
    }

    if (plainWritten !== plainTotalBytes) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} plaintext size mismatch: ${plainWritten} !== ${plainTotalBytes}`);
    }
    if (bundleHasher && !timingSafeEqualHex(bundleHasher.digest("hex"), String(expectedBundleSha256).trim().toLowerCase())) {
      throw createRelayError("CBIN_SHA256_MISMATCH", `${label} bundle_sha256 mismatch`);
    }
    const actualPlainSha256 = plainHasher.digest("hex");
    if (expectedPlainSha256 && !timingSafeEqualHex(actualPlainSha256, String(expectedPlainSha256).trim().toLowerCase())) {
      throw createRelayError(
        "CBIN_SHA256_MISMATCH",
        `${label} decrypted plain_sha256 mismatch (expected ${expectedPlainSha256}, got ${actualPlainSha256})`
      );
    }

    await outHandle.sync();
    await outHandle.close();
    outHandle = null;
    await inHandle.close();
    inHandle = null;

    await fs.rename(tmpOutput, outputPath);
    return {
      plainBytes: plainWritten,
      plainSha256: actualPlainSha256,
      chunkPlainSize,
      numChunks,
      baseNonceHex: baseNonce.toString("hex"),
    };
  } catch (err) {
    if (outHandle) await outHandle.close().catch(() => {});
    if (inHandle) await inHandle.close().catch(() => {});
    await fs.unlink(tmpOutput).catch(() => {});
    throw err;
  }
}

/**
 * Streams & verifies a CBIN-V1/V2 bundle directly into an existing staging file at `targetOffset`
 * using positioned `pwrite` (constant < 512 KiB heap, zero duplicate temp plaintext file on disk).
 */
export async function decryptCbinV1ToOffset(opts) {
  return await decryptCbinVersionedToOffset({ ...opts, version: 1 });
}

export async function decryptCbinV2ToOffset({
  inputPath,
  targetPath,
  targetOffset = 0,
  expectedPlainBytes,
  fileKey32 = null,
  fileKeyHex = null,
  bundleId,
  expectedBaseNonceHex = null,
  expectedBundleSha256 = null,
  expectedPlainSha256 = null,
  maxPlainBytes = 32 * 1024 * 1024,
}) {
  const key32 = Buffer.isBuffer(fileKey32)
    ? fileKey32
    : typeof fileKeyHex === "string" && /^[0-9a-f]{64}$/i.test(fileKeyHex)
      ? Buffer.from(fileKeyHex, "hex")
      : null;
  if (!key32) throw createRelayError("CBIN_KEY_INVALID", "CBIN-V2 requires 32-byte fileKey32 or 64-hex fileKeyHex");
  return await decryptCbinVersionedToOffset({
    inputPath,
    targetPath,
    targetOffset,
    expectedPlainBytes,
    key32,
    bundleId,
    expectedBaseNonceHex,
    expectedBundleSha256,
    expectedPlainSha256,
    maxPlainBytes,
    version: 2,
  });
}

async function decryptCbinVersionedToOffset({
  inputPath,
  targetPath,
  targetOffset = 0,
  expectedPlainBytes = null,
  key32 = null,
  clusterSecret = null,
  entity = "P_owner",
  bundleId,
  expectedBaseNonceHex = null,
  expectedBundleSha256 = null,
  expectedPlainSha256 = null,
  maxPlainBytes = CBIN_V1_MAX_PLAIN_BYTES,
  version = 1,
}) {
  const label = version === 2 ? "CBIN-V2" : "CBIN-V1";
  const magic = version === 2 ? CBIN_V2_MAGIC : CBIN_V1_MAGIC;
  if (typeof bundleId !== "string" || !bundleId.trim()) {
    throw createRelayError("CBIN_INVALID", `bundleId is required for ${label} decryption`);
  }
  if (!Number.isSafeInteger(targetOffset) || targetOffset < 0) {
    throw createRelayError("CBIN_INVALID", `Invalid targetOffset: ${targetOffset}`);
  }
  const safeBundleId = bundleId.trim();
  const parsedMaxPlain = Number(maxPlainBytes);
  const safeMaxPlain =
    Number.isFinite(parsedMaxPlain) && parsedMaxPlain >= 1
      ? Math.min(CBIN_V1_MAX_PLAIN_BYTES, Math.floor(parsedMaxPlain))
      : CBIN_V1_MAX_PLAIN_BYTES;
  const key = version === 2 ? resolveKey32({ key32 }) : resolveKey32({ key32, clusterSecret, entity });

  let inHandle = null;
  let outHandle = null;
  try {
    inHandle = await fs.open(inputPath, "r");
    const st = await inHandle.stat();
    if (!st.isFile() || st.size < CBIN_V1_HEADER_BYTES + CBIN_V1_CHUNK_FRAMING_BYTES + 1) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} file too small (${st.size} bytes)`);
    }

    const bundleHasher = expectedBundleSha256 ? crypto.createHash("sha256") : null;
    const header = Buffer.allocUnsafe(CBIN_V1_HEADER_BYTES);
    await readExact(inHandle, header, CBIN_V1_HEADER_BYTES);
    bundleHasher?.update(header);

    if (!header.subarray(0, 5).equals(magic)) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Invalid ${label} magic header`);
    }
    const flags = header.readUInt8(5);
    if (flags !== CBIN_V1_FLAGS_RAW) {
      throw createRelayError("CBIN_FORMAT_INVALID", `Unsupported ${label} flags: 0x${flags.toString(16)}`);
    }
    const chunkPlainSize = header.readUInt32BE(6);
    if (chunkPlainSize < CBIN_V1_MIN_CHUNK_PLAIN_BYTES || chunkPlainSize > CBIN_V1_MAX_CHUNK_PLAIN_BYTES) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} chunk_plain_size out of bounds: ${chunkPlainSize}`);
    }
    const plainTotalBig = header.readBigUInt64BE(10);
    if (plainTotalBig < 1n || plainTotalBig > BigInt(safeMaxPlain)) {
      throw createRelayError(
        plainTotalBig > BigInt(safeMaxPlain) ? "CBIN_TOO_LARGE" : "CBIN_FORMAT_INVALID",
        `${label} plain_total_bytes out of bounds: ${plainTotalBig.toString()}`
      );
    }
    const plainTotalBytes = Number(plainTotalBig);
    if (expectedPlainBytes !== null && expectedPlainBytes !== undefined && plainTotalBytes !== Number(expectedPlainBytes)) {
      throw createRelayError(
        "PART_SIZE_MISMATCH",
        `${label} part plaintext size mismatch: actual=${plainTotalBytes}, expected=${expectedPlainBytes}`
      );
    }
    const numChunks = Math.ceil(plainTotalBytes / chunkPlainSize);
    const expectedStreamBytes = CBIN_V1_HEADER_BYTES + plainTotalBytes + numChunks * CBIN_V1_CHUNK_FRAMING_BYTES;
    if (st.size !== expectedStreamBytes) {
      throw createRelayError(
        "CBIN_FORMAT_INVALID",
        `${label} stream length mismatch: actual=${st.size}, expected=${expectedStreamBytes}`
      );
    }
    const baseNonce = Buffer.from(header.subarray(18, 30));
    if (expectedBaseNonceHex && !timingSafeEqualHex(baseNonce.toString("hex"), String(expectedBaseNonceHex).trim().toLowerCase())) {
      throw createRelayError("CBIN_NONCE_INVALID", `${label} header base_nonce mismatch`);
    }

    outHandle = await fs.open(targetPath, "r+");
    const plainHasher = crypto.createHash("sha256");
    const lenPrefix = Buffer.allocUnsafe(4);
    const cipherBuf = Buffer.allocUnsafe(chunkPlainSize + 16);
    let plainWritten = 0;

    for (let i = 0; i < numChunks; i++) {
      const isLast = i === numChunks - 1;
      const expectedPlainLen = isLast ? plainTotalBytes - i * chunkPlainSize : chunkPlainSize;
      const expectedCipherLen = expectedPlainLen + 16;

      await readExact(inHandle, lenPrefix, 4);
      bundleHasher?.update(lenPrefix);
      const declaredCipherLen = lenPrefix.readUInt32BE(0);
      if (declaredCipherLen !== expectedCipherLen) {
        throw createRelayError(
          "CBIN_FORMAT_INVALID",
          `${label} chunk ${i} length mismatch: declared=${declaredCipherLen}, expected=${expectedCipherLen}`
        );
      }

      await readExact(inHandle, cipherBuf, declaredCipherLen);
      bundleHasher?.update(cipherBuf.subarray(0, declaredCipherLen));
      const ciphertext = cipherBuf.subarray(0, expectedPlainLen);
      const authTag = cipherBuf.subarray(expectedPlainLen, declaredCipherLen);

      const chunkNonce = deriveCbinChunkNonce(baseNonce, i);
      const aad = buildCbinChunkAad(safeBundleId, i, isLast, version);
      let plainChunk;
      try {
        const decipher = crypto.createDecipheriv("chacha20-poly1305", key, chunkNonce, { authTagLength: 16 });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        const p1 = decipher.update(ciphertext);
        const p2 = decipher.final();
        plainChunk = p2.length > 0 ? Buffer.concat([p1, p2]) : p1;
      } catch (authErr) {
        throw createRelayError(
          "CBIN_DECRYPT_FAILED",
          `${label} AEAD authentication failed on chunk ${i}: ${authErr.message}`
        );
      }

      if (plainChunk.length !== expectedPlainLen) {
        throw createRelayError("CBIN_DECRYPT_FAILED", `${label} chunk ${i} plaintext length mismatch`);
      }

      await writeAllAt(outHandle, plainChunk, targetOffset + plainWritten);
      plainHasher.update(plainChunk);
      plainWritten += plainChunk.length;
    }

    if (plainWritten !== plainTotalBytes) {
      throw createRelayError("CBIN_FORMAT_INVALID", `${label} plaintext size mismatch: ${plainWritten} !== ${plainTotalBytes}`);
    }
    if (bundleHasher && !timingSafeEqualHex(bundleHasher.digest("hex"), String(expectedBundleSha256).trim().toLowerCase())) {
      throw createRelayError("CBIN_SHA256_MISMATCH", `${label} bundle_sha256 mismatch`);
    }
    const actualPlainSha256 = plainHasher.digest("hex");
    if (expectedPlainSha256 && !timingSafeEqualHex(actualPlainSha256, String(expectedPlainSha256).trim().toLowerCase())) {
      throw createRelayError(
        "CBIN_SHA256_MISMATCH",
        `${label} decrypted plain_sha256 mismatch (expected ${expectedPlainSha256}, got ${actualPlainSha256})`
      );
    }

    await outHandle.close();
    outHandle = null;
    await inHandle.close();
    inHandle = null;

    return {
      plainBytes: plainWritten,
      plainSha256: actualPlainSha256,
      chunkPlainSize,
      numChunks,
      baseNonceHex: baseNonce.toString("hex"),
    };
  } finally {
    if (outHandle) await outHandle.close().catch(() => {});
    if (inHandle) await inHandle.close().catch(() => {});
  }
}

/**
 * In-memory CBIN-V1 encryptor used for deterministic golden-vector generation and unit tests.
 */
export function encryptBufferToCbinV1({
  plainBuffer,
  key32 = null,
  clusterSecret = null,
  entity = "P_owner",
  bundleId,
  chunkPlainSize = CBIN_V1_DEFAULT_CHUNK_PLAIN_BYTES,
  baseNonce = null,
}) {
  const buf = Buffer.isBuffer(plainBuffer) ? plainBuffer : Buffer.from(plainBuffer);
  if (buf.length <= 0) {
    throw createRelayError("FILE_EMPTY", "Plaintext buffer is empty");
  }
  const safeBundleId = String(bundleId ?? "").trim();
  if (!safeBundleId) throw createRelayError("CBIN_INVALID", "bundleId is required");
  const safeChunkSize = Number(chunkPlainSize);
  if (
    !Number.isInteger(safeChunkSize) ||
    safeChunkSize < CBIN_V1_MIN_CHUNK_PLAIN_BYTES ||
    safeChunkSize > CBIN_V1_MAX_CHUNK_PLAIN_BYTES
  ) {
    throw createRelayError("CBIN_INVALID", "Invalid chunkPlainSize");
  }
  const key = resolveKey32({ key32, clusterSecret, entity });
  const nonce12 = baseNonce
    ? Buffer.isBuffer(baseNonce)
      ? Buffer.from(baseNonce)
      : Buffer.from(String(baseNonce), "hex")
    : crypto.randomBytes(12);
  if (nonce12.length !== 12) throw createRelayError("CBIN_NONCE_INVALID", "baseNonce must be 12 bytes");

  const header = Buffer.alloc(CBIN_V1_HEADER_BYTES);
  CBIN_V1_MAGIC.copy(header, 0);
  header.writeUInt8(CBIN_V1_FLAGS_RAW, 5);
  header.writeUInt32BE(safeChunkSize, 6);
  header.writeBigUInt64BE(BigInt(buf.length), 10);
  nonce12.copy(header, 18);

  const numChunks = Math.ceil(buf.length / safeChunkSize);
  const parts = [header];
  for (let i = 0; i < numChunks; i++) {
    const start = i * safeChunkSize;
    const end = Math.min(buf.length, start + safeChunkSize);
    const plainChunk = buf.subarray(start, end);
    const isLast = i === numChunks - 1;
    const chunkNonce = deriveCbinChunkNonce(nonce12, i);
    const aad = buildCbinChunkAad(safeBundleId, i, isLast);
    const cipher = crypto.createCipheriv("chacha20-poly1305", key, chunkNonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plainChunk), cipher.final(), cipher.getAuthTag()]);
    const lp = Buffer.allocUnsafe(4);
    lp.writeUInt32BE(ct.length, 0);
    parts.push(lp, ct);
  }
  const cbinBuffer = Buffer.concat(parts);
  return {
    cbinBuffer,
    plainBytes: buf.length,
    totalBytes: cbinBuffer.length,
    plainSha256: sha256Hex(buf),
    bundleSha256: sha256Hex(cbinBuffer),
    numChunks,
    chunkPlainSize: safeChunkSize,
    baseNonceHex: nonce12.toString("hex"),
  };
}

/**
 * Deterministic multi-chunk (2-chunk) CBIN-V1 golden vector verifying both chunk 0 (isLast=0)
 * and chunk 1 (nonce XOR 1, isLast=1) for Node 24 <-> Android Kotlin bit-exact interop.
 */
export function buildCbinV1GoldenVector({
  clusterSecret = "demo-catlink-golden-secret-32-bytes-000000",
  entity = "P_owner",
} = {}) {
  const bundleId = "cbin_golden_0001";
  const chunkPlainSize = 4096;
  const baseNonceHex = "00112233445566778899aabb";
  const pattern = Buffer.from("CatLink-CBIN-V1-Golden-Test-0123", "utf8"); // 32 bytes
  const repeatCount = 129; // 129 * 32 = 4128 bytes -> chunk 0 = 4096B (isLast=0), chunk 1 = 32B (isLast=1)
  const plainBuffer = Buffer.concat(Array.from({ length: repeatCount }, () => pattern));
  const key32 = deriveEntityAeadKey(clusterSecret, entity);
  const enc = encryptBufferToCbinV1({
    plainBuffer,
    key32,
    bundleId,
    chunkPlainSize,
    baseNonce: baseNonceHex,
  });

  const chunk0Offset = CBIN_V1_HEADER_BYTES;
  const chunk1Offset = CBIN_V1_HEADER_BYTES + 4 + chunkPlainSize + 16;

  return {
    format: "cbin-v1",
    entity,
    bundle_id: bundleId,
    chunk_plain_size: chunkPlainSize,
    base_nonce_hex: baseNonceHex,
    plain_pattern_utf8: pattern.toString("utf8"),
    plain_pattern_repeat: repeatCount,
    plain_total_bytes: enc.plainBytes,
    expected_num_chunks: enc.numChunks,
    expected_total_bytes: enc.totalBytes,
    expected_key_hex: key32.toString("hex"),
    expected_chunk0_nonce_hex: deriveCbinChunkNonce(Buffer.from(baseNonceHex, "hex"), 0).toString("hex"),
    expected_chunk0_aad_utf8: buildCbinChunkAad(bundleId, 0, false).toString("utf8"),
    expected_chunk1_nonce_hex: deriveCbinChunkNonce(Buffer.from(baseNonceHex, "hex"), 1).toString("hex"),
    expected_chunk1_aad_utf8: buildCbinChunkAad(bundleId, 1, true).toString("utf8"),
    expected_header_hex: enc.cbinBuffer.subarray(0, CBIN_V1_HEADER_BYTES).toString("hex"),
    expected_chunk0_prefix_hex: enc.cbinBuffer.subarray(chunk0Offset, chunk0Offset + 36).toString("hex"),
    expected_chunk1_hex: enc.cbinBuffer.subarray(chunk1Offset).toString("hex"),
    expected_plain_sha256: enc.plainSha256,
    expected_bundle_sha256: enc.bundleSha256,
    expected_cbin_b64: enc.cbinBuffer.toString("base64"),
  };
}
