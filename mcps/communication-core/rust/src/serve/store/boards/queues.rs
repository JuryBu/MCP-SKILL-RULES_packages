use super::sync::{validate_due, validate_retry};
use super::{
    check_host, has_tombstone, json_column, number, rows, safe_id, select_board, validate_board_id,
    validate_machine, validate_text, validate_timestamp, BoardIdentity, CoreStore, StoreError,
    StoreResult, MAX_SAFE_INTEGER,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_OUTBOX_ENTRIES: i64 = 2048;

board_enum!(BoardNotificationKind { PollDigest => "poll_digest", EventPost => "event_post", Dissolved => "dissolved" });
board_enum!(BoardNotificationStatus { Pending => "pending", Sent => "sent", Failed => "failed", Cancelled => "cancelled" });
board_enum!(BoardOutboxStatus {
    Pending => "pending", Dispatching => "dispatching", Unknown => "unknown", Sent => "sent", Acked => "acked",
    RejectedArchived => "rejected_archived", RejectedDeleted => "rejected_deleted", DeadLetter => "dead_letter",
});

#[derive(Debug, Clone, Copy)]
pub enum BoardOutboxKind {
    ClientPostSubmit,
    ClientControlRequest,
}

impl BoardOutboxKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::ClientPostSubmit => "client_post_submit",
            Self::ClientControlRequest => "client_control_request",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardRemoteOutboxItem {
    pub local_post_id: String,
    pub dedupe_key: String,
    pub board_id: String,
    pub host_machine_id: String,
    pub author_key: String,
    pub op_kind: String,
    pub payload_json: String,
    pub payload: Value,
    pub status: BoardOutboxStatus,
    pub retry_count: i64,
    pub next_retry_at: i64,
    pub last_error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardOutboxEnqueue<'a> {
    pub local_post_id: &'a str,
    pub dedupe_key: &'a str,
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub author: &'a BoardIdentity,
    pub op_kind: BoardOutboxKind,
    pub payload_json: &'a str,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardOutboxPatch<'a> {
    pub expected_status: BoardOutboxStatus,
    pub expected_updated_at: &'a str,
    pub status: BoardOutboxStatus,
    pub retry_count: Option<i64>,
    pub next_retry_at: Option<i64>,
    pub last_error_code: Option<Option<&'a str>>,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardNotification {
    pub dedupe_key: String,
    pub board_id: String,
    pub member_key: String,
    pub member: BoardIdentity,
    pub member_json: String,
    pub kind: BoardNotificationKind,
    pub state_version: i64,
    pub payload: Value,
    pub payload_json: String,
    pub status: BoardNotificationStatus,
    pub retry_count: i64,
    pub next_retry_at: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardNotificationEnqueueResult {
    pub enqueued: bool,
    pub notification: BoardNotification,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardNotificationEnqueue<'a> {
    pub dedupe_key: &'a str,
    pub board_id: &'a str,
    pub member: &'a BoardIdentity,
    pub kind: BoardNotificationKind,
    pub state_version: i64,
    pub payload: &'a Value,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardNotificationPatch<'a> {
    pub expected_status: BoardNotificationStatus,
    pub status: BoardNotificationStatus,
    pub retry_count: Option<i64>,
    pub next_retry_at: Option<i64>,
    pub now_iso: &'a str,
}

impl CoreStore {
    pub fn get_board_remote_outbox(
        &self,
        local_post_id: &str,
    ) -> StoreResult<Option<BoardRemoteOutboxItem>> {
        outbox_id(local_post_id)?;
        select_outbox(&self.conn, local_post_id)
    }

    pub fn enqueue_board_remote_outbox(
        &mut self,
        input: BoardOutboxEnqueue<'_>,
    ) -> StoreResult<BoardRemoteOutboxItem> {
        outbox_id(input.local_post_id)?;
        validate_text(input.dedupe_key, 256, "board_outbox_dedupe_key")?;
        validate_board_id(input.board_id)?;
        validate_machine(input.host_machine_id)?;
        validate_timestamp(input.now_iso)?;
        let author_key = input.author.key()?;
        serde_json::from_str::<Value>(input.payload_json)?;
        self.transaction(|store| {
            let conn = &store.conn;
            let previous = conn.query_row("SELECT * FROM board_remote_outbox WHERE dedupe_key = ?1", [input.dedupe_key], decode_outbox).optional()?;
            if let Some(previous) = previous {
                if previous.payload_json != input.payload_json || previous.board_id != input.board_id
                    || previous.host_machine_id != input.host_machine_id || previous.author_key != author_key
                    || previous.op_kind != input.op_kind.as_str()
                {
                    return Err(StoreError::Conflict("dedupe_conflict"));
                }
                return Ok(previous);
            }
            if has_tombstone(conn, input.board_id)? {
                return Err(StoreError::Conflict("board_deleted_tombstone"));
            }
            if let Some(board) = select_board(conn, input.board_id)? {
                check_host(&board.host_machine_id, input.host_machine_id)?;
            }
            if select_outbox(conn, input.local_post_id)?.is_some() {
                return Err(StoreError::Conflict("board_local_post_id_conflict"));
            }
            if outbox_count(conn)? >= MAX_OUTBOX_ENTRIES {
                let cutoff = chrono::DateTime::parse_from_rfc3339(input.now_iso)
                    .ok().and_then(|time| time.checked_sub_signed(chrono::Duration::days(7)))
                    .ok_or(StoreError::Invalid("board_timestamp"))?.to_utc()
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                conn.execute(
                    "DELETE FROM board_remote_outbox WHERE status IN ('acked', 'rejected_archived', 'rejected_deleted', 'dead_letter')
                     AND updated_at <= ?1", [cutoff],
                )?;
                if outbox_count(conn)? >= MAX_OUTBOX_ENTRIES {
                    return Err(StoreError::Conflict("board_outbox_full"));
                }
            }
            Ok(conn.query_row(
                "INSERT INTO board_remote_outbox (local_post_id, dedupe_key, board_id, host_machine_id,
                    author_key, op_kind, payload_json, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8) RETURNING *",
                params![input.local_post_id, input.dedupe_key, input.board_id, input.host_machine_id,
                    author_key, input.op_kind.as_str(), input.payload_json, input.now_iso], decode_outbox,
            )?)
        })
    }

    pub fn list_due_board_remote_outbox(
        &self,
        host_machine_id: &str,
        now_ms: i64,
        limit: i64,
    ) -> StoreResult<Vec<BoardRemoteOutboxItem>> {
        validate_machine(host_machine_id)?;
        validate_due(now_ms, limit)?;
        let mut stmt = self.conn.prepare(
            "SELECT * FROM board_remote_outbox WHERE host_machine_id = ?1 AND next_retry_at <= ?2
             AND status IN ('pending', 'unknown') ORDER BY next_retry_at, created_at, local_post_id LIMIT ?3",
        )?;
        rows(
            &mut stmt,
            params![host_machine_id, now_ms, limit],
            decode_outbox,
        )
    }

    pub fn claim_board_remote_outbox(
        &mut self,
        local_post_id: &str,
        host_machine_id: &str,
        now_ms: i64,
        now_iso: &str,
    ) -> StoreResult<Option<BoardRemoteOutboxItem>> {
        outbox_id(local_post_id)?;
        validate_machine(host_machine_id)?;
        number(now_ms, 0, MAX_SAFE_INTEGER, "board_now_ms")?;
        validate_timestamp(now_iso)?;
        self.transaction(|store| {
            Ok(store
                .conn
                .query_row(
                    "UPDATE board_remote_outbox SET status = 'dispatching', updated_at = ?4
                 WHERE local_post_id = ?1 AND host_machine_id = ?2 AND next_retry_at <= ?3
                 AND status IN ('pending', 'unknown') RETURNING *",
                    params![local_post_id, host_machine_id, now_ms, now_iso],
                    decode_outbox,
                )
                .optional()?)
        })
    }

    pub fn patch_board_outbox_status(
        &mut self,
        local_post_id: &str,
        patch: BoardOutboxPatch<'_>,
    ) -> StoreResult<Option<BoardRemoteOutboxItem>> {
        outbox_id(local_post_id)?;
        if patch.status == BoardOutboxStatus::Dispatching {
            return Err(StoreError::Invalid("board_outbox_claim_required"));
        }
        validate_timestamp(patch.expected_updated_at)?;
        validate_timestamp(patch.now_iso)?;
        validate_retry(patch.retry_count, patch.next_retry_at)?;
        if let Some(Some(value)) = patch.last_error_code {
            validate_text(value, 128, "board_outbox_last_error")?;
        }
        self.transaction(|store| {
            Ok(store.conn.query_row(
                "UPDATE board_remote_outbox SET status = ?4, retry_count = COALESCE(?5, retry_count),
                    next_retry_at = COALESCE(?6, next_retry_at), last_error_code = CASE WHEN ?7 THEN ?8 ELSE last_error_code END,
                    updated_at = ?9 WHERE local_post_id = ?1 AND status = ?2 AND updated_at = ?3 RETURNING *",
                params![local_post_id, patch.expected_status.as_str(), patch.expected_updated_at, patch.status.as_str(),
                    patch.retry_count, patch.next_retry_at, patch.last_error_code.is_some(), patch.last_error_code.flatten(), patch.now_iso],
                decode_outbox,
            ).optional()?)
        })
    }

    pub fn get_board_notification(
        &self,
        dedupe_key: &str,
    ) -> StoreResult<Option<BoardNotification>> {
        validate_text(dedupe_key, 1024, "board_notification_dedupe_key")?;
        select_notification(&self.conn, dedupe_key)
    }

    pub fn enqueue_board_notification(
        &mut self,
        input: BoardNotificationEnqueue<'_>,
    ) -> StoreResult<BoardNotificationEnqueueResult> {
        validate_text(input.dedupe_key, 512, "board_notification_dedupe_key")?;
        validate_board_id(input.board_id)?;
        number(
            input.state_version,
            0,
            MAX_SAFE_INTEGER,
            "board_state_version",
        )?;
        validate_timestamp(input.now_iso)?;
        input.member.key()?;
        self.transaction(|store| insert_notification(&store.conn, input))
    }

    pub fn list_due_board_notifications(
        &self,
        now_ms: i64,
        limit: i64,
    ) -> StoreResult<Vec<BoardNotification>> {
        validate_due(now_ms, limit)?;
        let mut stmt = self.conn.prepare(
            "SELECT * FROM board_notifications WHERE status = 'pending' AND next_retry_at <= ?1
             ORDER BY next_retry_at, created_at, dedupe_key LIMIT ?2",
        )?;
        rows(&mut stmt, params![now_ms, limit], decode_notification)
    }

    pub fn patch_board_notification_status(
        &mut self,
        dedupe_key: &str,
        patch: BoardNotificationPatch<'_>,
    ) -> StoreResult<Option<BoardNotification>> {
        validate_text(dedupe_key, 1024, "board_notification_dedupe_key")?;
        validate_timestamp(patch.now_iso)?;
        validate_retry(patch.retry_count, patch.next_retry_at)?;
        self.transaction(|store| {
            Ok(store.conn.query_row(
                "UPDATE board_notifications SET status = ?3, retry_count = COALESCE(?4, retry_count),
                    next_retry_at = COALESCE(?5, next_retry_at), updated_at = ?6
                 WHERE dedupe_key = ?1 AND status = ?2 RETURNING *",
                params![dedupe_key, patch.expected_status.as_str(), patch.status.as_str(), patch.retry_count, patch.next_retry_at, patch.now_iso],
                decode_notification,
            ).optional()?)
        })
    }
}

pub(super) fn insert_notification(
    conn: &Connection,
    input: BoardNotificationEnqueue<'_>,
) -> StoreResult<BoardNotificationEnqueueResult> {
    let member_key = input.member.key()?;
    let member_json = serde_json::to_string(input.member)?;
    let payload_json = serde_json::to_string(input.payload)?;
    let enqueued = conn.execute(
        "INSERT INTO board_notifications (dedupe_key, board_id, member_key, member_json, kind, state_version,
            payload_json, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8) ON CONFLICT (dedupe_key) DO NOTHING",
        params![input.dedupe_key, input.board_id, member_key, member_json, input.kind.as_str(), input.state_version, payload_json, input.now_iso],
    )? == 1;
    let notification = select_notification(conn, input.dedupe_key)?
        .ok_or(StoreError::Invalid("board_notification_not_found"))?;
    if notification.board_id != input.board_id
        || notification.member_key != member_key
        || notification.kind != input.kind
    {
        return Err(StoreError::Conflict("dedupe_conflict"));
    }
    Ok(BoardNotificationEnqueueResult {
        enqueued,
        notification,
    })
}

fn outbox_id(value: &str) -> StoreResult<()> {
    if safe_id(value) {
        Ok(())
    } else {
        Err(StoreError::Invalid("board_local_post_id"))
    }
}

fn outbox_count(conn: &Connection) -> StoreResult<i64> {
    Ok(
        conn.query_row("SELECT COUNT(*) FROM board_remote_outbox", [], |row| {
            row.get(0)
        })?,
    )
}

fn select_outbox(conn: &Connection, id: &str) -> StoreResult<Option<BoardRemoteOutboxItem>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_remote_outbox WHERE local_post_id = ?1",
            [id],
            decode_outbox,
        )
        .optional()?)
}

