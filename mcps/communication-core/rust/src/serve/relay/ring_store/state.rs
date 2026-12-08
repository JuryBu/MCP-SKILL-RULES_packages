use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

use super::super::protocol::delivery_stage;
use super::{
    field_str, integer, integer_or, is_tombstoned, now_ms, string_or, RelayError, RelayResult,
    RelayRingStore,
};

const MAX_RECENT_INBOUND_STATES: usize = 128;
const INBOUND_RECEIPT_PREFIX: &str = "rust_core_state_v1:";
const ELIGIBLE_INBOUND_STATES: &str = "
    WITH joined AS (
        SELECT track.*, track.target_entity AS peer,
            substr(track.reporter_peer, 1, instr(track.reporter_peer || '#', '#') - 1) AS reporter_base,
            substr(track.reporter_peer, instr(track.reporter_peer, '#') + 1) AS reporter_suffix,
            CASE WHEN json_valid(track.raw_state_json) THEN track.raw_state_json ELSE '{}' END AS state_doc
        FROM state_tracks AS track
        LEFT JOIN envelopes AS outgoing ON track.msg_id = outgoing.msg_id
        LEFT JOIN meta AS intent ON intent.key = 'rust_core_cloud_origin_v1:' || track.msg_id
        WHERE track.from_peer = ?1 AND track.msg_id != ''
            AND track.target_entity NOT IN ('', ?1, 'L_catlink_owner_sync')
            AND CASE
                WHEN outgoing.msg_id IS NOT NULL THEN
                    outgoing.from_peer = track.from_peer AND outgoing.target_entity = track.target_entity
                WHEN json_valid(intent.value) THEN
                    json_extract(intent.value, '$.msg_id') = track.msg_id
                    AND json_extract(intent.value, '$.from_peer') = track.from_peer
                    AND json_extract(intent.value, '$.target_entity') = track.target_entity
                    AND length(json_extract(intent.value, '$.dedupe_key')) > 0
                ELSE 0
            END
            AND track.stage BETWEEN ?2 AND ?3 AND typeof(track.stage) = 'integer'
            AND track.ack_seq > 0 AND typeof(track.ack_seq) = 'integer'
            AND NOT EXISTS (SELECT 1 FROM tombstones
                WHERE (kind = 'message' AND target_id = track.msg_id)
                    OR (kind = 'entity' AND target_id = track.target_entity))
    ), eligible AS (
        SELECT joined.*, ?4 || json_array(from_peer, msg_id, reporter_peer) AS receipt_key,
            json_array(stage, ack_seq, result) AS version
        FROM joined
        WHERE reporter_base = peer AND length(CAST(reporter_peer AS BLOB)) <= 512
            AND instr(reporter_base, char(0)) = 0
            AND reporter_base NOT GLOB ('*[' || char(1) || '-' || char(32) || char(127) || ']*')
            AND json_extract(state_doc, '$.msg_id') = msg_id
            AND json_extract(state_doc, '$.from_peer') = from_peer
            AND json_extract(state_doc, '$.target_entity') = peer
            AND json_extract(state_doc, '$.reporter_peer') = reporter_peer
            AND json_type(state_doc, '$.stage') = 'integer' AND json_extract(state_doc, '$.stage') = stage
            AND json_type(state_doc, '$.ack_seq') = 'integer' AND json_extract(state_doc, '$.ack_seq') = ack_seq
            AND json_extract(state_doc, '$.result') IS result
            AND (reporter_peer = peer OR (
                stage = ?3 AND length(reporter_suffix) BETWEEN 1 AND 256
                AND instr(reporter_suffix, char(0)) = 0
                AND reporter_suffix NOT GLOB '*[^A-Za-z0-9._:-]*'
                AND json_extract(state_doc, '$.meta.local_message_id') = reporter_suffix
            ))
            AND (stage != ?3 OR result IN ('processing', 'done', 'failed'))
            AND CASE WHEN stage != ?3 AND json_type(state_doc, '$.meta.recipient_deliveries') = 'array'
                THEN json_array_length(state_doc, '$.meta.recipient_deliveries') <= 16 AND NOT EXISTS (
                    SELECT 1 FROM json_each(state_doc, '$.meta.recipient_deliveries') WHERE type != 'object'
                ) ELSE 1 END
    )";

