//! Read-only local Antigravity desktop conversation catalog reader
//! (`~/.gemini/antigravity/conversation_summaries.db` + `conversations/*.db|.pb`).
//!
//! Guarantees:
//! - Strictly read-only (`SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only=ON; PRAGMA trusted_schema=OFF`),
//!   NEVER writes to Antigravity databases and NEVER copies 100 MB databases to `%TEMP%`.
//! - Excludes subagents (`parent_conversation_id`, `nesting_depth > 0`, `agent_name`), CLI stubs
//!   (`source != ''`), killed trajectories, and phantom summary rows whose backing `.db`/`.pb` file
//!   no longer exists on disk.
//! - Normalizes Go/SQLite timestamp formats (`2026-12-08 18:15:58.1946355+00:00`) into standard
//!   UTC RFC3339 so cross-source sorting and `Date.parse()` remain 100% consistent.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use url::Url;

const SUMMARY_DB_NAME: &str = "conversation_summaries.db";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogConversation {
    pub conversation_id: String,
    pub title: String,
    pub workspace: Option<String>,
    pub step_count: u64,
    pub updated_at: Option<String>,
    pub raw_status: String,
    pub last_user_input_step_index: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogLookupResult {
    /// Verified root persisted conversation in `conversation_summaries.db`.
    Found(CatalogConversation),
    /// Row exists in `conversation_summaries.db` but is a subagent, CLI entry, killed, or deleted on disk.
    ExcludedOrDeleted,
    /// `conversation_summaries.db` was readable and does not contain this conversation ID.
    NotFoundInCatalog,
    /// Catalog directory or `conversation_summaries.db` is absent/unreadable (e.g. isolated mock tests).
    CatalogUnavailable,
}

pub fn is_safe_conversation_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Check whether `<data_dir>/conversations/<cid>.db` or `.pb` exists as a non-empty regular file.
pub fn has_persisted_conversation_file(data_dir: &Path, cid: &str) -> bool {
    if !is_safe_conversation_id(cid) {
        return false;
    }
    let conv_dir = data_dir.join("conversations");
    if !conv_dir.is_dir() {
        return false;
    }
    for ext in ["db", "pb"] {
        let p = conv_dir.join(format!("{cid}.{ext}"));
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.file_type().is_file() && meta.len() > 0 {
                return true;
            }
        }
    }
    false
}

/// Normalize Go SQLite datetime strings (`2026-12-08 18:15:58.1946355+00:00`) and RFC3339 strings
/// (`2026-12-09T12:35:57.810266600Z`) to canonical UTC RFC3339 millisecond timestamps.
pub fn normalize_antigravity_timestamp(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("0001-01-01") {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(
            dt.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        );
    }
    // Go SQLite driver writes `YYYY-MM-DD HH:MM:SS(.frac)+00:00` (space separator instead of 'T')
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 19 && bytes[10] == b' ' {
        let mut candidate = String::with_capacity(trimmed.len() + 1);
        candidate.push_str(&trimmed[..10]);
        candidate.push('T');
        let rest = &trimmed[11..];
        if let Some(stripped) = rest.strip_suffix(" +0000 UTC") {
            candidate.push_str(stripped);
            candidate.push('Z');
        } else if let Some(stripped) = rest.strip_suffix(" UTC") {
            candidate.push_str(stripped);
            candidate.push('Z');
        } else {
            candidate.push_str(rest);
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(&candidate) {
            return Some(
                dt.with_timezone(&Utc)
                    .to_rfc3339_opts(SecondsFormat::Millis, true),
            );
        }
    }
    None
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Extract clean workspace directory names from `file://` URIs (`antigravityWorkspaceLabels` parity).
pub fn extract_workspace_labels<'a, I>(uris: I) -> Option<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut labels: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in uris.into_iter().take(12) {
        if raw.len() > 2048 || labels.len() >= 4 {
            continue;
        }
        let Ok(uri) = Url::parse(raw) else {
            continue;
        };
        if uri.scheme() != "file"
            || !uri.username().is_empty()
            || uri.password().is_some()
            || uri.query().is_some()
            || uri.fragment().is_some()
        {
            continue;
        }
        let Some(last_seg) = uri.path().split('/').rfind(|s| !s.is_empty()) else {
            continue;
        };
        let Some(decoded) = percent_decode_utf8(last_seg) else {
            continue;
        };
        let trimmed = decoded.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > 96
            || trimmed
                .chars()
                .any(|c| matches!(c, '\\' | '/' | ':' | '\u{0000}'..='\u{001f}' | '\u{007f}'))
        {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            labels.push(trimmed.to_string());
        }
    }
    if labels.is_empty() {
        None
    } else {
        Some(labels.join("、"))
    }
}

