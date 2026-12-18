//! Communication Board engine (`communication_board` — all 13 actions).
//! Backs directly onto Codex M1 `CoreStore` board tables with upload-root validation
//! and owner-approved direct access from local shared host facades.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::serve::config::PrincipalConfig;
use crate::serve::engine::auth::{
    default_surface_for_host, is_local_shared_host_principal, sha256_hex,
};
use crate::serve::engine::contacts::resolve_contact_alias;
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::CoreEngine;
use crate::serve::store::{
    Board, BoardArchive, BoardArchiveReason, BoardCreate, BoardDelete, BoardDeliveryMode,
    BoardFileLocalStatus, BoardFileSyncTarget, BoardFilterMode, BoardIdentity, BoardMember,
    BoardMemberPreferencesPatch, BoardMemberUpsert, BoardPost, BoardPostAppend, BoardPostDraft,
    BoardPostFile, BoardPostFileWork, BoardSettings, BoardSettingsPatch, BoardStatus,
    BoardSubscriptionState, ContactTarget, StoreIdentity,
};

pub(crate) const MAX_BOARD_FILE_BYTES: usize = 15 * 1024 * 1024;

pub(crate) fn sanitize_board_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(
                c,
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
                    | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            ) || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    let safe_prefix = crate::serve::engine::auth::safe_utf8_prefix(trimmed, 100)
        .trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    let stem = safe_prefix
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
    if safe_prefix.is_empty() || safe_prefix == "." || safe_prefix == ".." || windows_device {
        "file.bin".to_string()
    } else {
        safe_prefix.to_string()
    }
}

pub(crate) fn board_file_rel_path(
    board_id: &str,
    file_id: &str,
    safe_name: &str,
    archived: bool,
) -> String {
    let clean = sanitize_board_file_name(safe_name);
    if archived {
        format!("boards/.archived/{board_id}/files/{file_id}_{clean}")
    } else {
        format!("boards/{board_id}/files/{file_id}_{clean}")
    }
}

pub(crate) fn make_board_attachment_name(board_id: &str, file_id: &str) -> String {
    format!("{board_id}__{file_id}")
}

pub(crate) fn parse_board_attachment_name(name: &str) -> Option<(String, String)> {
    let (board_id, file_id) = name.split_once("__")?;
    if board_id.is_empty()
        || file_id.is_empty()
        || validate_board_id_format(board_id).is_err()
        || !is_safe_board_file_id(file_id)
    {
        return None;
    }
    Some((board_id.to_string(), file_id.to_string()))
}

pub(crate) fn is_safe_board_file_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !matches!(value, "." | "..")
        && !value.contains("..")
}

pub(crate) fn is_machine_targeted_for_file(sync_machines: &[String], machine_id: &str) -> bool {
    sync_machines
        .iter()
        .any(|m| m == "*" || m == machine_id)
}

fn is_safe_relative_posix_path(rel_path: &str) -> bool {
    if rel_path.is_empty() || rel_path.len() > 512 || rel_path.contains('\\') {
        return false;
    }
    if matches!(rel_path.as_bytes(), [first, b':', ..] if first.is_ascii_alphabetic()) {
        return false;
    }
    !rel_path
        .split('/')
        .any(|seg| matches!(seg, "" | "." | ".."))
}

pub(crate) fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn verify_regular_file_within_root(candidate: &Path, allowed_root: &Path) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(candidate).ok()?;
    if is_symlink_or_reparse(&meta) || !meta.file_type().is_file() {
        return None;
    }
    let root_meta = fs::symlink_metadata(allowed_root).ok()?;
    if is_symlink_or_reparse(&root_meta) || !root_meta.file_type().is_dir() {
        return None;
    }
    let canon_root = fs::canonicalize(allowed_root).ok()?;
    let canon_cand = fs::canonicalize(candidate).ok()?;
    if canon_cand.starts_with(&canon_root) && canon_cand != canon_root {
        Some(canon_cand)
    } else {
        None
    }
}

pub(crate) fn clean_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

pub(crate) fn board_outbox_dir(state_dir: &Path, local_post_id: &str) -> Option<PathBuf> {
    if !is_safe_board_file_id(local_post_id) {
        return None;
    }
    Some(state_dir.join("boards").join(".outbox").join(local_post_id))
}

pub(crate) fn cleanup_board_outbox_dir(state_dir: &Path, local_post_id: &str) {
    if let Some(dir) = board_outbox_dir(state_dir, local_post_id) {
        if let Ok(meta) = fs::symlink_metadata(&dir) {
            if !is_symlink_or_reparse(&meta) && meta.file_type().is_dir() {
                let _ = fs::remove_dir_all(&dir);
            }
        }
    }
}

fn allowed_board_file_dirs(state_dir: &Path, board_id: &str, archived: bool) -> [PathBuf; 3] {
    let active_dir = state_dir.join("boards").join(board_id).join("files");
    let rust_arch_dir = state_dir
        .join("boards")
        .join(".archived")
        .join(board_id)
        .join("files");
    let node_arch_dir = state_dir
        .join("boards-archive")
        .join(board_id)
        .join("files");
    if archived {
        [rust_arch_dir, node_arch_dir, active_dir]
    } else {
        [active_dir, rust_arch_dir, node_arch_dir]
    }
}

/// Resolve an existing board file strictly within THIS `board_id`'s own `files/` directory
/// (never crossing into another board's files or `.outbox`), supporting:
/// - canonical Node/Rust `boards/<board_id>/files/<file_id>_<safe_name>`
/// - Node archive `boards-archive/<board_id>/files/<file_id>_<safe_name>` and Rust `.archived`
/// - legacy early-Rust `files/<file_id>_<safe_name>`
pub(crate) fn resolve_board_file_disk_path(
    state_dir: &Path,
    board_id: &str,
    file: &BoardPostFile,
    archived: bool,
) -> Option<PathBuf> {
    if validate_board_id_format(board_id).is_err() || !is_safe_board_file_id(&file.file_id) {
        return None;
    }
    let allowed_dirs = allowed_board_file_dirs(state_dir, board_id, archived);
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(5);
    if is_safe_relative_posix_path(&file.rel_path) {
        let boards_prefix = format!("boards/{board_id}/files/");
        let rust_arch_prefix = format!("boards/.archived/{board_id}/files/");
        let node_arch_prefix = format!("boards-archive/{board_id}/files/");
        if file.rel_path.starts_with(&boards_prefix)
            || file.rel_path.starts_with(&rust_arch_prefix)
            || file.rel_path.starts_with(&node_arch_prefix)
        {
            let mut p = state_dir.to_path_buf();
            for seg in file.rel_path.split('/') {
                p.push(seg);
            }
            candidates.push(p);
        } else if file.rel_path.starts_with("files/") {
            let mut p = state_dir.join("boards").join(board_id);
            for seg in file.rel_path.split('/') {
                p.push(seg);
            }
            candidates.push(p);
        }
    }
    let stored_name = format!("{}_{}", file.file_id, sanitize_board_file_name(&file.safe_name));
    for dir in &allowed_dirs {
        candidates.push(dir.join(&stored_name));
    }
    for cand in candidates {
        for allowed_dir in &allowed_dirs {
            if let Some(verified) = verify_regular_file_within_root(&cand, allowed_dir) {
                return Some(verified);
            }
        }
    }
    None
}

