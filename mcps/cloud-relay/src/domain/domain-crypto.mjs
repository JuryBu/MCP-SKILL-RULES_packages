import crypto from "node:crypto";
import net from "node:net";
import { createRelayError } from "../protocol.mjs";
import { sha256Bytes, sha256Hex, timingSafeEqualHex } from "../crypto.mjs";
import {
  DEFAULT_RELAY_SNI,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  ed25519PublicFromSeed,
  ed25519Sign,
  ed25519Verify,
  hkdfSha256,
  x25519PublicFromPrivate,
  x25519SharedSecret,
} from "../social/identity-crypto.mjs";

export const DOMAIN_MAX_JSON_DEPTH = 8;
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const MIN_SAFE_INT = Number.MIN_SAFE_INTEGER; // -9007199254740991

export const PERM_BITS = Object.freeze({
  issue_pass: 0x0001,
  revoke_pass: 0x0002,
  set_quota: 0x0004,
  kick_tenant: 0x0008,
  manage_nodes: 0x0010,
  manage_federation: 0x0020,
  manage_delegations: 0x0040,
});

export const PERM_VALID_MASK = 0x007f;
export const DEFAULT_OPERATOR_PERMS = Object.freeze([
  "issue_pass",
  "kick_tenant",
  "revoke_pass",
  "set_quota",
]);
export const DEFAULT_OPERATOR_PERM_MASK = 0x000f;

export const A1_FLAGS = Object.freeze({
  HAS_BOUND_UID: 0x01,
  ALLOW_FULL_TENANT: 0x02,
  ALLOW_REMOTE_RELAY: 0x04,
  HAS_LABEL: 0x08,
  SIGNED_BY_OPERATOR: 0x10,
  HAS_DOMAIN_NAME: 0x20,
  RESERVED_MASK: 0xc0,
});

export const A1_OPEN_MAX_TTL_SEC = 86_400; // 24h max for unbound passes
export const A1_BOUND_MAX_TTL_SEC = 365 * 86_400; // 365d max for bound passes
export const DELEGATION_KIND_OPERATOR = 1;
export const DELEGATION_KIND_CROSS_DOMAIN = 2;
export const OPERATOR_COMPACT_BYTES = 116; // 52B core + 64B Ed25519 root_sig

const STRICT_B64URL_RE = /^[A-Za-z0-9_-]+$/;
const UID_RE = /^u_[a-f0-9]{20}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const HEX_128_RE = /^[a-f0-9]{128}$/;
const HEX_32_RE = /^[a-f0-9]{32}$/;
const HEX_24_RE = /^[a-f0-9]{24}$/;
const HEX_16_RE = /^[a-f0-9]{16}$/;
const ASCII_KEY_RE = /^[\x20-\x7e]+$/;

export function assertNoPipeOrNull(val, field) {
  const s = String(val ?? "");
  if (s.includes("|") || s.includes("\0")) {
    throw createRelayError("DOMAIN_FIELD_INVALID", `${field} must not contain '|' or NUL`);
  }
  return s;
}

function assertHexBytes(hexStr, expectedBytes, field) {
  if (typeof hexStr !== "string" || hexStr.length !== expectedBytes * 2 || !/^[0-9a-f]+$/.test(hexStr)) {
    throw createRelayError("DOMAIN_FIELD_INVALID", `${field} must be ${expectedBytes * 2}-char lowercase hex`);
  }
  return Buffer.from(hexStr, "hex");
}

function assertExactBytes(buf, expectedLen, field) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length !== expectedLen) {
    throw createRelayError("DOMAIN_FIELD_INVALID", `${field} must be ${expectedLen} bytes, got ${b.length}`);
  }
  return b;
}

export function decodeStrictBase64Url(str, field = "base64url") {
  if (typeof str !== "string" || str.length === 0 || !STRICT_B64URL_RE.test(str) || str.length % 4 === 1) {
    throw createRelayError("A1_INVALID", `Invalid strict unpadded base64url for ${field}`);
  }
  const buf = Buffer.from(str, "base64url");
  // Reject non-canonical trailing bits (e.g. non-zero padding bits)
  if (buf.toString("base64url") !== str) {
    throw createRelayError("A1_INVALID", `Non-canonical base64url encoding for ${field}`);
  }
  return buf;
}

/**
 * JCS-Lite strict canonical UTF-8 JSON serializer.
 * Directly builds the string recursively so V8 object integer-key hoisting ("2" before "10")
 * NEVER breaks lexicographical ASCII byte ordering shared with Rust `BTreeMap`.
 */
