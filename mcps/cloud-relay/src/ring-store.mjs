import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BUCKET_MS,
  DEFAULT_RING_TTL_MS,
  ZERO_XOR_HEX,
  createRelayError,
  shouldAdvanceStateTrack,
} from "./protocol.mjs";
import { computeItemDigestBytes, computeStateDigestBytes, xorDigestInto } from "./crypto.mjs";
import { validateAvatarDataUrl, validateAvatarEntityId } from "./gateway/profile-avatars.mjs";

const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_MAX_SYSTEM_CONTROL_ENTRIES = 512;
const DEFAULT_MAX_SYSTEM_CONTROL_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap for any residual system_control rows
const IGNORED_EPHEMERAL_TTL_MS = 16 * 24 * 60 * 60 * 1000; // 16 days (> 7d owner & 14d tenant cloud retention)
const IGNORED_EPHEMERAL_MAX_ROWS = 16_384;
const EPHEMERAL_ENV_SQL_WHERE =
  "(origin_kind = 'system_control' OR target_entity = 'L_catlink_rpc' OR target_entity LIKE 'L_catlink_rpc:%' OR (target_entity = 'L_catlink_owner_sync' AND (msg_id LIKE 'msg_thumb_%' OR msg_id LIKE 'msg_avatar_%' OR msg_id LIKE 'msg_prof_%')))";
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // Prevent future-clock LWW lockouts
const AVATAR_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days LWW tombstone retention
const DEFAULT_MAX_OWNER_AVATARS = 1024;
const MAX_OWNER_AVATAR_TOMBSTONES = 2048;
const PROFILE_HISTORY_META_KEY = "catlink_owner_profile_history";
const MAX_PROFILE_HISTORY_ENTRIES = 5;
const MAX_PROFILE_HISTORY_TOTAL_BYTES = 6 * 1024 * 1024; // 6 MiB rolling cap (preserves 5 full 1 MiB snapshots)
const DEFAULT_MAX_FILE_ORIGIN_REFS = 10_000;

const STRUCTURED_PROFILE_SCHEMA_KEYS = [
  "owner_avatar_data_url",
  "entity_avatars",
  "entity_aliases",
  "custom_stickers",
  "my_contact_ids",
  "pinned_entities",
  "theme_mode",
];

const DEFAULT_SYSTEM_PINNED_ENTITIES = new Set(["owner:inbox", "owner:transfer"]);

function assessProfileRichness(profile) {
  const emptyFlags = {
    ownerAvatar: false,
    entityAvatars: false,
    entityAliases: false,
    entityNotes: false,
    customStickers: false,
    myContacts: false,
    nonDefaultPinned: false,
  };
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    return {
      flags: emptyFlags,
      coreCategories: 0,
      totalCategories: 0,
      totalRichItems: 0,
      hasAvatar: false,
      hasStructuredSchemaKeys: false,
    };
  }
  let coreCategories = 0;
  let totalRichItems = 0;
  const ownerAv = profile.owner_avatar_data_url ?? profile.avatar_data_url;
  const hasOwnerAvatar = typeof ownerAv === "string" && ownerAv.trim().length > 64;
  if (hasOwnerAvatar) {
    coreCategories += 1;
    totalRichItems += 1;
  }
  const entAvCount =
    profile.entity_avatars && typeof profile.entity_avatars === "object" && !Array.isArray(profile.entity_avatars)
      ? Object.keys(profile.entity_avatars).length
      : 0;
  if (entAvCount > 0) {
    coreCategories += 1;
    totalRichItems += entAvCount;
  }
  const entAliasCount =
    profile.entity_aliases && typeof profile.entity_aliases === "object" && !Array.isArray(profile.entity_aliases)
      ? Object.keys(profile.entity_aliases).length
      : 0;
  if (entAliasCount > 0) {
    coreCategories += 1;
    totalRichItems += entAliasCount;
  }
  const entNotesCount =
    profile.entity_notes && typeof profile.entity_notes === "object" && !Array.isArray(profile.entity_notes)
      ? Object.keys(profile.entity_notes).length
      : 0;
  if (entNotesCount > 0) {
    coreCategories += 1;
    totalRichItems += entNotesCount;
  }
  const stickerCount = Array.isArray(profile.custom_stickers) ? profile.custom_stickers.length : 0;
  if (stickerCount > 0) {
    coreCategories += 1;
    totalRichItems += stickerCount;
  }
  const contactCount = Array.isArray(profile.my_contact_ids) ? profile.my_contact_ids.length : 0;
  if (contactCount > 0) {
    coreCategories += 1;
    totalRichItems += contactCount;
  }
  const nonDefaultPinnedCount = Array.isArray(profile.pinned_entities)
    ? profile.pinned_entities.filter((id) => typeof id === "string" && !DEFAULT_SYSTEM_PINNED_ENTITIES.has(id)).length
    : 0;

  let schemaKeyCount = 0;
  for (const k of STRUCTURED_PROFILE_SCHEMA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(profile, k)) schemaKeyCount += 1;
  }
  const flags = {
    ownerAvatar: hasOwnerAvatar,
    entityAvatars: entAvCount > 0,
    entityAliases: entAliasCount > 0,
    entityNotes: entNotesCount > 0,
    customStickers: stickerCount > 0,
    myContacts: contactCount > 0,
    nonDefaultPinned: nonDefaultPinnedCount > 0,
  };
  return {
    flags,
    counts: {
      ownerAvatar: hasOwnerAvatar ? 1 : 0,
      entityAvatars: entAvCount,
      entityAliases: entAliasCount,
      entityNotes: entNotesCount,
      customStickers: stickerCount,
      myContacts: contactCount,
    },
    coreCategories,
    totalCategories: coreCategories + (nonDefaultPinnedCount > 0 ? 1 : 0),
    totalRichItems,
    hasAvatar: hasOwnerAvatar || entAvCount >= 2,
    // Require >= 4 canonical v2 schema keys (aligned with client profileSyncGuard)
    hasStructuredSchemaKeys: schemaKeyCount >= 4,
  };
}

function isDestructiveProfileWipe(currentProfile, nextProfile, { allowedEmptyCategories = [] } = {}) {
  const cur = assessProfileRichness(currentProfile);
  if (cur.totalCategories === 0) return false;
  const next = assessProfileRichness(nextProfile);

  const allowedSet = new Set(
    (Array.isArray(allowedEmptyCategories) ? allowedEmptyCategories : []).map((x) => {
      const s = String(x ?? "").trim();
      if (s === "custom_stickers") return "customStickers";
      if (s === "entity_avatars") return "entityAvatars";
      if (s === "entity_aliases") return "entityAliases";
      return s;
    })
  );
  const coreKeys = ["ownerAvatar", "entityAvatars", "entityAliases", "entityNotes", "customStickers", "myContacts"];
  let wipedCoreCategories = 0;
  let effectiveCoreCategories = 0;
  let effectiveRichItems = 0;
  let effectiveHasAvatar = false;
  for (const k of coreKeys) {
    if (allowedSet.has(k)) continue;
    if (cur.flags[k]) {
      effectiveCoreCategories += 1;
      effectiveRichItems += Number(cur.counts?.[k] ?? 0);
      if (k === "ownerAvatar" || (k === "entityAvatars" && Number(cur.counts?.[k] ?? 0) >= 2)) {
        effectiveHasAvatar = true;
      }
      if (!next.flags[k]) wipedCoreCategories += 1;
    }
  }
  const pinnedAllowed = allowedSet.has("nonDefaultPinned");
  const wipedAny = wipedCoreCategories + (!pinnedAllowed && cur.flags.nonDefaultPinned && !next.flags.nonDefaultPinned ? 1 : 0);

  // Case 1: Partial / skeleton payload (e.g. `{ display_name: "staging-check" }`) stripping any populated asset category
  if (!next.hasStructuredSchemaKeys && wipedAny >= 1) {
    return true;
  }
  // Case 2: Sweeping wipe of >= 2 distinct core asset categories in a single save
  // (blocks fresh client blanking avatars/aliases/stickers even if it kept 1 contact or default pinned_entities!)
  if (wipedCoreCategories >= 2) {
    return true;
  }
  // Case 3: Single remaining non-exempt substantial asset category (owner avatar, >=2 entity avatars, or >=3 items) wiped to zero at once
  if (effectiveCoreCategories === 1 && wipedCoreCategories === 1 && (effectiveHasAvatar || effectiveRichItems >= 3)) {
    return true;
  }
  return false;
}

export function computeBucketId(createdAtMs) {
  return Math.floor(Number(createdAtMs) / BUCKET_MS);
}

export class RelayRingStore {
  #db;
  #dbPath;
  #maxEntries;
  #maxBytes;
  #maxSystemControlEntries;
  #maxSystemControlBytes;
  #ttlMs;
  #closed = false;
  #stmts;
  #cachedCount = null;
  #cachedTotalBytes = null;