/// Resolve a locally staged board file strictly from `(board_id, file_id, safe_name)` —
/// IGNORING any untrusted wire `rel_path` (prevents cross-board file probing via forged `rel_path`).
pub(crate) fn resolve_board_file_local_by_id(
    state_dir: &Path,
    board_id: &str,
    file_id: &str,
    safe_name: &str,
    archived: bool,
) -> Option<PathBuf> {
    if validate_board_id_format(board_id).is_err() || !is_safe_board_file_id(file_id) {
        return None;
    }
    let stored_name = format!("{file_id}_{}", sanitize_board_file_name(safe_name));
    let allowed_dirs = allowed_board_file_dirs(state_dir, board_id, archived);
    for allowed_dir in &allowed_dirs {
        let cand = allowed_dir.join(&stored_name);
        if let Some(verified) = verify_regular_file_within_root(&cand, allowed_dir) {
            return Some(verified);
        }
    }
    None
}

pub(crate) struct StagedBoardFileOutcome {
    pub local_path: PathBuf,
    pub rel_path: String,
    pub safe_name: String,
    pub bytes: i64,
    pub sha256: String,
    pub existed_before: bool,
}

/// Verify size + SHA-256 of an inbound relay attachment and atomically stage it into
/// `<state_dir>/boards/<board_id>/files/<file_id>_<safe_name>` (or `.archived/...`).
pub(crate) fn stage_remote_board_file_verified(
    state_dir: &Path,
    board_id: &str,
    file_id: &str,
    safe_name: &str,
    source_path: &Path,
    expected_sha256: &str,
    expected_bytes: Option<i64>,
    archived: bool,
) -> Result<StagedBoardFileOutcome, (&'static str, String)> {
    if validate_board_id_format(board_id).is_err() || !is_safe_board_file_id(file_id) {
        return Err(("invalid_input", "board_id 或 file_id 格式无效".to_string()));
    }
    let clean_expected_sha = expected_sha256.trim().to_ascii_lowercase();
    if clean_expected_sha.len() != 64
        || !clean_expected_sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(("invalid_input", "期望附件 SHA-256 格式无效".to_string()));
    }
    let meta = fs::symlink_metadata(source_path)
        .map_err(|e| ("staged_file_missing", format!("读取暂存附件元数据失败: {e}")))?;
    if is_symlink_or_reparse(&meta) || !meta.file_type().is_file() {
        return Err(("invalid_input", "暂存附件必须是常规非符号链接文件".to_string()));
    }
    if meta.len() as usize > MAX_BOARD_FILE_BYTES {
        return Err(("board_file_too_large", "远端交流板附件超过 15 MiB 限制".to_string()));
    }
    let data = fs::read(source_path)
        .map_err(|e| ("staged_file_missing", format!("读取暂存附件失败: {e}")))?;
    if data.len() > MAX_BOARD_FILE_BYTES {
        return Err(("board_file_too_large", "远端交流板附件超过 15 MiB 限制".to_string()));
    }
    let actual_bytes = data.len() as i64;
    if let Some(exp) = expected_bytes {
        if exp >= 0 && actual_bytes != exp {
            return Err((
                "board_file_hash_conflict",
                format!("附件字节数不匹配: expected={exp} actual={actual_bytes}"),
            ));
        }
    }
    let actual_sha = sha256_hex(&data);
    if actual_sha != clean_expected_sha {
        return Err((
            "board_file_hash_conflict",
            "远端交流板附件 SHA-256 校验不匹配".to_string(),
        ));
    }

    let clean_name = sanitize_board_file_name(safe_name);
    let stored_name = format!("{file_id}_{clean_name}");
    let boards_root = state_dir.join("boards");
    let dest_dir = if archived {
        boards_root.join(".archived").join(board_id).join("files")
    } else {
        boards_root.join(board_id).join("files")
    };
    fs::create_dir_all(&dest_dir)
        .map_err(|e| ("storage_temp_error", format!("创建交流板文件目录失败: {e}")))?;
    let dest_dir_meta = fs::symlink_metadata(&dest_dir)
        .map_err(|e| ("storage_temp_error", format!("校验目标目录元数据失败: {e}")))?;
    if is_symlink_or_reparse(&dest_dir_meta) || !dest_dir_meta.file_type().is_dir() {
        return Err(("invalid_input", "目标交流板目录不能是符号链接或重解析点".to_string()));
    }
    let canon_boards_root = fs::canonicalize(&boards_root)
        .map_err(|e| ("storage_temp_error", format!("规范化交流板根目录失败: {e}")))?;
    let canon_dest_dir = fs::canonicalize(&dest_dir)
        .map_err(|e| ("storage_temp_error", format!("规范化目标目录失败: {e}")))?;
    if !canon_dest_dir.starts_with(&canon_boards_root) || canon_dest_dir == canon_boards_root {
        return Err(("invalid_input", "目标交流板目录越界".to_string()));
    }
    let dest_path = canon_dest_dir.join(&stored_name);
    let rel_path = board_file_rel_path(board_id, file_id, &clean_name, archived);

    if let Ok(existing_meta) = fs::symlink_metadata(&dest_path) {
        if is_symlink_or_reparse(&existing_meta) || !existing_meta.file_type().is_file() {
            return Err(("board_file_hash_conflict", "目标路径已存在非正规文件".to_string()));
        }
        let existing_bytes = fs::read(&dest_path)
            .map_err(|e| ("storage_temp_error", format!("校验已落盘附件失败: {e}")))?;
        if existing_bytes.len() == data.len() && sha256_hex(&existing_bytes) == actual_sha {
            return Ok(StagedBoardFileOutcome {
                local_path: dest_path,
                rel_path,
                safe_name: clean_name,
                bytes: actual_bytes,
                sha256: actual_sha,
                existed_before: true,
            });
        }
        return Err((
            "board_file_hash_conflict",
            "同 file_id 已存在不同内容的本地文件，拒绝覆写".to_string(),
        ));
    }

    let tmp_path = dest_dir.join(format!(".tmp_{}_{}", file_id, Uuid::new_v4().simple()));
    if let Err(e) = fs::write(&tmp_path, &data) {
        let _ = fs::remove_file(&tmp_path);
        return Err(("storage_temp_error", format!("写入临时交流板附件失败: {e}")));
    }
    if let Err(e) = fs::rename(&tmp_path, &dest_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(("storage_temp_error", format!("原子落盘交流板附件失败: {e}")));
    }

    Ok(StagedBoardFileOutcome {
        local_path: dest_path,
        rel_path,
        safe_name: clean_name,
        bytes: actual_bytes,
        sha256: actual_sha,
        existed_before: false,
    })
}

