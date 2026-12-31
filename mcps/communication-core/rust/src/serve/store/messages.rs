use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, params_from_iter, types::Value as SqlValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    integer, integer_field, limit, now_iso, object, parsed_millis, read_record, text, text_field,
    CoreStore, StoreError, StoreResult, MAX_DIRECTORY_KEY, MAX_PAGE_SIZE, MAX_TEXT,
};

const MESSAGE_PATCH_FIELDS: &[&str] = &[
    "delivery_status",
    "processing",
    "processing_note",
    "model_observed",
    "ui_observed",
    "error",
    "last_error",
    "evidence",
    "updated_at",
    "relay_request_id",
    "remote_processing_sequence",
    "attachment_cleanup_result",
];
const DELIVERY_PATCH_FIELDS: &[&str] = &[
    "status",
    "attempt_count",
    "updated_at",
    "error",
    "last_error",
    "evidence",
    "cc_dispatch_v1",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageEvent {
    pub message_id: String,
    pub sequence: i64,
    pub kind: String,
    pub data: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitFor {
    Any,
    Delivery,
    Processing,
    Reply,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MessageEventPage {
    pub message_id: String,
    pub matched: bool,
    pub matched_by: Option<&'static str>,
    pub events: Vec<MessageEvent>,
    pub next_cursor: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoredDelivery {
    pub message: Value,
    pub delivery: Option<Value>,
    pub duplicate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventSubscriptionGuard {
    pub subscription_id: String,
    pub owner_key: String,
    pub cancel_pending_on_unsubscribe: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClaimDeliveryOutcome {
    Claimed(Value),
    CancelledBeforeSend(Value),
    NotReady,
}

#[derive(Debug, Clone)]
pub struct ProcessingAck<'input> {
    pub message_id: &'input str,
    pub recipient_key: &'input str,
    pub delivery_id: Option<&'input str>,
    pub binding_generation: Option<i64>,
    pub processing: &'input str,
    pub note: Option<&'input str>,
    pub model_observed_on_ack: bool,
}

impl CoreStore {
    pub fn get_message(&self, message_id: &str) -> StoreResult<Option<Value>> {
        read_record(
            &self.conn,
            "SELECT record_json FROM messages WHERE message_id = ?",
            [message_id],
        )
    }

    pub fn find_message_by_dedupe(
        &self,
        source_key: &str,
        dedupe_key: &str,
    ) -> StoreResult<Option<Value>> {
        read_record(
            &self.conn,
            "SELECT record_json FROM messages WHERE source_key = ? AND dedupe_key = ?",
            [source_key, dedupe_key],
        )
    }

    pub fn insert_message(&self, record: &Value) -> StoreResult<Value> {
        let mut message =
            json!({"processing":"pending","model_observed":"unknown","ui_observed":"unknown"});
        merge(&mut message, record)?;
        validate_message(&message)?;
        self.conn.prepare_cached(
            "INSERT INTO messages (message_id, source_key, target_key, dedupe_key, payload_hash, record_json) VALUES (?, ?, ?, ?, ?, ?)",
        )?.execute(params![
            message["message_id"].as_str(), message["source_key"].as_str(),
            message["target_key"].as_str(), message["dedupe_key"].as_str(),
            message["payload_hash"].as_str(), serde_json::to_string(&message)?
        ])?;
        Ok(message)
    }

    pub fn update_message(
        &mut self,
        message_id: &str,
        patch: &Value,
    ) -> StoreResult<Option<Value>> {
        check_fields(patch, MESSAGE_PATCH_FIELDS)?;
        self.transaction(|store| {
            let Some(mut record) = store.get_message(message_id)? else {
                return Ok(None);
            };
            if record
                .get("relay_request_id")
                .zip(patch.get("relay_request_id"))
                .is_some_and(|(old, next)| old.is_string() && old != next)
            {
                return Err(StoreError::Conflict("dedupe_conflict"));
            }
            merge(&mut record, patch)?;
            validate_message(&record)?;
            store
                .conn
                .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                .execute(params![serde_json::to_string(&record)?, message_id])?;
            Ok(Some(record))
        })
    }

    /// Atomically persist `attachment_cleanup_result` across all messages belonging to the same
    /// send group in a single SQLite transaction so partial crashes never split group state.
    pub fn update_messages_attachment_cleanup_result(
        &mut self,
        message_ids: &[String],
        result: &Value,
    ) -> StoreResult<Vec<String>> {
        let patch = json!({ "attachment_cleanup_result": result });
        check_fields(&patch, MESSAGE_PATCH_FIELDS)?;
        self.transaction(|store| {
            let mut updated = Vec::with_capacity(message_ids.len());
            for mid in message_ids {
                let Some(mut record) = store.get_message(mid)? else {
                    continue;
                };
                merge(&mut record, &patch)?;
                validate_message(&record)?;
                store
                    .conn
                    .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                    .execute(params![serde_json::to_string(&record)?, mid])?;
                updated.push(mid.clone());
            }
            Ok(updated)
        })
    }

    /// Cursor-paged scan of active (`prepared` / `dispatching` / `unknown`) deliveries that carry
    /// attachments (or whose message row is missing so callers can fail closed). Callers filter
    /// expired zombie `unknown` rows per page and count only live rows toward truncation caps.
    pub fn list_active_attachment_deliveries_page(
        &self,
        after_delivery_id: Option<&str>,
        page_size: usize,
    ) -> StoreResult<Vec<(Value, Option<Value>)>> {
        let row_limit = page_size.clamp(1, 256) as i64;
        let cursor = after_delivery_id.unwrap_or("");
        let mut stmt = self.conn.prepare_cached(
            "SELECT d.record_json, m.record_json
             FROM deliveries d
             LEFT JOIN messages m ON m.message_id = d.message_id
             WHERE d.delivery_id > ?
               AND d.status IN ('prepared', 'dispatching', 'unknown')
               AND (
                 m.record_json IS NULL
                 OR json_array_length(m.record_json, '$.envelope.attachment_refs') > 0
                 OR json_array_length(m.record_json, '$.attachment_cleanup.files') > 0
               )
             ORDER BY d.delivery_id ASC
             LIMIT ?",
        )?;
        let mut rows = stmt.query(params![cursor, row_limit])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let d_raw: String = row.get(0)?;
            let m_raw: Option<String> = row.get(1)?;
            let del: Value = serde_json::from_str(&d_raw)?;
            let msg = match m_raw {
                Some(raw) => Some(serde_json::from_str(&raw)?),
                None => None,
            };
            out.push((del, msg));
        }
        Ok(out)
    }

    /// Cursor-paged scan of `accepted` messages with pending `attachment_cleanup` (returns
    /// `(rowid, message_id)` so startup crash-recovery can advance past still-incomplete batch
    /// groups without starving later ready groups).
    pub fn list_pending_accepted_cleanup_message_ids_after(
        &self,
        after_rowid: i64,
        page_size: usize,
    ) -> StoreResult<Vec<(i64, String)>> {
        let row_limit = page_size.clamp(1, 256) as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT m.rowid, m.message_id
             FROM messages m
             JOIN deliveries d ON d.message_id = m.message_id
             WHERE m.rowid > ?
               AND d.status = 'accepted'
               AND json_extract(m.record_json, '$.attachment_cleanup.enabled') IN (1, 'true')
               AND COALESCE(json_extract(m.record_json, '$.attachment_cleanup_result.status'), '') != 'completed'
             ORDER BY m.rowid ASC
             LIMIT ?",
        )?;
        let mut rows = stmt.query(params![after_rowid, row_limit])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push((row.get::<_, i64>(0)?, row.get::<_, String>(1)?));
        }
        Ok(out)
    }

    /// Freeze original `event_authority` onto any legacy `system:event-notifier` messages lacking
    /// it inside the caller's unsubscribe transaction BEFORE the subscription row is deleted, so
    /// ordinary unsubscribe preserves valid credentials while subsequent revocation still blocks.
    pub(super) fn snapshot_event_authority_for_subscription(
        &mut self,
        subscription_id: &str,
        owner_key: &str,
        owner_principal_id: Option<&str>,
    ) -> StoreResult<usize> {
        let mut targets: Vec<(String, Value)> = Vec::new();
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT m.message_id, m.record_json
                 FROM messages m
                 JOIN deliveries d ON d.message_id = m.message_id
                 WHERE d.status IN ('prepared', 'dispatching', 'unknown')
                   AND json_extract(m.record_json, '$.principal_id') = 'system:event-notifier'
                   AND json_extract(m.record_json, '$.envelope.caller.conversation_id') = ?
                   AND json_extract(m.record_json, '$.event_authority') IS NULL",
            )?;
            let mut rows = stmt.query(params![subscription_id])?;
            while let Some(row) = rows.next()? {
                let mid: String = row.get(0)?;
                let raw: String = row.get(1)?;
                if let Ok(mut parsed) = serde_json::from_str::<Value>(&raw) {
                    if let Some(obj) = parsed.as_object_mut() {
                        obj.insert(
                            "event_authority".to_string(),
                            json!({
                                "owner_key": owner_key,
                                "principal_id": owner_principal_id,
                            }),
                        );
                        targets.push((mid, parsed));
                    }
                }
            }
        }
        let mut updated = 0usize;
        for (mid, record) in targets {
            let encoded = serde_json::to_string(&record)?;
            self.conn
                .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                .execute(params![encoded, mid])?;
            updated += 1;
        }
        Ok(updated)
    }

    pub fn get_delivery(&self, delivery_id: &str) -> StoreResult<Option<Value>> {
        read_record(
            &self.conn,
            "SELECT record_json FROM deliveries WHERE delivery_id = ?",
            [delivery_id],
        )
    }

    pub fn get_delivery_for_message(&self, message_id: &str) -> StoreResult<Option<Value>> {
        read_record(
            &self.conn,
            "SELECT record_json FROM deliveries WHERE message_id = ?",
            [message_id],
        )
    }

    pub fn insert_delivery(&self, record: &Value) -> StoreResult<Value> {
        let mut delivery = json!({"attempt_count":0});
        merge(&mut delivery, record)?;
        validate_delivery(&delivery)?;
        self.conn.prepare_cached(
            "INSERT INTO deliveries (delivery_id, message_id, target_key, status, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?)",
        )?.execute(params![
            delivery["delivery_id"].as_str(), delivery["message_id"].as_str(),
            delivery["target_key"].as_str(), delivery["status"].as_str(),
            delivery["created_at"].as_str(), serde_json::to_string(&delivery)?
        ])?;
        Ok(delivery)
    }

    pub fn update_delivery(
        &mut self,
        delivery_id: &str,
        patch: &Value,
    ) -> StoreResult<Option<Value>> {
        check_fields(patch, DELIVERY_PATCH_FIELDS)?;
        self.transaction(|store| {
            let Some(mut record) = store.get_delivery(delivery_id)? else {
                return Ok(None);
            };
            merge(&mut record, patch)?;
            validate_delivery(&record)?;
            store
                .conn
                .prepare_cached(
                    "UPDATE deliveries SET status = ?, record_json = ? WHERE delivery_id = ?",
                )?
                .execute(params![
                    record["status"].as_str(),
                    serde_json::to_string(&record)?,
                    delivery_id
                ])?;
            Ok(Some(record))
        })
    }

    pub fn stage_message(
        &mut self,
        message: &Value,
        delivery: &Value,
    ) -> StoreResult<StoredDelivery> {
        validate_message(message)?;
        let source_key = text_field(message, "source_key", MAX_TEXT)?;
        let dedupe_key = text_field(message, "dedupe_key", MAX_TEXT)?;
        let message_id = text_field(message, "message_id", MAX_TEXT)?;
        let delivery_id = text_field(delivery, "delivery_id", MAX_TEXT)?;
        if message["message_id"] != delivery["message_id"]
            || message["target_key"] != delivery["target_key"]
            || message["delivery_status"] != delivery["status"]
        {
            return Err(StoreError::Conflict("delivery_mismatch"));
        }
        self.transaction(|store| {
            let reply = match message["envelope"].get("in_reply_to") {
                Some(input) if !input.is_null() => {
                    let reply_to = input.as_str().ok_or(StoreError::Invalid("in_reply_to"))?;
                    let original = store
                        .get_message(reply_to)?
                        .ok_or(StoreError::Conflict("reply_not_found"))?;
                    if original["target_key"] != message["source_key"]
                        || original["source_key"] != message["target_key"]
                    {
                        return Err(StoreError::Conflict("invalid_reply"));
                    }
                    Some((
                        reply_to,
                        text_field(&message["envelope"], "text", MAX_TEXT)?,
                    ))
                }
                _ => None,
            };
            if let Some(existing) = store.find_message_by_dedupe(source_key, dedupe_key)? {
                if existing["payload_hash"] != message["payload_hash"]
                    || existing["target_key"] != message["target_key"]
                {
                    return Err(StoreError::Conflict("dedupe_conflict"));
                }
                return Ok(StoredDelivery {
                    delivery: store.get_delivery_for_message(text_field(
                        &existing,
                        "message_id",
                        MAX_TEXT,
                    )?)?,
                    message: existing,
                    duplicate: true,
                });
            }
            if let Some((sub_id, owner_key)) = extract_active_unsubscribe_guard(message) {
                if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)? {
                    return Err(StoreError::Conflict("subscription_unsubscribed"));
                }
            }
            let message = store.insert_message(message)?;
            let delivery = store.insert_delivery(delivery)?;
            store.append_event(
                message_id,
                "message_created",
                &json!({"delivery_id":delivery_id}),
            )?;
            if let Some((reply_to, text)) = reply {
                store.append_event(
                    reply_to,
                    "reply",
                    &json!({
                        "message_id":message_id,"delivery_id":delivery_id,"text":text,
                    }),
                )?;
            }
            Ok(StoredDelivery {
                message,
                delivery: Some(delivery),
                duplicate: false,
            })
        })
    }

    pub fn list_deliveries(
        &self,
        statuses: Option<&[&str]>,
        page_size: usize,
        after_id: Option<&str>,
    ) -> StoreResult<Vec<Value>> {
        self.delivery_page(None, statuses, page_size, after_id)
    }

    pub fn commit_delivery_transition(
        &mut self,
        delivery_id: &str,
        previous_status: &str,
        previous_attempt: i64,
        patch: &Value,
        outcome: Option<&str>,
    ) -> StoreResult<Option<Value>> {
        self.commit_delivery_transition_with_event(
            delivery_id,
            previous_status,
            previous_attempt,
            patch,
            outcome,
            true,
        )
    }

    pub fn commit_delivery_transition_with_event(
        &mut self,
        delivery_id: &str,
        previous_status: &str,
        previous_attempt: i64,
        patch: &Value,
        outcome: Option<&str>,
        record_event: bool,
    ) -> StoreResult<Option<Value>> {
        let next_status = text_field(patch, "status", MAX_TEXT)?;
        let updated_at = text_field(patch, "updated_at", MAX_TEXT)?;
        self.transaction(|store| {
            let Some(current) = store.get_delivery(delivery_id)? else { return Ok(None) };
            if current["status"] != previous_status || current["attempt_count"].as_i64() != Some(previous_attempt) {
                return Ok(None);
            }
            if previous_status == "unknown" && matches!(next_status, "prepared" | "dispatching") {
                let snapshot = &current["target_snapshot"];
                let observed = &patch["evidence"]["evidence"];
                let originates_from_queryable_adapter =
                    matches!(snapshot["host"].as_str(), Some("codex" | "windsurf"))
                    || snapshot["adapter_id"] == "core-remote-relay";
                if next_status != "prepared" || !originates_from_queryable_adapter
                    || observed["kind"] != "receipt" || observed["operation"] != "query"
                    || observed["request_sent"].as_bool() != Some(false)
                {
                    return Err(StoreError::Conflict("delivery_may_have_sent"));
                }
            }
            let message_id = text_field(&current, "message_id", MAX_TEXT)?;
            let updated = store.update_delivery(delivery_id, patch)?.ok_or(StoreError::Conflict("delivery_mismatch"))?;
            store.update_message(message_id, &json!({"delivery_status":next_status}))?
                .ok_or(StoreError::Conflict("message_not_found"))?;
            if record_event {
                let mut event = json!({"delivery_id":delivery_id,"status":next_status,"attempt_count":updated["attempt_count"]});
                if let Some(error) = patch.get("error").filter(|value| !value.is_null()) {
                    event["error"] = error.clone();
                }
                if let Some(outcome) = outcome {
                    event["outcome"] = outcome.into();
                }
                store.append_event_at(message_id, "delivery", &event, updated_at)?;
            }
            Ok(Some(updated))
        })
    }

    /// Atomically claim a `prepared` delivery for dispatch (`prepared -> dispatching`), or
    /// cancel it in-place (`prepared -> failed_before_send`) if it is explicitly bound to a
    /// task-resume self-reminder subscription (`cancel_pending_on_unsubscribe == true`) whose
    /// exact `subscription_id` instance has already been unsubscribed (deleted).
    /// Note: paused subscriptions remain present in `event_subscriptions` and are NEVER cancelled.
    pub fn claim_prepared_delivery_for_dispatch(
        &mut self,
        delivery_id: &str,
        previous_attempt: i64,
        dispatch_patch: &Value,
        record_dispatch_event: bool,
    ) -> StoreResult<ClaimDeliveryOutcome> {
        let updated_at = text_field(dispatch_patch, "updated_at", MAX_TEXT)?;
        self.transaction(|store| {
            let Some(current) = store.get_delivery(delivery_id)? else {
                return Ok(ClaimDeliveryOutcome::NotReady);
            };
            if current["status"] != "prepared"
                || current["attempt_count"].as_i64() != Some(previous_attempt)
            {
                return Ok(ClaimDeliveryOutcome::NotReady);
            }
            let message_id = text_field(&current, "message_id", MAX_TEXT)?;
            if let Some(message) = store.get_message(message_id)? {
                if let Some((sub_id, owner_key)) = extract_active_unsubscribe_guard(&message) {
                    if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)? {
                        let cancel_patch = unsubscribed_cancel_patch(
                            updated_at,
                            "unsubscribe_cancel",
                            current.get("evidence"),
                        );
                        return match store.commit_delivery_transition_with_event(
                            delivery_id,
                            "prepared",
                            previous_attempt,
                            &cancel_patch,
                            Some("failed_before_send"),
                            true,
                        )? {
                            Some(cancelled) => Ok(ClaimDeliveryOutcome::CancelledBeforeSend(cancelled)),
                            None => Ok(ClaimDeliveryOutcome::NotReady),
                        };
                    }
                }
            }
            match store.commit_delivery_transition_with_event(
                delivery_id,
                "prepared",
                previous_attempt,
                dispatch_patch,
                None,
                record_dispatch_event,
            )? {
                Some(claimed) => Ok(ClaimDeliveryOutcome::Claimed(claimed)),
                None => Ok(ClaimDeliveryOutcome::NotReady),
            }
        })
    }

    /// Atomically commit a `dispatching` delivery outcome; when an in-flight delivery proves
    /// unsent (`next_status == "prepared"` and `evidence.evidence.request_sent == false`) and
    /// its explicit `cancel_pending_on_unsubscribe` subscription instance has already been
    /// unsubscribed, settle directly into terminal `failed_before_send` instead of re-queueing.
    pub fn commit_dispatch_outcome_with_guard(
        &mut self,
        delivery_id: &str,
        previous_attempt: i64,
        patch: &Value,
        outcome: Option<&str>,
        record_event: bool,
    ) -> StoreResult<Option<Value>> {
        let next_status = text_field(patch, "status", MAX_TEXT)?;
        let updated_at = text_field(patch, "updated_at", MAX_TEXT)?;
        let proven_unsent_requeue = next_status == "prepared"
            && patch
                .pointer("/evidence/evidence/request_sent")
                .and_then(Value::as_bool)
                == Some(false);
        self.transaction(|store| {
            if proven_unsent_requeue {
                if let Some(current) = store.get_delivery(delivery_id)? {
                    if current["status"] == "dispatching"
                        && current["attempt_count"].as_i64() == Some(previous_attempt)
                    {
                        let message_id = text_field(&current, "message_id", MAX_TEXT)?;
                        if let Some(message) = store.get_message(message_id)? {
                            if let Some((sub_id, owner_key)) =
                                extract_active_unsubscribe_guard(&message)
                            {
                                if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)?
                                {
                                    let cancel_patch = unsubscribed_cancel_patch(
                                        updated_at,
                                        "deliver",
                                        patch.get("evidence"),
                                    );
                                    return store.commit_delivery_transition_with_event(
                                        delivery_id,
                                        "dispatching",
                                        previous_attempt,
                                        &cancel_patch,
                                        Some("failed_before_send"),
                                        true,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            store.commit_delivery_transition_with_event(
                delivery_id,
                "dispatching",
                previous_attempt,
                patch,
                outcome,
                record_event,
            )
        })
    }

    /// Atomically settle a Codex `unknown` delivery after `GET /v1/communication/deliveries/{id}`
    /// confirms `outcome == "busy"` and `request_sent == false`.
    /// Returns `Ok(Some((updated_delivery, cancelled_on_unsubscribe)))`:
    /// - When the explicitly guarded subscription instance has been unsubscribed, settles directly
    ///   to `failed_before_send` (`cancelled_on_unsubscribe = true`) without re-queueing.
    /// - Otherwise restores to `prepared` (`cancelled_on_unsubscribe = false`) for normal retry.
    pub fn reconcile_codex_unknown_busy_with_guard(
        &mut self,
        delivery_id: &str,
        previous_attempt: i64,
        busy_patch: &Value,
    ) -> StoreResult<Option<(Value, bool)>> {
        let updated_at = text_field(busy_patch, "updated_at", MAX_TEXT)?;
        self.transaction(|store| {
            let Some(current) = store.get_delivery(delivery_id)? else {
                return Ok(None);
            };
            if current["status"] != "unknown"
                || current["attempt_count"].as_i64() != Some(previous_attempt)
            {
                return Ok(None);
            }
            let snapshot = &current["target_snapshot"];
            let observed = &busy_patch["evidence"]["evidence"];
            let originates_from_queryable_adapter =
                matches!(snapshot["host"].as_str(), Some("codex" | "windsurf"))
                    || snapshot["adapter_id"] == "core-remote-relay";
            if !originates_from_queryable_adapter
                || observed["kind"] != "receipt"
                || observed["operation"] != "query"
                || observed["request_sent"].as_bool() != Some(false)
            {
                return Err(StoreError::Conflict("delivery_may_have_sent"));
            }
            let message_id = text_field(&current, "message_id", MAX_TEXT)?;
            if let Some(message) = store.get_message(message_id)? {
                if let Some((sub_id, owner_key)) = extract_active_unsubscribe_guard(&message) {
                    if !subscription_instance_exists(&store.conn, &sub_id, &owner_key)? {
                        let cancel_patch = unsubscribed_cancel_patch(
                            updated_at,
                            "query",
                            busy_patch.get("evidence"),
                        );
                        return Ok(store
                            .commit_delivery_transition_with_event(
                                delivery_id,
                                "unknown",
                                previous_attempt,
                                &cancel_patch,
                                Some("failed_before_send"),
                                true,
                            )?
                            .map(|updated| (updated, true)));
                    }
                }
            }
            Ok(store
                .commit_delivery_transition_with_event(
                    delivery_id,
                    "unknown",
                    previous_attempt,
                    busy_patch,
                    Some("busy"),
                    true,
                )?
                .map(|updated| (updated, false)))
        })
    }

    /// Cancel all currently `prepared` deliveries explicitly bound to an unsubscribed
    /// `cancel_pending_on_unsubscribe` subscription instance inside the caller's transaction.
    /// Never touches `dispatching`, `accepted`, `unknown`, `expired`, or unguarded messages.
    pub(super) fn cancel_prepared_deliveries_for_unsubscribed(
        &mut self,
        subscription_id: &str,
        owner_key: &str,
        updated_at: &str,
    ) -> StoreResult<Vec<(String, String)>> {
        let mut candidates: Vec<(String, String, i64, Option<Value>)> = Vec::new();
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT d.delivery_id, d.message_id, d.record_json, m.record_json
                 FROM deliveries d
                 JOIN messages m ON d.message_id = m.message_id
                 WHERE d.status = 'prepared'
                   AND json_extract(m.record_json, '$.event_subscription_guard.subscription_id') = ?",
            )?;
            let mut rows = stmt.query(params![subscription_id])?;
            while let Some(row) = rows.next()? {
                let did: String = row.get(0)?;
                let mid: String = row.get(1)?;
                let d_raw: String = row.get(2)?;
                let m_raw: String = row.get(3)?;
                let Ok(msg) = serde_json::from_str::<Value>(&m_raw) else {
                    continue;
                };
                let Some((guard_sub, guard_owner)) = extract_active_unsubscribe_guard(&msg) else {
                    continue;
                };
                if guard_sub != subscription_id || guard_owner != owner_key {
                    continue;
                }
                let Ok(del) = serde_json::from_str::<Value>(&d_raw) else {
                    continue;
                };
                let prev_attempt = del.get("attempt_count").and_then(Value::as_i64).unwrap_or(0);
                candidates.push((did, mid, prev_attempt, del.get("evidence").cloned()));
            }
        }
        let mut cancelled = Vec::new();
        for (did, mid, prev_attempt, prev_ev) in candidates {
            let cancel_patch = unsubscribed_cancel_patch(
                updated_at,
                "unsubscribe_cancel",
                prev_ev.as_ref(),
            );
            if self
                .commit_delivery_transition_with_event(
                    &did,
                    "prepared",
                    prev_attempt,
                    &cancel_patch,
                    Some("failed_before_send"),
                    true,
                )?
                .is_some()
            {
                cancelled.push((did, mid));
            }
        }
        Ok(cancelled)
    }

    pub fn recover_interrupted_deliveries(
        &mut self,
        timestamp: &str,
        page_size: usize,
    ) -> StoreResult<usize> {
        let timestamp = super::normalized_iso(timestamp)?;
        let interrupted = self.list_deliveries(Some(&["dispatching"]), page_size, None)?;
        let patch = json!({
            "status":"unknown","updated_at":timestamp,
            "error":{"code":"interrupted","message":"投递在上次关闭前尚未取得确定结果"},
        });
        self.transaction(|store| {
            let mut recovered = 0;
            for delivery in interrupted {
                if store
                    .commit_delivery_transition(
                        text_field(&delivery, "delivery_id", MAX_TEXT)?,
                        "dispatching",
                        integer_field(&delivery, "attempt_count", 0)?,
                        &patch,
                        None,
                    )?
                    .is_some()
                {
                    recovered += 1;
                }
            }
            Ok(recovered)
        })
    }

    pub fn list_deliveries_for_targets(
        &self,
        target_keys: &[&str],
        statuses: Option<&[&str]>,
        page_size: usize,
        after_id: Option<&str>,
    ) -> StoreResult<Vec<Value>> {
        self.delivery_page(Some(target_keys), statuses, page_size, after_id)
    }

    pub fn list_recent_deliveries_for_targets_since(
        &self,
        target_keys: &[&str],
        statuses: Option<&[&str]>,
        updated_since_iso: &str,
        limit: usize,
    ) -> StoreResult<Vec<Value>> {
        let page_size = super::limit(limit, MAX_PAGE_SIZE)?;
        let since_iso = super::normalized_iso(updated_since_iso)?;
        if target_keys.len() > MAX_PAGE_SIZE {
            return Err(StoreError::Invalid("target_key"));
        }
        if target_keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut sql = String::from("SELECT record_json FROM deliveries WHERE target_key IN (");
        let mut values: Vec<SqlValue> = Vec::new();
        sql.push_str(
            &std::iter::repeat_n("?", target_keys.len())
                .collect::<Vec<_>>()
                .join(","),
        );
        sql.push(')');
        for key in target_keys {
            text(key, "target_key", MAX_DIRECTORY_KEY)?;
            values.push(SqlValue::Text((*key).into()));
        }
        if let Some(selection) = statuses {
            if selection.len() > MAX_PAGE_SIZE {
                return Err(StoreError::Invalid("status"));
            }
            if selection.is_empty() {
                return Ok(Vec::new());
            }
            sql.push_str(" AND status IN (");
            sql.push_str(
                &std::iter::repeat_n("?", selection.len())
                    .collect::<Vec<_>>()
                    .join(","),
            );
            sql.push(')');
            for status in selection {
                text(status, "status", MAX_TEXT)?;
                values.push(SqlValue::Text((*status).into()));
            }
        }
        sql.push_str(
            " AND COALESCE(json_extract(record_json, '$.updated_at'), created_at) >= ? \
             ORDER BY COALESCE(json_extract(record_json, '$.updated_at'), created_at) DESC, delivery_id DESC \
             LIMIT ?",
        );
        values.push(SqlValue::Text(since_iso));
        values.push(SqlValue::Integer(page_size));
        let mut statement = self.conn.prepare(&sql)?;
        let encoded =
            statement.query_map(params_from_iter(values), |row| row.get::<_, String>(0))?;
        encoded
            .map(|record| Ok(serde_json::from_str(&record?)?))
            .collect()
    }

    fn delivery_page(
        &self,
        targets: Option<&[&str]>,
        statuses: Option<&[&str]>,
        page_size: usize,
        after_id: Option<&str>,
    ) -> StoreResult<Vec<Value>> {
        let page_size = limit(page_size, MAX_PAGE_SIZE)?;
        if let Some(value) = after_id {
            text(value, "after_id", MAX_TEXT)?;
        }
        let mut sql = String::from("SELECT record_json FROM deliveries WHERE delivery_id > ?");
        let mut values = vec![SqlValue::Text(after_id.unwrap_or_default().into())];
        for (selection, clause, field, max) in [
            (
                targets,
                " AND target_key IN (",
                "target_key",
                MAX_DIRECTORY_KEY,
            ),
            (statuses, " AND status IN (", "status", MAX_TEXT),
        ] {
            let Some(selection) = selection else { continue };
            if selection.len() > MAX_PAGE_SIZE {
                return Err(StoreError::Invalid(field));
            }
            if selection.is_empty() {
                return Ok(Vec::new());
            }
            sql.push_str(clause);
            sql.push_str(
                &std::iter::repeat_n("?", selection.len())
                    .collect::<Vec<_>>()
                    .join(","),
            );
            sql.push(')');
            for value in selection {
                text(value, field, max)?;
                values.push(SqlValue::Text((*value).into()));
            }
        }
        sql.push_str(" ORDER BY delivery_id LIMIT ?");
        values.push(SqlValue::Integer(page_size));
        let mut statement = self.conn.prepare(&sql)?;
        let encoded =
            statement.query_map(params_from_iter(values), |row| row.get::<_, String>(0))?;
        encoded
            .map(|record| Ok(serde_json::from_str(&record?)?))
            .collect()
    }

    pub fn latest_delivery_issue_for_target(&self, target_key: &str) -> StoreResult<Option<Value>> {
        text(target_key, "target_key", MAX_DIRECTORY_KEY)?;
        let Some(delivery) = read_record(
            &self.conn,
            "SELECT record_json FROM deliveries WHERE target_key = ? ORDER BY rowid DESC LIMIT 1",
            [target_key],
        )?
        else {
            return Ok(None);
        };
        if delivery["status"] == "prepared" && delivery["evidence"]["outcome"] == "busy" {
            return Ok(None);
        }
        if delivery["status"] == "failed_before_send"
            && delivery.pointer("/error/code").and_then(Value::as_str) == Some("message_recalled")
        {
            return Ok(None);
        }
        let error = delivery.get("error").filter(|error| !error.is_null());
        if error.is_none()
            && !matches!(
                delivery["status"].as_str(),
                Some("failed" | "failed_before_send" | "expired" | "unknown" | "unsupported")
            )
        {
            return Ok(None);
        }
        let mut result = json!({
            "delivery_id":delivery["delivery_id"], "message_id":delivery["message_id"],
            "status":delivery["status"], "updated_at":delivery["updated_at"],
        });
        if let Some(error) = error {
            result["error"] = error.clone();
        }
        Ok(Some(result))
    }

    pub fn append_event(
        &self,
        message_id: &str,
        kind: &str,
        data: &Value,
    ) -> StoreResult<MessageEvent> {
        self.append_event_at(message_id, kind, data, &now_iso())
    }

    pub fn append_event_at(
        &self,
        message_id: &str,
        kind: &str,
        data: &Value,
        created_at: &str,
    ) -> StoreResult<MessageEvent> {
        text(kind, "kind", MAX_TEXT)?;
        let created_at = super::normalized_iso(created_at)?;
        let sequence = self.conn.prepare_cached(
            "INSERT INTO message_events (message_id, sequence, kind, data_json, created_at)
             SELECT ?, COALESCE(MAX(sequence), 0) + 1, ?, ?, ? FROM message_events WHERE message_id = ?
             RETURNING sequence",
        )?.query_row(params![message_id, kind, serde_json::to_string(data)?, created_at, message_id], |row| row.get(0))?;
        Ok(MessageEvent {
            message_id: message_id.into(),
            sequence,
            kind: kind.into(),
            data: data.clone(),
            created_at,
        })
    }

    pub fn events_after(
        &self,
        message_id: &str,
        sequence: i64,
        page_size: usize,
    ) -> StoreResult<Vec<MessageEvent>> {
        integer(sequence, "sequence", 0)?;
        let page_size = limit(page_size, MAX_PAGE_SIZE)?;
        let mut statement = self.conn.prepare_cached(
            "SELECT sequence, kind, data_json, created_at FROM message_events
             WHERE message_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
        )?;
        let mut rows = statement.query(params![message_id, sequence, page_size])?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let encoded: String = row.get(2)?;
            events.push(MessageEvent {
                message_id: message_id.into(),
                sequence: row.get(0)?,
                kind: row.get(1)?,
                data: serde_json::from_str(&encoded)?,
                created_at: row.get(3)?,
            });
        }
        Ok(events)
    }

    pub fn last_sequence(&self, message_id: &str) -> StoreResult<i64> {
        Ok(self
            .conn
            .prepare_cached(
                "SELECT COALESCE(MAX(sequence), 0) FROM message_events WHERE message_id = ?",
            )?
            .query_row([message_id], |row| row.get(0))?)
    }

    /// Read one cursor page. The service waits outside the store and never holds a SQLite transaction while idle.
    pub fn message_event_page(
        &self,
        message_id: &str,
        cursor: Option<&str>,
        until: WaitFor,
        page_size: usize,
    ) -> StoreResult<MessageEventPage> {
        limit(page_size, 100)?;
        let sequence = decode_message_cursor(cursor, message_id)?;
        if sequence > self.last_sequence(message_id)? {
            return Err(StoreError::Invalid("invalid_cursor"));
        }
        let events = self.events_after(message_id, sequence, page_size)?;
        let matched = events.iter().any(|event| match until {
            WaitFor::Any => true,
            WaitFor::Reply => event.kind == "reply",
            WaitFor::Processing => {
                event.kind == "processing"
                    && matches!(event.data["processing"].as_str(), Some("done" | "failed"))
            }
            WaitFor::Delivery => {
                event.kind == "delivery"
                    && matches!(
                        event.data["status"].as_str(),
                        Some(
                            "accepted"
                                | "failed_before_send"
                                | "unknown"
                                | "expired"
                                | "unsupported"
                        )
                    )
            }
        });
        let next_cursor = encode_message_cursor(
            message_id,
            events.last().map_or(sequence, |event| event.sequence),
        )?;
        Ok(MessageEventPage {
            message_id: message_id.into(),
            matched,
            matched_by: matched.then_some(match until {
                WaitFor::Any => "any",
                WaitFor::Reply => "reply",
                WaitFor::Processing => "processing",
                WaitFor::Delivery => "delivery",
            }),
            events,
            next_cursor,
        })
    }

    /// A receipt is evidence of consumption only from the saved target and binding generation.
    pub fn ack_processing(&mut self, ack: ProcessingAck<'_>) -> StoreResult<StoredDelivery> {
        if !matches!(ack.processing, "processing" | "done" | "failed") {
            return Err(StoreError::Invalid("processing"));
        }
        let note = ack
            .note
            .map(|note| {
                let trimmed = note.trim();
                if note.len() > 1200 || trimmed.is_empty() || trimmed.chars().count() > 280 {
                    return Err(StoreError::Invalid("note"));
                }
                Ok(trimmed)
            })
            .transpose()?;
        self.transaction(|store| {
            let message = store.get_message(ack.message_id)?.ok_or(StoreError::Invalid("message_not_found"))?;
            if message["target_key"].as_str() != Some(ack.recipient_key) {
                return Err(StoreError::Conflict("ack_processing_not_recipient"));
            }
            let mut delivery = store.get_delivery_for_message(ack.message_id)?
                .ok_or(StoreError::Conflict("delivery_mismatch"))?;
            let delivery_id = text_field(&delivery, "delivery_id", MAX_TEXT)?.to_owned();
            if ack.delivery_id.is_some_and(|id| id != delivery_id)
                || delivery["message_id"] != message["message_id"]
                || delivery["target_key"] != message["target_key"]
            {
                return Err(StoreError::Conflict("delivery_mismatch"));
            }
            let generation = delivery["target_snapshot"]["binding_generation"].as_i64()
                .or_else(|| message["envelope"]["target"]["binding_generation"].as_i64());
            if let Some(expected) = ack.binding_generation {
                integer(expected, "binding_generation", 1)?;
                if Some(expected) != generation {
                    return Err(StoreError::Conflict("binding_changed"));
                }
            }
            let current = message["processing"].as_str();
            if current == Some(ack.processing)
                && !(ack.processing == "processing" && note.is_some_and(|value| message["processing_note"].as_str() != Some(value)))
            {
                return Ok(StoredDelivery { message, delivery: Some(delivery), duplicate: true });
            }
            if matches!(current, Some("done" | "failed")) {
                return Err(StoreError::Conflict("processing_conflict"));
            }
            let previous_status = delivery["status"].as_str();
            if !matches!(previous_status, Some("accepted" | "dispatching" | "unknown")) {
                return Err(StoreError::Conflict("invalid_state"));
            }
            let timestamp = now_iso();
            let mut patch = json!({"processing":ack.processing});
            let mut event = json!({"processing":ack.processing,"delivery_id":delivery_id});
            if let Some(generation) = generation {
                event["binding_generation"] = generation.into();
            }
            if let Some(note) = note {
                patch["processing_note"] = note.into();
                event["note"] = note.into();
            }
            if ack.model_observed_on_ack && message["model_observed"] == "unknown" {
                patch["model_observed"] = "observed".into();
            }
            if previous_status != Some("accepted") && delivery["evidence"]["evidence"]["partial_delivery"] != true {
                let mut evidence = json!({"source":"processing_ack"});
                if let Some(generation) = generation {
                    evidence["binding_generation"] = generation.into();
                }
                let change = json!({"status":"accepted","updated_at":timestamp,"error":null,"evidence":evidence});
                delivery = store.commit_delivery_transition(
                    &delivery_id, previous_status.ok_or(StoreError::Conflict("delivery_mismatch"))?,
                    integer_field(&delivery, "attempt_count", 0)?, &change, Some("accepted"),
                )?.ok_or(StoreError::Conflict("delivery_mismatch"))?;
            }
            let message = store.update_message(ack.message_id, &patch)?.ok_or(StoreError::Conflict("message_not_found"))?;
            store.append_event_at(ack.message_id, "processing", &event, &timestamp)?;
            store.stage_relay_processing(ack.message_id, ack.processing, chrono::Utc::now().timestamp_millis())?;
            Ok(StoredDelivery { message, delivery: Some(delivery), duplicate: false })
        })
    }

    pub fn find_message_batch(
        &self,
        source_key: &str,
        dedupe_key: &str,
    ) -> StoreResult<Option<Value>> {
        text(source_key, "source_key", 1024)?;
        text(dedupe_key, "dedupe_key", 128)?;
        read_record(
            &self.conn,
            "SELECT record_json FROM message_batches WHERE source_key = ? AND dedupe_key = ?",
            [source_key, dedupe_key],
        )
    }

    pub fn insert_message_batch(&mut self, record: &Value) -> StoreResult<(Value, bool)> {
        object(record, "batch")?;
        let batch_id = text_field(record, "batch_id", 128)?;
        let source_key = text_field(record, "source_key", 1024)?;
        let dedupe_key = text_field(record, "dedupe_key", 128)?;
        let hash = text_field(record, "batch_payload_hash", 64)?;
        let created_at = text_field(record, "created_at", 64)?;
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            || parsed_millis(created_at).is_none()
        {
            return Err(StoreError::Invalid("batch_fingerprint_or_time"));
        }
        self.transaction(|store| {
            if let Some(existing) = store.find_message_batch(source_key, dedupe_key)? {
                if existing["batch_payload_hash"] != hash {
                    return Err(StoreError::Conflict("dedupe_conflict"));
                }
                return Ok((existing, true));
            }
            let encoded = serde_json::to_string(record)?;
            if encoded.len() > 1_048_576 {
                return Err(StoreError::Invalid("batch_record_size"));
            }
            store.conn.prepare_cached(
                "INSERT INTO message_batches(batch_id, source_key, dedupe_key, batch_payload_hash, record_json, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )?.execute(params![batch_id, source_key, dedupe_key, hash, encoded, created_at])?;
            Ok((record.clone(), false))
        })
    }
}

#[derive(Serialize)]
struct Cursor<'input> {
    message_id: &'input str,
    sequence: i64,
}

pub fn encode_message_cursor(message_id: &str, sequence: i64) -> StoreResult<String> {
    integer(sequence, "sequence", 0)?;
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&Cursor {
        message_id,
        sequence,
    })?))
}

