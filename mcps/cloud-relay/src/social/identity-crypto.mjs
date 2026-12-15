import crypto from "node:crypto";
import { canonicalizeJsonValue, sha256Bytes, sha256Hex, hmacSha256Hex, timingSafeEqualHex } from "../crypto.mjs";
import { createRelayError } from "../protocol.mjs";

export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_LOOKUP = new Map();
for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
  CROCKFORD_LOOKUP.set(CROCKFORD_ALPHABET[i], i);
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export const DEFAULT_RELAY_SNI = "catrelay-v1.internal";
export const CBIN_V2_MAGIC = Buffer.from("CBIN\x02", "ascii");
export const CBIN_V2_HEADER_BYTES = 30;
export const CBIN_V2_DEFAULT_CHUNK_SIZE = 262_144;
export const CBIN_V2_MAX_PLAIN_BYTES = 32 * 1024 * 1024;
export const CBIN_V2_MAX_WIRE_BYTES = CBIN_V2_MAX_PLAIN_BYTES + 64 * 1024;

export const SOCIAL_ENC_SCHEMES = Object.freeze({
  CLUSTER_V1: "cluster_v1",
  DM_E2EE_V2: "dm_e2ee_v2",
  ACCOUNT_SYNC_V2: "account_sync_v2",
  ROOM_SK_V2: "room_sk_v2",
});

function assertBytes(buf, expectedLen, name) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (expectedLen !== null && b.length !== expectedLen) {
    throw createRelayError("CRYPTO_LENGTH_INVALID", `${name} must be ${expectedLen} bytes, got ${b.length}`);
  }
  return b;
}

function assertHexBytes(hexStr, expectedLen, name) {
  if (typeof hexStr !== "string" || hexStr.length !== expectedLen * 2 || !/^[0-9a-f]+$/i.test(hexStr)) {
    throw createRelayError("CRYPTO_HEX_INVALID", `${name} must be ${expectedLen * 2}-char hex`);
  }
  return Buffer.from(hexStr, "hex");
}

function assertNoPipe(val, name) {
  const s = String(val ?? "");
  if (s.includes("|")) {
    throw createRelayError("CRYPTO_FIELD_INVALID", `${name} must not contain '|'`);
  }
  return s;
}

export function hkdfSha256(ikm, salt, info, length = 32) {
  const ikmBuf = Buffer.isBuffer(ikm) ? ikm : Buffer.from(ikm);
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(salt, "utf8");
  const infoBuf = Buffer.isBuffer(info) ? info : Buffer.from(info, "utf8");
  return Buffer.from(crypto.hkdfSync("sha256", ikmBuf, saltBuf, infoBuf, length));
}

export function clampX25519Scalar(raw32) {
  const out = Buffer.from(assertBytes(raw32, 32, "x25519_scalar"));
  out[0] &= 248;
  out[31] &= 127;
  out[31] |= 64;
  return out;
}

export function ed25519PublicFromSeed(seed32) {
  const s = assertBytes(seed32, 32, "ed25519_seed");
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, s]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
  return Buffer.from(pubDer.subarray(ED25519_SPKI_PREFIX.length));
}

export function generateDeviceKeypair(deviceId = null) {
  const privateKeyRaw = crypto.randomBytes(32);
  const publicKeyRaw = ed25519PublicFromSeed(privateKeyRaw);
  const resolvedId =
    typeof deviceId === "string" && deviceId.trim().startsWith("d_")
      ? deviceId.trim()
      : `d_${crypto.randomBytes(8).toString("hex")}`;
  return {
    deviceId: resolvedId,
    privateKeyRaw,
    publicKeyRaw,
    publicKeyHex: publicKeyRaw.toString("hex"),
  };
}

export function ed25519Sign(seed32, message) {
  const s = assertBytes(seed32, 32, "ed25519_seed");
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, s]),
    format: "der",
    type: "pkcs8",
  });
  const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8");
  return Buffer.from(crypto.sign(null, msgBuf, priv));
}

export function ed25519Verify(pub32, message, sig64) {
  try {
    const p = assertBytes(pub32, 32, "ed25519_pub");
    const sig = assertBytes(sig64, 64, "ed25519_sig");
    const pub = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, p]),
      format: "der",
      type: "spki",
    });
    const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8");
    return crypto.verify(null, msgBuf, pub, sig);
  } catch {
    return false;
  }
}

export function x25519PublicFromPrivate(priv32) {
  const clamped = clampX25519Scalar(priv32);
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, clamped]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
  return Buffer.from(pubDer.subarray(X25519_SPKI_PREFIX.length));
}

export function x25519SharedSecret(priv32, peerPub32) {
  const clamped = clampX25519Scalar(priv32);
  const peer = assertBytes(peerPub32, 32, "x25519_peer_pub");
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, clamped]),
    format: "der",
    type: "pkcs8",
  });
  const pub = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, peer]),
    format: "der",
    type: "spki",
  });
  const ss = Buffer.from(crypto.diffieHellman({ privateKey: priv, publicKey: pub }));
  let acc = 0;
  for (let i = 0; i < 32; i++) acc |= ss[i];
  if (acc === 0) {
    throw createRelayError("X25519_LOW_ORDER_POINT", "X25519 shared secret is all zeros");
  }
  return ss;
}

export function chacha20Poly1305Encrypt(key32, nonce12, plaintext, aad) {
  const k = assertBytes(key32, 32, "aead_key");
  const n = assertBytes(nonce12, 12, "aead_nonce");
  const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const aadBuf = Buffer.isBuffer(aad) ? aad : Buffer.from(aad, "utf8");
  const cipher = crypto.createCipheriv("chacha20-poly1305", k, n, { authTagLength: 16 });
  cipher.setAAD(aadBuf);
  const c1 = cipher.update(pt);
  const c2 = cipher.final();
  const tag = cipher.getAuthTag();
  return Buffer.concat([c1, c2, tag]);
}

export function chacha20Poly1305Decrypt(key32, nonce12, ciphertextWithTag, aad) {
  const k = assertBytes(key32, 32, "aead_key");
  const n = assertBytes(nonce12, 12, "aead_nonce");
  const ctAll = Buffer.isBuffer(ciphertextWithTag) ? ciphertextWithTag : Buffer.from(ciphertextWithTag);
  if (ctAll.length < 16) {
    throw createRelayError("AEAD_AUTH_FAILED", "ciphertext shorter than 16-byte tag");
  }
  const aadBuf = Buffer.isBuffer(aad) ? aad : Buffer.from(aad, "utf8");
  const ct = ctAll.subarray(0, ctAll.length - 16);
  const tag = ctAll.subarray(ctAll.length - 16);
  const decipher = crypto.createDecipheriv("chacha20-poly1305", k, n, { authTagLength: 16 });
  decipher.setAAD(aadBuf);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (err) {
    throw createRelayError("AEAD_AUTH_FAILED", `ChaCha20-Poly1305 authentication failed: ${err.message}`);
  }
}