fn select_notification(conn: &Connection, key: &str) -> StoreResult<Option<BoardNotification>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_notifications WHERE dedupe_key = ?1",
            [key],
            decode_notification,
        )
        .optional()?)
}

fn decode_outbox(row: &Row<'_>) -> rusqlite::Result<BoardRemoteOutboxItem> {
    Ok(BoardRemoteOutboxItem {
        local_post_id: row.get("local_post_id")?,
        dedupe_key: row.get("dedupe_key")?,
        board_id: row.get("board_id")?,
        host_machine_id: row.get("host_machine_id")?,
        author_key: row.get("author_key")?,
        op_kind: row.get("op_kind")?,
        payload: json_column(row, "payload_json")?,
        payload_json: row.get("payload_json")?,
        status: row.get("status")?,
        retry_count: row.get("retry_count")?,
        next_retry_at: row.get("next_retry_at")?,
        last_error_code: row.get("last_error_code")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn decode_notification(row: &Row<'_>) -> rusqlite::Result<BoardNotification> {
    Ok(BoardNotification {
        dedupe_key: row.get("dedupe_key")?,
        board_id: row.get("board_id")?,
        member_key: row.get("member_key")?,
        member: json_column(row, "member_json")?,
        member_json: row.get("member_json")?,
        kind: row.get("kind")?,
        state_version: row.get("state_version")?,
        payload: json_column(row, "payload_json")?,
        payload_json: row.get("payload_json")?,
        status: row.get("status")?,
        retry_count: row.get("retry_count")?,
        next_retry_at: row.get("next_retry_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
