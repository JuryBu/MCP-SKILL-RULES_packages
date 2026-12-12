use super::files::insert_staged_file_ops;
use super::lifecycle::select_tombstone;
use super::sync::insert_file_sync_targets;
use super::{
    check_host, increment, json_column, normalized_strings, number, require_board, require_member,
    rows, safe_id, validate_board_id, validate_machine, validate_text, validate_timestamp,
    BoardFileSyncTarget, BoardIdentity, BoardStagedFileOp, BoardStatus, BoardSubscriptionState,
    CoreStore, StoreError, StoreResult, MAX_SAFE_INTEGER,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_FILE_BYTES: i64 = 15 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardFileLocalStatus {
    #[default]
    Ready,
    PendingSync,
    NotTargeted,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardPostFile {
    pub file_id: String,
    pub safe_name: String,
    pub bytes: i64,
    pub sha256: String,
    #[serde(default)]
    pub rel_path: String,
    #[serde(default)]
    pub local_status: BoardFileLocalStatus,
    #[serde(default)]
    pub sync_machines: Vec<String>,
    #[serde(default)]
    pub uploaded_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardPost {
    pub board_id: String,
    pub seq: i64,
    pub author_key: String,
    pub author: BoardIdentity,
    pub body: String,
    pub mentions: Vec<String>,
    pub files: Vec<BoardPostFile>,
    pub created_at: String,
    pub origin_client_post_id: String,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardPostDraft<'a> {
    pub author: &'a BoardIdentity,
    pub body: &'a str,
    pub mentions: &'a [String],
    pub files: &'a [BoardPostFile],
    pub created_at: &'a str,
    pub origin_client_post_id: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardPostAppend<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub post: BoardPostDraft<'a>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BoardPostFileWork<'a> {
    pub staged_ops: &'a [BoardStagedFileOp<'a>],
    pub sync_targets: &'a [BoardFileSyncTarget<'a>],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardPostAppendResult {
    pub post: BoardPost,
    pub deduplicated: bool,
    pub file_op_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardPostReplay<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub seq: i64,
    pub incoming_state_version: i64,
    pub post: BoardPostDraft<'a>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardPostReplayResult {
    pub applied: bool,
    pub deduplicated: bool,
    pub post: Option<BoardPost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoardPostFilePatch {
    pub local_status: Option<BoardFileLocalStatus>,
    pub rel_path: Option<String>,
}

impl CoreStore {
    pub fn append_board_post(
        &mut self,
        input: BoardPostAppend<'_>,
    ) -> StoreResult<BoardPostAppendResult> {
        self.append_board_post_with_files(input, BoardPostFileWork::default())
    }

    pub fn append_board_post_with_files(
        &mut self,
        input: BoardPostAppend<'_>,
        work: BoardPostFileWork<'_>,
    ) -> StoreResult<BoardPostAppendResult> {
        validate_board_id(input.board_id)?;
        let mut post = normalized_post(input.board_id, input.post)?;
        if post.body.trim().is_empty() && post.files.is_empty() {
            return Err(StoreError::Invalid("board_post_empty"));
        }
        self.transaction(|store| {
            let conn = &store.conn;
            let board = require_board(conn, input.board_id)?;
            check_host(&board.host_machine_id, input.host_machine_id)?;
            if board.status != BoardStatus::Active {
                return Err(StoreError::Conflict("board_archived"));
            }
            let member = require_member(conn, input.board_id, &post.author_key)?;
            if member.subscription_state != BoardSubscriptionState::Active
                || member.identity != post.author
            {
                return Err(StoreError::Conflict("board_member_not_active"));
            }
            if let Some(existing) = select_by_origin(conn, &post)? {
                if !same_post_content(&existing, &post) {
                    return Err(StoreError::Conflict("board_post_conflict"));
                }
                return Ok(BoardPostAppendResult {
                    post: existing,
                    deduplicated: true,
                    file_op_ids: Vec::new(),
                });
            }
            let has_gap = conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM board_posts WHERE board_id = ?1 AND seq > ?2)",
                params![board.board_id, board.board_seq],
                |row| row.get::<_, bool>(0),
            )?;
            if has_gap {
                return Err(StoreError::Conflict("board_seq_gap"));
            }
            post.seq = increment(board.board_seq, "board_seq_overflow")?;
            insert_post(conn, &post)?;
            advance_board(conn, &post, post.seq)?;
            let file_op_ids =
                insert_staged_file_ops(conn, &post, board.state_version, work.staged_ops)?;
            insert_file_sync_targets(conn, &post, work.sync_targets)?;
            Ok(BoardPostAppendResult {
                post,
                deduplicated: false,
                file_op_ids,
            })
        })
    }

    pub fn apply_remote_board_post(
        &mut self,
        input: BoardPostReplay<'_>,
    ) -> StoreResult<BoardPostReplayResult> {
        validate_board_id(input.board_id)?;
        validate_machine(input.host_machine_id)?;
        number(input.seq, 1, MAX_SAFE_INTEGER, "board_seq")?;
        number(
            input.incoming_state_version,
            0,
            MAX_SAFE_INTEGER,
            "board_state_version",
        )?;
        let mut post = normalized_post(input.board_id, input.post)?;
        post.seq = input.seq;
        self.transaction(|store| {
            let conn = &store.conn;
            if let Some(tombstone) = select_tombstone(conn, input.board_id)? {
                check_host(&tombstone.host_machine_id, input.host_machine_id)?;
                return Ok(replay_skipped("board_deleted_tombstone"));
            }
            let board = require_board(conn, input.board_id)?;
            check_host(&board.host_machine_id, input.host_machine_id)?;
            if input.incoming_state_version < board.state_version {
                return Ok(replay_skipped("stale_state_version"));
            }
            if board.status != BoardStatus::Active {
                return Ok(replay_skipped("board_archived"));
            }
            if let Some(existing) = select_post(conn, input.board_id, input.seq)? {
                if existing.author_key != post.author_key
                    || existing.origin_client_post_id != post.origin_client_post_id
                    || !same_post_content(&existing, &post)
                {
                    return Err(StoreError::Conflict("board_post_conflict"));
                }
                return Ok(BoardPostReplayResult {
                    applied: false,
                    deduplicated: true,
                    post: Some(existing),
                    code: None,
                });
            }
            if select_by_origin(conn, &post)?.is_some() {
                return Err(StoreError::Conflict("board_post_conflict"));
            }
            insert_post(conn, &post)?;
            advance_board(conn, &post, contiguous_seq(conn, input.board_id)?)?;
            Ok(BoardPostReplayResult {
                applied: true,
                deduplicated: false,
                post: Some(post),
                code: None,
            })
        })
    }

    pub fn get_board_post(&self, board_id: &str, seq: i64) -> StoreResult<Option<BoardPost>> {
        validate_board_id(board_id)?;
        number(seq, 1, MAX_SAFE_INTEGER, "board_seq")?;
        select_post(&self.conn, board_id, seq)
    }

    pub fn get_contiguous_board_seq(&self, board_id: &str) -> StoreResult<i64> {
        validate_board_id(board_id)?;
        contiguous_seq(&self.conn, board_id)
    }

    pub fn read_board_posts(
        &self,
        board_id: &str,
        after_seq: i64,
        limit: i64,
        author_keys: Option<&[String]>,
    ) -> StoreResult<Vec<BoardPost>> {
        validate_board_id(board_id)?;
        number(after_seq, 0, MAX_SAFE_INTEGER, "board_after_seq")?;
        number(limit, 1, 500, "board_posts_limit")?;
        let authors = author_keys
            .map(|values| {
                normalized_strings(values, 256, 1024, "board_post_author_keys")
                    .and_then(|values| Ok(serde_json::to_string(&values)?))
            })
            .transpose()?;
        let mut stmt = self.conn.prepare(
            "SELECT * FROM board_posts WHERE board_id = ?1 AND seq > ?2
             AND (?4 IS NULL OR author_key IN (SELECT value FROM json_each(?4)))
             ORDER BY seq ASC LIMIT ?3",
        )?;
        rows(
            &mut stmt,
            params![board_id, after_seq, limit, authors],
            decode_post,
        )
    }

    pub fn get_board_post_by_file_id(
        &self,
        board_id: &str,
        file_id: &str,
    ) -> StoreResult<Option<BoardPost>> {
        validate_board_id(board_id)?;
        if !safe_id(file_id) {
            return Err(StoreError::Invalid("file_id"));
        }
        Ok(self.conn.query_row(
            "SELECT post.* FROM board_posts AS post WHERE post.board_id = ?1
             AND EXISTS (SELECT 1 FROM json_each(post.files_json)
                WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.file_id') END = ?2)
             ORDER BY post.seq = (SELECT seq FROM board_file_sync_queue WHERE board_id = ?1 AND file_id = ?2 LIMIT 1) DESC,
                      post.seq ASC LIMIT 1", params![board_id, file_id], decode_post,
        ).optional()?)
    }

    pub fn patch_board_post_file(
        &mut self,
        board_id: &str,
        seq: i64,
        file_id: &str,
        patch: BoardPostFilePatch,
    ) -> StoreResult<Option<BoardPost>> {
        validate_board_id(board_id)?;
        number(seq, 1, MAX_SAFE_INTEGER, "board_seq")?;
        if !safe_id(file_id) {
            return Err(StoreError::Invalid("file_id"));
        }
        if let Some(path) = &patch.rel_path {
            validate_rel_path(path)?;
        }
        self.transaction(|store| {
        let conn = &store.conn;
        let Some(mut post) = select_post(conn, board_id, seq)? else { return Ok(None); };
        let Some((index, file)) = post.files.iter_mut().enumerate().find(|(_, file)| file.file_id == file_id) else { return Ok(None); };
        if let Some(status) = patch.local_status {
            file.local_status = status;
            conn.execute(
                "UPDATE board_posts SET files_json = json_set(files_json, ?3, json(?4)) WHERE board_id = ?1 AND seq = ?2",
                params![board_id, seq, format!("$[{index}].local_status"), serde_json::to_string(&status)?],
            )?;
        }
        if let Some(path) = patch.rel_path {
            file.rel_path = path;
            conn.execute(
                "UPDATE board_posts SET files_json = json_set(files_json, ?3, ?4) WHERE board_id = ?1 AND seq = ?2",
                params![board_id, seq, format!("$[{index}].rel_path"), file.rel_path],
            )?;
        }
        Ok(Some(post))
        })
    }
}

fn normalized_post(board_id: &str, draft: BoardPostDraft<'_>) -> StoreResult<BoardPost> {
    let author_key = draft.author.key()?;
    if draft.body.len() > 65_536 {
        return Err(StoreError::Invalid("board_body_too_large"));
    }
    validate_text(draft.origin_client_post_id, 256, "origin_client_post_id")?;
    validate_timestamp(draft.created_at)?;
    let mentions = normalized_strings(draft.mentions, 256, 1024, "mentions")?;
    if draft.files.len() > 16 {
        return Err(StoreError::Invalid("board_too_many_files"));
    }
    let mut seen = HashSet::new();
    let mut files = Vec::with_capacity(draft.files.len());
    for input in draft.files {
        if !safe_id(&input.file_id) || !seen.insert(&input.file_id) {
            return Err(StoreError::Invalid("file_id"));
        }
        validate_safe_name(&input.safe_name)?;
        validate_sha256(&input.sha256)?;
        number(input.bytes, 0, MAX_FILE_BYTES, "file_bytes")?;
        validate_rel_path(&input.rel_path)?;
        validate_timestamp(&input.uploaded_at)?;
        if let Some(value) = &input.bundle_id {
            validate_text(value, 128, "bundle_id")?;
        }
        if let Some(value) = &input.bundle_label {
            validate_text(value, 256, "bundle_label")?;
        }
        let mut file = input.clone();
        file.sync_machines = normalized_strings(&input.sync_machines, 128, 128, "sync_machines")?;
        files.push(file);
    }
    Ok(BoardPost {
        board_id: board_id.to_owned(),
        seq: 0,
        author_key,
        author: draft.author.clone(),
        body: draft.body.to_owned(),
        mentions,
        files,
        created_at: draft.created_at.to_owned(),
        origin_client_post_id: draft.origin_client_post_id.to_owned(),
    })
}

pub(super) fn validate_safe_name(name: &str) -> StoreResult<()> {
    validate_text(name, 120, "safe_name")?;
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_lowercase();
    let windows_device = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
    if windows_device || name.ends_with(|character: char| character.is_whitespace() || character == '.')
        || name.chars().any(|character| matches!(character,
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return Err(StoreError::Invalid("safe_name"));
    }
    Ok(())
}

pub(super) fn validate_sha256(value: &str) -> StoreResult<()> {
    if value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err(StoreError::Invalid("sha256"))
    }
}

fn validate_rel_path(value: &str) -> StoreResult<()> {
    validate_text(value, 512, "rel_path")?;
    if value.contains('\\')
        || matches!(value.as_bytes(), [first, b':', ..] if first.is_ascii_alphabetic())
        || value
            .split('/')
            .any(|segment| matches!(segment, "" | "." | ".."))
    {
        return Err(StoreError::Invalid("rel_path"));
    }
    Ok(())
}

fn same_post_content(left: &BoardPost, right: &BoardPost) -> bool {
    left.body == right.body
        && left.mentions == right.mentions
        && left.files.len() == right.files.len()
        && left.files.iter().zip(&right.files).all(|(left, right)| {
            left.file_id == right.file_id
                && left.safe_name == right.safe_name
                && left.bytes == right.bytes
                && left.sha256 == right.sha256
                && left.bundle_id == right.bundle_id
                && left.bundle_label == right.bundle_label
        })
}

fn replay_skipped(code: &'static str) -> BoardPostReplayResult {
    BoardPostReplayResult {
        applied: false,
        deduplicated: false,
        post: None,
        code: Some(code),
    }
}

fn contiguous_seq(conn: &Connection, board_id: &str) -> StoreResult<i64> {
    Ok(conn.query_row(
        "WITH totals(count, max_seq) AS (SELECT COUNT(*), COALESCE(MAX(seq), 0) FROM board_posts WHERE board_id = ?1)
         SELECT CASE WHEN count = max_seq THEN max_seq
           WHEN EXISTS (SELECT 1 FROM board_posts WHERE board_id = ?1 AND seq = 1)
           THEN (SELECT MIN(post.seq) FROM board_posts AS post WHERE post.board_id = ?1
              AND NOT EXISTS (SELECT 1 FROM board_posts AS next WHERE next.board_id = ?1 AND next.seq = post.seq + 1))
           ELSE 0 END FROM totals",
        [board_id], |row| row.get(0),
    )?)
}

pub(super) fn select_post(
    conn: &Connection,
    board_id: &str,
    seq: i64,
) -> StoreResult<Option<BoardPost>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_posts WHERE board_id = ?1 AND seq = ?2",
            params![board_id, seq],
            decode_post,
        )
        .optional()?)
}

