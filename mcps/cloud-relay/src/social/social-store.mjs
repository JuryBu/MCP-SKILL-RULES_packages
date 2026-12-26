import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { computeItemDigestBytes, sha256Hex, xorDigestInto } from "../crypto.mjs";
import { BUCKET_MS, ZERO_XOR_HEX, createRelayError } from "../protocol.mjs";
import {
  canonicalDmId,
  deriveAccountIdentity,
  generateDeviceKeypair,
  signDeviceCert,
  validateWebpBase64,
} from "./identity-crypto.mjs";

const DEFAULT_MEDIA_BUDGET_BYTES = 512 * 1024 * 1024; // 512 MiB LRU local cache for downloaded friend media
const SOCIAL_RANGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14d cloud window
const PENDING_MAX_PER_ROOM = 128;
const PENDING_MAX_GLOBAL = 1024;
const PENDING_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// Static PowerShell scripts that read base64 exclusively from stdin (NEVER process cmdline / Event 4688/4104).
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

const STATIC_DPAPI_UNPROTECT_BATCH_PS =
  "Add-Type -AssemblyName System.Security;" +
  "$raw=[Console]::In.ReadToEnd();" +
  "$outs=New-Object System.Collections.Generic.List[string];" +
  "foreach($ln in $raw.Split([char]10)){" +
  "$t=$ln.Trim();if($t.Length -eq 0){continue}" +
  "$e=[Convert]::FromBase64String($t);" +
  "$b=[System.Security.Cryptography.ProtectedData]::Unprotect($e,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "$outs.Add([Convert]::ToBase64String($b))" +
  "}" +
  "[Console]::Write([string]::Join([string][char]10,$outs))";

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
    } catch {
      // Fallback to HKDF-derived local AEAD wrap below
    }
  }
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("chacha20-poly1305", fallbackKey, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from("CATLINK-SOCIAL-SEED-WRAP-V2", "utf8"));
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final(), cipher.getAuthTag()]);
  return `aead:${nonce.toString("hex")}:${ct.toString("base64")}`;
}

