import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createRelayError } from "../protocol.mjs";
import { ed25519PublicFromSeed } from "../social/identity-crypto.mjs";
import {
  compareDomainTopologyVersion,
  deriveDomainId,
  deriveDomainSafetyCode,
  verifyDomainTopology,
} from "./domain-crypto.mjs";

// Static PowerShell DPAPI wrappers reading base64 exclusively from stdin (never argv / Event 4688/4104).
const STATIC_DPAPI_PROTECT_PS =
  "Add-Type -AssemblyName System.Security;" +
  "$raw=[Console]::In.ReadToEnd().Trim();" +
  "$b=[Convert]::FromBase64String($raw);" +
  "$e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "[Console]::Write([Convert]::ToBase64String($e))";

const STATIC_DPAPI_UNPROTECT_PS =
  "Add-Type -AssemblyName System.Security;" +
  "$raw=[Console]::In.ReadToEnd().Trim();" +
  "$e=[Convert]::FromBase64String($raw);" +
  "$b=[System.Security.Cryptography.ProtectedData]::Unprotect($e,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "[Console]::Write([Convert]::ToBase64String($b))";

function deriveMachineWrapKey(secretSalt = "") {
  let username = "";
  try {
    username = os.userInfo().username || "";
  } catch {
    username = "";
  }
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(`${os.hostname()}|${username}|${secretSalt}`, "utf8"),
      Buffer.from("CATLINK-DOMAIN-LOCAL-WRAP-SALT-V3", "utf8"),
      Buffer.from("CATLINK-DOMAIN-LOCAL-WRAP-KEY-V3", "utf8"),
      32
    )
  );
}

function resolveDpapiTimeoutMs(defaultMs = 25_000) {
  const envVal = Number(process.env.CATLINK_DPAPI_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal >= 1_000 && envVal <= 120_000) {
    return Math.floor(envVal);
  }
  return defaultMs;
}

function runDpapiPowerShellSync(script, stdinPayload, { timeoutMs = resolveDpapiTimeoutMs(25_000), maxAttempts = 2 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        { input: stdinPayload, encoding: "utf8", timeout: timeoutMs, windowsHide: true }
      );
    } catch (err) {
      lastErr = err;
      const isTimeout = err?.code === "ETIMEDOUT" || /ETIMEDOUT/i.test(String(err?.message ?? ""));
      if (!isTimeout || attempt >= maxAttempts) {
        throw err;
      }
    }
  }
  throw lastErr;
}

function protectSecretBlob(plainBuf, fallbackKey) {
  if (process.platform === "win32" && process.env.CATLINK_DISABLE_DPAPI !== "1") {
    try {
      const b64 = plainBuf.toString("base64");
      const out = runDpapiPowerShellSync(STATIC_DPAPI_PROTECT_PS, b64).trim();
      if (out.length > 16 && /^[A-Za-z0-9+/]+=*$/.test(out)) {
        return `dpapi:${out}`;
      }
      throw new Error("DPAPI returned malformed ciphertext");
    } catch (err) {
      // NEVER silently downgrade Windows domain_root_sk protection to predictable machine metadata AEAD!
      throw createRelayError(
        "DPAPI_PROTECT_FAILED",
        `Windows DPAPI protection failed for domain_root_sk: ${err?.message ?? err}`
      );
    }
  }
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("chacha20-poly1305", fallbackKey, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from("CATLINK-DOMAIN-ROOT-WRAP-V3", "utf8"));
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final(), cipher.getAuthTag()]);
  return `aead:${nonce.toString("hex")}:${ct.toString("base64")}`;
}