pub fn extract_workspace_labels_from_json_uris(raw_json: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw_json).ok()?;
    let arr = parsed.as_array()?;
    extract_workspace_labels(arr.iter().filter_map(Value::as_str))
}

pub fn extract_workspace_labels_from_ls_summary(summary: &Value) -> Option<String> {
    let mut uris: Vec<&str> = Vec::new();
    if let Some(arr) = summary.get("workspaces").and_then(Value::as_array) {
        for item in arr.iter().take(4) {
            if let Some(u) = item
                .get("workspaceFolderAbsoluteUri")
                .and_then(Value::as_str)
            {
                uris.push(u);
            }
        }
    }
    if let Some(meta) = summary.get("trajectoryMetadata") {
        if let Some(arr) = meta.get("workspaces").and_then(Value::as_array) {
            for item in arr.iter().take(4) {
                if let Some(u) = item
                    .get("workspaceFolderAbsoluteUri")
                    .and_then(Value::as_str)
                {
                    uris.push(u);
                }
            }
        }
        if let Some(arr) = meta.get("workspaceUris").and_then(Value::as_array) {
            for item in arr.iter().take(4) {
                if let Some(u) = item.as_str() {
                    uris.push(u);
                }
            }
        }
    }
    extract_workspace_labels(uris)
}

/// Filter `GetAllCascadeTrajectories` entries for host listing so subagents & killed stubs
/// never pollute top-level conversation directories, while newly created root conversations remain visible.
pub fn is_root_live_summary_for_listing(cascade_id: &str, summary: &Value) -> bool {
    if !is_safe_conversation_id(cascade_id) {
        return false;
    }
    let Some(obj) = summary.as_object() else {
        return false;
    };
    if obj.get("killed").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if let Some(meta) = obj.get("trajectoryMetadata").and_then(Value::as_object) {
        if meta
            .get("parentConversationId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return false;
        }
        if meta.get("subagentSpec").is_some_and(|v| !v.is_null()) {
            return false;
        }
        if meta.get("nestingDepth").and_then(Value::as_u64).unwrap_or(0) > 0 {
            return false;
        }
        if let Some(root_id) = meta
            .get("rootConversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return root_id == cascade_id;
        }
    }
    // Without explicit trajectoryMetadata, require a non-empty summary title to avoid raw unnamed stubs
    obj.get("summary")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
}