export function encodeCrockfordBase32(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function decodeCrockfordBase32(input) {
  if (typeof input !== "string") {
    throw createRelayError("RECOVERY_CODE_INVALID", "Crockford Base32 input must be string");
  }
  const cleaned = input.toUpperCase().replace(/[\s-]+/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (cleaned.length === 0) {
    throw createRelayError("RECOVERY_CODE_INVALID", "empty Crockford Base32 input");
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < cleaned.length; i++) {
    const v = CROCKFORD_LOOKUP.get(cleaned[i]);
    if (v === undefined) {
      throw createRelayError("RECOVERY_CODE_INVALID", `invalid Crockford Base32 char '${cleaned[i]}'`);
    }
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw createRelayError("RECOVERY_CODE_INVALID", "non-zero trailing Crockford bits");
  }
  return Buffer.from(out);
}

export function encodeRecoveryCode(masterSeed32) {
  const seed = assertBytes(masterSeed32, 32, "account_master_seed");
  const chk3 = sha256Bytes(Buffer.concat([Buffer.from("CATLINK-REC-V2", "utf8"), seed])).subarray(0, 3);
  const raw35 = Buffer.concat([seed, chk3]);
  const b32 = encodeCrockfordBase32(raw35);
  if (b32.length !== 56) {
    throw createRelayError("RECOVERY_CODE_INTERNAL", `expected 56 chars, got ${b32.length}`);
  }
  const groups = [];
  for (let i = 0; i < 56; i += 4) groups.push(b32.slice(i, i + 4));
  return groups.join("-");
}

export function decodeRecoveryCode(code) {
  const raw = decodeCrockfordBase32(code);
  if (raw.length !== 35) {
    throw createRelayError("RECOVERY_CODE_INVALID", `recovery code must decode to 35 bytes, got ${raw.length}`);
  }
  const seed = Buffer.from(raw.subarray(0, 32));
  const chk = raw.subarray(32, 35);
  const expected = sha256Bytes(Buffer.concat([Buffer.from("CATLINK-REC-V2", "utf8"), seed])).subarray(0, 3);
  if (!crypto.timingSafeEqual(chk, expected)) {
    throw createRelayError("RECOVERY_CODE_CHECKSUM_MISMATCH", "recovery code checksum failed");
  }
  return seed;
}

export function deriveUidFromEd25519Pk(edPk32) {
  const pk = Buffer.isBuffer(edPk32) ? assertBytes(edPk32, 32, "ed25519_pk") : assertHexBytes(edPk32, 32, "ed25519_pk");
  return `u_${sha256Hex(pk).slice(0, 20)}`;
}

export function deriveSafetyCode(edPk32, xPk32) {
  const ed = Buffer.isBuffer(edPk32) ? assertBytes(edPk32, 32, "ed25519_pk") : assertHexBytes(edPk32, 32, "ed25519_pk");
  const xp = Buffer.isBuffer(xPk32) ? assertBytes(xPk32, 32, "x25519_pk") : assertHexBytes(xPk32, 32, "x25519_pk");
  const h = sha256Hex(Buffer.concat([ed, xp])).slice(0, 12).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}`;
}

export function deriveAccountIdentity(masterSeed32) {
  const seed = assertBytes(masterSeed32, 32, "account_master_seed");
  const salt = Buffer.from("CATLINK-ID-SALT-V2", "utf8");
  const ed25519Seed = hkdfSha256(seed, salt, "CATLINK-ED25519-ID-V2", 32);
  const ed25519Pk = ed25519PublicFromSeed(ed25519Seed);
  const x25519Sk = clampX25519Scalar(hkdfSha256(seed, salt, "CATLINK-X25519-ID-V2", 32));
  const x25519Pk = x25519PublicFromPrivate(x25519Sk);
  const accountSyncKey = hkdfSha256(seed, salt, "CATLINK-ACCOUNT-SYNC-V2", 32);
  const localStoreKey = hkdfSha256(seed, salt, "CATLINK-LOCAL-STORE-V2", 32);
  const uid = deriveUidFromEd25519Pk(ed25519Pk);
  const safetyCode = deriveSafetyCode(ed25519Pk, x25519Pk);
  return {
    masterSeed: seed,
    recoveryCode: encodeRecoveryCode(seed),
    uid,
    safetyCode,
    ed25519Seed,
    ed25519Pk,
    ed25519PkHex: ed25519Pk.toString("hex"),
    x25519Sk,
    x25519Pk,
    x25519PkHex: x25519Pk.toString("hex"),
    accountSyncKey,
    localStoreKey,
  };
}

export function deriveClusterAuthorityKeys(clusterSecret) {
  const salt = Buffer.from("CATLINK-CLUSTER-SALT-V2", "utf8");
  const ikm = Buffer.from(String(clusterSecret), "utf8");
  const topologyEdSeed = hkdfSha256(ikm, salt, "CATLINK-TOPOLOGY-ED25519-V2", 32);
  const topologyEdPk = ed25519PublicFromSeed(topologyEdSeed);
  const issuerEdSeed = hkdfSha256(ikm, salt, "CATLINK-ISSUER-ED25519-V2", 32);
  const issuerEdPk = ed25519PublicFromSeed(issuerEdSeed);
  return {
    topologyEdSeed,
    topologyEdPk,
    topologyEdPkHex: topologyEdPk.toString("hex"),
    issuerEdSeed,
    issuerEdPk,
    issuerEdPkHex: issuerEdPk.toString("hex"),
  };
}

export function canonicalDmId(uidA, uidB) {
  const a = assertNoPipe(String(uidA).trim(), "uidA");
  const b = assertNoPipe(String(uidB).trim(), "uidB");
  if (!a.startsWith("u_") || !b.startsWith("u_") || a === b) {
    throw createRelayError("INVALID_DM_PAIR", `invalid dm uid pair: ${a}, ${b}`);
  }
  return a < b ? `dm:${a}:${b}` : `dm:${b}:${a}`;
}

export function signDeviceCert(accountIdentity, { device_id, device_ed25519_pk, label, platform, issued_at_ms }) {
  const body = {
    v: 2,
    uid: accountIdentity.uid,
    device_id: assertNoPipe(device_id, "device_id"),
    device_ed25519_pk: assertHexBytes(device_ed25519_pk, 32, "device_ed25519_pk").toString("hex"),
    account_ed25519_pk: accountIdentity.ed25519PkHex,
    account_x25519_pk: accountIdentity.x25519PkHex,
    label: String(label ?? ""),
    platform: String(platform ?? ""),
    issued_at_ms: Number(issued_at_ms),
  };
  const canonical = JSON.stringify(canonicalizeJsonValue(body));
  const sig = ed25519Sign(accountIdentity.ed25519Seed, Buffer.from(`CAT-DEVCERT-V2|${canonical}`, "utf8"));
  return { ...body, sig_hex: sig.toString("hex") };
}

export function verifyDeviceCert(cert) {
  if (!cert || typeof cert !== "object" || cert.v !== 2) return false;
  try {
    const expectedUid = deriveUidFromEd25519Pk(cert.account_ed25519_pk);
    if (cert.uid !== expectedUid) return false;
    assertHexBytes(cert.device_ed25519_pk, 32, "device_ed25519_pk");
    assertHexBytes(cert.account_x25519_pk, 32, "account_x25519_pk");
    const sig = assertHexBytes(cert.sig_hex, 64, "sig_hex");
    const { sig_hex: _omit, ...body } = cert;
    const canonical = JSON.stringify(canonicalizeJsonValue(body));
    return ed25519Verify(
      assertHexBytes(cert.account_ed25519_pk, 32, "account_ed25519_pk"),
      Buffer.from(`CAT-DEVCERT-V2|${canonical}`, "utf8"),
      sig
    );
  } catch {
    return false;
  }
}

export function signDeviceRevocationNotice(accountIdentity, { device_id, revoked_at_ms }) {
  const body = {
    v: 2,
    uid: accountIdentity.uid,
    device_id: assertNoPipe(device_id, "device_id"),
    revoked_at_ms: Number(revoked_at_ms),
  };
  const canonical = JSON.stringify(canonicalizeJsonValue(body));
  const sig = ed25519Sign(accountIdentity.ed25519Seed, Buffer.from(`CAT-DEVREV-V2|${canonical}`, "utf8"));
  return { ...body, owner_sig_hex: sig.toString("hex") };
}

export function verifyDeviceRevocationNotice(notice, accountEd25519PkHex) {
  if (!notice || typeof notice !== "object" || notice.v !== 2) return false;
  try {
    if (notice.uid !== deriveUidFromEd25519Pk(accountEd25519PkHex)) return false;
    const sig = assertHexBytes(notice.owner_sig_hex, 64, "owner_sig_hex");
    const { owner_sig_hex: _omit, ...body } = notice;
    const canonical = JSON.stringify(canonicalizeJsonValue(body));
    return ed25519Verify(
      assertHexBytes(accountEd25519PkHex, 32, "account_ed25519_pk"),
      Buffer.from(`CAT-DEVREV-V2|${canonical}`, "utf8"),
      sig
    );
  } catch {
    return false;
  }
}

export function computeAuthV2ClusterHmac(clusterSecret, { challenge, peer_id, machine_id, role, timestamp_ms }) {
  const payload = `CAT-AUTH-V2-CLUSTER|${assertNoPipe(challenge, "challenge")}|${assertNoPipe(peer_id, "peer_id")}|${assertNoPipe(machine_id, "machine_id")}|${assertNoPipe(role, "role")}|${String(timestamp_ms)}`;
  return hmacSha256Hex(clusterSecret, payload);
}

export function signAuthV2User(deviceEd25519Seed, { challenge, uid, device_id, timestamp_ms }) {
  const payload = `CAT-AUTH-V2-USER|${assertNoPipe(challenge, "challenge")}|${assertNoPipe(uid, "uid")}|${assertNoPipe(device_id, "device_id")}|${String(timestamp_ms)}`;
  return ed25519Sign(deviceEd25519Seed, Buffer.from(payload, "utf8")).toString("hex");
}

export function verifyAuthV2User(deviceEd25519PkHex, { challenge, uid, device_id, timestamp_ms }, sigHex) {
  try {
    const payload = `CAT-AUTH-V2-USER|${assertNoPipe(challenge, "challenge")}|${assertNoPipe(uid, "uid")}|${assertNoPipe(device_id, "device_id")}|${String(timestamp_ms)}`;
    return ed25519Verify(
      assertHexBytes(deviceEd25519PkHex, 32, "device_ed25519_pk"),
      Buffer.from(payload, "utf8"),
      assertHexBytes(sigHex, 64, "device_sig_hex")
    );
  } catch {
    return false;
  }
}

export function signRecoveryEnroll(accountEd25519Seed, { challenge, uid, device_id, timestamp_ms }) {
  const payload = `CAT-RECOVERY-ENROLL-V2|${assertNoPipe(challenge, "challenge")}|${assertNoPipe(uid, "uid")}|${assertNoPipe(device_id, "device_id")}|${String(timestamp_ms)}`;
  return ed25519Sign(accountEd25519Seed, Buffer.from(payload, "utf8")).toString("hex");
}

export function verifyRecoveryEnroll(accountEd25519PkHex, { challenge, uid, device_id, timestamp_ms }, sigHex) {
  try {
    const payload = `CAT-RECOVERY-ENROLL-V2|${assertNoPipe(challenge, "challenge")}|${assertNoPipe(uid, "uid")}|${assertNoPipe(device_id, "device_id")}|${String(timestamp_ms)}`;
    return ed25519Verify(
      assertHexBytes(accountEd25519PkHex, 32, "account_ed25519_pk"),
      Buffer.from(payload, "utf8"),
      assertHexBytes(sigHex, 64, "recovery_sig_hex")
    );
  } catch {
    return false;
  }
}

export function validateWebpBase64(input, { maxBytes = 24 * 1024, stripDataUrl = false } = {}) {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input !== "string") {
    throw createRelayError("WEBP_INVALID", "WebP base64 payload must be a string");
  }
  let s = input.trim();
  if (stripDataUrl && s.startsWith("data:image/webp;base64,")) {
    s = s.slice("data:image/webp;base64,".length).trim();
  }
  const maxEncodedLen = Math.ceil((maxBytes * 4) / 3) + 16;
  if (s.length === 0 || s.length > maxEncodedLen) {
    throw createRelayError("WEBP_TOO_LARGE", `WebP base64 exceeds limit (${maxBytes} bytes decoded)`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.length % 4 !== 0) {
    throw createRelayError("WEBP_INVALID", "WebP payload must be strict base64 without data URL prefix");
  }
  const buf = Buffer.from(s, "base64");
  if (buf.length < 12 || buf.length > maxBytes) {
    throw createRelayError("WEBP_TOO_LARGE", `WebP decoded size ${buf.length} out of 12..${maxBytes} bounds`);
  }
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
    throw createRelayError("WEBP_INVALID", "Payload does not have a valid RIFF/WEBP header");
  }
  return s;
}

export function deriveDmRootKey(selfX25519Sk, peerX25519Pk, selfUid, peerUid, selfX25519Pk) {
  const dmId = canonicalDmId(selfUid, peerUid);
  const ss = x25519SharedSecret(selfX25519Sk, peerX25519Pk);
  const selfHex = assertBytes(selfX25519Pk, 32, "self_x25519_pk").toString("hex");
  const peerHex = assertBytes(peerX25519Pk, 32, "peer_x25519_pk").toString("hex");
  const info = selfUid < peerUid ? `${selfHex}|${peerHex}` : `${peerHex}|${selfHex}`;
  return hkdfSha256(ss, `CAT-DM-ROOT-V2|${dmId}`, info, 32);
}

export function deriveDmMessageKey(dmEpochKey32, msgSalt16, dmId, msgId, keyEpoch = 1) {
  return hkdfSha256(
    assertBytes(dmEpochKey32, 32, "dm_epoch_key"),
    assertBytes(msgSalt16, 16, "msg_salt"),
    `CAT-DM-MSG-V2|${assertNoPipe(dmId, "dm_id")}|${assertNoPipe(msgId, "msg_id")}|${String(keyEpoch)}`,
    32
  );
}

export function deriveAccountSyncMessageKey(accountSyncKey32, msgSalt16, uid, msgId) {
  return hkdfSha256(
    assertBytes(accountSyncKey32, 32, "account_sync_key"),
    assertBytes(msgSalt16, 16, "msg_salt"),
    `CAT-ACCT-SYNC-V2|${assertNoPipe(uid, "uid")}|${assertNoPipe(msgId, "msg_id")}`,
    32
  );
}

export function deriveRoomMessageKey(roomEpochKey32, msgSalt16, roomId, msgId, keyEpoch = 1) {
  return hkdfSha256(
    assertBytes(roomEpochKey32, 32, "room_epoch_key"),
    assertBytes(msgSalt16, 16, "msg_salt"),
    `CAT-ROOM-MSG-V2|${assertNoPipe(roomId, "room_id")}|${assertNoPipe(msgId, "msg_id")}|${String(keyEpoch)}`,
    32
  );
}

export function computeKeyId(epochKey32) {
  return sha256Hex(assertBytes(epochKey32, 32, "epoch_key")).slice(0, 16);
}

export function buildEnvelopeV2Aad({
  enc_scheme,
  key_epoch,
  key_id,
  msg_id,
  from_uid,
  from_peer,
  target_entity,
  origin_kind,
  compression = "none",
  created_at_ms,
  msg_salt_hex,
}) {
  const parts = [
    "CAT-ENV-V2",
    assertNoPipe(enc_scheme, "enc_scheme"),
    String(Number(key_epoch)),
    assertNoPipe(key_id, "key_id"),
    assertNoPipe(msg_id, "msg_id"),
    assertNoPipe(from_uid, "from_uid"),
    assertNoPipe(from_peer, "from_peer"),
    assertNoPipe(target_entity, "target_entity"),
    assertNoPipe(origin_kind, "origin_kind"),
    assertNoPipe(compression, "compression"),
    String(Number(created_at_ms)),
    assertNoPipe(msg_salt_hex, "msg_salt_hex"),
  ];
  return Buffer.from(parts.join("|"), "utf8");
}

export function buildEnvelopeV2SignDigest(aadBuf, nonce12, ciphertextBuf) {
  const lenBe = Buffer.alloc(4);
  lenBe.writeUInt32BE(aadBuf.length, 0);
  return sha256Bytes(
    Buffer.concat([
      Buffer.from("CAT-SIG-V2|", "utf8"),
      lenBe,
      aadBuf,
      assertBytes(nonce12, 12, "nonce"),
      Buffer.isBuffer(ciphertextBuf) ? ciphertextBuf : Buffer.from(ciphertextBuf),
    ])
  );
}

export function encryptSocialEnvelope({
  enc_scheme,
  epochKey32,
  key_epoch = 1,
  msg_id,
  dedupe_key,
  from_uid,
  from_peer,
  from_machine = "node",
  target_entity,
  origin_kind = "human_peer",
  created_at_ms = Date.now(),
  ttl_sec = 1_209_600,
  compression = "none",
  plainPayload,
  deviceEd25519Seed,
  sender_device_cert = undefined,
  msgSalt16 = crypto.randomBytes(16),
  nonce12 = crypto.randomBytes(12),
}) {
  const key_id = computeKeyId(epochKey32);
  const saltBuf = assertBytes(msgSalt16, 16, "msg_salt");
  const msg_salt_hex = saltBuf.toString("hex");
  const nonceBuf = assertBytes(nonce12, 12, "nonce");
  const nonce_hex = nonceBuf.toString("hex");

  let msgKey;
  if (enc_scheme === SOCIAL_ENC_SCHEMES.DM_E2EE_V2) {
    msgKey = deriveDmMessageKey(epochKey32, saltBuf, target_entity, msg_id, key_epoch);
  } else if (enc_scheme === SOCIAL_ENC_SCHEMES.ACCOUNT_SYNC_V2) {
    msgKey = deriveAccountSyncMessageKey(epochKey32, saltBuf, from_uid, msg_id);
  } else if (enc_scheme === SOCIAL_ENC_SCHEMES.ROOM_SK_V2) {
    msgKey = deriveRoomMessageKey(epochKey32, saltBuf, target_entity, msg_id, key_epoch);
  } else {
    throw createRelayError("UNSUPPORTED_ENC_SCHEME", `unsupported enc_scheme: ${enc_scheme}`);
  }

  const rawJson = typeof plainPayload === "string" ? Buffer.from(plainPayload, "utf8") : Buffer.from(JSON.stringify(plainPayload), "utf8");
  const aad = buildEnvelopeV2Aad({
    enc_scheme,
    key_epoch,
    key_id,
    msg_id,
    from_uid,
    from_peer,
    target_entity,
    origin_kind,
    compression,
    created_at_ms,
    msg_salt_hex,
  });
  const ciphertext = chacha20Poly1305Encrypt(msgKey, nonceBuf, rawJson, aad);
  const cipher_sha256 = sha256Hex(Buffer.concat([nonceBuf, ciphertext]));
  const sigDigest = buildEnvelopeV2SignDigest(aad, nonceBuf, ciphertext);
  const sender_sig_hex = ed25519Sign(deviceEd25519Seed, sigDigest).toString("hex");

  const env = {
    msg_id,
    dedupe_key,
    from_peer,
    from_uid,
    from_machine,
    target_entity,
    origin_kind,
    enc_scheme,
    key_epoch,
    key_id,
    msg_salt_hex,
    sender_sig_hex,
    created_at_ms,
    ttl_sec,
    compression,
    nonce_hex,
    ciphertext_b64: ciphertext.toString("base64"),
    plain_sha256: cipher_sha256,
  };
  if (sender_device_cert) {
    env.sender_device_cert = sender_device_cert;
  }
  return { envelope: env, msgKey, aad, cipher_sha256, sigDigest };
}

export function decryptSocialEnvelope(envelope, { epochKey32, senderDeviceEd25519PkHex }) {
  const nonceBuf = assertHexBytes(envelope.nonce_hex, 12, "nonce_hex");
  const saltBuf = assertHexBytes(envelope.msg_salt_hex, 16, "msg_salt_hex");
  const ciphertext = Buffer.from(envelope.ciphertext_b64, "base64");
  const expectedCipherHash = sha256Hex(Buffer.concat([nonceBuf, ciphertext]));
  if (!timingSafeEqualHex(expectedCipherHash, envelope.plain_sha256)) {
    throw createRelayError("CIPHER_HASH_MISMATCH", "envelope plain_sha256 does not match SHA256(nonce||ciphertext)");
  }
  const expectedKeyId = computeKeyId(epochKey32);
  if (envelope.key_id !== expectedKeyId) {
    throw createRelayError("KEY_ID_MISMATCH", `expected key_id ${expectedKeyId}, got ${envelope.key_id}`);
  }
  const aad = buildEnvelopeV2Aad(envelope);
  const sigDigest = buildEnvelopeV2SignDigest(aad, nonceBuf, ciphertext);
  const sigOk = ed25519Verify(
    assertHexBytes(senderDeviceEd25519PkHex, 32, "sender_device_ed25519_pk"),
    sigDigest,
    assertHexBytes(envelope.sender_sig_hex, 64, "sender_sig_hex")
  );
  if (!sigOk) {
    throw createRelayError("SENDER_SIG_INVALID", "Ed25519 sender_sig_hex verification failed");
  }

  let msgKey;
  if (envelope.enc_scheme === SOCIAL_ENC_SCHEMES.DM_E2EE_V2) {
    msgKey = deriveDmMessageKey(epochKey32, saltBuf, envelope.target_entity, envelope.msg_id, envelope.key_epoch);
  } else if (envelope.enc_scheme === SOCIAL_ENC_SCHEMES.ACCOUNT_SYNC_V2) {
    msgKey = deriveAccountSyncMessageKey(epochKey32, saltBuf, envelope.from_uid, envelope.msg_id);
  } else if (envelope.enc_scheme === SOCIAL_ENC_SCHEMES.ROOM_SK_V2) {
    msgKey = deriveRoomMessageKey(epochKey32, saltBuf, envelope.target_entity, envelope.msg_id, envelope.key_epoch);
  } else {
    throw createRelayError("UNSUPPORTED_ENC_SCHEME", `unsupported enc_scheme: ${envelope.enc_scheme}`);
  }
  const raw = chacha20Poly1305Decrypt(msgKey, nonceBuf, ciphertext, aad);
  return JSON.parse(raw.toString("utf8"));
}

export function wrapEpochKeyV2({
  room_id,
  new_epoch,
  sender_uid,
  recipient_uid,
  recipient_x25519_pk_hex,
  epochKey32,
  senderDeviceEd25519Seed,
  ephX25519Sk = crypto.randomBytes(32),
  nonce12 = crypto.randomBytes(12),
}) {
  const ephSk = clampX25519Scalar(ephX25519Sk);
  const ephPk = x25519PublicFromPrivate(ephSk);
  const recPk = assertHexBytes(recipient_x25519_pk_hex, 32, "recipient_x25519_pk");
  const ss = x25519SharedSecret(ephSk, recPk);
  const salt = Buffer.concat([ephPk, recPk]);
  const info = `CAT-KEY-WRAP-V2|${assertNoPipe(room_id, "room_id")}|${String(new_epoch)}|${assertNoPipe(sender_uid, "sender_uid")}|${assertNoPipe(recipient_uid, "recipient_uid")}`;
  const wrapKey = hkdfSha256(ss, salt, info, 32);
  const ephPkHex = ephPk.toString("hex");
  const aad = Buffer.from(
    `CAT-KEY-WRAP-AAD-V2|${room_id}|${String(new_epoch)}|${sender_uid}|${recipient_uid}|${ephPkHex}`,
    "utf8"
  );
  const nonceBuf = assertBytes(nonce12, 12, "nonce12");
  const ct = chacha20Poly1305Encrypt(wrapKey, nonceBuf, assertBytes(epochKey32, 32, "epoch_key"), aad);
  const sigInput = sha256Bytes(Buffer.concat([Buffer.from("CAT-KEY-WRAP-SIG-V2|", "utf8"), aad, nonceBuf, ct]));
  const wrapSig = ed25519Sign(senderDeviceEd25519Seed, sigInput);
  return {
    v: 2,
    room_id,
    new_epoch: Number(new_epoch),
    sender_uid,
    recipient_uid,
    eph_x25519_pk: ephPkHex,
    nonce_hex: nonceBuf.toString("hex"),
    wrapped_key_b64: ct.toString("base64"),
    wrap_sig_hex: wrapSig.toString("hex"),
  };
}

export function unwrapEpochKeyV2(wrapped, { recipientX25519Sk, recipientX25519PkHex, senderDeviceEd25519PkHex }) {
  const ephPk = assertHexBytes(wrapped.eph_x25519_pk, 32, "eph_x25519_pk");
  const recPk = assertHexBytes(recipientX25519PkHex, 32, "recipient_x25519_pk");
  const nonceBuf = assertHexBytes(wrapped.nonce_hex, 12, "nonce_hex");
  const ct = Buffer.from(wrapped.wrapped_key_b64, "base64");
  const aad = Buffer.from(
    `CAT-KEY-WRAP-AAD-V2|${assertNoPipe(wrapped.room_id, "room_id")}|${String(wrapped.new_epoch)}|${assertNoPipe(wrapped.sender_uid, "sender_uid")}|${assertNoPipe(wrapped.recipient_uid, "recipient_uid")}|${wrapped.eph_x25519_pk.toLowerCase()}`,
    "utf8"
  );
  const sigInput = sha256Bytes(Buffer.concat([Buffer.from("CAT-KEY-WRAP-SIG-V2|", "utf8"), aad, nonceBuf, ct]));
  const sigOk = ed25519Verify(
    assertHexBytes(senderDeviceEd25519PkHex, 32, "sender_device_ed25519_pk"),
    sigInput,
    assertHexBytes(wrapped.wrap_sig_hex, 64, "wrap_sig_hex")
  );
  if (!sigOk) {
    throw createRelayError("KEY_WRAP_SIG_INVALID", "key_wrap_v2 signature invalid");
  }
  const ss = x25519SharedSecret(recipientX25519Sk, ephPk);
  const salt = Buffer.concat([ephPk, recPk]);
  const info = `CAT-KEY-WRAP-V2|${wrapped.room_id}|${String(wrapped.new_epoch)}|${wrapped.sender_uid}|${wrapped.recipient_uid}`;
  const wrapKey = hkdfSha256(ss, salt, info, 32);
  const plain = chacha20Poly1305Decrypt(wrapKey, nonceBuf, ct, aad);
  return assertBytes(plain, 32, "unwrapped_epoch_key");
}

function xorChunkNonce(baseNonce12, chunkIdx) {
  const out = Buffer.from(assertBytes(baseNonce12, 12, "base_nonce"));
  const tail = (out.readUInt32BE(8) ^ (chunkIdx >>> 0)) >>> 0;
  out.writeUInt32BE(tail, 8);
  return out;
}

export function encryptCbinV2Buffer({
  plainBytes,
  fileKey32,
  bundleId,
  chunkPlainSize = CBIN_V2_DEFAULT_CHUNK_SIZE,
  baseNonce12 = crypto.randomBytes(12),
}) {
  const plain = Buffer.isBuffer(plainBytes) ? plainBytes : Buffer.from(plainBytes);
  if (plain.length === 0 || plain.length > CBIN_V2_MAX_PLAIN_BYTES) {
    throw createRelayError("CBIN_V2_SIZE_INVALID", `plain length ${plain.length} out of bounds`);
  }
  const key = assertBytes(fileKey32, 32, "file_key");
  const baseNonce = assertBytes(baseNonce12, 12, "base_nonce");
  const header = Buffer.alloc(CBIN_V2_HEADER_BYTES);
  CBIN_V2_MAGIC.copy(header, 0);
  header[5] = 0x00;
  header.writeUInt32BE(chunkPlainSize >>> 0, 6);
  header.writeBigUInt64BE(BigInt(plain.length), 10);
  baseNonce.copy(header, 18);

  const parts = [header];
  const totalChunks = Math.ceil(plain.length / chunkPlainSize);
  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkPlainSize;
    const end = Math.min(plain.length, start + chunkPlainSize);
    const slice = plain.subarray(start, end);
    const isLast = i === totalChunks - 1;
    const nonce = xorChunkNonce(baseNonce, i);
    const aad = Buffer.from(`catlink-bin-v2|${assertNoPipe(bundleId, "bundle_id")}|${i}|${isLast ? "1" : "0"}`, "utf8");
    const ct = chacha20Poly1305Encrypt(key, nonce, slice, aad);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(ct.length >>> 0, 0);
    parts.push(lenBuf, ct);
  }
  const cbin = Buffer.concat(parts);
  return {
    cbinBytes: cbin,
    headerHex: header.toString("hex"),
    plainSha256: sha256Hex(plain),
    bundleSha256: sha256Hex(cbin),
    numChunks: totalChunks,
  };
}

export function decryptCbinV2Buffer({
  cbinBytes,
  fileKey32,
  bundleId,
  expectedBaseNonceHex = null,
  expectedBundleSha256 = null,
}) {
  const buf = Buffer.isBuffer(cbinBytes) ? cbinBytes : Buffer.from(cbinBytes);
  if (expectedBundleSha256 && !timingSafeEqualHex(sha256Hex(buf), expectedBundleSha256)) {
    throw createRelayError("CBIN_V2_HASH_MISMATCH", "bundle_sha256 mismatch");
  }
  if (buf.length < CBIN_V2_HEADER_BYTES || !buf.subarray(0, 5).equals(CBIN_V2_MAGIC)) {
    throw createRelayError("CBIN_V2_MAGIC_INVALID", "invalid CBIN\\x02 magic header");
  }
  const flags = buf[5];
  if (flags !== 0x00) {
    throw createRelayError("CBIN_V2_FLAGS_INVALID", `unsupported CBIN-V2 flags 0x${flags.toString(16)}`);
  }
  const chunkPlainSize = buf.readUInt32BE(6);
  const plainTotalBytes = Number(buf.readBigUInt64BE(10));
  if (chunkPlainSize === 0 || plainTotalBytes <= 0 || plainTotalBytes > CBIN_V2_MAX_PLAIN_BYTES) {
    throw createRelayError("CBIN_V2_HEADER_INVALID", "invalid chunk or plain size in CBIN-V2 header");
  }
  const baseNonce = buf.subarray(18, 30);
  if (expectedBaseNonceHex && !timingSafeEqualHex(baseNonce.toString("hex"), expectedBaseNonceHex)) {
    throw createRelayError("CBIN_V2_NONCE_MISMATCH", "header base_nonce does not match expected");
  }
  const key = assertBytes(fileKey32, 32, "file_key");
  const totalChunks = Math.ceil(plainTotalBytes / chunkPlainSize);
  let pos = CBIN_V2_HEADER_BYTES;
  const out = [];
  let decodedTotal = 0;
  for (let i = 0; i < totalChunks; i++) {
    if (pos + 4 > buf.length) throw createRelayError("CBIN_V2_TRUNCATED", "truncated chunk length");
    const cipherLen = buf.readUInt32BE(pos);
    pos += 4;
    if (pos + cipherLen > buf.length) throw createRelayError("CBIN_V2_TRUNCATED", "truncated chunk payload");
    const ct = buf.subarray(pos, pos + cipherLen);
    pos += cipherLen;
    const isLast = i === totalChunks - 1;
    const nonce = xorChunkNonce(baseNonce, i);
    const aad = Buffer.from(`catlink-bin-v2|${assertNoPipe(bundleId, "bundle_id")}|${i}|${isLast ? "1" : "0"}`, "utf8");
    const pt = chacha20Poly1305Decrypt(key, nonce, ct, aad);
    decodedTotal += pt.length;
    out.push(pt);
  }
  if (pos !== buf.length || decodedTotal !== plainTotalBytes) {
    throw createRelayError("CBIN_V2_LENGTH_MISMATCH", "trailing bytes or total length mismatch");
  }
  return Buffer.concat(out);
}

function parseIpv4Bytes(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

export function encodeRelaysBin(relays) {
  if (!Array.isArray(relays) || relays.length === 0 || relays.length > 8) {
    throw createRelayError("CARD_RELAYS_INVALID", "relays must contain 1..8 entries");
  }
  const parts = [Buffer.from([relays.length])];
  for (const r of relays) {
    const idBuf = Buffer.from(String(r.node_id), "utf8");
    if (idBuf.length === 0 || idBuf.length > 64) throw createRelayError("CARD_RELAY_ID_INVALID", "bad relay node_id");
    parts.push(Buffer.from([idBuf.length]), idBuf);
    const ipv4 = parseIpv4Bytes(String(r.host));
    if (ipv4) {
      parts.push(Buffer.from([4]), ipv4);
    } else {
      const hostBuf = Buffer.from(String(r.host), "utf8");
      if (hostBuf.length === 0 || hostBuf.length > 253) throw createRelayError("CARD_RELAY_HOST_INVALID", "bad relay host");
      parts.push(Buffer.from([1, hostBuf.length]), hostBuf);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(Number(r.port), 0);
    parts.push(portBuf);
    parts.push(assertHexBytes(r.cert_sha256, 32, "relay.cert_sha256"));
    const sni = r.sni && r.sni !== DEFAULT_RELAY_SNI ? String(r.sni) : "";
    const sniBuf = Buffer.from(sni, "utf8");
    if (sniBuf.length > 128) throw createRelayError("CARD_RELAY_SNI_INVALID", "sni too long");
    parts.push(Buffer.from([sniBuf.length]), sniBuf);
  }
  return Buffer.concat(parts);
}

export function decodeRelaysBin(buf, startOffset = 0) {
  let pos = startOffset;
  if (pos >= buf.length) throw createRelayError("CARD_TRUNCATED", "missing relay_cnt");
  const cnt = buf[pos++];
  if (cnt === 0 || cnt > 8) throw createRelayError("CARD_RELAYS_INVALID", `invalid relay_cnt ${cnt}`);
  const relays = [];
  for (let i = 0; i < cnt; i++) {
    if (pos >= buf.length) throw createRelayError("CARD_TRUNCATED", "missing relay id_len");
    const idLen = buf[pos++];
    if (idLen === 0 || idLen > 64 || pos + idLen > buf.length) {
      throw createRelayError("CARD_TRUNCATED", "invalid or truncated relay node_id");
    }
    const node_id = buf.subarray(pos, pos + idLen).toString("utf8");
    pos += idLen;
    if (pos >= buf.length) throw createRelayError("CARD_TRUNCATED", "missing relay addr_type");
    const addrType = buf[pos++];
    let host;
    if (addrType === 4) {
      if (pos + 4 > buf.length) throw createRelayError("CARD_TRUNCATED", "truncated ipv4 relay host");
      host = `${buf[pos]}.${buf[pos + 1]}.${buf[pos + 2]}.${buf[pos + 3]}`;
      pos += 4;
    } else if (addrType === 6) {
      if (pos + 16 > buf.length) throw createRelayError("CARD_TRUNCATED", "truncated ipv6 relay host");
      const segs = [];
      for (let j = 0; j < 8; j++) {
        segs.push(buf.readUInt16BE(pos + j * 2).toString(16));
      }
      host = segs.join(":");
      pos += 16;
    } else if (addrType === 1) {
      if (pos >= buf.length) throw createRelayError("CARD_TRUNCATED", "missing relay host_len");
      const hLen = buf[pos++];
      if (hLen === 0 || pos + hLen > buf.length) {
        throw createRelayError("CARD_TRUNCATED", "invalid or truncated relay domain host");
      }
      host = buf.subarray(pos, pos + hLen).toString("utf8");
      pos += hLen;
    } else {
      throw createRelayError("CARD_ADDR_TYPE_INVALID", `unknown addr_type ${addrType}`);
    }
    if (pos + 2 + 32 + 1 > buf.length) throw createRelayError("CARD_TRUNCATED", "truncated relay port/cert/sni_len");
    const port = buf.readUInt16BE(pos);
    pos += 2;
    const cert_sha256 = buf.subarray(pos, pos + 32).toString("hex");
    pos += 32;
    const sniLen = buf[pos++];
    if (sniLen > 128 || pos + sniLen > buf.length) {
      throw createRelayError("CARD_TRUNCATED", "invalid or truncated relay sni");
    }
    const sni = sniLen === 0 ? DEFAULT_RELAY_SNI : buf.subarray(pos, pos + sniLen).toString("utf8");
    pos += sniLen;
    relays.push({ node_id, host, port, cert_sha256, sni });
  }
  return { relays, nextOffset: pos };
}

export function encodeFriendCardF1({
  accountIdentity,
  displayName,
  cardVer = 1,
  cidRaw8 = crypto.randomBytes(8),
  cardExpSec = 0,
  reusable = false,
  homeRelays,
  admission = null, // { tidRaw8, issuerNodeId, expSec, maxUses, ownerEd25519Seed }
}) {
  const cid = assertBytes(cidRaw8, 8, "cidRaw8");
  const nameBuf = Buffer.from(String(displayName ?? ""), "utf8");
  if (nameBuf.length > 64) throw createRelayError("CARD_NAME_TOO_LONG", "displayName > 64 UTF-8 bytes");
  const flags = (admission ? 0x01 : 0x00) | (reusable ? 0x02 : 0x00);
  const head = Buffer.alloc(2 + 32 + 32 + 4 + 8 + 4 + 1);
  head[0] = 1;
  head[1] = flags;
  accountIdentity.ed25519Pk.copy(head, 2);
  accountIdentity.x25519Pk.copy(head, 34);
  head.writeUInt32BE(cardVer >>> 0, 66);
  cid.copy(head, 70);
  head.writeUInt32BE(cardExpSec >>> 0, 78);
  head[82] = nameBuf.length;

  const parts = [head, nameBuf, encodeRelaysBin(homeRelays)];
  let admBody = null;
  let admSig = null;
  if (admission) {
    const tid = assertBytes(admission.tidRaw8, 8, "tidRaw8");
    const issuerBuf = Buffer.from(String(admission.issuerNodeId), "utf8");
    if (issuerBuf.length === 0 || issuerBuf.length > 64) throw createRelayError("ADM_ISSUER_INVALID", "bad issuerNodeId");
    const b = Buffer.alloc(1 + 8 + 1 + issuerBuf.length + 4 + 2);
    let p = 0;
    b[p++] = 1;
    tid.copy(b, p); p += 8;
    b[p++] = issuerBuf.length;
    issuerBuf.copy(b, p); p += issuerBuf.length;
    b.writeUInt32BE(admission.expSec >>> 0, p); p += 4;
    b.writeUInt16BE(admission.maxUses >>> 0, p);
    admBody = b;
    admSig = ed25519Sign(
      admission.ownerEd25519Seed,
      Buffer.concat([Buffer.from("CAT-ADM-V2|", "utf8"), admBody])
    );
    parts.push(admBody, admSig);
  }
  const bodyBeforeSig = Buffer.concat(parts);
  const cardSig = ed25519Sign(
    accountIdentity.ed25519Seed,
    Buffer.concat([Buffer.from("CAT-CARD-V1|", "utf8"), bodyBeforeSig])
  );
  const rawBytes = Buffer.concat([bodyBeforeSig, cardSig]);
  return {
    uri: `catlink://f1#${rawBytes.toString("base64url")}`,
    rawBytes,
    cardSigHex: cardSig.toString("hex"),
    admSigHex: admSig ? admSig.toString("hex") : null,
  };
}

