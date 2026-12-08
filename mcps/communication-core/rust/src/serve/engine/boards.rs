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
    BoardArchive, BoardArchiveReason, BoardCreate, BoardDelete, BoardDeliveryMode,
    BoardFilterMode, BoardIdentity, BoardMemberPreferencesPatch, BoardMemberUpsert,
    BoardPostAppend, BoardPostDraft, BoardPostFile, BoardSettings, BoardSettingsPatch,
    BoardStatus, BoardSubscriptionState, ContactTarget, StoreIdentity,
};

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

fn is_path_within_roots(candidate: &Path, roots: &[PathBuf]) -> Result<PathBuf, EngineError> {
    let canon_cand = fs::canonicalize(candidate)
        .map_err(|_| EngineError::invalid_input("上传文件不存在或无法解析真实路径"))?;
    let cand_str = canon_cand.to_string_lossy().to_lowercase();
    if cand_str.starts_with(r"\\?\unc\") {
        return Err(EngineError::forbidden("不允许上传网络共享路径文件"));
    }
    for root in roots {
        if let Ok(canon_root) = fs::canonicalize(root) {
            if canon_cand.starts_with(&canon_root) && canon_cand != canon_root {
                return Ok(canon_cand);
            }
        }
    }
    Err(EngineError::forbidden("上传文件路径不在本机交流板允许的上传白名单目录内"))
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
            let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0);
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
            ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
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

            // CRITICAL: Validate board existence & actor membership BEFORE touching disk!
            {
                let store = engine.lock_store();
                let board = store
                    .get_board(&board_id)
                    .map_err(EngineError::from_store)?
                    .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
                ensure_board_member(&store, &board, &actor_key, is_super_admin)?;
            }

            // Stage & copy allowed upload files into `<state_dir>/boards/<board_id>/files/`
            let mut post_files: Vec<BoardPostFile> = Vec::new();
            let mut written_paths: Vec<PathBuf> = Vec::new();
            if let Some(raw_files) = args.get("files").and_then(Value::as_array) {
                if raw_files.len() > 16 {
                    return Err(EngineError::invalid_input("单帖最多上传 16 个附件"));
                }
                let dest_dir = engine.state_dir.join("boards").join(&board_id).join("files");
                fs::create_dir_all(&dest_dir)
                    .map_err(|e| EngineError::new("internal_error", format!("创建板文件目录失败: {e}")))?;
                let stage_result: Result<(), EngineError> = (|| {
                    for item in raw_files {
                        let src_str = item
                            .get("path")
                            .and_then(Value::as_str)
                            .ok_or_else(|| EngineError::invalid_input("files[] 缺少 path"))?;
                        let canon = is_path_within_roots(Path::new(src_str), &boards_cfg.allowed_upload_roots)?;
                        if crate::serve::engine::auth::is_sensitive_path(&canon) {
                            return Err(EngineError::forbidden("上传文件命中敏感凭据保护规则"));
                        }
                        let bytes_vec = fs::read(&canon)
                            .map_err(|e| EngineError::invalid_input(format!("读取上传文件失败: {e}")))?;
                        if bytes_vec.len() > 15 * 1024 * 1024 {
                            return Err(EngineError::new("board_file_too_large", "附件超过 15 MiB 限制"));
                        }
                        let hash = sha256_hex(&bytes_vec);
                        let file_id = format!("f-{}", &sha256_hex(Uuid::new_v4().as_bytes())[..20]);
                        let base_name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| canon.file_name().map(|n| n.to_string_lossy().to_string()))
                            .unwrap_or_else(|| "file.bin".to_string());
                        let cleaned: String = base_name
                            .chars()
                            .map(|c| {
                                if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                                    '_'
                                } else {
                                    c
                                }
                            })
                            .collect();
                        let trimmed = cleaned.trim().trim_end_matches('.');
                        let safe_prefix = crate::serve::engine::auth::safe_utf8_prefix(trimmed, 100);
                        let safe_name = if safe_prefix.is_empty()
                            || safe_prefix == "."
                            || safe_prefix == ".."
                            || matches!(
                                safe_prefix.to_ascii_uppercase().as_str(),
                                "CON" | "PRN" | "AUX" | "NUL"
                                    | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
                                    | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
                            ) {
                            "file.bin".to_string()
                        } else {
                            safe_prefix.to_string()
                        };
                        let stored_name = format!("{file_id}_{safe_name}");
                        let dest_path = dest_dir.join(&stored_name);
                        fs::write(&dest_path, &bytes_vec)
                            .map_err(|e| EngineError::new("internal_error", format!("写入板附件失败: {e}")))?;
                        written_paths.push(dest_path);
                        post_files.push(BoardPostFile {
                            file_id,
                            safe_name: safe_name.clone(),
                            bytes: bytes_vec.len() as i64,
                            sha256: hash,
                            rel_path: format!("files/{stored_name}"),
                            local_status: crate::serve::store::BoardFileLocalStatus::Ready,
                            sync_machines: vec!["*".to_string()],
                            uploaded_at: now.clone(),
                            bundle_id: item.get("bundle_id").and_then(Value::as_str).map(str::to_string),
                            bundle_label: item.get("bundle_label").and_then(Value::as_str).map(str::to_string),
                        });
                    }
                    Ok(())
                })();
                if let Err(err) = stage_result {
                    for p in &written_paths {
                        let _ = fs::remove_file(p);
                    }
                    return Err(err);
                }
            }

            let mut store = engine.lock_store();
            let board = store
                .get_board(&board_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("board_not_found", "未找到对应交流板"))?;
            if board.host_machine_id != engine.local_machine_id {
                // Non-host mirror board: stage into board_remote_outbox for reliable cross-machine submission
                let local_post_id = format!("lp-{}", Uuid::new_v4());
                let dedupe_key = format!("cps:{}:{}", board_id, origin_client_post_id);
                let payload_val = json!({
                    "kind": "client_post_submit",
                    "board_id": board_id,
                    "local_post_id": local_post_id,
                    "origin_client_post_id": origin_client_post_id,
                    "actor": actor,
                    "author": actor,
                    "body": body,
                    "mentions": mentions,
                    "files": post_files,
                    "created_at": now,
                });
                let payload_json = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
                let outbox_item = match store.enqueue_board_remote_outbox(
                    crate::serve::store::BoardOutboxEnqueue {
                        local_post_id: &local_post_id,
                        dedupe_key: &dedupe_key,
                        board_id: &board_id,
                        host_machine_id: &board.host_machine_id,
                        author: &actor,
                        op_kind: crate::serve::store::BoardOutboxKind::ClientPostSubmit,
                        payload_json: &payload_json,
                        now_iso: &now,
                    },
                ) {
                    Ok(item) => item,
                    Err(e) => {
                        for p in &written_paths {
                            let _ = fs::remove_file(p);
                        }
                        return Err(EngineError::from_store(e));
                    }
                };
                return Ok(json!({
                    "queued_remote_outbox": true,
                    "local_post_id": outbox_item.local_post_id,
                    "board_id": board_id,
                    "host_machine_id": board.host_machine_id,
                    "status": outbox_item.status,
                }));
            }
            let result = match store.append_board_post(BoardPostAppend {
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
            }) {
                Ok(r) => r,
                Err(e) => {
                    for p in &written_paths {
                        let _ = fs::remove_file(p);
                    }
                    return Err(EngineError::from_store(e));
                }
            };
            if !result.deduplicated {
                crate::serve::engine::board_notifier::enqueue_post_notifications(
                    &mut store,
                    &board,
                    &result.post,
                    &engine.local_machine_id,
                );
            }
            Ok(json!({
                "post": result.post,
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
            Ok(json!({
                "board": board,
                "posts": posts,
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
    Err(EngineError::forbidden("当前对话不是该交流板成员，无权访问或操作"))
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