/// Normalize requested `sync_machines` (falling back to board default) and resolve concrete
/// remote peer machines that should receive file sync queue entries.
pub(crate) fn compute_board_file_sync_targets(
    board: &Board,
    requested_sync_machines: Option<&Value>,
    local_machine_id: &str,
    members: &[BoardMember],
) -> Result<(Vec<String>, Vec<String>), EngineError> {
    let raw_list: Vec<String> = match requested_sync_machines {
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .map(str::trim)
                    .filter(|v| !v.is_empty() && v.len() <= 128)
                    .ok_or_else(|| EngineError::invalid_input("sync_machines 必须是非空字符串数组"))?;
                if !out.iter().any(|existing| existing == s) {
                    out.push(s.to_string());
                }
            }
            if out.len() > 1 && out.iter().any(|s| s == "*") {
                return Err(EngineError::invalid_input("sync_machines 使用通配符 * 时不能混用具体机器标识"));
            }
            out
        }
        Some(Value::Null) | None => {
            if board.settings.default_file_sync_machines.is_empty() {
                vec!["*".to_string()]
            } else {
                board.settings.default_file_sync_machines.clone()
            }
        }
        Some(_) => return Err(EngineError::invalid_input("sync_machines 必须是字符串数组")),
    };

    let mut concrete_peers: Vec<String> = Vec::new();
    let wildcard = raw_list.iter().any(|m| m == "*");
    for member in members {
        if member.subscription_state != BoardSubscriptionState::Active {
            continue;
        }
        let mid = member.identity.machine_id.as_str();
        if mid.is_empty() || mid == local_machine_id {
            continue;
        }
        if (wildcard || raw_list.iter().any(|m| m == mid))
            && !concrete_peers.iter().any(|existing| existing == mid)
        {
            concrete_peers.push(mid.to_string());
        }
    }
    Ok((raw_list, concrete_peers))
}

/// Project a `BoardPost` for tool responses (`read` / `post`), attaching verified absolute
/// `local_path` when `local_status == ready` and the file physically exists on disk.
/// Never emits a fake `local_path` or false `ready` when the file is absent on local disk.
pub(crate) fn project_board_post_for_api(
    state_dir: &Path,
    board_id: &str,
    local_machine_id: &str,
    is_host_machine: bool,
    archived: bool,
    post: &BoardPost,
) -> Value {
    let files_json: Vec<Value> = post
        .files
        .iter()
        .map(|file| {
            let disk_path = if file.local_status == BoardFileLocalStatus::Ready {
                resolve_board_file_disk_path(state_dir, board_id, file, archived)
            } else {
                None
            };
            let effective_status = if file.local_status == BoardFileLocalStatus::Ready && disk_path.is_none() {
                if is_host_machine {
                    BoardFileLocalStatus::Failed
                } else if is_machine_targeted_for_file(&file.sync_machines, local_machine_id) {
                    BoardFileLocalStatus::PendingSync
                } else {
                    BoardFileLocalStatus::NotTargeted
                }
            } else {
                file.local_status
            };
            let mut obj = json!({
                "file_id": file.file_id,
                "safe_name": file.safe_name,
                "bytes": file.bytes,
                "sha256": file.sha256,
                "rel_path": file.rel_path,
                "local_status": effective_status,
                "sync_machines": file.sync_machines,
                "uploaded_at": file.uploaded_at,
            });
            if let Some(ref lp) = disk_path {
                obj["local_path"] = json!(clean_display_path(lp));
            }
            if let Some(ref bid) = file.bundle_id {
                obj["bundle_id"] = json!(bid);
            }
            if let Some(ref bl) = file.bundle_label {
                obj["bundle_label"] = json!(bl);
            }
            obj
        })
        .collect();

    json!({
        "board_id": post.board_id,
        "seq": post.seq,
        "author_key": post.author_key,
        "author": post.author,
        "body": post.body,
        "mentions": post.mentions,
        "files": files_json,
        "created_at": post.created_at,
        "origin_client_post_id": post.origin_client_post_id,
    })
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn to_board_id(id: &StoreIdentity) -> BoardIdentity {
    BoardIdentity {
        machine_id: id.machine_id.clone(),
        host: id.host.clone(),
        surface: id.surface.clone(),
        conversation_id: id.conversation_id.clone(),
    }
}

fn parse_board_identity(val: &Value, default_machine: &str) -> Result<BoardIdentity, EngineError> {
    let obj = val
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("成员身份必须是对象"))?;
    let host = obj
        .get("host")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| EngineError::invalid_input("缺少成员 host"))?
        .to_string();
    let conversation_id = obj
        .get("conversation_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| EngineError::invalid_input("缺少成员 conversation_id"))?
        .to_string();
    let machine_id = obj
        .get("machine_id")
        .and_then(Value::as_str)
        .unwrap_or(default_machine)
        .to_string();
    let surface = obj
        .get("surface")
        .and_then(Value::as_str)
        .unwrap_or_else(|| default_surface_for_host(&host))
        .to_string();
    Ok(BoardIdentity {
        machine_id,
        host,
        surface,
        conversation_id,
    })
}