impl RelayRingStore {
    pub fn upsert_state_track(&mut self, update: &Value) -> RelayResult<bool> {
        let invalid = || RelayError::new("STATE_TRACK_INVALID", "invalid ring state track fields");
        let msg_id = field_str(update, "msg_id")
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        let reporter = field_str(update, "reporter_peer")
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        let Some(stage) = update
            .get("stage")
            .and_then(integer)
            .filter(|value| (1..=5).contains(value))
        else {
            return Ok(false);
        };

        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let initial_target = string_or(update, "target_entity", "").ok_or_else(invalid)?;
        if is_tombstoned(&transaction, msg_id, initial_target)? {
            return Ok(false);
        }
        let current: Option<String> = transaction
            .query_row(
                "SELECT raw_state_json FROM state_tracks WHERE msg_id = ?1 AND reporter_peer = ?2",
                (msg_id, reporter),
                |row| row.get(0),
            )
            .optional()?;
        let current: Option<Value> = current.as_deref().map(serde_json::from_str).transpose()?;
        let ack_seq = integer_or(update, "ack_seq", 0).ok_or_else(invalid)?;
        if let Some(current) = current.as_ref() {
            if !advances_state(current, update, stage, ack_seq) {
                return Ok(false);
            }
        }

        let previous = current.as_ref().unwrap_or(&Value::Null);
        let target = string_or(
            update,
            "target_entity",
            field_str(previous, "target_entity").unwrap_or(""),
        )
        .ok_or_else(invalid)?;
        let from_peer = string_or(
            update,
            "from_peer",
            field_str(previous, "from_peer").unwrap_or(""),
        )
        .ok_or_else(invalid)?;
        let result = optional_string(update, "result").ok_or_else(invalid)?;
        let note = optional_string(update, "note").ok_or_else(invalid)?;
        let updated_at = integer_or(update, "updated_at_ms", now_ms()).ok_or_else(invalid)?;
        let meta = update
            .get("meta")
            .filter(|meta| meta.is_object() || meta.is_array())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let normalized = json!({
            "msg_id": msg_id,
            "target_entity": target,
            "from_peer": from_peer,
            "reporter_peer": reporter,
            "stage": stage,
            "ack_seq": ack_seq,
            "result": result,
            "note": note,
            "meta": meta,
            "updated_at_ms": updated_at,
        });
        transaction.execute(
            "INSERT INTO state_tracks (msg_id, reporter_peer, target_entity, from_peer, stage, ack_seq,
                 result, note, meta_json, updated_at_ms, raw_state_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(msg_id, reporter_peer) DO UPDATE SET target_entity = excluded.target_entity,
                 from_peer = excluded.from_peer, stage = excluded.stage, ack_seq = excluded.ack_seq,
                 result = excluded.result, note = excluded.note, meta_json = excluded.meta_json,
                 updated_at_ms = excluded.updated_at_ms, raw_state_json = excluded.raw_state_json",
            params![msg_id, reporter, target, from_peer, stage, ack_seq, result, note,
                serde_json::to_string(&meta)?, updated_at, serde_json::to_string(&normalized)?],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn get_states_for_message(&self, msg_id: &str) -> RelayResult<Vec<Value>> {
        states_for_message(&self.connection, msg_id)
    }

    pub fn list_recent_inbound_states(
        &self,
        local_peer: &str,
        limit: usize,
    ) -> RelayResult<Vec<Value>> {
        if local_peer.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut statement = self.connection.prepare_cached(
            "SELECT track.raw_state_json FROM envelopes AS outgoing
             JOIN state_tracks AS track ON track.msg_id = outgoing.msg_id
                 AND track.from_peer = outgoing.from_peer AND track.target_entity = outgoing.target_entity
             WHERE outgoing.from_peer = ?1 AND outgoing.target_entity NOT IN ('', 'L_catlink_owner_sync')
                 AND track.stage BETWEEN ?2 AND ?3
                 AND trim(substr(track.reporter_peer, 1, instr(track.reporter_peer || '#', '#') - 1),
                          char(9, 10, 11, 12, 13, 32)) NOT IN ('', ?1, ?1 || ':sync', 'L_catlink_owner_sync')
             ORDER BY track.updated_at_ms DESC, track.msg_id ASC, track.reporter_peer ASC LIMIT ?4",
        )?;
        let rows = statement.query_map(
            params![
                local_peer,
                delivery_stage::CORE_INGESTED,
                delivery_stage::PROCESSED,
                limit.min(MAX_RECENT_INBOUND_STATES) as i64,
            ],
            |row| row.get::<_, String>(0),
        )?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub fn get_states_for_messages(&self, msg_ids: &[String]) -> RelayResult<Vec<Value>> {
        let snapshot = self.connection.unchecked_transaction()?;
        let mut states = Vec::new();
        for msg_id in msg_ids {
            states.extend(states_for_message(&snapshot, msg_id)?);
        }
        snapshot.commit()?;
        Ok(states)
    }

    pub fn list_unconsumed_inbound_states(
        &self,
        local_peer: &str,
        limit: usize,
    ) -> RelayResult<Vec<Value>> {
        if local_peer.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut statement = self.connection.prepare_cached(&format!(
            "{ELIGIBLE_INBOUND_STATES}
             SELECT eligible.raw_state_json FROM eligible
             LEFT JOIN meta AS receipt ON receipt.key = eligible.receipt_key
                 AND receipt.value = eligible.version
             WHERE receipt.key IS NULL
             ORDER BY eligible.updated_at_ms DESC, eligible.msg_id ASC, eligible.reporter_peer ASC LIMIT ?5",
        ))?;
        let rows = statement.query_map(
            params![
                local_peer,
                delivery_stage::CORE_INGESTED,
                delivery_stage::PROCESSED,
                INBOUND_RECEIPT_PREFIX,
                limit.min(MAX_RECENT_INBOUND_STATES) as i64,
            ],
            |row| row.get::<_, String>(0),
        )?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub fn confirm_inbound_state(&mut self, local_peer: &str, state: &Value) -> RelayResult<bool> {
        if local_peer.is_empty() || field_str(state, "from_peer") != Some(local_peer) {
            return Ok(false);
        }
        let (Some(msg_id), Some(reporter), Some(target), Some(stage), Some(ack_seq), Some(result)) = (
            field_str(state, "msg_id"),
            field_str(state, "reporter_peer"),
            field_str(state, "target_entity"),
            state.get("stage").and_then(integer),
            state.get("ack_seq").and_then(integer),
            optional_string(state, "result"),
        ) else {
            return Ok(false);
        };
        let mut statement = self.connection.prepare_cached(&format!(
            "{ELIGIBLE_INBOUND_STATES}
             INSERT INTO meta (key, value)
             SELECT receipt_key, version FROM eligible
             WHERE msg_id = ?5 AND reporter_peer = ?6 AND target_entity = ?7
                 AND stage = ?8 AND ack_seq = ?9 AND result IS ?10
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        ))?;
        Ok(statement.execute(params![
            local_peer,
            delivery_stage::CORE_INGESTED,
            delivery_stage::PROCESSED,
            INBOUND_RECEIPT_PREFIX,
            msg_id,
            reporter,
            target,
            stage,
            ack_seq,
            result,
        ])? != 0)
    }

    pub fn prune_orphan_inbound_state_receipts(
        &mut self,
        local_peer: &str,
        limit: usize,
    ) -> RelayResult<usize> {
        if local_peer.is_empty() || limit == 0 {
            return Ok(0);
        }
        let mut statement = self.connection.prepare_cached(
            "WITH receipts AS (
                 SELECT key, CASE WHEN json_valid(substr(key, length(?2) + 1))
                     THEN substr(key, length(?2) + 1) ELSE '[]' END AS identity
                 FROM meta WHERE key GLOB 'rust_core_state_v1:*'
             ), orphan_keys AS (
                 SELECT receipts.key FROM receipts
                 JOIN tombstones ON tombstones.kind = 'message'
                     AND tombstones.target_id = json_extract(receipts.identity, '$[1]')
                 WHERE json_extract(receipts.identity, '$[0]') = ?1
                     AND NOT EXISTS (SELECT 1 FROM envelopes WHERE msg_id = tombstones.target_id)
                     AND NOT EXISTS (SELECT 1 FROM state_tracks WHERE msg_id = tombstones.target_id)
                 ORDER BY receipts.key LIMIT ?3
             )
             DELETE FROM meta WHERE key IN (SELECT key FROM orphan_keys)",
        )?;
        Ok(statement.execute(params![
            local_peer,
            INBOUND_RECEIPT_PREFIX,
            limit.min(MAX_RECENT_INBOUND_STATES) as i64,
        ])?)
    }
}

fn optional_string<'a>(update: &'a Value, key: &str) -> Option<Option<&'a str>> {
    match update.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(value) => value.as_str().map(Some),
    }
}

fn advances_state(current: &Value, incoming: &Value, next_stage: i64, next_ack: i64) -> bool {
    let stage = integer_or(current, "stage", 0).unwrap_or(0);
    if next_stage != stage {
        return next_stage > stage;
    }
    let current_result = field_str(current, "result");
    if terminal(current_result) {
        return false;
    }
    let ack = integer_or(current, "ack_seq", 0).unwrap_or(0);
    if next_stage == 5 && next_ack == ack {
        return current_result == Some("processing") && terminal(field_str(incoming, "result"));
    }
    next_ack > ack
}

fn terminal(result: Option<&str>) -> bool {
    matches!(result, Some("done" | "failed"))
}

fn states_for_message(connection: &Connection, msg_id: &str) -> RelayResult<Vec<Value>> {
    let mut statement = connection.prepare_cached(
        "SELECT raw_state_json FROM state_tracks WHERE msg_id = ?1 ORDER BY stage ASC, ack_seq ASC",
    )?;
    let rows = statement.query_map([msg_id], |row| row.get::<_, String>(0))?;
    rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
}