  constructor(options = {}) {
    const dbPath = typeof options === "string" ? options : options.dbPath ?? ":memory:";
    this.#dbPath = dbPath;
    this.#maxEntries = Number(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#maxBytes = Number(options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.#maxSystemControlEntries = Math.max(
      0,
      Number(options.maxSystemControlEntries ?? Math.min(DEFAULT_MAX_SYSTEM_CONTROL_ENTRIES, Math.floor(this.#maxEntries / 4)))
    );
    this.#maxSystemControlBytes = Math.max(
      0,
      Number(options.maxSystemControlBytes ?? Math.min(DEFAULT_MAX_SYSTEM_CONTROL_BYTES, Math.floor(this.#maxBytes / 8)))
    );
    this.#ttlMs = Number(options.ttlMs ?? DEFAULT_RING_TTL_MS);

    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#initSchema();
    this.#stmts = this.#prepareStatements();
    this.#seedOwnerEntityAvatarsFromLegacyProfile();
  }

  get dbPath() {
    return this.#dbPath;
  }

  get isClosed() {
    return this.#closed;
  }

  #assertOpen() {
    if (this.#closed) {
      throw createRelayError("RING_STORE_CLOSED", "RelayRingStore is already closed");
    }
  }

  #initSchema() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS envelopes (
        msg_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL,
        from_peer TEXT NOT NULL,
        target_entity TEXT NOT NULL,
        logical_entity TEXT NOT NULL DEFAULT '',
        origin_kind TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        bucket_id INTEGER NOT NULL,
        plain_sha256 TEXT NOT NULL,
        item_digest_blob BLOB NOT NULL,
        raw_envelope_json TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        local_cursor_seq INTEGER NOT NULL UNIQUE,
        inserted_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_envelopes_bucket_entity
        ON envelopes (bucket_id, target_entity);
      CREATE INDEX IF NOT EXISTS idx_envelopes_entity_created
        ON envelopes (target_entity, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_envelopes_dedupe
        ON envelopes (from_peer, dedupe_key);
      CREATE INDEX IF NOT EXISTS idx_envelopes_cursor
        ON envelopes (local_cursor_seq);
      CREATE INDEX IF NOT EXISTS idx_envelopes_created_cursor_size
        ON envelopes (created_at_ms ASC, local_cursor_seq ASC, byte_size, msg_id);

      CREATE TABLE IF NOT EXISTS state_tracks (
        msg_id TEXT NOT NULL,
        reporter_peer TEXT NOT NULL,
        target_entity TEXT NOT NULL,
        from_peer TEXT NOT NULL,
        stage INTEGER NOT NULL,
        ack_seq INTEGER NOT NULL,
        result TEXT,
        note TEXT,
        meta_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        raw_state_json TEXT NOT NULL,
        PRIMARY KEY (msg_id, reporter_peer)
      );

      CREATE INDEX IF NOT EXISTS idx_state_tracks_entity
        ON state_tracks (target_entity, updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_state_tracks_updated
        ON state_tracks (updated_at_ms ASC);

      CREATE TABLE IF NOT EXISTS tombstones (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        deleted_at_ms INTEGER NOT NULL,
        PRIMARY KEY (kind, target_id)
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_prefs (
        entity_id TEXT PRIMARY KEY,
        read_cursor_seq INTEGER NOT NULL DEFAULT 0,
        read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
        read_msg_id TEXT NOT NULL DEFAULT '',
        muted INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transfer_tombstones (
        file_id TEXT PRIMARY KEY,
        deleted_at_ms INTEGER NOT NULL,
        deleted_by_machine TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_transfer_tombstones_deleted
        ON transfer_tombstones (deleted_at_ms DESC);

      CREATE TABLE IF NOT EXISTS upload_cache_entries (
        file_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        file_path TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        last_used_ms INTEGER NOT NULL,
        pin_until_ms INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'upload'
      );

      CREATE INDEX IF NOT EXISTS idx_upload_cache_lru
        ON upload_cache_entries (last_used_ms ASC);

      CREATE TABLE IF NOT EXISTS file_origin_refs (
        file_id TEXT PRIMARY KEY,
        origin_path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        head_sha256 TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        last_rehydrated_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_file_origin_refs_created
        ON file_origin_refs (created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS bundle_cache_entries (
        cache_key TEXT PRIMARY KEY,
        dir_path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        last_used_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bundle_cache_lru
        ON bundle_cache_entries (last_used_ms ASC);

      CREATE TABLE IF NOT EXISTS chat_thumbs (
        file_id TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        file_path TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        last_used_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_thumbs_lru
        ON chat_thumbs (last_used_ms ASC);

      CREATE TABLE IF NOT EXISTS outbound_receipts (
        delivery_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        receipt_id TEXT NOT NULL,
        persisted_at TEXT NOT NULL,
        route_key TEXT,
        receipt_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbound_receipts_created
        ON outbound_receipts (created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS delivery_trackers (
        msg_id TEXT PRIMARY KEY,
        core_message_id TEXT NOT NULL,
        target_entity TEXT NOT NULL,
        core_target_json TEXT,
        cursor TEXT,
        sent_stage4 INTEGER NOT NULL DEFAULT 0,
        processing_ack_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        terminal_result TEXT,
        terminal_note TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_delivery_trackers_status
        ON delivery_trackers (status, updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_delivery_trackers_entity_status
        ON delivery_trackers (target_entity, status, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS ignored_ephemeral_ids (
        msg_id TEXT PRIMARY KEY,
        seen_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ignored_ephemeral_seen
        ON ignored_ephemeral_ids (seen_at_ms ASC);

      CREATE TABLE IF NOT EXISTS owner_entity_avatars (
        entity_id TEXT PRIMARY KEY,
        data_url TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_owner_entity_avatars_updated
        ON owner_entity_avatars (deleted, updated_at_ms DESC);
    `);

    // Safe migration for pre-v1.1 SQLite databases lacking logical_entity column.
    const cols = this.#db.prepare("PRAGMA table_info(envelopes)").all();
    if (!cols.some((c) => c.name === "logical_entity")) {
      this.#db.exec("ALTER TABLE envelopes ADD COLUMN logical_entity TEXT NOT NULL DEFAULT ''");
    }
    this.#db.exec(
      "CREATE INDEX IF NOT EXISTS idx_envelopes_logical_cursor ON envelopes (logical_entity, local_cursor_seq)"
    );

    // Safe migration for pre-v1.3 SQLite databases lacking upload_cache_entries.scope column.
    const uploadCols = this.#db.prepare("PRAGMA table_info(upload_cache_entries)").all();
    if (!uploadCols.some((c) => c.name === "scope")) {
      this.#db.exec("ALTER TABLE upload_cache_entries ADD COLUMN scope TEXT NOT NULL DEFAULT 'upload'");
    }
    this.#db.exec(
      "CREATE INDEX IF NOT EXISTS idx_upload_cache_scope_lru ON upload_cache_entries (scope, last_used_ms ASC)"
    );

    // Safe migration for pre-v1.7 SQLite databases lacking cross-machine read anchor columns.
    const prefCols = this.#db.prepare("PRAGMA table_info(conversation_prefs)").all();
    if (!prefCols.some((c) => c.name === "read_until_ts_ms")) {
      this.#db.exec("ALTER TABLE conversation_prefs ADD COLUMN read_until_ts_ms INTEGER NOT NULL DEFAULT 0");
    }
    if (!prefCols.some((c) => c.name === "read_msg_id")) {
      this.#db.exec("ALTER TABLE conversation_prefs ADD COLUMN read_msg_id TEXT NOT NULL DEFAULT ''");
    }

    // Safe migration for v3.1.13 SQLite databases lacking head_sha256 fast-probe digest column.
    const originCols = this.#db.prepare("PRAGMA table_info(file_origin_refs)").all();
    if (!originCols.some((c) => c.name === "head_sha256")) {
      this.#db.exec("ALTER TABLE file_origin_refs ADD COLUMN head_sha256 TEXT NOT NULL DEFAULT ''");
    }
  }

  #prepareStatements() {
    return {
      getMeta: this.#db.prepare("SELECT value FROM meta WHERE key = ?"),
      setMeta: this.#db.prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ),
      isTombstoned: this.#db.prepare(
        "SELECT 1 AS hit FROM tombstones WHERE (kind = 'message' AND target_id = ?) OR (kind = 'entity' AND target_id = ?) LIMIT 1"
      ),
      getEnvById: this.#db.prepare("SELECT * FROM envelopes WHERE msg_id = ?"),
      getEnvByDedupe: this.#db.prepare("SELECT * FROM envelopes WHERE from_peer = ? AND dedupe_key = ? LIMIT 1"),
      maxCursor: this.#db.prepare("SELECT COALESCE(MAX(local_cursor_seq), 0) AS max_seq FROM envelopes"),
      insertEnv: this.#db.prepare(`
        INSERT INTO envelopes (
          msg_id, dedupe_key, from_peer, target_entity, logical_entity, origin_kind,
          created_at_ms, bucket_id, plain_sha256, item_digest_blob,
          raw_envelope_json, byte_size, local_cursor_seq, inserted_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateLogicalEntity: this.#db.prepare(
        "UPDATE envelopes SET logical_entity = ? WHERE msg_id = ?"
      ),
      getStats: this.#db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS total_bytes, COALESCE(MAX(local_cursor_seq), 0) AS max_cursor FROM envelopes"
      ),
      deleteExpired: this.#db.prepare("DELETE FROM envelopes WHERE created_at_ms < ?"),
      deleteOrphanStates: this.#db.prepare(
        "DELETE FROM state_tracks WHERE updated_at_ms < ? AND msg_id NOT IN (SELECT msg_id FROM envelopes)"
      ),
      selectOldestIds: this.#db.prepare(
        "SELECT msg_id, byte_size FROM envelopes ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT ?"
      ),
      getSystemControlStats: this.#db.prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS total_bytes FROM envelopes WHERE ${EPHEMERAL_ENV_SQL_WHERE}`
      ),
      selectOldestSystemControlIds: this.#db.prepare(
        `SELECT msg_id, byte_size FROM envelopes WHERE ${EPHEMERAL_ENV_SQL_WHERE} ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT ?`
      ),
      selectOldestChatIds: this.#db.prepare(
        `SELECT msg_id, byte_size FROM envelopes WHERE NOT ${EPHEMERAL_ENV_SQL_WHERE} ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT ?`
      ),
      selectAllSystemControlMeta: this.#db.prepare(
        `SELECT msg_id, byte_size FROM envelopes WHERE ${EPHEMERAL_ENV_SQL_WHERE}`
      ),
      upsertIgnoredEphemeral: this.#db.prepare(`
        INSERT INTO ignored_ephemeral_ids (msg_id, seen_at_ms)
        VALUES (?, ?)
        ON CONFLICT(msg_id) DO UPDATE SET
          seen_at_ms = MAX(ignored_ephemeral_ids.seen_at_ms, excluded.seen_at_ms)
      `),
      hasIgnoredEphemeral: this.#db.prepare(
        "SELECT 1 AS hit FROM ignored_ephemeral_ids WHERE msg_id = ? LIMIT 1"
      ),
      deleteExpiredIgnoredEphemeral: this.#db.prepare(
        "DELETE FROM ignored_ephemeral_ids WHERE seen_at_ms < ?"
      ),
      countIgnoredEphemeral: this.#db.prepare(
        "SELECT COUNT(*) AS c FROM ignored_ephemeral_ids"
      ),
      pruneOldestIgnoredEphemeral: this.#db.prepare(`
        DELETE FROM ignored_ephemeral_ids WHERE msg_id IN (
          SELECT msg_id FROM ignored_ephemeral_ids ORDER BY seen_at_ms ASC LIMIT ?
        )
      `),
      listAllOwnerEntityAvatars: this.#db.prepare(
        "SELECT entity_id, sha256, bytes, updated_at_ms, deleted FROM owner_entity_avatars ORDER BY updated_at_ms DESC, entity_id ASC"
      ),
      listActiveOwnerEntityAvatars: this.#db.prepare(
        "SELECT entity_id, data_url, sha256, bytes, updated_at_ms, deleted FROM owner_entity_avatars WHERE deleted = 0 ORDER BY updated_at_ms DESC, entity_id ASC"
      ),
      getOwnerEntityAvatarById: this.#db.prepare(
        "SELECT entity_id, data_url, sha256, bytes, updated_at_ms, deleted FROM owner_entity_avatars WHERE entity_id = ?"
      ),
      upsertOwnerEntityAvatar: this.#db.prepare(`
        INSERT INTO owner_entity_avatars (entity_id, data_url, sha256, bytes, updated_at_ms, deleted)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_id) DO UPDATE SET
          data_url = excluded.data_url,
          sha256 = excluded.sha256,
          bytes = excluded.bytes,
          updated_at_ms = excluded.updated_at_ms,
          deleted = excluded.deleted
      `),
      countActiveOwnerEntityAvatars: this.#db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(MAX(updated_at_ms), 0) AS max_updated FROM owner_entity_avatars WHERE deleted = 0"
      ),
      maxAnyOwnerEntityAvatarUpdated: this.#db.prepare(
        "SELECT COALESCE(MAX(updated_at_ms), 0) AS max_updated FROM owner_entity_avatars"
      ),
      deleteExpiredAvatarTombstones: this.#db.prepare(
        "DELETE FROM owner_entity_avatars WHERE deleted = 1 AND updated_at_ms < ?"
      ),
      countAvatarTombstones: this.#db.prepare(
        "SELECT COUNT(*) AS c FROM owner_entity_avatars WHERE deleted = 1"
      ),
      pruneOldestAvatarTombstones: this.#db.prepare(`
        DELETE FROM owner_entity_avatars WHERE entity_id IN (
          SELECT entity_id FROM owner_entity_avatars WHERE deleted = 1 ORDER BY updated_at_ms ASC LIMIT ?
        )
      `),
      deleteEnvById: this.#db.prepare("DELETE FROM envelopes WHERE msg_id = ?"),
      deleteStatesByMsgId: this.#db.prepare("DELETE FROM state_tracks WHERE msg_id = ?"),
      deleteEnvsByEntity: this.#db.prepare("DELETE FROM envelopes WHERE target_entity = ?"),
      deleteStatesByEntity: this.#db.prepare("DELETE FROM state_tracks WHERE target_entity = ?"),
      getStateTrack: this.#db.prepare(
        "SELECT * FROM state_tracks WHERE msg_id = ? AND reporter_peer = ?"
      ),
      upsertStateTrack: this.#db.prepare(`
        INSERT INTO state_tracks (
          msg_id, reporter_peer, target_entity, from_peer,
          stage, ack_seq, result, note, meta_json, updated_at_ms, raw_state_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(msg_id, reporter_peer) DO UPDATE SET
          target_entity = excluded.target_entity,
          from_peer = excluded.from_peer,
          stage = excluded.stage,
          ack_seq = excluded.ack_seq,
          result = excluded.result,
          note = excluded.note,
          meta_json = excluded.meta_json,
          updated_at_ms = excluded.updated_at_ms,
          raw_state_json = excluded.raw_state_json
      `),
      getStatesByMsgId: this.#db.prepare(
        "SELECT raw_state_json FROM state_tracks WHERE msg_id = ? ORDER BY stage ASC, ack_seq ASC"
      ),
      upsertTombstone: this.#db.prepare(`
        INSERT INTO tombstones (kind, target_id, deleted_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(kind, target_id) DO UPDATE SET
          deleted_at_ms = MAX(tombstones.deleted_at_ms, excluded.deleted_at_ms)
      `),
      listTombstones: this.#db.prepare(
        "SELECT kind, target_id, deleted_at_ms FROM tombstones ORDER BY kind ASC, target_id ASC"
      ),
      getConvPref: this.#db.prepare(
        "SELECT entity_id, read_cursor_seq, read_until_ts_ms, read_msg_id, muted, pinned, updated_at_ms FROM conversation_prefs WHERE entity_id = ?"
      ),
      listConvPrefs: this.#db.prepare(
        "SELECT entity_id, read_cursor_seq, read_until_ts_ms, read_msg_id, muted, pinned, updated_at_ms FROM conversation_prefs ORDER BY pinned DESC, updated_at_ms DESC"
      ),
      upsertConvPref: this.#db.prepare(`
        INSERT INTO conversation_prefs (entity_id, read_cursor_seq, read_until_ts_ms, read_msg_id, muted, pinned, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_id) DO UPDATE SET
          read_cursor_seq = MAX(conversation_prefs.read_cursor_seq, excluded.read_cursor_seq),
          read_until_ts_ms = MAX(conversation_prefs.read_until_ts_ms, excluded.read_until_ts_ms),
          read_msg_id = CASE
            WHEN excluded.read_until_ts_ms >= conversation_prefs.read_until_ts_ms AND excluded.read_msg_id != ''
              THEN excluded.read_msg_id
            ELSE conversation_prefs.read_msg_id
          END,
          muted = excluded.muted,
          pinned = excluded.pinned,
          updated_at_ms = MAX(conversation_prefs.updated_at_ms, excluded.updated_at_ms)
      `),
      upsertTransferTombstone: this.#db.prepare(`
        INSERT INTO transfer_tombstones (file_id, deleted_at_ms, deleted_by_machine)
        VALUES (?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET
          deleted_at_ms = MAX(transfer_tombstones.deleted_at_ms, excluded.deleted_at_ms),
          deleted_by_machine = CASE
            WHEN excluded.deleted_at_ms >= transfer_tombstones.deleted_at_ms AND excluded.deleted_by_machine != ''
              THEN excluded.deleted_by_machine
            ELSE transfer_tombstones.deleted_by_machine
          END
      `),
      getTransferTombstone: this.#db.prepare(
        "SELECT file_id, deleted_at_ms, deleted_by_machine FROM transfer_tombstones WHERE file_id = ?"
      ),
      listTransferTombstones: this.#db.prepare(
        "SELECT file_id, deleted_at_ms, deleted_by_machine FROM transfer_tombstones ORDER BY deleted_at_ms DESC LIMIT ?"
      ),
      upsertUploadEntry: this.#db.prepare(`
        INSERT INTO upload_cache_entries (
          file_id, name, mime_type, bytes, sha256, file_path, created_at_ms, last_used_ms, pin_until_ms, scope
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET
          name = excluded.name,
          mime_type = excluded.mime_type,
          bytes = excluded.bytes,
          sha256 = excluded.sha256,
          file_path = excluded.file_path,
          last_used_ms = MAX(upload_cache_entries.last_used_ms, excluded.last_used_ms),
          pin_until_ms = MAX(upload_cache_entries.pin_until_ms, excluded.pin_until_ms),
          scope = excluded.scope
      `),
      getUploadEntry: this.#db.prepare("SELECT * FROM upload_cache_entries WHERE file_id = ?"),
      touchUploadEntry: this.#db.prepare(
        "UPDATE upload_cache_entries SET last_used_ms = ?, pin_until_ms = MAX(pin_until_ms, ?) WHERE file_id = ?"
      ),
      deleteUploadEntry: this.#db.prepare("DELETE FROM upload_cache_entries WHERE file_id = ?"),
      listUploadEntries: this.#db.prepare("SELECT * FROM upload_cache_entries ORDER BY last_used_ms ASC"),
      listUploadEntriesByScopeDesc: this.#db.prepare(
        "SELECT * FROM upload_cache_entries WHERE scope = ? ORDER BY created_at_ms DESC LIMIT ?"
      ),
      clearUploadEntries: this.#db.prepare("DELETE FROM upload_cache_entries"),
      clearUploadEntriesByScope: this.#db.prepare("DELETE FROM upload_cache_entries WHERE scope = ?"),
      upsertFileOriginRef: this.#db.prepare(`
        INSERT INTO file_origin_refs (
          file_id, origin_path, name, mime_type, bytes, sha256, head_sha256, created_at_ms, last_rehydrated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET
          origin_path = excluded.origin_path,
          name = excluded.name,
          mime_type = excluded.mime_type,
          bytes = excluded.bytes,
          sha256 = excluded.sha256,
          head_sha256 = CASE
            WHEN excluded.head_sha256 != '' THEN excluded.head_sha256
            WHEN excluded.sha256 = file_origin_refs.sha256 THEN file_origin_refs.head_sha256
            ELSE ''
          END,
          created_at_ms = excluded.created_at_ms,
          last_rehydrated_at_ms = MAX(file_origin_refs.last_rehydrated_at_ms, excluded.last_rehydrated_at_ms)
      `),
      getFileOriginRef: this.#db.prepare("SELECT * FROM file_origin_refs WHERE file_id = ?"),
      touchFileOriginRefRehydrated: this.#db.prepare(
        "UPDATE file_origin_refs SET last_rehydrated_at_ms = MAX(last_rehydrated_at_ms, ?) WHERE file_id = ?"
      ),
      deleteFileOriginRef: this.#db.prepare("DELETE FROM file_origin_refs WHERE file_id = ?"),
      countFileOriginRefs: this.#db.prepare("SELECT COUNT(*) AS c FROM file_origin_refs"),
      pruneOldestFileOriginRefs: this.#db.prepare(`
        DELETE FROM file_origin_refs WHERE file_id IN (
          SELECT file_id FROM file_origin_refs
          ORDER BY
            CASE
              WHEN EXISTS (SELECT 1 FROM upload_cache_entries u WHERE u.file_id = file_origin_refs.file_id) THEN 0
              ELSE 1
            END ASC,
            created_at_ms ASC,
            file_id ASC
          LIMIT ?
        )
      `),
      upsertBundleEntry: this.#db.prepare(`
        INSERT INTO bundle_cache_entries (cache_key, dir_path, bytes, last_used_ms)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          dir_path = excluded.dir_path,
          bytes = excluded.bytes,
          last_used_ms = MAX(bundle_cache_entries.last_used_ms, excluded.last_used_ms)
      `),
      getBundleEntry: this.#db.prepare("SELECT * FROM bundle_cache_entries WHERE cache_key = ?"),
      touchBundleEntry: this.#db.prepare("UPDATE bundle_cache_entries SET last_used_ms = ? WHERE cache_key = ?"),
      deleteBundleEntry: this.#db.prepare("DELETE FROM bundle_cache_entries WHERE cache_key = ?"),
      listBundleEntries: this.#db.prepare("SELECT * FROM bundle_cache_entries ORDER BY last_used_ms ASC"),
      clearBundleEntries: this.#db.prepare("DELETE FROM bundle_cache_entries"),
      upsertChatThumb: this.#db.prepare(`
        INSERT INTO chat_thumbs (
          file_id, mime_type, bytes, sha256, file_path, created_at_ms, last_used_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET
          mime_type = excluded.mime_type,
          bytes = excluded.bytes,
          sha256 = excluded.sha256,
          file_path = excluded.file_path,
          last_used_ms = MAX(chat_thumbs.last_used_ms, excluded.last_used_ms)
      `),
      getChatThumb: this.#db.prepare("SELECT * FROM chat_thumbs WHERE file_id = ?"),
      touchChatThumb: this.#db.prepare("UPDATE chat_thumbs SET last_used_ms = ? WHERE file_id = ?"),
      deleteChatThumb: this.#db.prepare("DELETE FROM chat_thumbs WHERE file_id = ?"),
      listChatThumbs: this.#db.prepare("SELECT * FROM chat_thumbs ORDER BY last_used_ms ASC"),
      getOutboundReceipt: this.#db.prepare("SELECT receipt_json FROM outbound_receipts WHERE delivery_id = ?"),
      upsertOutboundReceipt: this.#db.prepare(`
        INSERT INTO outbound_receipts (
          delivery_id, message_id, receipt_id, persisted_at, route_key, receipt_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(delivery_id) DO NOTHING
      `),
      countOutboundReceipts: this.#db.prepare("SELECT COUNT(*) AS c FROM outbound_receipts"),
      pruneOldOutboundReceipts: this.#db.prepare(`
        DELETE FROM outbound_receipts WHERE delivery_id IN (
          SELECT delivery_id FROM outbound_receipts ORDER BY created_at_ms ASC LIMIT ?
        )
      `),
      upsertDeliveryTracker: this.#db.prepare(`
        INSERT INTO delivery_trackers (
          msg_id, core_message_id, target_entity, core_target_json, cursor,
          sent_stage4, processing_ack_seq, status, terminal_result, terminal_note,
          created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(msg_id) DO UPDATE SET
          core_message_id = excluded.core_message_id,
          target_entity = excluded.target_entity,
          core_target_json = COALESCE(excluded.core_target_json, delivery_trackers.core_target_json),
          cursor = COALESCE(excluded.cursor, delivery_trackers.cursor),
          sent_stage4 = MAX(delivery_trackers.sent_stage4, excluded.sent_stage4),
          processing_ack_seq = MAX(delivery_trackers.processing_ack_seq, excluded.processing_ack_seq),
          status = CASE
            WHEN delivery_trackers.status IN ('completed', 'expired') THEN delivery_trackers.status
            ELSE excluded.status
          END,
          terminal_result = COALESCE(delivery_trackers.terminal_result, excluded.terminal_result),
          terminal_note = COALESCE(delivery_trackers.terminal_note, excluded.terminal_note),
          updated_at_ms = MAX(delivery_trackers.updated_at_ms, excluded.updated_at_ms),
          expires_at_ms = MAX(delivery_trackers.expires_at_ms, excluded.expires_at_ms)
      `),
      getDeliveryTracker: this.#db.prepare("SELECT * FROM delivery_trackers WHERE msg_id = ?"),
      listActiveDeliveryTrackers: this.#db.prepare(`
        SELECT * FROM delivery_trackers
        WHERE status IN ('active', 'slow_poll')
        ORDER BY updated_at_ms ASC
        LIMIT ?
      `),
      listSlowPollDeliveryTrackers: this.#db.prepare(`
        SELECT * FROM delivery_trackers
        WHERE status = 'slow_poll'
        ORDER BY updated_at_ms ASC, created_at_ms ASC
        LIMIT ?
      `),
      countSlowPollDeliveryTrackers: this.#db.prepare(`
        SELECT COUNT(*) AS c FROM delivery_trackers WHERE status = 'slow_poll'
      `),
      listActiveDeliveryTrackersByEntity: this.#db.prepare(`
        SELECT * FROM delivery_trackers
        WHERE target_entity = ? AND status IN ('active', 'slow_poll') AND created_at_ms <= ?
        ORDER BY created_at_ms ASC
      `),
      completeDeliveryTracker: this.#db.prepare(`
        UPDATE delivery_trackers
        SET status = ?,
            terminal_result = COALESCE(?, terminal_result),
            terminal_note = COALESCE(?, terminal_note),
            sent_stage4 = MAX(sent_stage4, ?),
            processing_ack_seq = MAX(processing_ack_seq, ?),
            updated_at_ms = ?
        WHERE msg_id = ? AND status IN ('active', 'slow_poll')
      `),
      updateDeliveryTrackerProgress: this.#db.prepare(`
        UPDATE delivery_trackers
        SET cursor = COALESCE(?, cursor),
            sent_stage4 = MAX(sent_stage4, ?),
            processing_ack_seq = MAX(processing_ack_seq, ?),
            status = COALESCE(?, status),
            updated_at_ms = ?
        WHERE msg_id = ? AND status IN ('active', 'slow_poll')
      `),
      pruneDeliveryTrackers: this.#db.prepare(`
        DELETE FROM delivery_trackers
        WHERE status IN ('completed', 'expired') AND updated_at_ms < ?
      `),
      listUnfinishedCoreStateTracks: this.#db.prepare(`
        SELECT s.msg_id, s.reporter_peer, s.target_entity, s.stage, s.ack_seq, s.result,
               s.note, s.meta_json, s.updated_at_ms, e.logical_entity, e.created_at_ms
        FROM state_tracks s
        LEFT JOIN envelopes e ON e.msg_id = s.msg_id
        LEFT JOIN delivery_trackers dt ON dt.msg_id = s.msg_id
        WHERE s.reporter_peer = ?
          AND dt.msg_id IS NULL
          AND s.updated_at_ms >= ?
          AND (s.stage IN (3, 4) OR (s.stage = 5 AND s.result = 'processing'))
          AND json_extract(s.meta_json, '$.core_message_id') IS NOT NULL
          AND LENGTH(TRIM(CAST(json_extract(s.meta_json, '$.core_message_id') AS TEXT))) > 0
          AND NOT EXISTS (
            SELECT 1 FROM state_tracks t2
            WHERE t2.msg_id = s.msg_id AND t2.stage = 5 AND t2.result IN ('done', 'failed')
          )
        ORDER BY s.updated_at_ms DESC
        LIMIT ?
      `),
      hasNewerAssistantReplyByCursor: this.#db.prepare(`
        SELECT 1 AS hit
        FROM envelopes
        WHERE logical_entity = ?
          AND origin_kind = 'agent_peer'
          AND msg_id LIKE 'msg_out_%'
          AND local_cursor_seq > ?
          AND created_at_ms >= ?
        LIMIT 1
      `),
      hasNewerAssistantReplyByTime: this.#db.prepare(`
        SELECT 1 AS hit
        FROM envelopes
        WHERE logical_entity = ?
          AND origin_kind = 'agent_peer'
          AND msg_id LIKE 'msg_out_%'
          AND created_at_ms >= ?
        LIMIT 1
      `),
    };
  }

  #invalidateSizeCache() {
    this.#cachedCount = null;
    this.#cachedTotalBytes = null;
  }

  #ensureSizeCache() {
    if (this.#cachedCount === null || this.#cachedTotalBytes === null) {
      const stats = this.#stmts.getStats.get();
      this.#cachedCount = Number(stats.count);
      this.#cachedTotalBytes = Number(stats.total_bytes);
    }
    return { count: this.#cachedCount, totalBytes: this.#cachedTotalBytes };
  }

  #withTransaction(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.#db.exec("COMMIT");
      return res;
    } catch (err) {
      this.#invalidateSizeCache();
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when statement already aborted transaction.
      }
      throw err;
    }
  }

  #nextCursorSeq() {
    const metaRow = this.#stmts.getMeta.get("next_cursor_seq");
    let next = metaRow ? Number(metaRow.value) : 0;
    if (!Number.isSafeInteger(next) || next < 1) {
      const maxRow = this.#stmts.maxCursor.get();
      next = Number(maxRow?.max_seq ?? 0) + 1;
    }
    this.#stmts.setMeta.run("next_cursor_seq", String(next + 1));
    return next;
  }

  isTombstoned(msgId, targetEntity) {
    this.#assertOpen();
    return Boolean(this.#stmts.isTombstoned.get(String(msgId ?? ""), String(targetEntity ?? "")));
  }

  putEnvelope(envelope, nowMs = Date.now(), options = {}) {
    this.#assertOpen();
    if (!envelope || typeof envelope !== "object" || !envelope.msg_id) {
      throw createRelayError("ENVELOPE_INVALID", "Envelope with msg_id is required");
    }
    const resolvedLogicalEntity =
      typeof options?.logicalEntity === "string" && options.logicalEntity.trim()
        ? options.logicalEntity.trim()
        : envelope.target_entity ?? "";

    return this.#withTransaction(() => {
      if (this.#stmts.isTombstoned.get(envelope.msg_id, envelope.target_entity ?? "")) {
        return { status: "TOMBSTONED", inserted: false, envelope: null };
      }

      const existingById = this.#stmts.getEnvById.get(envelope.msg_id);
      if (existingById) {
        if (resolvedLogicalEntity && existingById.logical_entity !== resolvedLogicalEntity) {
          this.#stmts.updateLogicalEntity.run(resolvedLogicalEntity, envelope.msg_id);
        }
        return {
          status: "DUPLICATE",
          inserted: false,
          localCursorSeq: Number(existingById.local_cursor_seq),
          envelope: JSON.parse(existingById.raw_envelope_json),
        };
      }

      if (envelope.from_peer && envelope.dedupe_key) {
        const existingByDedupe = this.#stmts.getEnvByDedupe.get(envelope.from_peer, envelope.dedupe_key);
        if (existingByDedupe) {
          return {
            status: "DUPLICATE",
            inserted: false,
            localCursorSeq: Number(existingByDedupe.local_cursor_seq),
            envelope: JSON.parse(existingByDedupe.raw_envelope_json),
          };
        }
      }

      const createdAtMs = Number(envelope.created_at_ms ?? nowMs);
      const bucketId = computeBucketId(createdAtMs);
      const rawJson = JSON.stringify(envelope);
      const byteSize = Buffer.byteLength(rawJson, "utf8");
      const digestBlob = computeItemDigestBytes(envelope.msg_id, envelope.plain_sha256 ?? "");
      const localCursorSeq = this.#nextCursorSeq();

      this.#stmts.insertEnv.run(
        envelope.msg_id,
        envelope.dedupe_key ?? envelope.msg_id,
        envelope.from_peer ?? "",
        envelope.target_entity ?? "",
        resolvedLogicalEntity,
        envelope.origin_kind ?? "agent_peer",
        createdAtMs,
        bucketId,
        envelope.plain_sha256 ?? "",
        digestBlob,
        rawJson,
        byteSize,
        localCursorSeq,
        nowMs
      );
      if (this.#cachedCount !== null && this.#cachedTotalBytes !== null) {
        this.#cachedCount += 1;
        this.#cachedTotalBytes += byteSize;
      }

      this.#pruneLocked(nowMs);
      return {
        status: "STORED",
        inserted: true,
        localCursorSeq,
        bucketId,
        envelope,
      };
    });
  }

  setLogicalEntity(msgId, logicalEntity) {
    this.#assertOpen();
    if (!msgId || typeof logicalEntity !== "string" || !logicalEntity.trim()) return;
    this.#stmts.updateLogicalEntity.run(logicalEntity.trim(), String(msgId));
  }

  prune(nowMs = Date.now()) {
    this.#assertOpen();
    return this.#withTransaction(() => this.#pruneLocked(nowMs));
  }

  #pruneLocked(nowMs) {
    let removed = 0;
    const cutoffMs = nowMs - this.#ttlMs;
    const expRes = this.#stmts.deleteExpired.run(cutoffMs);
    const expiredChanges = Number(expRes.changes ?? 0);
    if (expiredChanges > 0) {
      removed += expiredChanges;
      this.#invalidateSizeCache();
    }
    this.#stmts.deleteOrphanStates.run(cutoffMs);

    let { count, totalBytes } = this.#ensureSizeCache();

    // Tier 1: Keep any residual system_control / L_catlink_rpc frames strictly bounded so they can NEVER
    // accumulate or crowd out genuine human_owner / agent_peer chat history.
    const sysStats = this.#stmts.getSystemControlStats.get();
    let sysCount = Number(sysStats?.count ?? 0);
    let sysBytes = Number(sysStats?.total_bytes ?? 0);
    while (sysCount > this.#maxSystemControlEntries || sysBytes > this.#maxSystemControlBytes) {
      const sysBatch = Math.max(16, Math.min(256, sysCount - this.#maxSystemControlEntries + 16));
      const oldestSys = this.#stmts.selectOldestSystemControlIds.all(sysBatch);
      if (oldestSys.length === 0) break;
      for (const row of oldestSys) {
        if (sysCount <= this.#maxSystemControlEntries && sysBytes <= this.#maxSystemControlBytes) break;
        const sz = Number(row.byte_size) || 0;
        this.#stmts.deleteEnvById.run(row.msg_id);
        this.#stmts.deleteStatesByMsgId.run(row.msg_id);
        sysCount = Math.max(0, sysCount - 1);
        sysBytes = Math.max(0, sysBytes - sz);
        count = Math.max(0, count - 1);
        totalBytes = Math.max(0, totalBytes - sz);
        removed += 1;
      }
      this.#cachedCount = count;
      this.#cachedTotalBytes = totalBytes;
    }

    // Tier 2: Overall capacity pruning strictly evicts remaining system_control rows FIRST;
    // genuine chat envelopes are only trimmed when zero system_control rows remain AND chat itself exceeds cap.
    while (count > this.#maxEntries || totalBytes > this.#maxBytes) {
      const batchLimit = Math.max(16, Math.min(256, count - this.#maxEntries + 16));
      let oldest = sysCount > 0 ? this.#stmts.selectOldestSystemControlIds.all(batchLimit) : [];
      const fromSysTier = oldest.length > 0;
      if (!fromSysTier) {
        sysCount = 0;
        oldest = this.#stmts.selectOldestChatIds.all(batchLimit);
      }
      if (oldest.length === 0) break;
      for (const row of oldest) {
        if (count <= this.#maxEntries && totalBytes <= this.#maxBytes) break;
        const sz = Number(row.byte_size) || 0;
        this.#stmts.deleteEnvById.run(row.msg_id);
        this.#stmts.deleteStatesByMsgId.run(row.msg_id);
        if (fromSysTier) {
          sysCount = Math.max(0, sysCount - 1);
        }
        count = Math.max(0, count - 1);
        totalBytes = Math.max(0, totalBytes - sz);
        removed += 1;
      }
      this.#cachedCount = count;
      this.#cachedTotalBytes = totalBytes;
    }
    return { removed, count, totalBytes };
  }

  markIgnoredEphemeral(msgId, nowMs = Date.now()) {
    this.#assertOpen();
    if (!msgId) return;
    this.markIgnoredEphemeralBatch([msgId], nowMs);
  }

  markIgnoredEphemeralBatch(msgIds, nowMs = Date.now()) {
    this.#assertOpen();
    if (!Array.isArray(msgIds) || msgIds.length === 0) return 0;
    const safeNow = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now();
    return this.#withTransaction(() => {
      let inserted = 0;
      for (const rawId of msgIds) {
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (!id) continue;
        this.#stmts.upsertIgnoredEphemeral.run(id, safeNow);
        inserted += 1;
      }
      this.#stmts.deleteExpiredIgnoredEphemeral.run(safeNow - IGNORED_EPHEMERAL_TTL_MS);
      const total = Number(this.#stmts.countIgnoredEphemeral.get()?.c ?? 0);
      if (total > IGNORED_EPHEMERAL_MAX_ROWS) {
        this.#stmts.pruneOldestIgnoredEphemeral.run(total - IGNORED_EPHEMERAL_MAX_ROWS);
      }
      return inserted;
    });
  }

  isIgnoredEphemeral(msgId) {
    this.#assertOpen();
    if (!msgId) return false;
    return Boolean(this.#stmts.hasIgnoredEphemeral.get(String(msgId)));
  }

  /**
   * Purges legacy/residual ephemeral system_control & L_catlink_rpc envelopes from the local SQLite store,
   * records their msg_ids into `ignored_ephemeral_ids` so cloud RangeSync never re-downloads them,
   * and optionally checkpoints WAL + runs VACUUM to reclaim disk space.
   */
  purgeEphemeralSystemControl({
    recordIgnored = true,
    vacuum = false,
    vacuumMinRows = 1,
    vacuumMinBytes = 0,
    nowMs = Date.now(),
  } = {}) {
    this.#assertOpen();
    const safeNow = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now();
    const result = this.#withTransaction(() => {
      const rows = this.#stmts.selectAllSystemControlMeta.all();
      let removed = 0;
      let freedBytes = 0;
      for (const row of rows) {
        if (recordIgnored && row.msg_id) {
          this.#stmts.upsertIgnoredEphemeral.run(row.msg_id, safeNow);
        }
        this.#stmts.deleteEnvById.run(row.msg_id);
        this.#stmts.deleteStatesByMsgId.run(row.msg_id);
        removed += 1;
        freedBytes += Number(row.byte_size) || 0;
      }
      if (removed > 0) {
        this.#invalidateSizeCache();
      }
      this.#stmts.deleteExpiredIgnoredEphemeral.run(safeNow - IGNORED_EPHEMERAL_TTL_MS);
      const ignoredTotal = Number(this.#stmts.countIgnoredEphemeral.get()?.c ?? 0);
      if (ignoredTotal > IGNORED_EPHEMERAL_MAX_ROWS) {
        this.#stmts.pruneOldestIgnoredEphemeral.run(ignoredTotal - IGNORED_EPHEMERAL_MAX_ROWS);
      }
      return { removed, freedBytes };
    });

    let vacuumed = false;
    const minRows = Math.max(1, Number(vacuumMinRows) || 1);
    const minBytes = Math.max(0, Number(vacuumMinBytes) || 0);
    const meetsThreshold =
      result.removed > 0 && (result.removed >= minRows || (minBytes > 0 && result.freedBytes >= minBytes));
    if (vacuum && meetsThreshold && this.#dbPath !== ":memory:") {
      try {
        this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        this.#db.exec("VACUUM;");
        this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        vacuumed = true;
      } catch {
        // Best-effort compaction; data purge already succeeded safely.
      }
    }
    return { ...result, vacuumed };
  }

  getEnvelope(msgId) {
    this.#assertOpen();
    const row = this.#stmts.getEnvById.get(msgId);
    if (!row) return null;
    return {
      envelope: JSON.parse(row.raw_envelope_json),
      localCursorSeq: Number(row.local_cursor_seq),
      bucketId: Number(row.bucket_id),
      logicalEntity: row.logical_entity || null,
    };
  }

  deleteEnvelope(msgId) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      const changes = Number(this.#stmts.deleteEnvById.run(String(msgId ?? "")).changes ?? 0);
      this.#stmts.deleteStatesByMsgId.run(String(msgId ?? ""));
      if (changes > 0) this.#invalidateSizeCache();
      return changes > 0;
    });
  }

  listOutboundTargetEntities(fromPeer, minCreatedAtMs = 0) {
    this.#assertOpen();
    if (!fromPeer) return [];
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT target_entity FROM envelopes WHERE from_peer = ? AND created_at_ms >= ? AND NOT ${EPHEMERAL_ENV_SQL_WHERE} ORDER BY target_entity ASC`,
      )
      .all(String(fromPeer), Number(minCreatedAtMs) || 0);
    return rows.map((r) => String(r.target_entity)).filter(Boolean);
  }

  getEnvelopesByIds(msgIds) {
    this.#assertOpen();
    if (!Array.isArray(msgIds) || msgIds.length === 0) return [];
    const results = [];
    for (const id of msgIds) {
      const row = this.#stmts.getEnvById.get(id);
      if (row) results.push(JSON.parse(row.raw_envelope_json));
    }
    return results;
  }

  listEnvelopes({
    targetEntity = null,
    matchLogicalEntity = false,
    unassignedOnly = false,
    excludeSystemControl = false,
    sinceCursor = 0,
    beforeCursor = null,
    limit = 50,
    order = "asc",
    latest = false,
  } = {}) {
    this.#assertOpen();
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    const safeSince = Math.max(0, Number(sinceCursor) || 0);
    const hasBefore = beforeCursor !== null && beforeCursor !== undefined && Number(beforeCursor) > 0;
    const safeBefore = hasBefore ? Math.floor(Number(beforeCursor)) : null;

    const where = ["local_cursor_seq > ?"];
    const params = [safeSince];
    if (excludeSystemControl) {
      where.push("origin_kind != 'system_control'");
      where.push("target_entity != 'L_catlink_rpc'");
      where.push("target_entity NOT LIKE 'L_catlink_rpc:%'");
      where.push("target_entity != 'L_catlink_owner_sync'");
      where.push("logical_entity != 'sys:transfer_tombstone'");
    }
    if (targetEntity) {
      if (matchLogicalEntity) {
        where.push("(target_entity = ? OR logical_entity = ?)");
        params.push(targetEntity, targetEntity);
      } else {
        where.push("target_entity = ?");
        params.push(targetEntity);
      }
    }
    if (unassignedOnly) {
      where.push("(logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = target_entity)");
    }
    if (safeBefore !== null) {
      where.push("local_cursor_seq < ?");
      params.push(safeBefore);
    }

    const fetchDesc = order === "desc" || hasBefore || Boolean(latest);
    const sql = `
      SELECT raw_envelope_json, local_cursor_seq, bucket_id, logical_entity
      FROM envelopes
      WHERE ${where.join(" AND ")}
      ORDER BY local_cursor_seq ${fetchDesc ? "DESC" : "ASC"}
      LIMIT ?
    `;
    let rows = this.#db.prepare(sql).all(...params, safeLimit);
    if (fetchDesc && order !== "desc") {
      rows = rows.reverse();
    }

    return rows.map((row) => ({
      envelope: JSON.parse(row.raw_envelope_json),
      localCursorSeq: Number(row.local_cursor_seq),
      bucketId: Number(row.bucket_id),
      logicalEntity: row.logical_entity || null,
    }));
  }

  hasOlderEnvelopes({
    targetEntity = null,
    matchLogicalEntity = false,
    unassignedOnly = false,
    excludeSystemControl = false,
    beforeCursor = 0,
  } = {}) {
    this.#assertOpen();
    const safeBefore = Math.max(0, Math.floor(Number(beforeCursor) || 0));
    if (safeBefore <= 1) return false;
    const where = ["local_cursor_seq < ?"];
    const params = [safeBefore];
    if (excludeSystemControl) {
      where.push("origin_kind != 'system_control'");
      where.push("target_entity != 'L_catlink_rpc'");
      where.push("target_entity NOT LIKE 'L_catlink_rpc:%'");
      where.push("target_entity != 'L_catlink_owner_sync'");
      where.push("logical_entity != 'sys:transfer_tombstone'");
    }
    if (targetEntity) {
      if (matchLogicalEntity) {
        where.push("(target_entity = ? OR logical_entity = ?)");
        params.push(targetEntity, targetEntity);
      } else {
        where.push("target_entity = ?");
        params.push(targetEntity);
      }
    }
    if (unassignedOnly) {
      where.push("(logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = target_entity)");
    }
    const row = this.#db.prepare(`SELECT 1 AS hit FROM envelopes WHERE ${where.join(" AND ")} LIMIT 1`).get(...params);
    return Boolean(row);
  }

  getConversationPref(entityId) {
    this.#assertOpen();
    const row = this.#stmts.getConvPref.get(String(entityId ?? ""));
    if (!row) {
      return {
        entity_id: String(entityId ?? ""),
        read_cursor_seq: 0,
        read_until_ts_ms: 0,
        read_msg_id: "",
        muted: false,
        pinned: false,
        updated_at_ms: 0,
      };
    }
    return {
      entity_id: row.entity_id,
      read_cursor_seq: Number(row.read_cursor_seq),
      read_until_ts_ms: Number(row.read_until_ts_ms ?? 0),
      read_msg_id: String(row.read_msg_id ?? ""),
      muted: Boolean(row.muted),
      pinned: Boolean(row.pinned),
      updated_at_ms: Number(row.updated_at_ms),
    };
  }

  listConversationPrefs() {
    this.#assertOpen();
    return this.#stmts.listConvPrefs.all().map((row) => ({
      entity_id: row.entity_id,
      read_cursor_seq: Number(row.read_cursor_seq),
      read_until_ts_ms: Number(row.read_until_ts_ms ?? 0),
      read_msg_id: String(row.read_msg_id ?? ""),
      muted: Boolean(row.muted),
      pinned: Boolean(row.pinned),
      updated_at_ms: Number(row.updated_at_ms),
    }));
  }

  upsertConversationPref(entityId, patch = {}, nowMs = Date.now()) {
    this.#assertOpen();
    const id = String(entityId ?? "").trim();
    if (!id) {
      throw createRelayError("ENTITY_ID_REQUIRED", "entity_id is required");
    }
    return this.#withTransaction(() => {
      const existing = this.getConversationPref(id);
      const rawRead = Number(patch.readCursorSeq ?? patch.read_cursor_seq);
      const nextRead = Math.max(
        existing.read_cursor_seq,
        Number.isFinite(rawRead) && rawRead > 0 ? Math.floor(rawRead) : 0
      );
      const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
      const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
      const rawReadTs = Number(patch.readUntilTsMs ?? patch.read_until_ts_ms);
      const safeIncomingReadTs =
        Number.isFinite(rawReadTs) && rawReadTs > 0 ? Math.min(Math.floor(rawReadTs), maxAllowedTs) : 0;
      const nextReadUntilTs = Math.max(existing.read_until_ts_ms, safeIncomingReadTs);
      const rawReadMsgId = typeof (patch.readMsgId ?? patch.read_msg_id) === "string"
        ? String(patch.readMsgId ?? patch.read_msg_id).trim()
        : "";
      const nextReadMsgId =
        rawReadMsgId && safeIncomingReadTs >= existing.read_until_ts_ms
          ? rawReadMsgId
          : existing.read_msg_id || rawReadMsgId;
      const rawTs = Number(patch.updatedAtMs ?? patch.updated_at_ms);
      const incomingTs =
        Number.isFinite(rawTs) && rawTs > 0
          ? Math.min(Math.floor(rawTs), maxAllowedTs)
          : safeNow;
      const allowLwwOverwrite = incomingTs >= existing.updated_at_ms;
      const nextMuted =
        allowLwwOverwrite && typeof patch.muted === "boolean" ? patch.muted : existing.muted;
      const nextPinned =
        allowLwwOverwrite && typeof patch.pinned === "boolean" ? patch.pinned : existing.pinned;
      const updatedAtMs = Math.max(existing.updated_at_ms, incomingTs);
      this.#stmts.upsertConvPref.run(
        id,
        nextRead,
        nextReadUntilTs,
        nextReadMsgId,
        nextMuted ? 1 : 0,
        nextPinned ? 1 : 0,
        updatedAtMs
      );
      return this.getConversationPref(id);
    });
  }

  getLatestEnvelopeAnchorForEntity({ entityId, cursorSeq = 0, ownerEntity = "P_owner" } = {}) {
    this.#assertOpen();
    const id = String(entityId ?? "").trim();
    if (!id) return null;
    const isInbox = id === "owner:inbox" || id === ownerEntity;
    const safeCursor = Number.isFinite(Number(cursorSeq)) && Number(cursorSeq) > 0 ? Math.floor(Number(cursorSeq)) : 0;
    let row;
    if (isInbox) {
      if (safeCursor > 0) {
        row = this.#db.prepare(`
          SELECT msg_id, created_at_ms, local_cursor_seq
          FROM envelopes
          WHERE target_entity = ?
            AND (logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = ?)
            AND origin_kind != 'system_control'
            AND logical_entity != 'sys:transfer_tombstone'
            AND local_cursor_seq <= ?
          ORDER BY created_at_ms DESC, local_cursor_seq DESC
          LIMIT 1
        `).get(ownerEntity, ownerEntity, safeCursor);
      } else {
        row = this.#db.prepare(`
          SELECT msg_id, created_at_ms, local_cursor_seq
          FROM envelopes
          WHERE target_entity = ?
            AND (logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = ?)
            AND origin_kind != 'system_control'
            AND logical_entity != 'sys:transfer_tombstone'
          ORDER BY created_at_ms DESC, local_cursor_seq DESC
          LIMIT 1
        `).get(ownerEntity, ownerEntity);
      }
    } else if (safeCursor > 0) {
      row = this.#db.prepare(`
        SELECT msg_id, created_at_ms, local_cursor_seq
        FROM envelopes
        WHERE (target_entity = ? OR logical_entity = ?)
          AND origin_kind != 'system_control'
          AND logical_entity != 'sys:transfer_tombstone'
          AND local_cursor_seq <= ?
        ORDER BY created_at_ms DESC, local_cursor_seq DESC
        LIMIT 1
      `).get(id, id, safeCursor);
    } else {
      row = this.#db.prepare(`
        SELECT msg_id, created_at_ms, local_cursor_seq
        FROM envelopes
        WHERE (target_entity = ? OR logical_entity = ?)
          AND origin_kind != 'system_control'
          AND logical_entity != 'sys:transfer_tombstone'
        ORDER BY created_at_ms DESC, local_cursor_seq DESC
        LIMIT 1
      `).get(id, id);
    }
    if (!row) return null;
    return {
      msg_id: String(row.msg_id),
      created_at_ms: Number(row.created_at_ms),
      local_cursor_seq: Number(row.local_cursor_seq),
    };
  }

  resolveLocalCursorForReadSync({ entityId, readMsgId = "", readUntilTsMs = 0, ownerEntity = "P_owner" } = {}) {
    this.#assertOpen();
    const id = String(entityId ?? "").trim();
    if (!id) return { local_cursor_seq: 0, read_until_ts_ms: 0, read_msg_id: "" };
    const isInbox = id === "owner:inbox" || id === ownerEntity;
    let resolvedCursor = 0;
    let resolvedTs = Number.isFinite(Number(readUntilTsMs)) && Number(readUntilTsMs) > 0 ? Math.floor(Number(readUntilTsMs)) : 0;
    let resolvedMsgId = typeof readMsgId === "string" ? readMsgId.trim() : "";

    if (resolvedMsgId) {
      const envRow = this.#stmts.getEnvById.get(resolvedMsgId);
      if (envRow) {
        const matchesEntity = isInbox
          ? envRow.target_entity === ownerEntity &&
            (envRow.logical_entity === "" || envRow.logical_entity === "owner:inbox" || envRow.logical_entity === ownerEntity)
          : envRow.target_entity === id || envRow.logical_entity === id;
        if (matchesEntity) {
          resolvedCursor = Math.max(resolvedCursor, Number(envRow.local_cursor_seq ?? 0));
          resolvedTs = Math.max(resolvedTs, Number(envRow.created_at_ms ?? 0));
        }
      }
    }

    if (resolvedTs > 0) {
      const tsRow = isInbox
        ? this.#db.prepare(`
            SELECT COALESCE(MAX(local_cursor_seq), 0) AS max_seq
            FROM envelopes
            WHERE target_entity = ?
              AND (logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = ?)
              AND origin_kind != 'system_control'
              AND logical_entity != 'sys:transfer_tombstone'
              AND created_at_ms <= ?
          `).get(ownerEntity, ownerEntity, resolvedTs)
        : this.#db.prepare(`
            SELECT COALESCE(MAX(local_cursor_seq), 0) AS max_seq
            FROM envelopes
            WHERE (target_entity = ? OR logical_entity = ?)
              AND origin_kind != 'system_control'
              AND logical_entity != 'sys:transfer_tombstone'
              AND created_at_ms <= ?
          `).get(id, id, resolvedTs);
      resolvedCursor = Math.max(resolvedCursor, Number(tsRow?.max_seq ?? 0));
    }

    return {
      local_cursor_seq: resolvedCursor,
      read_until_ts_ms: resolvedTs,
      read_msg_id: resolvedMsgId,
    };
  }

  upsertTransferTombstone(fileId, deletedAtMs = Date.now(), deletedByMachine = "") {
    this.#assertOpen();
    const fid = String(fileId ?? "").trim();
    if (!fid) return null;
    const ts = Number.isFinite(Number(deletedAtMs)) && Number(deletedAtMs) > 0 ? Math.floor(Number(deletedAtMs)) : Date.now();
    this.#stmts.upsertTransferTombstone.run(fid, ts, String(deletedByMachine ?? "").trim());
    return this.getTransferTombstone(fid);
  }

  getTransferTombstone(fileId) {
    this.#assertOpen();
    const row = this.#stmts.getTransferTombstone.get(String(fileId ?? "").trim());
    if (!row) return null;
    return {
      file_id: row.file_id,
      deleted_at_ms: Number(row.deleted_at_ms),
      deleted_by_machine: String(row.deleted_by_machine ?? ""),
    };
  }

  isTransferFileTombstoned(fileId) {
    return Boolean(this.getTransferTombstone(fileId));
  }

  listTransferTombstones({ limit = 2000 } = {}) {
    this.#assertOpen();
    const safeLimit = Math.max(1, Math.min(10_000, Number(limit) || 2000));
    return this.#stmts.listTransferTombstones.all(safeLimit).map((row) => ({
      file_id: row.file_id,
      deleted_at_ms: Number(row.deleted_at_ms),
      deleted_by_machine: String(row.deleted_by_machine ?? ""),
    }));
  }

  mergeTransferTombstones(items = []) {
    this.#assertOpen();
    if (!Array.isArray(items) || items.length === 0) return { merged: 0 };
    return this.#withTransaction(() => {
      let merged = 0;
      for (const item of items) {
        const fid = typeof item?.file_id === "string" ? item.file_id.trim() : "";
        if (!fid) continue;
        const ts = Number.isFinite(Number(item.deleted_at_ms)) && Number(item.deleted_at_ms) > 0
          ? Math.floor(Number(item.deleted_at_ms))
          : Date.now();
        const by = typeof item.deleted_by_machine === "string" ? item.deleted_by_machine.trim() : "";
        this.#stmts.upsertTransferTombstone.run(fid, ts, by);
        merged += 1;
      }
      return { merged };
    });
  }

  listEntitySummaries({ ownerEntity = "P_owner" } = {}) {
    this.#assertOpen();
    const rows = this.#db.prepare(`
      SELECT
        COALESCE(NULLIF(e.logical_entity, ''), e.target_entity) AS entity_id,
        COUNT(*) AS total_count,
        MAX(e.local_cursor_seq) AS max_cursor_seq,
        MAX(e.created_at_ms) AS last_created_at_ms,
        COALESCE(p.read_cursor_seq, 0) AS read_cursor_seq,
        COALESCE(p.read_until_ts_ms, 0) AS read_until_ts_ms,
        COALESCE(p.muted, 0) AS muted,
        COALESCE(p.pinned, 0) AS pinned,
        SUM(
          CASE
            WHEN e.local_cursor_seq > COALESCE(p.read_cursor_seq, 0)
              AND (COALESCE(p.read_until_ts_ms, 0) <= 0 OR e.created_at_ms > COALESCE(p.read_until_ts_ms, 0))
              AND e.origin_kind != 'human_owner'
            THEN 1 ELSE 0
          END
        ) AS unread_count
      FROM envelopes e
      LEFT JOIN conversation_prefs p
        ON p.entity_id = COALESCE(NULLIF(e.logical_entity, ''), e.target_entity)
      WHERE e.origin_kind != 'system_control'
        AND e.target_entity != 'L_catlink_rpc'
        AND e.target_entity NOT LIKE 'L_catlink_rpc:%'
        AND e.target_entity != 'L_catlink_owner_sync'
        AND e.target_entity NOT LIKE 'dm:%'
        AND e.target_entity NOT LIKE 'room:%'
        AND e.target_entity NOT LIKE 'u:%'
        AND e.logical_entity != 'sys:transfer_tombstone'
        AND e.logical_entity NOT LIKE 'dm:%'
        AND e.logical_entity NOT LIKE 'room:%'
        AND e.logical_entity NOT LIKE 'u:%'
        AND NOT (
          e.target_entity = ?
          AND (e.logical_entity = '' OR e.logical_entity = 'owner:inbox' OR e.logical_entity = ?)
        )
      GROUP BY COALESCE(NULLIF(e.logical_entity, ''), e.target_entity)
      ORDER BY COALESCE(p.pinned, 0) DESC, MAX(e.created_at_ms) DESC
    `).all(ownerEntity ?? "", ownerEntity ?? "");
    const getLastByCursor = this.#db.prepare(
      "SELECT raw_envelope_json, local_cursor_seq FROM envelopes WHERE local_cursor_seq = ? LIMIT 1"
    );
    const out = rows.map((r) => {
      const lastRow = getLastByCursor.get(Number(r.max_cursor_seq));
      return {
        entity_id: r.entity_id,
        total_count: Number(r.total_count),
        max_cursor_seq: Number(r.max_cursor_seq),
        last_created_at_ms: Number(r.last_created_at_ms),
        read_cursor_seq: Number(r.read_cursor_seq),
        muted: Boolean(r.muted),
        pinned: Boolean(r.pinned),
        unread_count: Number(r.unread_count ?? 0),
        last_envelope: lastRow ? JSON.parse(lastRow.raw_envelope_json) : null,
      };
    });

    // Aggregate owner:inbox summary ONLY over system/unassigned notifications (NOT duplicated from conv:... private replies!)
    if (ownerEntity) {
      const inboxRow = this.#db.prepare(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(MAX(e.local_cursor_seq), 0) AS max_cursor_seq,
          COALESCE(MAX(e.created_at_ms), 0) AS last_created_at_ms,
          COALESCE(p.read_cursor_seq, 0) AS read_cursor_seq,
          COALESCE(p.read_until_ts_ms, 0) AS read_until_ts_ms,
          COALESCE(p.muted, 0) AS muted,
          COALESCE(p.pinned, 1) AS pinned,
          SUM(
            CASE
              WHEN e.local_cursor_seq > COALESCE(p.read_cursor_seq, 0)
                AND (COALESCE(p.read_until_ts_ms, 0) <= 0 OR e.created_at_ms > COALESCE(p.read_until_ts_ms, 0))
                AND e.origin_kind != 'human_owner'
              THEN 1 ELSE 0
            END
          ) AS unread_count
        FROM envelopes e
        LEFT JOIN conversation_prefs p ON p.entity_id = 'owner:inbox'
        WHERE e.target_entity = ?
          AND (e.logical_entity = '' OR e.logical_entity = 'owner:inbox' OR e.logical_entity = ?)
          AND e.origin_kind != 'system_control'
          AND e.logical_entity != 'sys:transfer_tombstone'
      `).get(ownerEntity, ownerEntity);
      if (inboxRow && Number(inboxRow.total_count) > 0) {
        const lastRow = getLastByCursor.get(Number(inboxRow.max_cursor_seq));
        const inboxSummary = {
          entity_id: "owner:inbox",
          total_count: Number(inboxRow.total_count),
          max_cursor_seq: Number(inboxRow.max_cursor_seq),
          last_created_at_ms: Number(inboxRow.last_created_at_ms),
          read_cursor_seq: Number(inboxRow.read_cursor_seq),
          muted: Boolean(inboxRow.muted),
          pinned: Boolean(inboxRow.pinned),
          unread_count: Number(inboxRow.unread_count ?? 0),
          last_envelope: lastRow ? JSON.parse(lastRow.raw_envelope_json) : null,
        };
        const existingIdx = out.findIndex((item) => item.entity_id === "owner:inbox");
        if (existingIdx >= 0) out[existingIdx] = inboxSummary;
        else out.unshift(inboxSummary);
      }
    }

    return out;
  }

  listUnbackfilledOwnerEnvelopes(ownerEntity = "P_owner", limit = 1000) {
    this.#assertOpen();
    if (!ownerEntity) return [];
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));
    const rows = this.#db
      .prepare(
        `SELECT msg_id, raw_envelope_json FROM envelopes
         WHERE target_entity = ?
           AND (logical_entity = '' OR logical_entity = ?)
           AND origin_kind != 'system_control'
         ORDER BY local_cursor_seq DESC
         LIMIT ?`
      )
      .all(ownerEntity, ownerEntity, safeLimit);
    return rows.map((r) => ({ msg_id: r.msg_id, envelope: JSON.parse(r.raw_envelope_json) }));
  }

  getOwnerProfileSync() {
    this.#assertOpen();
    const stored = this.getMetaJson("catlink_owner_profile_sync", {
      version: 0,
      updated_at_ms: 0,
      profile: {},
    });
    if (stored && stored.profile && typeof stored.profile === "object" && Object.prototype.hasOwnProperty.call(stored.profile, "solar_location")) {
      const cleaned = { ...stored.profile };
      delete cleaned.solar_location;
      return { ...stored, profile: cleaned };
    }
    return stored;
  }

  listOwnerProfileHistory() {
    this.#assertOpen();
    const list = this.getMetaJson(PROFILE_HISTORY_META_KEY, []);
    return Array.isArray(list) ? list : [];
  }

  saveOwnerProfileSync({
    profile,
    updatedAtMs = Date.now(),
    forceReplace = false,
    allowDestructiveWipe = false,
    allowedEmptyCategories = [],
    validateMerged = null,
    preserveLegacyAvatarsFromCurrent = false,
    seedAvatarsAfterApply = null,
    maxActiveAvatars = DEFAULT_MAX_OWNER_AVATARS,
    nowMs = Date.now(),
  } = {}) {
    this.#assertOpen();
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      throw createRelayError("PROFILE_INVALID", "profile object is required");
    }
    return this.#withTransaction(() => {
      const current = this.getOwnerProfileSync();
      const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
      const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
      const rawTs = Number(updatedAtMs);
      const safeTs =
        Number.isFinite(rawTs) && rawTs > 0
          ? Math.min(Math.floor(rawTs), maxAllowedTs)
          : safeNow;
      if (safeTs < Number(current.updated_at_ms ?? 0)) {
        return { applied: false, current, seededItems: [] };
      }
      const mergedProfile = forceReplace
        ? { ...profile }
        : { ...(current.profile ?? {}), ...profile };
      if (Object.prototype.hasOwnProperty.call(mergedProfile, "solar_location")) {
        delete mergedProfile.solar_location;
      }
      if (Object.prototype.hasOwnProperty.call(mergedProfile, "confirm_wipe")) {
        delete mergedProfile.confirm_wipe;
      }
      if (Object.prototype.hasOwnProperty.call(mergedProfile, "allowed_empty_categories")) {
        delete mergedProfile.allowed_empty_categories;
      }
      if (typeof validateMerged === "function") {
        validateMerged(mergedProfile);
      }
      if (!allowDestructiveWipe && isDestructiveProfileWipe(current.profile, mergedProfile, { allowedEmptyCategories })) {
        throw createRelayError(
          "PROFILE_DESTRUCTIVE_WIPE_REJECTED",
          "Refusing destructive profile update that wipes populated owner profile assets without confirm_wipe=true"
        );
      }
      if (Number(current.version ?? 0) > 0 && current.profile && Object.keys(current.profile).length > 0) {
        const history = this.listOwnerProfileHistory().filter((h) => Number(h?.version) !== Number(current.version));
        const snapshot = {
          version: Number(current.version),
          updated_at_ms: Number(current.updated_at_ms ?? 0),
          archived_at_ms: safeNow,
          profile: current.profile,
        };
        const snapBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
        if (snapBytes <= MAX_PROFILE_HISTORY_TOTAL_BYTES) {
          history.push(snapshot);
          while (history.length > MAX_PROFILE_HISTORY_ENTRIES) {
            history.shift();
          }
          const sizes = history.map((h, i) => (i === history.length - 1 ? snapBytes : Buffer.byteLength(JSON.stringify(h), "utf8")));
          let totalHistoryBytes = sizes.reduce((a, b) => a + b, 0) + Math.max(2, history.length + 1);
          while (history.length > 1 && totalHistoryBytes > MAX_PROFILE_HISTORY_TOTAL_BYTES) {
            history.shift();
            totalHistoryBytes -= sizes.shift() + 1;
          }
          this.setMetaJson(PROFILE_HISTORY_META_KEY, history);
        }
      }
      // Preserve previously authorized empty-category flags while those categories remain empty,
      // so subsequent edits (e.g. changing theme/name) never break offline peer reconciliation.
      const prevAllowed = Array.isArray(current.allowed_empty_categories) ? current.allowed_empty_categories : [];
      const mergedAllowed = new Set(
        Array.isArray(allowedEmptyCategories)
          ? allowedEmptyCategories.filter((x) => x === "custom_stickers" || x === "entity_aliases" || x === "entity_avatars")
          : []
      );
      if (
        prevAllowed.includes("custom_stickers") &&
        (!Array.isArray(mergedProfile.custom_stickers) || mergedProfile.custom_stickers.length === 0)
      ) {
        mergedAllowed.add("custom_stickers");
      }
      if (
        prevAllowed.includes("entity_aliases") &&
        (!mergedProfile.entity_aliases ||
          typeof mergedProfile.entity_aliases !== "object" ||
          Object.keys(mergedProfile.entity_aliases).length === 0)
      ) {
        mergedAllowed.add("entity_aliases");
      }
      if (
        (prevAllowed.includes("entity_avatars") || mergedProfile.avatars_managed_separately === true) &&
        (!mergedProfile.entity_avatars ||
          typeof mergedProfile.entity_avatars !== "object" ||
          Object.keys(mergedProfile.entity_avatars).length === 0)
      ) {
        mergedAllowed.add("entity_avatars");
      }
      // Clear exemption once category is repopulated
      if (Array.isArray(mergedProfile.custom_stickers) && mergedProfile.custom_stickers.length > 0) {
        mergedAllowed.delete("custom_stickers");
      }
      if (
        mergedProfile.entity_aliases &&
        typeof mergedProfile.entity_aliases === "object" &&
        Object.keys(mergedProfile.entity_aliases).length > 0
      ) {
        mergedAllowed.delete("entity_aliases");
      }
      if (
        mergedProfile.entity_avatars &&
        typeof mergedProfile.entity_avatars === "object" &&
        Object.keys(mergedProfile.entity_avatars).length > 0
      ) {
        mergedAllowed.delete("entity_avatars");
      }
      const next = {
        version: Number(current.version ?? 0) + 1,
        updated_at_ms: Math.max(Number(current.updated_at_ms ?? 0), safeTs),
        profile: mergedProfile,
        allowed_empty_categories: [...mergedAllowed],
      };
      this.setMetaJson("catlink_owner_profile_sync", next);

      // Atomically migrate / mirror avatars in the exact same SQLite transaction only AFTER profile commit succeeds
      const seededItems = [];
      if (
        preserveLegacyAvatarsFromCurrent &&
        current.profile?.entity_avatars &&
        typeof current.profile.entity_avatars === "object" &&
        !Array.isArray(current.profile.entity_avatars) &&
        Object.keys(current.profile.entity_avatars).length > 0
      ) {
        const resPrev = this.#seedOwnerEntityAvatarsInTx(
          current.profile.entity_avatars,
          current.updated_at_ms || 1,
          { nowMs: safeNow, maxActive: maxActiveAvatars, overwriteExisting: false }
        );
        seededItems.push(...resPrev.seededItems);
      }
      if (Array.isArray(seedAvatarsAfterApply)) {
        for (const seedSpec of seedAvatarsAfterApply) {
          if (!seedSpec?.map || typeof seedSpec.map !== "object" || Array.isArray(seedSpec.map)) continue;
          const resSeed = this.#seedOwnerEntityAvatarsInTx(
            seedSpec.map,
            seedSpec.updatedAtMs ?? next.updated_at_ms,
            {
              nowMs: safeNow,
              maxActive: maxActiveAvatars,
              overwriteExisting: Boolean(seedSpec.overwriteExisting),
            }
          );
          seededItems.push(...resSeed.seededItems);
        }
      }

      return { applied: true, current: next, seededItems };
    });
  }

  #pruneAvatarTombstones(safeNow) {
    this.#stmts.deleteExpiredAvatarTombstones.run(Math.max(0, safeNow - AVATAR_TOMBSTONE_TTL_MS));
    const tombCount = Number(this.#stmts.countAvatarTombstones.get()?.c ?? 0);
    if (tombCount > MAX_OWNER_AVATAR_TOMBSTONES) {
      this.#stmts.pruneOldestAvatarTombstones.run(tombCount - MAX_OWNER_AVATAR_TOMBSTONES);
    }
  }

  #seedOwnerEntityAvatarsFromLegacyProfile() {
    try {
      const stats = this.#stmts.countActiveOwnerEntityAvatars.get();
      const maxAny = Number(this.#stmts.maxAnyOwnerEntityAvatarUpdated.get()?.max_updated ?? 0);
      if (Number(stats?.count ?? 0) > 0 || maxAny > 0) return;
      const saved = this.getOwnerProfileSync();
      const legacyMap = saved?.profile?.entity_avatars;
      if (!legacyMap || typeof legacyMap !== "object" || Array.isArray(legacyMap)) return;
      const fallbackTs = Math.max(1, Number(saved?.updated_at_ms ?? 1));
      this.seedOwnerEntityAvatarsFromMap(legacyMap, fallbackTs, {
        nowMs: Date.now(),
        maxActive: DEFAULT_MAX_OWNER_AVATARS,
        overwriteExisting: false,
      });
    } catch {
      // Best-effort one-time bootstrap migration from legacy profile JSON
    }
  }

  #seedOwnerEntityAvatarsInTx(
    entityAvatarsMap,
    fallbackUpdatedAtMs = Date.now(),
    { nowMs = Date.now(), maxActive = DEFAULT_MAX_OWNER_AVATARS, overwriteExisting = false } = {}
  ) {
    if (!entityAvatarsMap || typeof entityAvatarsMap !== "object" || Array.isArray(entityAvatarsMap)) {
      return { seeded: 0, seededItems: [], count: Number(this.#stmts.countActiveOwnerEntityAvatars.get()?.count ?? 0) };
    }
    const entries = Object.entries(entityAvatarsMap);
    if (entries.length === 0) {
      return { seeded: 0, seededItems: [], count: Number(this.#stmts.countActiveOwnerEntityAvatars.get()?.count ?? 0) };
    }
    const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
    const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
    const rawTs = Number(fallbackUpdatedAtMs);
    const safeTs = Number.isFinite(rawTs) && rawTs > 0 ? Math.min(Math.floor(rawTs), maxAllowedTs) : safeNow;
    let activeCount = Number(this.#stmts.countActiveOwnerEntityAvatars.get()?.count ?? 0);
    let seeded = 0;
    const seededItems = [];
    for (const [rawId, rawVal] of entries) {
      let entityId;
      let checked;
      try {
        entityId = validateAvatarEntityId(rawId);
        checked = validateAvatarDataUrl(rawVal);
      } catch {
        continue;
      }
      const existing = this.#stmts.getOwnerEntityAvatarById.get(entityId);
      if (existing) {
        if (!overwriteExisting) continue;
        const exDeleted = Number(existing.deleted) === 1;
        if (Number(existing.updated_at_ms) >= safeTs) continue;
        if (!exDeleted && existing.sha256 === checked.sha256) continue;
        if (exDeleted && activeCount >= maxActive) continue;
      } else {
        if (activeCount >= maxActive) break;
      }
      const wasActive = Boolean(existing && Number(existing.deleted) === 0);
      this.#stmts.upsertOwnerEntityAvatar.run(entityId, checked.data_url, checked.sha256, checked.bytes, safeTs, 0);
      if (!wasActive) activeCount += 1;
      seeded += 1;
      seededItems.push({
        entity_id: entityId,
        data_url: checked.data_url,
        sha256: checked.sha256,
        bytes: checked.bytes,
        updated_at_ms: safeTs,
        deleted: false,
      });
    }
    return { seeded, seededItems, count: activeCount };
  }

  seedOwnerEntityAvatarsFromMap(
    entityAvatarsMap,
    fallbackUpdatedAtMs = Date.now(),
    { nowMs = Date.now(), maxActive = DEFAULT_MAX_OWNER_AVATARS, overwriteExisting = false } = {}
  ) {
    this.#assertOpen();
    if (!entityAvatarsMap || typeof entityAvatarsMap !== "object" || Array.isArray(entityAvatarsMap)) {
      return { seeded: 0, seededItems: [], count: this.getOwnerEntityAvatarStats().count };
    }
    const entries = Object.entries(entityAvatarsMap);
    if (entries.length === 0) {
      return { seeded: 0, seededItems: [], count: this.getOwnerEntityAvatarStats().count };
    }
    return this.#withTransaction(() =>
      this.#seedOwnerEntityAvatarsInTx(entityAvatarsMap, fallbackUpdatedAtMs, {
        nowMs,
        maxActive,
        overwriteExisting,
      })
    );
  }

  getOwnerEntityAvatarStats() {
    this.#assertOpen();
    const active = this.#stmts.countActiveOwnerEntityAvatars.get();
    const maxAny = this.#stmts.maxAnyOwnerEntityAvatarUpdated.get();
    return {
      count: Number(active?.count ?? 0),
      updated_at_ms: Math.max(Number(active?.max_updated ?? 0), Number(maxAny?.max_updated ?? 0)),
    };
  }

  getOwnerEntityAvatarManifest({ includeDeleted = false } = {}) {
    this.#assertOpen();
    const rows = this.#stmts.listAllOwnerEntityAvatars.all();
    const manifest = {};
    let activeCount = 0;
    let maxUpdatedAtMs = 0;
    for (const r of rows) {
      const isDeleted = Number(r.deleted) === 1;
      const ts = Number(r.updated_at_ms ?? 0);
      if (ts > maxUpdatedAtMs) maxUpdatedAtMs = ts;
      if (!isDeleted) activeCount += 1;
      if (!isDeleted || includeDeleted) {
        manifest[r.entity_id] = {
          sha256: String(r.sha256 ?? ""),
          bytes: Number(r.bytes ?? 0),
          updated_at_ms: ts,
          deleted: isDeleted,
        };
      }
    }
    return { count: activeCount, updated_at_ms: maxUpdatedAtMs, manifest };
  }

  getOwnerEntityAvatarsByKeys(keys, { includeDeleted = false } = {}) {
    this.#assertOpen();
    const items = {};
    const missing = [];
    const seen = new Set();
    for (const rawKey of Array.isArray(keys) ? keys : []) {
      const entityId = String(rawKey ?? "").trim();
      if (!entityId || seen.has(entityId)) continue;
      seen.add(entityId);
      const row = this.#stmts.getOwnerEntityAvatarById.get(entityId);
      if (!row || (Number(row.deleted) === 1 && !includeDeleted)) {
        missing.push(entityId);
        continue;
      }
      const isDeleted = Number(row.deleted) === 1;
      items[entityId] = {
        data_url: isDeleted ? "" : String(row.data_url ?? ""),
        sha256: isDeleted ? "" : String(row.sha256 ?? ""),
        bytes: isDeleted ? 0 : Number(row.bytes ?? 0),
        updated_at_ms: Number(row.updated_at_ms ?? 0),
        deleted: isDeleted,
      };
    }
    return { items, missing };
  }

  getLegacyFallbackEntityAvatars({ maxEntries = 64, maxTotalBytes = 900 * 1024 } = {}) {
    this.#assertOpen();
    const rows = this.#stmts.listActiveOwnerEntityAvatars.all();
    const out = {};
    let count = 0;
    let usedBytes = 2;
    for (const row of rows) {
      if (count >= maxEntries) break;
      const dataUrl = String(row.data_url ?? "");
      if (!dataUrl) continue;
      const entryBytes =
        Buffer.byteLength(JSON.stringify(row.entity_id), "utf8") +
        Buffer.byteLength(JSON.stringify(dataUrl), "utf8") +
        2;
      if (usedBytes + entryBytes > maxTotalBytes) continue;
      out[row.entity_id] = dataUrl;
      usedBytes += entryBytes;
      count += 1;
    }
    return out;
  }

  upsertOwnerEntityAvatars(items, { nowMs = Date.now(), maxActive = DEFAULT_MAX_OWNER_AVATARS } = {}) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
      const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
      this.#pruneAvatarTombstones(safeNow);

      const activeCount = Number(this.#stmts.countActiveOwnerEntityAvatars.get()?.count ?? 0);
      const pendingNewActive = new Set();
      const toApply = [];
      const skipped = [];

      for (const item of Array.isArray(items) ? items : []) {
        const entityId = String(item.entity_id);
        const rawTs = Number(item.updated_at_ms);
        const explicitTs = item.explicit_ts !== false && Number.isFinite(rawTs) && rawTs > 0;
        let safeTs = Number.isFinite(rawTs) && rawTs > 0 ? Math.min(Math.floor(rawTs), maxAllowedTs) : safeNow;
        const existing = this.#stmts.getOwnerEntityAvatarById.get(entityId);
        if (existing) {
          const exTs = Number(existing.updated_at_ms ?? 0);
          const exDeleted = Number(existing.deleted) === 1;
          if (!explicitTs && safeTs <= exTs) {
            safeTs = Math.min(exTs + 1, maxAllowedTs);
          }
          if (safeTs < exTs) {
            skipped.push({ entity_id: entityId, reason: "stale_timestamp" });
            continue;
          }
          if (safeTs === exTs) {
            // Consistent with inbound LWW: delete tombstone beats active on identical timestamp
            if (exDeleted) {
              skipped.push({ entity_id: entityId, reason: "stale_timestamp" });
              continue;
            }
            if (existing.sha256 === item.sha256) {
              skipped.push({ entity_id: entityId, reason: "unchanged" });
              continue;
            }
            if (item.sha256 <= existing.sha256) {
              skipped.push({ entity_id: entityId, reason: "tie_breaker_lost" });
              continue;
            }
          }
          if (exDeleted) pendingNewActive.add(entityId);
        } else {
          pendingNewActive.add(entityId);
        }
        toApply.push({
          entity_id: entityId,
          data_url: item.data_url,
          sha256: item.sha256,
          bytes: Number(item.bytes),
          updated_at_ms: safeTs,
          deleted: false,
        });
      }

      if (activeCount + pendingNewActive.size > maxActive) {
        throw createRelayError(
          "PROFILE_TOO_LARGE",
          `Owner entity avatars limit (${maxActive}) exceeded (${activeCount} existing + ${pendingNewActive.size} new)`
        );
      }

      for (const it of toApply) {
        this.#stmts.upsertOwnerEntityAvatar.run(
          it.entity_id,
          it.data_url,
          it.sha256,
          it.bytes,
          it.updated_at_ms,
          0
        );
      }

      const stats = this.getOwnerEntityAvatarStats();
      return {
        applied: toApply,
        skipped,
        count: stats.count,
        updated_at_ms: stats.updated_at_ms,
      };
    });
  }

  deleteOwnerEntityAvatars(items, { nowMs = Date.now() } = {}) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
      const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
      this.#pruneAvatarTombstones(safeNow);

      const deleted = [];
      const skipped = [];
      for (const item of Array.isArray(items) ? items : []) {
        const entityId = String(item.entity_id);
        const rawTs = Number(item.updated_at_ms);
        const explicitTs = item.explicit_ts !== false && Number.isFinite(rawTs) && rawTs > 0;
        let safeTs = Number.isFinite(rawTs) && rawTs > 0 ? Math.min(Math.floor(rawTs), maxAllowedTs) : safeNow;
        const existing = this.#stmts.getOwnerEntityAvatarById.get(entityId);
        if (existing) {
          const exTs = Number(existing.updated_at_ms ?? 0);
          const exDeleted = Number(existing.deleted) === 1;
          if (!explicitTs && safeTs <= exTs) {
            safeTs = Math.min(exTs + 1, maxAllowedTs);
          }
          if (safeTs < exTs || (exDeleted && safeTs <= exTs)) {
            skipped.push({ entity_id: entityId, reason: exDeleted ? "already_deleted" : "stale_timestamp" });
            continue;
          }
        }
        const effectiveTs = existing ? Math.max(safeTs, Number(existing.updated_at_ms ?? 0)) : safeTs;
        this.#stmts.upsertOwnerEntityAvatar.run(entityId, "", "", 0, effectiveTs, 1);
        deleted.push({
          entity_id: entityId,
          data_url: "",
          sha256: "",
          bytes: 0,
          updated_at_ms: effectiveTs,
          deleted: true,
        });
      }
      this.#pruneAvatarTombstones(safeNow);
      const stats = this.getOwnerEntityAvatarStats();
      return {
        deleted,
        skipped,
        count: stats.count,
        updated_at_ms: stats.updated_at_ms,
      };
    });
  }

  applyInboundOwnerEntityAvatarSync(items, { nowMs = Date.now(), maxActive = DEFAULT_MAX_OWNER_AVATARS } = {}) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
      const maxAllowedTs = safeNow + MAX_FUTURE_CLOCK_SKEW_MS;
      this.#pruneAvatarTombstones(safeNow);

      // Soft headroom for authenticated peer sync so concurrent offline additions near maxActive (e.g. 1023 + 1 on two PCs)
      // still converge identically on both peers instead of diverging on first-come-first-served drops.
      const inboundMaxActive = maxActive + 128;
      let activeCount = Number(this.#stmts.countActiveOwnerEntityAvatars.get()?.count ?? 0);
      const applied = [];
      for (const item of Array.isArray(items) ? items : []) {
        const entityId = String(item.entity_id);
        const rawTs = Number(item.updated_at_ms);
        const safeTs = Number.isFinite(rawTs) && rawTs > 0 ? Math.min(Math.floor(rawTs), maxAllowedTs) : safeNow;
        const isDelete = Boolean(item.deleted);
        const existing = this.#stmts.getOwnerEntityAvatarById.get(entityId);
        if (existing) {
          const exTs = Number(existing.updated_at_ms ?? 0);
          const exDeleted = Number(existing.deleted) === 1;
          if (safeTs < exTs) continue;
          if (safeTs === exTs) {
            // Deterministic total order: delete beats active; for active-vs-active higher sha256 wins
            if (!isDelete && exDeleted) continue;
            if (isDelete && exDeleted) continue;
            if (!isDelete && !exDeleted && item.sha256 <= existing.sha256) continue;
          }
          if (isDelete) {
            this.#stmts.upsertOwnerEntityAvatar.run(entityId, "", "", 0, safeTs, 1);
            if (!exDeleted) activeCount = Math.max(0, activeCount - 1);
            applied.push({ entity_id: entityId, data_url: "", sha256: "", bytes: 0, updated_at_ms: safeTs, deleted: true });
          } else {
            if (exDeleted && activeCount >= inboundMaxActive) continue;
            this.#stmts.upsertOwnerEntityAvatar.run(entityId, item.data_url, item.sha256, Number(item.bytes), safeTs, 0);
            if (exDeleted) activeCount += 1;
            applied.push({
              entity_id: entityId,
              data_url: item.data_url,
              sha256: item.sha256,
              bytes: Number(item.bytes),
              updated_at_ms: safeTs,
              deleted: false,
            });
          }
        } else {
          if (isDelete) {
            this.#stmts.upsertOwnerEntityAvatar.run(entityId, "", "", 0, safeTs, 1);
            applied.push({ entity_id: entityId, data_url: "", sha256: "", bytes: 0, updated_at_ms: safeTs, deleted: true });
          } else {
            if (activeCount >= inboundMaxActive) continue;
            this.#stmts.upsertOwnerEntityAvatar.run(entityId, item.data_url, item.sha256, Number(item.bytes), safeTs, 0);
            activeCount += 1;
            applied.push({
              entity_id: entityId,
              data_url: item.data_url,
              sha256: item.sha256,
              bytes: Number(item.bytes),
              updated_at_ms: safeTs,
              deleted: false,
            });
          }
        }
      }
      this.#pruneAvatarTombstones(safeNow);
      const stats = this.getOwnerEntityAvatarStats();
      return {
        applied,
        count: stats.count,
        updated_at_ms: stats.updated_at_ms,
      };
    });
  }

  upsertUploadCacheEntry(entry) {
    this.#assertOpen();
    const scope = entry.scope === "transfer" ? "transfer" : "upload";
    this.#stmts.upsertUploadEntry.run(
      entry.file_id,
      entry.name,
      entry.mime_type,
      Number(entry.bytes),
      entry.sha256,
      entry.filePath,
      Number(entry.created_at_ms ?? Date.now()),
      Number(entry.lastUsedMs ?? Date.now()),
      Number(entry.pinUntilMs ?? 0),
      scope
    );
  }

  getUploadCacheEntry(fileId) {
    this.#assertOpen();
    const row = this.#stmts.getUploadEntry.get(String(fileId ?? ""));
    if (!row) return null;
    return {
      file_id: row.file_id,
      name: row.name,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      filePath: row.file_path,
      created_at_ms: Number(row.created_at_ms),
      lastUsedMs: Number(row.last_used_ms),
      pinUntilMs: Number(row.pin_until_ms ?? 0),
      scope: row.scope === "transfer" ? "transfer" : "upload",
    };
  }

  touchUploadCacheEntry(fileId, lastUsedMs = Date.now(), pinUntilMs = 0) {
    this.#assertOpen();
    this.#stmts.touchUploadEntry.run(Number(lastUsedMs), Number(pinUntilMs), String(fileId));
  }

  deleteUploadCacheEntry(fileId) {
    this.#assertOpen();
    this.#stmts.deleteUploadEntry.run(String(fileId));
  }

  listUploadCacheEntries() {
    this.#assertOpen();
    return this.#stmts.listUploadEntries.all().map((row) => ({
      file_id: row.file_id,
      name: row.name,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      filePath: row.file_path,
      created_at_ms: Number(row.created_at_ms),
      lastUsedMs: Number(row.last_used_ms),
      pinUntilMs: Number(row.pin_until_ms ?? 0),
      scope: row.scope === "transfer" ? "transfer" : "upload",
    }));
  }

  listUploadCacheEntriesByScope(scope = "transfer", { limit = 50 } = {}) {
    this.#assertOpen();
    const normScope = scope === "transfer" ? "transfer" : "upload";
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    return this.#stmts.listUploadEntriesByScopeDesc.all(normScope, safeLimit).map((row) => ({
      file_id: row.file_id,
      name: row.name,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      filePath: row.file_path,
      created_at_ms: Number(row.created_at_ms),
      lastUsedMs: Number(row.last_used_ms),
      pinUntilMs: Number(row.pin_until_ms ?? 0),
      scope: row.scope === "transfer" ? "transfer" : "upload",
    }));
  }

  clearUploadCacheEntries() {
    this.#assertOpen();
    this.#stmts.clearUploadEntries.run();
  }

  clearUploadCacheEntriesByScope(scope = "upload") {
    this.#assertOpen();
    const normScope = scope === "transfer" ? "transfer" : "upload";
    this.#stmts.clearUploadEntriesByScope.run(normScope);
  }

  upsertFileOriginRef(entry, { maxEntries = DEFAULT_MAX_FILE_ORIGIN_REFS } = {}) {
    this.#assertOpen();
    if (!entry || typeof entry !== "object" || !entry.file_id || !entry.origin_path) {
      throw createRelayError("FILE_ORIGIN_REF_INVALID", "file_id and origin_path are required");
    }
    const safeMax = Math.max(10, Math.min(100_000, Math.floor(Number(maxEntries) || DEFAULT_MAX_FILE_ORIGIN_REFS)));
    return this.#withTransaction(() => {
      this.#stmts.upsertFileOriginRef.run(
        String(entry.file_id),
        String(entry.origin_path),
        String(entry.name ?? "attachment.bin"),
        String(entry.mime_type ?? "application/octet-stream"),
        Number(entry.bytes),
        String(entry.sha256 ?? "").toLowerCase(),
        String(entry.head_sha256 ?? "").toLowerCase(),
        Number(entry.created_at_ms ?? Date.now()),
        Number(entry.last_rehydrated_at_ms ?? 0)
      );
      const total = Number(this.#stmts.countFileOriginRefs.get()?.c ?? 0);
      if (total > safeMax) {
        const targetAfterPrune = Math.max(1, Math.floor(safeMax * 0.9));
        this.#stmts.pruneOldestFileOriginRefs.run(Math.max(1, total - targetAfterPrune));
      }
      return this.getFileOriginRef(entry.file_id);
    });
  }

  getFileOriginRef(fileId) {
    this.#assertOpen();
    const row = this.#stmts.getFileOriginRef.get(String(fileId ?? ""));
    if (!row) return null;
    return {
      file_id: row.file_id,
      origin_path: row.origin_path,
      name: row.name,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: String(row.sha256 ?? "").toLowerCase(),
      head_sha256: String(row.head_sha256 ?? "").toLowerCase(),
      created_at_ms: Number(row.created_at_ms),
      last_rehydrated_at_ms: Number(row.last_rehydrated_at_ms ?? 0),
    };
  }

  touchFileOriginRefRehydrated(fileId, tsMs = Date.now()) {
    this.#assertOpen();
    this.#stmts.touchFileOriginRefRehydrated.run(Number(tsMs) || Date.now(), String(fileId ?? ""));
  }

  deleteFileOriginRef(fileId) {
    this.#assertOpen();
    this.#stmts.deleteFileOriginRef.run(String(fileId ?? ""));
  }

  countFileOriginRefs() {
    this.#assertOpen();
    return Number(this.#stmts.countFileOriginRefs.get()?.c ?? 0);
  }

  upsertBundleCacheEntry(cacheKey, dirPath, bytes, lastUsedMs = Date.now()) {
    this.#assertOpen();
    this.#stmts.upsertBundleEntry.run(String(cacheKey), String(dirPath), Number(bytes), Number(lastUsedMs));
  }

  touchBundleCacheEntry(cacheKey, lastUsedMs = Date.now()) {
    this.#assertOpen();
    this.#stmts.touchBundleEntry.run(Number(lastUsedMs), String(cacheKey));
  }

  deleteBundleCacheEntry(cacheKey) {
    this.#assertOpen();
    this.#stmts.deleteBundleEntry.run(String(cacheKey));
  }

  listBundleCacheEntries() {
    this.#assertOpen();
    return this.#stmts.listBundleEntries.all().map((row) => ({
      cacheKey: row.cache_key,
      dir: row.dir_path,
      bytes: Number(row.bytes),
      lastUsedMs: Number(row.last_used_ms),
    }));
  }

  clearBundleCacheEntries() {
    this.#assertOpen();
    this.#stmts.clearBundleEntries.run();
  }

  upsertChatThumbEntry(entry) {
    this.#assertOpen();
    this.#stmts.upsertChatThumb.run(
      String(entry.file_id),
      String(entry.mime_type),
      Number(entry.bytes),
      String(entry.sha256),
      String(entry.filePath),
      Number(entry.created_at_ms ?? Date.now()),
      Number(entry.lastUsedMs ?? Date.now())
    );
  }

  getChatThumbEntry(fileId) {
    this.#assertOpen();
    const row = this.#stmts.getChatThumb.get(String(fileId ?? ""));
    if (!row) return null;
    return {
      file_id: row.file_id,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      filePath: row.file_path,
      created_at_ms: Number(row.created_at_ms),
      lastUsedMs: Number(row.last_used_ms),
    };
  }

  touchChatThumbEntry(fileId, lastUsedMs = Date.now()) {
    this.#assertOpen();
    this.#stmts.touchChatThumb.run(Number(lastUsedMs), String(fileId));
  }

  deleteChatThumbEntry(fileId) {
    this.#assertOpen();
    this.#stmts.deleteChatThumb.run(String(fileId));
  }

  listChatThumbEntries() {
    this.#assertOpen();
    return this.#stmts.listChatThumbs.all().map((row) => ({
      file_id: row.file_id,
      mime_type: row.mime_type,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      filePath: row.file_path,
      created_at_ms: Number(row.created_at_ms),
      lastUsedMs: Number(row.last_used_ms),
    }));
  }

  getOutboundReceipt(deliveryId) {
    this.#assertOpen();
    const row = this.#stmts.getOutboundReceipt.get(String(deliveryId ?? ""));
    if (!row) return null;
    try {
      return JSON.parse(row.receipt_json);
    } catch {
      return null;
    }
  }

  saveOutboundReceipt(deliveryId, receiptObj, { routeKey = null, maxEntries = 4096 } = {}) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      this.#stmts.upsertOutboundReceipt.run(
        String(deliveryId),
        String(receiptObj.message_id ?? ""),
        String(receiptObj.receipt_id ?? ""),
        String(receiptObj.persisted_at ?? new Date().toISOString()),
        routeKey ? String(routeKey) : null,
        JSON.stringify(receiptObj),
        Date.now()
      );
      const total = Number(this.#stmts.countOutboundReceipts.get()?.c ?? 0);
      if (total > maxEntries) {
        this.#stmts.pruneOldOutboundReceipts.run(total - Math.floor(maxEntries * 0.75));
      }
      return receiptObj;
    });
  }

  #hydrateDeliveryTrackerRow(row) {
    if (!row) return null;
    let coreTarget = null;
    if (typeof row.core_target_json === "string" && row.core_target_json) {
      try {
        coreTarget = JSON.parse(row.core_target_json);
      } catch {
        coreTarget = null;
      }
    }
    return {
      msg_id: row.msg_id,
      core_message_id: row.core_message_id,
      target_entity: row.target_entity,
      core_target: coreTarget,
      cursor: row.cursor ?? null,
      sent_stage4: Boolean(row.sent_stage4),
      processing_ack_seq: Number(row.processing_ack_seq ?? 0),
      status: row.status,
      terminal_result: row.terminal_result ?? null,
      terminal_note: row.terminal_note ?? null,
      created_at_ms: Number(row.created_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
      expires_at_ms: Number(row.expires_at_ms),
    };
  }

  upsertDeliveryTracker(record) {
    this.#assertOpen();
    if (!record?.msg_id || !record?.core_message_id || !record?.target_entity) {
      throw createRelayError("DELIVERY_TRACKER_INVALID", "msg_id, core_message_id, and target_entity are required");
    }
    const now = Date.now();
    const createdAtMs = Number(record.created_at_ms ?? now);
    const updatedAtMs = Number(record.updated_at_ms ?? now);
    const expiresAtMs = Number(record.expires_at_ms ?? createdAtMs + 24 * 60 * 60 * 1000);
    const coreTargetJson =
      record.core_target && typeof record.core_target === "object" ? JSON.stringify(record.core_target) : null;
    this.#stmts.upsertDeliveryTracker.run(
      String(record.msg_id),
      String(record.core_message_id),
      String(record.target_entity),
      coreTargetJson,
      record.cursor !== undefined && record.cursor !== null ? String(record.cursor) : null,
      record.sent_stage4 ? 1 : 0,
      Math.max(0, Math.floor(Number(record.processing_ack_seq ?? 0))),
      String(record.status ?? "active"),
      record.terminal_result !== undefined && record.terminal_result !== null ? String(record.terminal_result) : null,
      record.terminal_note !== undefined && record.terminal_note !== null ? String(record.terminal_note) : null,
      createdAtMs,
      updatedAtMs,
      expiresAtMs
    );
    return this.getDeliveryTracker(record.msg_id);
  }

  getDeliveryTracker(msgId) {
    this.#assertOpen();
    return this.#hydrateDeliveryTrackerRow(this.#stmts.getDeliveryTracker.get(String(msgId ?? "")));
  }

  updateDeliveryTrackerProgress(
    msgId,
    { cursor = null, sentStage4 = false, processingAckSeq = 0, status = null, updatedAtMs = Date.now() } = {}
  ) {
    this.#assertOpen();
    this.#stmts.updateDeliveryTrackerProgress.run(
      cursor !== undefined && cursor !== null ? String(cursor) : null,
      sentStage4 ? 1 : 0,
      Math.max(0, Math.floor(Number(processingAckSeq ?? 0))),
      status ? String(status) : null,
      Number(updatedAtMs ?? Date.now()),
      String(msgId)
    );
  }

  completeDeliveryTracker(
    msgId,
    {
      status = "completed",
      terminalResult = null,
      terminalNote = null,
      sentStage4 = false,
      processingAckSeq = 0,
      updatedAtMs = Date.now(),
    } = {}
  ) {
    this.#assertOpen();
    this.#stmts.completeDeliveryTracker.run(
      String(status),
      terminalResult !== undefined && terminalResult !== null ? String(terminalResult) : null,
      terminalNote !== undefined && terminalNote !== null ? String(terminalNote) : null,
      sentStage4 ? 1 : 0,
      Math.max(0, Math.floor(Number(processingAckSeq ?? 0))),
      Number(updatedAtMs ?? Date.now()),
      String(msgId)
    );
  }

  listActiveDeliveryTrackers({ limit = 200 } = {}) {
    this.#assertOpen();
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    return this.#stmts.listActiveDeliveryTrackers.all(safeLimit).map((r) => this.#hydrateDeliveryTrackerRow(r));
  }

  listSlowPollDeliveryTrackers({ limit = 20 } = {}) {
    this.#assertOpen();
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 20));
    return this.#stmts.listSlowPollDeliveryTrackers.all(safeLimit).map((r) => this.#hydrateDeliveryTrackerRow(r));
  }

  countSlowPollDeliveryTrackers() {
    this.#assertOpen();
    return Number(this.#stmts.countSlowPollDeliveryTrackers.get()?.c ?? 0);
  }

  listActiveDeliveryTrackersByEntity(targetEntity, { maxCreatedAtMs = Date.now() } = {}) {
    this.#assertOpen();
    if (!targetEntity) return [];
    return this.#stmts.listActiveDeliveryTrackersByEntity
      .all(String(targetEntity), Number(maxCreatedAtMs))
      .map((r) => this.#hydrateDeliveryTrackerRow(r));
  }

  pruneDeliveryTrackers(cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000) {
    this.#assertOpen();
    const res = this.#stmts.pruneDeliveryTrackers.run(Number(cutoffMs));
    return Number(res.changes ?? 0);
  }

  listUnfinishedCoreStateTracks({ reporterPeer, minUpdatedAtMs = 0, limit = 100 } = {}) {
    this.#assertOpen();
    if (!reporterPeer) return [];
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = this.#stmts.listUnfinishedCoreStateTracks.all(String(reporterPeer), Number(minUpdatedAtMs) || 0, safeLimit);
    const out = [];
    for (const r of rows) {
      let meta = {};
      try {
        meta = JSON.parse(r.meta_json || "{}");
      } catch {
        meta = {};
      }
      const coreMessageId = typeof meta?.core_message_id === "string" ? meta.core_message_id.trim() : "";
      if (!coreMessageId) continue;
      out.push({
        msg_id: r.msg_id,
        core_message_id: coreMessageId,
        target_entity:
          r.logical_entity ||
          (typeof meta?.conversation_entity === "string" && meta.conversation_entity.trim()) ||
          r.target_entity,
        stage: Number(r.stage),
        ack_seq: Number(r.ack_seq ?? 0),
        result: r.result ?? null,
        note: r.note ?? null,
        created_at_ms: Number(r.created_at_ms ?? r.updated_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      });
    }
    return out;
  }

  hasNewerAssistantReply({ logicalEntity, origMsgId = null, afterCreatedAtMs = 0 }) {
    this.#assertOpen();
    if (!logicalEntity) return false;
    const entity = String(logicalEntity);
    const ts = Number(afterCreatedAtMs) || 0;
    if (origMsgId) {
      const orig = this.#stmts.getEnvById.get(String(origMsgId));
      if (orig && Number.isFinite(Number(orig.local_cursor_seq))) {
        return Boolean(this.#stmts.hasNewerAssistantReplyByCursor.get(entity, Number(orig.local_cursor_seq), ts));
      }
    }
    return Boolean(this.#stmts.hasNewerAssistantReplyByTime.get(entity, ts));
  }

  upsertStateTrack(update) {
    this.#assertOpen();
    if (!update || typeof update !== "object" || !update.msg_id || !update.reporter_peer) {
      throw createRelayError("STATE_TRACK_INVALID", "State track update requires msg_id and reporter_peer");
    }

    return this.#withTransaction(() => {
      if (this.#stmts.isTombstoned.get(update.msg_id, update.target_entity ?? "")) {
        return { updated: false, tombstoned: true, current: null };
      }
      const existingRow = this.#stmts.getStateTrack.get(update.msg_id, update.reporter_peer);
      const existing = existingRow ? JSON.parse(existingRow.raw_state_json) : null;
      if (!shouldAdvanceStateTrack(existing, update)) {
        return { updated: false, tombstoned: false, current: existing };
      }

      const normalized = {
        msg_id: update.msg_id,
        target_entity: update.target_entity ?? existing?.target_entity ?? "",
        from_peer: update.from_peer ?? existing?.from_peer ?? "",
        reporter_peer: update.reporter_peer,
        stage: Number(update.stage),
        ack_seq: Number(update.ack_seq ?? 0),
        result: update.result ?? null,
        note: update.note ?? null,
        meta: update.meta && typeof update.meta === "object" ? update.meta : {},
        updated_at_ms: Number(update.updated_at_ms ?? Date.now()),
      };

      this.#stmts.upsertStateTrack.run(
        normalized.msg_id,
        normalized.reporter_peer,
        normalized.target_entity,
        normalized.from_peer,
        normalized.stage,
        normalized.ack_seq,
        normalized.result,
        normalized.note,
        JSON.stringify(normalized.meta),
        normalized.updated_at_ms,
        JSON.stringify(normalized)
      );

      return { updated: true, tombstoned: false, current: normalized };
    });
  }

  getStatesForMessage(msgId) {
    this.#assertOpen();
    return this.#stmts.getStatesByMsgId.all(msgId).map((r) => JSON.parse(r.raw_state_json));
  }

  getStatesForMessages(msgIds) {
    this.#assertOpen();
    if (!Array.isArray(msgIds) || msgIds.length === 0) return [];
    const results = [];
    for (const id of msgIds) {
      for (const row of this.#stmts.getStatesByMsgId.all(id)) {
        results.push(JSON.parse(row.raw_state_json));
      }
    }
    return results;
  }

  addTombstone({ kind, target_id, deleted_at_ms = Date.now() }) {
    this.#assertOpen();
    return this.mergeTombstones([{ kind, target_id, deleted_at_ms }]);
  }

  mergeTombstones(tombstones) {
    this.#assertOpen();
    if (!Array.isArray(tombstones) || tombstones.length === 0) {
      return { merged: 0, purgedEnvelopes: 0 };
    }
    return this.#withTransaction(() => {
      let merged = 0;
      let purgedEnvelopes = 0;
      for (const rawT of tombstones) {
        if (!rawT || !rawT.target_id) continue;
        const normKind = rawT.kind === "msg" ? "message" : rawT.kind;
        if (normKind !== "entity" && normKind !== "message") continue;
        this.#stmts.upsertTombstone.run(normKind, rawT.target_id, Number(rawT.deleted_at_ms ?? Date.now()));
        merged += 1;
        if (normKind === "message") {
          purgedEnvelopes += Number(this.#stmts.deleteEnvById.run(rawT.target_id).changes ?? 0);
          this.#stmts.deleteStatesByMsgId.run(rawT.target_id);
        } else if (normKind === "entity") {
          purgedEnvelopes += Number(this.#stmts.deleteEnvsByEntity.run(rawT.target_id).changes ?? 0);
          this.#stmts.deleteStatesByEntity.run(rawT.target_id);
        }
      }
      if (purgedEnvelopes > 0) this.#invalidateSizeCache();
      return { merged, purgedEnvelopes };
    });
  }

  listTombstones() {
    this.#assertOpen();
    return this.#stmts.listTombstones.all().map((row) => ({
      kind: row.kind,
      target_id: row.target_id,
      deleted_at_ms: Number(row.deleted_at_ms),
    }));
  }

  /**
   * Computes 6-hour bucket XOR digests and total XOR digest per WIRE_CONTRACT.md §5.
   */
  getRangeSummary({ entities = [], minCreatedAtMs = 0 } = {}) {
    this.#assertOpen();
    const filterEntities = Array.isArray(entities) && entities.length > 0 ? [...new Set(entities)] : null;
    let rows;
    if (filterEntities) {
      const placeholders = filterEntities.map(() => "?").join(", ");
      const stmt = this.#db.prepare(`
        SELECT msg_id, bucket_id, item_digest_blob
        FROM envelopes
        WHERE target_entity IN (${placeholders}) AND created_at_ms >= ? AND NOT ${EPHEMERAL_ENV_SQL_WHERE}
        ORDER BY bucket_id ASC, msg_id ASC
      `);
      rows = stmt.all(...filterEntities, minCreatedAtMs);
    } else {
      const stmt = this.#db.prepare(`
        SELECT msg_id, bucket_id, item_digest_blob
        FROM envelopes
        WHERE created_at_ms >= ? AND NOT ${EPHEMERAL_ENV_SQL_WHERE}
        ORDER BY bucket_id ASC, msg_id ASC
      `);
      rows = stmt.all(minCreatedAtMs);
    }

    const totalXor = Buffer.alloc(32, 0);
    const bucketMap = new Map();
    const bucketIdsMap = new Map();
    let totalCount = 0;

    for (const row of rows) {
      const bucketId = Number(row.bucket_id);
      const digest = Buffer.from(row.item_digest_blob);
      if (digest.length !== 32) continue;

      let entry = bucketMap.get(bucketId);
      if (!entry) {
        entry = { bucket_id: bucketId, count: 0, xorBuf: Buffer.alloc(32, 0) };
        bucketMap.set(bucketId, entry);
        bucketIdsMap.set(bucketId, []);
      }
      entry.count += 1;
      xorDigestInto(entry.xorBuf, digest);
      xorDigestInto(totalXor, digest);
      bucketIdsMap.get(bucketId).push(row.msg_id);
      totalCount += 1;
    }

    const buckets = [...bucketMap.values()]
      .sort((a, b) => a.bucket_id - b.bucket_id)
      .map((entry) => ({
        bucket_id: entry.bucket_id,
        count: entry.count,
        xor_hex: entry.count > 0 ? entry.xorBuf.toString("hex") : ZERO_XOR_HEX,
      }));

    // Compute state_xor_hex & matched states across matching target_entity / msg_ids
    let stateRows;
    if (filterEntities) {
      const placeholders = filterEntities.map(() => "?").join(", ");
      stateRows = this.#db
        .prepare(
          `SELECT raw_state_json FROM state_tracks
           WHERE (target_entity IN (${placeholders})
              OR msg_id IN (SELECT msg_id FROM envelopes WHERE target_entity IN (${placeholders}) AND created_at_ms >= ?))
             AND updated_at_ms >= ?
           ORDER BY msg_id ASC, reporter_peer ASC`,
        )
        .all(...filterEntities, ...filterEntities, minCreatedAtMs, minCreatedAtMs);
    } else {
      stateRows = this.#db
        .prepare(
          "SELECT raw_state_json FROM state_tracks WHERE updated_at_ms >= ? ORDER BY msg_id ASC, reporter_peer ASC",
        )
        .all(minCreatedAtMs);
    }

    const stateXor = Buffer.alloc(32, 0);
    const states = [];
    for (const sRow of stateRows) {
      try {
        const st = JSON.parse(sRow.raw_state_json);
        states.push(st);
        xorDigestInto(stateXor, computeStateDigestBytes(st));
      } catch {}
    }

    return {
      total_count: totalCount,
      total_xor_hex: totalCount > 0 ? totalXor.toString("hex") : ZERO_XOR_HEX,
      state_xor_hex: states.length > 0 ? stateXor.toString("hex") : ZERO_XOR_HEX,
      states,
      buckets,
      bucketIdsMap,
      tombstones: this.listTombstones(),
    };
  }

  saveManifest(manifest) {
    this.#assertOpen();
    if (!manifest || typeof manifest !== "object") {
      throw createRelayError("MANIFEST_INVALID", "Manifest object is required");
    }
    return this.#withTransaction(() => {
      const existing = this.loadManifest();
      if (existing && Number(manifest.epoch) < Number(existing.epoch)) {
        return { saved: false, current: existing };
      }
      this.#stmts.setMeta.run("cluster_manifest", JSON.stringify(manifest));
      return { saved: true, current: manifest };
    });
  }

  loadManifest() {
    this.#assertOpen();
    const row = this.#stmts.getMeta.get("cluster_manifest");
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  getMetaJson(key, fallback = null) {
    this.#assertOpen();
    const row = this.#stmts.getMeta.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return fallback;
    }
  }

  setMetaJson(key, value) {
    this.#assertOpen();
    this.#stmts.setMeta.run(key, JSON.stringify(value));
  }

  getStats() {
    this.#assertOpen();
    const row = this.#stmts.getStats.get();
    const tombstoneCount = Number(this.#db.prepare("SELECT COUNT(*) AS c FROM tombstones").get().c);
    const stateCount = Number(this.#db.prepare("SELECT COUNT(*) AS c FROM state_tracks").get().c);
    return {
      envelopes: Number(row.count),
      totalBytes: Number(row.total_bytes),
      maxCursorSeq: Number(row.max_cursor),
      stateTracks: stateCount,
      tombstones: tombstoneCount,
      maxEntries: this.#maxEntries,
      maxBytes: this.#maxBytes,
      ttlMs: this.#ttlMs,
    };
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
