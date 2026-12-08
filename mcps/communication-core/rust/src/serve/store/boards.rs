use super::{CoreStore, StoreError, StoreResult};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashSet;

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_MEMBERS: i64 = 128;

macro_rules! board_enum {
    ($name:ident { $($variant:ident => $stored:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $stored)] $variant),+
        }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $stored),+ }
            }
        }

        impl rusqlite::types::FromSql for $name {
            fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
                match value.as_str()? {
                    $($stored => Ok(Self::$variant),)+
                    _ => Err(rusqlite::types::FromSqlError::Other(
                        std::io::Error::new(std::io::ErrorKind::InvalidData, concat!("invalid ", stringify!($name))).into(),
                    )),
                }
            }
        }
    };
}

mod files;
mod lifecycle;
mod posts;
mod queues;
mod sync;
pub use files::*;
pub use lifecycle::*;
pub use posts::*;
pub use queues::*;
pub use sync::*;

board_enum!(BoardStatus { Active => "active", Archived => "archived" });
board_enum!(BoardArchiveReason { ManualDissolve => "manual_dissolve", AutoInactive31d => "auto_inactive_31d" });
board_enum!(BoardArchiveFormat { Dir => "dir", TarGz => "tar_gz" });
board_enum!(BoardSubscriptionState { Active => "active", Unsubscribed => "unsubscribed" });
board_enum!(BoardDeliveryMode { Poll => "poll", Event => "event" });
board_enum!(BoardFilterMode { All => "all", Only => "only", Mute => "mute" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardIdentity {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    pub conversation_id: String,
}

impl BoardIdentity {
    pub fn key(&self) -> StoreResult<String> {
        validate_machine(&self.machine_id)?;
        validate_identity_part(&self.host, 64, "board_host")?;
        validate_identity_part(&self.surface, 64, "board_surface")?;
        validate_identity_part(&self.conversation_id, 256, "board_conversation_id")?;
        Ok(serde_json::to_string(&[
            &self.machine_id,
            &self.host,
            &self.surface,
            &self.conversation_id,
        ])?)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardSettings {
    pub default_file_sync_machines: Vec<String>,
    pub auto_archive_days: i64,
    pub default_poll_interval_sec: i64,
}

impl Default for BoardSettings {
    fn default() -> Self {
        Self {
            default_file_sync_machines: vec!["*".to_owned()],
            auto_archive_days: 31,
            default_poll_interval_sec: 90,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoardSettingsPatch {
    pub default_file_sync_machines: Option<Vec<String>>,
    pub auto_archive_days: Option<i64>,
    pub default_poll_interval_sec: Option<i64>,
}

impl BoardSettings {
    fn normalize(mut self) -> StoreResult<Self> {
        self.default_file_sync_machines = normalized_strings(
            &self.default_file_sync_machines,
            128,
            128,
            "default_file_sync_machines",
        )?;
        let machines = &self.default_file_sync_machines;
        if machines.is_empty()
            || (machines.len() > 1 && machines.iter().any(|machine| machine == "*"))
        {
            return Err(StoreError::Invalid("default_file_sync_machines"));
        }
        for machine in machines.iter().filter(|machine| *machine != "*") {
            validate_machine(machine)?;
        }
        number(self.auto_archive_days, 1, 3650, "auto_archive_days")?;
        number(
            self.default_poll_interval_sec,
            60,
            3600,
            "default_poll_interval_sec",
        )?;
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Board {
    pub board_id: String,
    pub host_machine_id: String,
    pub title: String,
    pub status: BoardStatus,
    pub state_version: i64,
    pub meta_version: i64,
    pub archive_version: i64,
    pub archive_reason: Option<BoardArchiveReason>,
    pub archive_format: BoardArchiveFormat,
    pub settings: BoardSettings,
    pub board_seq: i64,
    pub creator_key: String,
    pub created_at: String,
    pub last_active_at: String,
    pub archived_at: Option<String>,
    pub dissolved_by_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BoardCreate<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub title: &'a str,
    pub settings: BoardSettings,
    pub creator: &'a BoardIdentity,
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardMember {
    pub board_id: String,
    pub member_key: String,
    #[serde(flatten)]
    pub address: BoardIdentity,
    pub identity: BoardIdentity,
    pub subscription_state: BoardSubscriptionState,
    pub delivery_mode: BoardDeliveryMode,
    pub filter_mode: BoardFilterMode,
    pub filter_targets: Vec<String>,
    pub last_read_seq: i64,
    pub last_notified_seq: i64,
    pub joined_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardMemberChange {
    pub member: BoardMember,
    pub changed: bool,
}

#[derive(Debug, Clone)]
pub struct BoardMemberUpsert<'a> {
    pub board_id: &'a str,
    pub host_machine_id: &'a str,
    pub identity: &'a BoardIdentity,
    pub subscription_state: BoardSubscriptionState,
    pub delivery_mode: BoardDeliveryMode,
    pub filter_mode: BoardFilterMode,
    pub filter_targets: &'a [String],
    pub now_iso: &'a str,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoardMemberPreferencesPatch {
    pub delivery_mode: Option<BoardDeliveryMode>,
    pub filter_mode: Option<BoardFilterMode>,
    pub filter_targets: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy)]
pub enum BoardCursor {
    Read,
    Notified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardListItem {
    #[serde(flatten)]
    pub board: Board,
    pub subscription_state: BoardSubscriptionState,
    pub delivery_mode: BoardDeliveryMode,
    pub last_read_seq: i64,
    pub unread_count: i64,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardListPage {
    pub items: Vec<BoardListItem>,
    pub total: i64,
    pub next_offset: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardDirectoryItem {
    #[serde(flatten)]
    pub board: Board,
    pub is_member: bool,
    pub member_count: i64,
    pub subscription_state: Option<BoardSubscriptionState>,
    pub delivery_mode: Option<BoardDeliveryMode>,
    pub last_read_seq: i64,
    pub unread_count: i64,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardDirectoryPage {
    pub items: Vec<BoardDirectoryItem>,
    pub total: i64,
    pub next_offset: Option<i64>,
}

impl CoreStore {
    pub fn get_board(&self, board_id: &str) -> StoreResult<Option<Board>> {
        validate_board_id(board_id)?;
        select_board(&self.conn, board_id)
    }

    pub fn list_host_boards(&self, host_machine_id: &str, limit: i64) -> StoreResult<Vec<Board>> {
        validate_machine(host_machine_id)?;
        let cap = limit.clamp(1, 256);
        let mut stmt = self.conn.prepare(
            "SELECT * FROM boards WHERE host_machine_id = ?1 ORDER BY last_active_at DESC, board_id ASC LIMIT ?2",
        )?;
        rows(&mut stmt, params![host_machine_id, cap], decode_board)
    }

    pub fn create_board(&mut self, input: BoardCreate<'_>) -> StoreResult<Board> {
        validate_board_id(input.board_id)?;
        validate_machine(input.host_machine_id)?;
        let title = board_title(input.title)?;
        let creator_key = input.creator.key()?;
        validate_timestamp(input.now_iso)?;
        if input.creator.machine_id != input.host_machine_id {
            return Err(StoreError::Conflict("board_host_mismatch"));
        }
        let settings = serde_json::to_string(&input.settings.normalize()?)?;
        self.transaction(|store| {
        let conn = &store.conn;
        if has_tombstone(conn, input.board_id)? {
            return Err(StoreError::Conflict("board_deleted_tombstone"));
        }
        if select_board(conn, input.board_id)?.is_some() {
            return Err(StoreError::Conflict("board_already_exists"));
        }
        conn.execute(
            "INSERT INTO boards (board_id, host_machine_id, title, status, settings_json, creator_key, created_at, last_active_at)
             VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?6, ?6)",
            params![input.board_id, input.host_machine_id, title, settings, creator_key, input.now_iso],
        )?;
        insert_member(conn, &BoardMemberUpsert {
            board_id: input.board_id,
            host_machine_id: input.host_machine_id,
            identity: input.creator,
            subscription_state: BoardSubscriptionState::Active,
            delivery_mode: BoardDeliveryMode::Poll,
            filter_mode: BoardFilterMode::All,
            filter_targets: &[],
            now_iso: input.now_iso,
        }, &creator_key, "[]")?;
        require_board(conn, input.board_id)
        })
    }

    pub fn list_boards_for_member(
        &self,
        member: &BoardIdentity,
        status: Option<BoardStatus>,
        limit: i64,
        offset: i64,
    ) -> StoreResult<BoardListPage> {
        let member_key = member.key()?;
        number(limit, 1, 100, "board_list_limit")?;
        number(offset, 0, MAX_SAFE_INTEGER, "board_list_offset")?;
        let select_page = |conn: &Connection| -> StoreResult<BoardListPage> {
            let filter = status.map(BoardStatus::as_str);
            let total = conn.query_row(
                "SELECT COUNT(*) FROM boards AS board JOIN board_members AS member USING (board_id)
             WHERE member.member_key = ?1 AND (?2 IS NULL OR board.status = ?2)",
                params![member_key, filter],
                |row| row.get(0),
            )?;
            let items = {
                let mut stmt = conn.prepare(
                "SELECT board.*, member.subscription_state, member.delivery_mode, member.last_read_seq,
                    (SELECT MAX(last_synced_at) FROM board_sync_state WHERE board_id = board.board_id) AS last_synced_at
                 FROM boards AS board JOIN board_members AS member USING (board_id)
                 WHERE member.member_key = ?1 AND (?2 IS NULL OR board.status = ?2)
                 ORDER BY board.last_active_at DESC, board.board_id ASC LIMIT ?3 OFFSET ?4",
            )?;
                rows(
                    &mut stmt,
                    params![member_key, filter, limit, offset],
                    |row| {
                        let board = decode_board(row)?;
                        let subscription_state = row.get("subscription_state")?;
                        let last_read_seq: i64 = row.get("last_read_seq")?;
                        Ok(BoardListItem {
                            unread_count: if subscription_state == BoardSubscriptionState::Active {
                                (board.board_seq - last_read_seq).max(0)
                            } else {
                                0
                            },
                            delivery_mode: row.get("delivery_mode")?,
                            board,
                            subscription_state,
                            last_read_seq,
                            last_synced_at: row.get("last_synced_at")?,
                        })
                    },
                )?
            };
            let end = offset + items.len() as i64;
            Ok(BoardListPage {
                items,
                total,
                next_offset: (end < total).then_some(end),
            })
        };
        if !self.conn.is_autocommit() {
            return select_page(&self.conn);
        }
        let tx = self.conn.unchecked_transaction()?;
        let page = select_page(&tx)?;
        tx.commit()?;
        Ok(page)
    }

    pub fn count_active_board_members(&self, board_id: &str) -> StoreResult<i64> {
        validate_board_id(board_id)?;
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM board_members WHERE board_id = ?1 AND subscription_state = 'active'",
            params![board_id],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    /// Super-admin board directory listing: returns all boards stored locally, annotated with
    /// active `member_count` and whether `viewer` is currently an active member (`is_member`).
    /// Unjoined boards expose `subscription_state = None`, `delivery_mode = None`, `unread_count = 0`.
    pub fn list_all_boards_for_viewer(
        &self,
        viewer: &BoardIdentity,
        status: Option<BoardStatus>,
        limit: i64,
        offset: i64,
    ) -> StoreResult<BoardDirectoryPage> {
        let viewer_key = viewer.key()?;
        number(limit, 1, 100, "board_list_limit")?;
        number(offset, 0, MAX_SAFE_INTEGER, "board_list_offset")?;
        let select_page = |conn: &Connection| -> StoreResult<BoardDirectoryPage> {
            let filter = status.map(BoardStatus::as_str);
            let total: i64 = conn.query_row(
                "SELECT COUNT(*) FROM boards AS board WHERE (?1 IS NULL OR board.status = ?1)",
                params![filter],
                |row| row.get(0),
            )?;
            let items = {
                let mut stmt = conn.prepare(
                    "SELECT board.*,
                        member.subscription_state AS member_subscription_state,
                        member.delivery_mode AS member_delivery_mode,
                        member.last_read_seq AS member_last_read_seq,
                        (SELECT COUNT(*) FROM board_members WHERE board_id = board.board_id AND subscription_state = 'active') AS member_count,
                        (SELECT MAX(last_synced_at) FROM board_sync_state WHERE board_id = board.board_id) AS last_synced_at
                     FROM boards AS board
                     LEFT JOIN board_members AS member
                       ON member.board_id = board.board_id AND member.member_key = ?1
                     WHERE (?2 IS NULL OR board.status = ?2)
                     ORDER BY board.last_active_at DESC, board.board_id ASC
                     LIMIT ?3 OFFSET ?4",
                )?;
                rows(
                    &mut stmt,
                    params![viewer_key, filter, limit, offset],
                    |row| {
                        let board = decode_board(row)?;
                        let subscription_state: Option<BoardSubscriptionState> =
                            row.get("member_subscription_state")?;
                        let delivery_mode: Option<BoardDeliveryMode> =
                            row.get("member_delivery_mode")?;
                        let last_read_seq: i64 =
                            row.get::<_, Option<i64>>("member_last_read_seq")?.unwrap_or(0);
                        let member_count: i64 = row.get("member_count")?;
                        let is_member = subscription_state == Some(BoardSubscriptionState::Active);
                        Ok(BoardDirectoryItem {
                            unread_count: if is_member {
                                (board.board_seq - last_read_seq).max(0)
                            } else {
                                0
                            },
                            is_member,
                            member_count,
                            delivery_mode,
                            subscription_state,
                            last_read_seq,
                            last_synced_at: row.get("last_synced_at")?,
                            board,
                        })
                    },
                )?
            };
            let end = offset + items.len() as i64;
            Ok(BoardDirectoryPage {
                items,
                total,
                next_offset: (end < total).then_some(end),
            })
        };
        if !self.conn.is_autocommit() {
            return select_page(&self.conn);
        }
        let tx = self.conn.unchecked_transaction()?;
        let page = select_page(&tx)?;
        tx.commit()?;
        Ok(page)
    }

    pub fn get_board_member(
        &self,
        board_id: &str,
        member_key: &str,
    ) -> StoreResult<Option<BoardMember>> {
        validate_board_id(board_id)?;
        validate_text(member_key, 1024, "board_member_key")?;
        select_member(&self.conn, board_id, member_key)
    }

    pub fn list_board_members(
        &self,
        board_id: &str,
        active_only: bool,
    ) -> StoreResult<Vec<BoardMember>> {
        validate_board_id(board_id)?;
        select_members(&self.conn, board_id, active_only)
    }

    pub fn upsert_board_member(
        &mut self,
        input: BoardMemberUpsert<'_>,
    ) -> StoreResult<BoardMemberChange> {
        validate_board_id(input.board_id)?;
        let key = input.identity.key()?;
        validate_timestamp(input.now_iso)?;
        let filter_json = serde_json::to_string(&normalized_strings(
            input.filter_targets,
            256,
            1024,
            "filter_targets",
        )?)?;
        self.transaction(|store| {
        let conn = &store.conn;
        let board = require_board(conn, input.board_id)?;
        check_host(&board.host_machine_id, input.host_machine_id)?;
        let changed = if let Some(existing) = select_member(conn, input.board_id, &key)? {
            if existing.subscription_state == input.subscription_state {
                false
            } else {
                conn.execute(
                    "UPDATE board_members SET subscription_state = ?3 WHERE board_id = ?1 AND member_key = ?2",
                    params![input.board_id, key, input.subscription_state.as_str()],
                )?;
                true
            }
        } else {
            insert_member(conn, &input, &key, &filter_json)?;
            true
        };
        if changed {
            let next = increment(board.meta_version, "board_meta_version_overflow")?;
            conn.execute("UPDATE boards SET meta_version = ?2 WHERE board_id = ?1", params![input.board_id, next])?;
        }
        let member = require_member(conn, input.board_id, &key)?;
        Ok(BoardMemberChange { member, changed })
        })
    }

    pub fn patch_board_member_preferences(
        &mut self,
        board_id: &str,
        member: &BoardIdentity,
        patch: BoardMemberPreferencesPatch,
    ) -> StoreResult<BoardMember> {
        validate_board_id(board_id)?;
        let key = member.key()?;
        self.transaction(|store| {
        let conn = &store.conn;
        let current = require_member(conn, board_id, &key)?;
        let delivery = patch.delivery_mode.unwrap_or(current.delivery_mode);
        let filter = patch.filter_mode.unwrap_or(current.filter_mode);
        let targets = match patch.filter_targets {
            Some(values) => normalized_strings(&values, 256, 1024, "filter_targets")?,
            None => current.filter_targets,
        };
        conn.execute(
            "UPDATE board_members SET delivery_mode = ?3, filter_mode = ?4, filter_targets_json = ?5
             WHERE board_id = ?1 AND member_key = ?2",
            params![board_id, key, delivery.as_str(), filter.as_str(), serde_json::to_string(&targets)?],
        )?;
        require_member(conn, board_id, &key)
        })
    }

    pub fn advance_board_member_cursor(
        &mut self,
        board_id: &str,
        member: &BoardIdentity,
        cursor: BoardCursor,
        seq: i64,
    ) -> StoreResult<Option<BoardMember>> {
        validate_board_id(board_id)?;
        let key = member.key()?;
        number(seq, 0, MAX_SAFE_INTEGER, "board_cursor_seq")?;
        let sql = match cursor {
            BoardCursor::Read => "UPDATE board_members SET last_read_seq = MAX(last_read_seq, ?3) WHERE board_id = ?1 AND member_key = ?2",
            BoardCursor::Notified => "UPDATE board_members SET last_notified_seq = MAX(last_notified_seq, ?3) WHERE board_id = ?1 AND member_key = ?2",
        };
        self.transaction(|store| {
            store.conn.execute(sql, params![board_id, key, seq])?;
            select_member(&store.conn, board_id, &key)
        })
    }

    pub fn patch_board_settings(
        &mut self,
        board_id: &str,
        host_machine_id: &str,
        patch: BoardSettingsPatch,
    ) -> StoreResult<Board> {
        validate_board_id(board_id)?;
        self.transaction(|store| {
            let conn = &store.conn;
            let current = require_board(conn, board_id)?;
            check_host(&current.host_machine_id, host_machine_id)?;
            let next = BoardSettings {
                default_file_sync_machines: patch
                    .default_file_sync_machines
                    .unwrap_or(current.settings.default_file_sync_machines),
                auto_archive_days: patch
                    .auto_archive_days
                    .unwrap_or(current.settings.auto_archive_days),
                default_poll_interval_sec: patch
                    .default_poll_interval_sec
                    .unwrap_or(current.settings.default_poll_interval_sec),
            }
            .normalize()?;
            conn.execute(
                "UPDATE boards SET settings_json = ?2, meta_version = ?3 WHERE board_id = ?1",
                params![
                    board_id,
                    serde_json::to_string(&next)?,
                    increment(current.meta_version, "board_meta_version_overflow")?
                ],
            )?;
            require_board(conn, board_id)
        })
    }
}

fn decode_board(row: &Row<'_>) -> rusqlite::Result<Board> {
    Ok(Board {
        board_id: row.get("board_id")?,
        host_machine_id: row.get("host_machine_id")?,
        title: row.get("title")?,
        status: row.get("status")?,
        state_version: row.get("state_version")?,
        meta_version: row.get("meta_version")?,
        archive_version: row.get("archive_version")?,
        archive_reason: row.get("archive_reason")?,
        archive_format: row.get("archive_format")?,
        settings: json_column(row, "settings_json")?,
        board_seq: row.get("board_seq")?,
        creator_key: row.get("creator_key")?,
        created_at: row.get("created_at")?,
        last_active_at: row.get("last_active_at")?,
        archived_at: row.get("archived_at")?,
        dissolved_by_key: row.get("dissolved_by_key")?,
    })
}

fn select_board(conn: &Connection, board_id: &str) -> StoreResult<Option<Board>> {
    Ok(conn
        .query_row(
            "SELECT * FROM boards WHERE board_id = ?1",
            [board_id],
            decode_board,
        )
        .optional()?)
}

fn has_tombstone(conn: &Connection, board_id: &str) -> StoreResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM board_tombstones WHERE board_id = ?1)",
        [board_id],
        |row| row.get(0),
    )?)
}

fn require_board(conn: &Connection, board_id: &str) -> StoreResult<Board> {
    match select_board(conn, board_id)? {
        Some(board) => Ok(board),
        None if has_tombstone(conn, board_id)? => {
            Err(StoreError::Conflict("board_deleted_tombstone"))
        }
        None => Err(StoreError::Invalid("board_not_found")),
    }
}

fn decode_member(row: &Row<'_>) -> rusqlite::Result<BoardMember> {
    let identity = BoardIdentity {
        machine_id: row.get("machine_id")?,
        host: row.get("host")?,
        surface: row.get("surface")?,
        conversation_id: row.get("conversation_id")?,
    };
    Ok(BoardMember {
        board_id: row.get("board_id")?,
        member_key: row.get("member_key")?,
        address: identity.clone(),
        identity,
        subscription_state: row.get("subscription_state")?,
        delivery_mode: row.get("delivery_mode")?,
        filter_mode: row.get("filter_mode")?,
        filter_targets: json_column(row, "filter_targets_json")?,
        last_read_seq: row.get("last_read_seq")?,
        last_notified_seq: row.get("last_notified_seq")?,
        joined_at: row.get("joined_at")?,
    })
}

fn select_member(
    conn: &Connection,
    board_id: &str,
    member_key: &str,
) -> StoreResult<Option<BoardMember>> {
    Ok(conn
        .query_row(
            "SELECT * FROM board_members WHERE board_id = ?1 AND member_key = ?2",
            params![board_id, member_key],
            decode_member,
        )
        .optional()?)
}

fn select_members(
    conn: &Connection,
    board_id: &str,
    active_only: bool,
) -> StoreResult<Vec<BoardMember>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM board_members WHERE board_id = ?1 AND (NOT ?2 OR subscription_state = 'active')
         ORDER BY joined_at ASC, member_key ASC",
    )?;
    rows(&mut stmt, params![board_id, active_only], decode_member)
}

fn require_member(conn: &Connection, board_id: &str, member_key: &str) -> StoreResult<BoardMember> {
    select_member(conn, board_id, member_key)?.ok_or(StoreError::Invalid("board_member_not_found"))
}

fn insert_member(
    conn: &Connection,
    input: &BoardMemberUpsert<'_>,
    key: &str,
    filter_json: &str,
) -> StoreResult<()> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM board_members WHERE board_id = ?1",
        [input.board_id],
        |row| row.get(0),
    )?;
    if count >= MAX_MEMBERS {
        return Err(StoreError::Conflict("board_member_limit"));
    }
    conn.execute(
        "INSERT INTO board_members (board_id, member_key, machine_id, host, surface, conversation_id,
            subscription_state, delivery_mode, filter_mode, filter_targets_json, joined_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![input.board_id, key, input.identity.machine_id, input.identity.host, input.identity.surface,
            input.identity.conversation_id, input.subscription_state.as_str(), input.delivery_mode.as_str(),
            input.filter_mode.as_str(), filter_json, input.now_iso],
    )?;
    Ok(())
}

fn json_column<T: DeserializeOwned>(row: &Row<'_>, name: &str) -> rusqlite::Result<T> {
    let index = row.as_ref().column_index(name)?;
    let text: String = row.get(index)?;
    serde_json::from_str(&text).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn rows<T>(
    stmt: &mut rusqlite::Statement<'_>,
    params: impl rusqlite::Params,
    decode: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> StoreResult<Vec<T>> {
    Ok(stmt
        .query_map(params, decode)?
        .collect::<rusqlite::Result<_>>()?)
}

fn validate_board_id(value: &str) -> StoreResult<()> {
    if safe_id(value) && !value.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Ok(())
    } else {
        Err(StoreError::Invalid("board_id"))
    }
}

fn safe_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 128
        && bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn validate_machine(value: &str) -> StoreResult<()> {
    validate_identity_part(value, 128, "board_machine_id")
}

fn check_host(host: &str, claimed: &str) -> StoreResult<()> {
    validate_machine(claimed)?;
    if host == claimed {
        Ok(())
    } else {
        Err(StoreError::Conflict("board_host_mismatch"))
    }
}

fn validate_identity_part(value: &str, max: usize, name: &'static str) -> StoreResult<()> {
    validate_text(value, max, name)?;
    if value == "*" || value != value.trim() {
        Err(StoreError::Invalid(name))
    } else {
        Ok(())
    }
}

fn validate_text(value: &str, max: usize, name: &'static str) -> StoreResult<()> {
    if value.len() > max || value.trim().is_empty() || value.chars().any(char::is_control) {
        Err(StoreError::Invalid(name))
    } else {
        Ok(())
    }
}

fn validate_timestamp(value: &str) -> StoreResult<()> {
    validate_text(value, 64, "board_timestamp")?;
    chrono::DateTime::parse_from_rfc3339(value)
        .map_err(|_| StoreError::Invalid("board_timestamp"))?;
    Ok(())
}

fn board_title(title: &str) -> StoreResult<&str> {
    validate_text(title, 512, "board_title")?;
    let title = title.trim();
    if title.chars().count() > 128 {
        Err(StoreError::Invalid("board_title"))
    } else {
        Ok(title)
    }
}

fn number(value: i64, min: i64, max: i64, field: &'static str) -> StoreResult<i64> {
    if (min..=max).contains(&value) {
        Ok(value)
    } else {
        Err(StoreError::Invalid(field))
    }
}

fn increment(value: i64, error: &'static str) -> StoreResult<i64> {
    if (0..MAX_SAFE_INTEGER).contains(&value) {
        Ok(value + 1)
    } else {
        Err(StoreError::Conflict(error))
    }
}

fn normalized_strings(
    values: &[String],
    max_items: usize,
    max_bytes: usize,
    field: &'static str,
) -> StoreResult<Vec<String>> {
    if values.len() > max_items {
        return Err(StoreError::Invalid(field));
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in values {
        validate_text(value, max_bytes, field)?;
        if seen.insert(value.as_str()) {
            result.push(value.clone());
        }
    }
    Ok(result)
}
