//! Plan 22 sender-scoped pending message inspection, versioned CAS edit, and recall
//! (single, explicit batch, and target snapshot) with zero SQLite DDL changes.
//!
//! Invariants:
//! - `messages.payload_hash` (both SQL column and `record_json.payload_hash`) is NEVER mutated
//!   on edit so creation-time idempotency (`(source_key, dedupe_key)`) remains stable.
//! - Edits advance `edit_revision`, update `envelope` and `current_payload_hash`, and fail closed
//!   whenever `deliveries.status != "prepared"` (in-flight `dispatching`, `unknown`, `accepted`, etc.).
//! - Recalls settle `prepared -> failed_before_send` with `error.code = "message_recalled"`,
//!   preserving `processing = "pending"` and recording deterministic group-level attachment retention
//!   (`decision: "retain", reason: "member_recalled"`) so multi-recipient `cleanup_after_accepted`
//!   never deletes shared files and never spins forever in recovery scans.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use rusqlite::{params, params_from_iter, types::Value as SqlValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::messages::{validate_delivery, validate_message};
use super::{
    now_iso, CoreStore, StoreError, StoreResult, MAX_DIRECTORY_KEY, MAX_PAGE_SIZE, MAX_TEXT,
};
use crate::serve::engine::auth::sha256_hex;
use crate::serve::engine::delivery_policy::{
    compute_effective_envelope_hash, intent_from_envelope, parse_expiry_input, DeliveryIntent,
    ExpiryPatch, IdleMode,
};