pub fn handle_board_tool(
    engine: &CoreEngine,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let Some(ref boards_cfg) = engine.boards_config else {
        return Err(EngineError::new("board_unavailable", "本机尚未启用交流板"));
    };
    if !boards_cfg.enabled {
        return Err(EngineError::new("board_unavailable", "本机尚未启用交流板"));
    }
    let principal_allowed = boards_cfg.principal_ids.is_empty()
        || boards_cfg.principal_ids.iter().any(|p| p == &principal.id)
        || is_local_shared_host_principal(principal, &engine.local_machine_id);
    if !principal_allowed {
        return Err(EngineError::forbidden("当前连接未获交流板使用授权"));
    }

    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少必填的 action"))?;
    let actor = to_board_id(caller);
    let actor_key = actor.key().map_err(EngineError::from_store)?;
    let now = now_iso();

    let is_super_admin = boards_cfg.super_admin_identities.iter().any(|sa| {
        sa.machine_id == caller.machine_id
            && sa.host == caller.host
            && sa.surface == caller.surface
            && sa.conversation_id == caller.conversation_id
    });

    match action {
        "create" => {
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| EngineError::invalid_input("create 需要 title"))?;
            let board_id = format!("b-{}", &sha256_hex(Uuid::new_v4().as_bytes())[..16]);
            let settings: BoardSettings = args
                .get("settings")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();

            // Optional initial invitees (resolve contact aliases BEFORE taking store lock)
            let mut invite_ids = Vec::new();
            if let Some(members) = args.get("members").and_then(Value::as_array) {
                for m in members {
                    if let Ok(mid) = resolve_board_member_identity(engine, caller, m) {
                        invite_ids.push(mid);
                    }
                }
            }

            let mut store = engine.lock_store();
            let board = store
                .create_board(BoardCreate {
                    board_id: &board_id,
                    host_machine_id: &engine.local_machine_id,
                    title,
                    settings,
                    creator: &actor,
                    now_iso: &now,
                })
                .map_err(EngineError::from_store)?;

            for mid in &invite_ids {
                let _ = store.upsert_board_member(BoardMemberUpsert {
                    board_id: &board.board_id,
                    host_machine_id: &board.host_machine_id,
                    identity: mid,
                    subscription_state: BoardSubscriptionState::Active,
                    delivery_mode: BoardDeliveryMode::Poll,
                    filter_mode: BoardFilterMode::All,
                    filter_targets: &[],
                    now_iso: &now,
                });
            }
            Ok(json!({ "board": board }))
        }
        "list" => {
            let status = match args.get("status").and_then(Value::as_str) {
                Some("active") => Some(BoardStatus::Active),
                Some("archived") => Some(BoardStatus::Archived),
                None | Some("all") => None,
                _ => return Err(EngineError::invalid_input("status 无效")),
            };
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(30).clamp(1, 100);
            let offset = args
                .get("offset")
                .and_then(Value::as_i64)
                .or_else(|| {
                    args.get("cursor")
                        .and_then(Value::as_str)
                        .and_then(|c| c.trim().parse::<i64>().ok())
                })
                .unwrap_or(0)
                .max(0);
            let store = engine.lock_store();
            if is_super_admin {
                let page = store
                    .list_all_boards_for_viewer(&actor, status, limit, offset)
                    .map_err(EngineError::from_store)?;
                Ok(json!({
                    "boards": page.items,
                    "items": page.items,
                    "total": page.total,
                    "next_cursor": page.next_offset.map(|o| o.to_string()),
                    "has_more": page.next_offset.is_some(),
                    "next_offset": page.next_offset,
                }))
            } else {
                let page = store
                    .list_boards_for_member(&actor, status, limit, offset)
                    .map_err(EngineError::from_store)?;
                let enriched: Vec<Value> = page
                    .items
                    .into_iter()
                    .map(|item| {
                        let member_count = store
                            .count_active_board_members(&item.board.board_id)
                            .unwrap_or(0);
                        let is_member = item.subscription_state == BoardSubscriptionState::Active;
                        let mut val = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = val.as_object_mut() {
                            obj.insert("is_member".to_string(), json!(is_member));
                            obj.insert("member_count".to_string(), json!(member_count));
                        }
                        val
                    })
                    .collect();
                Ok(json!({
                    "boards": enriched,
                    "items": enriched,
                    "total": page.total,
                    "next_cursor": page.next_offset.map(|o| o.to_string()),
                    "has_more": page.next_offset.is_some(),
                    "next_offset": page.next_offset,
                }))
            }
        }
        "subscribe" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let delivery_mode = parse_delivery_mode(args.get("delivery_mode"))?;
            let filter_mode = parse_filter_mode(args.get("filter_mode"))?;
            let filter_targets = resolve_board_target_keys(engine, caller, args.get("filter_targets"));
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member_or_past(&store, &board, &actor_key, is_super_admin)?;
            let change = store
                .upsert_board_member(BoardMemberUpsert {
                    board_id: &board_id,
                    host_machine_id: &board.host_machine_id,
                    identity: &actor,
                    subscription_state: BoardSubscriptionState::Active,
                    delivery_mode,
                    filter_mode,
                    filter_targets: &filter_targets,
                    now_iso: &now,
                })
                .map_err(EngineError::from_store)?;
            Ok(json!({ "board": board, "member": change.member, "changed": change.changed }))
        }
        "unsubscribe" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            let change = store
                .upsert_board_member(BoardMemberUpsert {
                    board_id: &board_id,
                    host_machine_id: &board.host_machine_id,
                    identity: &actor,
                    subscription_state: BoardSubscriptionState::Unsubscribed,
                    delivery_mode: BoardDeliveryMode::Poll,
                    filter_mode: BoardFilterMode::Mute,
                    filter_targets: &[],
                    now_iso: &now,
                })
                .map_err(EngineError::from_store)?;
            Ok(json!({ "member": change.member, "changed": change.changed }))
        }
        "invite" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let members_arr = args
                .get("members")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty())
                .ok_or_else(|| EngineError::invalid_input("invite 需要非空 members 列表"))?;
            let mut resolved_members = Vec::with_capacity(members_arr.len());
            for m in members_arr {
                resolved_members.push(resolve_board_member_identity(engine, caller, m)?);
            }
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            let mut added = Vec::new();
            for id in &resolved_members {
                let ch = store
                    .upsert_board_member(BoardMemberUpsert {
                        board_id: &board_id,
                        host_machine_id: &board.host_machine_id,
                        identity: id,
                        subscription_state: BoardSubscriptionState::Active,
                        delivery_mode: BoardDeliveryMode::Poll,
                        filter_mode: BoardFilterMode::All,
                        filter_targets: &[],
                        now_iso: &now,
                    })
                    .map_err(EngineError::from_store)?;
                added.push(ch.member);
            }
            Ok(json!({ "board_id": board_id, "invited": added }))
        }
        "post" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let body = args.get("body").and_then(Value::as_str).unwrap_or("");
            let mentions = resolve_board_target_keys(engine, caller, args.get("mentions"));
            let origin_client_post_id = args
                .get("client_post_id")
                .or_else(|| args.get("dedupe_key"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| Uuid::new_v4().to_string());

            // CRITICAL: Validate board existence, active status, membership & sync_machines BEFORE touching disk!
            let (is_host_board, board_host_machine_id, sync_machines, concrete_peer_targets) = {
                let store = engine.lock_store();
                let board = store
                    .get_board(&board_id)
                    .map_err(EngineError::from_store)?
                    .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
                ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
                if board.status != BoardStatus::Active {
                    return Err(EngineError::new("board_archived", "该交流板已归档，无法发帖"));
                }
                let members = store.list_board_members(&board_id, true).unwrap_or_default();
                let (sm, peers) = compute_board_file_sync_targets(
                    &board,
                    args.get("sync_machines"),
                    &engine.local_machine_id,
                    &members,
                )?;
                (
                    board.host_machine_id == engine.local_machine_id,
                    board.host_machine_id.clone(),
                    sm,
                    peers,
                )
            };

            // Deterministic IDs derived from `(board_id, actor_key, origin_client_post_id)` so retries
            // with the same `client_post_id` stay 100% idempotent on both host and client outbox!
            let deterministic_local_post_id = format!(
                "lp-{}",
                &sha256_hex(format!("{board_id}:{actor_key}:{origin_client_post_id}").as_bytes())[..24]
            );
            let client_outbox_dir = engine
                .state_dir
                .join("boards")
                .join(".outbox")
                .join(&deterministic_local_post_id);

            // Stage & copy allowed upload files into host `boards/<id>/files/` or client `boards/.outbox/<lp>/`
            let mut post_files: Vec<BoardPostFile> = Vec::new();
            let mut staged_disk_paths: Vec<PathBuf> = Vec::new();
            let mut newly_written_paths: Vec<PathBuf> = Vec::new();
            if let Some(raw_files) = args.get("files").and_then(Value::as_array) {
                if raw_files.len() > 16 {
                    return Err(EngineError::invalid_input("单帖最多上传 16 个附件"));
                }
                let dest_dir = if is_host_board {
                    engine.state_dir.join("boards").join(&board_id).join("files")
                } else {
                    client_outbox_dir.clone()
                };
                let boards_root = engine.state_dir.join("boards");
                fs::create_dir_all(&dest_dir)
                    .map_err(|_| EngineError::new("internal_error", "创建板文件存储目录失败").with_expose_message(false))?;
                let boards_root_meta = fs::symlink_metadata(&boards_root)
                    .map_err(|_| EngineError::new("internal_error", "读取板根目录状态失败").with_expose_message(false))?;
                let dest_dir_meta = fs::symlink_metadata(&dest_dir)
                    .map_err(|_| EngineError::new("internal_error", "读取板目标目录状态失败").with_expose_message(false))?;
                if is_symlink_or_reparse(&boards_root_meta)
                    || !boards_root_meta.file_type().is_dir()
                    || is_symlink_or_reparse(&dest_dir_meta)
                    || !dest_dir_meta.file_type().is_dir()
                {
                    return Err(EngineError::forbidden("交流板存储目录不能是符号链接或重解析点"));
                }
                let canon_boards_root = fs::canonicalize(&boards_root)
                    .map_err(|_| EngineError::new("internal_error", "解析板根目录路径失败").with_expose_message(false))?;
                let canon_dest_dir = fs::canonicalize(&dest_dir)
                    .map_err(|_| EngineError::new("internal_error", "解析板目标目录路径失败").with_expose_message(false))?;
                if !canon_dest_dir.starts_with(&canon_boards_root) || canon_dest_dir == canon_boards_root {
                    return Err(EngineError::forbidden("交流板目标目录越界"));
                }
                let board_private_roots = [
                    engine.state_dir.join("boards"),
                    engine.state_dir.join("boards-archive"),
                ];
                let mut total_staged_bytes: u64 = 0;
                const MAX_CLIENT_OUTBOX_TOTAL_BYTES: u64 = 16 * 1024 * 1024 - 256 * 1024;
                let stage_result: Result<(), EngineError> = (|| {
                    for (idx, item) in raw_files.iter().enumerate() {
                        let src_str = item
                            .get("path")
                            .and_then(Value::as_str)
                            .ok_or_else(|| EngineError::invalid_input("files[] 缺少 path"))?;
                        // Validate & open a single file handle (empty allowed_upload_roots allows any non-sensitive local file).
                        let mut opened = crate::serve::engine::auth::open_validated_regular_file(
                            src_str,
                            &boards_cfg.allowed_upload_roots,
                            &board_private_roots,
                            MAX_BOARD_FILE_BYTES as u64,
                            true,
                        )
                        .map_err(|err| {
                            if err.code == "invalid_input" && err.message.contains("文件大小不合规") {
                                EngineError::new("board_file_too_large", "附件超过 15 MiB 限制")
                            } else {
                                err
                            }
                        })?;
                        let canon = opened.canonical_path.clone();
                        if !is_host_board
                            && total_staged_bytes.saturating_add(opened.bytes) > MAX_CLIENT_OUTBOX_TOTAL_BYTES
                        {
                            return Err(EngineError::new(
                                "relay_bundle_too_large",
                                "客机单帖附件总大小超过 15.75 MiB 跨机传输上限",
                            ));
                        }
                        use std::io::Read;
                        let mut bytes_vec = Vec::with_capacity((opened.bytes as usize).min(MAX_BOARD_FILE_BYTES + 1));
                        (&mut opened.file)
                            .take((MAX_BOARD_FILE_BYTES as u64) + 1)
                            .read_to_end(&mut bytes_vec)
                            .map_err(|_| EngineError::invalid_input("读取上传文件失败，请确认文件可读且未被独占锁定"))?;
                        if bytes_vec.len() > MAX_BOARD_FILE_BYTES {
                            return Err(EngineError::new("board_file_too_large", "附件超过 15 MiB 限制"));
                        }
                        // Re-check total size AFTER reading bytes to eliminate TOCTOU file growth!
                        if !is_host_board
                            && total_staged_bytes.saturating_add(bytes_vec.len() as u64) > MAX_CLIENT_OUTBOX_TOTAL_BYTES
                        {
                            return Err(EngineError::new(
                                "relay_bundle_too_large",
                                "客机单帖附件总大小超过 15.75 MiB 跨机传输上限",
                            ));
                        }
                        total_staged_bytes = total_staged_bytes.saturating_add(bytes_vec.len() as u64);
                        let hash = sha256_hex(&bytes_vec);
                        let file_id = format!(
                            "f-{}",
                            &sha256_hex(
                                format!("{board_id}:{actor_key}:{origin_client_post_id}:{idx}").as_bytes()
                            )[..20]
                        );
                        let base_name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| canon.file_name().map(|n| n.to_string_lossy().to_string()))
                            .unwrap_or_else(|| "file.bin".to_string());
                        let safe_name = sanitize_board_file_name(&base_name);
                        let stored_name = format!("{file_id}_{safe_name}");
                        let dest_path = canon_dest_dir.join(&stored_name);
                        let existed_same = if let Ok(ex_meta) = fs::symlink_metadata(&dest_path) {
                            if is_symlink_or_reparse(&ex_meta) || !ex_meta.file_type().is_file() {
                                return Err(EngineError::new("board_file_hash_conflict", "目标路径存在非正规文件"));
                            }
                            let ex_bytes = fs::read(&dest_path)
                                .map_err(|_| EngineError::new("internal_error", "核对已存附件失败").with_expose_message(false))?;
                            if ex_bytes.len() == bytes_vec.len() && sha256_hex(&ex_bytes) == hash {
                                true
                            } else {
                                return Err(EngineError::new("board_post_conflict", "同 client_post_id 存在不同附件内容"));
                            }
                        } else {
                            false
                        };
                        if !existed_same {
                            let tmp_path = canon_dest_dir.join(format!(".tmp_{}_{}", file_id, Uuid::new_v4().simple()));
                            fs::write(&tmp_path, &bytes_vec)
                                .map_err(|_| EngineError::new("internal_error", "写入临时板附件失败").with_expose_message(false))?;
                            if fs::rename(&tmp_path, &dest_path).is_err() {
                                let _ = fs::remove_file(&tmp_path);
                                return Err(EngineError::new("internal_error", "原子落盘板附件失败").with_expose_message(false));
                            }
                            newly_written_paths.push(dest_path.clone());
                        }
                        staged_disk_paths.push(dest_path);
                        let rel_path = if is_host_board {
                            board_file_rel_path(&board_id, &file_id, &safe_name, false)
                        } else {
                            format!("boards/.outbox/{deterministic_local_post_id}/{stored_name}")
                        };
                        post_files.push(BoardPostFile {
                            file_id,
                            safe_name,
                            bytes: bytes_vec.len() as i64,
                            sha256: hash,
                            rel_path,
                            local_status: BoardFileLocalStatus::Ready,
                            sync_machines: sync_machines.clone(),
                            uploaded_at: now.clone(),
                            bundle_id: item.get("bundle_id").and_then(Value::as_str).map(str::to_string),
                            bundle_label: item.get("bundle_label").and_then(Value::as_str).map(str::to_string),
                        });
                    }
                    Ok(())
                })();
                if let Err(err) = stage_result {
                    for p in &newly_written_paths {
                        let _ = fs::remove_file(p);
                    }
                    if !is_host_board {
                        let _ = fs::remove_dir(&client_outbox_dir);
                    }
                    return Err(err);
                }
            }

            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if !is_host_board || board.host_machine_id != engine.local_machine_id {
                // Non-host mirror board: stage into board_remote_outbox with deterministic idempotent payload
                let dedupe_key = format!("cps:{}:{}", board_id, origin_client_post_id);
                let outbox_files: Vec<Value> = post_files
                    .iter()
                    .zip(staged_disk_paths.iter())
                    .map(|(f, lp)| {
                        let mut val = json!({
                            "file_id": f.file_id,
                            "safe_name": f.safe_name,
                            "bytes": f.bytes,
                            "sha256": f.sha256,
                            "rel_path": f.rel_path,
                            "outbox_path": clean_display_path(lp),
                            "sync_machines": f.sync_machines,
                        });
                        if let Some(ref bid) = f.bundle_id {
                            val["bundle_id"] = json!(bid);
                        }
                        if let Some(ref bl) = f.bundle_label {
                            val["bundle_label"] = json!(bl);
                        }
                        val
                    })
                    .collect();
                let payload_val = json!({
                    "kind": "client_post_submit",
                    "board_id": board_id,
                    "local_post_id": deterministic_local_post_id,
                    "origin_client_post_id": origin_client_post_id,
                    "actor": actor,
                    "author": actor,
                    "body": body,
                    "mentions": mentions,
                    "files": outbox_files,
                    "sync_machines": sync_machines,
                });
                let payload_json = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
                let outbox_item = match store.enqueue_board_remote_outbox(
                    crate::serve::store::BoardOutboxEnqueue {
                        local_post_id: &deterministic_local_post_id,
                        dedupe_key: &dedupe_key,
                        board_id: &board_id,
                        host_machine_id: &board_host_machine_id,
                        author: &actor,
                        op_kind: crate::serve::store::BoardOutboxKind::ClientPostSubmit,
                        payload_json: &payload_json,
                        now_iso: &now,
                    },
                ) {
                    Ok(item) => item,
                    Err(e) => {
                        for p in &newly_written_paths {
                            let _ = fs::remove_file(p);
                        }
                        let _ = fs::remove_dir(&client_outbox_dir);
                        return Err(EngineError::from_store(e));
                    }
                };
                let outbox_already_terminal = matches!(
                    outbox_item.status,
                    crate::serve::store::BoardOutboxStatus::Acked
                        | crate::serve::store::BoardOutboxStatus::RejectedArchived
                        | crate::serve::store::BoardOutboxStatus::RejectedDeleted
                        | crate::serve::store::BoardOutboxStatus::DeadLetter
                );
                if outbox_item.local_post_id != deterministic_local_post_id || outbox_already_terminal {
                    for p in &newly_written_paths {
                        let _ = fs::remove_file(p);
                    }
                    let _ = fs::remove_dir(&client_outbox_dir);
                }
                return Ok(json!({
                    "queued_remote_outbox": true,
                    "local_post_id": outbox_item.local_post_id,
                    "board_id": board_id,
                    "host_machine_id": board.host_machine_id,
                    "status": outbox_item.status,
                }));
            }
            let sync_targets: Vec<BoardFileSyncTarget<'_>> = if post_files.is_empty() {
                Vec::new()
            } else {
                concrete_peer_targets
                    .iter()
                    .map(|peer_mid| BoardFileSyncTarget::AllFiles {
                        peer_machine_id: peer_mid.as_str(),
                    })
                    .collect()
            };
            let result = match store.append_board_post_with_files(
                BoardPostAppend {
                    board_id: &board_id,
                    host_machine_id: &board.host_machine_id,
                    post: BoardPostDraft {
                        author: &actor,
                        body,
                        mentions: &mentions,
                        files: &post_files,
                        created_at: &now,
                        origin_client_post_id: &origin_client_post_id,
                    },
                },
                BoardPostFileWork {
                    staged_ops: &[],
                    sync_targets: &sync_targets,
                },
            ) {
                Ok(r) => r,
                Err(e) => {
                    for p in &newly_written_paths {
                        let _ = fs::remove_file(p);
                    }
                    return Err(EngineError::from_store(e));
                }
            };
            if result.deduplicated {
                for p in &newly_written_paths {
                    let _ = fs::remove_file(p);
                }
            } else {
                crate::serve::engine::board_notifier::enqueue_post_notifications(
                    &mut store,
                    &board,
                    &result.post,
                    &engine.local_machine_id,
                );
            }
            let archived = board.status == BoardStatus::Archived;
            Ok(json!({
                "post": project_board_post_for_api(
                    &engine.state_dir,
                    &board_id,
                    &engine.local_machine_id,
                    true,
                    archived,
                    &result.post,
                ),
                "deduplicated": result.deduplicated,
            }))
        }
        "read" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let after_seq = args.get("after_seq").and_then(Value::as_i64).unwrap_or(0).max(0);
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(50).clamp(1, 100);
            let advance_read = args
                .get("advance_read")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            let posts = store
                .read_board_posts(&board_id, after_seq, limit, None)
                .map_err(EngineError::from_store)?;
            if advance_read {
                if let Some(last) = posts.last() {
                    let _ = store.advance_board_member_cursor(
                        &board_id,
                        &actor,
                        crate::serve::store::BoardCursor::Read,
                        last.seq,
                    );
                }
            }
            let archived = board.status == BoardStatus::Archived;
            let is_host = board.host_machine_id == engine.local_machine_id;
            let projected_posts: Vec<Value> = posts
                .iter()
                .map(|p| {
                    project_board_post_for_api(
                        &engine.state_dir,
                        &board_id,
                        &engine.local_machine_id,
                        is_host,
                        archived,
                        p,
                    )
                })
                .collect();
            Ok(json!({
                "board": board,
                "posts": projected_posts,
                "board_seq": board.board_seq,
            }))
        }
        "set_subscription" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let filter_targets = args
                .get("filter_targets")
                .map(|v| resolve_board_target_keys(engine, caller, Some(v)));
            let patch = BoardMemberPreferencesPatch {
                delivery_mode: args.get("delivery_mode").map(|v| parse_delivery_mode(Some(v))).transpose()?,
                filter_mode: args.get("filter_mode").map(|v| parse_filter_mode(Some(v))).transpose()?,
                filter_targets,
            };
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            let member = store
                .patch_board_member_preferences(&board_id, &actor, patch)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "member": member, "changed": true }))
        }
        "query_members" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let active_only = args
                .get("active_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            let members = store
                .list_board_members(&board_id, active_only)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "board": board, "members": members }))
        }
        "update_settings" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let patch: BoardSettingsPatch = args
                .get("settings")
                .ok_or_else(|| EngineError::invalid_input("update_settings 需要 settings"))
                .and_then(|v| serde_json::from_value(v.clone()).map_err(|_| EngineError::invalid_input("settings 无效")))?;
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if board.creator_key != actor_key && !is_super_admin {
                return Err(EngineError::forbidden("仅建板者或超级管理员可修改交流板设置"));
            }
            let updated = store
                .patch_board_settings(&board_id, &board.host_machine_id, patch)
                .map_err(EngineError::from_store)?;
            Ok(json!({ "board": updated }))
        }
        "dissolve" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if board.creator_key != actor_key && !is_super_admin {
                return Err(EngineError::forbidden("仅建板者或超级管理员可解散归档交流板"));
            }
            let res = store
                .archive_board(BoardArchive {
                    board_id: &board_id,
                    host_machine_id: &board.host_machine_id,
                    reason: BoardArchiveReason::ManualDissolve,
                    actor_key: &actor_key,
                    now_iso: &now,
                    enqueue_notifications: true,
                })
                .map_err(EngineError::from_store)?;
            Ok(json!({ "board": res.board, "file_op_id": res.file_op_id }))
        }
        "restore" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if board.creator_key != actor_key && !is_super_admin {
                return Err(EngineError::forbidden("仅建板者或超级管理员可恢复已归档交流板"));
            }
            let res = store
                .restore_board(&board_id, &board.host_machine_id, &actor_key, &now)
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "board": res.board,
                "file_op_id": res.file_op_id,
                "cancelled_notifications": res.cancelled_notifications,
            }))
        }
        "delete_archived" => {
            let board_id = resolve_board_id(engine, caller, args)?;
            let expected_archive_version = args
                .get("expected_archive_version")
                .and_then(Value::as_i64)
                .ok_or_else(|| EngineError::invalid_input("delete_archived 需要 expected_archive_version"))?;
            let expected_state_version = args.get("expected_state_version").and_then(Value::as_i64);
            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if board.creator_key != actor_key && !is_super_admin {
                return Err(EngineError::forbidden("仅建板者或超级管理员可彻底删除已归档交流板"));
            }
            let res = store
                .delete_archived_board(BoardDelete {
                    board_id: &board_id,
                    host_machine_id: &board.host_machine_id,
                    expected_archive_version,
                    expected_state_version,
                    actor_key: &actor_key,
                    peer_machines: &boards_cfg.peer_machine_ids,
                    now_iso: &now,
                })
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "tombstone": res.tombstone,
                "file_op_id": res.file_op_id,
                "cancelled_notifications": res.cancelled_notifications,
            }))
        }
        _ => Err(EngineError::invalid_input(format!("不支持的交流板操作: {action}"))),
    }
}