fn open_summary_db_readonly(db_path: &Path) -> Option<Connection> {
    let meta = fs::symlink_metadata(db_path).ok()?;
    if !meta.file_type().is_file() || meta.len() == 0 {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(db_path, flags) {
        Ok(c) => c,
        Err(_) => {
            // Fallback when a stale `-wal` exists without `-shm` on a read-only handle
            let uri_path = db_path.to_string_lossy().replace('\\', "/");
            let encoded = uri_path
                .replace('%', "%25")
                .replace('?', "%3F")
                .replace('#', "%23");
            let prefix = if encoded.starts_with('/') { "file://" } else { "file:///" };
            let uri = format!("{prefix}{encoded}?mode=ro&immutable=1");
            Connection::open_with_flags(
                uri,
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_URI
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .ok()?
        }
    };
    let _ = conn.execute_batch(
        "PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 150;",
    );
    let has_table: Option<String> = conn
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'conversation_summaries'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if has_table.as_deref() != Some("table") {
        return None;
    }
    Some(conn)
}

fn persisted_conversation_stems(data_dir: &Path) -> Option<HashSet<String>> {
    let conv_dir = data_dir.join("conversations");
    if !conv_dir.is_dir() {
        return None;
    }
    let entries = fs::read_dir(&conv_dir).ok()?;
    let mut stems = HashSet::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if let Some(stem) = name_str
            .strip_suffix(".db")
            .or_else(|| name_str.strip_suffix(".pb"))
        {
            if is_safe_conversation_id(stem) {
                stems.insert(stem.to_string());
            }
        }
    }
    Some(stems)
}

fn choose_display_title(title: &str, preview: &str) -> String {
    let t = title.trim();
    if !t.is_empty() {
        t.to_string()
    } else {
        preview.trim().to_string()
    }
}

/// Point-lookup a single conversation in `conversation_summaries.db` (~1.5ms, zero disk writes).
pub fn lookup_catalog_conversation(data_dir: &Path, conversation_id: &str) -> CatalogLookupResult {
    if !is_safe_conversation_id(conversation_id) {
        return CatalogLookupResult::ExcludedOrDeleted;
    }
    let db_path = data_dir.join(SUMMARY_DB_NAME);
    let Some(conn) = open_summary_db_readonly(&db_path) else {
        return CatalogLookupResult::CatalogUnavailable;
    };

    let sql = "SELECT conversation_id,
                      substr(coalesce(title, ''), 1, 256),
                      substr(coalesce(preview, ''), 1, 256),
                      coalesce(step_count, 0),
                      substr(coalesce(last_modified_time, ''), 1, 64),
                      substr(coalesce(workspace_uris, ''), 1, 2048),
                      substr(coalesce(status, ''), 1, 128),
                      coalesce(source, ''),
                      coalesce(agent_name, ''),
                      coalesce(parent_conversation_id, ''),
                      coalesce(nesting_depth, 0),
                      coalesce(killed, 0),
                      coalesce(last_user_input_step_index, -1)
               FROM conversation_summaries
               WHERE conversation_id = ?1";

    let row = conn
        .query_row(sql, [conversation_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
                r.get::<_, i64>(10)?,
                r.get::<_, i64>(11)?,
                r.get::<_, i64>(12)?,
            ))
        })
        .optional();

    let Ok(opt) = row else {
        return CatalogLookupResult::CatalogUnavailable;
    };
    let Some((
        cid,
        title,
        preview,
        step_count,
        lmt,
        ws_uris,
        status,
        source,
        agent_name,
        parent_id,
        nesting_depth,
        killed,
        last_ui_idx,
    )) = opt
    else {
        return CatalogLookupResult::NotFoundInCatalog;
    };

    if !parent_id.trim().is_empty()
        || nesting_depth != 0
        || !source.trim().is_empty()
        || !agent_name.trim().is_empty()
        || killed != 0
    {
        return CatalogLookupResult::ExcludedOrDeleted;
    }

    // When the backing `conversations/` directory exists, require the physical `.db`/`.pb` file
    // so deleted conversations with stale summary rows are not falsely reported as deliverable.
    if data_dir.join("conversations").is_dir() && !has_persisted_conversation_file(data_dir, &cid) {
        return CatalogLookupResult::ExcludedOrDeleted;
    }

    CatalogLookupResult::Found(CatalogConversation {
        conversation_id: cid,
        title: choose_display_title(&title, &preview),
        workspace: extract_workspace_labels_from_json_uris(&ws_uris),
        step_count: step_count.max(0) as u64,
        updated_at: normalize_antigravity_timestamp(&lmt),
        raw_status: if status.trim().is_empty() {
            "CASCADE_RUN_STATUS_NOT_LOADED".to_string()
        } else {
            status
        },
        last_user_input_step_index: if last_ui_idx >= 0 {
            Some(last_ui_idx as u64)
        } else {
            None
        },
    })
}

