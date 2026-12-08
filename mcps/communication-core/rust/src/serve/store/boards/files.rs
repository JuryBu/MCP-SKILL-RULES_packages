use super::posts::{validate_safe_name, validate_sha256};
use super::{
    number, rows, safe_id, validate_board_id, validate_timestamp, BoardPost, CoreStore, StoreError,
    StoreResult,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

board_enum!(BoardFileOpKind {
    StageFile => "stage_file",
    MoveToArchive => "move_to_archive",
    RestoreFromArchive => "restore_from_archive",
    PurgeArchivedDir => "purge_archived_dir",
});
board_enum!(BoardFileOpStatus { Pending => "pending", Done => "done", Superseded => "superseded" });

#[derive(Debug, Clone, Copy)]
pub enum BoardFileOpCompletion {
    Done,
    Superseded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardFileOperation {
    pub op_seq: i64,
    pub op_id: String,
    pub board_id: String,
    pub op_kind: BoardFileOpKind,
    pub staging_name: Option<String>,
    pub file_id: Option<String>,
    pub safe_name: Option<String>,
    pub expected_sha256: Option<String>,
    pub expected_bytes: Option<i64>,
    pub state_version: i64,
    pub status: BoardFileOpStatus,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardStagedFileOp<'a> {
    pub op_id: &'a str,
    pub staging_name: &'a str,
    pub file_id: &'a str,
}

impl CoreStore {
    pub fn get_board_file_op(&self, op_id: &str) -> StoreResult<Option<BoardFileOperation>> {
        if !safe_id(op_id) {
            return Err(StoreError::Invalid("board_file_op_id"));
        }
        Ok(self
            .conn
            .query_row(
                "SELECT * FROM board_file_ops WHERE op_id = ?1",
                [op_id],
                decode,
            )
            .optional()?)
    }

    pub fn list_pending_board_file_ops(
        &self,
        board_id: Option<&str>,
        limit: i64,
    ) -> StoreResult<Vec<BoardFileOperation>> {
        number(limit, 1, 500, "board_file_ops_limit")?;
        if let Some(board_id) = board_id {
            validate_board_id(board_id)?;
        }
        let mut stmt = self.conn.prepare(
            "SELECT * FROM board_file_ops WHERE status = 'pending' AND (?1 IS NULL OR board_id = ?1)
             ORDER BY op_seq ASC LIMIT ?2",
        )?;
        rows(&mut stmt, params![board_id, limit], decode)
    }

    pub fn complete_board_file_op(
        &mut self,
        op_id: &str,
        state_version: i64,
        completion: BoardFileOpCompletion,
        now_iso: &str,
    ) -> StoreResult<bool> {
        if !safe_id(op_id) {
            return Err(StoreError::Invalid("board_file_op_id"));
        }
        number(
            state_version,
            0,
            super::MAX_SAFE_INTEGER,
            "board_state_version",
        )?;
        validate_timestamp(now_iso)?;
        let status = match completion {
            BoardFileOpCompletion::Done => BoardFileOpStatus::Done,
            BoardFileOpCompletion::Superseded => BoardFileOpStatus::Superseded,
        };
        Ok(self.conn.execute(
            "UPDATE board_file_ops SET status = ?3, updated_at = ?4
             WHERE op_id = ?1 AND state_version = ?2 AND status = 'pending'",
            params![op_id, state_version, status.as_str(), now_iso],
        )? == 1)
    }

    pub fn prune_completed_board_file_ops(&mut self, cutoff_iso: &str) -> StoreResult<usize> {
        validate_timestamp(cutoff_iso)?;
        Ok(self.conn.execute(
            "DELETE FROM board_file_ops WHERE status IN ('done', 'superseded') AND updated_at <= ?1", [cutoff_iso],
        )?)
    }
}

pub(super) fn insert_lifecycle_file_op(
    conn: &Connection,
    board_id: &str,
    kind: BoardFileOpKind,
    state_version: i64,
    now: &str,
) -> StoreResult<String> {
    let op_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO board_file_ops (op_id, board_id, op_kind, state_version, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?5)",
        params![op_id, board_id, kind.as_str(), state_version, now],
    )?;
    Ok(op_id)
}

pub(super) fn insert_staged_file_ops(
    conn: &Connection,
    post: &BoardPost,
    state_version: i64,
    ops: &[BoardStagedFileOp<'_>],
) -> StoreResult<Vec<String>> {
    if ops.len() > post.files.len() {
        return Err(StoreError::Invalid("board_staged_file_ops"));
    }
    let mut seen_files = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut op_ids = Vec::with_capacity(ops.len());
    for op in ops {
        if !safe_id(op.op_id) || !valid_staging_name(op.staging_name) {
            return Err(StoreError::Invalid("board_staged_file_op"));
        }
        if !seen_files.insert(op.file_id) || !seen_names.insert(op.staging_name) {
            return Err(StoreError::Invalid("board_staged_file_ops"));
        }
        let file = post
            .files
            .iter()
            .find(|file| file.file_id == op.file_id)
            .ok_or(StoreError::Invalid("board_file_not_in_post"))?;
        validate_safe_name(&file.safe_name)?;
        validate_sha256(&file.sha256)?;
        conn.execute(
            "INSERT INTO board_file_ops (op_id, board_id, op_kind, staging_name, file_id, safe_name,
                expected_sha256, expected_bytes, state_version, status, created_at, updated_at)
             VALUES (?1, ?2, 'stage_file', ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, ?9)",
            params![op.op_id, post.board_id, op.staging_name, file.file_id, file.safe_name,
                file.sha256, file.bytes, state_version, post.created_at],
        )?;
        op_ids.push(op.op_id.to_owned());
    }
    Ok(op_ids)
}

fn valid_staging_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".tmp") else {
        return false;
    };
    let mut bytes = stem.bytes();
    stem.len() <= 128
        && !name.contains("..")
        && bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn decode(row: &Row<'_>) -> rusqlite::Result<BoardFileOperation> {
    Ok(BoardFileOperation {
        op_seq: row.get("op_seq")?,
        op_id: row.get("op_id")?,
        board_id: row.get("board_id")?,
        op_kind: row.get("op_kind")?,
        staging_name: row.get("staging_name")?,
        file_id: row.get("file_id")?,
        safe_name: row.get("safe_name")?,
        expected_sha256: row.get("expected_sha256")?,
        expected_bytes: row.get("expected_bytes")?,
        state_version: row.get("state_version")?,
        status: row.get("status")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