pub const CONTROL_RECEIPT_EVENT_KIND: &str = "pending_control_receipt";
const TARGET_RECALL_STATE_PREFIX: &str = "plan22:target_recall:";
const MAX_PERSISTED_TARGET_RECALL_RECORDS: i64 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExpiryInputPatch {
    Omitted,
    ClearToNever,
    RawTimestamp(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TargetRecallFrozenItem {
    pub message_id: String,
    pub expected_revision: i64,
    pub delivery_status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TargetRecallPlanRecord {
    pub v: u8,
    pub source_key: String,
    pub control_id: String,
    pub request_digest: String,
    pub target_key: String,
    pub policy_filter: Option<String>,
    pub frozen_at: String,
    pub frozen_items: Vec<TargetRecallFrozenItem>,
    #[serde(default)]
    pub truncated: bool,
    pub all_settled: bool,
    #[serde(default)]
    pub cached_result: Option<Value>,
}

#[derive(Debug, Clone)]
pub enum TargetRecallFreezeResult {
    /// Previously frozen and fully settled: replay `cached_result` verbatim without rescanning.
    ReplaySettled(Value),
    /// Newly frozen (or loaded in-progress after crash/retry): caller must execute ONLY
    /// `plan.frozen_items` and never rescan `now`.
    FrozenPlan {
        plan: TargetRecallPlanRecord,
        duplicate: bool,
    },
}

#[derive(Debug, Clone)]
pub struct TargetSnapshotPage {
    pub items: Vec<TargetRecallFrozenItem>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteEditSnapshot {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub text_omitted: bool,
    pub delivery_policy: String,
    pub when_idle_mode: Option<String>,
    pub expires_at: Value,
    pub edit_revision: i64,
}

#[derive(Debug, Clone)]
pub struct PendingListQuery {
    pub source_key: String,
    pub target_key: Option<String>,
    pub delivery_policy: Option<String>,
    pub when_idle_mode: Option<IdleMode>,
    pub include_remote_pending: bool,
    pub limit: usize,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingListItem {
    pub message_id: String,
    pub delivery_id: String,
    pub target: Value,
    pub target_key: String,
    pub delivery_policy: String,
    pub when_idle_mode: Option<String>,
    pub delivery_status: String,
    pub location: &'static str,
    pub editable: bool,
    pub recallable: bool,
    pub edit_revision: i64,
    pub attempt_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub expires_at: Value,
    pub reply_required: bool,
    pub text_preview: String,
    pub text_length: usize,
    pub has_attachments: bool,
    pub relay_request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingListPage {
    pub items: Vec<PendingListItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone)]
pub struct PendingEditRequest {
    pub message_id: String,
    pub actor_source_key: String,
    pub allow_relay_inbound_control: bool,
    pub control_id: Option<String>,
    pub request_digest: String,
    pub expected_revision: Option<i64>,
    pub new_text: Option<String>,
    pub raw_policy: Option<String>,
    pub raw_when_idle_mode: Option<String>,
    pub raw_expires_at: ExpiryInputPatch,
    pub now: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingEditOutcome {
    pub message_id: String,
    pub delivery_id: String,
    pub changed: bool,
    pub duplicate: bool,
    pub edit_revision: i64,
    pub delivery_policy: String,
    pub when_idle_mode: Option<String>,
    pub expires_at: Value,
    pub promoted_to_boundary: bool,
    pub text_length: usize,
    #[serde(default)]
    pub effective_editable_text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PendingRecallRequest {
    pub message_id: String,
    pub actor_source_key: String,
    pub allow_relay_inbound_control: bool,
    pub control_id: Option<String>,
    pub request_digest: String,
    pub expected_revision: Option<i64>,
    pub reason: Option<String>,
    pub is_remote_host_stage: bool,
    pub now: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingRecallOutcome {
    pub message_id: String,
    pub delivery_id: String,
    pub status: String,
    pub already_recalled: bool,
    pub duplicate: bool,
    pub edit_revision: i64,
    pub attachment_cleanup_retained_group: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingCursorPayload {
    created_at: String,
    delivery_id: String,
}

fn encode_pending_cursor(created_at: &str, delivery_id: &str) -> StoreResult<String> {
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&PendingCursorPayload {
        created_at: created_at.to_string(),
        delivery_id: delivery_id.to_string(),
    })?))
}

fn decode_pending_cursor(cursor: Option<&str>) -> StoreResult<Option<(String, String)>> {
    let Some(raw) = cursor.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > 512 {
        return Err(StoreError::Invalid("invalid_cursor"));
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| StoreError::Invalid("invalid_cursor"))?;
    let payload: PendingCursorPayload =
        serde_json::from_slice(&bytes).map_err(|_| StoreError::Invalid("invalid_cursor"))?;
    if payload.created_at.is_empty() || payload.delivery_id.is_empty() {
        return Err(StoreError::Invalid("invalid_cursor"));
    }
    Ok(Some((payload.created_at, payload.delivery_id)))
}

pub fn is_sender_controllable_origin(message: &Value) -> bool {
    let principal_id = message
        .get("principal_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    if principal_id.starts_with("system:") {
        return false;
    }
    let orig_kind = message
        .pointer("/envelope/origin/kind")
        .and_then(Value::as_str)
        .unwrap_or("agent_message");
    if matches!(
        orig_kind,
        "human_message" | "human_reply" | "external_event" | "protected_relay_origin"
    ) {
        return false;
    }
    true
}

fn target_recall_state_key(source_key: &str, control_id: &str) -> String {
    let digest = sha256_hex(format!("{source_key}\0{control_id}").as_bytes());
    format!("{TARGET_RECALL_STATE_PREFIX}{digest}")
}

fn sql_append_sender_controllable_filters(sql: &mut String) {
    sql.push_str(
        " AND COALESCE(json_extract(m.record_json, '$.relay_inbound'), 0) NOT IN (1, 'true')
          AND COALESCE(json_extract(m.record_json, '$.principal_id'), '') NOT LIKE 'system:%'
          AND COALESCE(json_extract(m.record_json, '$.envelope.origin.kind'), 'agent_message')
              NOT IN ('human_message', 'human_reply', 'external_event', 'protected_relay_origin')",
    );
}

fn sql_append_policy_and_mode_filters(
    sql: &mut String,
    values: &mut Vec<SqlValue>,
    delivery_policy: Option<&str>,
    when_idle_mode: Option<IdleMode>,
) {
    if let Some(pol) = delivery_policy {
        sql.push_str(
            " AND COALESCE(json_extract(m.record_json, '$.envelope.delivery_policy'), 'next_model_boundary') = ?",
        );
        values.push(SqlValue::Text(pol.to_string()));
    }
    if let Some(mode) = when_idle_mode {
        sql.push_str(
            " AND COALESCE(json_extract(m.record_json, '$.envelope.delivery_policy'), 'next_model_boundary') = 'when_idle'",
        );
        match mode {
            IdleMode::Together => {
                sql.push_str(
                    " AND COALESCE(json_extract(m.record_json, '$.envelope.when_idle_mode'), 'together') != 'sequential'",
                );
            }
            IdleMode::Sequential => {
                sql.push_str(
                    " AND json_extract(m.record_json, '$.envelope.when_idle_mode') = 'sequential'",
                );
            }
        }
    }
}

fn find_control_receipt_in_tx(
    conn: &rusqlite::Connection,
    message_id: &str,
    actor_source_key: &str,
    control_id: &str,
) -> StoreResult<Option<Value>> {
    let mut stmt = conn.prepare_cached(
        "SELECT data_json FROM message_events
         WHERE message_id = ? AND kind = ?
         ORDER BY sequence DESC",
    )?;
    let mut rows = stmt.query(params![message_id, CONTROL_RECEIPT_EVENT_KIND])?;
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if val.get("control_id").and_then(Value::as_str) == Some(control_id)
                && val.get("actor_source_key").and_then(Value::as_str) == Some(actor_source_key)
            {
                return Ok(Some(val));
            }
        }
    }
    Ok(None)
}

fn make_preview(text: &str) -> (String, usize) {
    let len = text.chars().count();
    if len > 200 {
        let p: String = text.chars().take(200).collect();
        (format!("{p}..."), len)
    } else {
        (text.to_string(), len)
    }
}

pub fn recalled_delivery_patch(
    updated_at: &str,
    reason_text: Option<&str>,
    is_remote_host_stage: bool,
    preserved_evidence: Option<&Value>,
) -> Value {
    let msg = match reason_text.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => format!("发送方已撤回该待发消息（{r}）"),
        None if is_remote_host_stage => {
            "发送方已跨机撤回该待发消息（对端宿主尚未投递）".to_string()
        }
        None => "发送方已撤回该待发消息（未送达目标宿主）".to_string(),
    };
    let mut ev_obj = json!({
        "outcome": "failed_before_send",
        "reason": "message_recalled",
        "evidence": {
            "operation": "recall",
            "kind": "lifecycle",
            "request_sent": false,
            "host_not_delivered": true,
            "remote_host_stage": is_remote_host_stage,
        }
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
            "code": "message_recalled",
            "message": msg,
        },
        "evidence": ev_obj,
    })
}

/// Atomically mark `attachment_cleanup_result` as retained (`status: "completed", decision: "retain",
/// reason: "member_recalled"`) across all currently existing group members matching the exact same
/// cleanup spec, without overwriting any previously completed deletion audit.
pub(super) fn settle_group_attachment_retention_on_recall_in_tx(
    store: &mut CoreStore,
    recalled_msg: &Value,
    recalled_message_id: &str,
    updated_at: &str,
) -> StoreResult<Vec<String>> {
    let Some(raw_spec) = recalled_msg.get("attachment_cleanup") else {
        return Ok(Vec::new());
    };
    if raw_spec.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Ok(Vec::new());
    }
    let Some(files) = raw_spec.get("files").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let group_ids: Vec<String> = raw_spec
        .get("group_message_ids")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_else(|| vec![recalled_message_id.to_string()]);
    if group_ids.is_empty() {
        return Ok(Vec::new());
    }

    let file_entries: Vec<Value> = files
        .iter()
        .map(|f| {
            json!({
                "path": f.get("canonical_path").or_else(|| f.get("original_path")).cloned().unwrap_or(Value::Null),
                "status": "skipped_member_recalled",
                "reason": "发送组内存在已撤回成员，按安全策略保留原文件不自动删除",
            })
        })
        .collect();
    let retain_result = json!({
        "status": "completed",
        "decision": "retain",
        "reason": "member_recalled",
        "recalled_message_id": recalled_message_id,
        "deleted_count": 0,
        "skipped_count": file_entries.len(),
        "failed_count": 0,
        "completed_at": updated_at,
        "files": file_entries,
    });

    let mut updated_ids = Vec::new();
    for gmid in &group_ids {
        let Some(mut member_msg) = store.get_message(gmid)? else {
            continue;
        };
        if member_msg.get("attachment_cleanup") != Some(raw_spec) {
            continue;
        }
        // Never overwrite an earlier real deletion audit.
        if member_msg
            .pointer("/attachment_cleanup_result/status")
            .and_then(Value::as_str)
            == Some("completed")
        {
            continue;
        }
        if let Some(obj) = member_msg.as_object_mut() {
            obj.insert("attachment_cleanup_result".to_string(), retain_result.clone());
            if gmid == recalled_message_id {
                obj.insert("attachment_cleanup_veto".to_string(), json!(true));
            }
        }
        validate_message(&member_msg)?;
        store
            .conn
            .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
            .execute(params![serde_json::to_string(&member_msg)?, gmid])?;
        updated_ids.push(gmid.clone());
    }
    Ok(updated_ids)
}

impl CoreStore {
    /// Sender-scoped paginated list of pending outgoing messages (`prepared` locally, plus
    /// optionally cross-machine `unknown` awaiting remote delivery ack).
    pub fn list_sender_pending(&self, query: &PendingListQuery) -> StoreResult<PendingListPage> {
        let page_limit = query.limit.clamp(1, 100);
        let cursor = decode_pending_cursor(query.cursor.as_deref())?;
        if query.source_key.is_empty() || query.source_key.len() > MAX_DIRECTORY_KEY {
            return Err(StoreError::Invalid("source_key"));
        }

        let mut sql = String::from(
            "SELECT m.record_json, d.record_json
             FROM deliveries d
             JOIN messages m ON m.message_id = d.message_id
             WHERE m.source_key = ?
               AND (
                 d.status = 'prepared'
                 OR (? = 1 AND d.status = 'unknown'
                     AND json_extract(d.record_json, '$.evidence.evidence.awaiting_remote_delivery_ack') IN (1, 'true'))
               )
               AND COALESCE(json_extract(m.record_json, '$.relay_inbound'), 0) NOT IN (1, 'true')",
        );
        let mut values: Vec<SqlValue> = vec![
            SqlValue::Text(query.source_key.clone()),
            SqlValue::Integer(if query.include_remote_pending { 1 } else { 0 }),
        ];
        if let Some(ref tk) = query.target_key {
            if tk.is_empty() || tk.len() > MAX_DIRECTORY_KEY {
                return Err(StoreError::Invalid("target_key"));
            }
            sql.push_str(" AND d.target_key = ?");
            values.push(SqlValue::Text(tk.clone()));
        }
        // P1-C: Push delivery_policy and when_idle_mode filters into SQL WHERE BEFORE LIMIT
        // so list never returns false-empty or false-EOF pages!
        sql_append_policy_and_mode_filters(
            &mut sql,
            &mut values,
            query.delivery_policy.as_deref(),
            query.when_idle_mode,
        );
        if let Some((ref cur_created, ref cur_did)) = cursor {
            sql.push_str(
                " AND (d.created_at > ? OR (d.created_at = ? AND d.delivery_id > ?))",
            );
            values.push(SqlValue::Text(cur_created.clone()));
            values.push(SqlValue::Text(cur_created.clone()));
            values.push(SqlValue::Text(cur_did.clone()));
        }
        sql.push_str(" ORDER BY d.created_at ASC, d.delivery_id ASC LIMIT ?");
        let fetch_limit = (page_limit + 1).min(MAX_PAGE_SIZE) as i64;
        values.push(SqlValue::Integer(fetch_limit));

        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values))?;
        let mut items = Vec::with_capacity(page_limit + 1);
        while let Some(row) = rows.next()? {
            let m_raw: String = row.get(0)?;
            let d_raw: String = row.get(1)?;
            let Ok(msg) = serde_json::from_str::<Value>(&m_raw) else {
                continue;
            };
            let Ok(del) = serde_json::from_str::<Value>(&d_raw) else {
                continue;
            };
            let intent = intent_from_envelope(&msg["envelope"]);

            let status = del
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let is_remote = status == "unknown";
            let controllable = is_sender_controllable_origin(&msg);
            let text = msg
                .pointer("/envelope/text")
                .and_then(Value::as_str)
                .unwrap_or("");
            let (text_preview, text_length) = make_preview(text);
            let has_attachments = msg
                .pointer("/envelope/attachment_refs")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());

            items.push(PendingListItem {
                message_id: msg
                    .get("message_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                delivery_id: del
                    .get("delivery_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                target: del
                    .get("target_snapshot")
                    .cloned()
                    .unwrap_or_else(|| msg["envelope"]["target"].clone()),
                target_key: del
                    .get("target_key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                delivery_policy: intent.policy_str().to_string(),
                when_idle_mode: intent.idle_mode().map(|m| m.as_str().to_string()),
                delivery_status: status,
                location: if is_remote {
                    "remote_pending"
                } else {
                    "local_queue"
                },
                editable: controllable,
                recallable: controllable,
                edit_revision: msg
                    .get("edit_revision")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
                attempt_count: del
                    .get("attempt_count")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
                created_at: del
                    .get("created_at")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                updated_at: del
                    .get("updated_at")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                expires_at: msg
                    .pointer("/envelope/expires_at")
                    .cloned()
                    .unwrap_or(Value::Null),
                reply_required: msg
                    .pointer("/envelope/reply_required")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                text_preview,
                text_length,
                has_attachments,
                relay_request_id: msg
                    .get("relay_request_id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });

            if items.len() > page_limit {
                break;
            }
        }

        let has_more = items.len() > page_limit;
        if has_more {
            items.truncate(page_limit);
        }
        let next_cursor = if has_more {
            items
                .last()
                .map(|last| encode_pending_cursor(&last.created_at, &last.delivery_id))
                .transpose()?
        } else {
            None
        };
        Ok(PendingListPage {
            items,
            next_cursor,
            has_more,
        })
    }

    /// Snapshot all currently pending (`status='prepared'` or cross-machine awaiting ack) messages
    /// from `source_key` to `target_key` created at or before `created_before_iso`.
    /// All ownership, origin, inbound, and policy filters execute in SQL WHERE BEFORE LIMIT!
    pub fn snapshot_sender_pending_for_target(
        &self,
        source_key: &str,
        target_key: &str,
        policy_filter: Option<&str>,
        created_before_iso: &str,
        max_items: usize,
    ) -> StoreResult<TargetSnapshotPage> {
        let cap = max_items.clamp(1, 256);
        let mut sql = String::from(
            "SELECT m.message_id, m.record_json, d.status
             FROM deliveries d
             JOIN messages m ON m.message_id = d.message_id
             WHERE m.source_key = ?
               AND d.target_key = ?
               AND d.created_at <= ?
               AND (
                 d.status = 'prepared'
                 OR (d.status = 'unknown'
                     AND json_extract(d.record_json, '$.evidence.evidence.awaiting_remote_delivery_ack') IN (1, 'true'))
               )",
        );
        let mut values: Vec<SqlValue> = vec![
            SqlValue::Text(source_key.to_string()),
            SqlValue::Text(target_key.to_string()),
            SqlValue::Text(created_before_iso.to_string()),
        ];
        sql_append_sender_controllable_filters(&mut sql);
        sql_append_policy_and_mode_filters(&mut sql, &mut values, policy_filter, None);
        sql.push_str(" ORDER BY d.created_at ASC, d.delivery_id ASC LIMIT ?");
        values.push(SqlValue::Integer((cap + 1) as i64));

        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values))?;
        let mut items = Vec::with_capacity(cap + 1);
        while let Some(row) = rows.next()? {
            let mid: String = row.get(0)?;
            let m_raw: String = row.get(1)?;
            let status: String = row.get(2)?;
            let Ok(msg) = serde_json::from_str::<Value>(&m_raw) else {
                continue;
            };
            if msg.get("relay_inbound").and_then(Value::as_bool) == Some(true)
                || !is_sender_controllable_origin(&msg)
            {
                continue;
            }
            let rev = msg
                .get("edit_revision")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            items.push(TargetRecallFrozenItem {
                message_id: mid,
                expected_revision: rev,
                delivery_status: status,
            });
        }
        let truncated = items.len() > cap;
        if truncated {
            items.truncate(cap);
        }
        Ok(TargetSnapshotPage { items, truncated })
    }

    /// P0-5: Inside a single `BEGIN IMMEDIATE` SQLite transaction (zero DDL, persisted in existing
    /// `reply_overdue_state` under namespaced key `plan22:target_recall:<sha256>`), atomically
    /// reserve/load or freeze the target-recall candidate list (including empty sets!) BEFORE any
    /// per-member recall runs. Survives restarts and eliminates concurrent double-scan races.
    #[allow(clippy::too_many_arguments)]
    pub fn freeze_or_load_target_recall_plan(
        &mut self,
        source_key: &str,
        control_id: &str,
        request_digest: &str,
        target_key: &str,
        policy_filter: Option<&str>,
        created_before_iso: &str,
        max_items: usize,
    ) -> StoreResult<TargetRecallFreezeResult> {
        let state_key = target_recall_state_key(source_key, control_id);
        self.transaction(|store| {
            let existing_raw: Option<String> = store
                .conn
                .prepare_cached("SELECT value FROM reply_overdue_state WHERE key = ?")?
                .query_row(params![&state_key], |row| row.get(0))
                .ok();
            if let Some(raw) = existing_raw {
                let rec: TargetRecallPlanRecord = serde_json::from_str(&raw)
                    .map_err(|_| StoreError::Conflict("control_id_conflict"))?;
                if rec.source_key != source_key || rec.request_digest != request_digest {
                    return Err(StoreError::Conflict("control_id_conflict"));
                }
                if rec.all_settled {
                    if let Some(cached) = rec.cached_result {
                        return Ok(TargetRecallFreezeResult::ReplaySettled(cached));
                    }
                }
                return Ok(TargetRecallFreezeResult::FrozenPlan {
                    plan: rec,
                    duplicate: true,
                });
            }

            let snap = store.snapshot_sender_pending_for_target(
                source_key,
                target_key,
                policy_filter,
                created_before_iso,
                max_items,
            )?;
            let plan = TargetRecallPlanRecord {
                v: 1,
                source_key: source_key.to_string(),
                control_id: control_id.to_string(),
                request_digest: request_digest.to_string(),
                target_key: target_key.to_string(),
                policy_filter: policy_filter.map(str::to_string),
                frozen_at: created_before_iso.to_string(),
                frozen_items: snap.items,
                truncated: snap.truncated,
                all_settled: false,
                cached_result: None,
            };
            let encoded = serde_json::to_string(&plan)?;
            store
                .conn
                .prepare_cached(
                    "INSERT INTO reply_overdue_state (key, value) VALUES (?, ?)",
                )?
                .execute(params![&state_key, &encoded])?;

            // Soft-bound persisted receipts by pruning ONLY the oldest settled entries (never wipe all!).
            let count: i64 = store
                .conn
                .prepare_cached("SELECT COUNT(*) FROM reply_overdue_state WHERE key LIKE 'plan22:target_recall:%'")?
                .query_row([], |row| row.get(0))
                .unwrap_or(0);
            if count > MAX_PERSISTED_TARGET_RECALL_RECORDS {
                let excess = (count - MAX_PERSISTED_TARGET_RECALL_RECORDS).clamp(1, 256);
                let _ = store.conn.execute(
                    "DELETE FROM reply_overdue_state
                     WHERE key IN (
                       SELECT key FROM reply_overdue_state
                       WHERE key LIKE 'plan22:target_recall:%'
                         AND key != ?
                         AND json_extract(value, '$.all_settled') IN (1, 'true')
                       ORDER BY json_extract(value, '$.frozen_at') ASC
                       LIMIT ?
                     )",
                    params![&state_key, excess],
                );
            }

            Ok(TargetRecallFreezeResult::FrozenPlan {
                plan,
                duplicate: false,
            })
        })
    }

    /// Persist the final (or updated) target-recall outcome for an already-frozen `control_id`.
    pub fn save_target_recall_plan_result(
        &mut self,
        source_key: &str,
        control_id: &str,
        request_digest: &str,
        result_json: &Value,
        all_settled: bool,
    ) -> StoreResult<()> {
        let state_key = target_recall_state_key(source_key, control_id);
        self.transaction(|store| {
            let Some(raw) = store
                .conn
                .prepare_cached("SELECT value FROM reply_overdue_state WHERE key = ?")?
                .query_row(params![&state_key], |row| row.get::<_, String>(0))
                .ok()
            else {
                return Ok(());
            };
            let Ok(mut rec) = serde_json::from_str::<TargetRecallPlanRecord>(&raw) else {
                return Ok(());
            };
            if rec.source_key != source_key || rec.request_digest != request_digest {
                return Ok(());
            }
            rec.all_settled = all_settled;
            rec.cached_result = Some(result_json.clone());
            let encoded = serde_json::to_string(&rec)?;
            store
                .conn
                .prepare_cached("UPDATE reply_overdue_state SET value = ? WHERE key = ?")?
                .execute(params![&encoded, &state_key])?;
            Ok(())
        })
    }

    /// P2-5: Detect whether a caller mistakenly passed an outer Codex pack `wire_message_id`
    /// (which is a synthetic UUID) instead of an individual member's `message_id`.
    pub fn find_pack_wire_message_member_count(&self, wire_mid: &str) -> StoreResult<Option<usize>> {
        if wire_mid.is_empty() || wire_mid.len() > 128 {
            return Ok(None);
        }
        let count: i64 = self
            .conn
            .prepare_cached(
                "SELECT COUNT(*) FROM deliveries
                 WHERE json_extract(record_json, '$.cc_dispatch_v1.is_pack') IN (1, 'true')
                   AND json_extract(record_json, '$.cc_dispatch_v1.wire_message_id') = ?",
            )?
            .query_row(params![wire_mid], |row| row.get(0))
            .unwrap_or(0);
        if count > 0 {
            Ok(Some(count as usize))
        } else {
            Ok(None)
        }
    }

    /// Atomically edit a locally `prepared` message (text, delivery_policy/when_idle_mode, expires_at).
    /// Creation `payload_hash` is preserved verbatim; only `envelope`, `edit_revision`,
    /// `current_payload_hash`, and `updated_at` change.
    ///
    /// Security & consistency invariants (Plan 22 dual-audit hardened):
    /// - `control_id` idempotent replay check runs BEFORE time-dependent `expires_at` / policy
    ///   revalidation so replaying a past successful edit never spuriously fails after its expiry!
    /// - All `delivery_policy + when_idle_mode + expires_at` combinations are validated inside the
    ///   SQLite write transaction against the LIVE row (eliminating concurrent no-CAS interleaving).
    /// - If the target row is already expired, the `expired` transition COMMITS cleanly before
    ///   returning `StoreError::Conflict("invalid_state")`.
    pub fn edit_prepared_message(
        &mut self,
        req: &PendingEditRequest,
    ) -> StoreResult<PendingEditOutcome> {
        if let Some(ref txt) = req.new_text {
            if txt.is_empty() || txt.len() > MAX_TEXT {
                return Err(StoreError::Invalid("text"));
            }
        }
        let now_str = now_iso();
        enum EditTxResult {
            Completed(PendingEditOutcome),
            ExpiredCommitted,
        }
        let tx_res = self.transaction(|store| {
            let mut msg = store
                .get_message(&req.message_id)?
                .ok_or(StoreError::Invalid("message_not_found"))?;
            if msg["source_key"].as_str() != Some(req.actor_source_key.as_str()) {
                return Err(StoreError::Conflict("forbidden"));
            }
            let is_inbound = msg.get("relay_inbound").and_then(Value::as_bool) == Some(true);
            if is_inbound && !req.allow_relay_inbound_control {
                return Err(StoreError::Conflict("forbidden"));
            }
            if !is_sender_controllable_origin(&msg) {
                return Err(StoreError::Conflict("forbidden"));
            }

            // 1) Idempotent control_id replay check BEFORE revision/status/time-dependent checks!
            if let Some(ref cid) = req.control_id {
                if let Some(prev) =
                    find_control_receipt_in_tx(&store.conn, &req.message_id, &req.actor_source_key, cid)?
                {
                    if prev.get("request_digest").and_then(Value::as_str)
                        != Some(req.request_digest.as_str())
                    {
                        return Err(StoreError::Conflict("control_id_conflict"));
                    }
                    let outcome: PendingEditOutcome =
                        serde_json::from_value(prev["outcome"].clone())
                            .map_err(|_| StoreError::Conflict("control_id_conflict"))?;
                    return Ok(EditTxResult::Completed(PendingEditOutcome {
                        duplicate: true,
                        ..outcome
                    }));
                }
            }

            let del = store
                .get_delivery_for_message(&req.message_id)?
                .ok_or(StoreError::Conflict("delivery_mismatch"))?;
            let did = del
                .get("delivery_id")
                .and_then(Value::as_str)
                .ok_or(StoreError::Conflict("delivery_mismatch"))?
                .to_string();
            let status = del.get("status").and_then(Value::as_str).unwrap_or("unknown");
            if status != "prepared" {
                return Err(StoreError::Conflict(if status == "dispatching" {
                    "delivery_in_flight"
                } else {
                    "invalid_state"
                }));
            }

            // Reject if relay_dispatch already left `prepared` phase.
            if let Some(req_id) = msg.get("relay_request_id").and_then(Value::as_str) {
                if let Some(disp) = store.read_relay_dispatch(req_id)? {
                    if disp.get("phase").and_then(Value::as_str) != Some("prepared") {
                        return Err(StoreError::Conflict("delivery_in_flight"));
                    }
                }
            }

            // 2) Check expiry inside transaction and COMMIT the expired state cleanly (P1-13).
            if let Some(exp_str) = msg.pointer("/envelope/expires_at").and_then(Value::as_str) {
                if let Ok(exp_dt) = DateTime::parse_from_rfc3339(exp_str) {
                    if exp_dt.to_utc() <= req.now {
                        let prev_attempt =
                            del.get("attempt_count").and_then(Value::as_i64).unwrap_or(0);
                        let exp_patch = json!({
                            "status": "expired",
                            "updated_at": now_str,
                            "error": { "code": "expired", "message": "消息已超过有效期" }
                        });
                        let _ = store.commit_delivery_transition(
                            &did,
                            "prepared",
                            prev_attempt,
                            &exp_patch,
                            Some("expired"),
                        )?;
                        return Ok(EditTxResult::ExpiredCommitted);
                    }
                }
            }

            let current_rev = msg
                .get("edit_revision")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if let Some(exp_rev) = req.expected_revision {
                if exp_rev != current_rev {
                    return Err(StoreError::Conflict("revision_conflict"));
                }
            }

            let old_intent = intent_from_envelope(&msg["envelope"]);
            let old_hash = compute_effective_envelope_hash(&msg);

            // 3) Re-validate policy + when_idle_mode + expires_at strictly against LIVE `msg` (P1-11).
            let target_policy: &str = match req.raw_policy.as_deref() {
                Some("next_model_boundary") => "next_model_boundary",
                Some("when_idle") => "when_idle",
                Some(_) => return Err(StoreError::Invalid("delivery_policy")),
                None => old_intent.policy_str(),
            };
            let target_intent = if target_policy == "next_model_boundary" {
                if req.raw_when_idle_mode.is_some() {
                    return Err(StoreError::Invalid("when_idle_mode"));
                }
                DeliveryIntent::NextModelBoundary
            } else {
                let resolved_mode = match req.raw_when_idle_mode.as_deref() {
                    Some("together") => IdleMode::Together,
                    Some("sequential") => IdleMode::Sequential,
                    Some(_) => return Err(StoreError::Invalid("when_idle_mode")),
                    None => {
                        // P2-5: keep existing mode when staying on `when_idle`; only default to
                        // `together` when transitioning into `when_idle` from `next_model_boundary`.
                        old_intent.idle_mode().unwrap_or(IdleMode::Together)
                    }
                };
                DeliveryIntent::WhenIdle(resolved_mode)
            };

            let orig_kind = msg
                .pointer("/envelope/origin/kind")
                .and_then(Value::as_str)
                .unwrap_or("agent_message")
                .to_string();
            let allow_null_exp = target_intent.is_when_idle() || orig_kind == "external_event";
            let expiry_patch = match &req.raw_expires_at {
                ExpiryInputPatch::Omitted => ExpiryPatch::Keep,
                ExpiryInputPatch::ClearToNever => {
                    if !allow_null_exp {
                        return Err(StoreError::Invalid("expires_at"));
                    }
                    ExpiryPatch::ClearToNever
                }
                ExpiryInputPatch::RawTimestamp(raw_ts) => parse_expiry_input(
                    Some(&json!(raw_ts)),
                    target_intent,
                    &orig_kind,
                    req.now,
                    true,
                )
                .map_err(|_| StoreError::Invalid("expires_at"))?,
            };

            // 4) Protect inbound cross-machine attachment suffix from corruption during text edits.
            if let Some(ref new_txt) = req.new_text {
                if is_inbound {
                    let existing_txt = msg
                        .pointer("/envelope/text")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if let Some(suffix) = msg
                        .get("relay_attachment_suffix")
                        .and_then(Value::as_str)
                    {
                        let combined = format!("{new_txt}{suffix}");
                        if combined.len() > MAX_TEXT {
                            return Err(StoreError::Invalid("text"));
                        }
                        msg["envelope"]["text"] = json!(combined);
                    } else if existing_txt.contains("\n\n【跨机附件（已安全落盘）】") {
                        return Err(StoreError::Conflict("invalid_state"));
                    } else {
                        msg["envelope"]["text"] = json!(new_txt);
                    }
                } else {
                    msg["envelope"]["text"] = json!(new_txt);
                }
            }

            msg["envelope"]["delivery_policy"] = json!(target_intent.policy_str());
            if let Some(env_obj) = msg.get_mut("envelope").and_then(Value::as_object_mut) {
                match target_intent.idle_mode() {
                    Some(mode) => {
                        env_obj.insert("when_idle_mode".to_string(), json!(mode.as_str()));
                    }
                    None => {
                        env_obj.remove("when_idle_mode");
                    }
                }
            }
            match &expiry_patch {
                ExpiryPatch::Keep => {}
                ExpiryPatch::ClearToNever => {
                    msg["envelope"]["expires_at"] = Value::Null;
                }
                ExpiryPatch::SetTimestamp(ts) => {
                    msg["envelope"]["expires_at"] = json!(ts);
                }
            }

            // Re-validate final invariant: next_model_boundary cannot keep null expires_at.
            let new_intent = intent_from_envelope(&msg["envelope"]);
            if !new_intent.is_when_idle()
                && orig_kind != "external_event"
                && msg.pointer("/envelope/expires_at").is_some_and(Value::is_null)
            {
                return Err(StoreError::Invalid("expires_at"));
            }

            let new_hash = compute_effective_envelope_hash(&msg);
            let changed = new_hash != old_hash;
            let next_rev = if changed { current_rev + 1 } else { current_rev };
            let promoted_to_boundary =
                old_intent.is_when_idle() && !new_intent.is_when_idle();

            if changed {
                if let Some(obj) = msg.as_object_mut() {
                    obj.insert("edit_revision".to_string(), json!(next_rev));
                    obj.insert("current_payload_hash".to_string(), json!(new_hash));
                    obj.insert("updated_at".to_string(), json!(now_str));
                }
                validate_message(&msg)?;
                store
                    .conn
                    .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                    .execute(params![serde_json::to_string(&msg)?, &req.message_id])?;

                // Keep reply audit honest if this pending message was an `in_reply_to` reply.
                if req.new_text.is_some() {
                    if let Some(reply_to) = msg
                        .pointer("/envelope/in_reply_to")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        let _ = store.append_event_at(
                            reply_to,
                            "reply_updated",
                            &json!({
                                "message_id": req.message_id,
                                "delivery_id": did,
                                "edit_revision": next_rev,
                            }),
                            &now_str,
                        );
                    }
                }

                store.append_event_at(
                    &req.message_id,
                    "pending_edited",
                    &json!({
                        "delivery_id": did,
                        "edit_revision": next_rev,
                        "delivery_policy": new_intent.policy_str(),
                        "when_idle_mode": new_intent.idle_mode().map(IdleMode::as_str),
                        "promoted_to_boundary": promoted_to_boundary,
                    }),
                    &now_str,
                )?;
            }

            let full_txt = msg
                .pointer("/envelope/text")
                .and_then(Value::as_str)
                .unwrap_or("");
            let editable_txt = if is_inbound {
                if let Some(suffix) = msg.get("relay_attachment_suffix").and_then(Value::as_str) {
                    full_txt.strip_suffix(suffix).unwrap_or(full_txt).to_string()
                } else {
                    full_txt.to_string()
                }
            } else {
                full_txt.to_string()
            };
            let text_length = full_txt.chars().count();
            let outcome = PendingEditOutcome {
                message_id: req.message_id.clone(),
                delivery_id: did,
                changed,
                duplicate: false,
                edit_revision: next_rev,
                delivery_policy: new_intent.policy_str().to_string(),
                when_idle_mode: new_intent.idle_mode().map(|m| m.as_str().to_string()),
                expires_at: msg
                    .pointer("/envelope/expires_at")
                    .cloned()
                    .unwrap_or(Value::Null),
                promoted_to_boundary,
                text_length,
                effective_editable_text: Some(editable_txt),
            };

            if let Some(ref cid) = req.control_id {
                store.append_event_at(
                    &req.message_id,
                    CONTROL_RECEIPT_EVENT_KIND,
                    &json!({
                        "control_id": cid,
                        "action": "edit",
                        "actor_source_key": req.actor_source_key,
                        "request_digest": req.request_digest,
                        "outcome": serde_json::to_value(&outcome)?,
                    }),
                    &now_str,
                )?;
            }
            Ok(EditTxResult::Completed(outcome))
        })?;
        match tx_res {
            EditTxResult::Completed(o) => Ok(o),
            EditTxResult::ExpiredCommitted => Err(StoreError::Conflict("invalid_state")),
        }
    }

    /// Atomically recall a locally `prepared` message into `failed_before_send / message_recalled`.
    pub fn recall_prepared_message(
        &mut self,
        req: &PendingRecallRequest,
    ) -> StoreResult<PendingRecallOutcome> {
        let now_str = now_iso();
        self.transaction(|store| {
            let mut msg = store
                .get_message(&req.message_id)?
                .ok_or(StoreError::Invalid("message_not_found"))?;
            if msg["source_key"].as_str() != Some(req.actor_source_key.as_str()) {
                return Err(StoreError::Conflict("forbidden"));
            }
            let is_inbound = msg.get("relay_inbound").and_then(Value::as_bool) == Some(true);
            if is_inbound && !req.allow_relay_inbound_control {
                return Err(StoreError::Conflict("forbidden"));
            }
            if !is_sender_controllable_origin(&msg) {
                return Err(StoreError::Conflict("forbidden"));
            }

            // Idempotent control_id replay check first.
            if let Some(ref cid) = req.control_id {
                if let Some(prev) =
                    find_control_receipt_in_tx(&store.conn, &req.message_id, &req.actor_source_key, cid)?
                {
                    if prev.get("request_digest").and_then(Value::as_str)
                        != Some(req.request_digest.as_str())
                    {
                        return Err(StoreError::Conflict("control_id_conflict"));
                    }
                    let outcome: PendingRecallOutcome =
                        serde_json::from_value(prev["outcome"].clone())
                            .map_err(|_| StoreError::Conflict("control_id_conflict"))?;
                    return Ok(PendingRecallOutcome {
                        duplicate: true,
                        ..outcome
                    });
                }
            }

            let del = store
                .get_delivery_for_message(&req.message_id)?
                .ok_or(StoreError::Conflict("delivery_mismatch"))?;
            let did = del
                .get("delivery_id")
                .and_then(Value::as_str)
                .ok_or(StoreError::Conflict("delivery_mismatch"))?
                .to_string();
            let status = del.get("status").and_then(Value::as_str).unwrap_or("unknown");
            let current_rev = msg
                .get("edit_revision")
                .and_then(Value::as_i64)
                .unwrap_or(0);

            // Idempotent repeat recall on an already-recalled message (when no conflicting rev)
            if status == "failed_before_send"
                && del.pointer("/error/code").and_then(Value::as_str) == Some("message_recalled")
            {
                if let Some(exp_rev) = req.expected_revision {
                    if exp_rev != current_rev {
                        return Err(StoreError::Conflict("revision_conflict"));
                    }
                }
                let outcome = PendingRecallOutcome {
                    message_id: req.message_id.clone(),
                    delivery_id: did,
                    status: "failed_before_send".to_string(),
                    already_recalled: true,
                    duplicate: false,
                    edit_revision: current_rev,
                    attachment_cleanup_retained_group: Vec::new(),
                };
                if let Some(ref cid) = req.control_id {
                    store.append_event_at(
                        &req.message_id,
                        CONTROL_RECEIPT_EVENT_KIND,
                        &json!({
                            "control_id": cid,
                            "action": "recall",
                            "actor_source_key": req.actor_source_key,
                            "request_digest": req.request_digest,
                            "outcome": serde_json::to_value(&outcome)?,
                        }),
                        &now_str,
                    )?;
                }
                return Ok(outcome);
            }

            if status != "prepared" {
                return Err(StoreError::Conflict(if status == "dispatching" {
                    "delivery_in_flight"
                } else {
                    "invalid_state"
                }));
            }
            if let Some(req_id) = msg.get("relay_request_id").and_then(Value::as_str) {
                if let Some(disp) = store.read_relay_dispatch(req_id)? {
                    if disp.get("phase").and_then(Value::as_str) != Some("prepared") {
                        return Err(StoreError::Conflict("delivery_in_flight"));
                    }
                }
            }
            if let Some(exp_rev) = req.expected_revision {
                if exp_rev != current_rev {
                    return Err(StoreError::Conflict("revision_conflict"));
                }
            }

            let prev_attempt = del.get("attempt_count").and_then(Value::as_i64).unwrap_or(0);
            let next_rev = current_rev + 1;
            let patch = recalled_delivery_patch(
                &now_str,
                req.reason.as_deref(),
                req.is_remote_host_stage,
                del.get("evidence"),
            );
            let Some(_) = store.commit_delivery_transition_with_event(
                &did,
                "prepared",
                prev_attempt,
                &patch,
                Some("failed_before_send"),
                true,
            )?
            else {
                return Err(StoreError::Conflict("delivery_in_flight"));
            };

            // Advance edit_revision & record recall timestamp on message row (payload_hash untouched).
            msg = store
                .get_message(&req.message_id)?
                .ok_or(StoreError::Conflict("message_not_found"))?;
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("edit_revision".to_string(), json!(next_rev));
                obj.insert("updated_at".to_string(), json!(now_str));
                obj.insert("recalled_at".to_string(), json!(now_str));
            }
            validate_message(&msg)?;
            store
                .conn
                .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                .execute(params![serde_json::to_string(&msg)?, &req.message_id])?;

            if let Some(reply_to) = msg
                .pointer("/envelope/in_reply_to")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let _ = store.append_event_at(
                    reply_to,
                    "reply_recalled",
                    &json!({
                        "message_id": req.message_id,
                        "delivery_id": did,
                        "edit_revision": next_rev,
                    }),
                    &now_str,
                );
            }

            let retained_group = settle_group_attachment_retention_on_recall_in_tx(
                store,
                &msg,
                &req.message_id,
                &now_str,
            )?;

            let outcome = PendingRecallOutcome {
                message_id: req.message_id.clone(),
                delivery_id: did,
                status: "failed_before_send".to_string(),
                already_recalled: false,
                duplicate: false,
                edit_revision: next_rev,
                attachment_cleanup_retained_group: retained_group,
            };

            if let Some(ref cid) = req.control_id {
                store.append_event_at(
                    &req.message_id,
                    CONTROL_RECEIPT_EVENT_KIND,
                    &json!({
                        "control_id": cid,
                        "action": "recall",
                        "actor_source_key": req.actor_source_key,
                        "request_digest": req.request_digest,
                        "outcome": serde_json::to_value(&outcome)?,
                    }),
                    &now_str,
                )?;
            }
            Ok(outcome)
        })
    }

    /// P1-H: Apply confirmed FULL authoritative remote snapshot monotonically onto the origin
    /// machine's message mirror. Applying the full canonical snapshot prevents out-of-order
    /// partial deltas (e.g. r2 arriving before r1) from dropping earlier text/policy changes!
    /// Never downgrades an already `accepted` or `message_recalled` row.
    pub fn apply_remote_control_mirror_edit(
        &mut self,
        message_id: &str,
        snapshot: &RemoteEditSnapshot,
    ) -> StoreResult<Option<Value>> {
        let now_str = now_iso();
        self.transaction(|store| {
            let Some(mut msg) = store.get_message(message_id)? else {
                return Ok(None);
            };
            let del = store.get_delivery_for_message(message_id)?;
            let cur_status = del
                .as_ref()
                .and_then(|d| d.get("status").and_then(Value::as_str))
                .unwrap_or("");
            let cur_err = del
                .as_ref()
                .and_then(|d| d.pointer("/error/code").and_then(Value::as_str));
            if cur_status == "accepted"
                || (cur_status == "failed_before_send" && cur_err == Some("message_recalled"))
            {
                return Ok(Some(msg));
            }
            let cur_rev = msg.get("edit_revision").and_then(Value::as_i64).unwrap_or(0);
            if snapshot.edit_revision < cur_rev {
                return Ok(Some(msg));
            }
            if !snapshot.text_omitted {
                if let Some(ref t) = snapshot.text {
                    msg["envelope"]["text"] = json!(t);
                }
            }
            msg["envelope"]["delivery_policy"] = json!(snapshot.delivery_policy);
            if let Some(env_obj) = msg.get_mut("envelope").and_then(Value::as_object_mut) {
                match snapshot.when_idle_mode.as_deref() {
                    Some(m) if snapshot.delivery_policy == "when_idle" => {
                        env_obj.insert("when_idle_mode".to_string(), json!(m));
                    }
                    _ => {
                        env_obj.remove("when_idle_mode");
                    }
                }
            }
            msg["envelope"]["expires_at"] = snapshot.expires_at.clone();
            let new_hash = compute_effective_envelope_hash(&msg);
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("edit_revision".to_string(), json!(snapshot.edit_revision));
                obj.insert("current_payload_hash".to_string(), json!(new_hash));
                obj.insert("updated_at".to_string(), json!(now_str));
            }
            validate_message(&msg)?;
            store
                .conn
                .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                .execute(params![serde_json::to_string(&msg)?, message_id])?;
            store.append_event_at(
                message_id,
                "pending_edited",
                &json!({
                    "remote_confirmed": true,
                    "edit_revision": snapshot.edit_revision,
                    "delivery_policy": snapshot.delivery_policy,
                    "when_idle_mode": snapshot.when_idle_mode,
                }),
                &now_str,
            )?;
            Ok(Some(msg))
        })
    }

    /// Apply confirmed remote recall monotonically onto the origin machine (`unknown -> failed_before_send`),
    /// settling attachment retention, persisting optional sender `control_id` receipt so retries after
    /// partial timeout replay idempotently instead of hitting `revision_conflict`, and never overriding
    /// an already `accepted` row.
    pub fn apply_remote_control_mirror_recall(
        &mut self,
        message_id: &str,
        authoritative_rev: i64,
        reason: Option<&str>,
        control_receipt: Option<(&str, &str, &str, bool)>,
    ) -> StoreResult<Option<Value>> {
        let now_str = now_iso();
        self.transaction(|store| {
            if store.get_message(message_id)?.is_none() {
                return Ok(None);
            }
            let Some(mut del) = store.get_delivery_for_message(message_id)? else {
                return Ok(None);
            };
            let cur_status = del.get("status").and_then(Value::as_str).unwrap_or("");
            if cur_status == "accepted" {
                return Err(StoreError::Conflict("invalid_state"));
            }
            let did = del
                .get("delivery_id")
                .and_then(Value::as_str)
                .ok_or(StoreError::Conflict("delivery_mismatch"))?
                .to_string();
            let prev_attempt = del.get("attempt_count").and_then(Value::as_i64).unwrap_or(0);
            if cur_status != "failed_before_send" {
                let patch = recalled_delivery_patch(
                    &now_str,
                    reason,
                    true,
                    del.get("evidence"),
                );
                // Transition from `unknown` (or `prepared`) to terminal `failed_before_send`.
                if let Some(updated) = store.commit_delivery_transition_with_event(
                    &did,
                    cur_status,
                    prev_attempt,
                    &patch,
                    Some("failed_before_send"),
                    true,
                )? {
                    del = updated;
                } else {
                    return Err(StoreError::Conflict("invalid_state"));
                }
            }
            validate_delivery(&del)?;
            let mut msg = store
                .get_message(message_id)?
                .ok_or(StoreError::Conflict("message_not_found"))?;
            let cur_rev = msg.get("edit_revision").and_then(Value::as_i64).unwrap_or(0);
            let final_rev = cur_rev.max(authoritative_rev);
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("edit_revision".to_string(), json!(final_rev));
                obj.insert("updated_at".to_string(), json!(now_str));
                obj.insert("recalled_at".to_string(), json!(now_str));
            }
            validate_message(&msg)?;
            store
                .conn
                .prepare_cached("UPDATE messages SET record_json = ? WHERE message_id = ?")?
                .execute(params![serde_json::to_string(&msg)?, message_id])?;
            let retained_group = settle_group_attachment_retention_on_recall_in_tx(
                store,
                &msg,
                message_id,
                &now_str,
            )?;
            if let Some((cid, actor_source_key, request_digest, already_recalled)) = control_receipt {
                if find_control_receipt_in_tx(&store.conn, message_id, actor_source_key, cid)?
                    .is_none()
                {
                    let outcome = PendingRecallOutcome {
                        message_id: message_id.to_string(),
                        delivery_id: did.clone(),
                        status: "failed_before_send".to_string(),
                        already_recalled,
                        duplicate: false,
                        edit_revision: final_rev,
                        attachment_cleanup_retained_group: retained_group,
                    };
                    store.append_event_at(
                        message_id,
                        CONTROL_RECEIPT_EVENT_KIND,
                        &json!({
                            "control_id": cid,
                            "action": "recall",
                            "actor_source_key": actor_source_key,
                            "request_digest": request_digest,
                            "outcome": serde_json::to_value(&outcome)?,
                        }),
                        &now_str,
                    )?;
                }
            }
            Ok(Some(del))
        })
    }
}
