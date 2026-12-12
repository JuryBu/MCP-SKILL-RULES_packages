use super::{
    number, require_board, rows, safe_id, validate_board_id, validate_machine, validate_text,
    validate_timestamp, BoardPost, BoardStatus, CoreStore, StoreError, StoreResult,
    MAX_SAFE_INTEGER,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

board_enum!(BoardFileSyncStatus {
    Pending => "pending", Sending => "sending", Acked => "acked", Failed => "failed", NotApplicable => "not_applicable",
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardSyncState {
    pub board_id: String,
    pub peer_machine_id: String,
    pub last_acked_seq: i64,
    pub last_acked_state_version: i64,
    pub last_acked_meta_version: i64,
    pub last_notified_dissolve_version: i64,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BoardSyncAdvance<'a> {
    pub acked_seq: i64,
    pub acked_state_version: i64,
    pub acked_meta_version: i64,
    pub notified_dissolve_version: i64,
    pub synced_at: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardFileSyncItem {
    pub board_id: String,
    pub file_id: String,
    pub peer_machine_id: String,
    pub seq: i64,
    pub status: BoardFileSyncStatus,
    pub retry_count: i64,
    pub next_retry_at: i64,
    pub last_error: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy)]
pub enum BoardFileSyncTarget<'a> {
    AllFiles {
        peer_machine_id: &'a str,
    },
    File {
        file_id: &'a str,
        peer_machine_id: &'a str,
        status: BoardFileSyncStatus,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct BoardFileSyncPatch<'a> {
    pub expected_status: BoardFileSyncStatus,
    pub status: BoardFileSyncStatus,
    pub retry_count: Option<i64>,
    pub next_retry_at: Option<i64>,
    pub last_error: Option<Option<&'a str>>,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardTombstoneSyncItem {
    pub board_id: String,
    pub peer_machine_id: String,
    pub host_machine_id: String,
    pub final_state_version: i64,
    pub deleted_by_key: String,
    pub deleted_at: String,
    pub acked: bool,
    pub next_retry_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct BoardSyncRecovery {
    pub recovered_outbox: usize,
    pub recovered_files: usize,
}

impl CoreStore {
    pub fn get_board_sync_state(
        &self,
        board_id: &str,
        peer_machine_id: &str,
    ) -> StoreResult<Option<BoardSyncState>> {
        validate_board_id(board_id)?;
        validate_machine(peer_machine_id)?;
        select_sync(&self.conn, board_id, peer_machine_id)
    }

    pub fn advance_board_sync_state(
        &mut self,
        board_id: &str,
        peer_machine_id: &str,
        patch: BoardSyncAdvance<'_>,
    ) -> StoreResult<BoardSyncState> {
        validate_board_id(board_id)?;
        validate_machine(peer_machine_id)?;
        number(patch.acked_seq, 0, MAX_SAFE_INTEGER, "acked_seq")?;
        number(
            patch.acked_state_version,
            0,
            MAX_SAFE_INTEGER,
            "acked_state_version",
        )?;
        number(
            patch.acked_meta_version,
            0,
            MAX_SAFE_INTEGER,
            "acked_meta_version",
        )?;
        number(
            patch.notified_dissolve_version,
            0,
            MAX_SAFE_INTEGER,
            "notified_dissolve_version",
        )?;
        if let Some(time) = patch.synced_at {
            validate_timestamp(time)?;
        }
        self.transaction(|store| {
            let board = require_board(&store.conn, board_id)?;
            let heal_polluted_state = board.status == BoardStatus::Active
                && board.state_version == 0
                && board.archive_version == 0
                && patch.acked_state_version == 0;
            let sql = if heal_polluted_state {
                "INSERT INTO board_sync_state (board_id, peer_machine_id, last_acked_seq, last_acked_state_version,
                    last_acked_meta_version, last_notified_dissolve_version, last_synced_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (board_id, peer_machine_id) DO UPDATE SET
                    last_acked_seq = MAX(last_acked_seq, excluded.last_acked_seq),
                    last_acked_state_version = CASE
                        WHEN last_acked_state_version = 1 THEN 0
                        ELSE MAX(last_acked_state_version, excluded.last_acked_state_version)
                    END,
                    last_acked_meta_version = MAX(last_acked_meta_version, excluded.last_acked_meta_version),
                    last_notified_dissolve_version = MAX(last_notified_dissolve_version, excluded.last_notified_dissolve_version),
                    last_synced_at = COALESCE(excluded.last_synced_at, last_synced_at)
                 RETURNING *"
            } else {
                "INSERT INTO board_sync_state (board_id, peer_machine_id, last_acked_seq, last_acked_state_version,
                    last_acked_meta_version, last_notified_dissolve_version, last_synced_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (board_id, peer_machine_id) DO UPDATE SET
                    last_acked_seq = MAX(last_acked_seq, excluded.last_acked_seq),
                    last_acked_state_version = MAX(last_acked_state_version, excluded.last_acked_state_version),
                    last_acked_meta_version = MAX(last_acked_meta_version, excluded.last_acked_meta_version),
                    last_notified_dissolve_version = MAX(last_notified_dissolve_version, excluded.last_notified_dissolve_version),
                    last_synced_at = COALESCE(excluded.last_synced_at, last_synced_at)
                 RETURNING *"
            };
            Ok(store.conn.query_row(
                sql,
                params![board_id, peer_machine_id, patch.acked_seq, patch.acked_state_version,
                    patch.acked_meta_version, patch.notified_dissolve_version, patch.synced_at], decode_sync,
            )?)
        })
    }

    /// Idempotent startup self-heal for legacy pre-e3f1e4d `.max(1)` board state_version pollution:
    /// 1) Remote replicas of active unarchived boards wrongly stored with `(status='active',
    ///    state_version=1, archive_version=0)` are reset back to `state_version=0`.
    /// 2) Host `board_sync_state` rows with `last_acked_state_version=1` for locally active
    ///    unarchived host boards (`state_version=0, archive_version=0`) are reset back to `0`
    ///    so future first-archive transitions (`0 -> 1`) are never skipped.
    pub fn heal_legacy_max1_board_state(
        &mut self,
        local_machine_id: &str,
    ) -> StoreResult<(usize, usize)> {
        validate_machine(local_machine_id)?;
        self.transaction(|store| {
            let healed_replicas = store.conn.execute(
                "UPDATE boards
                 SET state_version = 0
                 WHERE host_machine_id != ?1
                   AND status = 'active'
                   AND state_version = 1
                   AND archive_version = 0",
                params![local_machine_id],
            )?;
            let healed_sync_rows = store.conn.execute(
                "UPDATE board_sync_state
                 SET last_acked_state_version = 0
                 WHERE last_acked_state_version = 1
                   AND board_id IN (
                       SELECT board_id FROM boards
                       WHERE host_machine_id = ?1
                         AND status = 'active'
                         AND state_version = 0
                         AND archive_version = 0
                   )",
                params![local_machine_id],
            )?;
            Ok((healed_replicas, healed_sync_rows))
        })
    }

    pub fn get_board_file_sync_item(
        &self,
        board_id: &str,
        file_id: &str,
        peer_machine_id: &str,
    ) -> StoreResult<Option<BoardFileSyncItem>> {
        check_file_sync_key(board_id, file_id, peer_machine_id)?;
        select_file_sync(&self.conn, board_id, file_id, peer_machine_id)
    }

    pub fn enqueue_board_file_sync_item(
        &mut self,
        board_id: &str,
        file_id: &str,
        peer_machine_id: &str,
        seq: i64,
        now_iso: &str,
    ) -> StoreResult<bool> {
        check_file_sync_key(board_id, file_id, peer_machine_id)?;
        number(seq, 1, MAX_SAFE_INTEGER, "board_seq")?;
        validate_timestamp(now_iso)?;
        let inserted = self.conn.execute(
            "INSERT OR IGNORE INTO board_file_sync_queue (board_id, file_id, peer_machine_id, seq, status, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'pending', ?5)",
            params![board_id, file_id, peer_machine_id, seq, now_iso],
        )?;
        Ok(inserted == 1)
    }

    pub fn list_due_board_file_sync_items(
        &self,
        peer_machine_id: &str,
        now_ms: i64,
        limit: i64,
    ) -> StoreResult<Vec<BoardFileSyncItem>> {
        validate_machine(peer_machine_id)?;
        validate_due(now_ms, limit)?;
        let mut stmt = self.conn.prepare(
            "SELECT * FROM board_file_sync_queue WHERE status IN ('pending', 'sending')
             AND peer_machine_id = ?1 AND next_retry_at <= ?2 AND (status = 'pending' OR next_retry_at > 0)
             ORDER BY next_retry_at ASC, seq ASC, board_id ASC, file_id ASC LIMIT ?3",
        )?;
        rows(
            &mut stmt,
            params![peer_machine_id, now_ms, limit],
            decode_file_sync,
        )
    }

    pub fn patch_board_file_sync_status(
        &mut self,
        board_id: &str,
        file_id: &str,
        peer_machine_id: &str,
        patch: BoardFileSyncPatch<'_>,
    ) -> StoreResult<Option<BoardFileSyncItem>> {
        check_file_sync_key(board_id, file_id, peer_machine_id)?;
        validate_timestamp(patch.now_iso)?;
        validate_retry(patch.retry_count, patch.next_retry_at)?;
        if let Some(Some(value)) = patch.last_error {
            validate_text(value, 1024, "board_file_last_error")?;
        }
        self.transaction(|store| {
            Ok(store.conn.query_row(
                "UPDATE board_file_sync_queue SET status = ?5, retry_count = COALESCE(?6, retry_count),
                    next_retry_at = COALESCE(?7, next_retry_at), last_error = CASE WHEN ?8 THEN ?9 ELSE last_error END,
                    updated_at = ?10 WHERE board_id = ?1 AND file_id = ?2 AND peer_machine_id = ?3 AND status = ?4
                 RETURNING *",
                params![board_id, file_id, peer_machine_id, patch.expected_status.as_str(), patch.status.as_str(),
                    patch.retry_count, patch.next_retry_at, patch.last_error.is_some(), patch.last_error.flatten(), patch.now_iso],
                decode_file_sync,
            ).optional()?)
        })
    }

    pub fn list_pending_board_tombstone_syncs(
        &self,
        peer_machine_id: &str,
        now_ms: i64,
        limit: i64,
    ) -> StoreResult<Vec<BoardTombstoneSyncItem>> {
        validate_machine(peer_machine_id)?;
        validate_due(now_ms, limit)?;
        let mut stmt = self.conn.prepare(
            "SELECT sync.*, tomb.host_machine_id, tomb.deleted_by_key, tomb.deleted_at
             FROM board_tombstone_sync AS sync JOIN board_tombstones AS tomb USING (board_id)
             WHERE sync.peer_machine_id = ?1 AND sync.acked = 0 AND sync.next_retry_at <= ?2
             ORDER BY sync.next_retry_at ASC, sync.board_id ASC LIMIT ?3",
        )?;
        rows(&mut stmt, params![peer_machine_id, now_ms, limit], |row| {
            Ok(BoardTombstoneSyncItem {
                board_id: row.get("board_id")?,
                peer_machine_id: row.get("peer_machine_id")?,
                host_machine_id: row.get("host_machine_id")?,
                final_state_version: row.get("final_state_version")?,
                deleted_by_key: row.get("deleted_by_key")?,
                deleted_at: row.get("deleted_at")?,
                acked: row.get("acked")?,
                next_retry_at: row.get("next_retry_at")?,
            })
        })
    }

    pub fn ack_board_tombstone_sync(
        &mut self,
        board_id: &str,
        peer_machine_id: &str,
        final_state_version: i64,
    ) -> StoreResult<bool> {
        validate_board_id(board_id)?;
        validate_machine(peer_machine_id)?;
        number(
            final_state_version,
            1,
            MAX_SAFE_INTEGER,
            "final_state_version",
        )?;
        Ok(self.conn.execute(
            "UPDATE board_tombstone_sync SET acked = 1
             WHERE board_id = ?1 AND peer_machine_id = ?2 AND final_state_version <= ?3 AND acked = 0",
            params![board_id, peer_machine_id, final_state_version],
        )? == 1)
    }

    pub fn backoff_board_tombstone_sync(
        &mut self,
        board_id: &str,
        peer_machine_id: &str,
        next_retry_at: i64,
    ) -> StoreResult<bool> {
        validate_board_id(board_id)?;
        validate_machine(peer_machine_id)?;
        number(next_retry_at, 0, MAX_SAFE_INTEGER, "next_retry_at")?;
        Ok(self.conn.execute(
            "UPDATE board_tombstone_sync SET next_retry_at = ?3 WHERE board_id = ?1 AND peer_machine_id = ?2 AND acked = 0",
            params![board_id, peer_machine_id, next_retry_at],
        )? == 1)
    }

    pub fn recover_interrupted_board_sync(
        &mut self,
        now_ms: i64,
        sending_lease_ms: i64,
    ) -> StoreResult<BoardSyncRecovery> {
        number(now_ms, 0, MAX_SAFE_INTEGER, "board_now_ms")?;
        number(
            sending_lease_ms,
            0,
            MAX_SAFE_INTEGER,
            "board_sending_lease_ms",
        )?;
        let now = iso_from_ms(now_ms)?;
        let cutoff = iso_from_ms(now_ms.saturating_sub(sending_lease_ms).max(0))?;
        self.transaction(|store| {
            let recovered_outbox = store.conn.execute(
                "UPDATE board_remote_outbox SET status = 'unknown', next_retry_at = ?1, updated_at = ?2 WHERE status = 'dispatching'",
                params![now_ms, now],
            )?;
            let recovered_files = store.conn.execute(
                "UPDATE board_file_sync_queue SET status = 'pending', next_retry_at = ?1, updated_at = ?2
                 WHERE status = 'sending' AND (?3 OR (next_retry_at > 0 AND next_retry_at <= ?1)
                    OR (next_retry_at = 0 AND updated_at <= ?4))",
                params![now_ms, now, sending_lease_ms == 0, cutoff],
            )?;
            Ok(BoardSyncRecovery { recovered_outbox, recovered_files })
        })
    }
}

pub(super) fn insert_file_sync_targets(
    conn: &Connection,
    post: &BoardPost,
    targets: &[BoardFileSyncTarget<'_>],
) -> StoreResult<()> {
    for target in targets {
        match *target {
            BoardFileSyncTarget::AllFiles { peer_machine_id } => {
                validate_machine(peer_machine_id)?;
                for file in &post.files {
                    insert_file_sync(
                        conn,
                        post,
                        &file.file_id,
                        peer_machine_id,
                        BoardFileSyncStatus::Pending,
                    )?;
                }
            }
            BoardFileSyncTarget::File {
                file_id,
                peer_machine_id,
                status,
            } => {
                validate_machine(peer_machine_id)?;
                if !post.files.iter().any(|file| file.file_id == file_id) {
                    return Err(StoreError::Invalid("board_file_not_in_post"));
                }
                insert_file_sync(conn, post, file_id, peer_machine_id, status)?;
            }
        }
    }
    Ok(())
}

fn insert_file_sync(
    conn: &Connection,
    post: &BoardPost,
    file_id: &str,
    peer_machine_id: &str,
    status: BoardFileSyncStatus,
) -> StoreResult<()> {
    let added = conn.execute(
        "INSERT INTO board_file_sync_queue (board_id, file_id, peer_machine_id, seq, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (board_id, file_id, peer_machine_id) DO NOTHING",
        params![post.board_id, file_id, peer_machine_id, post.seq, status.as_str(), post.created_at],
    )?;
    if added == 0 {
        let row = select_file_sync(conn, &post.board_id, file_id, peer_machine_id)?;
        if !row.is_some_and(|row| row.seq == post.seq && row.status == status) {
            return Err(StoreError::Conflict("board_file_sync_conflict"));
        }
    }
    Ok(())
}

fn select_file_sync(
    conn: &Connection,
    board_id: &str,
    file_id: &str,
    peer: &str,
) -> StoreResult<Option<BoardFileSyncItem>> {
    Ok(conn.query_row(
        "SELECT * FROM board_file_sync_queue WHERE board_id = ?1 AND file_id = ?2 AND peer_machine_id = ?3",
        params![board_id, file_id, peer], decode_file_sync,
    ).optional()?)
}

fn select_sync(
    conn: &Connection,
    board_id: &str,
    peer: &str,
) -> StoreResult<Option<BoardSyncState>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_sync_state WHERE board_id = ?1 AND peer_machine_id = ?2",
            params![board_id, peer],
            decode_sync,
        )
        .optional()?)
}

fn check_file_sync_key(board_id: &str, file_id: &str, peer: &str) -> StoreResult<()> {
    validate_board_id(board_id)?;
    validate_machine(peer)?;
    if !safe_id(file_id) {
        return Err(StoreError::Invalid("file_id"));
    }
    Ok(())
}

pub(super) fn validate_due(now_ms: i64, limit: i64) -> StoreResult<()> {
    number(now_ms, 0, MAX_SAFE_INTEGER, "board_now_ms")?;
    number(limit, 1, 256, "board_due_limit")?;
    Ok(())
}

pub(super) fn validate_retry(
    retry_count: Option<i64>,
    next_retry_at: Option<i64>,
) -> StoreResult<()> {
    if let Some(value) = retry_count {
        number(value, 0, MAX_SAFE_INTEGER, "retry_count")?;
    }
    if let Some(value) = next_retry_at {
        number(value, 0, MAX_SAFE_INTEGER, "next_retry_at")?;
    }
    Ok(())
}

fn iso_from_ms(value: i64) -> StoreResult<String> {
    chrono::DateTime::from_timestamp_millis(value)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .ok_or(StoreError::Invalid("board_now_ms"))
}

fn decode_sync(row: &Row<'_>) -> rusqlite::Result<BoardSyncState> {
    Ok(BoardSyncState {
        board_id: row.get("board_id")?,
        peer_machine_id: row.get("peer_machine_id")?,
        last_acked_seq: row.get("last_acked_seq")?,
        last_acked_state_version: row.get("last_acked_state_version")?,
        last_acked_meta_version: row.get("last_acked_meta_version")?,
        last_notified_dissolve_version: row.get("last_notified_dissolve_version")?,
        last_synced_at: row.get("last_synced_at")?,
    })
}

fn decode_file_sync(row: &Row<'_>) -> rusqlite::Result<BoardFileSyncItem> {
    Ok(BoardFileSyncItem {
        board_id: row.get("board_id")?,
        file_id: row.get("file_id")?,
        peer_machine_id: row.get("peer_machine_id")?,
        seq: row.get("seq")?,
        status: row.get("status")?,
        retry_count: row.get("retry_count")?,
        next_retry_at: row.get("next_retry_at")?,
        last_error: row.get("last_error")?,
        updated_at: row.get("updated_at")?,
    })
}