export function decodeFriendCardF1(uriOrBytes, { ownerEd25519PkHex = null } = {}) {
  let buf;
  if (Buffer.isBuffer(uriOrBytes)) {
    buf = uriOrBytes;
  } else if (typeof uriOrBytes === "string") {
    const s = uriOrBytes.trim();
    if (!s.startsWith("catlink://f1#")) {
      throw createRelayError("CARD_URI_INVALID", "expected catlink://f1# prefix");
    }
    buf = Buffer.from(s.slice("catlink://f1#".length), "base64url");
  } else {
    throw createRelayError("CARD_URI_INVALID", "unsupported input type");
  }
  if (buf.length < 83 + 64) throw createRelayError("CARD_TRUNCATED", "f1 payload too short");
  const bodyBeforeSig = buf.subarray(0, buf.length - 64);
  const cardSig = buf.subarray(buf.length - 64);
  const version = bodyBeforeSig[0];
  if (version !== 1) throw createRelayError("CARD_VERSION_UNSUPPORTED", `unsupported f1 version ${version}`);
  const flags = bodyBeforeSig[1];
  const hasAdm = (flags & 0x01) !== 0;
  const reusable = (flags & 0x02) !== 0;
  const edPk = bodyBeforeSig.subarray(2, 34);
  const xPk = bodyBeforeSig.subarray(34, 66);
  const sigValid = ed25519Verify(edPk, Buffer.concat([Buffer.from("CAT-CARD-V1|", "utf8"), bodyBeforeSig]), cardSig);
  if (!sigValid) {
    throw createRelayError("CARD_SIG_INVALID", "f1 card_sig verification failed");
  }
  const card_ver = bodyBeforeSig.readUInt32BE(66);
  const cid = `cp_${bodyBeforeSig.subarray(70, 78).toString("hex")}`;
  const card_exp_sec = bodyBeforeSig.readUInt32BE(78);
  const nameLen = bodyBeforeSig[82];
  let pos = 83;
  if (nameLen > 64 || pos + nameLen > bodyBeforeSig.length) {
    throw createRelayError("CARD_TRUNCATED", "truncated display_name in f1 card");
  }
  const display_name = bodyBeforeSig.subarray(pos, pos + nameLen).toString("utf8");
  pos += nameLen;
  const { relays: home_relays, nextOffset } = decodeRelaysBin(bodyBeforeSig, pos);
  pos = nextOffset;

  let admission = null;
  if (hasAdm) {
    const admStart = pos;
    if (pos + 1 + 8 + 1 > bodyBeforeSig.length) {
      throw createRelayError("CARD_TRUNCATED", "truncated admission header in f1 card");
    }
    const admVer = bodyBeforeSig[pos++];
    if (admVer !== 1) throw createRelayError("ADM_VERSION_UNSUPPORTED", `unsupported adm version ${admVer}`);
    const tid = `adm_${bodyBeforeSig.subarray(pos, pos + 8).toString("hex")}`;
    pos += 8;
    const issuerLen = bodyBeforeSig[pos++];
    if (issuerLen === 0 || issuerLen > 64 || pos + issuerLen + 4 + 2 + 64 > bodyBeforeSig.length) {
      throw createRelayError("CARD_TRUNCATED", "truncated admission body or sig in f1 card");
    }
    const issuer_node_id = bodyBeforeSig.subarray(pos, pos + issuerLen).toString("utf8");
    pos += issuerLen;
    const exp_sec = bodyBeforeSig.readUInt32BE(pos);
    pos += 4;
    const max_uses = bodyBeforeSig.readUInt16BE(pos);
    pos += 2;
    const admBody = bodyBeforeSig.subarray(admStart, pos);
    const admSig = bodyBeforeSig.subarray(pos, pos + 64);
    pos += 64;
    let adm_sig_verified = null;
    if (ownerEd25519PkHex) {
      adm_sig_verified = ed25519Verify(
        assertHexBytes(ownerEd25519PkHex, 32, "owner_ed25519_pk"),
        Buffer.concat([Buffer.from("CAT-ADM-V2|", "utf8"), admBody]),
        admSig
      );
      if (!adm_sig_verified) {
        throw createRelayError("ADM_SIG_INVALID", "f1 adm_sig verification failed");
      }
    }
    admission = {
      v: admVer,
      tid,
      issuer_node_id,
      exp_sec,
      max_uses,
      adm_sig_hex: admSig.toString("hex"),
      adm_sig_verified,
      raw_adm_body_hex: admBody.toString("hex"),
    };
  }
  if (pos !== bodyBeforeSig.length) {
    throw createRelayError("CARD_TRAILING_BYTES", "unexpected trailing bytes in f1 card");
  }
  return {
    v: version,
    flags,
    reusable,
    uid: deriveUidFromEd25519Pk(edPk),
    safety_code: deriveSafetyCode(edPk, xPk),
    account_ed25519_pk: edPk.toString("hex"),
    account_x25519_pk: xPk.toString("hex"),
    card_ver,
    cid,
    card_exp_sec,
    display_name,
    home_relays,
    admission,
    card_sig_hex: cardSig.toString("hex"),
  };
}

