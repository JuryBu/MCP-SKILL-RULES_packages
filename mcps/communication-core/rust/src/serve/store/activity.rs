use rusqlite::{params, params_from_iter, types::Value as SqlValue, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{
    integer, iso_at, limit, normalized_iso, parsed_millis, text, CoreStore, StoreError,
    StoreIdentity, StoreResult, MAX_DIRECTORY_KEY, MAX_PAGE_SIZE, MAX_TEXT,
};

const ACTIVITY_FIELDS: &str = "
  d.created_at, d.status AS delivery_status,
  json_extract(m.record_json, '$.processing') AS processing,
  json_type(m.record_json, '$.envelope.reply_required') = 'true' AS reply_required,
  COALESCE(
    (SELECT created_at FROM message_events WHERE message_id = m.message_id AND kind = 'delivery'
      AND json_extract(data_json, '$.status') = 'accepted' ORDER BY sequence LIMIT 1),
    CASE WHEN d.status = 'accepted' THEN json_extract(d.record_json, '$.updated_at') END
  ) AS accepted_at,
  (SELECT created_at FROM message_events WHERE message_id = m.message_id AND kind = 'processing'
    ORDER BY sequence DESC LIMIT 1) AS last_ack_at,
  (SELECT created_at FROM message_events WHERE message_id = m.message_id AND kind = 'processing'
    AND json_extract(data_json, '$.processing') = 'done' ORDER BY sequence DESC LIMIT 1) AS done_at,
  (SELECT created_at FROM message_events WHERE message_id = m.message_id AND kind = 'reply'
    ORDER BY sequence DESC LIMIT 1) AS last_reply_at";

const AGENT_RECORDS: &str = "
  json_extract(m.record_json, '$.envelope.origin.kind') = 'agent_message'
  AND COALESCE(json_extract(m.record_json, '$.principal_id'), '') NOT GLOB 'system:*'
  AND CASE WHEN json_valid(m.source_key) THEN json_extract(m.source_key, '$[1]') IN ('antigravity', 'codex', 'windsurf') ELSE 0 END
  AND CASE WHEN json_valid(d.target_key) THEN json_extract(d.target_key, '$[1]') IN ('antigravity', 'codex', 'windsurf') ELSE 0 END
  AND m.source_key <> d.target_key";

#[derive(Debug, Clone, Copy)]
pub enum ActivityScope<'input> {
    Conversation(&'input str),
    Host {
        machine_id: &'input str,
        host: &'input str,
        surface: &'input str,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct ActivityWindow {
    pub now_ms: i64,
    pub window_ms: i64,
    pub stall_threshold_ms: i64,
    pub done_grace_ms: i64,
}

impl ActivityWindow {
    pub fn at(now_ms: i64) -> Self {
        Self {
            now_ms,
            window_ms: 86_400_000,
            stall_threshold_ms: 600_000,
            done_grace_ms: 60_000,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsumptionActivity {
    pub last_ack_at: Option<String>,
    pub last_reply_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub pending_reply_required_count: usize,
    pub stalled_reply_required_count: usize,
    pub done_without_reply_count: usize,
    pub unprocessed_accepted_count: usize,
    pub oldest_unanswered_age_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
pub struct ReplyRequiredQuery<'input> {
    pub since_iso: &'input str,
    pub page_size: usize,
    pub local_machine_id: Option<&'input str>,
    pub message_id: Option<&'input str>,
    pub accepted_before: Option<&'input str>,
    pub done_before: Option<&'input str>,
    pub after: Option<(&'input str, &'input str)>,
}

impl<'input> ReplyRequiredQuery<'input> {
    pub fn since(since_iso: &'input str) -> Self {
        Self {
            since_iso,
            page_size: 100,
            local_machine_id: None,
            message_id: None,
            accepted_before: None,
            done_before: None,
            after: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyRequiredCandidate {
    pub message_id: String,
    pub source: StoreIdentity,
    pub target: StoreIdentity,
    pub principal_id: Option<String>,
    pub created_at: String,
    pub delivery_status: String,
    pub processing: String,
    pub accepted_at: Option<String>,
    pub done_at: Option<String>,
    pub origin_kind: String,
    pub reply_count: usize,
}

pub struct ReplyOverdueStore<'core> {
    core: &'core CoreStore,
}

impl CoreStore {
    pub fn open_reply_overdue_store(&self) -> ReplyOverdueStore<'_> {
        ReplyOverdueStore { core: self }
    }

    pub fn has_reply_event(&self, message_id: &str) -> StoreResult<bool> {
        text(message_id, "message_id", MAX_TEXT)?;
        Ok(self.conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM message_events WHERE message_id = ? AND kind = 'reply')",
        )?.query_row([message_id], |row| row.get(0))?)
    }

    pub fn summarize_consumption_activity(
        &self,
        scope: ActivityScope<'_>,
        window: ActivityWindow,
    ) -> StoreResult<ConsumptionActivity> {
        integer(window.now_ms, "now_ms", 0)?;
        integer(window.window_ms, "window_ms", 1)?;
        integer(window.stall_threshold_ms, "stall_threshold_ms", 1)?;
        integer(window.done_grace_ms, "done_grace_ms", 1)?;
        let lower = iso_at(window.now_ms - window.window_ms)?;
        let upper = iso_at(window.now_ms)?;
        let (scope_clause, mut values) = match scope {
            ActivityScope::Conversation(key) => {
                text(key, "target_key", MAX_DIRECTORY_KEY)?;
                ("d.target_key = ?", vec![SqlValue::Text(key.into())])
            }
            ActivityScope::Host {
                machine_id,
                host,
                surface,
            } => {
                let mut prefix = serde_json::to_string(&[machine_id, host, surface])?;
                prefix.pop();
                (
                    "d.target_key >= ? AND d.target_key < ?",
                    vec![
                        SqlValue::Text(format!("{prefix},")),
                        SqlValue::Text(format!("{prefix}-")),
                    ],
                )
            }
        };
        values.extend([SqlValue::Text(lower.clone()), SqlValue::Text(upper.clone())]);
        let query = format!(
            "SELECT {ACTIVITY_FIELDS} FROM deliveries d JOIN messages m ON m.message_id = d.message_id
             WHERE {scope_clause} AND d.created_at BETWEEN ? AND ? AND {AGENT_RECORDS}",
        );
        let mut statement = self.conn.prepare_cached(&query)?;
        let mut rows = statement.query(params_from_iter(values))?;
        let mut result = ConsumptionActivity::default();
        while let Some(row) = rows.next()? {
            let status: String = row.get("delivery_status")?;
            let processing: Option<String> = row.get("processing")?;
            let reply_required: Option<bool> = row.get("reply_required")?;
            let accepted_at: Option<String> = row.get("accepted_at")?;
            let last_ack: Option<String> = row.get("last_ack_at")?;
            let done_at: Option<String> = row.get("done_at")?;
            let last_reply: Option<String> = row.get("last_reply_at")?;
            record_latest(&mut result.last_ack_at, last_ack.as_deref(), &lower, &upper);
            record_latest(
                &mut result.last_reply_at,
                last_reply.as_deref(),
                &lower,
                &upper,
            );
            for timestamp in [
                accepted_at.as_deref(),
                last_ack.as_deref(),
                last_reply.as_deref(),
            ] {
                record_latest(&mut result.last_activity_at, timestamp, &lower, &upper);
            }
            if status != "accepted" || reply_required != Some(true) || last_reply.is_some() {
                continue;
            }
            let age = accepted_at
                .as_deref()
                .and_then(parsed_millis)
                .map(|at| window.now_ms.saturating_sub(at));
            let stalled = age.is_some_and(|age| age >= window.stall_threshold_ms);
            match processing.as_deref() {
                Some("done") => {
                    let past_grace = done_at
                        .as_deref()
                        .and_then(parsed_millis)
                        .is_some_and(|at| window.now_ms.saturating_sub(at) >= window.done_grace_ms);
                    if !past_grace {
                        continue;
                    }
                    result.done_without_reply_count += 1;
                }
                Some("pending" | "processing") => {
                    result.pending_reply_required_count += 1;
                    if stalled {
                        result.stalled_reply_required_count += 1;
                        if processing.as_deref() == Some("pending") {
                            result.unprocessed_accepted_count += 1;
                        }
                    }
                }
                _ => continue,
            }
            if let Some(age) = age.filter(|age| *age >= 0) {
                result.oldest_unanswered_age_ms = result.oldest_unanswered_age_ms.max(Some(age));
            }
        }
        Ok(result)
    }

    pub fn list_reply_required_candidates(
        &self,
        filter: ReplyRequiredQuery<'_>,
    ) -> StoreResult<Vec<ReplyRequiredCandidate>> {
        let mut parameters = vec![SqlValue::Text(normalized_iso(filter.since_iso)?)];
        let mut extra = String::new();
        if let Some(machine_id) = filter.local_machine_id {
            text(machine_id, "machine_id", MAX_TEXT)?;
            extra.push_str(" AND json_extract(m.record_json, '$.envelope.caller.machine_id') = ?");
            parameters.push(SqlValue::Text(machine_id.into()));
        }
        if let Some(id) = filter.message_id {
            text(id, "message_id", MAX_TEXT)?;
            extra.push_str(" AND d.message_id = ?");
            parameters.push(SqlValue::Text(id.into()));
        }
        if let Some((after_time, after_id)) = filter.after {
            text(after_id, "message_id", MAX_TEXT)?;
            extra.push_str(" AND (d.created_at, d.message_id) > (?, ?)");
            parameters.push(SqlValue::Text(normalized_iso(after_time)?));
            parameters.push(SqlValue::Text(after_id.into()));
        }
        let mut due = "";
        if let Some(accepted_before) = filter.accepted_before {
            let done_before = filter
                .done_before
                .ok_or(StoreError::Invalid("done_before"))?;
            due = " AND ((candidate.processing = 'done' AND candidate.done_at <= ?)
                         OR (candidate.processing <> 'done' AND candidate.accepted_at <= ?))";
            parameters.push(SqlValue::Text(normalized_iso(done_before)?));
            parameters.push(SqlValue::Text(normalized_iso(accepted_before)?));
        }
        parameters.push(SqlValue::Integer(limit(filter.page_size, MAX_PAGE_SIZE)?));
        let query = format!(
            "WITH candidate AS (
              SELECT d.message_id, m.source_key, d.target_key,
                json_extract(m.record_json, '$.principal_id') AS principal_id, {ACTIVITY_FIELDS}
              FROM deliveries d JOIN messages m ON m.message_id = d.message_id
              WHERE d.created_at >= ? AND d.status = 'accepted' AND {AGENT_RECORDS} {extra}
                AND json_type(m.record_json, '$.envelope.reply_required') = 'true'
                AND json_extract(m.record_json, '$.processing') IN ('pending', 'processing', 'done')
                AND NOT EXISTS (SELECT 1 FROM message_events WHERE message_id = m.message_id AND kind = 'reply'))
             SELECT * FROM candidate
             WHERE NOT EXISTS (SELECT 1 FROM reply_overdue_alerts a WHERE a.message_id = candidate.message_id
               AND a.alert_kind = CASE candidate.processing WHEN 'done' THEN 'done_without_reply' ELSE 'unanswered_timeout' END)
               {due}
             ORDER BY created_at, message_id LIMIT ?",
        );
        let mut statement = self.conn.prepare(&query)?;
        let mut rows = statement.query(params_from_iter(parameters))?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let source: String = row.get("source_key")?;
            let target: String = row.get("target_key")?;
            result.push(ReplyRequiredCandidate {
                message_id: row.get("message_id")?,
                source: StoreIdentity::from_key(&source)?,
                target: StoreIdentity::from_key(&target)?,
                principal_id: row.get("principal_id")?,
                created_at: row.get("created_at")?,
                delivery_status: row.get("delivery_status")?,
                processing: row.get("processing")?,
                accepted_at: row.get("accepted_at")?,
                done_at: row.get("done_at")?,
                origin_kind: "agent_message".into(),
                reply_count: 0,
            });
        }
        Ok(result)
    }
}

impl ReplyOverdueStore<'_> {
    pub fn enabled_since_at(&self) -> StoreResult<Option<String>> {
        Ok(self
            .core
            .conn
            .prepare_cached("SELECT value FROM reply_overdue_state WHERE key = 'enabled_since_at'")?
            .query_row([], |row| row.get(0))
            .optional()?)
    }

    pub fn ensure_enabled_since_at(&self, value: &str) -> StoreResult<String> {
        self.core.conn.prepare_cached(
            "INSERT OR IGNORE INTO reply_overdue_state (key,value) VALUES ('enabled_since_at', ?)",
        )?.execute([normalized_iso(value)?])?;
        self.enabled_since_at()?
            .ok_or(StoreError::Conflict("missing_reply_overdue_watermark"))
    }

    pub fn has_alerted(&self, message_id: &str, alert_kind: &str) -> StoreResult<bool> {
        Ok(self.core.conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM reply_overdue_alerts WHERE message_id = ? AND alert_kind = ?)",
        )?.query_row(params![message_id, alert_kind], |row| row.get(0))?)
    }

    pub fn record_alert(
        &self,
        message_id: &str,
        alert_kind: &str,
        alerted_at: &str,
        alert_message_id: &str,
        root_cause: &str,
    ) -> StoreResult<bool> {
        text(message_id, "message_id", MAX_TEXT)?;
        text(alert_message_id, "alert_message_id", MAX_TEXT)?;
        text(root_cause, "root_cause", 128)?;
        if !matches!(alert_kind, "unanswered_timeout" | "done_without_reply") {
            return Err(StoreError::Invalid("alert_kind"));
        }
        Ok(self.core.conn.prepare_cached(
            "INSERT OR IGNORE INTO reply_overdue_alerts (message_id, alert_kind, alerted_at, alert_message_id, root_cause)
             VALUES (?, ?, ?, ?, ?)",
        )?.execute(params![message_id, alert_kind, normalized_iso(alerted_at)?, alert_message_id, root_cause])? == 1)
    }
}

fn record_latest(saved: &mut Option<String>, observed: Option<&str>, lower: &str, upper: &str) {
    if let Some(observed) = observed.filter(|at| *at >= lower && *at <= upper) {
        if saved.as_deref().is_none_or(|current| observed > current) {
            *saved = Some(observed.into());
        }
    }
}