fn validate_board_id_format(board_id: &str) -> Result<(), EngineError> {
    if board_id.len() > 64 || !board_id.starts_with("b-") {
        return Err(EngineError::invalid_input("board_id 格式无效"));
    }
    let hex_part = &board_id[2..];
    if hex_part.len() < 8
        || hex_part.len() > 32
        || !hex_part.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err(EngineError::invalid_input("board_id 格式无效"));
    }
    Ok(())
}

fn ensure_board_member(
    store: &crate::serve::store::CoreStore,
    board: &crate::serve::store::Board,
    actor_key: &str,
    is_super_admin: bool,
) -> Result<(), EngineError> {
    if board.creator_key == actor_key || is_super_admin {
        return Ok(());
    }
    let members = store
        .list_board_members(&board.board_id, true)
        .map_err(EngineError::from_store)?;
    if members.iter().any(|m| m.member_key == actor_key) {
        return Ok(());
    }
    Err(
        EngineError::forbidden("当前对话不是该交流板活跃成员，无权访问或操作")
            .with_reason_code("board_member_required"),
    )
}

/// Allow previously-unsubscribed members to re-subscribe themselves without needing a fresh invite.
fn ensure_board_member_or_past(
    store: &crate::serve::store::CoreStore,
    board: &crate::serve::store::Board,
    actor_key: &str,
    is_super_admin: bool,
) -> Result<(), EngineError> {
    if board.creator_key == actor_key || is_super_admin {
        return Ok(());
    }
    let members = store
        .list_board_members(&board.board_id, false)
        .map_err(EngineError::from_store)?;
    if members.iter().any(|m| m.member_key == actor_key) {
        return Ok(());
    }
    Err(
        EngineError::forbidden("当前对话不是该交流板成员，请先请板成员邀请加入")
            .with_reason_code("board_member_required"),
    )
}