export function computeMigrationConfirm6(transferKey16, enrollTokenUtf8) {
  const tk = assertBytes(transferKey16, 16, "transfer_key");
  const tok = Buffer.from(String(enrollTokenUtf8), "utf8");
  const digest = sha256Bytes(Buffer.concat([Buffer.from("CATLINK-D1-CONFIRM-V1|", "utf8"), tk, tok]));
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function encodeDeviceMigrationD1({
  accountIdentity,
  homeRelays,
  deviceEnrollToken,
  expSec,
  transferKey16 = crypto.randomBytes(16),
  nonce12 = crypto.randomBytes(12),
}) {
  const tk = assertBytes(transferKey16, 16, "transfer_key");
  const nonce = assertBytes(nonce12, 12, "nonce_12");
  const tokBuf = Buffer.from(String(deviceEnrollToken), "utf8");
  if (tokBuf.length === 0 || tokBuf.length > 128) {
    throw createRelayError("D1_TOKEN_INVALID", "deviceEnrollToken length invalid");
  }
  const prefix = Buffer.alloc(1 + 1 + 32 + 16 + 12 + 4 + 1 + tokBuf.length);
  let p = 0;
  prefix[p++] = 1;
  prefix[p++] = 0x00;
  accountIdentity.ed25519Pk.copy(prefix, p); p += 32;
  tk.copy(prefix, p); p += 16;
  nonce.copy(prefix, p); p += 12;
  prefix.writeUInt32BE(expSec >>> 0, p); p += 4;
  prefix[p++] = tokBuf.length;
  tokBuf.copy(prefix, p);

  const d1Key = sha256Bytes(Buffer.concat([Buffer.from("CATLINK-D1-KEY-V1|", "utf8"), tk]));
  const d1Aad = Buffer.concat([Buffer.from("CATLINK-D1-MIGRATE-V1", "utf8"), prefix]);
  const plain = Buffer.concat([accountIdentity.masterSeed, encodeRelaysBin(homeRelays)]);
  const encryptedBox = chacha20Poly1305Encrypt(d1Key, nonce, plain, d1Aad);
  const ctLenBuf = Buffer.alloc(2);
  ctLenBuf.writeUInt16BE(encryptedBox.length, 0);
  const rawBytes = Buffer.concat([prefix, ctLenBuf, encryptedBox]);
  return {
    uri: `catlink://d1#${rawBytes.toString("base64url")}`,
    rawBytes,
    confirm_6: computeMigrationConfirm6(tk, deviceEnrollToken),
    d1KeyHex: d1Key.toString("hex"),
    d1AadHex: d1Aad.toString("hex"),
  };
}

export function decodeDeviceMigrationD1(uriOrBytes) {
  let buf;
  if (Buffer.isBuffer(uriOrBytes)) {
    buf = uriOrBytes;
  } else if (typeof uriOrBytes === "string") {
    const s = uriOrBytes.trim();
    if (!s.startsWith("catlink://d1#")) {
      throw createRelayError("D1_URI_INVALID", "expected catlink://d1# prefix");
    }
    buf = Buffer.from(s.slice("catlink://d1#".length), "base64url");
  } else {
    throw createRelayError("D1_URI_INVALID", "unsupported input type");
  }
  if (buf.length < 67 + 2 + 48) throw createRelayError("D1_TRUNCATED", "d1 payload too short");
  const version = buf[0];
  if (version !== 1) throw createRelayError("D1_VERSION_UNSUPPORTED", `unsupported d1 version ${version}`);
  const flags = buf[1];
  const edPk = buf.subarray(2, 34);
  const tk = buf.subarray(34, 50);
  const nonce = buf.subarray(50, 62);
  const exp_sec = buf.readUInt32BE(62);
  const tokLen = buf[66];
  const prefixEnd = 67 + tokLen;
  if (prefixEnd + 2 > buf.length) throw createRelayError("D1_TRUNCATED", "truncated enroll token");
  const prefix = buf.subarray(0, prefixEnd);
  const device_enroll_token = buf.subarray(67, prefixEnd).toString("utf8");
  const ctLen = buf.readUInt16BE(prefixEnd);
  const ctStart = prefixEnd + 2;
  if (ctStart + ctLen !== buf.length) throw createRelayError("D1_LENGTH_MISMATCH", "d1 ct_len mismatch");
  const encryptedBox = buf.subarray(ctStart, ctStart + ctLen);
  const d1Key = sha256Bytes(Buffer.concat([Buffer.from("CATLINK-D1-KEY-V1|", "utf8"), tk]));
  const d1Aad = Buffer.concat([Buffer.from("CATLINK-D1-MIGRATE-V1", "utf8"), prefix]);
  const plain = chacha20Poly1305Decrypt(d1Key, nonce, encryptedBox, d1Aad);
  if (plain.length < 33) throw createRelayError("D1_PLAIN_TRUNCATED", "d1 plain too short");
  const account_master_seed = Buffer.from(plain.subarray(0, 32));
  const { relays: home_relays, nextOffset } = decodeRelaysBin(plain, 32);
  if (nextOffset !== plain.length) throw createRelayError("D1_PLAIN_TRAILING", "trailing bytes in d1 plain");
  const derived = deriveAccountIdentity(account_master_seed);
  if (!derived.ed25519Pk.equals(edPk)) {
    throw createRelayError("D1_IDENTITY_MISMATCH", "decrypted seed does not match header account_ed25519_pk");
  }
  return {
    v: version,
    flags,
    uid: derived.uid,
    account_ed25519_pk: edPk.toString("hex"),
    transfer_key_hex: tk.toString("hex"),
    nonce_hex: nonce.toString("hex"),
    exp_sec,
    device_enroll_token,
    confirm_6: computeMigrationConfirm6(tk, device_enroll_token),
    account_master_seed_hex: account_master_seed.toString("hex"),
    home_relays,
  };
}
