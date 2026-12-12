use super::files::insert_lifecycle_file_op;
use super::queues::insert_notification;
use super::{
    board_title, check_host, increment, insert_member, normalized_strings, number, require_board,
    require_member, select_board, select_member, select_members, validate_board_id,
    validate_machine, validate_text, validate_timestamp, Board, BoardArchiveReason,
    BoardDeliveryMode, BoardFileOpKind, BoardFilterMode, BoardIdentity, BoardMember,
    BoardMemberUpsert, BoardNotificationEnqueue, BoardNotificationKind, BoardSettings, BoardStatus,
    BoardSubscriptionState, CoreStore, StoreError, StoreResult, MAX_MEMBERS, MAX_SAFE_INTEGER,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Clone, Copy)]
pub struct BoardArchive<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub reason: BoardArchiveReason,
    pub actor_key: &'a str,
    pub now_iso: &'a str,
    pub enqueue_notifications: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardArchiveResult {
    pub board: Board,
    pub file_op_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardRestoreResult {
    pub board: Board,
    pub file_op_id: String,
    pub cancelled_notifications: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardDelete<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub expected_archive_version: i64,
    pub expected_state_version: Option<i64>,
    pub actor_key: &'a str,
    pub peer_machines: &'a [String],
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardTombstone {
    pub board_id: String,
    pub host_machine_id: String,
    pub final_state_version: i64,
    pub deleted_by_key: String,
    pub deleted_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardDeleteResult {
    pub tombstone: BoardTombstone,
    pub file_op_id: String,
    pub cancelled_notifications: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardRemoteTombstone<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub final_state_version: i64,
    pub deleted_by_key: Option<&'a str>,
    pub deleted_at: &'a str,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardRemoteTombstoneResult {
    pub applied: bool,
    pub tombstone: BoardTombstone,
    pub file_op_id: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct BoardRemoteMember<'a> {
    pub identity: &'a BoardIdentity,
    pub subscription_state: BoardSubscriptionState,
    pub delivery_mode: BoardDeliveryMode,
    pub filter_mode: BoardFilterMode,
    pub filter_targets: &'a [String],
    pub joined_at: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct BoardRemoteSnapshot<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub title: &'a str,
    pub status: BoardStatus,
    pub state_version: i64,
    pub meta_version: i64,
    pub archive_version: i64,
    pub archive_reason: Option<BoardArchiveReason>,
    pub settings: BoardSettings,
    pub creator_key: Option<&'a str>,
    pub created_at: &'a str,
    pub last_active_at: &'a str,
    pub archived_at: Option<&'a str>,
    pub dissolved_by_key: Option<&'a str>,
    pub members: &'a [BoardRemoteMember<'a>],
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardRemoteSnapshotResult {
    pub applied: bool,
    pub created: bool,
    pub state_changed: bool,
    pub meta_changed: bool,
    pub newly_added_members: Vec<BoardMember>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_op_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

impl CoreStore {
    pub fn archive_board(&mut self, input: BoardArchive<'_>) -> StoreResult<BoardArchiveResult> {
        validate_board_id(input.board_id)?;
        validate_text(input.actor_key, 1024, "board_actor_key")?;
        validate_timestamp(input.now_iso)?;
        self.transaction(|store| {
            let conn = &store.conn;
            let board = require_board(conn, input.board_id)?;
            check_host(&board.host_machine_id, input.host_machine_id)?;
            if board.status != BoardStatus::Active { return Err(StoreError::Conflict("board_already_archived")); }
            let next_state = increment(board.state_version, "board_state_version_overflow")?;
            let next_archive = increment(board.archive_version, "board_archive_version_overflow")?;
            let dissolved_by_key = (input.reason == BoardArchiveReason::ManualDissolve).then_some(input.actor_key);
            conn.execute(
                "UPDATE boards SET status = 'archived', state_version = ?2, archive_version = ?3, archive_reason = ?4,
                    archived_at = ?5, dissolved_by_key = ?6 WHERE board_id = ?1",
                params![input.board_id, next_state, next_archive, input.reason.as_str(), input.now_iso, dissolved_by_key],
            )?;
            let file_op_id = insert_lifecycle_file_op(conn, input.board_id, BoardFileOpKind::MoveToArchive, next_state, input.now_iso)?;
            if input.enqueue_notifications && dissolved_by_key.is_some() {
                let payload = json!({
                    "board_id": input.board_id, "host_machine_id": board.host_machine_id, "title": board.title,
                    "state_version": next_state, "archive_version": next_archive, "archive_reason": input.reason,
                    "dissolved_by_key": dissolved_by_key, "restorable": true, "archived_at": input.now_iso,
                });
                for member in select_members(conn, input.board_id, true)? {
                    if member.identity.machine_id != input.host_machine_id { continue; }
                    insert_notification(conn, BoardNotificationEnqueue {
                        dedupe_key: &format!("dissolved:{}:{next_archive}:{}", input.board_id, member.member_key),
                        board_id: input.board_id, member: &member.identity, kind: BoardNotificationKind::Dissolved,
                        state_version: next_state, payload: &payload, now_iso: input.now_iso,
                    })?;
                }
            }
            Ok(BoardArchiveResult { board: require_board(conn, input.board_id)?, file_op_id })
        })
    }

    pub fn restore_board(
        &mut self,
        board_id: &str,
        host_machine_id: &str,
        actor_key: &str,
        now_iso: &str,
    ) -> StoreResult<BoardRestoreResult> {
        validate_board_id(board_id)?;
        validate_text(actor_key, 1024, "board_actor_key")?;
        validate_timestamp(now_iso)?;
        self.transaction(|store| {
            let conn = &store.conn;
            let board = require_board(conn, board_id)?;
            check_host(&board.host_machine_id, host_machine_id)?;
            if board.status != BoardStatus::Archived { return Err(StoreError::Conflict("board_not_archived")); }
            let next_state = increment(board.state_version, "board_state_version_overflow")?;
            conn.execute(
                "UPDATE boards SET status = 'active', state_version = ?2, archive_reason = NULL, archived_at = NULL,
                    dissolved_by_key = NULL, last_active_at = MAX(last_active_at, ?3) WHERE board_id = ?1",
                params![board_id, next_state, now_iso],
            )?;
            let file_op_id = insert_lifecycle_file_op(conn, board_id, BoardFileOpKind::RestoreFromArchive, next_state, now_iso)?;
            let cancelled_notifications = cancel_notifications(conn, board_id, now_iso, true)?;
            Ok(BoardRestoreResult { board: require_board(conn, board_id)?, file_op_id, cancelled_notifications })
        })
    }

    pub fn get_board_tombstone(&self, board_id: &str) -> StoreResult<Option<BoardTombstone>> {
        validate_board_id(board_id)?;
        select_tombstone(&self.conn, board_id)
    }

    pub fn delete_archived_board(
        &mut self,
        input: BoardDelete<'_>,
    ) -> StoreResult<BoardDeleteResult> {
        validate_board_id(input.board_id)?;
        number(
            input.expected_archive_version,
            1,
            MAX_SAFE_INTEGER,
            "expected_archive_version",
        )?;
        if let Some(version) = input.expected_state_version {
            number(version, 1, MAX_SAFE_INTEGER, "expected_state_version")?;
        }
        validate_text(input.actor_key, 1024, "board_actor_key")?;
        validate_timestamp(input.now_iso)?;
        let mut peers = BTreeSet::new();
        for peer in input.peer_machines {
            validate_machine(peer)?;
            peers.insert(peer.clone());
        }
        self.transaction(|store| {
            let conn = &store.conn;
            let board = require_board(conn, input.board_id)?;
            check_host(&board.host_machine_id, input.host_machine_id)?;
            if board.status != BoardStatus::Archived { return Err(StoreError::Conflict("board_not_archived")); }
            if board.archive_version != input.expected_archive_version
                || input.expected_state_version.is_some_and(|version| board.state_version != version)
            {
                return Err(StoreError::Conflict("board_version_mismatch"));
            }
            let final_version = increment(board.state_version, "board_state_version_overflow")?;
            let mut stmt = conn.prepare(
                "SELECT peer_machine_id FROM board_sync_state WHERE board_id = ?1
                 UNION SELECT machine_id FROM board_members WHERE board_id = ?1",
            )?;
            for peer in stmt.query_map([input.board_id], |row| row.get::<_, String>(0))? { peers.insert(peer?); }
            peers.remove(input.host_machine_id);
            let tombstone = BoardTombstone {
                board_id: input.board_id.into(), host_machine_id: board.host_machine_id, final_state_version: final_version,
                deleted_by_key: input.actor_key.into(), deleted_at: input.now_iso.into(),
            };
            insert_tombstone(conn, &tombstone)?;
            for peer in peers {
                conn.execute(
                    "INSERT INTO board_tombstone_sync (board_id, peer_machine_id, final_state_version) VALUES (?1, ?2, ?3)
                     ON CONFLICT (board_id, peer_machine_id) DO UPDATE SET
                        final_state_version = MAX(final_state_version, excluded.final_state_version), acked = 0, next_retry_at = 0",
                    params![input.board_id, peer, final_version],
                )?;
            }
            let (file_op_id, cancelled_notifications) = purge_board_rows(conn, &tombstone, input.now_iso)?;
            Ok(BoardDeleteResult { tombstone, file_op_id, cancelled_notifications })
        })
    }

    pub fn apply_remote_board_tombstone(
        &mut self,
        source_machine_id: &str,
        input: BoardRemoteTombstone<'_>,
    ) -> StoreResult<BoardRemoteTombstoneResult> {
        validate_board_id(input.board_id)?;
        check_host(input.host_machine_id, source_machine_id)?;
        number(
            input.final_state_version,
            1,
            MAX_SAFE_INTEGER,
            "final_state_version",
        )?;
        validate_timestamp(input.deleted_at)?;
        validate_timestamp(input.now_iso)?;
        let deleted_by = actor_or_system(input.deleted_by_key)?;
        self.transaction(|store| {
            let conn = &store.conn;
            if let Some(mut tombstone) = select_tombstone(conn, input.board_id)? {
                check_host(&tombstone.host_machine_id, source_machine_id)?;
                if input.final_state_version > tombstone.final_state_version {
                    conn.execute(
                        "UPDATE board_tombstones SET final_state_version = ?2 WHERE board_id = ?1",
                        params![input.board_id, input.final_state_version],
                    )?;
                    tombstone.final_state_version = input.final_state_version;
                }
                return Ok(BoardRemoteTombstoneResult {
                    applied: false,
                    tombstone,
                    file_op_id: None,
                });
            }
            if let Some(board) = select_board(conn, input.board_id)? {
                check_host(&board.host_machine_id, source_machine_id)?;
            }
            let tombstone = BoardTombstone {
                board_id: input.board_id.into(),
                host_machine_id: source_machine_id.into(),
                final_state_version: input.final_state_version,
                deleted_by_key: deleted_by.into(),
                deleted_at: input.deleted_at.into(),
            };
            insert_tombstone(conn, &tombstone)?;
            let (file_op_id, _) = purge_board_rows(conn, &tombstone, input.now_iso)?;
            Ok(BoardRemoteTombstoneResult {
                applied: true,
                tombstone,
                file_op_id: Some(file_op_id),
            })
        })
    }

    pub fn apply_remote_board_snapshot(
        &mut self,
        source_machine_id: &str,
        input: BoardRemoteSnapshot<'_>,
    ) -> StoreResult<BoardRemoteSnapshotResult> {
        validate_board_id(input.board_id)?;
        check_host(input.host_machine_id, source_machine_id)?;
        let title = board_title(input.title)?;
        number(
            input.state_version,
            0,
            MAX_SAFE_INTEGER,
            "board_state_version",
        )?;
        number(
            input.meta_version,
            1,
            MAX_SAFE_INTEGER,
            "board_meta_version",
        )?;
        number(
            input.archive_version,
            0,
            MAX_SAFE_INTEGER,
            "board_archive_version",
        )?;
        validate_timestamp(input.created_at)?;
        validate_timestamp(input.last_active_at)?;
        validate_timestamp(input.now_iso)?;
        if let Some(time) = input.archived_at {
            validate_timestamp(time)?;
        }
        let creator_key = actor_or_system(input.creator_key)?;
        let dissolved_by = match (input.status, input.archive_reason, input.dissolved_by_key) {
            (BoardStatus::Archived, Some(BoardArchiveReason::ManualDissolve), Some(actor))
                if !actor.trim().is_empty() =>
            {
                validate_text(actor, 1024, "board_actor_key")?;
                Some(actor)
            }
            _ => None,
        };
        if input.members.len() > MAX_MEMBERS as usize {
            return Err(StoreError::Invalid("board_member_limit"));
        }
        let mut seen_keys = HashSet::new();
        let mut members = Vec::with_capacity(input.members.len());
        for member in input.members {
            let key = member.identity.key()?;
            if !seen_keys.insert(key.clone()) {
                return Err(StoreError::Invalid("duplicate_board_member"));
            }
            let joined_at = member.joined_at.unwrap_or(input.created_at);
            validate_timestamp(joined_at)?;
            let filters = serde_json::to_string(&normalized_strings(
                member.filter_targets,
                256,
                1024,
                "filter_targets",
            )?)?;
            members.push((
                key,
                filters,
                BoardMemberUpsert {
                    board_id: input.board_id,
                    host_machine_id: input.host_machine_id,
                    identity: member.identity,
                    subscription_state: member.subscription_state,
                    delivery_mode: member.delivery_mode,
                    filter_mode: member.filter_mode,
                    filter_targets: member.filter_targets,
                    now_iso: joined_at,
                },
            ));
        }
        let settings = serde_json::to_string(&input.settings.normalize()?)?;
        let reason = input.archive_reason.map(BoardArchiveReason::as_str);
        self.transaction(|store| {
            let conn = &store.conn;
            if let Some(tombstone) = select_tombstone(conn, input.board_id)? {
                check_host(&tombstone.host_machine_id, source_machine_id)?;
                return Ok(snapshot_skipped("board_deleted_tombstone"));
            }
            let Some(current) = select_board(conn, input.board_id)? else {
                conn.execute(
                    "INSERT INTO boards (board_id, host_machine_id, title, status, state_version, meta_version,
                        archive_version, archive_reason, settings_json, creator_key, created_at, last_active_at, archived_at, dissolved_by_key)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    params![input.board_id, input.host_machine_id, title, input.status.as_str(), input.state_version, input.meta_version,
                        input.archive_version, reason, settings, creator_key, input.created_at, input.last_active_at, input.archived_at, dissolved_by],
                )?;
                return Ok(BoardRemoteSnapshotResult {
                    applied: true, created: true, state_changed: true, meta_changed: true,
                    newly_added_members: merge_snapshot_members(conn, &members)?, file_op_id: None, code: None,
                });
            };
            check_host(&current.host_machine_id, source_machine_id)?;
            // Self-heal legacy pre-e3f1e4d `.max(1)` state_version pollution on active unarchived replicas:
            // In the board lifecycle state machine, `state_version == 1` is only reachable via the first
            // archive (`status = Archived, archive_version = 1`), and any subsequent restore advances
            // `state_version >= 2` with `archive_version >= 1`. Thus `(Active, state_version=1,
            // archive_version=0)` receiving host `(Active, state_version=0, archive_version=0)` is
            // uniquely identifiable as legacy `.max(1)` pollution and never a legitimate regression.
            let healed_legacy_max1 = current.status == BoardStatus::Active
                && current.state_version == 1
                && current.archive_version == 0
                && input.status == BoardStatus::Active
                && input.state_version == 0
                && input.archive_version == 0;
            if input.state_version < current.state_version && !healed_legacy_max1 {
                return Ok(snapshot_skipped("stale_state_version"));
            }
            if healed_legacy_max1 {
                conn.execute(
                    "UPDATE boards SET state_version = 0 WHERE board_id = ?1",
                    params![input.board_id],
                )?;
            }
            let state_changed = input.state_version > current.state_version;
            let mut file_op_id = None;
            if state_changed {
                conn.execute(
                    "UPDATE boards SET status = ?2, state_version = ?3, archive_version = MAX(archive_version, ?4),
                        archive_reason = ?5, archived_at = ?6, dissolved_by_key = ?7 WHERE board_id = ?1",
                    params![input.board_id, input.status.as_str(), input.state_version, input.archive_version, reason, input.archived_at, dissolved_by],
                )?;
                if current.status != input.status {
                    let op_kind = if input.status == BoardStatus::Archived {
                        BoardFileOpKind::MoveToArchive
                    } else {
                        cancel_notifications(conn, input.board_id, input.now_iso, true)?;
                        BoardFileOpKind::RestoreFromArchive
                    };
                    file_op_id = Some(insert_lifecycle_file_op(conn, input.board_id, op_kind, input.state_version, input.now_iso)?);
                }
            }
            let meta_changed = input.meta_version > current.meta_version;
            let newly_added_members = if meta_changed {
                conn.execute("UPDATE boards SET title = ?2, settings_json = ?3, meta_version = ?4 WHERE board_id = ?1",
                    params![input.board_id, title, settings, input.meta_version])?;
                merge_snapshot_members(conn, &members)?
            } else { Vec::new() };
            conn.execute("UPDATE boards SET last_active_at = ?2 WHERE board_id = ?1 AND last_active_at < ?2",
                params![input.board_id, input.last_active_at])?;
            Ok(BoardRemoteSnapshotResult {
                applied: state_changed || meta_changed || healed_legacy_max1,
                created: false,
                state_changed,
                meta_changed,
                newly_added_members,
                file_op_id,
                code: None,
            })
        })
    }
}

fn snapshot_skipped(code: &'static str) -> BoardRemoteSnapshotResult {
    BoardRemoteSnapshotResult {
        applied: false,
        created: false,
        state_changed: false,
        meta_changed: false,
        newly_added_members: Vec::new(),
        file_op_id: None,
        code: Some(code),
    }
}

fn merge_snapshot_members(
    conn: &Connection,
    members: &[(String, String, BoardMemberUpsert<'_>)],
) -> StoreResult<Vec<BoardMember>> {
    let mut added = Vec::new();
    for (key, filter_json, input) in members {
        if let Some(existing) = select_member(conn, input.board_id, key)? {
            if existing.subscription_state != input.subscription_state {
                conn.execute("UPDATE board_members SET subscription_state = ?3 WHERE board_id = ?1 AND member_key = ?2",
                    params![input.board_id, key, input.subscription_state.as_str()])?;
            }
        } else {
            insert_member(conn, input, key, filter_json)?;
            added.push(require_member(conn, input.board_id, key)?);
        }
    }
    Ok(added)
}

pub(super) fn select_tombstone(
    conn: &Connection,
    board_id: &str,
) -> StoreResult<Option<BoardTombstone>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_tombstones WHERE board_id = ?1",
            [board_id],
            decode_tombstone,
        )
        .optional()?)
}

fn decode_tombstone(row: &Row<'_>) -> rusqlite::Result<BoardTombstone> {
    Ok(BoardTombstone {
        board_id: row.get("board_id")?,
        host_machine_id: row.get("host_machine_id")?,
        final_state_version: row.get("final_state_version")?,
        deleted_by_key: row.get("deleted_by_key")?,
        deleted_at: row.get("deleted_at")?,
    })
}

fn insert_tombstone(conn: &Connection, tombstone: &BoardTombstone) -> StoreResult<()> {
    conn.execute(
        "INSERT INTO board_tombstones (board_id, host_machine_id, final_state_version, deleted_by_key, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![tombstone.board_id, tombstone.host_machine_id, tombstone.final_state_version, tombstone.deleted_by_key, tombstone.deleted_at],
    )?;
    Ok(())
}

fn cancel_notifications(
    conn: &Connection,
    board_id: &str,
    now_iso: &str,
    dissolved_only: bool,
) -> StoreResult<usize> {
    Ok(conn.execute(
        "UPDATE board_notifications SET status = 'cancelled', updated_at = ?2
         WHERE board_id = ?1 AND status = 'pending' AND (NOT ?3 OR kind = 'dissolved')",
        params![board_id, now_iso, dissolved_only],
    )?)
}

fn purge_board_rows(
    conn: &Connection,
    tombstone: &BoardTombstone,
    now_iso: &str,
) -> StoreResult<(String, usize)> {
    let file_op_id = insert_lifecycle_file_op(
        conn,
        &tombstone.board_id,
        BoardFileOpKind::PurgeArchivedDir,
        tombstone.final_state_version,
        now_iso,
    )?;
    let cancelled = cancel_notifications(conn, &tombstone.board_id, now_iso, false)?;
    conn.execute(
        "UPDATE board_remote_outbox SET status = 'rejected_deleted', last_error_code = 'board_deleted_tombstone', updated_at = ?2
         WHERE board_id = ?1 AND status IN ('pending', 'dispatching', 'unknown')",
        params![tombstone.board_id, now_iso],
    )?;
    conn.execute(
        "DELETE FROM boards WHERE board_id = ?1",
        [&tombstone.board_id],
    )?;
    Ok((file_op_id, cancelled))
}

fn actor_or_system(actor: Option<&str>) -> StoreResult<&str> {
    let actor = actor
        .filter(|actor| !actor.trim().is_empty())
        .unwrap_or("system:unknown");
    validate_text(actor, 1024, "board_actor_key")?;
    Ok(actor)
}