fn resolve_board_member_identity(
    engine: &CoreEngine,
    caller: &StoreIdentity,
    val: &Value,
) -> Result<BoardIdentity, EngineError> {
    if let Some(key_str) = val.as_str() {
        // Allow JSON-encoded identity_key string `["machine","host","surface","cid"]`
        if let Ok(parts) = serde_json::from_str::<Vec<String>>(key_str) {
            if parts.len() == 4 && parts.iter().all(|s| !s.trim().is_empty()) {
                return Ok(BoardIdentity {
                    machine_id: parts[0].clone(),
                    host: parts[1].clone(),
                    surface: parts[2].clone(),
                    conversation_id: parts[3].clone(),
                });
            }
        }
        return Err(EngineError::invalid_input("成员身份字符串格式无效"));
    }
    if let Some(contact) = val.get("contact").and_then(Value::as_str) {
        let Some(ref ab) = engine.address_book else {
            return Err(EngineError::new("contacts_unavailable", "本机通讯录尚未启用"));
        };
        let entry = {
            let mut store = engine.lock_store();
            resolve_contact_alias(&mut store, ab, caller, contact)?
        };
        return match entry.target {
            ContactTarget::Conversation(addr) => Ok(to_board_id(&addr)),
            ContactTarget::Board(_) => Err(EngineError::invalid_input("成员不能是交流板别名")),
        };
    }
    parse_board_identity(val, &engine.local_machine_id)
}