function unprotectSecretBlob(encoded, fallbackKey, legacyFallbackKey = null) {
  if (typeof encoded !== "string" || !encoded) {
    throw createRelayError("SOCIAL_SEED_CORRUPT", "Missing protected seed payload");
  }
  if (encoded.startsWith("dpapi:")) {
    if (process.platform !== "win32") {
      throw createRelayError("SOCIAL_SEED_UNSUPPORTED_PLATFORM", "Cannot unwrap Windows DPAPI blob on non-Windows platform");
    }
    const b64 = encoded.slice(6).trim();
    if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length % 4 !== 0) {
      throw createRelayError("SOCIAL_SEED_CORRUPT", "Malformed base64 in dpapi seed payload");
    }
    const out = runDpapiPowerShellSync(STATIC_DPAPI_UNPROTECT_PS, b64).trim();
    if (!out || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
      throw createRelayError("SOCIAL_SEED_CORRUPT", "DPAPI unprotect returned invalid output");
    }
    return Buffer.from(out, "base64");
  }
  if (encoded.startsWith("aead:")) {
    const parts = encoded.split(":");
    if (parts.length !== 3 || !/^[0-9a-f]{24}$/i.test(parts[1])) {
      throw createRelayError("SOCIAL_SEED_CORRUPT", "Malformed aead seed payload");
    }
    const nonce = Buffer.from(parts[1], "hex");
    const raw = Buffer.from(parts[2], "base64");
    if (nonce.length !== 12 || raw.length < 16) {
      throw createRelayError("SOCIAL_SEED_CORRUPT", "Truncated aead seed payload");
    }
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(0, raw.length - 16);
    const tryDecrypt = (k) => {
      const decipher = crypto.createDecipheriv("chacha20-poly1305", k, nonce, { authTagLength: 16 });
      decipher.setAAD(Buffer.from("CATLINK-SOCIAL-SEED-WRAP-V2", "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    };
    try {
      return tryDecrypt(fallbackKey);
    } catch (err) {
      if (legacyFallbackKey) {
        return tryDecrypt(legacyFallbackKey);
      }
      throw createRelayError("SOCIAL_SEED_CORRUPT", `Failed to decrypt aead seed payload: ${err.message}`);
    }
  }
  throw createRelayError("SOCIAL_SEED_CORRUPT", "Unknown seed protection prefix");
}

function unprotectSecretBlobs(encodedList, fallbackKey, legacyFallbackKey = null) {
  if (!Array.isArray(encodedList) || encodedList.length === 0) return [];
  const allDpapi =
    process.platform === "win32" &&
    encodedList.length > 1 &&
    encodedList.every((e) => typeof e === "string" && e.startsWith("dpapi:"));
  if (allDpapi) {
    const b64List = encodedList.map((encoded) => {
      const b64 = encoded.slice(6).trim();
      if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length % 4 !== 0) {
        throw createRelayError("SOCIAL_SEED_CORRUPT", "Malformed base64 in dpapi seed payload");
      }
      return b64;
    });
    const rawOut = runDpapiPowerShellSync(STATIC_DPAPI_UNPROTECT_BATCH_PS, b64List.join("\n"));
    const outLines = rawOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (outLines.length !== b64List.length || outLines.some((ln) => !/^[A-Za-z0-9+/]+=*$/.test(ln))) {
      throw createRelayError("SOCIAL_SEED_CORRUPT", "Batch DPAPI unprotect returned invalid output");
    }
    return outLines.map((ln) => Buffer.from(ln, "base64"));
  }
  return encodedList.map((encoded) => unprotectSecretBlob(encoded, fallbackKey, legacyFallbackKey));
}

function deriveMachineWrapKey(secretSalt = "") {
  let username = "";
  try {
    username = os.userInfo().username || "";
  } catch {
    username = "";
  }
  return crypto.hkdfSync(
    "sha256",
    Buffer.from(`${os.hostname()}|${username}|${secretSalt}`, "utf8"),
    Buffer.from("CATLINK-SOCIAL-LOCAL-WRAP-SALT-V2", "utf8"),
    Buffer.from("CATLINK-SOCIAL-LOCAL-WRAP-KEY-V2", "utf8"),
    32
  );
}

function deriveLegacyPathWrapKey(dbPath, secretSalt = "") {
  return crypto.hkdfSync(
    "sha256",
    Buffer.from(`${path.resolve(dbPath)}|${secretSalt}`, "utf8"),
    Buffer.from("CATLINK-SOCIAL-LOCAL-WRAP-SALT-V2", "utf8"),
    Buffer.from("CATLINK-SOCIAL-LOCAL-WRAP-KEY-V2", "utf8"),
    32
  );
}

function zeroBuffer(buf) {
  if (Buffer.isBuffer(buf)) {
    try {
      buf.fill(0);
    } catch {}
  }
}

/**
 * Dedicated permanent SQLite store (`social.sqlite`) for CatLink v2.0.0 social domain:
 * - Strictly physically isolated from owner `catlink-ring.sqlite`
 * - Permanent local history retention for human 1v1 DMs and reserved Phase 2 mixed rooms
 * - Stores local identity (DPAPI/AEAD wrapped master seed & device key), contacts/friends,
 *   peer device certs + revocation list, rooms/epochs, decrypted messages, pending envelopes,
 *   media cache index with LRU budget, read/mute/pin prefs, and cloud-switch certs.
 */
export class SocialStore {
  #dbPath;
  #mediaDir;
  #mediaBudgetBytes;
  #wrapKey;
  #legacyWrapKey;
  #db;
  #closed = false;
  #identitySecretsCache = null;
  #roomEpochKeyCache = new Map();
  #pinnedMediaCounts = new Map();

  constructor({
    dbPath,
    mediaDir = null,
    mediaBudgetBytes = DEFAULT_MEDIA_BUDGET_BYTES,
    localWrapSalt = "",
  }) {
    if (!dbPath) {
      throw createRelayError("SOCIAL_STORE_INVALID", "SocialStore requires dbPath");
    }
    this.#dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.#dbPath), { recursive: true });
    this.#mediaDir = path.resolve(mediaDir || path.join(path.dirname(this.#dbPath), "social-media"));
    fs.mkdirSync(this.#mediaDir, { recursive: true });
    this.#mediaBudgetBytes = Math.max(16 * 1024 * 1024, Number(mediaBudgetBytes) || DEFAULT_MEDIA_BUDGET_BYTES);
    this.#wrapKey = Buffer.from(deriveMachineWrapKey(localWrapSalt));
    this.#legacyWrapKey = Buffer.from(deriveLegacyPathWrapKey(this.#dbPath, localWrapSalt));

    this.#db = new DatabaseSync(this.#dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = NORMAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#initSchema();
  }

  get dbPath() {
    return this.#dbPath;
  }

  get mediaDir() {
    return this.#mediaDir;
  }

  #initSchema() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS social_identities (
        slot TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        safety_code TEXT NOT NULL,
        ed25519_pk TEXT NOT NULL,
        x25519_pk TEXT NOT NULL,
        seed_wrapped TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_ed25519_pk TEXT NOT NULL,
        device_sk_wrapped TEXT NOT NULL,
        device_cert_json TEXT NOT NULL,
        account_cert_json TEXT,
        display_name TEXT NOT NULL DEFAULT '',
        avatar_webp_b64 TEXT,
        profile_ver INTEGER NOT NULL DEFAULT 1,
        card_ver INTEGER NOT NULL DEFAULT 1,
        allow_direct_add INTEGER NOT NULL DEFAULT 1,
        show_online_presence INTEGER NOT NULL DEFAULT 1,
        send_read_receipts INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS social_contacts (
        peer_uid TEXT PRIMARY KEY,
        dm_id TEXT NOT NULL UNIQUE,
        ed25519_pk TEXT NOT NULL,
        x25519_pk TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        alias TEXT,
        alias_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        avatar_webp_b64 TEXT,
        profile_ver INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0,
        online INTEGER NOT NULL DEFAULT 0,
        last_seen_ms INTEGER NOT NULL DEFAULT 0,
        dm_grant_cert_json TEXT,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS social_rooms (
        room_id TEXT PRIMARY KEY,
        room_kind TEXT NOT NULL,
        peer_uid TEXT,
        title TEXT NOT NULL DEFAULT '',
        key_epoch INTEGER NOT NULL DEFAULT 1,
        epoch_keys_wrapped_json TEXT NOT NULL DEFAULT '{}',
        members_json TEXT NOT NULL DEFAULT '[]',
        muted INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
        read_msg_id TEXT,
        peer_read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
        peer_read_msg_id TEXT,
        pref_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS social_messages (
        room_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL DEFAULT '',
        from_uid TEXT NOT NULL,
        from_peer TEXT NOT NULL,
        origin_kind TEXT NOT NULL,
        enc_scheme TEXT NOT NULL DEFAULT 'dm_e2ee_v2',
        key_epoch INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        node_seq INTEGER NOT NULL DEFAULT 0,
        delivery_stage INTEGER NOT NULL DEFAULT 1,
        recalled INTEGER NOT NULL DEFAULT 0,
        plain_json TEXT NOT NULL,
        raw_envelope_json TEXT NOT NULL,
        PRIMARY KEY (room_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS idx_social_msg_room_time ON social_messages(room_id, created_at_ms DESC, msg_id DESC);

      CREATE TABLE IF NOT EXISTS social_pending_envelopes (
        room_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        raw_envelope_json TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL,
        PRIMARY KEY (room_id, msg_id)
      );

      CREATE TABLE IF NOT EXISTS social_peer_devices (
        uid TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_cert_json TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at_ms INTEGER,
        owner_sig_hex TEXT,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (uid, device_id)
      );

      CREATE TABLE IF NOT EXISTS social_media (
        bundle_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        node_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL DEFAULT 'application/octet-stream',
        kind TEXT NOT NULL DEFAULT 'file',
        plain_bytes INTEGER NOT NULL DEFAULT 0,
        plain_sha256 TEXT NOT NULL DEFAULT '',
        bundle_sha256 TEXT NOT NULL DEFAULT '',
        local_path TEXT NOT NULL,
        thumb_webp_b64 TEXT,
        duration_ms INTEGER,
        width INTEGER,
        height INTEGER,
        last_accessed_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_social_media_lru ON social_media(last_accessed_ms ASC);

      CREATE TABLE IF NOT EXISTS social_tombstones (
        room_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        from_uid TEXT NOT NULL DEFAULT '',
        cloud_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at_ms INTEGER NOT NULL,
        PRIMARY KEY (room_id, kind, target_id)
      );

      CREATE TABLE IF NOT EXISTS social_seen_control_envelopes (
        room_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        plain_sha256 TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (room_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS idx_social_seen_ctrl_room_time ON social_seen_control_envelopes(room_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS social_attachment_index (
        bundle_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        att_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_social_att_room_msg ON social_attachment_index(room_id, msg_id);
    `);
    this.#runMigrations();
  }

  #runMigrations() {
    const contactCols = new Set(this.#db.prepare("PRAGMA table_info(social_contacts)").all().map((c) => c.name));
    if (!contactCols.has("alias_updated_at_ms")) {
      this.#db.exec("ALTER TABLE social_contacts ADD COLUMN alias_updated_at_ms INTEGER NOT NULL DEFAULT 0;");
    }
    const tombCols = new Set(this.#db.prepare("PRAGMA table_info(social_tombstones)").all().map((c) => c.name));
    if (!tombCols.has("from_uid")) {
      this.#db.exec("ALTER TABLE social_tombstones ADD COLUMN from_uid TEXT NOT NULL DEFAULT '';");
    }
    if (!tombCols.has("cloud_deleted")) {
      this.#db.exec("ALTER TABLE social_tombstones ADD COLUMN cloud_deleted INTEGER NOT NULL DEFAULT 0;");
    }
  }

  #clearSecretCaches() {
    if (this.#identitySecretsCache) {
      zeroBuffer(this.#identitySecretsCache.master_seed);
      zeroBuffer(this.#identitySecretsCache.device_sk_raw);
      zeroBuffer(this.#identitySecretsCache.derived?.masterSeed);
      zeroBuffer(this.#identitySecretsCache.derived?.ed25519Seed);
      zeroBuffer(this.#identitySecretsCache.derived?.x25519Sk);
      zeroBuffer(this.#identitySecretsCache.derived?.accountSyncKey);
      zeroBuffer(this.#identitySecretsCache.derived?.localStoreKey);
      this.#identitySecretsCache = null;
    }
    for (const buf of this.#roomEpochKeyCache.values()) {
      zeroBuffer(buf);
    }
    this.#roomEpochKeyCache.clear();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearSecretCaches();
    zeroBuffer(this.#wrapKey);
    zeroBuffer(this.#legacyWrapKey);
    try {
      this.#db.close();
    } catch {
      // ignore
    }
  }

  // ---- Identity ----

  getIdentity({ includeSecrets = false } = {}) {
    const row = this.#db.prepare("SELECT * FROM social_identities WHERE slot = 'primary'").get();
    if (!row) return null;
    const base = {
      uid: row.uid,
      safety_code: row.safety_code,
      ed25519_pk: row.ed25519_pk,
      x25519_pk: row.x25519_pk,
      device_id: row.device_id,
      device_ed25519_pk: row.device_ed25519_pk,
      device_cert: JSON.parse(row.device_cert_json),
      account_cert: row.account_cert_json ? JSON.parse(row.account_cert_json) : null,
      display_name: row.display_name || "",
      avatar_webp_b64: row.avatar_webp_b64 || null,
      profile_ver: Number(row.profile_ver || 1),
      card_ver: Number(row.card_ver || 1),
      allow_direct_add: Boolean(row.allow_direct_add),
      show_online_presence: Boolean(row.show_online_presence),
      send_read_receipts: Boolean(row.send_read_receipts),
      created_at_ms: Number(row.created_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
    };
    if (!includeSecrets) return base;
    if (
      this.#identitySecretsCache &&
      this.#identitySecretsCache.uid === row.uid &&
      this.#identitySecretsCache.device_id === row.device_id
    ) {
      return {
        ...base,
        master_seed: this.#identitySecretsCache.master_seed,
        derived: this.#identitySecretsCache.derived,
        device_sk_raw: this.#identitySecretsCache.device_sk_raw,
      };
    }
    const [masterSeed, deviceSkRaw] = unprotectSecretBlobs(
      [row.seed_wrapped, row.device_sk_wrapped],
      this.#wrapKey,
      this.#legacyWrapKey
    );
    const derived = deriveAccountIdentity(masterSeed);
    this.#clearSecretCaches();
    this.#identitySecretsCache = {
      uid: row.uid,
      device_id: row.device_id,
      master_seed: masterSeed,
      derived,
      device_sk_raw: deviceSkRaw,
    };
    return {
      ...base,
      master_seed: masterSeed,
      derived,
      device_sk_raw: deviceSkRaw,
    };
  }

  ensureIdentity({
    masterSeed = null,
    displayName = "Owner",
    deviceLabel = "CatLink Bridge",
    platform = process.platform === "win32" ? "windows" : process.platform,
    forceNewDevice = false,
  } = {}) {
    const existing = this.getIdentity({ includeSecrets: true });
    if (existing && !masterSeed && !forceNewDevice) return existing;

    const seedBuf = masterSeed
      ? Buffer.isBuffer(masterSeed)
        ? Buffer.from(masterSeed)
        : Buffer.from(masterSeed, "hex")
      : crypto.randomBytes(32);
    if (seedBuf.length !== 32) {
      throw createRelayError("INVALID_MASTER_SEED", "masterSeed must be 32 bytes");
    }
    const derived = deriveAccountIdentity(seedBuf);
    // Idempotency guard: if the configured/imported masterSeed matches the existing primary identity,
    // reuse the existing `device_id` & `device_cert` across restarts (prevents hitting MAX_DEVICES_REACHED=16!).
    if (
      existing &&
      !forceNewDevice &&
      existing.uid === derived.uid &&
      Buffer.isBuffer(existing.master_seed) &&
      existing.master_seed.equals(seedBuf)
    ) {
      return existing;
    }

    const switchingUid = Boolean(existing && existing.uid !== derived.uid);
    const dev = generateDeviceKeypair();
    const now = Date.now();
    const cert = signDeviceCert(derived, {
      device_id: dev.deviceId,
      device_ed25519_pk: dev.publicKeyHex,
      label: deviceLabel,
      platform,
      issued_at_ms: now,
    });
    const seedWrapped = protectSecretBlob(seedBuf, this.#wrapKey);
    const devSkWrapped = protectSecretBlob(dev.privateKeyRaw, this.#wrapKey);

    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      if (switchingUid) {
        this.#db.exec(`
          DELETE FROM social_contacts;
          DELETE FROM social_rooms;
          DELETE FROM social_messages;
          DELETE FROM social_pending_envelopes;
          DELETE FROM social_peer_devices;
          DELETE FROM social_tombstones;
          DELETE FROM social_seen_control_envelopes;
          DELETE FROM social_attachment_index;
        `);
      }
      this.#db
        .prepare(
          `INSERT INTO social_identities (
            slot, uid, safety_code, ed25519_pk, x25519_pk, seed_wrapped,
            device_id, device_ed25519_pk, device_sk_wrapped, device_cert_json, account_cert_json,
            display_name, avatar_webp_b64, profile_ver, card_ver,
            allow_direct_add, show_online_presence, send_read_receipts, created_at_ms, updated_at_ms
          ) VALUES (
            'primary', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 1, 1, 1, 1, 1, ?, ?
          )
          ON CONFLICT(slot) DO UPDATE SET
            uid=excluded.uid, safety_code=excluded.safety_code,
            ed25519_pk=excluded.ed25519_pk, x25519_pk=excluded.x25519_pk,
            seed_wrapped=excluded.seed_wrapped,
            device_id=excluded.device_id, device_ed25519_pk=excluded.device_ed25519_pk,
            device_sk_wrapped=excluded.device_sk_wrapped, device_cert_json=excluded.device_cert_json,
            account_cert_json=NULL, updated_at_ms=excluded.updated_at_ms`
        )
        .run(
          derived.uid,
          derived.safetyCode,
          derived.ed25519PkHex,
          derived.x25519PkHex,
          seedWrapped,
          dev.deviceId,
          dev.publicKeyHex,
          devSkWrapped,
          JSON.stringify(cert),
          String(displayName || "").replace(/[\u0000-\u001f\u007f\r\n]+/g, " ").trim().slice(0, 64),
          now,
          now
        );
      this.#db.exec("COMMIT;");
    } catch (err) {
      try { this.#db.exec("ROLLBACK;"); } catch {}
      throw err;
    }

    // Prime memory secret cache directly without re-invoking DPAPI
    this.#clearSecretCaches();
    this.#identitySecretsCache = {
      uid: derived.uid,
      device_id: dev.deviceId,
      master_seed: seedBuf,
      derived,
      device_sk_raw: dev.privateKeyRaw,
    };
    return this.getIdentity({ includeSecrets: true });
  }

  saveAccountCert(accountCert) {
    if (!accountCert) return;
    this.#db
      .prepare("UPDATE social_identities SET account_cert_json = ?, updated_at_ms = ? WHERE slot = 'primary'")
      .run(JSON.stringify(accountCert), Date.now());
  }

  updateIdentitySettings({
    display_name,
    avatar_webp_b64,
    allow_direct_add,
    show_online_presence,
    send_read_receipts,
    bump_card_ver = false,
    minProfileVer = 0,
    minCardVer = 0,
  } = {}) {
    const cur = this.getIdentity();
    if (!cur) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Identity not initialized");
    let nextName = cur.display_name;
    let nextAvatar = cur.avatar_webp_b64;
    let profileChanged = false;
    let settingsChanged = false;
    if (display_name !== undefined) {
      const cleaned = String(display_name ?? "")
        .replace(/[\u0000-\u001f\u007f\r\n]+/g, " ")
        .trim()
        .slice(0, 64);
      if (cleaned !== cur.display_name) {
        nextName = cleaned;
        profileChanged = true;
      }
    }
    if (avatar_webp_b64 !== undefined) {
      const cleaned =
        avatar_webp_b64 === null || avatar_webp_b64 === ""
          ? null
          : validateWebpBase64(avatar_webp_b64, { maxBytes: 24 * 1024, stripDataUrl: false });
      if (cleaned !== cur.avatar_webp_b64) {
        nextAvatar = cleaned;
        profileChanged = true;
      }
    }
    const minPVer = Number.isFinite(Number(minProfileVer)) ? Math.floor(Number(minProfileVer)) : 0;
    const minCVer = Number.isFinite(Number(minCardVer)) ? Math.floor(Number(minCardVer)) : 0;
    const nextProfileVer = Math.max(profileChanged ? cur.profile_ver + 1 : cur.profile_ver, minPVer);
    const nextCardVer = Math.max(bump_card_ver ? cur.card_ver + 1 : cur.card_ver, minCVer);
    const nextDirect = allow_direct_add !== undefined ? (allow_direct_add ? 1 : 0) : cur.allow_direct_add ? 1 : 0;
    const nextOnline =
      show_online_presence !== undefined ? (show_online_presence ? 1 : 0) : cur.show_online_presence ? 1 : 0;
    const nextRead = send_read_receipts !== undefined ? (send_read_receipts ? 1 : 0) : cur.send_read_receipts ? 1 : 0;
    if (
      Boolean(nextDirect) !== cur.allow_direct_add ||
      Boolean(nextOnline) !== cur.show_online_presence ||
      Boolean(nextRead) !== cur.send_read_receipts ||
      nextCardVer !== cur.card_ver
    ) {
      settingsChanged = true;
    }
    const now = Date.now();
    this.#db
      .prepare(
        `UPDATE social_identities SET
          display_name=?, avatar_webp_b64=?, profile_ver=?, card_ver=?,
          allow_direct_add=?, show_online_presence=?, send_read_receipts=?, updated_at_ms=?
         WHERE slot='primary'`
      )
      .run(nextName, nextAvatar, nextProfileVer, nextCardVer, nextDirect, nextOnline, nextRead, now);
    return {
      identity: this.getIdentity(),
      profileChanged,
      settingsChanged,
    };
  }

  // ---- Contacts & Rooms ----

  upsertContact({
    peerUid,
    selfUid,
    ed25519Pk,
    x25519Pk,
    displayName = undefined,
    alias = undefined,
    aliasUpdatedAtMs = undefined,
    avatarWebpB64 = undefined,
    profileVer = undefined,
    blocked = undefined,
    removed = undefined,
    dmGrantCert = undefined,
    updatedAtMs = Date.now(),
  }) {
    const dmId = canonicalDmId(selfUid, peerUid);
    const existing = this.getContact(peerUid);
    const cleanName = (val) =>
      String(val ?? "")
        .replace(/[\u0000-\u001f\u007f\r\n]+/g, " ")
        .trim()
        .slice(0, 64);

    const incomingProfileVer = profileVer !== undefined ? Number(profileVer) : null;
    const existingProfileVer = existing?.profile_ver ?? 0;
    const acceptProfileFields = incomingProfileVer === null || incomingProfileVer >= existingProfileVer;

    const nextName =
      acceptProfileFields && displayName !== undefined && cleanName(displayName) !== ""
        ? cleanName(displayName)
        : existing?.display_name ?? "";
    const nextAvatar =
      acceptProfileFields && avatarWebpB64 !== undefined ? avatarWebpB64 : existing?.avatar_webp_b64 ?? null;
    const nextProfileVer =
      incomingProfileVer !== null ? Math.max(existingProfileVer, incomingProfileVer) : existingProfileVer;

    const existingAliasTs = existing?.alias_updated_at_ms ?? 0;
    const incomingAliasTs =
      aliasUpdatedAtMs !== undefined ? Number(aliasUpdatedAtMs) : alias !== undefined ? Number(updatedAtMs || Date.now()) : existingAliasTs;
    let nextAlias = existing?.alias ?? null;
    let nextAliasTs = existingAliasTs;
    if (alias !== undefined && incomingAliasTs >= existingAliasTs) {
      const cleaned = alias === null ? null : cleanName(alias) || null;
      nextAlias = cleaned;
      nextAliasTs = incomingAliasTs;
    }

    const nextBlocked = blocked !== undefined ? (blocked ? 1 : 0) : existing?.blocked ? 1 : 0;
    const nextRemoved = removed !== undefined ? (removed ? 1 : 0) : existing?.removed ? 1 : 0;
    const nextGrant =
      dmGrantCert !== undefined
        ? dmGrantCert
          ? JSON.stringify(dmGrantCert)
          : null
        : existing?.dm_grant_cert
          ? JSON.stringify(existing.dm_grant_cert)
          : null;

    this.#db
      .prepare(
        `INSERT INTO social_contacts (
          peer_uid, dm_id, ed25519_pk, x25519_pk, display_name, alias, alias_updated_at_ms, avatar_webp_b64,
          profile_ver, blocked, removed, online, last_seen_ms, dm_grant_cert_json, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        ON CONFLICT(peer_uid) DO UPDATE SET
          ed25519_pk = CASE WHEN excluded.ed25519_pk != '' THEN excluded.ed25519_pk ELSE social_contacts.ed25519_pk END,
          x25519_pk = CASE WHEN excluded.x25519_pk != '' THEN excluded.x25519_pk ELSE social_contacts.x25519_pk END,
          display_name = excluded.display_name,
          alias = excluded.alias,
          alias_updated_at_ms = MAX(social_contacts.alias_updated_at_ms, excluded.alias_updated_at_ms),
          avatar_webp_b64 = excluded.avatar_webp_b64,
          profile_ver = MAX(social_contacts.profile_ver, excluded.profile_ver),
          blocked = excluded.blocked,
          removed = excluded.removed,
          dm_grant_cert_json = COALESCE(excluded.dm_grant_cert_json, social_contacts.dm_grant_cert_json),
          updated_at_ms = MAX(social_contacts.updated_at_ms, excluded.updated_at_ms)`
      )
      .run(
        peerUid,
        dmId,
        String(ed25519Pk || existing?.ed25519_pk || "").toLowerCase(),
        String(x25519Pk || existing?.x25519_pk || "").toLowerCase(),
        nextName,
        nextAlias,
        nextAliasTs,
        nextAvatar,
        nextProfileVer,
        nextBlocked,
        nextRemoved,
        nextGrant,
        updatedAtMs
      );

    this.ensureRoom({ roomId: dmId, roomKind: "dm", peerUid, title: nextAlias || nextName || peerUid });
    return this.getContact(peerUid);
  }

  getContact(peerUid) {
    const row = this.#db.prepare("SELECT * FROM social_contacts WHERE peer_uid = ?").get(peerUid);
    return row ? this.#mapContact(row) : null;
  }

  getContactByDmId(dmId) {
    const row = this.#db.prepare("SELECT * FROM social_contacts WHERE dm_id = ?").get(dmId);
    return row ? this.#mapContact(row) : null;
  }

  listContacts({ includeRemoved = false } = {}) {
    const sql = includeRemoved
      ? "SELECT * FROM social_contacts ORDER BY updated_at_ms DESC"
      : "SELECT * FROM social_contacts WHERE removed = 0 ORDER BY updated_at_ms DESC";
    return this.#db.prepare(sql).all().map((r) => this.#mapContact(r));
  }

  setContactOnline(peerUid, online, observedAtMs = Date.now()) {
    this.#db
      .prepare("UPDATE social_contacts SET online = ?, last_seen_ms = ? WHERE peer_uid = ?")
      .run(online ? 1 : 0, observedAtMs, peerUid);
  }

  #mapContact(row) {
    return {
      peer_uid: row.peer_uid,
      dm_id: row.dm_id,
      entity_id: row.dm_id,
      ed25519_pk: row.ed25519_pk,
      x25519_pk: row.x25519_pk,
      display_name: row.display_name || "",
      alias: row.alias || null,
      alias_updated_at_ms: Number(row.alias_updated_at_ms || 0),
      avatar_webp_b64: row.avatar_webp_b64 || null,
      profile_ver: Number(row.profile_ver || 0),
      blocked: Boolean(row.blocked),
      removed: Boolean(row.removed),
      online: Boolean(row.online),
      last_seen_ms: Number(row.last_seen_ms || 0),
      dm_grant_cert: row.dm_grant_cert_json ? JSON.parse(row.dm_grant_cert_json) : null,
      updated_at_ms: Number(row.updated_at_ms || 0),
    };
  }

  ensureRoom({ roomId, roomKind = "dm", peerUid = null, title = "", keyEpoch = 1 } = {}) {
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO social_rooms (
          room_id, room_kind, peer_uid, title, key_epoch, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id) DO UPDATE SET
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE social_rooms.title END,
          key_epoch = MAX(social_rooms.key_epoch, excluded.key_epoch),
          updated_at_ms = MAX(social_rooms.updated_at_ms, excluded.updated_at_ms)`
      )
      .run(roomId, roomKind, peerUid, title, keyEpoch, now, now);
    return this.getRoom(roomId);
  }

  getRoom(roomId) {
    const row = this.#db.prepare("SELECT * FROM social_rooms WHERE room_id = ?").get(roomId);
    if (!row) return null;
    return {
      room_id: row.room_id,
      room_kind: row.room_kind,
      peer_uid: row.peer_uid || null,
      title: row.title || "",
      key_epoch: Number(row.key_epoch || 1),
      members: JSON.parse(row.members_json || "[]"),
      muted: Boolean(row.muted),
      pinned: Boolean(row.pinned),
      read_until_ts_ms: Number(row.read_until_ts_ms || 0),
      read_msg_id: row.read_msg_id || null,
      peer_read_until_ts_ms: Number(row.peer_read_until_ts_ms || 0),
      peer_read_msg_id: row.peer_read_msg_id || null,
      pref_updated_at_ms: Number(row.pref_updated_at_ms || 0),
      created_at_ms: Number(row.created_at_ms || 0),
      updated_at_ms: Number(row.updated_at_ms || 0),
    };
  }

  saveRoomEpochKey(roomId, epoch, key32Buf) {
    const row = this.#db.prepare("SELECT epoch_keys_wrapped_json, key_epoch FROM social_rooms WHERE room_id = ?").get(roomId);
    if (!row) return;
    const keyCopy = Buffer.from(key32Buf);
    const map = JSON.parse(row.epoch_keys_wrapped_json || "{}");
    map[String(epoch)] = protectSecretBlob(keyCopy, this.#wrapKey);
    const nextEpoch = Math.max(Number(row.key_epoch || 1), Number(epoch));
    this.#db
      .prepare("UPDATE social_rooms SET key_epoch = ?, epoch_keys_wrapped_json = ?, updated_at_ms = ? WHERE room_id = ?")
      .run(nextEpoch, JSON.stringify(map), Date.now(), roomId);
    const cacheKey = `${roomId}#${epoch}`;
    const prev = this.#roomEpochKeyCache.get(cacheKey);
    if (prev) zeroBuffer(prev);
    this.#roomEpochKeyCache.set(cacheKey, keyCopy);
  }

  getRoomEpochKey(roomId, epoch) {
    const cacheKey = `${roomId}#${epoch}`;
    const cached = this.#roomEpochKeyCache.get(cacheKey);
    if (cached) return Buffer.from(cached);
    const row = this.#db.prepare("SELECT epoch_keys_wrapped_json FROM social_rooms WHERE room_id = ?").get(roomId);
    if (!row) return null;
    const map = JSON.parse(row.epoch_keys_wrapped_json || "{}");
    const wrapped = map[String(epoch)];
    if (!wrapped) return null;
    const unwrapped = unprotectSecretBlob(wrapped, this.#wrapKey, this.#legacyWrapKey);
    this.#roomEpochKeyCache.set(cacheKey, unwrapped);
    return Buffer.from(unwrapped);
  }

  updateRoomPrefs(roomId, { muted, pinned, updatedAtMs = Date.now() } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (updatedAtMs < room.pref_updated_at_ms) return room;
    const nextMuted = muted !== undefined ? (muted ? 1 : 0) : room.muted ? 1 : 0;
    const nextPinned = pinned !== undefined ? (pinned ? 1 : 0) : room.pinned ? 1 : 0;
    this.#db
      .prepare("UPDATE social_rooms SET muted = ?, pinned = ?, pref_updated_at_ms = ?, updated_at_ms = ? WHERE room_id = ?")
      .run(nextMuted, nextPinned, updatedAtMs, Date.now(), roomId);
    return this.getRoom(roomId);
  }

  markRoomRead(roomId, { readUntilTsMs, readMsgId = null } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const nextTs = Math.max(room.read_until_ts_ms, Number(readUntilTsMs || Date.now()));
    this.#db
      .prepare("UPDATE social_rooms SET read_until_ts_ms = ?, read_msg_id = COALESCE(?, read_msg_id) WHERE room_id = ?")
      .run(nextTs, readMsgId, roomId);
    return this.getRoom(roomId);
  }

  markPeerRead(roomId, { readUntilTsMs, readMsgId = null } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const nextTs = Math.max(room.peer_read_until_ts_ms, Number(readUntilTsMs || 0));
    this.#db
      .prepare(
        "UPDATE social_rooms SET peer_read_until_ts_ms = ?, peer_read_msg_id = COALESCE(?, peer_read_msg_id) WHERE room_id = ?"
      )
      .run(nextTs, readMsgId, roomId);
    return this.getRoom(roomId);
  }

  // ---- Peer Device Certs & Revocation Cache ----

  upsertPeerDeviceCert(cert, { revoked = false, revokedAtMs = null, ownerSigHex = null } = {}) {
    if (!cert?.uid || !cert?.device_id) return;
    this.#db
      .prepare(
        `INSERT INTO social_peer_devices (
          uid, device_id, device_cert_json, revoked, revoked_at_ms, owner_sig_hex, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(uid, device_id) DO UPDATE SET
          device_cert_json = excluded.device_cert_json,
          revoked = MAX(social_peer_devices.revoked, excluded.revoked),
          revoked_at_ms = COALESCE(excluded.revoked_at_ms, social_peer_devices.revoked_at_ms),
          owner_sig_hex = COALESCE(excluded.owner_sig_hex, social_peer_devices.owner_sig_hex),
          updated_at_ms = excluded.updated_at_ms`
      )
      .run(
        cert.uid,
        cert.device_id,
        JSON.stringify(cert),
        revoked ? 1 : 0,
        revokedAtMs,
        ownerSigHex,
        Date.now()
      );
  }

  markPeerDeviceRevoked(uid, deviceId, { revokedAtMs = Date.now(), ownerSigHex = null } = {}) {
    this.#db
      .prepare(
        `INSERT INTO social_peer_devices (
          uid, device_id, device_cert_json, revoked, revoked_at_ms, owner_sig_hex, updated_at_ms
        ) VALUES (?, ?, '{}', 1, ?, ?, ?)
        ON CONFLICT(uid, device_id) DO UPDATE SET
          revoked = 1,
          revoked_at_ms = excluded.revoked_at_ms,
          owner_sig_hex = COALESCE(excluded.owner_sig_hex, social_peer_devices.owner_sig_hex),
          updated_at_ms = excluded.updated_at_ms`
      )
      .run(uid, deviceId, revokedAtMs, ownerSigHex, Date.now());
  }

  getPeerDevice(uid, deviceId) {
    const row = this.#db
      .prepare("SELECT * FROM social_peer_devices WHERE uid = ? AND device_id = ?")
      .get(uid, deviceId);
    if (!row) return null;
    const cert = row.device_cert_json && row.device_cert_json !== "{}" ? JSON.parse(row.device_cert_json) : null;
    return {
      uid: row.uid,
      device_id: row.device_id,
      cert,
      revoked: Boolean(row.revoked),
      revoked_at_ms: row.revoked_at_ms ? Number(row.revoked_at_ms) : null,
      owner_sig_hex: row.owner_sig_hex || null,
    };
  }

  listPeerDevices(uid, { includeRevoked = false } = {}) {
    const sql = includeRevoked
      ? "SELECT * FROM social_peer_devices WHERE uid = ?"
      : "SELECT * FROM social_peer_devices WHERE uid = ? AND revoked = 0";
    return this.#db
      .prepare(sql)
      .all(uid)
      .map((row) => ({
        uid: row.uid,
        device_id: row.device_id,
        cert: row.device_cert_json && row.device_cert_json !== "{}" ? JSON.parse(row.device_cert_json) : null,
        revoked: Boolean(row.revoked),
        revoked_at_ms: row.revoked_at_ms ? Number(row.revoked_at_ms) : null,
        owner_sig_hex: row.owner_sig_hex || null,
      }))
      .filter((d) => includeRevoked || Boolean(d.cert));
  }

  // ---- Permanent Messages, Control Envelopes, Tombstones & Pending Envelopes ----

  getMessageTombstone(roomId, msgId) {
    const row = this.#db
      .prepare("SELECT * FROM social_tombstones WHERE room_id = ? AND kind = 'message' AND target_id = ?")
      .get(roomId, msgId);
    if (!row) return null;
    return {
      room_id: row.room_id,
      kind: row.kind,
      target_id: row.target_id,
      from_uid: row.from_uid || "",
      deleted_at_ms: Number(row.deleted_at_ms || 0),
    };
  }

  listTombstones(entities = [], { ownUidOnly = null, limit = 64 } = {}) {
    const out = [];
    for (const rid of entities) {
      const rows = ownUidOnly
        ? this.#db
            .prepare(
              "SELECT * FROM social_tombstones WHERE room_id = ? AND kind = 'message' AND from_uid = ? ORDER BY deleted_at_ms DESC LIMIT ?"
            )
            .all(rid, ownUidOnly, limit)
        : this.#db
            .prepare("SELECT * FROM social_tombstones WHERE room_id = ? AND kind = 'message' ORDER BY deleted_at_ms DESC LIMIT ?")
            .all(rid, limit);
      for (const r of rows) {
        out.push({
          kind: "message",
          target_id: r.target_id,
          room_id: r.room_id,
          deleted_at_ms: Number(r.deleted_at_ms || 0),
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  recordSeenControlEnvelope(envelope) {
    if (!envelope?.target_entity || !envelope?.msg_id) return;
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO social_seen_control_envelopes (
          room_id, msg_id, created_at_ms, plain_sha256
        ) VALUES (?, ?, ?, ?)`
      )
      .run(
        String(envelope.target_entity),
        String(envelope.msg_id),
        Number(envelope.created_at_ms || Date.now()),
        String(envelope.plain_sha256 || "")
      );
  }

  hasSeenControlEnvelope(roomId, msgId) {
    return Boolean(
      this.#db
        .prepare("SELECT 1 FROM social_seen_control_envelopes WHERE room_id = ? AND msg_id = ?")
        .get(roomId, msgId)
    );
  }

  saveMessage({ envelope, plain, deliveryStage = 1 }) {
    const roomId = envelope.target_entity;
    const msgId = envelope.msg_id;
    const fromUid = String(envelope.from_uid || "");
    const createdAtMs = Number(envelope.created_at_ms || Date.now());
    const existed = this.#db
      .prepare("SELECT 1 FROM social_messages WHERE room_id = ? AND msg_id = ?")
      .get(roomId, msgId);
    // Out-of-order offline recall protection: if a valid recall tombstone arrived before the message,
    // immediately persist as recalled = 1!
    const tomb = this.getMessageTombstone(roomId, msgId);
    const alreadyRecalled = Boolean(tomb && (!tomb.from_uid || tomb.from_uid === fromUid));

    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      this.#db
        .prepare(
          `INSERT INTO social_messages (
            room_id, msg_id, dedupe_key, from_uid, from_peer, origin_kind,
            enc_scheme, key_epoch, created_at_ms, node_seq, delivery_stage,
            recalled, plain_json, raw_envelope_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(room_id, msg_id) DO UPDATE SET
            node_seq = MAX(social_messages.node_seq, excluded.node_seq),
            delivery_stage = MAX(social_messages.delivery_stage, excluded.delivery_stage),
            recalled = MAX(social_messages.recalled, excluded.recalled)`
        )
        .run(
          roomId,
          msgId,
          String(envelope.dedupe_key || ""),
          fromUid,
          String(envelope.from_peer || ""),
          String(envelope.origin_kind || "human_peer"),
          String(envelope.enc_scheme || "dm_e2ee_v2"),
          Number(envelope.key_epoch || 1),
          createdAtMs,
          Number(envelope.node_seq || 0),
          Number(deliveryStage || 1),
          alreadyRecalled ? 1 : 0,
          JSON.stringify(plain ?? {}),
          JSON.stringify(envelope)
        );
      if (Array.isArray(plain?.attachments) && plain.attachments.length > 0) {
        const insAtt = this.#db.prepare(
          `INSERT OR REPLACE INTO social_attachment_index (
            bundle_id, room_id, msg_id, att_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?)`
        );
        for (const att of plain.attachments) {
          if (att && typeof att.bundle_id === "string" && att.bundle_id.trim()) {
            insAtt.run(att.bundle_id.trim(), roomId, msgId, JSON.stringify(att), createdAtMs);
          }
        }
      }
      this.#db.prepare("DELETE FROM social_pending_envelopes WHERE room_id = ? AND msg_id = ?").run(roomId, msgId);
      this.#db
        .prepare("UPDATE social_rooms SET updated_at_ms = MAX(updated_at_ms, ?) WHERE room_id = ?")
        .run(createdAtMs, roomId);
      this.#db.exec("COMMIT;");
    } catch (err) {
      try { this.#db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
    return { inserted: !existed, recalled: alreadyRecalled };
  }

  updateMessageDeliveryStage(roomId, msgId, stage) {
    this.#db
      .prepare("UPDATE social_messages SET delivery_stage = MAX(delivery_stage, ?) WHERE room_id = ? AND msg_id = ?")
      .run(Number(stage || 1), roomId, msgId);
  }

  recallMessage(roomId, msgId, deletedAtMsOrOpts = Date.now()) {
    const opts =
      typeof deletedAtMsOrOpts === "object" && deletedAtMsOrOpts !== null
        ? deletedAtMsOrOpts
        : { deletedAtMs: Number(deletedAtMsOrOpts || Date.now()), fromUid: "", cloudDeleted: false };
    const deletedAtMs = Number(opts.deletedAtMs || Date.now());
    const fromUid = String(opts.fromUid || "");
    const cloudDeleted = opts.cloudDeleted ? 1 : 0;
    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      this.#db.prepare("UPDATE social_messages SET recalled = 1 WHERE room_id = ? AND msg_id = ?").run(roomId, msgId);
      this.#db
        .prepare(
          `INSERT INTO social_tombstones (room_id, kind, target_id, from_uid, cloud_deleted, deleted_at_ms)
           VALUES (?, 'message', ?, ?, ?, ?)
           ON CONFLICT(room_id, kind, target_id) DO UPDATE SET
             from_uid = CASE WHEN excluded.from_uid != '' THEN excluded.from_uid ELSE social_tombstones.from_uid END,
             cloud_deleted = MAX(social_tombstones.cloud_deleted, excluded.cloud_deleted),
             deleted_at_ms = MAX(social_tombstones.deleted_at_ms, excluded.deleted_at_ms)`
        )
        .run(roomId, msgId, fromUid, cloudDeleted, deletedAtMs);
      this.#db.exec("COMMIT;");
    } catch (err) {
      try { this.#db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }

  savePendingEnvelope(envelope, reason) {
    const now = Date.now();
    const roomId = String(envelope.target_entity);
    const msgId = String(envelope.msg_id);
    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO social_pending_envelopes (
            room_id, msg_id, reason, raw_envelope_json, received_at_ms
          ) VALUES (?, ?, ?, ?, ?)`
        )
        .run(roomId, msgId, String(reason || "pending"), JSON.stringify(envelope), now);
      // Bounded pending queue: prune >14d TTL, >128 per room, >1024 global
      this.#db.prepare("DELETE FROM social_pending_envelopes WHERE received_at_ms < ?").run(now - PENDING_TTL_MS);
      this.#db
        .prepare(
          `DELETE FROM social_pending_envelopes WHERE room_id = ? AND msg_id NOT IN (
            SELECT msg_id FROM social_pending_envelopes WHERE room_id = ? ORDER BY received_at_ms DESC LIMIT ?
          )`
        )
        .run(roomId, roomId, PENDING_MAX_PER_ROOM);
      const totalRow = this.#db.prepare("SELECT COUNT(*) AS cnt FROM social_pending_envelopes").get();
      if (Number(totalRow?.cnt || 0) > PENDING_MAX_GLOBAL) {
        const overflow = Number(totalRow.cnt) - PENDING_MAX_GLOBAL;
        this.#db
          .prepare(
            `DELETE FROM social_pending_envelopes WHERE rowid IN (
              SELECT rowid FROM social_pending_envelopes ORDER BY received_at_ms ASC LIMIT ?
            )`
          )
          .run(overflow);
      }
      this.#db.exec("COMMIT;");
    } catch (err) {
      try { this.#db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }

  deletePendingEnvelope(roomId, msgId) {
    if (!roomId || !msgId) return;
    this.#db.prepare("DELETE FROM social_pending_envelopes WHERE room_id = ? AND msg_id = ?").run(roomId, msgId);
  }

  listPendingEnvelopes(roomId = null) {
    const rows = roomId
      ? this.#db.prepare("SELECT * FROM social_pending_envelopes WHERE room_id = ? ORDER BY received_at_ms ASC").all(roomId)
      : this.#db.prepare("SELECT * FROM social_pending_envelopes ORDER BY received_at_ms ASC").all();
    return rows.map((r) => ({
      room_id: r.room_id,
      msg_id: r.msg_id,
      reason: r.reason,
      envelope: JSON.parse(r.raw_envelope_json),
      received_at_ms: Number(r.received_at_ms),
    }));
  }

  /**
   * Projects a stored social message into `CleanMessageView` with mandatory `is_self` / `origin_kind` normalization
   * (Plan §5.1.3): self-sent messages render on the right (`human_owner`), peer messages on the left (`human_peer`).
   */
  formatCleanSocialMessage(row, selfUid, room = null) {
    const plain = JSON.parse(row.plain_json || "{}");
    const isSelf = Boolean(selfUid && row.from_uid === selfUid);
    const normalizedOriginKind =
      row.origin_kind === "agent_in_room" ? "agent_in_room" : isSelf ? "human_owner" : "human_peer";
    const peerReadTs = room ? Number(room.peer_read_until_ts_ms || 0) : 0;
    const isPeerRead = isSelf && peerReadTs >= Number(row.created_at_ms || 0);
    const rawAttachments = Array.isArray(plain.attachments) ? plain.attachments : [];
    const attachments = rawAttachments.map((att) => {
      const bid = String(att.bundle_id || "");
      const mediaPath = bid ? `/api/v1/social/media/${encodeURIComponent(bid)}` : null;
      return {
        att_id: att.att_id || bid,
        file_id: bid,
        bundle_id: bid,
        node_id: att.node_id || "",
        kind: att.kind || "file",
        name: att.name || "attachment",
        mime_type: att.mime || "application/octet-stream",
        bytes: Number(att.bytes || 0),
        width: att.width ?? null,
        height: att.height ?? null,
        duration_ms: att.duration_ms ?? null,
        has_thumb: Boolean(att.thumb_webp_b64),
        thumb_data_url: att.thumb_webp_b64 ? `data:image/webp;base64,${att.thumb_webp_b64}` : null,
        url: mediaPath,
        preview_url: mediaPath,
      };
    });
    const isRecalled = Boolean(row.recalled);
    const visibleAttachments = isRecalled ? [] : attachments;
    const voiceAtt = visibleAttachments.find((a) => a.kind === "voice") ?? null;
    const visibleSticker = isRecalled ? null : plain.sticker ?? null;
    const visibleReplyPreview = isRecalled ? null : plain.reply_preview ?? null;
    const createdAtMs = Number(row.created_at_ms);
    return {
      msg_id: row.msg_id,
      entity_id: row.room_id,
      target_entity: row.room_id,
      logical_entity: row.room_id,
      from_peer: row.from_peer,
      sender_uid: row.from_uid,
      is_self: isSelf,
      origin_kind: normalizedOriginKind,
      created_at_ms: createdAtMs,
      local_cursor_seq: createdAtMs,
      node_seq: Number(row.node_seq || 0),
      body: isRecalled ? "" : String(plain.body ?? ""),
      recalled: isRecalled,
      in_reply_to: isRecalled ? null : plain.in_reply_to ?? null,
      reply_preview: visibleReplyPreview,
      sticker: visibleSticker,
      attachments: visibleAttachments,
      delivery_stage: Number(row.delivery_stage || 1),
      peer_read: isPeerRead,
      meta: {
        kind: row.room_id.startsWith("room:") ? "room" : "friend",
        enc_scheme: row.enc_scheme,
        key_epoch: Number(row.key_epoch || 1),
        sender_profile: plain.sender_profile ?? null,
        ...(visibleAttachments.length > 0 ? { attachments: visibleAttachments } : {}),
        ...(visibleSticker ? { sticker: visibleSticker } : {}),
        ...(visibleReplyPreview ? { reply_preview: visibleReplyPreview } : {}),
        ...(voiceAtt
          ? {
              voice: {
                file_id: voiceAtt.file_id,
                url: voiceAtt.url,
                duration_ms: voiceAtt.duration_ms,
                mime_type: voiceAtt.mime_type,
              },
            }
          : {}),
      },
    };
  }

  listMessages(roomId, { selfUid, limit = 50, beforeMs = null, sinceMs = null } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const room = this.getRoom(roomId);
    let rows;
    if (sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs))) {
      rows = this.#db
        .prepare(
          "SELECT * FROM social_messages WHERE room_id = ? AND created_at_ms > ? ORDER BY created_at_ms ASC, msg_id ASC LIMIT ?"
        )
        .all(roomId, Number(sinceMs), cap);
    } else if (beforeMs !== null && beforeMs !== undefined && Number.isFinite(Number(beforeMs))) {
      rows = this.#db
        .prepare(
          "SELECT * FROM social_messages WHERE room_id = ? AND created_at_ms < ? ORDER BY created_at_ms DESC, msg_id DESC LIMIT ?"
        )
        .all(roomId, Number(beforeMs), cap)
        .reverse();
    } else {
      rows = this.#db
        .prepare("SELECT * FROM social_messages WHERE room_id = ? ORDER BY created_at_ms DESC, msg_id DESC LIMIT ?")
        .all(roomId, cap)
        .reverse();
    }
    return rows.map((r) => this.formatCleanSocialMessage(r, selfUid, room));
  }

  getMessageById(roomId, msgId, selfUid) {
    const row = this.#db
      .prepare("SELECT * FROM social_messages WHERE room_id = ? AND msg_id = ?")
      .get(roomId, msgId);
    if (!row) return null;
    return this.formatCleanSocialMessage(row, selfUid, this.getRoom(roomId));
  }

  getRawMessageRow(roomId, msgId) {
    return this.#db.prepare("SELECT * FROM social_messages WHERE room_id = ? AND msg_id = ?").get(roomId, msgId) ?? null;
  }

  listRoomMessagesInBucket(roomId, bucketId, nowMs = Date.now()) {
    const cutoff = nowMs - SOCIAL_RANGE_WINDOW_MS;
    const minTs = Math.max(cutoff, Number(bucketId) * BUCKET_MS);
    const maxTs = (Number(bucketId) + 1) * BUCKET_MS;
    const rows = this.#db
      .prepare(
        "SELECT msg_id, created_at_ms, raw_envelope_json FROM social_messages WHERE room_id = ? AND created_at_ms >= ? AND created_at_ms < ?"
      )
      .all(roomId, minTs, maxTs);
    return rows.map((r) => ({
      msg_id: r.msg_id,
      created_at_ms: Number(r.created_at_ms),
      envelope: JSON.parse(r.raw_envelope_json),
    }));
  }

  hasMessage(roomId, msgId) {
    return Boolean(this.#db.prepare("SELECT 1 FROM social_messages WHERE room_id = ? AND msg_id = ?").get(roomId, msgId));
  }

  listAllActiveRoomIds(selfUid) {
    const ids = new Set();
    if (selfUid) ids.add(`u:${selfUid}`);
    for (const c of this.listContacts({ includeRemoved: false })) {
      if (!c.blocked && c.dm_id) ids.add(c.dm_id);
    }
    const rows = this.#db.prepare("SELECT room_id FROM social_rooms").all();
    for (const r of rows) {
      if (r.room_id && (r.room_id.startsWith("dm:") || r.room_id.startsWith("room:"))) {
        const contact = this.getContactByDmId(r.room_id);
        if (contact && (contact.removed || contact.blocked)) continue;
        ids.add(r.room_id);
      }
    }
    return [...ids];
  }

  searchMessages({ query, roomId = null, selfUid = "", limit = 50 } = {}) {
    const terms = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    if (terms.length === 0) return [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = roomId
      ? this.#db
          .prepare("SELECT * FROM social_messages WHERE room_id = ? AND recalled = 0 ORDER BY created_at_ms DESC LIMIT 1000")
          .all(roomId)
      : this.#db
          .prepare("SELECT * FROM social_messages WHERE recalled = 0 ORDER BY created_at_ms DESC LIMIT 1500")
          .all();
    const out = [];
    for (const r of rows) {
      const contact = this.getContactByDmId(r.room_id);
      if (contact && (contact.removed || contact.blocked)) continue;
      const p = JSON.parse(r.plain_json || "{}");
      const body = typeof p.body === "string" ? p.body : "";
      const attNames = Array.isArray(p.attachments) ? p.attachments.map((a) => a?.name || "").join(" ") : "";
      const hay = `${body}\n${attNames}`.toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
      out.push({
        msg_id: r.msg_id,
        entity_id: r.room_id,
        body: body.length > 600 ? `${body.slice(0, 597)}...` : body,
        sender_title: r.from_uid === selfUid ? "我" : contact?.alias || contact?.display_name || r.from_uid,
        origin_kind: r.from_uid === selfUid ? "human_owner" : "human_peer",
        created_at_ms: Number(r.created_at_ms || 0),
        local_cursor_seq: Number(r.created_at_ms || 0),
        floor_number: null,
      });
      if (out.length >= cap) break;
    }
    return out;
  }

  /**
   * Builds `directory#sections.friends[]` strictly using canonical `dm:<min>:<max>` entity_ids
   * and unread count strictly counting `from_uid != self_uid`.
   */
  buildFriendDirectoryEntries(selfUid) {
    const contacts = this.listContacts({ includeRemoved: false });
    const out = [];
    for (const c of contacts) {
      const room = this.getRoom(c.dm_id);
      const readTs = room ? Number(room.read_until_ts_ms || 0) : 0;
      const unreadRow = this.#db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM social_messages WHERE room_id = ? AND from_uid != ? AND created_at_ms > ? AND recalled = 0"
        )
        .get(c.dm_id, selfUid || "", readTs);
      const lastRow = this.#db
        .prepare("SELECT * FROM social_messages WHERE room_id = ? ORDER BY created_at_ms DESC, msg_id DESC LIMIT 1")
        .get(c.dm_id);
      let lastPreview = "";
      let lastMessageAtMs = c.updated_at_ms;
      if (lastRow) {
        lastMessageAtMs = Number(lastRow.created_at_ms || 0);
        if (lastRow.recalled) {
          lastPreview = "[已撤回]";
        } else {
          const p = JSON.parse(lastRow.plain_json || "{}");
          if (typeof p.body === "string" && p.body.trim()) {
            lastPreview = p.body.trim().slice(0, 120);
          } else if (p.sticker) {
            lastPreview = `[表情] ${p.sticker.label || ""}`.trim();
          } else if (Array.isArray(p.attachments) && p.attachments.length > 0) {
            const firstKind = p.attachments[0]?.kind || "file";
            lastPreview =
              firstKind === "image" ? "[图片]" : firstKind === "voice" ? "[语音]" : `[文件] ${p.attachments[0]?.name || ""}`.trim();
          }
        }
      }
      out.push({
        entity_id: c.dm_id,
        kind: "friend",
        peer_uid: c.peer_uid,
        display_name: c.display_name || c.peer_uid,
        alias: c.alias,
        title: c.alias || c.display_name || c.peer_uid,
        avatar_url: c.avatar_webp_b64 ? `data:image/webp;base64,${c.avatar_webp_b64}` : null,
        online: c.online,
        blocked: c.blocked,
        unread_count: Number(unreadRow?.cnt || 0),
        muted: room ? room.muted : false,
        pinned: room ? room.pinned : false,
        key_epoch: room ? room.key_epoch : 1,
        last_message_at_ms: lastMessageAtMs,
        last_preview: lastPreview,
      });
    }
    out.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.last_message_at_ms || 0) - (a.last_message_at_ms || 0);
    });
    return out;
  }

  // ---- Social RangeSync Digest Helper ----

  buildSocialRangeSyncSummary(entities, { nowMs = Date.now(), windowMs = SOCIAL_RANGE_WINDOW_MS } = {}) {
    const cutoff = nowMs - Math.max(60_000, Number(windowMs) || SOCIAL_RANGE_WINDOW_MS);
    const totalXor = Buffer.alloc(32, 0);
    const bucketMap = new Map();
    const bucketIdsMap = new Map();
    const seenPairs = new Set();
    let totalCount = 0;

    const addItem = (roomId, msgId, createdAtMs, plainSha256) => {
      const key = `${roomId}\0${msgId}`;
      if (seenPairs.has(key)) return;
      seenPairs.add(key);
      const digest = computeItemDigestBytes(msgId, plainSha256 ?? "");
      xorDigestInto(totalXor, digest);
      totalCount += 1;
      const bucketId = Math.floor(Number(createdAtMs) / BUCKET_MS);
      let entry = bucketMap.get(bucketId);
      if (!entry) {
        entry = { count: 0, xor: Buffer.alloc(32, 0) };
        bucketMap.set(bucketId, entry);
      }
      entry.count += 1;
      xorDigestInto(entry.xor, digest);
      let idSet = bucketIdsMap.get(bucketId);
      if (!idSet) {
        idSet = new Set();
        bucketIdsMap.set(bucketId, idSet);
      }
      idSet.add(msgId);
    };

    for (const rid of entities) {
      // 1. Messages still present on cloud (exclude only tombstones confirmed physically deleted on cloud;
      //    a message recalled purely via E2EE dm_recall whose peer hasn't pushed a cloud tombstone still exists
      //    in cloud SOCIAL_ENV_BY_ROOM_TABLE, so keeping its digest avoids infinite diff/refetch loops!)
      const rows = this.#db
        .prepare(
          `SELECT m.msg_id, m.created_at_ms, m.raw_envelope_json
           FROM social_messages m
           WHERE m.room_id = ? AND m.created_at_ms >= ?
             AND NOT EXISTS (
               SELECT 1 FROM social_tombstones t
               WHERE t.room_id = m.room_id AND t.kind = 'message' AND t.target_id = m.msg_id AND t.cloud_deleted = 1
             )`
        )
        .all(rid, cutoff);
      for (const row of rows) {
        const env = JSON.parse(row.raw_envelope_json);
        addItem(rid, env.msg_id, row.created_at_ms, env.plain_sha256 ?? "");
      }
      // 2. Consumed control / account_sync_v2 envelopes (which also live in cloud SOCIAL_ENV_BY_ROOM_TABLE)
      const ctrlRows = this.#db
        .prepare(
          "SELECT msg_id, created_at_ms, plain_sha256 FROM social_seen_control_envelopes WHERE room_id = ? AND created_at_ms >= ?"
        )
        .all(rid, cutoff);
      for (const crow of ctrlRows) {
        addItem(rid, crow.msg_id, crow.created_at_ms, crow.plain_sha256 ?? "");
      }
    }

    const buckets = [...bucketMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([bucket_id, info]) => ({
        bucket_id,
        count: info.count,
        xor_hex: info.xor.toString("hex"),
      }));
    return {
      total_count: totalCount,
      total_xor_hex: totalCount > 0 ? totalXor.toString("hex") : ZERO_XOR_HEX,
      buckets,
      bucketIdsMap,
    };
  }

  getEnvelopesByIdsForRooms(entities, msgIds) {
    if (!Array.isArray(entities) || entities.length === 0 || !Array.isArray(msgIds) || msgIds.length === 0) return [];
    const wantSet = new Set(msgIds);
    const out = [];
    const stmt = this.#db.prepare(
      `SELECT m.msg_id, m.raw_envelope_json FROM social_messages m
       WHERE m.room_id = ? AND m.msg_id = ? AND m.recalled = 0
         AND NOT EXISTS (
           SELECT 1 FROM social_tombstones t
           WHERE t.room_id = m.room_id AND t.kind = 'message' AND t.target_id = m.msg_id
         )`
    );
    for (const rid of entities) {
      for (const mid of wantSet) {
        const row = stmt.get(rid, mid);
        if (row?.raw_envelope_json) {
          out.push(JSON.parse(row.raw_envelope_json));
        }
      }
    }
    return out;
  }

  // ---- O(1) Social Attachment Metadata Index & Local Decrypted Media Store with LRU Budget ----

  getAttachmentIndex(bundleId) {
    const bid = String(bundleId ?? "").trim();
    if (!bid) return null;
    const row = this.#db
      .prepare(
        `SELECT a.bundle_id, a.room_id, a.msg_id, a.att_json, COALESCE(m.recalled, 0) AS recalled
         FROM social_attachment_index a
         LEFT JOIN social_messages m ON m.room_id = a.room_id AND m.msg_id = a.msg_id
         WHERE a.bundle_id = ?`
      )
      .get(bid);
    if (row) {
      return {
        bundle_id: row.bundle_id,
        room_id: row.room_id,
        msg_id: row.msg_id,
        att: JSON.parse(row.att_json),
        recalled: Boolean(row.recalled),
      };
    }
    // Legacy backfill fallback for pre-index DBs (scan SQLite LIKE on plain_json)
    const msgRow = this.#db
      .prepare("SELECT room_id, msg_id, recalled, created_at_ms, plain_json FROM social_messages WHERE plain_json LIKE ? LIMIT 5")
      .all(`%${bid}%`);
    for (const r of msgRow) {
      const p = JSON.parse(r.plain_json || "{}");
      const hit = (Array.isArray(p.attachments) ? p.attachments : []).find((x) => x && x.bundle_id === bid);
      if (hit) {
        this.#db
          .prepare(
            "INSERT OR REPLACE INTO social_attachment_index (bundle_id, room_id, msg_id, att_json, created_at_ms) VALUES (?, ?, ?, ?, ?)"
          )
          .run(bid, r.room_id, r.msg_id, JSON.stringify(hit), Number(r.created_at_ms || Date.now()));
        return {
          bundle_id: bid,
          room_id: r.room_id,
          msg_id: r.msg_id,
          att: hit,
          recalled: Boolean(r.recalled),
        };
      }
    }
    return null;
  }

  pinMedia(bundleId) {
    const bid = String(bundleId ?? "").trim();
    if (!bid) return;
    this.#pinnedMediaCounts.set(bid, (this.#pinnedMediaCounts.get(bid) || 0) + 1);
  }

  unpinMedia(bundleId) {
    const bid = String(bundleId ?? "").trim();
    if (!bid) return;
    const next = (this.#pinnedMediaCounts.get(bid) || 0) - 1;
    if (next <= 0) this.#pinnedMediaCounts.delete(bid);
    else this.#pinnedMediaCounts.set(bid, next);
  }

  saveMediaFile({
    bundleId,
    roomId,
    nodeId = "",
    name = "file",
    mime = "application/octet-stream",
    kind = "file",
    plainBytes,
    plainSha256 = "",
    bundleSha256 = "",
    thumbWebpB64 = null,
    durationMs = null,
    width = null,
    height = null,
    buffer,
  }) {
    const bid = String(bundleId);
    // Use SHA-256 hash of bundleId as disk filename (physically eliminates any path traversal)
    const diskName = `${sha256Hex(bid)}.bin`;
    const localPath = path.join(this.#mediaDir, diskName);
    const tmpPath = `${localPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, localPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO social_media (
          bundle_id, room_id, node_id, name, mime, kind, plain_bytes,
          plain_sha256, bundle_sha256, local_path, thumb_webp_b64,
          duration_ms, width, height, last_accessed_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        bid,
        roomId,
        nodeId,
        String(name || "file").slice(0, 180),
        String(mime || "application/octet-stream").slice(0, 120),
        String(kind || "file").slice(0, 32),
        Number(plainBytes ?? buffer.length),
        plainSha256,
        bundleSha256,
        localPath,
        thumbWebpB64,
        durationMs,
        width,
        height,
        now,
        now
      );
    // Protect the newly saved bundleId from self-eviction even if file > budget
    this.#evictMediaLruIfNeeded(new Set([bid]));
    return this.getMediaMeta(bid);
  }

  getMediaMeta(bundleId) {
    const row = this.#db.prepare("SELECT * FROM social_media WHERE bundle_id = ?").get(bundleId);
    if (!row) return null;
    if (!fs.existsSync(row.local_path)) {
      this.#db.prepare("DELETE FROM social_media WHERE bundle_id = ?").run(bundleId);
      return null;
    }
    this.#db.prepare("UPDATE social_media SET last_accessed_ms = ? WHERE bundle_id = ?").run(Date.now(), bundleId);
    return {
      bundle_id: row.bundle_id,
      room_id: row.room_id,
      node_id: row.node_id,
      name: row.name,
      mime: row.mime,
      kind: row.kind,
      plain_bytes: Number(row.plain_bytes || 0),
      plain_sha256: row.plain_sha256,
      bundle_sha256: row.bundle_sha256,
      local_path: row.local_path,
      thumb_webp_b64: row.thumb_webp_b64 || null,
      duration_ms: row.duration_ms ?? null,
      width: row.width ?? null,
      height: row.height ?? null,
    };
  }

  #evictMediaLruIfNeeded(protectedIds = new Set()) {
    const sumRow = this.#db.prepare("SELECT COALESCE(SUM(plain_bytes), 0) AS total FROM social_media").get();
    let total = Number(sumRow?.total || 0);
    if (total <= this.#mediaBudgetBytes) return;
    const rows = this.#db.prepare("SELECT bundle_id, plain_bytes, local_path FROM social_media ORDER BY last_accessed_ms ASC").all();
    for (const r of rows) {
      if (total <= this.#mediaBudgetBytes) break;
      if (protectedIds.has(r.bundle_id) || (this.#pinnedMediaCounts.get(r.bundle_id) || 0) > 0) {
        continue;
      }
      try {
        if (r.local_path && fs.existsSync(r.local_path)) fs.unlinkSync(r.local_path);
      } catch {
        // ignore
      }
      this.#db.prepare("DELETE FROM social_media WHERE bundle_id = ?").run(r.bundle_id);
      total -= Number(r.plain_bytes || 0);
    }
  }
}
