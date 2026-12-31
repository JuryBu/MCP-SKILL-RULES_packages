use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    integer, limit, object, read_record, text, text_field, CoreStore, StoreError, StoreResult,
};

const OUTBOX_LIMIT: i64 = 2048;
const OUTBOX_BYTES: i64 = 16 * 1024 * 1024;
const TERMINAL_TTL_MS: i64 = 86_400_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelayAckRoute {
    pub local_message_id: String,
    pub origin_relay_id: String,
    pub origin_message_id: String,
    pub from_machine: String,
    pub reply_relay_key: String,
    pub reply_group_id: String,
    pub reply_route_generation: i64,
    pub target_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayAckOutcome {
    Accepted,
    Unknown,
    FailedBeforeSend,
    PermanentRejection,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayAckFingerprint<'input> {
    ack_seq: i64,
    local_message_id: &'input str,
    origin: &'input str,
}

impl CoreStore {
    pub fn read_relay_dispatch(&self, request_id: &str) -> StoreResult<Option<Value>> {
        text(request_id, "request_id", 128)?;
        read_record(&self.conn,
            "SELECT json_set(record_json, '$.phase', phase) FROM relay_dispatches WHERE request_id = ?", [request_id])
    }

    pub fn stage_relay_dispatch(&self, record: &Value) -> StoreResult<()> {
        object(record, "relay_dispatch")?;
        let request_id = text_field(record, "request_id", 128)?;
        self.conn.prepare_cached(
            "INSERT INTO relay_dispatches(request_id, phase, record_json) VALUES (?, 'prepared', ?)",
        )?.execute(params![request_id, encode_dispatch(record)?])?;
        Ok(())
    }

    pub fn claim_relay_dispatch(&self, request_id: &str) -> StoreResult<Option<Value>> {
        text(request_id, "request_id", 128)?;
        read_record(&self.conn,
            "UPDATE relay_dispatches SET phase = 'submitting' WHERE request_id = ? AND phase = 'prepared'
             RETURNING json_set(record_json, '$.phase', phase)", [request_id])
    }

    pub fn update_relay_dispatch(
        &self,
        request_id: &str,
        previous_phase: &str,
        record: &Value,
    ) -> StoreResult<Option<Value>> {
        text(request_id, "request_id", 128)?;
        let phase = text_field(record, "phase", 16)?;
        if record["request_id"] != request_id
            || !["prepared", "submitting", "relayed", "unknown"].contains(&phase)
        {
            return Err(StoreError::Invalid("relay_dispatch"));
        }
        if matches!(
            (previous_phase, phase),
            ("unknown", "prepared" | "submitting") | ("relayed", "prepared" | "submitting")
        ) {
            return Err(StoreError::Conflict("relay_dispatch_may_have_sent"));
        }
        let mut saved = record.clone();
        saved
            .as_object_mut()
            .ok_or(StoreError::Invalid("relay_dispatch"))?
            .remove("phase");
        read_record(&self.conn,
            "UPDATE relay_dispatches SET phase = ?, record_json = ? WHERE request_id = ? AND phase = ?
             RETURNING json_set(record_json, '$.phase', phase)",
            params![phase, encode_dispatch(&saved)?, request_id, previous_phase])
    }

    pub fn recover_relay_dispatches(&self) -> StoreResult<usize> {
        Ok(self
            .conn
            .prepare_cached(
                "UPDATE relay_dispatches SET phase = 'unknown' WHERE phase = 'submitting'",
            )?
            .execute([])?)
    }

    pub fn relay_inbound_route(
        &self,
        local_message_id: &str,
    ) -> StoreResult<Option<RelayAckRoute>> {
        text(local_message_id, "local_message_id", 256)?;
        read_record(
            &self.conn,
            "SELECT route_json FROM relay_inbound_map WHERE local_message_id = ?",
            [local_message_id],
        )?
        .map(|record| Ok(serde_json::from_value(record)?))
        .transpose()
    }

    pub fn bind_relay_inbound(&mut self, route: &RelayAckRoute) -> StoreResult<RelayAckRoute> {
        for value in [
            &route.local_message_id,
            &route.origin_relay_id,
            &route.origin_message_id,
            &route.from_machine,
            &route.reply_relay_key,
            &route.reply_group_id,
        ] {
            text(value, "relay_route", 256)?;
        }
        text(&route.target_key, "target_key", 1024)?;
        integer(route.reply_route_generation, "reply_route_generation", 1)?;
        self.transaction(|store| {
            let message = store
                .get_message(&route.local_message_id)?
                .ok_or(StoreError::Conflict("delivery_mismatch"))?;
            if message["target_key"] != route.target_key
                || message["envelope"]["caller"]["machine_id"] != route.from_machine
            {
                return Err(StoreError::Conflict("delivery_mismatch"));
            }
            if let Some(saved) = store.relay_inbound_route(&route.local_message_id)? {
                if &saved != route {
                    return Err(StoreError::Conflict("relay_route_changed"));
                }
                return Ok(saved);
            }
            store
                .conn
                .prepare_cached(
                    "INSERT INTO relay_inbound_map(local_message_id, route_json) VALUES (?, ?)",
                )?
                .execute(params![
                    route.local_message_id,
                    serde_json::to_string(route)?
                ])?;
            Ok(route.clone())
        })
    }

    /// Atomically stage a cross-machine inbound message + delivery AND bind its `relay_inbound_map`
    /// row inside a single outer SQLite transaction, eliminating crash windows where a duplicate
    /// replay succeeds without its inbound route mapping.
    pub fn stage_inbound_message_with_route(
        &mut self,
        message: &Value,
        delivery: &Value,
        route: &RelayAckRoute,
    ) -> StoreResult<super::StoredDelivery> {
        self.transaction(|store| {
            let staged = store.stage_message(message, delivery)?;
            let local_mid = staged.message["message_id"]
                .as_str()
                .ok_or(StoreError::Conflict("delivery_mismatch"))?
                .to_string();
            let mut bound_route = route.clone();
            bound_route.local_message_id = local_mid;
            store.bind_relay_inbound(&bound_route)?;
            Ok(staged)
        })
    }

    /// Locate the unique `RelayAckRoute` on the recipient machine matching `(from_machine,
    /// origin_relay_id, origin_message_id, target_key)` (with optional `hint_local_message_id`
    /// fast path that still re-verifies all four fields).
    pub fn find_relay_inbound_by_origin(
        &self,
        from_machine: &str,
        origin_relay_id: Option<&str>,
        origin_message_id: &str,
        target_key: &str,
        hint_local_message_id: Option<&str>,
    ) -> StoreResult<Option<RelayAckRoute>> {
        let matches_route = |r: &RelayAckRoute| -> bool {
            r.from_machine == from_machine
                && r.origin_message_id == origin_message_id
                && r.target_key == target_key
                && origin_relay_id.is_none_or(|rid| r.origin_relay_id == rid)
        };
        if let Some(hint) = hint_local_message_id.filter(|s| !s.is_empty()) {
            if let Some(route) = self.relay_inbound_route(hint)? {
                if matches_route(&route) {
                    return Ok(Some(route));
                }
            }
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT route_json FROM relay_inbound_map
             WHERE json_extract(route_json, '$.from_machine') = ?
               AND json_extract(route_json, '$.origin_message_id') = ?
               AND json_extract(route_json, '$.target_key') = ?
             LIMIT 2",
        )?;
        let mut rows = stmt.query(params![from_machine, origin_message_id, target_key])?;
        let mut matched: Vec<RelayAckRoute> = Vec::new();
        while let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            if let Ok(route) = serde_json::from_str::<RelayAckRoute>(&raw) {
                if matches_route(&route) {
                    matched.push(route);
                }
            }
        }
        if matched.len() == 1 {
            Ok(matched.into_iter().next())
        } else if matched.len() > 1 {
            Err(StoreError::Conflict("delivery_mismatch"))
        } else {
            Ok(None)
        }
    }

    pub fn stage_relay_processing(
        &mut self,
        local_message_id: &str,
        processing: &str,
        now_ms: i64,
    ) -> StoreResult<Option<Value>> {
        text(local_message_id, "local_message_id", 256)?;
        if !["processing", "done", "failed"].contains(&processing) {
            return Err(StoreError::Invalid("processing"));
        }
        self.transaction(|store| {
            let row: Option<(String, i64, String)> = store.conn.prepare_cached(
                "SELECT route_json, ack_seq, last_processing FROM relay_inbound_map WHERE local_message_id = ?",
            )?.query_row([local_message_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
            let Some((route_json, sequence, last)) = row else { return Ok(None) };
            if last == processing {
                return Ok(None);
            }
            if ["done", "failed"].contains(&last.as_str()) {
                return Err(StoreError::Conflict("processing_conflict"));
            }
            let next = sequence.checked_add(1).ok_or(StoreError::Conflict("relay_ack_sequence_exhausted"))?;
            integer(next, "ack_seq", 1)?;
            let mut record: Value = serde_json::from_str(&route_json)?;
            let origin = text_field(&record, "origin_relay_id", 256)?;
            let hash_key = RelayAckFingerprint { ack_seq: next, local_message_id, origin };
            let event_id = hex::encode(Sha256::digest(serde_json::to_vec(&hash_key)?));
            record["event_id"] = event_id.clone().into();
            record["ack_seq"] = next.into();
            record["processing"] = processing.into();
            let encoded = serde_json::to_string(&record)?;
            store.conn.prepare_cached(
                "DELETE FROM relay_outbox WHERE state IN ('sent','dead_letter') AND updated_ms < ?",
            )?.execute([now_ms.saturating_sub(TERMINAL_TTL_MS)])?;
            let (total, bytes): (i64, i64) = store.conn.prepare_cached(
                "SELECT count(*), COALESCE(sum(length(CAST(record_json AS BLOB))),0) FROM relay_outbox",
            )?.query_row([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            if total >= OUTBOX_LIMIT || bytes.saturating_add(encoded.len() as i64) > OUTBOX_BYTES {
                return Err(StoreError::Conflict("relay_outbox_full"));
            }
            store.conn.prepare_cached(
                "INSERT INTO relay_outbox(event_id, local_message_id, ack_seq, record_json, state, due_ms, updated_ms)
                 VALUES (?, ?, ?, ?, 'prepared', ?, ?)",
            )?.execute(params![event_id, local_message_id, next, encoded, now_ms, now_ms])?;
            store.conn.prepare_cached(
                "UPDATE relay_inbound_map SET ack_seq = ?, last_processing = ? WHERE local_message_id = ?",
            )?.execute(params![next, processing, local_message_id])?;
            Ok(Some(record))
        })
    }

    pub fn ready_relay_acks(&self, now_ms: i64, page_size: usize) -> StoreResult<Vec<Value>> {
        let mut statement = self.conn.prepare_cached(
            "SELECT json_set(record_json, '$.attempt', attempt) FROM relay_outbox
             WHERE state = 'prepared' AND due_ms <= ? ORDER BY due_ms, rowid LIMIT ?",
        )?;
        let rows = statement.query_map(params![now_ms, limit(page_size, 50)?], |row| {
            row.get::<_, String>(0)
        })?;
        rows.map(|record| Ok(serde_json::from_str(&record?)?))
            .collect()
    }

    pub fn claim_relay_ack(&self, event_id: &str, now_ms: i64) -> StoreResult<Option<Value>> {
        text(event_id, "event_id", 64)?;
        read_record(
            &self.conn,
            "UPDATE relay_outbox SET state = 'dispatching', attempt = attempt + 1, updated_ms = ?
             WHERE event_id = ? AND state = 'prepared' AND due_ms <= ?
             RETURNING json_set(record_json, '$.attempt', attempt)",
            params![now_ms, event_id, now_ms],
        )
    }

    pub fn settle_relay_ack(
        &self,
        event_id: &str,
        attempt: i64,
        outcome: RelayAckOutcome,
        now_ms: i64,
    ) -> StoreResult<bool> {
        text(event_id, "event_id", 64)?;
        integer(attempt, "attempt", 1)?;
        let (state, due_ms) = match outcome {
            RelayAckOutcome::Accepted => ("sent", now_ms),
            RelayAckOutcome::Unknown => ("unknown", now_ms),
            RelayAckOutcome::PermanentRejection => ("dead_letter", now_ms),
            RelayAckOutcome::FailedBeforeSend => (
                "prepared",
                now_ms.saturating_add((1000_i64 << (attempt - 1).min(6)).min(60_000)),
            ),
        };
        Ok(self
            .conn
            .prepare_cached(
                "UPDATE relay_outbox SET state = ?, due_ms = ?, updated_ms = ?
             WHERE event_id = ? AND attempt = ?
               AND (state = 'dispatching' OR (state = 'unknown' AND ? IN ('sent', 'dead_letter')))",
            )?
            .execute(params![state, due_ms, now_ms, event_id, attempt, state])?
            == 1)
    }

    pub fn recover_relay_acks(&self, now_ms: i64) -> StoreResult<usize> {
        Ok(self.conn.prepare_cached(
            "UPDATE relay_outbox SET state = 'unknown', updated_ms = ? WHERE state = 'dispatching'",
        )?.execute([now_ms])?)
    }

    pub fn read_relay_ack(&self, event_id: &str) -> StoreResult<Option<Value>> {
        text(event_id, "event_id", 64)?;
        read_record(&self.conn,
            "SELECT json_set(record_json, '$.state', state, '$.attempt', attempt) FROM relay_outbox WHERE event_id = ?",
            [event_id])
    }

    pub fn reconcile_legacy_relay_acks(
        &mut self,
        now_ms: i64,
        page_size: usize,
    ) -> StoreResult<usize> {
        let page_size = limit(page_size, OUTBOX_LIMIT as usize)?;
        self.transaction(|store| {
            let eligible = {
                let mut statement = store.conn.prepare_cached(
                    "SELECT mapping.local_message_id, json_extract(message.record_json, '$.processing') AS processing
                     FROM relay_inbound_map AS mapping JOIN messages AS message ON message.message_id = mapping.local_message_id
                     JOIN deliveries AS delivery ON delivery.message_id = message.message_id
                     WHERE json_extract(message.record_json, '$.relay_inbound') = 1
                       AND json_extract(message.record_json, '$.processing') IN ('processing','done','failed')
                       AND json_extract(message.record_json, '$.processing') != mapping.last_processing
                       AND mapping.last_processing IN ('pending','processing')
                       AND json_extract(mapping.route_json, '$.target_key') = delivery.target_key
                       AND delivery.status = 'accepted' AND EXISTS (
                         SELECT 1 FROM message_events AS event WHERE event.message_id = message.message_id
                           AND event.kind = 'processing'
                           AND json_extract(event.data_json, '$.processing') = json_extract(message.record_json, '$.processing')
                           AND json_extract(event.data_json, '$.delivery_id') = delivery.delivery_id
                           AND json_extract(event.data_json, '$.binding_generation') = json_extract(delivery.record_json, '$.target_snapshot.binding_generation'))
                     ORDER BY mapping.rowid LIMIT ?",
                )?;
                let rows = statement.query_map([page_size], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows
            };
            let mut total = 0;
            for (message_id, processing) in eligible {
                total += usize::from(store.stage_relay_processing(&message_id, &processing, now_ms)?.is_some());
            }
            Ok(total)
        })
    }
}

fn encode_dispatch(record: &Value) -> StoreResult<String> {
    let encoded = serde_json::to_string(record)?;
    if encoded.len() > 65_536 {
        return Err(StoreError::Invalid("relay_dispatch_record_size"));
    }
    Ok(encoded)
}
