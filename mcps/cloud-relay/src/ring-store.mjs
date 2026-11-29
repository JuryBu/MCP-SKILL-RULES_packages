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

const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

export function computeBucketId(createdAtMs) {
  return Math.floor(Number(createdAtMs) / BUCKET_MS);
}

export class RelayRingStore {
  #db;
  #dbPath;
  #maxEntries;
  #maxBytes;
  #ttlMs;
  #closed = false;
  #stmts;

  constructor(options = {}) {
    const dbPath = typeof options === "string" ? options : options.dbPath ?? ":memory:";
    this.#dbPath = dbPath;
    this.#maxEntries = Number(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#maxBytes = Number(options.maxBytes ?? DEFAULT_MAX_BYTES);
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
    `);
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
          msg_id, dedupe_key, from_peer, target_entity, origin_kind,
          created_at_ms, bucket_id, plain_sha256, item_digest_blob,
          raw_envelope_json, byte_size, local_cursor_seq, inserted_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getStats: this.#db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS total_bytes, COALESCE(MAX(local_cursor_seq), 0) AS max_cursor FROM envelopes"
      ),
      deleteExpired: this.#db.prepare("DELETE FROM envelopes WHERE created_at_ms < ?"),
      selectOldestIds: this.#db.prepare(
        "SELECT msg_id, byte_size FROM envelopes ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT ?"
      ),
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
    };
  }

  #withTransaction(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.#db.exec("COMMIT");
      return res;
    } catch (err) {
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

  putEnvelope(envelope, nowMs = Date.now()) {
    this.#assertOpen();
    if (!envelope || typeof envelope !== "object" || !envelope.msg_id) {
      throw createRelayError("ENVELOPE_INVALID", "Envelope with msg_id is required");
    }

    return this.#withTransaction(() => {
      if (this.#stmts.isTombstoned.get(envelope.msg_id, envelope.target_entity ?? "")) {
        return { status: "TOMBSTONED", inserted: false, envelope: null };
      }

      const existingById = this.#stmts.getEnvById.get(envelope.msg_id);
      if (existingById) {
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

  prune(nowMs = Date.now()) {
    this.#assertOpen();
    return this.#withTransaction(() => this.#pruneLocked(nowMs));
  }

  #pruneLocked(nowMs) {
    let removed = 0;
    const cutoffMs = nowMs - this.#ttlMs;
    const expRes = this.#stmts.deleteExpired.run(cutoffMs);
    removed += Number(expRes.changes ?? 0);
    this.#db
      .prepare("DELETE FROM state_tracks WHERE updated_at_ms < ? AND msg_id NOT IN (SELECT msg_id FROM envelopes)")
      .run(cutoffMs);

    let stats = this.#stmts.getStats.get();
    let count = Number(stats.count);
    let totalBytes = Number(stats.total_bytes);

    while (count > this.#maxEntries || totalBytes > this.#maxBytes) {
      const batchLimit = Math.max(16, Math.min(256, count - this.#maxEntries + 16));
      const oldest = this.#stmts.selectOldestIds.all(batchLimit);
      if (oldest.length === 0) break;
      for (const row of oldest) {
        if (count <= this.#maxEntries && totalBytes <= this.#maxBytes) break;
        this.#stmts.deleteEnvById.run(row.msg_id);
        this.#stmts.deleteStatesByMsgId.run(row.msg_id);
        count -= 1;
        totalBytes -= Number(row.byte_size);
        removed += 1;
      }
    }
    return { removed, count, totalBytes };
  }

  getEnvelope(msgId) {
    this.#assertOpen();
    const row = this.#stmts.getEnvById.get(msgId);
    if (!row) return null;
    return {
      envelope: JSON.parse(row.raw_envelope_json),
      localCursorSeq: Number(row.local_cursor_seq),
      bucketId: Number(row.bucket_id),
    };
  }

  deleteEnvelope(msgId) {
    this.#assertOpen();
    return this.#withTransaction(() => {
      const changes = Number(this.#stmts.deleteEnvById.run(String(msgId ?? "")).changes ?? 0);
      this.#stmts.deleteStatesByMsgId.run(String(msgId ?? ""));
      return changes > 0;
    });
  }

  listOutboundTargetEntities(fromPeer, minCreatedAtMs = 0) {
    this.#assertOpen();
    if (!fromPeer) return [];
    const rows = this.#db
      .prepare(
        "SELECT DISTINCT target_entity FROM envelopes WHERE from_peer = ? AND created_at_ms >= ? ORDER BY target_entity ASC",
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

  listEnvelopes({ targetEntity = null, sinceCursor = 0, limit = 50, order = "asc" } = {}) {
    this.#assertOpen();
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    const safeCursor = Math.max(0, Number(sinceCursor) || 0);
    const dir = order === "desc" ? "DESC" : "ASC";

    let rows;
    if (targetEntity) {
      const stmt = this.#db.prepare(`
        SELECT raw_envelope_json, local_cursor_seq, bucket_id
        FROM envelopes
        WHERE target_entity = ? AND local_cursor_seq > ?
        ORDER BY local_cursor_seq ${dir}
        LIMIT ?
      `);
      rows = stmt.all(targetEntity, safeCursor, safeLimit);
    } else {
      const stmt = this.#db.prepare(`
        SELECT raw_envelope_json, local_cursor_seq, bucket_id
        FROM envelopes
        WHERE local_cursor_seq > ?
        ORDER BY local_cursor_seq ${dir}
        LIMIT ?
      `);
      rows = stmt.all(safeCursor, safeLimit);
    }

    return rows.map((row) => ({
      envelope: JSON.parse(row.raw_envelope_json),
      localCursorSeq: Number(row.local_cursor_seq),
      bucketId: Number(row.bucket_id),
    }));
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
        WHERE target_entity IN (${placeholders}) AND created_at_ms >= ?
        ORDER BY bucket_id ASC, msg_id ASC
      `);
      rows = stmt.all(...filterEntities, minCreatedAtMs);
    } else {
      const stmt = this.#db.prepare(`
        SELECT msg_id, bucket_id, item_digest_blob
        FROM envelopes
        WHERE created_at_ms >= ?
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