pub fn decode_message_cursor(cursor: Option<&str>, message_id: &str) -> StoreResult<i64> {
    let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty()) else {
        return Ok(0);
    };
    let invalid = StoreError::Invalid("invalid_cursor");
    text(cursor, "invalid_cursor", 512)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| StoreError::Invalid("invalid_cursor"))?;
    let record: Value =
        serde_json::from_slice(&bytes).map_err(|_| StoreError::Invalid("invalid_cursor"))?;
    if record["message_id"] != message_id {
        return Err(invalid);
    }
    integer_field(&record, "sequence", 0).map_err(|_| invalid)
}

pub(super) fn validate_message(record: &Value) -> StoreResult<()> {
    for field in [
        "message_id",
        "source_key",
        "target_key",
        "dedupe_key",
        "payload_hash",
        "created_at",
        "delivery_status",
    ] {
        text_field(record, field, MAX_TEXT)?;
    }
    object(&record["envelope"], "envelope")?;
    if record.get("relay_request_id").is_some() {
        text_field(record, "relay_request_id", 128)?;
    }
    if record.get("remote_processing_sequence").is_some() {
        integer_field(record, "remote_processing_sequence", 1)?;
    }
    if let Some(guard) = record.get("event_subscription_guard") {
        let obj = object(guard, "event_subscription_guard")?;
        text_field(guard, "subscription_id", 128)?;
        text_field(guard, "owner_key", MAX_DIRECTORY_KEY)?;
        if !obj
            .get("cancel_pending_on_unsubscribe")
            .is_some_and(Value::is_boolean)
        {
            return Err(StoreError::Invalid("event_subscription_guard"));
        }
    }
    Ok(())
}