export function canonicalJsonString(value, depth = 0) {
  if (depth > DOMAIN_MAX_JSON_DEPTH) {
    throw createRelayError("DOMAIN_FIELD_INVALID", `JSON nesting exceeds max depth ${DOMAIN_MAX_JSON_DEPTH}`);
  }
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < MIN_SAFE_INT || value > MAX_SAFE_INT) {
      throw createRelayError("DOMAIN_FIELD_INVALID", `Non-integer or out-of-range JSON number: ${value}`);
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (t === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i++) {
      parts.push(canonicalJsonString(value[i], depth + 1));
    }
    return `[${parts.join(",")}]`;
  }
  if (t === "object") {
    const keys = Object.keys(value);
    for (const k of keys) {
      if (!ASCII_KEY_RE.test(k)) {
        throw createRelayError("DOMAIN_FIELD_INVALID", `Non-ASCII JSON key not permitted in JCS-Lite: ${k}`);
      }
    }
    // Strict ASCII codepoint / byte order (NOT localeCompare!)
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const k of keys) {
      const v = value[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJsonString(v, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw createRelayError("DOMAIN_FIELD_INVALID", `Unsupported JSON value type: ${t}`);
}

export function canonicalJsonBytes(value) {
  return Buffer.from(canonicalJsonString(value, 0), "utf8");
}

function omitKey(obj, keyToOmit) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (k === keyToOmit || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

// ---- Strict Relays Binary Codec (IPv4=4, IPv6=6, Host=1; default SNI -> sni_len=0) ----

function parseIpv4Strict(host) {
  const parts = String(host).split(".");
  if (parts.length !== 4) return null;
  const out = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    if (parts[i].length > 1 && parts[i].startsWith("0")) return null;
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6Strict(host) {
  if (net.isIPv6(host) === false) return null;
  // Normalize IPv6 into 16 raw bytes (supports :: compression and embedded IPv4)
  let h = host.toLowerCase();
  if (h.includes("%")) return null; // Reject zone IDs
  const ipv4TailMatch = h.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (ipv4TailMatch) {
    const v4 = parseIpv4Strict(ipv4TailMatch[1]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    h = h.slice(0, ipv4TailMatch.index) + `:${hi}:${lo}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    out.writeUInt16BE(parseInt(groups[i], 16), i * 2);
  }
  return out;
}

function formatIpv6Canonical(buf16) {
  const words = [];
  for (let i = 0; i < 8; i++) words.push(buf16.readUInt16BE(i * 2));
  // RFC 5952 longest run of >=2 zeros compressed to ::
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (words[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return words.map((w) => w.toString(16)).join(":");
  const before = words.slice(0, bestStart).map((w) => w.toString(16)).join(":");
  const after = words.slice(bestStart + bestLen).map((w) => w.toString(16)).join(":");
  return `${before}::${after}`;
}

export function encodeRelaysBinV3(relays) {
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > 8) {
    throw createRelayError("A1_INVALID", "bootstrap_nodes must contain 1..8 relay entries");
  }
  const chunks = [Buffer.from([relays.length])];
  for (const r of relays) {
    const idBuf = Buffer.from(String(r?.node_id ?? ""), "utf8");
    if (idBuf.length < 1 || idBuf.length > 64) {
      throw createRelayError("A1_INVALID", `relay node_id length must be 1..64`);
    }
    const hostStr = String(r?.host ?? "").trim();
    if (!hostStr) throw createRelayError("A1_INVALID", "relay host required");
    const port = Number(r?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw createRelayError("A1_INVALID", `relay port must be 1..65535, got ${r?.port}`);
    }
    const certRaw = assertHexBytes(String(r?.cert_sha256 ?? "").toLowerCase(), 32, "relay.cert_sha256");
    const rawSni = String(r?.sni ?? r?.servername ?? "").trim();
    const sniBuf = rawSni && rawSni !== DEFAULT_RELAY_SNI ? Buffer.from(rawSni, "utf8") : Buffer.alloc(0);
    if (sniBuf.length > 128) {
      throw createRelayError("A1_INVALID", "relay sni length exceeds 128 bytes");
    }

    chunks.push(Buffer.from([idBuf.length]), idBuf);
    const ipv4 = parseIpv4Strict(hostStr);
    const ipv6 = ipv4 ? null : parseIpv6Strict(hostStr);
    if (ipv4) {
      chunks.push(Buffer.from([4]), ipv4);
    } else if (ipv6) {
      chunks.push(Buffer.from([6]), ipv6);
    } else {
      const hostBuf = Buffer.from(hostStr, "utf8");
      if (hostBuf.length < 1 || hostBuf.length > 128) {
        throw createRelayError("A1_INVALID", "relay hostname length must be 1..128");
      }
      chunks.push(Buffer.from([1, hostBuf.length]), hostBuf);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    chunks.push(portBuf, certRaw, Buffer.from([sniBuf.length]), sniBuf);
  }
  return Buffer.concat(chunks);
}

export function decodeRelaysBinV3(buf, offset = 0) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let pos = offset;
  const need = (n) => {
    if (pos + n > b.length) throw createRelayError("A1_INVALID", "Truncated relays_bin payload");
  };
  need(1);
  const count = b[pos++];
  if (count < 1 || count > 8) {
    throw createRelayError("A1_INVALID", `Invalid relay count ${count} (expected 1..8)`);
  }
  const relays = [];
  for (let i = 0; i < count; i++) {
    need(1);
    const idLen = b[pos++];
    if (idLen < 1 || idLen > 64) throw createRelayError("A1_INVALID", `Invalid relay id_len ${idLen}`);
    need(idLen);
    const node_id = b.subarray(pos, pos + idLen).toString("utf8");
    pos += idLen;

    need(1);
    const addrType = b[pos++];
    let host;
    if (addrType === 4) {
      need(4);
      host = `${b[pos]}.${b[pos + 1]}.${b[pos + 2]}.${b[pos + 3]}`;
      pos += 4;
    } else if (addrType === 6) {
      need(16);
      host = formatIpv6Canonical(b.subarray(pos, pos + 16));
      pos += 16;
    } else if (addrType === 1) {
      need(1);
      const hostLen = b[pos++];
      if (hostLen < 1 || hostLen > 128) throw createRelayError("A1_INVALID", `Invalid relay host_len ${hostLen}`);
      need(hostLen);
      host = b.subarray(pos, pos + hostLen).toString("utf8");
      pos += hostLen;
    } else {
      throw createRelayError("A1_INVALID", `Unsupported relay addr_type ${addrType}`);
    }

    need(2);
    const port = b.readUInt16BE(pos);
    pos += 2;
    if (port === 0) throw createRelayError("A1_INVALID", "Relay port 0 is invalid");

    need(32);
    const cert_sha256 = b.subarray(pos, pos + 32).toString("hex");
    pos += 32;

    need(1);
    const sniLen = b[pos++];
    if (sniLen > 128) throw createRelayError("A1_INVALID", `Invalid relay sni_len ${sniLen}`);
    need(sniLen);
    const sni = sniLen === 0 ? DEFAULT_RELAY_SNI : b.subarray(pos, pos + sniLen).toString("utf8");
    pos += sniLen;

    relays.push({ node_id, host, port, cert_sha256, sni });
  }
  return { relays, nextOffset: pos };
}

// ---- Domain ID, Safety Code & Permissions ----

export function deriveDomainId(domainRootPkHexOrBuf) {
  const pkRaw = Buffer.isBuffer(domainRootPkHexOrBuf)
    ? assertExactBytes(domainRootPkHexOrBuf, 32, "domain_root_pk")
    : assertHexBytes(String(domainRootPkHexOrBuf).toLowerCase(), 32, "domain_root_pk");
  return `dom_${sha256Hex(pkRaw).slice(0, 16)}`;
}

export function deriveDomainSafetyCode(domainRootPkHexOrBuf) {
  const pkRaw = Buffer.isBuffer(domainRootPkHexOrBuf)
    ? assertExactBytes(domainRootPkHexOrBuf, 32, "domain_root_pk")
    : assertHexBytes(String(domainRootPkHexOrBuf).toLowerCase(), 32, "domain_root_pk");
  const digest = sha256Bytes(Buffer.concat([Buffer.from("CAT-DOMAIN-SAFETY-V3|", "utf8"), pkRaw]));
  const hex12 = digest.subarray(0, 6).toString("hex").toUpperCase();
  return `${hex12.slice(0, 4)}-${hex12.slice(4, 8)}-${hex12.slice(8, 12)}`;
}

export function permissionsToMask(permissions, { kind = "domain_operator" } = {}) {
  if (!Array.isArray(permissions) || permissions.length === 0) {
    throw createRelayError("INVALID_PERMISSION_MASK", "permissions must be a non-empty array");
  }
  let mask = 0;
  for (const p of permissions) {
    const bit = PERM_BITS[p];
    if (!bit) {
      throw createRelayError("INVALID_PERMISSION_MASK", `Unknown permission: ${p}`);
    }
    mask |= bit;
  }
  if (kind === "domain_operator" && (mask & PERM_BITS.manage_delegations) !== 0) {
    throw createRelayError("INVALID_PERMISSION_MASK", "domain_operator must never hold manage_delegations");
  }
  return mask;
}

export function maskToPermissions(mask, { kind = "domain_operator" } = {}) {
  const m = Number(mask);
  if (!Number.isInteger(m) || m <= 0 || (m & ~PERM_VALID_MASK) !== 0) {
    throw createRelayError("INVALID_PERMISSION_MASK", `Invalid perm_mask: ${mask}`);
  }
  if (kind === "domain_operator" && (m & PERM_BITS.manage_delegations) !== 0) {
    throw createRelayError("INVALID_PERMISSION_MASK", "domain_operator must never hold manage_delegations");
  }
  const perms = [];
  for (const [name, bit] of Object.entries(PERM_BITS)) {
    if ((m & bit) !== 0) perms.push(name);
  }
  perms.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return perms;
}

// ---- AdminDelegationCert (Unified JSON + 116B Compact Operator Block) ----

function normalizeScopeNodes(scopeNodes) {
  if (!Array.isArray(scopeNodes) || scopeNodes.length === 0) {
    throw createRelayError("DOMAIN_FIELD_INVALID", "scope_nodes must be a non-empty array");
  }
  const uniq = [...new Set(scopeNodes.map((s) => String(s).trim()).filter(Boolean))];
  if (uniq.length === 0) throw createRelayError("DOMAIN_FIELD_INVALID", "scope_nodes empty");
  if (uniq.includes("*")) return ["*"];
  uniq.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return uniq;
}

function parseDelegationIdRaw8(delegationId) {
  const s = String(delegationId ?? "");
  if (!s.startsWith("dlg_") || !HEX_16_RE.test(s.slice(4))) {
    throw createRelayError("DOMAIN_FIELD_INVALID", `Invalid delegation_id: ${delegationId}`);
  }
  return Buffer.from(s.slice(4), "hex");
}

function buildOperatorCore52({ kindCode, delegationIdRaw8, delegateePkRaw32, permMask, issuedAtSec, expSec }) {
  const buf = Buffer.alloc(52);
  buf[0] = 1; // v = 1
  buf[1] = kindCode;
  assertExactBytes(delegationIdRaw8, 8, "delegation_id_raw8").copy(buf, 2);
  assertExactBytes(delegateePkRaw32, 32, "delegatee_pk").copy(buf, 10);
  buf.writeUInt16BE(permMask, 42);
  buf.writeUInt32BE(issuedAtSec >>> 0, 44);
  buf.writeUInt32BE(expSec >>> 0, 48);
  return buf;
}

function buildDelegationSignMsg(domainRootPkRaw32, core52, scopeNodes) {
  const normScope = normalizeScopeNodes(scopeNodes);
  const scopeHash32 = sha256Bytes(canonicalJsonBytes(normScope));
  return Buffer.concat([
    Buffer.from("CAT-DELEGATION-V3|", "utf8"),
    assertExactBytes(domainRootPkRaw32, 32, "domain_root_pk"),
    assertExactBytes(core52, 52, "operator_core_52"),
    scopeHash32,
  ]);
}

export function signDelegationCert({
  domainRootSeed,
  delegationId = null,
  delegateePkHex,
  kind = "domain_operator",
  label = "",
  scopeNodes = ["*"],
  permissions = DEFAULT_OPERATOR_PERMS,
  issuedAtSec,
  expSec,
}) {
  const rootSeed = assertExactBytes(domainRootSeed, 32, "domain_root_seed");
  const rootPkRaw = ed25519PublicFromSeed(rootSeed);
  const rootPkHex = rootPkRaw.toString("hex");
  const domainId = deriveDomainId(rootPkRaw);
  const kindCode =
    kind === "domain_operator"
      ? DELEGATION_KIND_OPERATOR
      : kind === "cross_domain_delegate"
        ? DELEGATION_KIND_CROSS_DOMAIN
        : null;
  if (!kindCode) throw createRelayError("DOMAIN_FIELD_INVALID", `Invalid delegation kind: ${kind}`);

  const idRaw8 = delegationId ? parseDelegationIdRaw8(delegationId) : crypto.randomBytes(8);
  const idStr = `dlg_${idRaw8.toString("hex")}`;
  const delegateePkRaw = assertHexBytes(String(delegateePkHex).toLowerCase(), 32, "delegatee_pk");
  const permMask = permissionsToMask(permissions, { kind });
  const normPerms = maskToPermissions(permMask, { kind });
  const normScope = normalizeScopeNodes(scopeNodes);
  if (!Number.isInteger(issuedAtSec) || !Number.isInteger(expSec) || expSec <= issuedAtSec || issuedAtSec <= 0) {
    throw createRelayError("DOMAIN_FIELD_INVALID", "Invalid delegation issued_at_sec/exp_sec");
  }

  const core52 = buildOperatorCore52({
    kindCode,
    delegationIdRaw8: idRaw8,
    delegateePkRaw32: delegateePkRaw,
    permMask,
    issuedAtSec,
    expSec,
  });
  const signMsg = buildDelegationSignMsg(rootPkRaw, core52, normScope);
  const sig64 = ed25519Sign(rootSeed, signMsg);

  return {
    v: 1,
    delegation_id: idStr,
    domain_id: domainId,
    delegator_root_pk: rootPkHex,
    delegatee_pk: delegateePkRaw.toString("hex"),
    kind,
    label: String(label || "").slice(0, 64),
    scope_nodes: normScope,
    perm_mask: permMask,
    permissions: normPerms,
    issued_at_sec: issuedAtSec,
    exp_sec: expSec,
    root_sig_hex: sig64.toString("hex"),
  };
}

export function encodeOperatorCompact116(cert) {
  if (!cert || cert.v !== 1 || cert.kind !== "domain_operator") {
    throw createRelayError("DOMAIN_FIELD_INVALID", "Compact operator block requires v=1 domain_operator cert");
  }
  const normScope = normalizeScopeNodes(cert.scope_nodes);
  if (normScope.length !== 1 || normScope[0] !== "*") {
    throw createRelayError("DOMAIN_FIELD_INVALID", "Compact a1# operator cert requires scope_nodes=['*']");
  }
  const core52 = buildOperatorCore52({
    kindCode: DELEGATION_KIND_OPERATOR,
    delegationIdRaw8: parseDelegationIdRaw8(cert.delegation_id),
    delegateePkRaw32: assertHexBytes(cert.delegatee_pk, 32, "delegatee_pk"),
    permMask: cert.perm_mask,
    issuedAtSec: cert.issued_at_sec,
    expSec: cert.exp_sec,
  });
  const sig64 = assertHexBytes(cert.root_sig_hex, 64, "root_sig_hex");
  return Buffer.concat([core52, sig64]);
}

export function decodeOperatorCompact116(buf116, domainRootPkHex) {
  const b = assertExactBytes(buf116, OPERATOR_COMPACT_BYTES, "operator_compact_116");
  const rootPkRaw = assertHexBytes(String(domainRootPkHex).toLowerCase(), 32, "domain_root_pk");
  const v = b[0];
  const kindCode = b[1];
  if (v !== 1 || kindCode !== DELEGATION_KIND_OPERATOR) {
    throw createRelayError("A1_INVALID", `Invalid compact operator header v=${v} kind=${kindCode}`);
  }
  const idRaw8 = b.subarray(2, 10);
  const delegateePkRaw = b.subarray(10, 42);
  const permMask = b.readUInt16BE(42);
  const issuedAtSec = b.readUInt32BE(44);
  const expSec = b.readUInt32BE(48);
  const sig64 = b.subarray(52, 116);
  const perms = maskToPermissions(permMask, { kind: "domain_operator" });
  return {
    v: 1,
    delegation_id: `dlg_${idRaw8.toString("hex")}`,
    domain_id: deriveDomainId(rootPkRaw),
    delegator_root_pk: rootPkRaw.toString("hex"),
    delegatee_pk: delegateePkRaw.toString("hex"),
    kind: "domain_operator",
    label: "",
    scope_nodes: ["*"],
    perm_mask: permMask,
    permissions: perms,
    issued_at_sec: issuedAtSec,
    exp_sec: expSec,
    root_sig_hex: sig64.toString("hex"),
  };
}

export function verifyDelegationCert(cert, expectedDomainRootPkHex, { nowSec = null, requiredPerm = null, targetNodeId = null } = {}) {
  try {
    if (!cert || cert.v !== 1) return { ok: false, reason: "INVALID_VERSION" };
    const expectedRootPk = String(expectedDomainRootPkHex || "").toLowerCase();
    if (!HEX_64_RE.test(expectedRootPk) || String(cert.delegator_root_pk || "").toLowerCase() !== expectedRootPk) {
      return { ok: false, reason: "ROOT_PK_MISMATCH" };
    }
    const rootPkRaw = Buffer.from(expectedRootPk, "hex");
    if (cert.domain_id !== deriveDomainId(rootPkRaw)) {
      return { ok: false, reason: "DOMAIN_ID_MISMATCH" };
    }
    const kindCode =
      cert.kind === "domain_operator"
        ? DELEGATION_KIND_OPERATOR
        : cert.kind === "cross_domain_delegate"
          ? DELEGATION_KIND_CROSS_DOMAIN
          : null;
    if (!kindCode) return { ok: false, reason: "INVALID_KIND" };
    if (!Number.isInteger(cert.issued_at_sec) || !Number.isInteger(cert.exp_sec) || cert.exp_sec <= cert.issued_at_sec) {
      return { ok: false, reason: "INVALID_VALIDITY_WINDOW" };
    }
    if (nowSec !== null && (nowSec > cert.exp_sec || cert.issued_at_sec > nowSec + 300)) {
      return { ok: false, reason: "EXPIRED_OR_FUTURE" };
    }
    const normPerms = maskToPermissions(cert.perm_mask, { kind: cert.kind });
    if (Array.isArray(cert.permissions)) {
      const provided = [...cert.permissions].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (JSON.stringify(provided) !== JSON.stringify(normPerms)) {
        return { ok: false, reason: "PERMISSIONS_MASK_MISMATCH" };
      }
    }
    if (requiredPerm && !normPerms.includes(requiredPerm)) {
      return { ok: false, reason: "DELEGATION_PERMISSION_DENIED" };
    }
    const normScope = normalizeScopeNodes(cert.scope_nodes);
    if (targetNodeId && !normScope.includes("*") && !normScope.includes(targetNodeId)) {
      return { ok: false, reason: "SCOPE_NODE_DENIED" };
    }

    const core52 = buildOperatorCore52({
      kindCode,
      delegationIdRaw8: parseDelegationIdRaw8(cert.delegation_id),
      delegateePkRaw32: assertHexBytes(cert.delegatee_pk, 32, "delegatee_pk"),
      permMask: cert.perm_mask,
      issuedAtSec: cert.issued_at_sec,
      expSec: cert.exp_sec,
    });
    const signMsg = buildDelegationSignMsg(rootPkRaw, core52, normScope);
    const sig64 = assertHexBytes(cert.root_sig_hex, 64, "root_sig_hex");
    if (!ed25519Verify(rootPkRaw, signMsg, sig64)) {
      return { ok: false, reason: "INVALID_SIGNATURE" };
    }
    return { ok: true, permissions: normPerms, scope_nodes: normScope };
  } catch (err) {
    return { ok: false, reason: err?.code || "VERIFY_ERROR", detail: err?.message };
  }
}

// ---- Compact Binary Array Access Pass `catlink://a1#` ----

export function encodeArrayAccessPassA1({
  domainRootPkHex = null,
  signerSeed,
  operatorCert = null,
  passIdRaw16 = null,
  issuedAtSec,
  expSec,
  maxUses = 1,
  quotaMb = 0,
  allowFullTenant = true,
  allowRemoteRelay = false,
  boundUid = null,
  label = "",
  domainName = "",
  bootstrapNodes,
}) {
  const sigSeed = assertExactBytes(signerSeed, 32, "signer_seed");
  const signedByOp = Boolean(operatorCert);
  let rootPkRaw;
  let opCompact116 = null;
  if (signedByOp) {
    rootPkRaw = assertHexBytes(String(operatorCert.delegator_root_pk).toLowerCase(), 32, "operatorCert.delegator_root_pk");
    const signerPkHex = ed25519PublicFromSeed(sigSeed).toString("hex");
    if (signerPkHex !== String(operatorCert.delegatee_pk).toLowerCase()) {
      throw createRelayError("DOMAIN_FIELD_INVALID", "signerSeed does not match operatorCert.delegatee_pk");
    }
    const ver = verifyDelegationCert(operatorCert, rootPkRaw.toString("hex"), { requiredPerm: "issue_pass" });
    if (!ver.ok) throw createRelayError("DELEGATION_PERMISSION_DENIED", `Invalid operatorCert: ${ver.reason}`);
    opCompact116 = encodeOperatorCompact116(operatorCert);
  } else {
    rootPkRaw = ed25519PublicFromSeed(sigSeed);
    if (domainRootPkHex && rootPkRaw.toString("hex") !== String(domainRootPkHex).toLowerCase()) {
      throw createRelayError("DOMAIN_FIELD_INVALID", "signerSeed does not match domainRootPkHex");
    }
  }

  const passIdRaw = passIdRaw16 ? assertExactBytes(passIdRaw16, 16, "pass_id_raw16") : crypto.randomBytes(16);
  const ttl = Number(expSec) - Number(issuedAtSec);
  if (!Number.isInteger(issuedAtSec) || !Number.isInteger(expSec) || issuedAtSec <= 0 || ttl <= 0) {
    throw createRelayError("A1_INVALID", "exp_sec must be strictly greater than issued_at_sec");
  }
  const hasBoundUid = Boolean(boundUid);
  if (hasBoundUid) {
    if (!UID_RE.test(boundUid)) throw createRelayError("A1_INVALID", `Invalid bound_uid: ${boundUid}`);
    if (ttl > A1_BOUND_MAX_TTL_SEC) throw createRelayError("A1_INVALID", "Bound pass TTL exceeds 365 days");
  } else if (ttl > A1_OPEN_MAX_TTL_SEC) {
    throw createRelayError("A1_INVALID", "Unbound open pass TTL exceeds 24 hours");
  }
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 65535) {
    throw createRelayError("A1_INVALID", `max_uses must be 1..65535, got ${maxUses}`);
  }
  if (!Number.isInteger(quotaMb) || (quotaMb !== 0 && (quotaMb < 32 || quotaMb > 8192))) {
    throw createRelayError("A1_INVALID", `quota_mb must be 0 or 32..8192, got ${quotaMb}`);
  }

  const labelBuf = label ? Buffer.from(String(label).trim(), "utf8") : Buffer.alloc(0);
  if (labelBuf.length > 64) throw createRelayError("A1_INVALID", "label exceeds 64 UTF-8 bytes");
  const domainNameBuf = domainName ? Buffer.from(String(domainName).trim(), "utf8") : Buffer.alloc(0);
  if (domainNameBuf.length > 64) throw createRelayError("A1_INVALID", "domain_name exceeds 64 UTF-8 bytes");

  let flags = 0;
  if (hasBoundUid) flags |= A1_FLAGS.HAS_BOUND_UID;
  if (allowFullTenant) flags |= A1_FLAGS.ALLOW_FULL_TENANT;
  if (allowRemoteRelay) flags |= A1_FLAGS.ALLOW_REMOTE_RELAY;
  if (labelBuf.length > 0) flags |= A1_FLAGS.HAS_LABEL;
  if (signedByOp) flags |= A1_FLAGS.SIGNED_BY_OPERATOR;
  if (domainNameBuf.length > 0) flags |= A1_FLAGS.HAS_DOMAIN_NAME;

  const header = Buffer.alloc(2 + 32 + 16 + 4 + 4 + 2 + 4);
  let p = 0;
  header[p++] = 1; // v = 1
  header[p++] = flags;
  rootPkRaw.copy(header, p); p += 32;
  passIdRaw.copy(header, p); p += 16;
  header.writeUInt32BE(issuedAtSec >>> 0, p); p += 4;
  header.writeUInt32BE(expSec >>> 0, p); p += 4;
  header.writeUInt16BE(maxUses, p); p += 2;
  header.writeUInt32BE(quotaMb >>> 0, p); p += 4;

  const chunks = [header];
  if (hasBoundUid) {
    const uidBuf = Buffer.from(boundUid, "utf8");
    chunks.push(Buffer.from([uidBuf.length]), uidBuf);
  }
  if (labelBuf.length > 0) {
    chunks.push(Buffer.from([labelBuf.length]), labelBuf);
  }
  if (domainNameBuf.length > 0) {
    chunks.push(Buffer.from([domainNameBuf.length]), domainNameBuf);
  }
  if (opCompact116) {
    chunks.push(opCompact116);
  }
  chunks.push(encodeRelaysBinV3(bootstrapNodes));

  const bodyBeforeSig = Buffer.concat(chunks);
  const sigMsg = Buffer.concat([Buffer.from("CAT-ARRAY-PASS-V3|", "utf8"), bodyBeforeSig]);
  const passSig64 = ed25519Sign(sigSeed, sigMsg);
  const fullBytes = Buffer.concat([bodyBeforeSig, passSig64]);
  const b64 = fullBytes.toString("base64url");
  return {
    uri: `catlink://a1#${b64}`,
    b64,
    pass_id: `ap_${passIdRaw.toString("hex")}`,
    domain_id: deriveDomainId(rootPkRaw),
    domain_safety_code: deriveDomainSafetyCode(rootPkRaw),
    pass_sig_hex: passSig64.toString("hex"),
    byte_length: fullBytes.length,
    char_length: `catlink://a1#${b64}`.length,
  };
}

export function decodeArrayAccessPassA1(uriOrB64) {
  const rawStr = String(uriOrB64 ?? "").trim();
  const b64 = rawStr.startsWith("catlink://a1#") ? rawStr.slice("catlink://a1#".length) : rawStr;
  const buf = decodeStrictBase64Url(b64, "catlink://a1#");
  if (buf.length < 2 + 32 + 16 + 14 + 1 + 64) {
    throw createRelayError("A1_INVALID", "Array access pass truncated");
  }
  const bodyEnd = buf.length - 64;
  const body = buf.subarray(0, bodyEnd);
  const passSig64 = buf.subarray(bodyEnd);

  let pos = 0;
  const need = (n) => {
    if (pos + n > body.length) throw createRelayError("A1_INVALID", "Array access pass truncated");
  };
  const v = body[pos++];
  if (v !== 1) throw createRelayError("A1_INVALID", `Unsupported a1# version ${v}`);
  const flags = body[pos++];
  if ((flags & A1_FLAGS.RESERVED_MASK) !== 0) {
    throw createRelayError("UNSUPPORTED_A1_FLAGS", `Unsupported reserved a1# flags: 0x${flags.toString(16)}`);
  }

  need(32 + 16 + 14);
  const rootPkRaw = body.subarray(pos, pos + 32); pos += 32;
  const rootPkHex = rootPkRaw.toString("hex");
  const passIdRaw = body.subarray(pos, pos + 16); pos += 16;
  const issuedAtSec = body.readUInt32BE(pos); pos += 4;
  const expSec = body.readUInt32BE(pos); pos += 4;
  const maxUses = body.readUInt16BE(pos); pos += 2;
  const quotaMb = body.readUInt32BE(pos); pos += 4;

  if (issuedAtSec <= 0 || expSec <= issuedAtSec) {
    throw createRelayError("A1_INVALID", "Invalid a1# issued_at_sec/exp_sec");
  }
  if (maxUses < 1) throw createRelayError("A1_INVALID", "a1# max_uses must be >= 1");
  if (quotaMb !== 0 && (quotaMb < 32 || quotaMb > 8192)) {
    throw createRelayError("A1_INVALID", `a1# quota_mb out of range: ${quotaMb}`);
  }

  let boundUid = null;
  if ((flags & A1_FLAGS.HAS_BOUND_UID) !== 0) {
    need(1);
    const uidLen = body[pos++];
    if (uidLen !== 22) throw createRelayError("A1_INVALID", `a1# bound_uid length must be 22, got ${uidLen}`);
    need(uidLen);
    boundUid = body.subarray(pos, pos + uidLen).toString("utf8");
    pos += uidLen;
    if (!UID_RE.test(boundUid)) throw createRelayError("A1_INVALID", `Invalid a1# bound_uid: ${boundUid}`);
  }
  const ttl = expSec - issuedAtSec;
  if (boundUid) {
    if (ttl > A1_BOUND_MAX_TTL_SEC) throw createRelayError("A1_INVALID", "Bound a1# TTL exceeds 365 days");
  } else if (ttl > A1_OPEN_MAX_TTL_SEC) {
    throw createRelayError("A1_INVALID", "Unbound open a1# TTL exceeds 24 hours");
  }

  let label = "";
  if ((flags & A1_FLAGS.HAS_LABEL) !== 0) {
    need(1);
    const labelLen = body[pos++];
    if (labelLen < 1 || labelLen > 64) throw createRelayError("A1_INVALID", `Invalid a1# label_len ${labelLen}`);
    need(labelLen);
    label = body.subarray(pos, pos + labelLen).toString("utf8");
    pos += labelLen;
  }

  let domainName = "";
  if ((flags & A1_FLAGS.HAS_DOMAIN_NAME) !== 0) {
    need(1);
    const nameLen = body[pos++];
    if (nameLen < 1 || nameLen > 64) throw createRelayError("A1_INVALID", `Invalid a1# domain_name len ${nameLen}`);
    need(nameLen);
    domainName = body.subarray(pos, pos + nameLen).toString("utf8");
    pos += nameLen;
  }

  let operatorCert = null;
  if ((flags & A1_FLAGS.SIGNED_BY_OPERATOR) !== 0) {
    need(OPERATOR_COMPACT_BYTES);
    operatorCert = decodeOperatorCompact116(body.subarray(pos, pos + OPERATOR_COMPACT_BYTES), rootPkHex);
    pos += OPERATOR_COMPACT_BYTES;
  }

  const { relays, nextOffset } = decodeRelaysBinV3(body, pos);
  if (nextOffset !== body.length) {
    throw createRelayError("A1_INVALID", `Trailing bytes in a1# payload (${body.length - nextOffset} bytes)`);
  }

  // Verify cryptographic signature chain immediately on decode
  const sigMsg = Buffer.concat([Buffer.from("CAT-ARRAY-PASS-V3|", "utf8"), body]);
  let sigValid = false;
  if (operatorCert) {
    const opVer = verifyDelegationCert(operatorCert, rootPkHex, { requiredPerm: "issue_pass" });
    if (
      opVer.ok &&
      operatorCert.issued_at_sec <= issuedAtSec &&
      issuedAtSec <= operatorCert.exp_sec
    ) {
      const opPkRaw = Buffer.from(operatorCert.delegatee_pk, "hex");
      sigValid = ed25519Verify(opPkRaw, sigMsg, passSig64);
    }
  } else {
    sigValid = ed25519Verify(rootPkRaw, sigMsg, passSig64);
  }
  if (!sigValid) {
    throw createRelayError("A1_INVALID", "Array access pass cryptographic signature verification failed");
  }

  const allowFullTenant = (flags & A1_FLAGS.ALLOW_FULL_TENANT) !== 0;
  return {
    v: 1,
    flags,
    domain_id: deriveDomainId(rootPkRaw),
    domain_root_pk: rootPkHex,
    domain_safety_code: deriveDomainSafetyCode(rootPkRaw),
    pass_id: `ap_${passIdRaw.toString("hex")}`,
    issued_at_sec: issuedAtSec,
    exp_sec: expSec,
    max_uses: maxUses,
    quota_mb: quotaMb,
    scope: allowFullTenant ? "full_tenant" : "chat_only",
    allow_full_tenant: allowFullTenant,
    allow_remote_relay: (flags & A1_FLAGS.ALLOW_REMOTE_RELAY) !== 0,
    bound_uid: boundUid,
    label,
    domain_name: domainName,
    signed_by_operator: Boolean(operatorCert),
    operator_cert: operatorCert,
    bootstrap_nodes: relays,
    pass_sig_hex: passSig64.toString("hex"),
  };
}

// ---- DomainTopology Sign / Verify / Tie-Breaker ----

export function signDomainTopology(domainRootSeed, topoWithoutSig) {
  const rootSeed = assertExactBytes(domainRootSeed, 32, "domain_root_seed");
  const rootPkHex = ed25519PublicFromSeed(rootSeed).toString("hex");
  const payload = {
    ...omitKey(topoWithoutSig, "root_sig_hex"),
    v: 1,
    domain_root_pk: rootPkHex,
    domain_id: deriveDomainId(rootPkHex),
  };
  const canonical = canonicalJsonBytes(payload);
  const sig = ed25519Sign(rootSeed, Buffer.concat([Buffer.from("CAT-DOMAIN-TOPO-V3|", "utf8"), canonical]));
  return { ...payload, root_sig_hex: sig.toString("hex") };
}

export function verifyDomainTopology(topo, expectedDomainRootPkHex = null) {
  try {
    if (!topo || topo.v !== 1 || !HEX_64_RE.test(topo.domain_root_pk || "")) return false;
    if (expectedDomainRootPkHex && topo.domain_root_pk !== String(expectedDomainRootPkHex).toLowerCase()) return false;
    if (topo.domain_id !== deriveDomainId(topo.domain_root_pk)) return false;
    const sig = assertHexBytes(topo.root_sig_hex, 64, "root_sig_hex");
    const canonical = canonicalJsonBytes(omitKey(topo, "root_sig_hex"));
    return ed25519Verify(
      Buffer.from(topo.domain_root_pk, "hex"),
      Buffer.concat([Buffer.from("CAT-DOMAIN-TOPO-V3|", "utf8"), canonical]),
      sig
    );
  } catch {
    return false;
  }
}

/**
 * Deterministic ordering for DomainTopology convergence:
 * returns >0 if incoming supersedes current, 0 if identical, <0 if stale.
 */
export function compareDomainTopologyVersion(incoming, current) {
  if (!current) return 1;
  const eIn = Number(incoming.epoch);
  const eCur = Number(current.epoch);
  if (eIn !== eCur) return eIn > eCur ? 1 : -1;
  const tIn = Number(incoming.updated_at_ms);
  const tCur = Number(current.updated_at_ms);
  if (tIn !== tCur) return tIn > tCur ? 1 : -1;
  const hIn = sha256Hex(canonicalJsonBytes(omitKey(incoming, "root_sig_hex")));
  const hCur = sha256Hex(canonicalJsonBytes(omitKey(current, "root_sig_hex")));
  return hIn > hCur ? 1 : hIn < hCur ? -1 : 0;
}

// ---- TenantGrantCert & TenantKickNotice ----

export function signTenantGrantCert(nodeEd25519Seed, grantWithoutSig) {
  const seed = assertExactBytes(nodeEd25519Seed, 32, "node_ed25519_seed");
  const nodePkHex = ed25519PublicFromSeed(seed).toString("hex");
  const payload = {
    ...omitKey(grantWithoutSig, "issuer_sig_hex"),
    v: 1,
    issuer_node_pk: nodePkHex,
  };
  const canonical = canonicalJsonBytes(payload);
  const sig = ed25519Sign(seed, Buffer.concat([Buffer.from("CAT-TENANT-GRANT-V3|", "utf8"), canonical]));
  return { ...payload, issuer_sig_hex: sig.toString("hex") };
}

export function verifyTenantGrantCert(grant, allowedNodePks = null) {
  try {
    if (!grant || grant.v !== 1 || !HEX_64_RE.test(grant.issuer_node_pk || "")) return false;
    if (allowedNodePks && !allowedNodePks.includes(grant.issuer_node_pk)) return false;
    const sig = assertHexBytes(grant.issuer_sig_hex, 64, "issuer_sig_hex");
    const canonical = canonicalJsonBytes(omitKey(grant, "issuer_sig_hex"));
    return ed25519Verify(
      Buffer.from(grant.issuer_node_pk, "hex"),
      Buffer.concat([Buffer.from("CAT-TENANT-GRANT-V3|", "utf8"), canonical]),
      sig
    );
  } catch {
    return false;
  }
}

export function signTenantKickNotice(signerSeed, noticeWithoutSig) {
  const seed = assertExactBytes(signerSeed, 32, "signer_seed");
  const signerPkHex = ed25519PublicFromSeed(seed).toString("hex");
  const payload = {
    ...omitKey(noticeWithoutSig, "sig_hex"),
    v: 1,
    signer_pk: signerPkHex,
  };
  const canonical = canonicalJsonBytes(payload);
  const sig = ed25519Sign(seed, Buffer.concat([Buffer.from("CAT-TENANT-KICK-V3|", "utf8"), canonical]));
  return { ...payload, sig_hex: sig.toString("hex") };
}

export function verifyTenantKickNotice(notice, domainRootPkHex, { nowSec = null, revokedDelegations = null } = {}) {
  try {
    if (!notice || notice.v !== 1 || !HEX_64_RE.test(notice.signer_pk || "")) return false;
    const rootPk = String(domainRootPkHex).toLowerCase();
    if (notice.domain_id !== deriveDomainId(rootPk)) return false;
    if (notice.signer_pk !== rootPk) {
      if (!notice.delegation_cert || notice.delegation_cert.delegatee_pk !== notice.signer_pk) return false;
      if (Array.isArray(revokedDelegations) && revokedDelegations.includes(notice.delegation_cert.delegation_id)) {
        return false;
      }
      const dVer = verifyDelegationCert(notice.delegation_cert, rootPk, { nowSec, requiredPerm: "kick_tenant" });
      if (!dVer.ok) return false;
    }
    const sig = assertHexBytes(notice.sig_hex, 64, "sig_hex");
    const canonical = canonicalJsonBytes(omitKey(notice, "sig_hex"));
    return ed25519Verify(
      Buffer.from(notice.signer_pk, "hex"),
      Buffer.concat([Buffer.from("CAT-TENANT-KICK-V3|", "utf8"), canonical]),
      sig
    );
  } catch {
    return false;
  }
}

// ---- v3 Zero-Knowledge Multi-Tenant E2EE & Sealed Webhook ----

export function deriveTenantRootKey(accountMasterSeed32) {
  const seed = assertExactBytes(accountMasterSeed32, 32, "account_master_seed");
  return hkdfSha256(seed, "CATLINK-ID-SALT-V2", "CATLINK-TENANT-ROOT-V3", 32);
}

export function deriveLanAuthKeyV3(accountMasterSeed32, uid) {
  assertNoPipeOrNull(uid, "uid");
  const rootKey = deriveTenantRootKey(accountMasterSeed32);
  return hkdfSha256(rootKey, "CAT-LAN-SALT-V3", `CAT-LAN-AUTH-V3|${uid}`, 32);
}

export function buildTenantEnvelopeV3Aad({
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  fromPeer,
  originKind,
  compression,
  createdAtMs,
  msgSaltHex,
}) {
  const parts = [
    "CAT-TENANT-ENV-V3",
    "v3_tenant_aead",
    assertNoPipeOrNull(domainId, "domain_id"),
    assertNoPipeOrNull(tenantUid, "tenant_uid"),
    assertNoPipeOrNull(targetEntity, "target_entity"),
    assertNoPipeOrNull(msgId, "msg_id"),
    assertNoPipeOrNull(fromPeer, "from_peer"),
    assertNoPipeOrNull(originKind, "origin_kind"),
    assertNoPipeOrNull(compression, "compression"),
    String(Math.floor(Number(createdAtMs))),
    assertNoPipeOrNull(msgSaltHex, "msg_salt_hex"),
  ];
  return Buffer.from(parts.join("|"), "utf8");
}

export function buildTenantEnvelopeV3SignDigest(aadBuf, nonce12, ciphertextRaw) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(aadBuf.length, 0);
  return sha256Bytes(
    Buffer.concat([
      Buffer.from("CAT-TENANT-SIG-V3|", "utf8"),
      lenBuf,
      aadBuf,
      assertExactBytes(nonce12, 12, "nonce12"),
      ciphertextRaw,
    ])
  );
}

export function encryptTenantEnvelopeV3({
  accountMasterSeed,
  deviceEd25519Seed,
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  fromPeer,
  originKind,
  compression = "none",
  createdAtMs,
  plaintextBytes,
  msgSaltHex = null,
  nonceHex = null,
}) {
  const saltRaw = msgSaltHex ? assertHexBytes(msgSaltHex, 16, "msg_salt_hex") : crypto.randomBytes(16);
  const nonce12 = nonceHex ? assertHexBytes(nonceHex, 12, "nonce_hex") : crypto.randomBytes(12);
  const saltHex = saltRaw.toString("hex");
  const nHex = nonce12.toString("hex");

  assertNoPipeOrNull(domainId, "domain_id");
  assertNoPipeOrNull(tenantUid, "tenant_uid");
  assertNoPipeOrNull(targetEntity, "target_entity");
  assertNoPipeOrNull(msgId, "msg_id");

  const tenantRootKey = deriveTenantRootKey(accountMasterSeed);
  const msgKey = hkdfSha256(
    tenantRootKey,
    saltRaw,
    `CAT-TENANT-AEAD-V3|${domainId}|${tenantUid}|${targetEntity}|${msgId}`,
    32
  );
  const aad = buildTenantEnvelopeV3Aad({
    domainId,
    tenantUid,
    targetEntity,
    msgId,
    fromPeer,
    originKind,
    compression,
    createdAtMs,
    msgSaltHex: saltHex,
  });
  const pt = Buffer.isBuffer(plaintextBytes) ? plaintextBytes : Buffer.from(plaintextBytes, "utf8");
  const ctRaw = chacha20Poly1305Encrypt(msgKey, nonce12, pt, aad);
  const plainSha256 = sha256Hex(Buffer.concat([nonce12, ctRaw]));
  const sigDigest = buildTenantEnvelopeV3SignDigest(aad, nonce12, ctRaw);
  const senderSigHex = ed25519Sign(deviceEd25519Seed, sigDigest).toString("hex");

  return {
    enc_scheme: "v3_tenant_aead",
    msg_salt_hex: saltHex,
    nonce_hex: nHex,
    ciphertext_b64: ctRaw.toString("base64"),
    plain_sha256: plainSha256,
    sender_sig_hex: senderSigHex,
  };
}

export function decryptTenantEnvelopeV3({
  accountMasterSeed,
  senderDeviceEd25519PkHex,
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  fromPeer,
  originKind,
  compression = "none",
  createdAtMs,
  msgSaltHex,
  nonceHex,
  ciphertextB64,
  plainSha256,
  senderSigHex,
}) {
  const saltRaw = assertHexBytes(msgSaltHex, 16, "msg_salt_hex");
  const nonce12 = assertHexBytes(nonceHex, 12, "nonce_hex");
  const ctRaw = Buffer.from(String(ciphertextB64 || ""), "base64");
  const normPlainSha = typeof plainSha256 === "string" ? plainSha256.trim().toLowerCase() : "";
  if (!HEX_64_RE.test(normPlainSha)) {
    throw createRelayError("AEAD_AUTH_FAILED", "Missing or invalid plain_sha256 on v3_tenant_aead envelope");
  }
  const expectedSha = sha256Hex(Buffer.concat([nonce12, ctRaw]));
  if (!timingSafeEqualHex(expectedSha, normPlainSha)) {
    throw createRelayError("AEAD_AUTH_FAILED", "plain_sha256 mismatch on v3_tenant_aead envelope");
  }
  const aad = buildTenantEnvelopeV3Aad({
    domainId,
    tenantUid,
    targetEntity,
    msgId,
    fromPeer,
    originKind,
    compression,
    createdAtMs,
    msgSaltHex,
  });
  const sigDigest = buildTenantEnvelopeV3SignDigest(aad, nonce12, ctRaw);
  const senderPkRaw = assertHexBytes(senderDeviceEd25519PkHex, 32, "sender_device_ed25519_pk");
  const sig64 = assertHexBytes(senderSigHex, 64, "sender_sig_hex");
  if (!ed25519Verify(senderPkRaw, sigDigest, sig64)) {
    throw createRelayError("SIGNATURE_INVALID", "v3_tenant_aead sender_sig_hex verification failed");
  }
  const tenantRootKey = deriveTenantRootKey(accountMasterSeed);
  const msgKey = hkdfSha256(
    tenantRootKey,
    saltRaw,
    `CAT-TENANT-AEAD-V3|${domainId}|${tenantUid}|${targetEntity}|${msgId}`,
    32
  );
  try {
    return chacha20Poly1305Decrypt(msgKey, nonce12, ctRaw, aad);
  } finally {
    tenantRootKey.fill(0);
    msgKey.fill(0);
  }
}

export function buildWebhookSealedV3Aad({
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  ephX25519PkHex,
  createdAtMs,
  msgSaltHex,
}) {
  return Buffer.from(
    [
      "CAT-WEBHOOK-ENV-V3",
      "v3_webhook_sealed",
      assertNoPipeOrNull(domainId, "domain_id"),
      assertNoPipeOrNull(tenantUid, "tenant_uid"),
      assertNoPipeOrNull(targetEntity, "target_entity"),
      assertNoPipeOrNull(msgId, "msg_id"),
      assertNoPipeOrNull(ephX25519PkHex, "eph_x25519_pk"),
      String(Math.floor(Number(createdAtMs))),
      assertNoPipeOrNull(msgSaltHex, "msg_salt_hex"),
    ].join("|"),
    "utf8"
  );
}

export function sealWebhookEnvelopeV3({
  recipientAccountX25519PkHex,
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  createdAtMs,
  plaintextBytes,
  ephX25519SkRaw = null,
  msgSaltHex = null,
  nonceHex = null,
}) {
  const acctPkRaw = assertHexBytes(String(recipientAccountX25519PkHex).toLowerCase(), 32, "account_x25519_pk");
  const ephSk = ephX25519SkRaw ? assertExactBytes(ephX25519SkRaw, 32, "eph_x25519_sk") : crypto.randomBytes(32);
  const ephPkRaw = x25519PublicFromPrivate(ephSk);
  const ephPkHex = ephPkRaw.toString("hex");
  const saltRaw = msgSaltHex ? assertHexBytes(msgSaltHex, 16, "msg_salt_hex") : crypto.randomBytes(16);
  const nonce12 = nonceHex ? assertHexBytes(nonceHex, 12, "nonce_hex") : crypto.randomBytes(12);
  const saltHex = saltRaw.toString("hex");

  const shared = x25519SharedSecret(ephSk, acctPkRaw);
  const sealSalt = Buffer.concat([saltRaw, ephPkRaw, acctPkRaw]);
  const sealKey = hkdfSha256(
    shared,
    sealSalt,
    `CAT-WEBHOOK-SEAL-V3|${assertNoPipeOrNull(domainId, "domain_id")}|${assertNoPipeOrNull(tenantUid, "tenant_uid")}|${assertNoPipeOrNull(targetEntity, "target_entity")}|${assertNoPipeOrNull(msgId, "msg_id")}`,
    32
  );
  const aad = buildWebhookSealedV3Aad({
    domainId,
    tenantUid,
    targetEntity,
    msgId,
    ephX25519PkHex: ephPkHex,
    createdAtMs,
    msgSaltHex: saltHex,
  });
  const pt = Buffer.isBuffer(plaintextBytes) ? plaintextBytes : Buffer.from(plaintextBytes, "utf8");
  const ctRaw = chacha20Poly1305Encrypt(sealKey, nonce12, pt, aad);
  return {
    enc_scheme: "v3_webhook_sealed",
    eph_x25519_pk: ephPkHex,
    msg_salt_hex: saltHex,
    nonce_hex: nonce12.toString("hex"),
    ciphertext_b64: ctRaw.toString("base64"),
    plain_sha256: sha256Hex(Buffer.concat([nonce12, ctRaw])),
  };
}

export function unsealWebhookEnvelopeV3({
  recipientAccountX25519SkRaw,
  domainId,
  tenantUid,
  targetEntity,
  msgId,
  ephX25519PkHex,
  createdAtMs,
  msgSaltHex,
  nonceHex,
  ciphertextB64,
  plainSha256,
}) {
  const acctSk = assertExactBytes(recipientAccountX25519SkRaw, 32, "account_x25519_sk");
  const acctPkRaw = x25519PublicFromPrivate(acctSk);
  const ephPkRaw = assertHexBytes(String(ephX25519PkHex).toLowerCase(), 32, "eph_x25519_pk");
  const saltRaw = assertHexBytes(msgSaltHex, 16, "msg_salt_hex");
  const nonce12 = assertHexBytes(nonceHex, 12, "nonce_hex");
  const ctRaw = Buffer.from(String(ciphertextB64 || ""), "base64");
  const normPlainSha = typeof plainSha256 === "string" ? plainSha256.trim().toLowerCase() : "";
  if (!HEX_64_RE.test(normPlainSha)) {
    throw createRelayError("AEAD_AUTH_FAILED", "Missing or invalid plain_sha256 on v3_webhook_sealed envelope");
  }
  if (!timingSafeEqualHex(sha256Hex(Buffer.concat([nonce12, ctRaw])), normPlainSha)) {
    throw createRelayError("AEAD_AUTH_FAILED", "plain_sha256 mismatch on v3_webhook_sealed envelope");
  }
  const shared = x25519SharedSecret(acctSk, ephPkRaw);
  const sealSalt = Buffer.concat([saltRaw, ephPkRaw, acctPkRaw]);
  const sealKey = hkdfSha256(
    shared,
    sealSalt,
    `CAT-WEBHOOK-SEAL-V3|${assertNoPipeOrNull(domainId, "domain_id")}|${assertNoPipeOrNull(tenantUid, "tenant_uid")}|${assertNoPipeOrNull(targetEntity, "target_entity")}|${assertNoPipeOrNull(msgId, "msg_id")}`,
    32
  );
  const aad = buildWebhookSealedV3Aad({
    domainId,
    tenantUid,
    targetEntity,
    msgId,
    ephX25519PkHex: ephPkRaw.toString("hex"),
    createdAtMs,
    msgSaltHex,
  });
  try {
    return chacha20Poly1305Decrypt(sealKey, nonce12, ctRaw, aad);
  } finally {
    shared.fill(0);
    sealKey.fill(0);
  }
}

// ---- CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3 ----

export function buildAuthV3SignPayload({
  challenge,
  nodeId,
  certSha256,
  domainId,
  uid,
  deviceId,
  authMode,
  passOrGrantId = "",
  enrollTokenSha256 = "",
  timestampMs,
}) {
  const certNorm = String(certSha256 || "").toLowerCase();
  if (!HEX_64_RE.test(certNorm)) {
    throw createRelayError("DOMAIN_FIELD_INVALID", "cert_sha256 must be 64-char lowercase hex");
  }
  return Buffer.from(
    [
      "CAT-AUTH-V3",
      assertNoPipeOrNull(challenge, "challenge"),
      assertNoPipeOrNull(nodeId, "node_id"),
      certNorm,
      assertNoPipeOrNull(domainId, "domain_id"),
      assertNoPipeOrNull(uid, "uid"),
      assertNoPipeOrNull(deviceId, "device_id"),
      assertNoPipeOrNull(authMode, "auth_mode"),
      assertNoPipeOrNull(passOrGrantId, "pass_or_grant_id"),
      assertNoPipeOrNull(enrollTokenSha256, "enroll_token_sha256"),
      String(Math.floor(Number(timestampMs))),
    ].join("|"),
    "utf8"
  );
}

export function signAuthV3(deviceEd25519Seed, params) {
  return ed25519Sign(deviceEd25519Seed, buildAuthV3SignPayload(params)).toString("hex");
}

export function verifyAuthV3(deviceEd25519PkHex, params, sigHex) {
  try {
    return ed25519Verify(
      assertHexBytes(deviceEd25519PkHex, 32, "device_ed25519_pk"),
      buildAuthV3SignPayload(params),
      assertHexBytes(sigHex, 64, "device_sig_hex")
    );
  } catch {
    return false;
  }
}

export function buildDomainControlSignPayload({
  domainId,
  targetNodeId,
  action,
  nonceHex,
  timestampMs,
  paramsWithoutAuthSig,
}) {
  const target = assertNoPipeOrNull(targetNodeId, "target_node_id");
  if (!target || target === "*") {
    throw createRelayError("DOMAIN_FIELD_INVALID", "target_node_id must be a concrete node_id (never '*')");
  }
  if (!HEX_32_RE.test(String(nonceHex || ""))) {
    throw createRelayError("DOMAIN_FIELD_INVALID", "nonce_hex must be 32-char lowercase hex (16 bytes)");
  }
  const prefix = Buffer.from(
    [
      "CAT-DOMAIN-CTL-V3",
      assertNoPipeOrNull(domainId, "domain_id"),
      target,
      assertNoPipeOrNull(action, "action"),
      nonceHex,
      String(Math.floor(Number(timestampMs))),
      "",
    ].join("|"),
    "utf8"
  );
  return Buffer.concat([prefix, canonicalJsonBytes(omitKey(paramsWithoutAuthSig || {}, "auth_sig"))]);
}

export function signDomainControl(signerSeed, { domainId, targetNodeId, action, nonceHex = null, timestampMs, params, delegationCert = null }) {
  const seed = assertExactBytes(signerSeed, 32, "signer_seed");
  const signerPkHex = ed25519PublicFromSeed(seed).toString("hex");
  const nHex = nonceHex || crypto.randomBytes(16).toString("hex");
  const msg = buildDomainControlSignPayload({
    domainId,
    targetNodeId,
    action,
    nonceHex: nHex,
    timestampMs,
    paramsWithoutAuthSig: params,
  });
  const sigHex = ed25519Sign(seed, msg).toString("hex");
  return {
    ...omitKey(params, "auth_sig"),
    auth_sig: {
      signer_pk: signerPkHex,
      ...(delegationCert ? { delegation_cert: delegationCert } : {}),
      target_node_id: targetNodeId,
      nonce_hex: nHex,
      timestamp_ms: Math.floor(Number(timestampMs)),
      sig_hex: sigHex,
    },
  };
}

export function verifyDomainControl(domainId, expectedTargetNodeId, action, paramsWithAuthSig) {
  try {
    const authSig = paramsWithAuthSig?.auth_sig;
    if (!authSig || authSig.target_node_id !== expectedTargetNodeId) return false;
    const msg = buildDomainControlSignPayload({
      domainId,
      targetNodeId: authSig.target_node_id,
      action,
      nonceHex: authSig.nonce_hex,
      timestampMs: authSig.timestamp_ms,
      paramsWithoutAuthSig: paramsWithAuthSig,
    });
    return ed25519Verify(
      assertHexBytes(authSig.signer_pk, 32, "signer_pk"),
      msg,
      assertHexBytes(authSig.sig_hex, 64, "sig_hex")
    );
  } catch {
    return false;
  }
}

// ---- Secretless Tenant Pairing QR `catlink://p2#` (v: 3) ----

export function encodePairingQrV3({ domainId, uid, authToken, ownerEntity = "P_owner", sni = DEFAULT_RELAY_SNI, lanEndpoints = [], cloudNodes = [], bridgePeerId = "" }) {
  const obj = {
    v: 3,
    d: domainId,
    u: uid,
    t: authToken,
    o: ownerEntity,
    n: sni,
    l: lanEndpoints.map((e) => [e.host, Number(e.port), String(e.cert_sha256).toLowerCase()]),
    c: cloudNodes.map((n) => [n.node_id, n.host, Number(n.port), String(n.cert_sha256).toLowerCase()]),
    ...(bridgePeerId ? { b: bridgePeerId } : {}),
  };
  return `catlink://p2#${Buffer.from(canonicalJsonString(obj), "utf8").toString("base64url")}`;
}

export function decodePairingQrV3(uri) {
  const s = String(uri || "").trim();
  if (!s.startsWith("catlink://p2#")) throw createRelayError("PAIRING_QR_INVALID", "Missing catlink://p2# prefix");
  const raw = decodeStrictBase64Url(s.slice("catlink://p2#".length), "catlink://p2#");
  const obj = JSON.parse(raw.toString("utf8"));
  if (obj?.v !== 3 || typeof obj.s !== "undefined") {
    throw createRelayError("PAIRING_QR_INVALID", "Expected secretless v:3 pairing payload without cluster_secret");
  }
  return obj;
}