fn select_by_origin(conn: &Connection, post: &BoardPost) -> StoreResult<Option<BoardPost>> {
    Ok(conn.query_row("SELECT * FROM board_posts WHERE board_id = ?1 AND author_key = ?2 AND origin_client_post_id = ?3",
        params![post.board_id, post.author_key, post.origin_client_post_id], decode_post).optional()?)
}

fn decode_post(row: &Row<'_>) -> rusqlite::Result<BoardPost> {
    Ok(BoardPost {
        board_id: row.get("board_id")?,
        seq: row.get("seq")?,
        author_key: row.get("author_key")?,
        author: json_column(row, "author_json")?,
        body: row.get("body")?,
        mentions: json_column(row, "mentions_json")?,
        files: json_column(row, "files_json")?,
        created_at: row.get("created_at")?,
        origin_client_post_id: row.get("origin_client_post_id")?,
    })
}

fn insert_post(conn: &Connection, post: &BoardPost) -> StoreResult<()> {
    conn.execute(
        "INSERT INTO board_posts (board_id, seq, author_key, author_json, body, mentions_json, files_json, created_at, origin_client_post_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![post.board_id, post.seq, post.author_key, serde_json::to_string(&post.author)?, post.body,
            serde_json::to_string(&post.mentions)?, serde_json::to_string(&post.files)?, post.created_at, post.origin_client_post_id],
    )?;
    Ok(())
}

fn advance_board(conn: &Connection, post: &BoardPost, seq: i64) -> StoreResult<()> {
    conn.execute("UPDATE boards SET board_seq = MAX(board_seq, ?2), last_active_at = MAX(last_active_at, ?3) WHERE board_id = ?1",
        params![post.board_id, seq, post.created_at])?;
    Ok(())
}