pub(super) fn extract_active_unsubscribe_guard(message: &Value) -> Option<(String, String)> {
    let guard = message.get("event_subscription_guard")?.as_object()?;
    if guard
        .get("cancel_pending_on_unsubscribe")
        .and_then(Value::as_bool)
        != Some(true)
    {
        return None;
    }
    let sub_id = guard
        .get("subscription_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let owner_key = guard
        .get("owner_key")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    Some((sub_id.to_string(), owner_key.to_string()))
}

pub(super) fn subscription_instance_exists(
    conn: &rusqlite::Connection,
    subscription_id: &str,
    owner_key: &str,
) -> StoreResult<bool> {
    // Only checks exact subscription instance existence (independent of active/paused status),
    // so `pause` / `resume` NEVER permanently cancels pending deliveries and same-alias
    // recreation (new subscription_id) NEVER resurrects an unsubscribed instance's deliveries.
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM event_subscriptions WHERE subscription_id = ? AND owner_key = ?)",
        params![subscription_id, owner_key],
        |row| row.get(0),
    )?;
    Ok(exists)
}

pub(super) fn unsubscribed_cancel_patch(
    updated_at: &str,
    default_operation: &str,
    preserved_evidence: Option<&Value>,
) -> Value {
    let inner = preserved_evidence
        .and_then(|ev| ev.get("evidence"))
        .and_then(Value::as_object)
        .filter(|obj| obj.get("request_sent").and_then(Value::as_bool) == Some(false))
        .cloned()
        .map(Value::Object)
        .unwrap_or_else(|| {
            json!({
                "operation": default_operation,
                "kind": "lifecycle",
                "request_sent": false
            })
        });
    let mut ev_obj = json!({
        "outcome": "failed_before_send",
        "reason": "subscription_unsubscribed",
        "evidence": inner,
    });
    if let Some(prev) = preserved_evidence.and_then(Value::as_object) {
        if let Some(did) = prev.get("delivery_id") {
            ev_obj["delivery_id"] = did.clone();
        }
        if let Some(tk) = prev.get("target_key") {
            ev_obj["target_key"] = tk.clone();
        }
    }
    json!({
        "status": "failed_before_send",
        "updated_at": updated_at,
        "error": {
            "code": "subscription_unsubscribed",
            "message": "所属任务续接自提醒订阅已退订，取消待发送投递"
        },
        "evidence": ev_obj
    })
}

pub(super) fn validate_delivery(record: &Value) -> StoreResult<()> {
    for field in [
        "delivery_id",
        "message_id",
        "target_key",
        "status",
        "created_at",
        "updated_at",
    ] {
        text_field(record, field, MAX_TEXT)?;
    }
    integer_field(record, "attempt_count", 0)?;
    Ok(())
}

fn check_fields(record: &Value, allowed: &[&str]) -> StoreResult<()> {
    if object(record, "patch")?
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return Err(StoreError::Invalid("patch_fields"));
    }
    Ok(())
}

fn merge(target: &mut Value, patch: &Value) -> StoreResult<()> {
    let entries = object(patch, "record")?;
    target
        .as_object_mut()
        .ok_or(StoreError::Invalid("record"))?
        .extend(entries.clone());
    Ok(())
}