/// List all valid, non-killed root conversations from `conversation_summaries.db` (~7ms, zero disk writes).
pub fn list_catalog_root_conversations(data_dir: &Path) -> Option<Vec<CatalogConversation>> {
    let db_path = data_dir.join(SUMMARY_DB_NAME);
    let conn = open_summary_db_readonly(&db_path)?;
    let persisted = persisted_conversation_stems(data_dir);

    let sql = "SELECT conversation_id,
                      substr(coalesce(title, ''), 1, 256),
                      substr(coalesce(preview, ''), 1, 256),
                      coalesce(step_count, 0),
                      substr(coalesce(last_modified_time, ''), 1, 64),
                      substr(coalesce(workspace_uris, ''), 1, 2048),
                      substr(coalesce(status, ''), 1, 128),
                      coalesce(last_user_input_step_index, -1)
               FROM conversation_summaries
               WHERE coalesce(parent_conversation_id, '') = ''
                 AND coalesce(nesting_depth, 0) = 0
                 AND coalesce(source, '') = ''
                 AND coalesce(agent_name, '') = ''
                 AND coalesce(killed, 0) = 0";

    let mut stmt = conn.prepare(sql).ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })
        .ok()?;

    let mut out = Vec::new();
    for item in rows.flatten() {
        let (cid, title, preview, step_count, lmt, ws_uris, status, last_ui_idx) = item;
        if !is_safe_conversation_id(&cid) {
            continue;
        }
        if let Some(ref stems) = persisted {
            if !stems.contains(&cid) {
                continue;
            }
        }
        out.push(CatalogConversation {
            conversation_id: cid,
            title: choose_display_title(&title, &preview),
            workspace: extract_workspace_labels_from_json_uris(&ws_uris),
            step_count: step_count.max(0) as u64,
            updated_at: normalize_antigravity_timestamp(&lmt),
            raw_status: if status.trim().is_empty() {
                "CASCADE_RUN_STATUS_NOT_LOADED".to_string()
            } else {
                status
            },
            last_user_input_step_index: if last_ui_idx >= 0 {
                Some(last_ui_idx as u64)
            } else {
                None
            },
        });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_go_sqlite_and_rfc3339_timestamps_and_decodes_cjk_workspaces() {
        assert_eq!(
            normalize_antigravity_timestamp("2026-12-08 18:15:58.1946355+00:00").as_deref(),
            Some("2026-12-08T18:15:58.194Z")
        );
        assert_eq!(
            normalize_antigravity_timestamp("2026-12-09T12:35:57.810266600Z").as_deref(),
            Some("2026-12-09T12:35:57.810Z")
        );
        assert_eq!(
            normalize_antigravity_timestamp("0001-01-01 00:00:00+00:00"),
            None
        );

        let ws = extract_workspace_labels_from_json_uris(
            r#"["file:///c%3A/Users/Test/Desktop/%E7%A4%BA%E4%BE%8B%E5%B7%A5%E4%BD%9C%E5%8C%BA","file:///c:/Projects/comm-core"]"#,
        );
        assert_eq!(ws.as_deref(), Some("示例工作区、comm-core"));
    }

    #[test]
    fn reads_root_conversations_excludes_subagents_and_phantoms_and_falls_back_to_preview() {
        let dir = std::env::temp_dir().join(format!(
            "comm-core-ag-catalog-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let conv_dir = dir.join("conversations");
        fs::create_dir_all(&conv_dir).unwrap();
        let db_path = dir.join(SUMMARY_DB_NAME);

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT '',
                preview text NOT NULL DEFAULT '',
                step_count integer NOT NULL DEFAULT 0,
                last_modified_time datetime NOT NULL,
                workspace_uris text NOT NULL DEFAULT '',
                status text NOT NULL DEFAULT '',
                source text NOT NULL DEFAULT '',
                agent_name text NOT NULL DEFAULT '',
                parent_conversation_id text NOT NULL DEFAULT '',
                nesting_depth integer NOT NULL DEFAULT 0,
                killed numeric NOT NULL DEFAULT 0,
                last_user_input_step_index integer NOT NULL DEFAULT -1
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            (
                "11111111-1111-4111-8111-111111111111",
                "主维护对话",
                "主维护对话",
                14000i64,
                "2026-12-08 18:15:58.1946355+00:00",
                r#"["file:///c:/Work/demo"]"#,
                "CASCADE_RUN_STATUS_IDLE",
                "",
                "",
                "",
                0i64,
                0i64,
                13990i64,
            ),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            (
                "22222222-2222-4222-8222-222222222222",
                "",
                "Legacy Preview Title",
                24i64,
                "2026-10-01 09:00:00.000+00:00",
                "[]",
                "CASCADE_RUN_STATUS_IDLE",
                "",
                "",
                "",
                0i64,
                0i64,
                20i64,
            ),
        )
        .unwrap();
        // Subagent row (must be excluded)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            (
                "33333333-3333-4333-8333-333333333333",
                "",
                "",
                30i64,
                "2026-12-08 18:20:00+00:00",
                "[]",
                "CASCADE_RUN_STATUS_IDLE",
                "",
                "monitor",
                "11111111-1111-4111-8111-111111111111",
                1i64,
                1i64,
                -1i64,
            ),
        )
        .unwrap();
        // Phantom row without backing .db file (must be excluded)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            (
                "44444444-4444-4444-8444-444444444444",
                "已删历史对话",
                "已删历史对话",
                10i64,
                "2026-12-01 00:00:00+00:00",
                "[]",
                "CASCADE_RUN_STATUS_IDLE",
                "",
                "",
                "",
                0i64,
                0i64,
                8i64,
            ),
        )
        .unwrap();
        drop(conn);

        fs::write(
            conv_dir.join("11111111-1111-4111-8111-111111111111.db"),
            b"sqlite-placeholder",
        )
        .unwrap();
        fs::write(
            conv_dir.join("22222222-2222-4222-8222-222222222222.db"),
            b"sqlite-placeholder",
        )
        .unwrap();
        fs::write(
            conv_dir.join("33333333-3333-4333-8333-333333333333.db"),
            b"sqlite-placeholder",
        )
        .unwrap();

        match lookup_catalog_conversation(&dir, "11111111-1111-4111-8111-111111111111") {
            CatalogLookupResult::Found(c) => {
                assert_eq!(c.title, "主维护对话");
                assert_eq!(c.step_count, 14000);
                assert_eq!(c.workspace.as_deref(), Some("demo"));
                assert_eq!(c.updated_at.as_deref(), Some("2026-12-08T18:15:58.194Z"));
                assert_eq!(c.last_user_input_step_index, Some(13990));
            }
            other => panic!("expected Found, got {other:?}"),
        }
        assert_eq!(
            lookup_catalog_conversation(&dir, "33333333-3333-4333-8333-333333333333"),
            CatalogLookupResult::ExcludedOrDeleted
        );
        assert_eq!(
            lookup_catalog_conversation(&dir, "44444444-4444-4444-8444-444444444444"),
            CatalogLookupResult::ExcludedOrDeleted
        );
        assert_eq!(
            lookup_catalog_conversation(&dir, "99999999-9999-4999-8999-999999999999"),
            CatalogLookupResult::NotFoundInCatalog
        );

        let listed = list_catalog_root_conversations(&dir).unwrap();
        assert_eq!(listed.len(), 2);
        let legacy = listed
            .iter()
            .find(|c| c.conversation_id == "22222222-2222-4222-8222-222222222222")
            .unwrap();
        assert_eq!(legacy.title, "Legacy Preview Title");

        assert!(is_root_live_summary_for_listing(
            "root-1",
            &json!({ "summary": "New Chat", "trajectoryMetadata": { "rootConversationId": "root-1" } })
        ));
        assert!(!is_root_live_summary_for_listing(
            "sub-1",
            &json!({ "summary": "", "trajectoryMetadata": { "rootConversationId": "root-1" } })
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