function unprotectSecretBlob(encoded, fallbackKey) {
  if (typeof encoded !== "string" || !encoded) {
    throw createRelayError("DOMAIN_KEY_CORRUPT", "Missing protected domain key payload");
  }
  if (encoded.startsWith("dpapi:")) {
    if (process.platform !== "win32") {
      throw createRelayError("DOMAIN_KEY_UNSUPPORTED_PLATFORM", "Cannot unwrap DPAPI blob on non-Windows platform");
    }
    const b64 = encoded.slice(6).trim();
    if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length % 4 !== 0) {
      throw createRelayError("DOMAIN_KEY_CORRUPT", "Malformed base64 in dpapi domain key payload");
    }
    const out = runDpapiPowerShellSync(STATIC_DPAPI_UNPROTECT_PS, b64).trim();
    if (!out || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
      throw createRelayError("DOMAIN_KEY_CORRUPT", "DPAPI unprotect returned invalid output");
    }
    return Buffer.from(out, "base64");
  }
  if (encoded.startsWith("aead:")) {
    const parts = encoded.split(":");
    if (parts.length !== 3 || !/^[0-9a-f]{24}$/i.test(parts[1])) {
      throw createRelayError("DOMAIN_KEY_CORRUPT", "Malformed aead domain key payload");
    }
    const nonce = Buffer.from(parts[1], "hex");
    const raw = Buffer.from(parts[2], "base64");
    if (nonce.length !== 12 || raw.length < 16) {
      throw createRelayError("DOMAIN_KEY_CORRUPT", "Truncated aead domain key payload");
    }
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(0, raw.length - 16);
    const decipher = crypto.createDecipheriv("chacha20-poly1305", fallbackKey, nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from("CATLINK-DOMAIN-ROOT-WRAP-V3", "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
  throw createRelayError("DOMAIN_KEY_CORRUPT", "Unknown domain key protection prefix");
}

function zeroBuffer(buf) {
  if (Buffer.isBuffer(buf)) {
    try {
      buf.fill(0);
    } catch {}
  }
}

/**
 * Persistent SQLite store (`domain.sqlite`) for CatLink v3.0 logical array state:
 * - Local DPAPI/AEAD-wrapped `domain_root_sk` (never exposed over non-loopback or logs)
 * - Verified `DomainTopology` records with monotonic `min_seen_epoch` anti-rollback guard
 * - Local tenant membership (`TenantGrantCert`, bootstrap relays, quota summary, leave/kick state)
 * - Issued / received `AdminDelegationCert` operator certificates
 */
const ROOT_SEED_CACHE_TTL_MS = 30_000;

export class DomainStore {
  #dbPath;
  #wrapKey;
  #db;
  #closed = false;
  #rootSeedCache = new Map(); // domain_id -> { buf: Buffer(32), timer: Timeout }

  constructor({ dbPath, localWrapSalt = "" }) {
    if (!dbPath) {
      throw createRelayError("DOMAIN_STORE_INVALID", "DomainStore requires dbPath");
    }
    this.#dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.#dbPath), { recursive: true });
    this.#wrapKey = deriveMachineWrapKey(localWrapSalt);
    this.#db = new DatabaseSync(this.#dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = NORMAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#initSchema();
  }

  get dbPath() {
    return this.#dbPath;
  }

  #initSchema() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS domain_root_keys (
        domain_id TEXT PRIMARY KEY,
        domain_root_pk TEXT NOT NULL,
        domain_safety_code TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        root_sk_wrapped TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS domain_topologies (
        domain_id TEXT PRIMARY KEY,
        domain_root_pk TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        min_seen_epoch INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        topology_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tenant_memberships (
        domain_id TEXT PRIMARY KEY,
        domain_root_pk TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        uid TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        scope TEXT NOT NULL DEFAULT 'full_tenant',
        allow_remote_relay INTEGER NOT NULL DEFAULT 0,
        grant_cert_json TEXT,
        bootstrap_relays_json TEXT NOT NULL DEFAULT '[]',
        quota_usage_json TEXT NOT NULL DEFAULT '{}',
        joined_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        kicked_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS operator_delegations (
        delegation_id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL,
        delegatee_pk TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        perm_mask INTEGER NOT NULL,
        issued_at_sec INTEGER NOT NULL,
        exp_sec INTEGER NOT NULL,
        cert_json TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS domain_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  #ensureOpen() {
    if (this.#closed) {
      throw createRelayError("DOMAIN_STORE_CLOSED", "DomainStore is closed");
    }
  }

  #cacheRootSeed(domainId, rawBuf) {
    const prev = this.#rootSeedCache.get(domainId);
    if (prev) {
      if (prev.timer) clearTimeout(prev.timer);
      zeroBuffer(prev.buf);
      this.#rootSeedCache.delete(domainId);
    }
    const copy = Buffer.from(rawBuf);
    const timer = setTimeout(() => {
      const cur = this.#rootSeedCache.get(domainId);
      if (cur && cur.buf === copy) {
        zeroBuffer(cur.buf);
        this.#rootSeedCache.delete(domainId);
      }
    }, ROOT_SEED_CACHE_TTL_MS);
    timer.unref?.();
    this.#rootSeedCache.set(domainId, { buf: copy, timer });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#rootSeedCache.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      zeroBuffer(entry.buf);
    }
    this.#rootSeedCache.clear();
    zeroBuffer(this.#wrapKey);
    try {
      this.#db.close();
    } catch {}
  }

  getKv(key, defaultValue = null) {
    this.#ensureOpen();
    const row = this.#db.prepare("SELECT v FROM domain_kv WHERE k = ?").get(String(key));
    return row ? row.v : defaultValue;
  }

  setKv(key, value) {
    this.#ensureOpen();
    this.#db
      .prepare("INSERT INTO domain_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .run(String(key), String(value));
  }

  // ---- Domain Root Keys ----

  ensureOrImportRootKey({ seed32 = null, displayName = "CatLink Logical Array", nowMs = Date.now() } = {}) {
    this.#ensureOpen();
    const existing = this.getPrimaryRootRecord();
    if (existing && !seed32) {
      return existing;
    }
    const seed = seed32 ? Buffer.from(seed32) : crypto.randomBytes(32);
    try {
      if (seed.length !== 32) {
        throw createRelayError("DOMAIN_KEY_INVALID", "domain_root_sk seed must be 32 bytes");
      }
      const pkRaw = ed25519PublicFromSeed(seed);
      const pkHex = pkRaw.toString("hex");
      const domainId = deriveDomainId(pkRaw);
      const safetyCode = deriveDomainSafetyCode(pkRaw);
      const wrapped = protectSecretBlob(seed, this.#wrapKey);

      this.#db.prepare("UPDATE domain_root_keys SET is_primary = 0 WHERE domain_id != ?").run(domainId);
      this.#db
        .prepare(
          `INSERT INTO domain_root_keys (
             domain_id, domain_root_pk, domain_safety_code, display_name, root_sk_wrapped,
             is_primary, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(domain_id) DO UPDATE SET
             display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE domain_root_keys.display_name END,
             root_sk_wrapped = excluded.root_sk_wrapped,
             is_primary = 1,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(domainId, pkHex, safetyCode, String(displayName || ""), wrapped, nowMs, nowMs);

      this.#cacheRootSeed(domainId, seed);
      return this.getRootRecord(domainId);
    } finally {
      zeroBuffer(seed);
    }
  }

  getPrimaryRootRecord() {
    this.#ensureOpen();
    const row = this.#db
      .prepare(
        "SELECT domain_id, domain_root_pk, domain_safety_code, display_name, is_primary, created_at_ms, updated_at_ms FROM domain_root_keys WHERE is_primary = 1 ORDER BY updated_at_ms DESC LIMIT 1"
      )
      .get();
    return row ? { ...row, has_local_root_key: true } : null;
  }

  getRootRecord(domainId) {
    this.#ensureOpen();
    const row = this.#db
      .prepare(
        "SELECT domain_id, domain_root_pk, domain_safety_code, display_name, is_primary, created_at_ms, updated_at_ms FROM domain_root_keys WHERE domain_id = ?"
      )
      .get(String(domainId));
    return row ? { ...row, has_local_root_key: true } : null;
  }

  getRootSeed(domainId) {
    this.#ensureOpen();
    const id = String(domainId);
    const cached = this.#rootSeedCache.get(id);
    if (cached?.buf && cached.buf.length === 32) {
      return Buffer.from(cached.buf);
    }
    const row = this.#db.prepare("SELECT root_sk_wrapped FROM domain_root_keys WHERE domain_id = ?").get(id);
    if (!row) return null;
    const raw = unprotectSecretBlob(row.root_sk_wrapped, this.#wrapKey);
    if (raw.length !== 32) {
      zeroBuffer(raw);
      throw createRelayError("DOMAIN_KEY_CORRUPT", "Unwrapped domain_root_sk has invalid length");
    }
    this.#cacheRootSeed(id, raw);
    return raw;
  }

  // ---- Domain Topologies (with monotonic min_seen_epoch anti-rollback) ----

  getTopology(domainId) {
    this.#ensureOpen();
    const row = this.#db
      .prepare("SELECT domain_id, domain_root_pk, epoch, min_seen_epoch, updated_at_ms, topology_json FROM domain_topologies WHERE domain_id = ?")
      .get(String(domainId));
    if (!row) return null;
    return {
      domain_id: row.domain_id,
      domain_root_pk: row.domain_root_pk,
      epoch: Number(row.epoch),
      min_seen_epoch: Number(row.min_seen_epoch),
      updated_at_ms: Number(row.updated_at_ms),
      topology: JSON.parse(row.topology_json),
    };
  }

  listTopologies() {
    this.#ensureOpen();
    return this.#db
      .prepare("SELECT domain_id, domain_root_pk, epoch, min_seen_epoch, updated_at_ms, topology_json FROM domain_topologies ORDER BY updated_at_ms DESC")
      .all()
      .map((row) => ({
        domain_id: row.domain_id,
        domain_root_pk: row.domain_root_pk,
        epoch: Number(row.epoch),
        min_seen_epoch: Number(row.min_seen_epoch),
        updated_at_ms: Number(row.updated_at_ms),
        topology: JSON.parse(row.topology_json),
      }));
  }

  saveVerifiedTopology(topology, { expectedRootPkHex = null } = {}) {
    this.#ensureOpen();
    if (!verifyDomainTopology(topology, expectedRootPkHex)) {
      throw createRelayError("TOPOLOGY_SIGNATURE_INVALID", "DomainTopology signature or structure invalid");
    }
    const existing = this.getTopology(topology.domain_id);
    if (existing) {
      if (existing.domain_root_pk !== topology.domain_root_pk) {
        throw createRelayError("DOMAIN_ROOT_PK_MISMATCH", "DomainTopology root_pk mismatch for existing domain_id");
      }
      if (Number(topology.epoch) < existing.min_seen_epoch) {
        return { accepted: false, reason: "EPOCH_ROLLBACK", current: existing.topology };
      }
      const cmp = compareDomainTopologyVersion(topology, existing.topology);
      if (cmp <= 0) {
        return { accepted: false, reason: cmp === 0 ? "UNCHANGED" : "STALE", current: existing.topology };
      }
    }
    const minSeen = Math.max(Number(topology.epoch), existing ? existing.min_seen_epoch : 0);
    this.#db
      .prepare(
        `INSERT INTO domain_topologies (domain_id, domain_root_pk, epoch, min_seen_epoch, updated_at_ms, topology_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id) DO UPDATE SET
           epoch = excluded.epoch,
           min_seen_epoch = MAX(domain_topologies.min_seen_epoch, excluded.min_seen_epoch),
           updated_at_ms = excluded.updated_at_ms,
           topology_json = excluded.topology_json`
      )
      .run(
        topology.domain_id,
        topology.domain_root_pk,
        Number(topology.epoch),
        minSeen,
        Number(topology.updated_at_ms),
        JSON.stringify(topology)
      );
    return { accepted: true, reason: "UPDATED", current: topology };
  }

  // ---- Tenant Memberships ----

  upsertTenantMembership({
    domainId,
    domainRootPk,
    displayName = "",
    uid,
    status = "active",
    scope = "full_tenant",
    allowRemoteRelay = false,
    grantCert = null,
    bootstrapRelays = [],
    quotaUsage = {},
    kickedAtMs = 0,
    nowMs = Date.now(),
  }) {
    this.#ensureOpen();
    this.#db
      .prepare(
        `INSERT INTO tenant_memberships (
           domain_id, domain_root_pk, display_name, uid, status, scope, allow_remote_relay,
           grant_cert_json, bootstrap_relays_json, quota_usage_json, joined_at_ms, updated_at_ms, kicked_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE tenant_memberships.display_name END,
           uid = excluded.uid,
           status = excluded.status,
           scope = excluded.scope,
           allow_remote_relay = excluded.allow_remote_relay,
           grant_cert_json = COALESCE(excluded.grant_cert_json, tenant_memberships.grant_cert_json),
           bootstrap_relays_json = CASE WHEN excluded.bootstrap_relays_json != '[]' THEN excluded.bootstrap_relays_json ELSE tenant_memberships.bootstrap_relays_json END,
           quota_usage_json = excluded.quota_usage_json,
           updated_at_ms = excluded.updated_at_ms,
           kicked_at_ms = MAX(tenant_memberships.kicked_at_ms, excluded.kicked_at_ms)`
      )
      .run(
        String(domainId),
        String(domainRootPk),
        String(displayName || ""),
        String(uid),
        String(status),
        String(scope),
        allowRemoteRelay ? 1 : 0,
        grantCert ? JSON.stringify(grantCert) : null,
        JSON.stringify(Array.isArray(bootstrapRelays) ? bootstrapRelays : []),
        JSON.stringify(quotaUsage || {}),
        nowMs,
        nowMs,
        Number(kickedAtMs || 0)
      );
    return this.getTenantMembership(domainId);
  }

  getTenantMembership(domainId) {
    this.#ensureOpen();
    const row = this.#db.prepare("SELECT * FROM tenant_memberships WHERE domain_id = ?").get(String(domainId));
    return row ? this.#hydrateMembership(row) : null;
  }

  getActiveTenantMembership() {
    this.#ensureOpen();
    const row = this.#db
      .prepare("SELECT * FROM tenant_memberships WHERE status = 'active' ORDER BY updated_at_ms DESC LIMIT 1")
      .get();
    return row ? this.#hydrateMembership(row) : null;
  }

  listTenantMemberships() {
    this.#ensureOpen();
    return this.#db
      .prepare("SELECT * FROM tenant_memberships ORDER BY updated_at_ms DESC")
      .all()
      .map((r) => this.#hydrateMembership(r));
  }

  markTenantMembershipLeft(domainId, { kicked = false, nowMs = Date.now() } = {}) {
    this.#ensureOpen();
    this.#db
      .prepare(
        `UPDATE tenant_memberships
         SET status = ?, grant_cert_json = NULL, updated_at_ms = ?, kicked_at_ms = CASE WHEN ? = 1 THEN MAX(kicked_at_ms, ?) ELSE kicked_at_ms END
         WHERE domain_id = ?`
      )
      .run(kicked ? "kicked" : "left", nowMs, kicked ? 1 : 0, nowMs, String(domainId));
  }

  #hydrateMembership(row) {
    return {
      domain_id: row.domain_id,
      domain_root_pk: row.domain_root_pk,
      display_name: row.display_name,
      uid: row.uid,
      status: row.status,
      scope: row.scope,
      allow_remote_relay: Boolean(row.allow_remote_relay),
      grant_cert: row.grant_cert_json ? JSON.parse(row.grant_cert_json) : null,
      bootstrap_relays: row.bootstrap_relays_json ? JSON.parse(row.bootstrap_relays_json) : [],
      quota_usage: row.quota_usage_json ? JSON.parse(row.quota_usage_json) : {},
      joined_at_ms: Number(row.joined_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
      kicked_at_ms: Number(row.kicked_at_ms),
    };
  }

  // ---- Operator Delegations ----

  saveDelegation(cert, { nowMs = Date.now() } = {}) {
    this.#ensureOpen();
    this.#db
      .prepare(
        `INSERT INTO operator_delegations (
           delegation_id, domain_id, delegatee_pk, kind, label, perm_mask,
           issued_at_sec, exp_sec, cert_json, revoked, revoked_at_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
         ON CONFLICT(delegation_id) DO UPDATE SET
           label = excluded.label,
           perm_mask = excluded.perm_mask,
           exp_sec = excluded.exp_sec,
           cert_json = excluded.cert_json`
      )
      .run(
        cert.delegation_id,
        cert.domain_id,
        cert.delegatee_pk,
        cert.kind,
        String(cert.label || ""),
        Number(cert.perm_mask),
        Number(cert.issued_at_sec),
        Number(cert.exp_sec),
        JSON.stringify(cert),
        nowMs
      );
  }

  revokeDelegation(delegationId, { domainId = "", nowMs = Date.now() } = {}) {
    this.#ensureOpen();
    const cleanId = String(delegationId);
    const upd = this.#db
      .prepare("UPDATE operator_delegations SET revoked = 1, revoked_at_ms = ? WHERE delegation_id = ?")
      .run(nowMs, cleanId);
    if (upd.changes === 0 && domainId) {
      // Persist tombstone row even if the original delegation was issued on another host/backup
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO operator_delegations (
             delegation_id, domain_id, delegatee_pk, kind, label, perm_mask,
             issued_at_sec, exp_sec, cert_json, revoked, revoked_at_ms, created_at_ms
           ) VALUES (?, ?, '', 'domain_operator', 'revoked-tombstone', 0, 0, 0, '{}', 1, ?, ?)`
        )
        .run(cleanId, String(domainId), nowMs, nowMs);
    }
  }

  listDelegations(domainId = null) {
    this.#ensureOpen();
    const rows = domainId
      ? this.#db
          .prepare("SELECT * FROM operator_delegations WHERE domain_id = ? ORDER BY created_at_ms DESC")
          .all(String(domainId))
      : this.#db.prepare("SELECT * FROM operator_delegations ORDER BY created_at_ms DESC").all();
    return rows.map((r) => ({
      delegation_id: r.delegation_id,
      domain_id: r.domain_id,
      delegatee_pk: r.delegatee_pk,
      kind: r.kind,
      label: r.label,
      perm_mask: Number(r.perm_mask),
      issued_at_sec: Number(r.issued_at_sec),
      exp_sec: Number(r.exp_sec),
      revoked: Boolean(r.revoked),
      revoked_at_ms: Number(r.revoked_at_ms),
      cert: JSON.parse(r.cert_json),
    }));
  }

  getActiveDelegationForDelegatee(domainId, delegateePkHex, nowSec = Math.floor(Date.now() / 1000)) {
    this.#ensureOpen();
    const row = this.#db
      .prepare(
        "SELECT cert_json FROM operator_delegations WHERE domain_id = ? AND delegatee_pk = ? AND revoked = 0 AND exp_sec >= ? ORDER BY issued_at_sec DESC LIMIT 1"
      )
      .get(String(domainId), String(delegateePkHex).toLowerCase(), Number(nowSec));
    return row ? JSON.parse(row.cert_json) : null;
  }
}