fn resolve_board_target_keys(
    engine: &CoreEngine,
    caller: &StoreIdentity,
    val: Option<&Value>,
) -> Vec<String> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if let Some(s) = item.as_str() {
            if !s.trim().is_empty() {
                out.push(s.to_string());
            }
        } else if let Ok(id) = resolve_board_member_identity(engine, caller, item) {
            if let Ok(k) = id.key() {
                out.push(k);
            }
        }
    }
    out
}

fn resolve_board_id(
    engine: &CoreEngine,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<String, EngineError> {
    let bid = if let Some(board_obj) = args.get("board").and_then(Value::as_object) {
        if let Some(bid) = board_obj
            .get("board_id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            bid.to_string()
        } else if let Some(contact) = board_obj
            .get("contact")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            let Some(ref ab) = engine.address_book else {
                return Err(EngineError::new("contacts_unavailable", "本机通讯录尚未启用"));
            };
            let entry = {
                let mut store = engine.lock_store();
                resolve_contact_alias(&mut store, ab, caller, contact)?
            };
            match entry.target {
                ContactTarget::Board(b) => b.board_id,
                ContactTarget::Conversation(_) => {
                    return Err(EngineError::invalid_input("该通讯录别名指向对话而非交流板"))
                }
            }
        } else {
            return Err(EngineError::invalid_input("缺少必填的 board（{ board_id } 或 { contact }）"));
        }
    } else {
        args.get("board_id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| EngineError::invalid_input("缺少必填的 board（{ board_id } 或 { contact }）"))?
    };
    validate_board_id_format(&bid)?;
    Ok(bid)
}

fn parse_delivery_mode(val: Option<&Value>) -> Result<BoardDeliveryMode, EngineError> {
    match val.and_then(Value::as_str) {
        None | Some("poll") => Ok(BoardDeliveryMode::Poll),
        Some("event") => Ok(BoardDeliveryMode::Event),
        _ => Err(EngineError::invalid_input("delivery_mode 须为 poll 或 event")),
    }
}

fn parse_filter_mode(val: Option<&Value>) -> Result<BoardFilterMode, EngineError> {
    match val.and_then(Value::as_str) {
        None | Some("all") => Ok(BoardFilterMode::All),
        Some("only") => Ok(BoardFilterMode::Only),
        Some("mute") => Ok(BoardFilterMode::Mute),
        _ => Err(EngineError::invalid_input("filter_mode 须为 all / only / mute")),
    }
}
