mod range;
mod schema;
mod state;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{RelayError, RelayResult};

pub const BUCKET_MS: i64 = 21_600_000;
pub const DEFAULT_RING_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const MAX_ENVELOPE_PAGE: usize = 500;
const MAX_META_DELETE_BATCH: usize = 128;
const MAX_SAFE_CURSOR: i64 = 9_007_199_254_740_991;
const NEXT_CURSOR_KEY: &str = "next_cursor_seq";
const MANIFEST_KEY: &str = "cluster_manifest";
const UPSERT_META: &str = "INSERT INTO meta (key, value) VALUES (?1, ?2)
                         ON CONFLICT (key) DO UPDATE SET value = excluded.value";

pub type SharedRelayRingStore = Arc<Mutex<RelayRingStore>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RingStoreLimits {
    pub max_entries: i64,
    pub max_bytes: i64,
    pub ttl_ms: i64,
}

impl Default for RingStoreLimits {
    fn default() -> Self {
        Self {
            max_entries: 4096,
            max_bytes: 64 * 1024 * 1024,
            ttl_ms: DEFAULT_RING_TTL_MS,
        }
    }
}

impl RingStoreLimits {
    fn validate(self) -> RelayResult<()> {
        if self.max_entries < 0 || self.max_bytes < 0 || self.ttl_ms < 0 {
            return Err(RelayError::new(
                "RING_LIMITS_INVALID",
                "ring limits must not be negative",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RelayEnvelopeRow {
    pub envelope: Value,
    pub local_cursor_seq: i64,
    pub bucket_id: i64,
    pub logical_entity: Option<String>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeOrder {
    #[default]
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy)]
pub struct EnvelopeListOptions<'a> {
    pub target_entity: Option<&'a str>,
    pub match_logical_entity: bool,
    pub unassigned_only: bool,
    pub exclude_system_control: bool,
    pub since_cursor: i64,
    pub before_cursor: Option<i64>,
    pub limit: usize,
    pub order: EnvelopeOrder,
    pub latest: bool,
}

impl Default for EnvelopeListOptions<'_> {
    fn default() -> Self {
        Self {
            target_entity: None,
            match_logical_entity: false,
            unassigned_only: false,
            exclude_system_control: false,
            since_cursor: 0,
            before_cursor: None,
            limit: 50,
            order: EnvelopeOrder::Asc,
            latest: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TombstoneMerge {
    pub merged: usize,
    pub purged_envelopes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RingPrune {
    pub removed: usize,
    pub count: i64,
    pub total_bytes: i64,
}

pub struct RelayRingStore {
    connection: Connection,
    limits: RingStoreLimits,
}

impl RelayRingStore {
    pub fn open(path: &Path) -> RelayResult<Self> {
        Self::open_with_limits(path, RingStoreLimits::default())
    }

    pub fn open_in_memory() -> RelayResult<Self> {
        Self::open_in_memory_with_limits(RingStoreLimits::default())
    }

    pub fn open_with_limits(path: &Path, limits: RingStoreLimits) -> RelayResult<Self> {
        limits.validate()?;
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)?;
        }
        Self::from_connection(Connection::open(path)?, limits)
    }

    pub fn open_in_memory_with_limits(limits: RingStoreLimits) -> RelayResult<Self> {
        limits.validate()?;
        Self::from_connection(Connection::open_in_memory()?, limits)
    }

    pub fn into_shared(self) -> SharedRelayRingStore {
        Arc::new(Mutex::new(self))
    }

    fn from_connection(mut connection: Connection, limits: RingStoreLimits) -> RelayResult<Self> {
        schema::init(&mut connection)?;
        Ok(Self { connection, limits })
    }

    pub fn put_envelope(&mut self, envelope: &Value, now_ms: i64) -> RelayResult<bool> {
        self.put_envelope_with_logical_entity(envelope, now_ms, None)
    }

    pub fn put_envelope_with_logical_entity(
        &mut self,
        envelope: &Value,
        now_ms: i64,
        logical_entity: Option<&str>,
    ) -> RelayResult<bool> {
        let invalid = || RelayError::new("ENVELOPE_INVALID", "invalid ring envelope fields");
        let msg_id = field_str(envelope, "msg_id")
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        let from_peer = string_or(envelope, "from_peer", "").ok_or_else(invalid)?;
        let target = string_or(envelope, "target_entity", "").ok_or_else(invalid)?;
        let dupe_key = string_or(envelope, "dedupe_key", msg_id).ok_or_else(invalid)?;
        let logical = logical_entity
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(target);
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if is_tombstoned(&transaction, msg_id, target)? {
            return Ok(false);
        }
        let existing: Option<String> = transaction
            .query_row(
                "SELECT logical_entity FROM envelopes WHERE msg_id = ?1",
                [msg_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(existing) = existing {
            if !logical.is_empty() && existing != logical {
                transaction.execute(
                    "UPDATE envelopes SET logical_entity = ?1 WHERE msg_id = ?2",
                    (logical, msg_id),
                )?;
                transaction.commit()?;
            }
            return Ok(false);
        }
        if !from_peer.is_empty()
            && field_str(envelope, "dedupe_key").is_some_and(|value| !value.is_empty())
        {
            let duplicate: bool = transaction.query_row(
                "SELECT EXISTS (SELECT 1 FROM envelopes WHERE from_peer = ?1 AND dedupe_key = ?2)",
                (from_peer, dupe_key),
                |row| row.get(0),
            )?;
            if duplicate {
                return Ok(false);
            }
        }
        let created_at_ms = integer_or(envelope, "created_at_ms", now_ms).ok_or_else(invalid)?;
        let origin = string_or(envelope, "origin_kind", "agent_peer").ok_or_else(invalid)?;
        let plain_hash = string_or(envelope, "plain_sha256", "").ok_or_else(invalid)?;
        let raw = serde_json::to_string(envelope)?;
        let digest: [u8; 32] = Sha256::digest(format!("{msg_id}|{plain_hash}").as_bytes()).into();
        let cursor = next_cursor(&transaction)?;
        if cursor >= MAX_SAFE_CURSOR {
            return Err(RelayError::new(
                "RING_CURSOR_EXHAUSTED",
                "ring cursor reached its safe integer limit",
            ));
        }
        transaction.execute(UPSERT_META, (NEXT_CURSOR_KEY, (cursor + 1).to_string()))?;
        transaction.execute(
            "INSERT INTO envelopes (msg_id, dedupe_key, from_peer, target_entity, logical_entity, origin_kind,
               created_at_ms, bucket_id, plain_sha256, item_digest_blob, raw_envelope_json, byte_size,
               local_cursor_seq, inserted_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![msg_id, dupe_key, from_peer, target, logical, origin, created_at_ms, compute_bucket_id(created_at_ms),
                plain_hash, &digest[..], raw, raw.len() as i64, cursor, now_ms],
        )?;
        prune_locked(&transaction, self.limits, now_ms)?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn get_envelope(&self, msg_id: &str) -> RelayResult<Option<Value>> {
        let raw = self
            .connection
            .query_row(
                "SELECT raw_envelope_json FROM envelopes WHERE msg_id = ?1",
                [msg_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(raw.map(|value| serde_json::from_str(&value)).transpose()?)
    }

    pub fn get_envelope_row(&self, msg_id: &str) -> RelayResult<Option<RelayEnvelopeRow>> {
        let row = self.connection.query_row(
            "SELECT raw_envelope_json, local_cursor_seq, bucket_id, logical_entity FROM envelopes WHERE msg_id = ?1",
            [msg_id], unpack_envelope_row,
        ).optional()?;
        row.map(parse_envelope_row).transpose()
    }

    pub fn get_envelopes_by_ids(&self, msg_ids: &[String]) -> RelayResult<Vec<Value>> {
        let snapshot = self.connection.unchecked_transaction()?;
        let envelopes = {
            let mut statement = snapshot
                .prepare_cached("SELECT raw_envelope_json FROM envelopes WHERE msg_id = ?1")?;
            let mut envelopes = Vec::new();
            for msg_id in msg_ids {
                let raw = statement
                    .query_row([msg_id], |row| row.get::<_, String>(0))
                    .optional()?;
                if let Some(raw) = raw {
                    envelopes.push(serde_json::from_str(&raw)?);
                }
            }
            envelopes
        };
        snapshot.commit()?;
        Ok(envelopes)
    }

    pub fn list_envelopes_after(
        &self,
        since_cursor: i64,
        limit: usize,
    ) -> RelayResult<Vec<RelayEnvelopeRow>> {
        self.list_envelopes(EnvelopeListOptions {
            since_cursor,
            limit,
            ..Default::default()
        })
    }

    pub fn list_envelopes(
        &self,
        options: EnvelopeListOptions<'_>,
    ) -> RelayResult<Vec<RelayEnvelopeRow>> {
        let mut sql = "SELECT raw_envelope_json, local_cursor_seq, bucket_id, logical_entity
                       FROM envelopes WHERE local_cursor_seq > ?"
            .to_owned();
        let mut bindings = vec![rusqlite::types::Value::Integer(options.since_cursor.max(0))];
        append_list_filters(&mut sql, &mut bindings, &options);
        let before = options.before_cursor.filter(|cursor| *cursor > 0);
        if let Some(before) = before {
            sql.push_str(" AND local_cursor_seq < ?");
            bindings.push(before.into());
        }
        let fetch_desc = options.order == EnvelopeOrder::Desc || before.is_some() || options.latest;
        sql.push_str(if fetch_desc {
            " ORDER BY local_cursor_seq DESC LIMIT ?"
        } else {
            " ORDER BY local_cursor_seq ASC LIMIT ?"
        });
        let limit = if options.limit == 0 {
            50
        } else {
            options.limit.min(MAX_ENVELOPE_PAGE)
        };
        bindings.push((limit as i64).into());
        let mut statement = self.connection.prepare_cached(&sql)?;
        let rows = statement.query_map(params_from_iter(&bindings), unpack_envelope_row)?;
        let mut envelopes = rows
            .map(|row| parse_envelope_row(row?))
            .collect::<RelayResult<Vec<_>>>()?;
        if fetch_desc && options.order == EnvelopeOrder::Asc {
            envelopes.reverse();
        }
        Ok(envelopes)
    }

    pub fn has_older_envelopes(&self, options: EnvelopeListOptions<'_>) -> RelayResult<bool> {
        let Some(before) = options.before_cursor.filter(|cursor| *cursor > 1) else {
            return Ok(false);
        };
        let mut sql =
            "SELECT EXISTS (SELECT 1 FROM envelopes WHERE local_cursor_seq < ?".to_owned();
        let mut bindings = vec![before.into()];
        append_list_filters(&mut sql, &mut bindings, &options);
        sql.push(')');
        Ok(self
            .connection
            .query_row(&sql, params_from_iter(&bindings), |row| row.get(0))?)
    }

    pub fn cursor_high_water(&self) -> RelayResult<i64> {
        let snapshot = self.connection.unchecked_transaction()?;
        let cursor = next_cursor(&snapshot)?.saturating_sub(1);
        snapshot.commit()?;
        Ok(cursor)
    }

    pub fn set_logical_entity(&mut self, msg_id: &str, logical_entity: &str) -> RelayResult<()> {
        let logical_entity = logical_entity.trim();
        if !msg_id.is_empty() && !logical_entity.is_empty() {
            self.connection.execute(
                "UPDATE envelopes SET logical_entity = ?1 WHERE msg_id = ?2",
                (logical_entity, msg_id),
            )?;
        }
        Ok(())
    }

    pub fn delete_envelope(&mut self, msg_id: &str) -> RelayResult<bool> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let removed = delete_message(&transaction, msg_id)?;
        transaction.commit()?;
        Ok(removed > 0)
    }

    pub fn list_outbound_target_entities(
        &self,
        from_peer: &str,
        min_created_at_ms: i64,
    ) -> RelayResult<Vec<String>> {
        if from_peer.is_empty() {
            return Ok(Vec::new());
        }
        let mut statement = self.connection.prepare_cached(
            "SELECT DISTINCT target_entity FROM envelopes WHERE from_peer = ?1 AND created_at_ms >= ?2
             AND target_entity != '' ORDER BY target_entity ASC",
        )?;
        let rows = statement.query_map((from_peer, min_created_at_ms), |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn is_tombstoned(&self, msg_id: &str, target_entity: &str) -> RelayResult<bool> {
        is_tombstoned(&self.connection, msg_id, target_entity)
    }

    pub fn list_tombstones(&self) -> RelayResult<Vec<Value>> {
        list_tombstones(&self.connection)
    }

    pub fn merge_tombstones(&mut self, tombstones: &[Value]) -> RelayResult<TombstoneMerge> {
        let mut result = TombstoneMerge::default();
        if tombstones.is_empty() {
            return Ok(result);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for item in tombstones {
            let Some(target_id) = field_str(item, "target_id").filter(|value| !value.is_empty())
            else {
                continue;
            };
            let kind = match field_str(item, "kind") {
                Some("msg" | "message") => "message",
                Some("entity") => "entity",
                _ => continue,
            };
            let deleted_at_ms = integer_or(item, "deleted_at_ms", now_ms()).ok_or_else(|| {
                RelayError::new("TOMBSTONE_INVALID", "invalid tombstone timestamp")
            })?;
            transaction.execute(
                "INSERT INTO tombstones (kind, target_id, deleted_at_ms) VALUES (?1, ?2, ?3)
                 ON CONFLICT(kind, target_id) DO UPDATE SET
                 deleted_at_ms = MAX(tombstones.deleted_at_ms, excluded.deleted_at_ms)",
                (kind, target_id, deleted_at_ms),
            )?;
            result.merged += 1;
            if kind == "message" {
                result.purged_envelopes += delete_message(&transaction, target_id)?;
            } else {
                result.purged_envelopes += transaction.execute(
                    "DELETE FROM envelopes WHERE target_entity = ?1",
                    [target_id],
                )?;
                transaction.execute(
                    "DELETE FROM state_tracks WHERE target_entity = ?1",
                    [target_id],
                )?;
            }
        }
        transaction.commit()?;
        Ok(result)
    }

    pub fn prune(&mut self, now_ms: i64) -> RelayResult<RingPrune> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = prune_locked(&transaction, self.limits, now_ms)?;
        transaction.commit()?;
        Ok(result)
    }

    pub fn get_meta_json(&self, key: &str) -> RelayResult<Option<Value>> {
        get_meta_json(&self.connection, key)
    }

    pub fn set_meta_json(&mut self, key: &str, value: &Value) -> RelayResult<()> {
        if key == NEXT_CURSOR_KEY {
            return Err(RelayError::new(
                "RING_META_RESERVED",
                "the ring cursor is managed by envelope transactions",
            ));
        }
        self.connection
            .execute(UPSERT_META, (key, serde_json::to_string(value)?))?;
        Ok(())
    }

    pub fn delete_meta_json(&mut self, key: &str) -> RelayResult<bool> {
        if key == NEXT_CURSOR_KEY {
            return Err(RelayError::new(
                "RING_META_RESERVED",
                "the ring cursor is managed by envelope transactions",
            ));
        }
        Ok(self
            .connection
            .execute("DELETE FROM meta WHERE key = ?1", [key])?
            != 0)
    }

    pub fn delete_meta_key_range(
        &mut self,
        lower_incl: &str,
        upper_incl: &str,
        limit: usize,
    ) -> RelayResult<usize> {
        if lower_incl > upper_incl || limit == 0 {
            return Ok(0);
        }
        Ok(self.connection.execute(
            "DELETE FROM meta WHERE key IN (
                SELECT key FROM meta
                WHERE key >= ?1 AND key <= ?2 AND key != ?3
                ORDER BY key LIMIT ?4
            )",
            (
                lower_incl,
                upper_incl,
                NEXT_CURSOR_KEY,
                limit.min(MAX_META_DELETE_BATCH) as i64,
            ),
        )?)
    }

    pub fn load_manifest(&self) -> RelayResult<Option<Value>> {
        self.get_meta_json(MANIFEST_KEY)
    }

    pub fn save_manifest(&mut self, manifest: &Value) -> RelayResult<bool> {
        if !manifest.is_object() {
            return Err(RelayError::new(
                "MANIFEST_INVALID",
                "manifest object is required",
            ));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = get_meta_json(&transaction, MANIFEST_KEY)?;
        if let (Some(incoming), Some(previous)) = (
            manifest.get("epoch").and_then(integer),
            old.as_ref()
                .and_then(|existing| existing.get("epoch"))
                .and_then(integer),
        ) {
            if incoming < previous {
                return Ok(false);
            }
        }
        transaction.execute(
            UPSERT_META,
            (MANIFEST_KEY, serde_json::to_string(manifest)?),
        )?;
        transaction.commit()?;
        Ok(true)
    }
}

pub fn compute_bucket_id(created_at_ms: i64) -> i64 {
    created_at_ms.div_euclid(BUCKET_MS)
}

fn next_cursor(connection: &Connection) -> RelayResult<i64> {
    let persisted = connection
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [NEXT_CURSOR_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let latest: i64 = connection.query_row(
        "SELECT COALESCE(MAX(local_cursor_seq), 0) FROM envelopes",
        [],
        |row| row.get(0),
    )?;
    let persisted = persisted
        .as_deref()
        .and_then(parse_integer)
        .filter(|seq| (1..=MAX_SAFE_CURSOR).contains(seq))
        .unwrap_or(1);
    Ok(persisted.max(latest.saturating_add(1)))
}

fn unpack_envelope_row(row: &Row<'_>) -> rusqlite::Result<(String, i64, i64, String)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
}

fn parse_envelope_row(
    (raw, local_cursor_seq, bucket_id, logical): (String, i64, i64, String),
) -> RelayResult<RelayEnvelopeRow> {
    Ok(RelayEnvelopeRow {
        envelope: serde_json::from_str(&raw)?,
        local_cursor_seq,
        bucket_id,
        logical_entity: (!logical.is_empty()).then_some(logical),
    })
}

fn append_list_filters(
    sql: &mut String,
    bindings: &mut Vec<rusqlite::types::Value>,
    options: &EnvelopeListOptions<'_>,
) {
    if options.exclude_system_control {
        sql.push_str(" AND origin_kind != 'system_control' AND target_entity != 'L_catlink_rpc'
                   AND target_entity NOT LIKE 'L_catlink_rpc:%' AND target_entity != 'L_catlink_owner_sync'
                   AND logical_entity != 'sys:transfer_tombstone'");
    }
    if let Some(target) = options.target_entity.filter(|target| !target.is_empty()) {
        bindings.push(target.to_owned().into());
        if options.match_logical_entity {
            sql.push_str(" AND (target_entity = ? OR logical_entity = ?)");
            bindings.push(target.to_owned().into());
        } else {
            sql.push_str(" AND target_entity = ?");
        }
    }
    if options.unassigned_only {
        sql.push_str(" AND (logical_entity = '' OR logical_entity = 'owner:inbox' OR logical_entity = target_entity)");
    }
}

fn delete_message(connection: &Connection, msg_id: &str) -> RelayResult<usize> {
    let removed = connection.execute("DELETE FROM envelopes WHERE msg_id = ?1", [msg_id])?;
    connection.execute("DELETE FROM state_tracks WHERE msg_id = ?1", [msg_id])?;
    Ok(removed)
}

fn prune_locked(
    connection: &Connection,
    limits: RingStoreLimits,
    now_ms: i64,
) -> RelayResult<RingPrune> {
    let cutoff = now_ms.saturating_sub(limits.ttl_ms);
    let mut removed =
        connection.execute("DELETE FROM envelopes WHERE created_at_ms < ?1", [cutoff])?;
    connection.execute(
        "DELETE FROM state_tracks WHERE updated_at_ms < ?1 AND msg_id NOT IN (SELECT msg_id FROM envelopes)",
        [cutoff],
    )?;
    let (mut count, mut bytes): (i64, i64) = connection.query_row(
        "SELECT COUNT(*), COALESCE(SUM(byte_size), 0) FROM envelopes",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    while count > limits.max_entries || bytes > limits.max_bytes {
        let oldest = {
            let mut statement = connection.prepare_cached(
                "SELECT msg_id, byte_size FROM envelopes ORDER BY created_at_ms ASC, local_cursor_seq ASC LIMIT ?1",
            )?;
            let rows = statement
                .query_map([(count - limits.max_entries + 16).clamp(16, 256)], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        if oldest.is_empty() {
            break;
        }
        for (msg_id, byte_size) in oldest {
            if count <= limits.max_entries && bytes <= limits.max_bytes {
                break;
            }
            removed += delete_message(connection, &msg_id)?;
            count -= 1;
            bytes -= byte_size;
        }
    }
    Ok(RingPrune {
        removed,
        count,
        total_bytes: bytes,
    })
}

fn is_tombstoned(connection: &Connection, msg_id: &str, target_entity: &str) -> RelayResult<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS (SELECT 1 FROM tombstones
         WHERE (kind = 'message' AND target_id = ?1) OR (kind = 'entity' AND target_id = ?2))",
        (msg_id, target_entity),
        |row| row.get(0),
    )?)
}

fn list_tombstones(connection: &Connection) -> RelayResult<Vec<Value>> {
    let mut statement = connection.prepare_cached(
        "SELECT kind, target_id, deleted_at_ms FROM tombstones ORDER BY kind ASC, target_id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(serde_json::json!({
            "kind": row.get::<_, String>(0)?,
            "target_id": row.get::<_, String>(1)?,
            "deleted_at_ms": row.get::<_, i64>(2)?,
        }))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn get_meta_json(connection: &Connection, key: &str) -> RelayResult<Option<Value>> {
    let raw = connection
        .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| {
            row.get::<_, String>(0)
        })
        .optional()?;
    Ok(raw.and_then(|raw| serde_json::from_str(&raw).ok()))
}

fn field_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn string_or<'a>(value: &'a Value, key: &str, default: &'a str) -> Option<&'a str> {
    match value.get(key) {
        None | Some(Value::Null) => Some(default),
        Some(value) => value.as_str(),
    }
}

fn integer_or(value: &Value, key: &str, default: i64) -> Option<i64> {
    match value.get(key) {
        None | Some(Value::Null) => Some(default),
        Some(value) => integer(value),
    }
}

fn integer(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(parse_integer))
        .or_else(|| value.as_f64().and_then(float_integer))
}

fn parse_integer(value: &str) -> Option<i64> {
    let value = value.trim();
    value
        .parse::<i64>()
        .ok()
        .or_else(|| value.parse().ok().and_then(float_integer))
}

fn float_integer(value: f64) -> Option<i64> {
    (value.fract() == 0.0 && value >= i64::MIN as f64 && value < -(i64::MIN as f64))
        .then_some(value as i64)
}

fn now_ms() -> i64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    i64::try_from(millis).unwrap_or(i64::MAX)
}
