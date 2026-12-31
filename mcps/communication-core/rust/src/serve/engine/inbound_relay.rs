//! Cross-machine inbound relay event ingestion (`src/core-relay-bridge.mjs` & `remote-core-dispatcher.mjs` parity).
//! Receives decoded `RelayInboundEvent` items from Codex M4 `FallbackRelayTransport`,
//! authorizes them via dedicated peer-scoped principals (NEVER `principals[0]`!),
//! persists messages / ACKs / board deltas / external webhooks into `CoreStore`,
//! wakes local host delivery, and answers inbound `status_query`/`list_query`/`snapshot_query`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::serve::config::{IdentityConfig, PrincipalConfig};
use crate::serve::engine::attachment_cleanup::cleanup_accepted_messages_blocking;
use crate::serve::engine::auth::{
    default_surface_for_host, principal_allows_host_snapshot, safe_utf8_prefix, sha256_hex,
};
use crate::serve::engine::boards::{
    board_file_rel_path, cleanup_board_outbox_dir, compute_board_file_sync_targets,
    is_machine_targeted_for_file, make_board_attachment_name, parse_board_attachment_name,
    resolve_board_file_local_by_id, stage_remote_board_file_verified,
};
use crate::serve::engine::errors::{default_message, is_safe_reason_code, EngineError};
use crate::serve::engine::status::{
    handle_get_status, handle_list_conversations, handle_read_recent_snapshot,
    resolve_concrete_identity_async,
};
use crate::serve::engine::CoreEngine;
use crate::serve::relay::{RelayInboundAttachment, RelayInboundEvent, RelaySendRequest};
use crate::serve::store::{
    identity_key, BoardArchiveReason, BoardDeliveryMode, BoardFileLocalStatus, BoardFileSyncPatch,
    BoardFileSyncStatus, BoardFileSyncTarget, BoardFilterMode, BoardIdentity, BoardPostAppend,
    BoardPostDraft, BoardPostFile, BoardPostFilePatch, BoardPostFileWork, BoardPostReplay,
    BoardRemoteMember, BoardRemoteSnapshot, BoardRemoteTombstone, BoardSettings, BoardStatus,
    BoardSubscriptionState, BoardSyncAdvance, RelayAckRoute, StoreError, StoreIdentity,
};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Build strictly isolated FAIL-CLOSED synthetic principals per inbound operation
/// so `status_targets` never leaks into message delivery, and `inbound_scopes` never leaks into directory enumeration!
fn base_relay_principal(from_machine: &str, suffix: &str) -> PrincipalConfig {
    PrincipalConfig {
        id: format!("relay-peer:{from_machine}:{suffix}"),
        token: String::new(),
        identity: IdentityConfig {
            machine_id: from_machine.to_string(),
            host: "antigravity".to_string(),
            surface: "desktop".to_string(),
            conversation_id: "*".to_string(),
        },
        caller_scope: None,
        address_book_identity_bound: false,
        allowed_targets: Vec::new(),
        allowed_target_scopes: Vec::new(),
        origin_kinds: vec!["agent_message".to_string(), "human_message".to_string()],
        allowed_channel_reads: Vec::new(),
        allowed_channel_downloads: Vec::new(),
        allowed_host_lists: Vec::new(),
        allowed_host_snapshots: Vec::new(),
        channel_component: None,
    }
}

fn build_relay_message_principal(engine: &CoreEngine, from_machine: &str) -> PrincipalConfig {
    let policy = engine.get_relay_peer_policy(from_machine).unwrap_or_default();
    let mut p = base_relay_principal(from_machine, "message");
    p.allowed_targets = policy.inbound_targets;
    p.allowed_target_scopes = policy.inbound_scopes;
    p
}

fn build_relay_status_principal(engine: &CoreEngine, from_machine: &str) -> PrincipalConfig {
    let policy = engine.get_relay_peer_policy(from_machine).unwrap_or_default();
    let mut p = base_relay_principal(from_machine, "status");
    let mut targets = policy.inbound_targets;
    for st in policy.status_targets {
        if !targets.contains(&st) {
            targets.push(st);
        }
    }
    let mut scopes = policy.inbound_scopes;
    for sh in &policy.status_hosts {
        if !scopes.iter().any(|s| {
            s.machine_id == sh.machine_id && s.host == sh.host && s.surface == sh.surface
        }) {
            scopes.push(sh.clone());
        }
    }
    p.allowed_targets = targets;
    p.allowed_target_scopes = scopes.clone();
    p.allowed_host_lists = scopes;
    p
}

fn build_relay_directory_principal(engine: &CoreEngine, from_machine: &str) -> PrincipalConfig {
    let policy = engine.get_relay_peer_policy(from_machine).unwrap_or_default();
    let mut p = base_relay_principal(from_machine, "directory");
    // Respect explicit directory_scopes narrowing (including explicit `[]` = deny all);
    // only fall back to inbound_scopes when the field was omitted (`None`).
    p.allowed_host_lists = match policy.directory_scopes {
        Some(scopes) => scopes,
        None => policy.inbound_scopes,
    };
    p
}

fn build_relay_snapshot_principal(engine: &CoreEngine, from_machine: &str) -> PrincipalConfig {
    let policy = engine.get_relay_peer_policy(from_machine).unwrap_or_default();
    let mut p = base_relay_principal(from_machine, "snapshot");
    // Respect explicit snapshot_scopes narrowing (including explicit `[]` = deny all);
    // only fall back to inbound_scopes when the field was omitted (`None`).
    p.allowed_host_snapshots = match policy.snapshot_scopes {
        Some(scopes) => scopes,
        None => policy
            .inbound_scopes
            .into_iter()
            .map(|s| crate::serve::config::HostSnapshotScopeConfig {
                machine_id: s.machine_id,
                host: s.host,
                surface: s.surface,
                conversation_id: Some("*".to_string()),
                caller: None,
            })
            .collect(),
    };
    p
}

fn parse_recipient_identity(raw: &Value, local_machine_id: &str) -> Option<StoreIdentity> {
    if let Some(s) = raw.as_str() {
        let parts: Vec<&str> = s.splitn(3, '/').collect();
        if parts.len() == 3 {
            return Some(StoreIdentity {
                machine_id: local_machine_id.to_string(),
                host: parts[0].to_string(),
                surface: parts[1].to_string(),
                conversation_id: parts[2].to_string(),
            });
        } else if parts.len() == 2 {
            return Some(StoreIdentity {
                machine_id: local_machine_id.to_string(),
                host: parts[0].to_string(),
                surface: default_surface_for_host(parts[0]).to_string(),
                conversation_id: parts[1].to_string(),
            });
        }
        return None;
    }
    let r_obj = raw.as_object()?;
    let host = r_obj.get("host").and_then(Value::as_str).unwrap_or("antigravity");
    let cid = r_obj.get("conversation_id").and_then(Value::as_str)?;
    if cid.is_empty() {
        return None;
    }
    Some(StoreIdentity {
        machine_id: r_obj
            .get("machine_id")
            .and_then(Value::as_str)
            .unwrap_or(local_machine_id)
            .to_string(),
        host: host.to_string(),
        surface: r_obj
            .get("surface")
            .and_then(Value::as_str)
            .unwrap_or_else(|| default_surface_for_host(host))
            .to_string(),
        conversation_id: cid.to_string(),
    })
}

/// Process a single decoded inbound cross-machine relay event.
/// Returns `true` if durably persisted (or terminal/handled) and safe to `acknowledge()`,
/// or `false` on transient error so M4 retains the event for retry.
pub async fn ingest_relay_inbound_event(engine: &Arc<CoreEngine>, event: RelayInboundEvent) -> bool {
    match event.op.as_str() {
        "message" => ingest_remote_message(engine, event).await,
        "delivery_ack" => {
            let eng = Arc::clone(engine);
            let accepted_mids = engine
                .run_blocking_serialized(move || ingest_delivery_ack(&eng, &event))
                .await;
            if !accepted_mids.is_empty() {
                let eng_clean = Arc::clone(engine);
                let _ = tokio::task::spawn_blocking(move || {
                    cleanup_accepted_messages_blocking(&eng_clean, &accepted_mids);
                })
                .await;
            }
            true
        }
        "processing_ack" => {
            let eng = Arc::clone(engine);
            let accepted_mids = engine
                .run_blocking_serialized(move || ingest_processing_ack(&eng, &event))
                .await;
            if !accepted_mids.is_empty() {
                let eng_clean = Arc::clone(engine);
                let _ = tokio::task::spawn_blocking(move || {
                    cleanup_accepted_messages_blocking(&eng_clean, &accepted_mids);
                })
                .await;
            }
            true
        }
        "status_query" => {
            answer_status_query(engine, &event).await;
            true
        }
        "list_query" => {
            answer_list_query(engine, &event).await;
            true
        }
        "snapshot_query" => {
            answer_snapshot_query(engine, &event).await;
            true
        }
        "board_delta" | "board_state_sync" => ingest_board_sync_frame(engine, &event).await,
        "board_dissolved" => ingest_board_dissolved(engine, &event).await,
        "board_ack" => {
            let eng = Arc::clone(engine);
            engine
                .run_blocking_serialized(move || ingest_board_ack(&eng, &event))
                .await;
            true
        }
        "external_event" | "webhook" => {
            let eng = Arc::clone(engine);
            engine
                .run_blocking_serialized(move || ingest_cloud_webhook(&eng, &event))
                .await
        }
        "message_control" => {
            crate::serve::engine::relay_control::answer_remote_message_control(engine, &event).await;
            true
        }
        other => {
            eprintln!(
                "{}",
                json!({ "event": "relay_inbound_unhandled_op", "op": other, "relay_id": event.relay_id })
            );
            true
        }
    }
}

pub(crate) async fn send_reply_frame(
    engine: &Arc<CoreEngine>,
    event: &RelayInboundEvent,
    op: &str,
    dedupe_suffix: &str,
    meta: Value,
    body: String,
) {
    let Some(bridge) = engine.get_relay_bridge() else {
        return;
    };
    let req = RelaySendRequest {
        target_machine: event.from_machine.clone(),
        op: op.to_string(),
        dedupe_key: format!("reply:{}:{dedupe_suffix}", event.relay_id),
        source: format!("core/system/{}", engine.local_machine_id),
        recipients: vec![json!("core/system/dispatcher")],
        in_reply_to: Some(event.relay_id.clone()),
        body,
        meta,
        attachments: Vec::new(),
    };
    let _ = bridge.send_frame(req).await;
}

pub(crate) fn build_remote_error_meta(request_id: Value, err: &EngineError) -> Value {
    let mut err_obj = serde_json::Map::new();
    err_obj.insert("code".to_string(), json!(err.code));
    let safe_msg = if err.expose_message {
        err.message.as_str()
    } else {
        default_message(&err.code)
    };
    err_obj.insert("message".to_string(), json!(safe_msg));
    if let Some(rc) = err
        .reason_code
        .as_deref()
        .filter(|rc| is_safe_reason_code(rc))
    {
        err_obj.insert("reason_code".to_string(), json!(rc));
    }
    json!({
        "in_reply_to_request_id": request_id,
        "ok": false,
        "error": Value::Object(err_obj),
    })
}

async fn answer_status_query(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) {
    let request_id = event
        .frame
        .pointer("/meta/request_id")
        .cloned()
        .unwrap_or(Value::Null);
    let principal = build_relay_status_principal(engine, &event.from_machine);
    let caller = StoreIdentity {
        machine_id: engine.local_machine_id.clone(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "remote-status-query".to_string(),
    };
    let mut args_map = serde_json::Map::new();
    if let Some(target) = event.frame.pointer("/meta/target").and_then(Value::as_object) {
        for (k, v) in target {
            if v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()) {
                continue;
            }
            args_map.insert(k.clone(), v.clone());
        }
    }
    args_map.insert("machine_id".to_string(), json!(engine.local_machine_id));
    match handle_get_status(engine, &principal, &caller, &Value::Object(args_map)).await {
        Ok(status) => {
            let body = serde_json::to_string(&json!({ "ok": true, "status": status }))
                .unwrap_or_else(|_| "{}".to_string());
            send_reply_frame(
                engine,
                event,
                "status_reply",
                "status_reply",
                json!({ "in_reply_to_request_id": request_id, "ok": true }),
                body,
            )
            .await;
        }
        Err(err) => {
            send_reply_frame(
                engine,
                event,
                "status_reply",
                "status_reply_err",
                build_remote_error_meta(request_id, &err),
                String::new(),
            )
            .await;
        }
    }
}

async fn answer_list_query(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) {
    let request_id = event
        .frame
        .pointer("/meta/request_id")
        .cloned()
        .unwrap_or(Value::Null);
    let principal = build_relay_directory_principal(engine, &event.from_machine);
    let caller = StoreIdentity {
        machine_id: engine.local_machine_id.clone(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "remote-list-query".to_string(),
    };
    let mut args_map = serde_json::Map::new();
    args_map.insert("scope".to_string(), json!("host"));
    args_map.insert("machine_id".to_string(), json!(engine.local_machine_id));
    for k in ["host", "surface", "limit", "cursor", "query"] {
        if let Some(v) = event.frame.pointer(&format!("/meta/{k}")) {
            args_map.insert(k.to_string(), v.clone());
        }
    }
    match handle_list_conversations(engine, &principal, &caller, &Value::Object(args_map)).await {
        Ok(res) => {
            let body = serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string());
            send_reply_frame(
                engine,
                event,
                "list_reply",
                "list_reply",
                json!({ "in_reply_to_request_id": request_id, "ok": true }),
                body,
            )
            .await;
        }
        Err(mut err) => {
            if err.code == "forbidden" && err.reason_code.is_none() {
                err = err.with_reason_code("host_list_not_authorized");
            }
            send_reply_frame(
                engine,
                event,
                "list_reply",
                "list_reply_err",
                build_remote_error_meta(request_id, &err),
                String::new(),
            )
            .await;
        }
    }
}

fn is_valid_concrete_id_segment(raw: &str, max_len: usize) -> bool {
    !raw.is_empty()
        && raw.len() <= max_len
        && raw.trim() == raw
        && raw != "*"
        && !raw.chars().any(char::is_control)
}

pub(crate) fn parse_verified_remote_snapshot_caller(
    event: &RelayInboundEvent,
) -> Result<StoreIdentity, EngineError> {
    let deny = |msg: &str| {
        EngineError::forbidden(msg).with_reason_code("host_snapshot_not_authorized")
    };
    if !is_valid_concrete_id_segment(&event.from_machine, 128) {
        return Err(deny("跨机快照请求来源机器标识无效"));
    }
    let src_str = event
        .frame
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| deny("跨机快照请求缺少经认证的来源字段"))?;
    let parts: Vec<&str> = src_str.split('/').collect();
    if parts.len() != 3 {
        return Err(deny("跨机快照请求来源格式必须为 host/surface/conversation_id"));
    }
    let (src_host, src_surface, src_cid) = (parts[0], parts[1], parts[2]);
    if !is_valid_concrete_id_segment(src_host, 64)
        || !is_valid_concrete_id_segment(src_surface, 64)
        || !is_valid_concrete_id_segment(src_cid, 256)
        || matches!(src_host, "core" | "system")
        || src_surface == "system"
    {
        return Err(deny("跨机快照请求来源字段无效或包含系统路由标识"));
    }
    let c_obj = event
        .frame
        .pointer("/meta/caller")
        .and_then(Value::as_object)
        .ok_or_else(|| deny("跨机快照请求缺少有效的 meta.caller 对象"))?;
    let meta_machine = c_obj
        .get("machine_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 128))
        .ok_or_else(|| deny("跨机快照请求 meta.caller 缺少有效的 machine_id"))?;
    let meta_host = c_obj
        .get("host")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 64))
        .ok_or_else(|| deny("跨机快照请求 meta.caller 缺少有效的 host"))?;
    let meta_surface = c_obj
        .get("surface")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 64))
        .ok_or_else(|| deny("跨机快照请求 meta.caller 缺少有效的 surface"))?;
    let meta_cid = c_obj
        .get("conversation_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 256))
        .ok_or_else(|| deny("跨机快照请求 meta.caller 缺少有效的 conversation_id"))?;
    if meta_machine != event.from_machine
        || meta_host != src_host
        || meta_surface != src_surface
        || meta_cid != src_cid
    {
        return Err(deny("跨机快照请求 meta.caller 与认证来源帧不一致"));
    }
    Ok(StoreIdentity {
        machine_id: event.from_machine.clone(),
        host: src_host.to_string(),
        surface: src_surface.to_string(),
        conversation_id: src_cid.to_string(),
    })
}

fn parse_verified_remote_snapshot_target(
    event: &RelayInboundEvent,
    local_machine_id: &str,
) -> Result<StoreIdentity, EngineError> {
    let deny = |msg: &str| {
        EngineError::forbidden(msg).with_reason_code("host_snapshot_not_authorized")
    };
    let t_obj = event
        .frame
        .pointer("/meta/target")
        .and_then(Value::as_object)
        .ok_or_else(|| deny("跨机快照请求缺少具体的四字段目标地址"))?;
    if t_obj.contains_key("contact")
        || t_obj.contains_key("binding_id")
        || t_obj.contains_key("binding_generation")
    {
        return Err(deny("跨机快照请求不允许通过通讯录别名或绑定标识转跳"));
    }
    let machine_id = t_obj
        .get("machine_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 128))
        .ok_or_else(|| deny("跨机快照目标缺少有效的 machine_id"))?;
    if machine_id != local_machine_id {
        return Err(deny("跨机快照目标机器不是当前本机，已拒绝转跳"));
    }
    let host = t_obj
        .get("host")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 64))
        .ok_or_else(|| deny("跨机快照目标缺少有效的 host"))?;
    let surface = t_obj
        .get("surface")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 64))
        .ok_or_else(|| deny("跨机快照目标缺少有效的 surface"))?;
    let conversation_id = t_obj
        .get("conversation_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_concrete_id_segment(s, 256))
        .ok_or_else(|| deny("跨机快照目标缺少有效的 conversation_id"))?;
    Ok(StoreIdentity {
        machine_id: machine_id.to_string(),
        host: host.to_string(),
        surface: surface.to_string(),
        conversation_id: conversation_id.to_string(),
    })
}

async fn answer_snapshot_query(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) {
    let request_id = event
        .frame
        .pointer("/meta/request_id")
        .cloned()
        .unwrap_or(Value::Null);
    // Remote snapshots require explicit per-conversation / peer-policy grant with verified
    // `(from_machine, frame.source, meta.caller)` consistency and a concrete local 4-field target.
    // All malformed, contradictory, alias/binding-redirected, non-local, or unauthorized requests
    // MUST fail closed BEFORE touching local host proxies, LS, or dynamic binding storage.
    let principal = build_relay_snapshot_principal(engine, &event.from_machine);
    let caller = match parse_verified_remote_snapshot_caller(event) {
        Ok(c) => c,
        Err(err) => {
            send_reply_frame(
                engine,
                event,
                "snapshot_reply",
                "snapshot_reply_err",
                build_remote_error_meta(request_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    let target = match parse_verified_remote_snapshot_target(event, &engine.local_machine_id) {
        Ok(t) => t,
        Err(err) => {
            send_reply_frame(
                engine,
                event,
                "snapshot_reply",
                "snapshot_reply_err",
                build_remote_error_meta(request_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    if !principal_allows_host_snapshot(&principal, &caller, &target) {
        let err = EngineError::forbidden("远端机器未向当前跨机来源开放该对话的快照读取授权")
            .with_reason_code("host_snapshot_not_authorized");
        send_reply_frame(
            engine,
            event,
            "snapshot_reply",
            "snapshot_reply_err",
            build_remote_error_meta(request_id, &err),
            String::new(),
        )
        .await;
        return;
    }
    let mut args_map = serde_json::Map::new();
    args_map.insert("target".to_string(), json!(target));
    if let Some(lr) = event.frame.pointer("/meta/last_rounds") {
        args_map.insert("last_rounds".to_string(), lr.clone());
    }
    match handle_read_recent_snapshot(engine, &principal, &caller, &Value::Object(args_map)).await {
        Ok(res) => {
            // Align with Node `snapshot_reply`: top-level REPLY_SCOPE 4 fields + `rounds` + `meta.structured_body: true`
            let mut normalized = res.clone();
            if let Some(obj) = normalized.as_object_mut() {
                let tgt = obj
                    .get("target")
                    .cloned()
                    .or_else(|| Some(json!(target)));
                if let Some(t_obj) = tgt.as_ref().and_then(Value::as_object) {
                    for k in ["machine_id", "host", "surface", "conversation_id"] {
                        if !obj.contains_key(k) {
                            if let Some(v) = t_obj.get(k) {
                                obj.insert(k.to_string(), v.clone());
                            }
                        }
                    }
                }
                if !obj.contains_key("rounds") {
                    if let Some(turns) = obj.get("turns").cloned() {
                        obj.insert("rounds".to_string(), turns);
                    } else if let Some(msgs) = obj.get("messages").cloned() {
                        obj.insert("rounds".to_string(), msgs);
                    }
                }
            }
            let body = serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".to_string());
            send_reply_frame(
                engine,
                event,
                "snapshot_reply",
                "snapshot_reply",
                json!({
                    "in_reply_to_request_id": request_id,
                    "ok": true,
                    "structured_body": true,
                }),
                body,
            )
            .await;
        }
        Err(mut err) => {
            if err.code == "forbidden" && err.reason_code.is_none() {
                err = err.with_reason_code("host_snapshot_not_authorized");
            }
            send_reply_frame(
                engine,
                event,
                "snapshot_reply",
                "snapshot_reply_err",
                build_remote_error_meta(request_id, &err),
                String::new(),
            )
            .await;
        }
    }
}

fn extract_board_sync_payload(event: &RelayInboundEvent) -> Option<Value> {
    if let Some(d) = event.frame.get("data").filter(|v| v.is_object()) {
        return Some(d.clone());
    }
    if let Some(rd) = event.frame.pointer("/meta/relay_data").filter(|v| v.is_object()) {
        return Some(rd.clone());
    }
    event
        .frame
        .get("body")
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
}

fn parse_wire_board_status(raw: Option<&str>) -> BoardStatus {
    match raw {
        Some("archived") => BoardStatus::Archived,
        _ => BoardStatus::Active,
    }
}

fn parse_wire_archive_reason(raw: Option<&str>) -> Option<BoardArchiveReason> {
    match raw {
        Some("manual_dissolve") => Some(BoardArchiveReason::ManualDissolve),
        Some("auto_inactive_31d" | "inactivity_timeout") => Some(BoardArchiveReason::AutoInactive31d),
        _ => None,
    }
}

fn parse_wire_members(raw: Option<&Value>) -> Vec<(BoardIdentity, BoardSubscriptionState, BoardDeliveryMode, BoardFilterMode, Vec<String>, Option<String>)> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for m in arr {
        let ident_val = m.get("identity").unwrap_or(m);
        let Ok(ident) = serde_json::from_value::<BoardIdentity>(ident_val.clone()) else {
            continue;
        };
        let sub_state = match m.get("subscription_state").and_then(Value::as_str) {
            Some("unsubscribed") => BoardSubscriptionState::Unsubscribed,
            _ => BoardSubscriptionState::Active,
        };
        let del_mode = match m.get("delivery_mode").and_then(Value::as_str) {
            Some("poll") => BoardDeliveryMode::Poll,
            _ => BoardDeliveryMode::Event,
        };
        let flt_mode = match m.get("filter_mode").and_then(Value::as_str) {
            Some("mute") => BoardFilterMode::Mute,
            Some("only" | "selected") => BoardFilterMode::Only,
            _ => BoardFilterMode::All,
        };
        let flt_targets: Vec<String> = m
            .get("filter_targets")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let joined_at = m.get("joined_at").and_then(Value::as_str).map(str::to_string);
        out.push((ident, sub_state, del_mode, flt_mode, flt_targets, joined_at));
    }
    out
}

fn apply_snapshot_from_wire(
    store: &mut crate::serve::store::CoreStore,
    from_machine: &str,
    b: &Value,
    force_manual_dissolve: bool,
) -> Result<Option<(String, i64, Option<i64>, i64)>, StoreError> {
    let Some(board_id) = b.get("board_id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let host_machine_id = b
        .get("host_machine_id")
        .and_then(Value::as_str)
        .unwrap_or(from_machine);
    let existing = store.get_board(board_id)?;
    let now = now_iso();
    let status = if force_manual_dissolve {
        BoardStatus::Archived
    } else {
        parse_wire_board_status(b.get("status").and_then(Value::as_str))
    };
    // Preserve `state_version == 0` for newly created boards so the first archive (`state_version == 1`) is never dropped!
    let state_version = b
        .get("state_version")
        .and_then(Value::as_i64)
        .map(|v| v.max(0))
        .unwrap_or_else(|| existing.as_ref().map(|e| e.state_version).unwrap_or(0));
    let members_included = b
        .get("members_included")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| b.get("members").and_then(Value::as_array).is_some());
    // P0-B: NEVER create a memberless board with high `meta_version` or ACK `meta_version` when `!members_included`!
    if !members_included && existing.is_none() && !force_manual_dissolve {
        return Ok(None);
    }
    let (title, settings, meta_version, parsed_members, acked_meta) = if !members_included {
        if let Some(ex) = existing.as_ref() {
            (
                ex.title.clone(),
                ex.settings.clone(),
                ex.meta_version,
                Vec::new(),
                None,
            )
        } else {
            let t = b
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| board_id.to_string());
            let st: BoardSettings = b
                .get("settings")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            (t, st, 1, Vec::new(), None)
        }
    } else {
        let mv = b
            .get("meta_version")
            .and_then(Value::as_i64)
            .unwrap_or(1)
            .max(1);
        let t = b
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| existing.as_ref().map(|e| e.title.clone()))
            .unwrap_or_else(|| board_id.to_string());
        let st: BoardSettings = b
            .get("settings")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .or_else(|| existing.as_ref().map(|e| e.settings.clone()))
            .unwrap_or_default();
        (t, st, mv, parse_wire_members(b.get("members")), Some(mv))
    };
    let archive_version = b
        .get("archive_version")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let archive_reason = if force_manual_dissolve {
        Some(BoardArchiveReason::ManualDissolve)
    } else {
        parse_wire_archive_reason(b.get("archive_reason").and_then(Value::as_str))
    };
    let created_at = b
        .get("created_at")
        .and_then(Value::as_str)
        .or_else(|| existing.as_ref().map(|e| e.created_at.as_str()))
        .unwrap_or(&now);
    let last_active_at = b
        .get("last_active_at")
        .and_then(Value::as_str)
        .unwrap_or(created_at);
    let archived_at = if force_manual_dissolve {
        Some(b.get("archived_at").and_then(Value::as_str).unwrap_or(&now))
    } else {
        b.get("archived_at").and_then(Value::as_str)
    };
    let creator_key = b.get("creator_key").and_then(Value::as_str);
    let dissolved_by_key = b.get("dissolved_by_key").and_then(Value::as_str);
    let remote_members: Vec<BoardRemoteMember<'_>> = parsed_members
        .iter()
        .map(|(ident, sub, del, flt, targets, joined)| BoardRemoteMember {
            identity: ident,
            subscription_state: *sub,
            delivery_mode: *del,
            filter_mode: *flt,
            filter_targets: targets,
            joined_at: joined.as_deref(),
        })
        .collect();
    // P0-A: Inspect `apply_remote_board_snapshot` result strictly — never swallow host mismatch,
    // tombstone/stale skips, or transient SQLite errors!
    match store.apply_remote_board_snapshot(
        from_machine,
        BoardRemoteSnapshot {
            board_id,
            host_machine_id,
            title: &title,
            status,
            state_version,
            meta_version,
            archive_version,
            archive_reason,
            settings,
            creator_key,
            created_at,
            last_active_at,
            archived_at,
            dissolved_by_key,
            members: &remote_members,
            now_iso: &now,
        },
    ) {
        Ok(res) => {
            if matches!(
                res.code,
                Some("board_deleted_tombstone" | "stale_state_version")
            ) {
                return Ok(None);
            }
            Ok(Some((
                board_id.to_string(),
                state_version,
                acked_meta,
                archive_version,
            )))
        }
        Err(e @ StoreError::Sqlite(_)) => Err(e),
        Err(_) => Ok(None),
    }
}

struct InboundBoardFileTask {
    seq: Option<i64>,
    file_id: String,
    attachment_name: String,
}

fn local_board_file_matches_hash(
    engine: &CoreEngine,
    board_id: &str,
    file: &BoardPostFile,
    archived: bool,
) -> Option<String> {
    // Ignore untrusted wire `file.rel_path` completely; probe strictly within THIS board's own directory by file_id!
    let disk_path = resolve_board_file_local_by_id(
        &engine.state_dir,
        board_id,
        &file.file_id,
        &file.safe_name,
        archived,
    )?;
    let data = fs::read(&disk_path).ok()?;
    if data.len() as i64 == file.bytes && sha256_hex(&data).eq_ignore_ascii_case(&file.sha256) {
        Some(board_file_rel_path(board_id, &file.file_id, &file.safe_name, archived))
    } else {
        None
    }
}

fn apply_single_wire_post(
    engine: &CoreEngine,
    store: &mut crate::serve::store::CoreStore,
    from_machine: &str,
    board_id: &str,
    archived: bool,
    state_ver: i64,
    post_val: &Value,
    fallback_origin_id: &str,
    staged_by_name: &HashMap<String, &RelayInboundAttachment>,
    pending_file_tasks: &mut HashMap<String, InboundBoardFileTask>,
    already_ready_file_ids: &mut Vec<String>,
) -> Option<i64> {
    let author: BoardIdentity = serde_json::from_value(post_val.get("author")?.clone()).ok()?;
    let seq = post_val.get("seq").and_then(Value::as_i64).unwrap_or(0);
    if seq < 1 {
        return None;
    }
    let body = post_val.get("body").and_then(Value::as_str).unwrap_or("");
    let mentions: Vec<String> = post_val
        .get("mentions")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let created_at = post_val
        .get("created_at")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(now_iso);
    let raw_files: Vec<BoardPostFile> = post_val
        .get("files")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    // NEVER blindly mirror sender's `local_status: "ready"`!
    // Mark `ready` ONLY when verified on local disk already; otherwise `pending_sync` or `not_targeted`.
    let mut normalized_files: Vec<BoardPostFile> = Vec::with_capacity(raw_files.len());
    let mut post_staged_tasks: Vec<InboundBoardFileTask> = Vec::new();
    let mut post_pre_ready: Vec<String> = Vec::new();
    for mut f in raw_files {
        if f.uploaded_at.trim().is_empty() {
            f.uploaded_at = created_at.clone();
        }
        let att_name = make_board_attachment_name(board_id, &f.file_id);
        let has_staged = staged_by_name.contains_key(&att_name);
        let targeted = is_machine_targeted_for_file(&f.sync_machines, &engine.local_machine_id);
        if let Some(canonical_rel) = local_board_file_matches_hash(engine, board_id, &f, archived) {
            f.local_status = BoardFileLocalStatus::Ready;
            f.rel_path = canonical_rel;
            post_pre_ready.push(f.file_id.clone());
        } else {
            f.local_status = if targeted || has_staged {
                BoardFileLocalStatus::PendingSync
            } else {
                BoardFileLocalStatus::NotTargeted
            };
            f.rel_path = board_file_rel_path(board_id, &f.file_id, &f.safe_name, archived);
            if has_staged {
                post_staged_tasks.push(InboundBoardFileTask {
                    seq: Some(seq),
                    file_id: f.file_id.clone(),
                    attachment_name: att_name,
                });
            }
        }
        normalized_files.push(f);
    }
    let origin_post_id = post_val
        .get("origin_client_post_id")
        .and_then(Value::as_str)
        .unwrap_or(fallback_origin_id);
    if let Ok(res) = store.apply_remote_board_post(BoardPostReplay {
        board_id,
        host_machine_id: from_machine,
        seq,
        incoming_state_version: state_ver,
        post: BoardPostDraft {
            author: &author,
            body,
            mentions: &mentions,
            files: &normalized_files,
            created_at: &created_at,
            origin_client_post_id: origin_post_id,
        },
    }) {
        if res.applied {
            if let (Some(post), Ok(Some(board))) = (res.post, store.get_board(board_id)) {
                crate::serve::engine::board_notifier::enqueue_post_notifications(
                    store,
                    &board,
                    &post,
                    &engine.local_machine_id,
                );
            }
        }
        if res.applied || res.deduplicated {
            for fid in post_pre_ready {
                if !already_ready_file_ids.contains(&fid) {
                    already_ready_file_ids.push(fid);
                }
            }
            for task in post_staged_tasks {
                pending_file_tasks.entry(task.file_id.clone()).or_insert(task);
            }
            return Some(seq);
        }
    }
    None
}

async fn ingest_board_sync_frame(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) -> bool {
    let eng_bg = Arc::clone(engine);
    let ev_bg = event.clone();
    let acks = match engine
        .run_blocking_serialized(move || ingest_board_sync_frame_sync(&eng_bg, &ev_bg))
        .await
    {
        Ok(acks) => acks,
        Err(early_ret) => return early_ret,
    };

    if !acks.is_empty() {
        let mut boards_ack: Vec<Value> = Vec::new();
        let mut tombs_ack: Vec<Value> = Vec::new();
        let mut control_replies: Vec<Value> = Vec::new();
        for a in &acks {
            if a.get("tombstone_version").is_some() {
                tombs_ack.push(json!({
                    "ok": true,
                    "board_id": a["board_id"],
                    "final_state_version": a["tombstone_version"],
                }));
            } else {
                let ok_flag = a.get("ok").and_then(Value::as_bool).unwrap_or(true);
                let lpid = a.get("local_post_id").and_then(Value::as_str);
                let mut b_entry = json!({
                    "ok": ok_flag,
                    "board_id": a["board_id"],
                    "local_post_id": a.get("local_post_id").cloned().unwrap_or(Value::Null),
                });
                if let Some(seq) = a.get("acked_seq") {
                    b_entry["acked_seq"] = seq.clone();
                }
                if let Some(st_ver) = a.get("acked_state_version") {
                    b_entry["state_version"] = st_ver.clone();
                    b_entry["acked_state_version"] = st_ver.clone();
                }
                if let Some(mv) = a.get("acked_meta_version") {
                    b_entry["acked_meta_version"] = mv.clone();
                }
                if let Some(fa) = a.get("files_acked") {
                    b_entry["files_acked"] = fa.clone();
                }
                if let Some(ff) = a.get("files_failed") {
                    b_entry["files_failed"] = ff.clone();
                }
                boards_ack.push(b_entry);
                if let Some(lp) = lpid {
                    let st_ver = a.get("acked_state_version").cloned().unwrap_or(json!(0));
                    let seq = a.get("acked_seq").cloned().unwrap_or(json!(0));
                    let mut cr = json!({
                        "ok": ok_flag,
                        "status": a.get("status").and_then(Value::as_str).unwrap_or(if ok_flag { "acked" } else { "rejected" }),
                        "board_id": a["board_id"],
                        "local_post_id": lp,
                        "seq": seq,
                        "state_version": st_ver,
                    });
                    if let Some(ec) = a.get("error_code").and_then(Value::as_str) {
                        cr["error_code"] = json!(ec);
                    }
                    control_replies.push(cr);
                }
            }
        }
        let mut ack_payload = json!({
            "kind": "board_ack",
            "acks": acks,
            "boards": boards_ack,
            "tombstones": tombs_ack,
        });
        if !control_replies.is_empty() {
            ack_payload["control_replies"] = Value::Array(control_replies.clone());
            if control_replies.len() == 1 {
                ack_payload["control_reply"] = control_replies[0].clone();
            }
        }
        let body = serde_json::to_string(&ack_payload).unwrap_or_else(|_| "{}".to_string());
        send_reply_frame(
            engine,
            event,
            "board_ack",
            "board_ack",
            json!({ "kind": "board_ack" }),
            body,
        )
        .await;
    }
    true
}

fn ingest_board_sync_frame_sync(
    engine: &CoreEngine,
    event: &RelayInboundEvent,
) -> Result<Vec<Value>, bool> {
    let Some(payload) = extract_board_sync_payload(event) else {
        return Err(true);
    };
    let kind = payload
        .get("kind")
        .or_else(|| event.frame.pointer("/meta/kind"))
        .and_then(Value::as_str)
        .unwrap_or("");

    let mut staged_by_name: HashMap<String, &RelayInboundAttachment> = HashMap::new();
    for att in &event.attachments {
        staged_by_name.insert(att.original_name.clone(), att);
    }

    let mut acks: Vec<Value> = Vec::new();
    {
        let mut store = engine.lock_store();
        match kind {
            "host_deleted_tombstone" => {
                // ONLY `board_state_sync` + `kind == "host_deleted_tombstone"` permanently tombstones a board!
                if event.op != "board_state_sync" {
                    return Err(true);
                }
                if let Some(tombs) = payload.get("tombstones").and_then(Value::as_array) {
                    let now = now_iso();
                    for t in tombs {
                        let Some(bid) = t.get("board_id").and_then(Value::as_str) else {
                            continue;
                        };
                        let fver = t.get("final_state_version").and_then(Value::as_i64).unwrap_or(1).max(1);
                        let del_by = t.get("deleted_by_key").and_then(Value::as_str);
                        let del_at = t.get("deleted_at").and_then(Value::as_str).unwrap_or(&now);
                        let _ = store.apply_remote_board_tombstone(
                            &event.from_machine,
                            BoardRemoteTombstone {
                                board_id: bid,
                                host_machine_id: &event.from_machine,
                                final_state_version: fver,
                                deleted_by_key: del_by,
                                deleted_at: del_at,
                                now_iso: &now,
                            },
                        );
                        acks.push(json!({ "board_id": bid, "tombstone_version": fver }));
                    }
                }
            }
            "host_state_push" | "host_push_batch" => {
                let is_file_sync_only = payload
                    .get("file_sync_only")
                    .or_else(|| event.frame.pointer("/meta/file_sync_only"))
                    .and_then(Value::as_bool)
                    == Some(true);

                // Index optional top-level `file_manifest` by `board_id`
                let mut manifest_by_board: HashMap<String, Vec<&Value>> = HashMap::new();
                if let Some(mf_arr) = payload.get("file_manifest").and_then(Value::as_array) {
                    for entry in mf_arr {
                        if let Some(bid) = entry.get("board_id").and_then(Value::as_str) {
                            manifest_by_board.entry(bid.to_string()).or_default().push(entry);
                        }
                    }
                }

                // Collect boards from `payload.boards` (and any board mentioned only in `file_manifest` for file_sync_only)
                let mut board_entries: Vec<(String, Option<&Value>)> = Vec::new();
                let mut seen_boards: HashSet<String> = HashSet::new();
                if let Some(boards) = payload.get("boards").and_then(Value::as_array) {
                    for b in boards {
                        if let Some(bid) = b.get("board_id").and_then(Value::as_str) {
                            if seen_boards.insert(bid.to_string()) {
                                board_entries.push((bid.to_string(), Some(b)));
                            }
                        }
                    }
                }
                for bid in manifest_by_board.keys() {
                    if seen_boards.insert(bid.clone()) {
                        board_entries.push((bid.clone(), None));
                    }
                }

                for (bid_hint, maybe_wire_board) in board_entries {
                    let wire_posts_empty = maybe_wire_board
                        .and_then(|b| b.get("posts").and_then(Value::as_array))
                        .map(|a| a.is_empty())
                        .unwrap_or(true);
                    let treat_as_file_only = is_file_sync_only && wire_posts_empty;

                    let (bid, st_ver, acked_meta_opt, archived) = if treat_as_file_only {
                        // NEVER overwrite board metadata/members with a sparse `file_sync_only` stub!
                        let existing_opt = store.get_board(&bid_hint).ok().flatten();
                        let Some(existing) = existing_opt else {
                            // Snapshot has not arrived yet: reply with retryable `board_snapshot_pending`
                            // so host backs off 15s instead of waiting out the full 60s sending lease!
                            let mut pending_fids: Vec<String> = Vec::new();
                            if let Some(mf_items) = manifest_by_board.get(&bid_hint) {
                                for mf in mf_items {
                                    if let Some(fid) = mf.get("file_id").and_then(Value::as_str) {
                                        if !pending_fids.iter().any(|x| x == fid) {
                                            pending_fids.push(fid.to_string());
                                        }
                                    }
                                }
                            }
                            for att_name in staged_by_name.keys() {
                                if let Some((att_bid, att_fid)) = parse_board_attachment_name(att_name) {
                                    if att_bid == bid_hint && !pending_fids.contains(&att_fid) {
                                        pending_fids.push(att_fid);
                                    }
                                }
                            }
                            if !pending_fids.is_empty() {
                                let fails: Vec<Value> = pending_fids
                                    .into_iter()
                                    .map(|fid| json!({ "file_id": fid, "code": "board_snapshot_pending" }))
                                    .collect();
                                acks.push(json!({
                                    "board_id": bid_hint,
                                    "files_failed": fails,
                                }));
                            }
                            continue;
                        };
                        if existing.host_machine_id != event.from_machine {
                            continue;
                        }
                        (
                            existing.board_id,
                            existing.state_version,
                            None,
                            existing.status == BoardStatus::Archived,
                        )
                    } else {
                        let Some(b) = maybe_wire_board else {
                            continue;
                        };
                        let applied = match apply_snapshot_from_wire(&mut store, &event.from_machine, b, false) {
                            Ok(v) => v,
                            Err(StoreError::Sqlite(_)) => return Err(false),
                            Err(_) => None,
                        };
                        let Some((bid, st_ver, acked_meta_opt, _arch_ver)) = applied else {
                            continue;
                        };
                        // Re-verify board ownership after snapshot apply (P0-A defense-in-depth!)
                        let Ok(Some(board_row)) = store.get_board(&bid) else {
                            continue;
                        };
                        if board_row.host_machine_id != event.from_machine {
                            continue;
                        }
                        let archived = board_row.status == BoardStatus::Archived;
                        (bid, st_ver, acked_meta_opt, archived)
                    };

                    let mut file_tasks: HashMap<String, InboundBoardFileTask> = HashMap::new();
                    let mut files_acked: Vec<String> = Vec::new();
                    let mut files_failed: Vec<Value> = Vec::new();

                    if !treat_as_file_only {
                        if let Some(posts) = maybe_wire_board.and_then(|b| b.get("posts").and_then(Value::as_array)) {
                            for p in posts {
                                let _ = apply_single_wire_post(
                                    engine,
                                    &mut store,
                                    &event.from_machine,
                                    &bid,
                                    archived,
                                    st_ver,
                                    p,
                                    &event.relay_id,
                                    &staged_by_name,
                                    &mut file_tasks,
                                    &mut files_acked,
                                );
                            }
                        }
                    }
                    // Always report true contiguous seq from SQLite so out-of-order posts never advance past gaps!
                    let contiguous_seq = store.get_contiguous_board_seq(&bid).unwrap_or(0);

                    // Merge top-level `file_manifest` entries for this board
                    if let Some(mf_items) = manifest_by_board.get(&bid) {
                        for mf in mf_items {
                            let Some(fid) = mf.get("file_id").and_then(Value::as_str) else {
                                continue;
                            };
                            if files_acked.iter().any(|x| x == fid) {
                                continue;
                            }
                            let att_name = mf
                                .get("attachment_name")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| make_board_attachment_name(&bid, fid));
                            file_tasks.entry(fid.to_string()).or_insert_with(|| InboundBoardFileTask {
                                seq: mf.get("seq").and_then(Value::as_i64),
                                file_id: fid.to_string(),
                                attachment_name: att_name,
                            });
                        }
                    }

                    // Also pick up any staged attachment named `<board_id>__<file_id>` matching a known post
                    for att_name in staged_by_name.keys() {
                        let Some((att_bid, att_fid)) = parse_board_attachment_name(att_name) else {
                            continue;
                        };
                        if att_bid != bid || file_tasks.contains_key(&att_fid) || files_acked.contains(&att_fid) {
                            continue;
                        }
                        if let Ok(Some(known_post)) = store.get_board_post_by_file_id(&bid, &att_fid) {
                            if known_post.files.iter().any(|f| f.file_id == att_fid) {
                                file_tasks.insert(
                                    att_fid.clone(),
                                    InboundBoardFileTask {
                                        seq: Some(known_post.seq),
                                        file_id: att_fid,
                                        attachment_name: att_name.clone(),
                                    },
                                );
                            }
                        }
                    }

                    // Verify SHA-256 + bytes and atomically stage each inbound attachment into `<state_dir>/boards/.../files/`
                    // Double-check board host authority before touching disk (P0-A) and require authoritative local post
                    // metadata (`known_file`) before staging/acking (P1-#4: prevent orphan file_sync_only before post arrival).
                    let board_host_verified = store
                        .get_board(&bid)
                        .ok()
                        .flatten()
                        .is_some_and(|b| b.host_machine_id == event.from_machine);
                    if !board_host_verified {
                        continue;
                    }
                    for task in file_tasks.into_values() {
                        let Some(staged_att) = staged_by_name.get(&task.attachment_name) else {
                            files_failed.push(json!({
                                "file_id": task.file_id,
                                "code": "staged_file_missing",
                            }));
                            continue;
                        };
                        // Authoritative post metadata in local store is REQUIRED before staging (P1-#4)
                        let known_post = task
                            .seq
                            .and_then(|s| store.get_board_post(&bid, s).ok().flatten())
                            .or_else(|| store.get_board_post_by_file_id(&bid, &task.file_id).ok().flatten());
                        let known_file = known_post
                            .as_ref()
                            .and_then(|p| p.files.iter().find(|f| f.file_id == task.file_id));
                        let (Some(kp), Some(kf)) = (known_post.as_ref(), known_file) else {
                            files_failed.push(json!({
                                "file_id": task.file_id,
                                "code": "board_post_pending",
                            }));
                            continue;
                        };
                        let auth_seq = kp.seq;
                        let auth_safe_name = kf.safe_name.as_str();
                        let auth_sha = kf.sha256.as_str();
                        let auth_bytes = Some(kf.bytes);

                        match stage_remote_board_file_verified(
                            &engine.state_dir,
                            &bid,
                            &task.file_id,
                            auth_safe_name,
                            &staged_att.local_path,
                            auth_sha,
                            auth_bytes,
                            archived,
                        ) {
                            Ok(outcome) => {
                                let _ = store.patch_board_post_file(
                                    &bid,
                                    auth_seq,
                                    &task.file_id,
                                    BoardPostFilePatch {
                                        local_status: Some(BoardFileLocalStatus::Ready),
                                        rel_path: Some(outcome.rel_path),
                                    },
                                );
                                if !files_acked.contains(&task.file_id) {
                                    files_acked.push(task.file_id);
                                }
                            }
                            Err(("storage_temp_error", _)) => {
                                // Retain relay bundle so M4 retries after transient disk error!
                                return Err(false);
                            }
                            Err((code, _)) => {
                                let _ = store.patch_board_post_file(
                                    &bid,
                                    auth_seq,
                                    &task.file_id,
                                    BoardPostFilePatch {
                                        local_status: Some(BoardFileLocalStatus::Failed),
                                        rel_path: None,
                                    },
                                );
                                files_failed.push(json!({
                                    "file_id": task.file_id,
                                    "code": code,
                                }));
                            }
                        }
                    }

                    let mut ack_obj = json!({
                        "board_id": bid,
                    });
                    if !treat_as_file_only {
                        ack_obj["acked_seq"] = json!(contiguous_seq);
                        ack_obj["acked_state_version"] = json!(st_ver);
                        if let Some(mv) = acked_meta_opt {
                            ack_obj["acked_meta_version"] = json!(mv);
                        }
                    }
                    if !files_acked.is_empty() {
                        ack_obj["files_acked"] = json!(files_acked);
                    }
                    if !files_failed.is_empty() {
                        ack_obj["files_failed"] = json!(files_failed);
                    }
                    acks.push(ack_obj);
                }
            }
            "client_post_submit" => {
                // Remote participant submitted a post (optionally WITH attachments) to a board hosted on THIS machine.
                // CRITICAL: Verify verified source principal, board authority, active membership, and active status
                // BEFORE staging any client files! Never early-return without sending rejection ACK when `local_post_id` is known.
                let local_post_id = payload.get("local_post_id").cloned();
                let Some(bid) = payload.get("board_id").and_then(Value::as_str) else {
                    return Err(true);
                };
                let parsed_author = payload
                    .get("actor")
                    .or_else(|| payload.get("author"))
                    .and_then(|v| serde_json::from_value::<BoardIdentity>(v.clone()).ok());
                if parsed_author.is_none() {
                    if let Some(lp) = local_post_id {
                        acks.push(json!({
                            "ok": false,
                            "board_id": bid,
                            "local_post_id": lp,
                            "status": "rejected",
                            "error_code": "invalid_input",
                        }));
                    }
                } else if let Some(author) = parsed_author {
                    let expected_source = format!(
                        "{}/{}/{}",
                        author.host, author.surface, author.conversation_id
                    );
                    let frame_source = event
                        .frame
                        .get("source")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let source_verified = event
                        .frame
                        .pointer("/meta/source_identity_verified")
                        .and_then(Value::as_bool)
                        == Some(true);
                    if author.machine_id != event.from_machine
                        || frame_source.starts_with("core/system/")
                        || frame_source != expected_source
                        || !source_verified
                    {
                        acks.push(json!({
                            "ok": false,
                            "board_id": bid,
                            "local_post_id": local_post_id,
                            "status": "rejected",
                            "error_code": "source_identity_unverified",
                        }));
                    } else {
                        let board_opt = store.get_board(bid).ok().flatten();
                        match board_opt {
                            None => {
                                acks.push(json!({
                                    "ok": false,
                                    "board_id": bid,
                                    "local_post_id": local_post_id,
                                    "status": "rejected_deleted",
                                    "error_code": "board_not_found",
                                }));
                            }
                            Some(board) if board.host_machine_id != engine.local_machine_id => {
                                acks.push(json!({
                                    "ok": false,
                                    "board_id": bid,
                                    "local_post_id": local_post_id,
                                    "status": "rejected",
                                    "error_code": "host_authority_mismatch",
                                }));
                            }
                            Some(board) => {
                                // Check active membership (exact parity with `append_board_post_with_files`!)
                                // BEFORE archived status AND BEFORE touching disk!
                                let author_key = author.key().unwrap_or_default();
                                let member_active = store
                                    .get_board_member(bid, &author_key)
                                    .ok()
                                    .flatten()
                                    .is_some_and(|m| {
                                        m.subscription_state == BoardSubscriptionState::Active
                                            && m.identity == author
                                    });
                                if !member_active {
                                    acks.push(json!({
                                        "ok": false,
                                        "board_id": bid,
                                        "local_post_id": local_post_id,
                                        "status": "rejected",
                                        "error_code": "forbidden",
                                    }));
                                } else if board.status != BoardStatus::Active {
                                    acks.push(json!({
                                        "ok": false,
                                        "board_id": bid,
                                        "local_post_id": local_post_id,
                                        "status": "rejected_archived",
                                        "error_code": "board_archived",
                                    }));
                                } else {
                                    let members = store.list_board_members(bid, true).unwrap_or_default();
                                    let sync_targets_res = compute_board_file_sync_targets(
                                        &board,
                                        payload.get("sync_machines"),
                                        &engine.local_machine_id,
                                        &members,
                                    );
                                    let incoming_files: Vec<Value> = payload
                                        .get("files")
                                        .and_then(Value::as_array)
                                        .cloned()
                                        .unwrap_or_default();
                                    if sync_targets_res.is_err() {
                                        acks.push(json!({
                                            "ok": false,
                                            "board_id": bid,
                                            "local_post_id": local_post_id,
                                            "status": "rejected",
                                            "error_code": "invalid_input",
                                        }));
                                    } else if incoming_files.len() > 16 {
                                        acks.push(json!({
                                            "ok": false,
                                            "board_id": bid,
                                            "local_post_id": local_post_id,
                                            "status": "rejected",
                                            "error_code": "relay_bundle_too_large",
                                        }));
                                    } else {
                                        let (sync_machines, concrete_peers) = sync_targets_res.unwrap();
                                        let now = now_iso();
                                        let created_at = payload
                                            .get("created_at")
                                            .and_then(Value::as_str)
                                            .unwrap_or(&now);

                                        let mut staged_files: Vec<BoardPostFile> =
                                            Vec::with_capacity(incoming_files.len());
                                        let mut created_disk_paths: Vec<PathBuf> = Vec::new();
                                        let mut stage_err: Option<&'static str> = None;

                                        let mut seen_incoming_fids: HashSet<String> = HashSet::new();
                                        for raw_f in &incoming_files {
                                            let Some(fid) = raw_f.get("file_id").and_then(Value::as_str) else {
                                                stage_err = Some("invalid_input");
                                                break;
                                            };
                                            if !seen_incoming_fids.insert(fid.to_string()) {
                                                stage_err = Some("invalid_input");
                                                break;
                                            }
                                            let safe_name = raw_f
                                                .get("safe_name")
                                                .and_then(Value::as_str)
                                                .unwrap_or("file.bin");
                                            let expected_sha = raw_f
                                                .get("sha256")
                                                .and_then(Value::as_str)
                                                .unwrap_or("");
                                            let expected_bytes = raw_f.get("bytes").and_then(Value::as_i64);
                                            // Reject cross-post `file_id` reuse with differing hash/size even if `safe_name` changed!
                                            if let Ok(Some(prev_post)) = store.get_board_post_by_file_id(bid, fid) {
                                                if let Some(prev_f) = prev_post.files.iter().find(|f| f.file_id == fid) {
                                                    if !prev_f.sha256.eq_ignore_ascii_case(expected_sha)
                                                        || expected_bytes.is_some_and(|b| b != prev_f.bytes)
                                                    {
                                                        stage_err = Some("board_file_hash_conflict");
                                                        break;
                                                    }
                                                }
                                            }
                                            let att_name = make_board_attachment_name(bid, fid);
                                            let Some(staged_att) = staged_by_name.get(&att_name) else {
                                                stage_err = Some("staged_file_missing");
                                                break;
                                            };
                                            match stage_remote_board_file_verified(
                                                &engine.state_dir,
                                                bid,
                                                fid,
                                                safe_name,
                                                &staged_att.local_path,
                                                expected_sha,
                                                expected_bytes,
                                                false,
                                            ) {
                                                Ok(outcome) => {
                                                    if !outcome.existed_before {
                                                        created_disk_paths.push(outcome.local_path);
                                                    }
                                                    let uploaded_at = raw_f
                                                        .get("uploaded_at")
                                                        .and_then(Value::as_str)
                                                        .unwrap_or(created_at)
                                                        .to_string();
                                                    staged_files.push(BoardPostFile {
                                                        file_id: fid.to_string(),
                                                        safe_name: outcome.safe_name,
                                                        bytes: outcome.bytes,
                                                        sha256: outcome.sha256,
                                                        rel_path: outcome.rel_path,
                                                        local_status: BoardFileLocalStatus::Ready,
                                                        sync_machines: sync_machines.clone(),
                                                        uploaded_at,
                                                        bundle_id: raw_f
                                                            .get("bundle_id")
                                                            .and_then(Value::as_str)
                                                            .map(str::to_string),
                                                        bundle_label: raw_f
                                                            .get("bundle_label")
                                                            .and_then(Value::as_str)
                                                            .map(str::to_string),
                                                    });
                                                }
                                                Err(("storage_temp_error", _)) => {
                                                    for p in &created_disk_paths {
                                                        let _ = fs::remove_file(p);
                                                    }
                                                    return Err(false);
                                                }
                                                Err((code, _)) => {
                                                    stage_err = Some(code);
                                                    break;
                                                }
                                            }
                                        }

                                        if let Some(err_code) = stage_err {
                                            for p in &created_disk_paths {
                                                let _ = fs::remove_file(p);
                                            }
                                            acks.push(json!({
                                                "ok": false,
                                                "board_id": bid,
                                                "local_post_id": local_post_id,
                                                "status": "rejected",
                                                "error_code": err_code,
                                            }));
                                        } else {
                                            let body = payload.get("body").and_then(Value::as_str).unwrap_or("");
                                            let mentions: Vec<String> = payload
                                                .get("mentions")
                                                .and_then(Value::as_array)
                                                .map(|a| {
                                                    a.iter()
                                                        .filter_map(Value::as_str)
                                                        .map(str::to_string)
                                                        .collect()
                                                })
                                                .unwrap_or_default();
                                            let origin_id = payload
                                                .get("origin_client_post_id")
                                                .or_else(|| payload.get("local_post_id"))
                                                .and_then(Value::as_str)
                                                .unwrap_or(&event.relay_id);

                                            // Enqueue file sync as Pending for ALL targeted remote peers including `event.from_machine`,
                                            // because the client cleans its transient `.outbox/` upon ACK and relies on host sync
                                            // to materialize verified files into `boards/<board_id>/files/` (Node parity, P0-8).
                                            let mut sync_targets: Vec<BoardFileSyncTarget<'_>> = Vec::new();
                                            if !staged_files.is_empty() {
                                                for peer_mid in &concrete_peers {
                                                    for f in &staged_files {
                                                        sync_targets.push(BoardFileSyncTarget::File {
                                                            file_id: f.file_id.as_str(),
                                                            peer_machine_id: peer_mid.as_str(),
                                                            status: BoardFileSyncStatus::Pending,
                                                        });
                                                    }
                                                }
                                            }

                                            match store.append_board_post_with_files(
                                                BoardPostAppend {
                                                    board_id: bid,
                                                    host_machine_id: &engine.local_machine_id,
                                                    post: BoardPostDraft {
                                                        author: &author,
                                                        body,
                                                        mentions: &mentions,
                                                        files: &staged_files,
                                                        created_at,
                                                        origin_client_post_id: origin_id,
                                                    },
                                                },
                                                BoardPostFileWork {
                                                    staged_ops: &[],
                                                    sync_targets: &sync_targets,
                                                },
                                            ) {
                                                Ok(res) => {
                                                    if res.deduplicated {
                                                        for p in &created_disk_paths {
                                                            let _ = fs::remove_file(p);
                                                        }
                                                    } else {
                                                        crate::serve::engine::board_notifier::enqueue_post_notifications(
                                                            &mut store,
                                                            &board,
                                                            &res.post,
                                                            &engine.local_machine_id,
                                                        );
                                                    }
                                                    acks.push(json!({
                                                        "ok": true,
                                                        "board_id": bid,
                                                        "local_post_id": local_post_id,
                                                        "acked_seq": res.post.seq,
                                                        "acked_state_version": board.state_version,
                                                        "acked_meta_version": board.meta_version,
                                                    }));
                                                }
                                                Err(StoreError::Sqlite(_)) => {
                                                    // Transient SQLite busy/IO error: clean up newly staged files and retain M4 event for retry!
                                                    for p in &created_disk_paths {
                                                        let _ = fs::remove_file(p);
                                                    }
                                                    return Err(false);
                                                }
                                                Err(err) => {
                                                    for p in &created_disk_paths {
                                                        let _ = fs::remove_file(p);
                                                    }
                                                    let err_code = match err {
                                                        StoreError::Conflict(c) => c,
                                                        StoreError::Invalid(c) => c,
                                                        _ => "board_post_conflict",
                                                    };
                                                    acks.push(json!({
                                                        "ok": false,
                                                        "board_id": bid,
                                                        "local_post_id": local_post_id,
                                                        "status": "rejected",
                                                        "error_code": err_code,
                                                    }));
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {
                // Single-post fallback format `{ board_id, post }`
                if let (Some(bid), Some(post_val)) = (
                    payload
                        .get("board_id")
                        .or_else(|| event.frame.pointer("/meta/board_id"))
                        .and_then(Value::as_str),
                    payload.get("post"),
                ) {
                    let st_ver = payload.get("state_version").and_then(Value::as_i64).unwrap_or(0);
                    let archived = store
                        .get_board(bid)
                        .ok()
                        .flatten()
                        .is_some_and(|br| br.status == BoardStatus::Archived);
                    let mut dummy_tasks = HashMap::new();
                    let mut dummy_ready = Vec::new();
                    if apply_single_wire_post(
                        engine,
                        &mut store,
                        &event.from_machine,
                        bid,
                        archived,
                        st_ver,
                        post_val,
                        &event.relay_id,
                        &staged_by_name,
                        &mut dummy_tasks,
                        &mut dummy_ready,
                    )
                    .is_some()
                    {
                        let contiguous_seq = store.get_contiguous_board_seq(bid).unwrap_or(0);
                        acks.push(json!({ "board_id": bid, "acked_seq": contiguous_seq }));
                    }
                }
            }
        }
    }
    Ok(acks)
}

/// CRITICAL (B/P0-6): In Node `board-sync.mjs:1340-1435`, `op: "board_dissolved"` is a
/// RECOVERABLE manual-dissolve archive (`status: "archived", archive_reason: "manual_dissolve"`),
/// NEVER an irreversible permanent deletion tombstone! Send `board_ack` back so host stops retrying.
async fn ingest_board_dissolved(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) -> bool {
    let Some(payload) = extract_board_sync_payload(event) else {
        return true;
    };
    let from_mid = event.from_machine.clone();
    let applied_res = engine
        .with_store(move |store| apply_snapshot_from_wire(store, &from_mid, &payload, true))
        .await;
    let applied = match applied_res {
        Ok(v) => v,
        Err(StoreError::Sqlite(_)) => return false,
        Err(_) => None,
    };
    if let Some((bid, st_ver, acked_meta_opt, arch_ver)) = applied {
        let dissolve_ver = arch_ver.max(st_ver);
        let mut ack_entry = json!({
            "ok": true,
            "board_id": bid,
            "acked_seq": 0,
            "state_version": st_ver,
            "acked_state_version": st_ver,
            "notified_dissolve_version": dissolve_ver,
        });
        if let Some(mv) = acked_meta_opt {
            ack_entry["acked_meta_version"] = json!(mv);
        }
        let ack_payload = json!({
            "kind": "board_ack",
            "acks": [ack_entry.clone()],
            "boards": [ack_entry],
            "tombstones": [],
        });
        let body = serde_json::to_string(&ack_payload).unwrap_or_else(|_| "{}".to_string());
        send_reply_frame(
            engine,
            event,
            "board_ack",
            "board_dissolved_ack",
            json!({ "kind": "board_ack" }),
            body,
        )
        .await;
    }
    true
}

fn ingest_board_ack(engine: &CoreEngine, event: &RelayInboundEvent) {
    let Some(payload) = extract_board_sync_payload(event) else {
        return;
    };
    let now = now_iso();
    let now_ms = Utc::now().timestamp_millis();
    let mut store = engine.lock_store();

    // Track settled `(board_id, file_id)` pairs so dual `acks[]` + `boards[]` wire arrays never double-increment retries!
    let mut settled_file_acks: HashSet<(String, String)> = HashSet::new();
    let mut settled_file_fails: HashSet<(String, String)> = HashSet::new();

    let settle_board_file_acks = |store: &mut crate::serve::store::CoreStore,
                                  settled_acks: &mut HashSet<(String, String)>,
                                  settled_fails: &mut HashSet<(String, String)>,
                                  board_id: &str,
                                  entry: &Value| {
        let host_ok = store
            .get_board(board_id)
            .ok()
            .flatten()
            .is_some_and(|b| b.host_machine_id == engine.local_machine_id);
        if !host_ok {
            return;
        }
        if let Some(arr) = entry.get("files_acked").and_then(Value::as_array) {
            for fid_val in arr {
                let Some(fid) = fid_val.as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                if !settled_acks.insert((board_id.to_string(), fid.to_string())) {
                    continue;
                }
                if let Ok(Some(cur)) = store.get_board_file_sync_item(board_id, fid, &event.from_machine) {
                    if cur.status != BoardFileSyncStatus::Acked {
                        let _ = store.patch_board_file_sync_status(
                            board_id,
                            fid,
                            &event.from_machine,
                            BoardFileSyncPatch {
                                expected_status: cur.status,
                                status: BoardFileSyncStatus::Acked,
                                retry_count: Some(0),
                                next_retry_at: Some(0),
                                last_error: Some(None),
                                now_iso: &now,
                            },
                        );
                    }
                }
            }
        }
        if let Some(arr) = entry.get("files_failed").and_then(Value::as_array) {
            for fail in arr {
                let Some(fid) = fail.get("file_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if !settled_fails.insert((board_id.to_string(), fid.to_string())) {
                    continue;
                }
                let code = fail
                    .get("code")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("file_sync_failed");
                if let Ok(Some(cur)) = store.get_board_file_sync_item(board_id, fid, &event.from_machine) {
                    if cur.status == BoardFileSyncStatus::Acked {
                        continue;
                    }
                    let next_retry = cur.retry_count.saturating_add(1);
                    let permanent = matches!(
                        code.trim().to_ascii_lowercase().as_str(),
                        "board_file_hash_conflict"
                            | "board_file_too_large"
                            | "board_quota_exceeded"
                            | "invalid_input"
                            | "invalid_attachment"
                            | "source_file_missing"
                            | "host_authority_mismatch"
                            | "relay_bundle_too_large"
                            | "relay_bundle_entry_too_large"
                            | "relay_file_route_denied"
                            | "relay_attachment_path_not_allowed"
                    ) || next_retry > 8;
                    let (target_status, next_at) = if permanent {
                        (BoardFileSyncStatus::Failed, 0)
                    } else {
                        let shift = next_retry.saturating_sub(1).clamp(0, 4) as u32;
                        let backoff = 15_000i64.saturating_mul(1i64 << shift).min(300_000);
                        (BoardFileSyncStatus::Pending, now_ms + backoff)
                    };
                    let _ = store.patch_board_file_sync_status(
                        board_id,
                        fid,
                        &event.from_machine,
                        BoardFileSyncPatch {
                            expected_status: cur.status,
                            status: target_status,
                            retry_count: Some(next_retry),
                            next_retry_at: Some(next_at),
                            last_error: Some(Some(code)),
                            now_iso: &now,
                        },
                    );
                }
            }
        }
    };

    // Only transition outbox when `event.from_machine` owns `item.host_machine_id`,
    // and map rejections honestly to RejectedArchived/RejectedDeleted/DeadLetter (NEVER false Acked!).
    // Must accept `Dispatching` as well so fast LAN/loopback ACKs arriving before sender finishes patch never get dropped!
    let mut outbox_dirs_to_cleanup: Vec<String> = Vec::new();
    let settle_outbox = |store: &mut crate::serve::store::CoreStore,
                         cleanup_dirs: &mut Vec<String>,
                         local_post_id: &str,
                         ok_flag: bool,
                         status_hint: Option<&str>,
                         err_code: Option<&str>| {
        if let Ok(Some(item)) = store.get_board_remote_outbox(local_post_id) {
            if item.host_machine_id != event.from_machine {
                return;
            }
            if matches!(
                item.status,
                crate::serve::store::BoardOutboxStatus::Pending
                    | crate::serve::store::BoardOutboxStatus::Dispatching
                    | crate::serve::store::BoardOutboxStatus::Sent
                    | crate::serve::store::BoardOutboxStatus::Unknown
            ) {
                let target_status = if ok_flag {
                    crate::serve::store::BoardOutboxStatus::Acked
                } else {
                    let is_archived = matches!(
                        status_hint,
                        Some("rejected_archived" | "board_archived")
                    ) || matches!(
                        err_code,
                        Some("rejected_archived" | "board_archived")
                    );
                    let is_deleted = matches!(
                        status_hint,
                        Some("rejected_deleted" | "board_deleted_tombstone" | "board_not_found")
                    ) || matches!(
                        err_code,
                        Some("rejected_deleted" | "board_deleted_tombstone" | "board_not_found")
                    );
                    if is_archived {
                        crate::serve::store::BoardOutboxStatus::RejectedArchived
                    } else if is_deleted {
                        crate::serve::store::BoardOutboxStatus::RejectedDeleted
                    } else {
                        crate::serve::store::BoardOutboxStatus::DeadLetter
                    }
                };
                if let Ok(Some(_)) = store.patch_board_outbox_status(
                    local_post_id,
                    crate::serve::store::BoardOutboxPatch {
                        expected_status: item.status,
                        expected_updated_at: &item.updated_at,
                        status: target_status,
                        retry_count: None,
                        next_retry_at: None,
                        last_error_code: if ok_flag { None } else { Some(err_code.or(status_hint)) },
                        now_iso: &now,
                    },
                ) {
                    cleanup_dirs.push(local_post_id.to_string());
                }
            }
        }
    };

    let advance_host_sync = |store: &mut crate::serve::store::CoreStore,
                             board_id: &str,
                             entry: &Value| {
        // Only the board's host machine maintains `board_sync_state` for peers (P2-2)!
        let is_host = store
            .get_board(board_id)
            .ok()
            .flatten()
            .is_some_and(|b| b.host_machine_id == engine.local_machine_id);
        if !is_host {
            return;
        }
        let seq_opt = entry.get("acked_seq").and_then(Value::as_i64);
        let st_opt = entry
            .get("acked_state_version")
            .or_else(|| entry.get("state_version"))
            .and_then(Value::as_i64);
        let mv_opt = entry
            .get("acked_meta_version")
            .or_else(|| entry.get("meta_version"))
            .and_then(Value::as_i64);
        let dv_opt = entry.get("notified_dissolve_version").and_then(Value::as_i64);
        if seq_opt.is_none() && st_opt.is_none() && mv_opt.is_none() && dv_opt.is_none() {
            return;
        }
        let _ = store.advance_board_sync_state(
            board_id,
            &event.from_machine,
            BoardSyncAdvance {
                acked_seq: seq_opt.unwrap_or(0).max(0),
                acked_state_version: st_opt.unwrap_or(0).max(0),
                acked_meta_version: mv_opt.unwrap_or(0).max(0),
                notified_dissolve_version: dv_opt.unwrap_or(0).max(0),
                synced_at: Some(&now),
            },
        );
    };

    if let Some(acks) = payload.get("acks").and_then(Value::as_array) {
        for ack in acks {
            if ack.get("ok").and_then(Value::as_bool) == Some(false) {
                if let Some(lpid) = ack.get("local_post_id").and_then(Value::as_str) {
                    settle_outbox(
                        &mut store,
                        &mut outbox_dirs_to_cleanup,
                        lpid,
                        false,
                        ack.get("status").and_then(Value::as_str),
                        ack.pointer("/error/code")
                            .or_else(|| ack.get("error_code"))
                            .and_then(Value::as_str),
                    );
                }
                if let Some(bid) = ack.get("board_id").and_then(Value::as_str) {
                    settle_board_file_acks(&mut store, &mut settled_file_acks, &mut settled_file_fails, bid, ack);
                }
                continue;
            }
            if let Some(lpid) = ack.get("local_post_id").and_then(Value::as_str) {
                settle_outbox(&mut store, &mut outbox_dirs_to_cleanup, lpid, true, None, None);
            }
            let Some(bid) = ack.get("board_id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(tver) = ack
                .get("tombstone_version")
                .or_else(|| ack.get("final_state_version"))
                .and_then(Value::as_i64)
            {
                let _ = store.ack_board_tombstone_sync(bid, &event.from_machine, tver);
                continue;
            }
            advance_host_sync(&mut store, bid, ack);
            settle_board_file_acks(&mut store, &mut settled_file_acks, &mut settled_file_fails, bid, ack);
        }
    }

    if let Some(boards) = payload.get("boards").and_then(Value::as_array) {
        for b in boards {
            if b.get("ok").and_then(Value::as_bool) == Some(false) {
                if let Some(bid) = b.get("board_id").and_then(Value::as_str) {
                    settle_board_file_acks(&mut store, &mut settled_file_acks, &mut settled_file_fails, bid, b);
                }
                continue;
            }
            if let Some(lpid) = b.get("local_post_id").and_then(Value::as_str) {
                settle_outbox(&mut store, &mut outbox_dirs_to_cleanup, lpid, true, None, None);
            }
            if let Some(bid) = b.get("board_id").and_then(Value::as_str) {
                advance_host_sync(&mut store, bid, b);
                settle_board_file_acks(&mut store, &mut settled_file_acks, &mut settled_file_fails, bid, b);
            }
        }
    }
    if let Some(tombs) = payload.get("tombstones").and_then(Value::as_array) {
        for t in tombs {
            if t.get("ok").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            if let (Some(bid), Some(fver)) = (
                t.get("board_id").and_then(Value::as_str),
                t.get("final_state_version")
                    .or_else(|| t.get("tombstone_version"))
                    .and_then(Value::as_i64),
            ) {
                let _ = store.ack_board_tombstone_sync(bid, &event.from_machine, fver);
            }
        }
    }
    let mut ctrl_items: Vec<&Value> = Vec::new();
    if let Some(cr) = payload.get("control_reply").filter(|v| v.is_object()) {
        ctrl_items.push(cr);
    }
    if let Some(arr) = payload.get("control_replies").and_then(Value::as_array) {
        for cr in arr {
            if cr.is_object() {
                ctrl_items.push(cr);
            }
        }
    }
    for cr in ctrl_items {
        if let Some(lpid) = cr.get("local_post_id").and_then(Value::as_str) {
            let ok_flag = cr.get("ok").and_then(Value::as_bool) == Some(true);
            let st_hint = cr.get("status").and_then(Value::as_str);
            let err_code = cr
                .pointer("/error/code")
                .or_else(|| cr.get("error_code"))
                .and_then(Value::as_str);
            settle_outbox(&mut store, &mut outbox_dirs_to_cleanup, lpid, ok_flag, st_hint, err_code);
        }
    }
    drop(store);
    for lpid in outbox_dirs_to_cleanup {
        cleanup_board_outbox_dir(&engine.state_dir, &lpid);
    }
}

fn ingest_cloud_webhook(engine: &CoreEngine, event: &RelayInboundEvent) -> bool {
    let raw_payload = event
        .frame
        .get("payload")
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| {
            event
                .frame
                .get("body")
                .and_then(Value::as_str)
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
        })
        .unwrap_or_else(|| {
            json!({
                "raw_body": event.frame.get("body").cloned().unwrap_or(Value::Null),
                "meta": event.frame.get("meta").cloned().unwrap_or(Value::Null),
            })
        });
    let hook_name: String = raw_payload
        .get("hook_token")
        .or_else(|| raw_payload.get("source"))
        .or_else(|| raw_payload.get("event"))
        .and_then(Value::as_str)
        .unwrap_or("generic")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .take(64)
        .collect();
    let topic = event
        .frame
        .pointer("/meta/topic")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("cloud.webhook.{hook_name}"));
    let title = raw_payload
        .get("title")
        .or_else(|| event.frame.pointer("/meta/title"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("Cloud Webhook: {hook_name}"));
    let summary = raw_payload
        .get("summary")
        .or_else(|| event.frame.pointer("/meta/summary"))
        .or_else(|| event.frame.get("body"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let cloud_wrapper = event.frame.pointer("/origin/kind").and_then(Value::as_str) == Some("external_event")
        && event.frame.pointer("/origin/channel").and_then(Value::as_str) == Some("cloud_relay")
        && event.frame.get("source").and_then(Value::as_str).is_some_and(|source| source.starts_with("cloud/webhook/"))
        && event.frame.pointer("/payload/op").and_then(Value::as_str) == Some("external_event")
        && raw_payload.get("source").and_then(Value::as_str).is_some_and(|source| source.starts_with("webhook/"))
        && raw_payload.get("repository").is_none()
        && raw_payload.get("repo").is_none();
    let outcome = crate::serve::engine::events::ingest_webhook(
        engine,
        &topic,
        &title,
        safe_utf8_prefix(&summary, 1800),
        &event.relay_id,
        raw_payload,
        cloud_wrapper,
    );
    !outcome.retry
}

async fn ingest_remote_message(engine: &Arc<CoreEngine>, event: RelayInboundEvent) -> bool {
    let frame = &event.frame;
    let source_str = frame.get("source").and_then(Value::as_str).unwrap_or("");
    let parts: Vec<&str> = source_str.splitn(3, '/').collect();
    let (src_host, src_surface, src_conv) = if parts.len() == 3 {
        (parts[0], parts[1], parts[2])
    } else if parts.len() == 2 {
        (parts[0], default_surface_for_host(parts[0]), parts[1])
    } else {
        ("antigravity", "desktop", source_str)
    };
    let remote_caller = StoreIdentity {
        machine_id: event.from_machine.clone(),
        host: src_host.to_string(),
        surface: src_surface.to_string(),
        conversation_id: src_conv.to_string(),
    };
    let Ok(source_key) = identity_key(&remote_caller) else {
        return true;
    };

    let recipients = frame
        .get("recipients")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if recipients.is_empty() {
        return true;
    }

    let body = frame.get("body").and_then(Value::as_str).unwrap_or("");
    let meta = frame.get("meta").cloned().unwrap_or_else(|| json!({}));
    let relay_request_id = meta
        .get("request_id")
        .and_then(Value::as_str)
        .unwrap_or(&event.relay_id)
        .to_string();
    // Map `endpoint -> (origin_message_id, optional visibility)` from `meta.origin_members`
    let mut origin_members_map: std::collections::HashMap<String, (String, Option<String>)> =
        std::collections::HashMap::new();
    if let Some(arr) = meta.get("origin_members").and_then(Value::as_array) {
        for m in arr {
            if let (Some(ep), Some(mid)) = (
                m.get("endpoint").and_then(Value::as_str),
                m.get("message_id").and_then(Value::as_str),
            ) {
                let vis = m
                    .get("visibility")
                    .and_then(Value::as_str)
                    .filter(|v| matches!(*v, "hidden" | "visible"))
                    .map(str::to_string);
                origin_members_map.insert(ep.to_string(), (mid.to_string(), vis));
            }
        }
    }
    let delivery_policy = meta
        .get("delivery_policy")
        .and_then(Value::as_str)
        .filter(|p| matches!(*p, "next_model_boundary" | "when_idle"))
        .unwrap_or("next_model_boundary");
    let when_idle_mode = if delivery_policy == "when_idle" {
        Some(crate::serve::engine::delivery_policy::idle_mode_from_relay_meta(&meta))
    } else {
        None
    };
    let effective_expires_at: Value = match meta.get("expires_at") {
        Some(Value::Null) if delivery_policy == "when_idle" => Value::Null,
        Some(Value::String(s)) => match chrono::DateTime::parse_from_rfc3339(s.trim()) {
            Ok(dt) => json!(dt.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true)),
            Err(_) => json!(
                (Utc::now() + chrono::Duration::hours(24))
                    .to_rfc3339_opts(SecondsFormat::Millis, true)
            ),
        },
        _ => json!(
            (Utc::now() + chrono::Duration::hours(24))
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        ),
    };
    let reply_required = meta
        .get("reply_required")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let frame_in_reply_to = frame
        .get("in_reply_to")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let reply_origin_msg_id = meta
        .get("reply_origin_message_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Resolve and verify cross-machine `in_reply_to` (`core-relay-bridge.mjs` parity):
    // frame `in_reply_to` carries `origin_relay_id`, `meta.reply_origin_message_id` carries original local message_id.
    let mut verified_reply_ref: Option<(String, String)> = None; // (original_local_message_id, original_source_key)
    if frame_in_reply_to.is_some() || reply_origin_msg_id.is_some() {
        let (Some(ref_relay_id), Some(orig_mid)) = (frame_in_reply_to, reply_origin_msg_id) else {
            send_reply_frame(
                engine,
                &event,
                "delivery_ack",
                "delivery_ack_denied_reply_auth",
                json!({
                    "ok": false,
                    "origin_relay_id": event.relay_id,
                    "request_id": relay_request_id,
                    "error": {
                        "code": "forbidden",
                        "message": "跨机引用回复缺少合法原消息标识或中继回执",
                    },
                }),
                String::new(),
            )
            .await;
            return true;
        };
        let orig_mid_q = orig_mid.to_string();
        let source_key_q = source_key.clone();
        let from_mid_q = event.from_machine.clone();
        let ref_rid_q = ref_relay_id.to_string();
        let lookup = engine
            .with_store(move |store| {
                store.get_message(&orig_mid_q).ok().flatten().and_then(|orig| {
                    if orig["target_key"].as_str() != Some(source_key_q.as_str()) {
                        return None;
                    }
                    if let Some(req_id) = orig.get("relay_request_id").and_then(Value::as_str) {
                        if let Ok(Some(disp)) = store.read_relay_dispatch(req_id) {
                            if disp.get("to_machine").and_then(Value::as_str)
                                != Some(from_mid_q.as_str())
                            {
                                return None;
                            }
                            if let Some(saved_rid) = disp.get("relay_id").and_then(Value::as_str) {
                                if saved_rid != ref_rid_q {
                                    return None;
                                }
                            }
                        }
                    }
                    let orig_src = orig["source_key"].as_str()?.to_string();
                    Some((orig_mid_q, orig_src))
                })
            })
            .await;
        let Some(pair) = lookup else {
            send_reply_frame(
                engine,
                &event,
                "delivery_ack",
                "delivery_ack_denied_reply_mismatch",
                json!({
                    "ok": false,
                    "origin_relay_id": event.relay_id,
                    "request_id": relay_request_id,
                    "error": {
                        "code": "forbidden",
                        "message": "跨机引用回复与原消息路线或收发身份不一致",
                    },
                }),
                String::new(),
            )
            .await;
            return true;
        };
        verified_reply_ref = Some(pair);
    }

    let mut full_body = body.to_string();
    let mut attachment_suffix = String::new();
    if !event.attachments.is_empty() {
        attachment_suffix.push_str("\n\n【跨机附件（已安全落盘）】");
        for (idx, att) in event.attachments.iter().enumerate() {
            attachment_suffix.push_str(&format!(
                "\n- {}. {}（{} B，SHA256: {}…）\n  路径：{}",
                idx + 1,
                att.original_name,
                att.bytes,
                safe_utf8_prefix(&att.sha256, 16),
                att.local_path.to_string_lossy()
            ));
        }
        full_body.push_str(&attachment_suffix);
    }

    let principal = build_relay_message_principal(engine, &event.from_machine);
    let verified_route = event.original_route();
    let mut all_persisted = true;
    let mut delivered_receipts: Vec<Value> = Vec::new();
    let mut any_resolved = false;

    for raw_r in recipients {
        let Some(target_id) = parse_recipient_identity(&raw_r, &engine.local_machine_id) else {
            continue;
        };
        if target_id.machine_id != engine.local_machine_id || target_id.conversation_id.is_empty() {
            continue;
        }
        let resolved =
            match resolve_concrete_identity_async(engine, &principal, &target_id, None, None).await
            {
                Ok(r) => r,
                Err(_) => continue,
            };
        any_resolved = true;
        let mapped_in_reply_to: Option<&str> = verified_reply_ref
            .as_ref()
            .filter(|(_, orig_src)| *orig_src == resolved.target_key)
            .map(|(orig_mid, _)| orig_mid.as_str());
        let ep_str = format!(
            "{}/{}/{}",
            target_id.host, target_id.surface, target_id.conversation_id
        );
        let (origin_msg_id, member_visibility) = origin_members_map
            .get(&ep_str)
            .cloned()
            .unwrap_or_else(|| (relay_request_id.clone(), None));

        let local_message_id = Uuid::new_v4().to_string();
        let local_delivery_id = Uuid::new_v4().to_string();
        let created_at = now_iso();
        let dedupe_key = format!(
            "rly-in:{}:{}",
            event.relay_id,
            safe_utf8_prefix(&resolved.binding_id, 32)
        );
        let payload_hash = sha256_hex(
            json!({ "relay_id": event.relay_id, "target": resolved.target_key, "body": full_body })
                .to_string()
                .as_bytes(),
        );

        // P1-I: Preserve non-agent/human relay classification conservatively: NEVER let an
        // untrusted claim self-elevate to privileged `human_message`, yet NEVER downgrade a
        // non-agent protected origin into ordinary controllable/packable `agent_message`!
        let inbound_origin_kind = match meta.get("origin_kind").and_then(Value::as_str) {
            None | Some("agent_message") => "agent_message",
            Some(_) => "protected_relay_origin",
        };
        let mut env_obj = json!({
            "caller": remote_caller,
            "origin": {
                "kind": inbound_origin_kind,
                "channel": "remote_relay",
                "source_ref": event.relay_id,
            },
            "target": resolved.to_target_json(),
            "dedupe_key": dedupe_key,
            "text": full_body,
            "attachment_refs": [],
            "delivery_policy": delivery_policy,
            "reply_required": reply_required,
            "expires_at": effective_expires_at,
            "in_reply_to": mapped_in_reply_to,
            "reference_message_id": meta.get("reference_message_id").and_then(Value::as_str),
            "origin_receipt_binding": Value::Null,
        });
        if let Some(m) = when_idle_mode {
            env_obj["when_idle_mode"] = json!(m.as_str());
        }
        if let Some(vis) = member_visibility {
            env_obj["message_visibility"] = json!(vis);
        }
        let mut message_rec = json!({
            "message_id": local_message_id,
            "source_key": source_key,
            "target_key": resolved.target_key,
            "dedupe_key": dedupe_key,
            "payload_hash": payload_hash,
            "principal_id": principal.id,
            "source_identity_version": 2,
            "relay_inbound": true,
            "relay_request_id": relay_request_id,
            "envelope": env_obj,
            "created_at": created_at,
            "delivery_status": "prepared",
        });
        if !attachment_suffix.is_empty() {
            message_rec["relay_attachment_suffix"] = json!(attachment_suffix);
        }

        let delivery_rec = json!({
            "delivery_id": local_delivery_id,
            "message_id": local_message_id,
            "target_key": resolved.target_key,
            "target_snapshot": resolved.to_snapshot_json(),
            "status": "prepared",
            "attempt_count": 0,
            "created_at": created_at,
            "updated_at": created_at,
        });

        let (r_key, r_group, r_gen) = match verified_route {
            Some(ref r) => (r.relay_key.clone(), r.group_id.clone(), r.route_generation),
            None => (
                format!("cloud-{}", event.from_machine),
                format!("M_{}", event.from_machine),
                1,
            ),
        };
        let ev_relay_id = event.relay_id.clone();
        let ev_from_machine = event.from_machine.clone();
        let origin_mid_w = origin_msg_id.clone();
        let resolved_tk_w = resolved.target_key.clone();
        let local_mid_w = local_message_id.clone();
        let ack_route = RelayAckRoute {
            local_message_id: local_mid_w.clone(),
            origin_relay_id: ev_relay_id,
            origin_message_id: origin_mid_w.clone(),
            from_machine: ev_from_machine,
            reply_relay_key: r_key,
            reply_group_id: r_group,
            reply_route_generation: r_gen,
            target_key: resolved_tk_w.clone(),
        };
        let (staged_id, persisted_ok, receipt_opt) = engine
            .with_store(move |store| {
                match store.stage_inbound_message_with_route(&message_rec, &delivery_rec, &ack_route) {
                    Ok(staged) if !staged.duplicate => {
                        let mid = staged.message["message_id"]
                            .as_str()
                            .unwrap_or(&local_mid_w)
                            .to_string();
                        // Honest delivery_ack: only staged locally ("prepared"), NOT false-green "accepted"!
                        let rcpt = json!({
                            "local_message_id": mid,
                            "origin_message_id": origin_mid_w,
                            "target_key": resolved_tk_w,
                            "delivery_status": "prepared",
                        });
                        (Some(mid), true, Some(rcpt))
                    }
                    Ok(staged) => {
                        let rcpt = staged.message["message_id"].as_str().map(|mid| {
                            let cur_st = staged.message["delivery_status"]
                                .as_str()
                                .unwrap_or("prepared");
                            let ack_st = match cur_st {
                                "accepted" => "accepted",
                                "failed_before_send" => "failed_before_send",
                                "expired" => "expired",
                                _ => "prepared",
                            };
                            json!({
                                "local_message_id": mid,
                                "origin_message_id": origin_mid_w,
                                "target_key": resolved_tk_w,
                                "delivery_status": ack_st,
                            })
                        });
                        (None, true, rcpt)
                    }
                    Err(_) => (None, false, None),
                }
            })
            .await;
        if !persisted_ok {
            all_persisted = false;
        }
        if let Some(rcpt) = receipt_opt {
            delivered_receipts.push(rcpt);
        }

        if let Some(mid) = staged_id {
            engine.notify_message_event(&mid);
            if let Some(orig_id) = mapped_in_reply_to {
                engine.notify_message_event(orig_id);
            }
            engine.wake_dispatcher();
        }
    }

    if all_persisted && !delivered_receipts.is_empty() {
        send_reply_frame(
            engine,
            &event,
            "delivery_ack",
            "delivery_ack",
            json!({
                "ok": true,
                "origin_relay_id": event.relay_id,
                "request_id": relay_request_id,
                "recipient_deliveries": delivered_receipts,
            }),
            String::new(),
        )
        .await;
    } else if all_persisted && !any_resolved {
        send_reply_frame(
            engine,
            &event,
            "delivery_ack",
            "delivery_ack_denied_forbidden",
            json!({
                "ok": false,
                "origin_relay_id": event.relay_id,
                "request_id": relay_request_id,
                "error": {
                    "code": "forbidden",
                    "message": "目标对话未获该来源机器跨机投递授权",
                },
            }),
            String::new(),
        )
        .await;
    }

    all_persisted
}

fn relay_dispatch_authorizes_member(
    disp: &Value,
    from_machine: &str,
    orig_msg_id: &str,
    local_delivery_id: &str,
    local_target_key: &str,
) -> bool {
    if disp.get("to_machine").and_then(Value::as_str) != Some(from_machine) {
        return false;
    }
    let Some(members) = disp.get("members").and_then(Value::as_array) else {
        return false;
    };
    members.iter().any(|m| {
        if m.get("message_id").and_then(Value::as_str) != Some(orig_msg_id) {
            return false;
        }
        if let Some(m_did) = m.get("delivery_id").and_then(Value::as_str) {
            if m_did != local_delivery_id {
                return false;
            }
        }
        if let Some(m_tk) = m.get("target_key").and_then(Value::as_str) {
            if m_tk != local_target_key {
                return false;
            }
        }
        true
    })
}

/// Strictly verify that an inbound cross-machine `delivery_ack` belongs to the exact remote relay
/// message, peer machine, adapter (`core-remote-relay`), and (when present) `relay_dispatches`
/// request/member tuple while preserving compatibility with legacy single-message ACKs that omit
/// `request_id`.
fn delivery_ack_authorized_for_message(
    store: &crate::serve::store::CoreStore,
    from_machine: &str,
    request_id: Option<&str>,
    orig_msg_id: &str,
    row_delivery_id: Option<&str>,
    row_target_key: Option<&str>,
) -> Option<(Value, Value)> {
    let msg = store.get_message(orig_msg_id).ok().flatten()?;
    let del = store.get_delivery_for_message(orig_msg_id).ok().flatten()?;
    if del
        .pointer("/target_snapshot/adapter_id")
        .and_then(Value::as_str)
        != Some("core-remote-relay")
    {
        return None;
    }
    if del
        .pointer("/target_snapshot/machine_id")
        .and_then(Value::as_str)
        != Some(from_machine)
    {
        return None;
    }
    let local_target_key = msg.get("target_key").and_then(Value::as_str)?;
    let target_machine_ok = serde_json::from_str::<Vec<String>>(local_target_key)
        .ok()
        .and_then(|parts| parts.first().cloned())
        .is_some_and(|mid| mid == from_machine);
    if !target_machine_ok {
        return None;
    }
    let local_delivery_id = del.get("delivery_id").and_then(Value::as_str)?;
    if let Some(expected_did) = row_delivery_id {
        if expected_did != local_delivery_id {
            return None;
        }
    }
    if let Some(expected_tk) = row_target_key {
        if expected_tk != local_target_key {
            return None;
        }
    }

    let msg_req_id = msg.get("relay_request_id").and_then(Value::as_str);
    if let Some(req_id) = request_id {
        if let Some(bound_req) = msg_req_id {
            if bound_req != req_id {
                return None;
            }
        }
        if let Ok(Some(disp)) = store.read_relay_dispatch(req_id) {
            if !relay_dispatch_authorizes_member(
                &disp,
                from_machine,
                orig_msg_id,
                local_delivery_id,
                local_target_key,
            ) {
                return None;
            }
        } else if msg_req_id != Some(req_id) {
            // Unknown request_id not matching any local relay_dispatch or message binding
            return None;
        }
    } else if let Some(bound_req) = msg_req_id {
        // Legacy single-message ACK omitting `request_id`: still verify against local dispatch
        // record when present so wrong-machine / wrong-member ACKs cannot pass.
        if let Ok(Some(disp)) = store.read_relay_dispatch(bound_req) {
            if !relay_dispatch_authorizes_member(
                &disp,
                from_machine,
                orig_msg_id,
                local_delivery_id,
                local_target_key,
            ) {
                return None;
            }
        }
    }

    Some((msg, del))
}

fn ingest_delivery_ack(engine: &CoreEngine, event: &RelayInboundEvent) -> Vec<String> {
    let meta = event.frame.get("meta").unwrap_or(&Value::Null);
    let meta_ok = meta.get("ok").and_then(Value::as_bool);
    let request_id = meta.get("request_id").and_then(Value::as_str);

    // Collect (origin_message_id, target_status, optional row_delivery_id, optional row_target_key)
    let mut updates: Vec<(String, String, Option<String>, Option<String>)> = Vec::new();
    if meta_ok == Some(false) {
        let rej_code = meta
            .pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or("remote_rejected");
        if let Some(req_id) = request_id {
            let store = engine.lock_store();
            if let Ok(Some(disp)) = store.read_relay_dispatch(req_id) {
                if disp.get("to_machine").and_then(Value::as_str) == Some(event.from_machine.as_str()) {
                    if let Some(members) = disp.get("members").and_then(Value::as_array) {
                        for m in members {
                            if let Some(mid) = m.get("message_id").and_then(Value::as_str) {
                                updates.push((
                                    mid.to_string(),
                                    format!("rejected:{rej_code}"),
                                    m.get("delivery_id").and_then(Value::as_str).map(str::to_string),
                                    m.get("target_key").and_then(Value::as_str).map(str::to_string),
                                ));
                            }
                        }
                    }
                }
            }
        }
        if updates.is_empty() {
            if let Some(orig) = meta
                .get("origin_message_id")
                .or_else(|| meta.get("request_id"))
                .and_then(Value::as_str)
            {
                updates.push((
                    orig.to_string(),
                    format!("rejected:{rej_code}"),
                    meta.get("delivery_id").and_then(Value::as_str).map(str::to_string),
                    meta.get("target_key").and_then(Value::as_str).map(str::to_string),
                ));
            }
        }
    } else if let Some(rows) = meta.get("recipient_deliveries").and_then(Value::as_array) {
        let disp_members: std::collections::HashMap<String, String> = request_id
            .and_then(|rid| engine.lock_store().read_relay_dispatch(rid).ok().flatten())
            .filter(|d| d.get("to_machine").and_then(Value::as_str) == Some(event.from_machine.as_str()))
            .and_then(|d| d.get("members").and_then(Value::as_array).cloned())
            .map(|arr| {
                arr.into_iter()
                    .filter_map(|m| {
                        Some((
                            m.get("target_key")?.as_str()?.to_string(),
                            m.get("message_id")?.as_str()?.to_string(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        for row in rows {
            let Some(st) = row.get("delivery_status").and_then(Value::as_str) else {
                continue;
            };
            let row_did = row.get("delivery_id").and_then(Value::as_str).map(str::to_string);
            let row_tk = row.get("target_key").and_then(Value::as_str).map(str::to_string);
            let row_err_code = row.get("error_code").and_then(Value::as_str);
            let mid = row
                .get("origin_message_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| row_tk.as_deref().and_then(|tk| disp_members.get(tk).cloned()));
            if let Some(mid) = mid {
                if st == "failed_before_send" {
                    if let Some(ec) = row_err_code {
                        updates.push((mid, format!("rejected:{ec}"), row_did, row_tk));
                    } else {
                        updates.push((mid, st.to_string(), row_did, row_tk));
                    }
                } else if matches!(st, "accepted" | "expired" | "unknown") {
                    updates.push((mid, st.to_string(), row_did, row_tk));
                }
            }
        }
    } else if let (Some(orig), Some(st)) = (
        meta.get("origin_message_id")
            .or_else(|| meta.get("request_id"))
            .and_then(Value::as_str),
        meta.get("delivery_status").and_then(Value::as_str),
    ) {
        if matches!(st, "accepted" | "failed_before_send" | "expired" | "unknown") {
            updates.push((
                orig.to_string(),
                st.to_string(),
                meta.get("delivery_id").and_then(Value::as_str).map(str::to_string),
                meta.get("target_key").and_then(Value::as_str).map(str::to_string),
            ));
        }
    }

    let remote_rej_msg = meta
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("远端机器拒收了跨机消息");
    let mut accepted_mids: Vec<String> = Vec::new();
    {
        let mut store = engine.lock_store();
        for (orig_msg_id, raw_st, row_did, row_tk) in updates {
            let Some((msg, del)) = delivery_ack_authorized_for_message(
                &store,
                &event.from_machine,
                request_id,
                &orig_msg_id,
                row_did.as_deref(),
                row_tk.as_deref(),
            ) else {
                continue;
            };
            let (final_st, err_code) = if let Some(code) = raw_st.strip_prefix("rejected:") {
                ("failed_before_send", Some(code))
            } else {
                (raw_st.as_str(), None)
            };
            let prev_status = del["status"].as_str().unwrap_or("");
            let prev_err_code = del.pointer("/error/code").and_then(Value::as_str);
            let prev_attempt = del["attempt_count"].as_i64().unwrap_or(0);
            // P1-G: Confirmed `message_recalled` is an absorbing tombstone on the origin machine;
            // late or out-of-order `delivery_ack` frames MUST NOT overwrite it!
            let already_recalled =
                prev_status == "failed_before_send" && prev_err_code == Some("message_recalled");
            if let Some(did) = del["delivery_id"].as_str() {
                if !already_recalled && prev_status != "accepted" && prev_status != final_st {
                    let mut patch = json!({
                        "status": final_st,
                        "updated_at": now_iso(),
                        "evidence": {
                            "outcome": final_st,
                            "source": "remote_relay_delivery_ack",
                            "relay_id": event.relay_id,
                        }
                    });
                    if let Some(code) = err_code {
                        patch["error"] = json!({ "code": code, "message": remote_rej_msg });
                    } else if final_st == "accepted" {
                        patch["error"] = Value::Null;
                    }
                    if store
                        .commit_delivery_transition(
                            did,
                            prev_status,
                            prev_attempt,
                            &patch,
                            Some(final_st),
                        )
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        if final_st == "accepted" {
                            accepted_mids.push(orig_msg_id.clone());
                        }
                        engine.notify_message_event(&orig_msg_id);
                    }
                } else if prev_status == "accepted" && final_st == "accepted" {
                    // Crash-recovery idempotency: if a prior run committed `accepted` but
                    // crashed before finishing `attachment_cleanup_result`, allow a replayed
                    // `delivery_ack` to complete cleanup cleanly.
                    let pending_cleanup = msg
                        .pointer("/attachment_cleanup/enabled")
                        .and_then(Value::as_bool)
                        == Some(true)
                        && msg
                            .pointer("/attachment_cleanup_result/status")
                            .and_then(Value::as_str)
                            != Some("completed");
                    if pending_cleanup {
                        accepted_mids.push(orig_msg_id.clone());
                    }
                }
            }
        }
    }
    accepted_mids
}

fn processing_rank(state: &str) -> u8 {
    match state {
        "pending" => 0,
        "processing" => 1,
        "done" | "failed" => 2,
        _ => 0,
    }
}

fn ingest_processing_ack(engine: &CoreEngine, event: &RelayInboundEvent) -> Vec<String> {
    let Some(orig_msg_id) = event
        .frame
        .pointer("/meta/origin_message_id")
        .and_then(Value::as_str)
    else {
        return Vec::new();
    };
    let Some(processing) = event
        .frame
        .pointer("/meta/processing")
        .and_then(Value::as_str)
    else {
        return Vec::new();
    };
    if !matches!(processing, "processing" | "done" | "failed") {
        return Vec::new();
    }
    let ack_seq = event
        .frame
        .pointer("/meta/ack_seq")
        .and_then(Value::as_i64)
        .unwrap_or(1);

    let mut accepted_mids = Vec::new();
    let mut store = engine.lock_store();
    if let Ok(Some(msg)) = store.get_message(orig_msg_id) {
        // Verify source machine and remote relay adapter match the original message (prevents cross-peer spoof!)
        let target_machine_ok = msg
            .get("target_key")
            .and_then(Value::as_str)
            .and_then(|tk| serde_json::from_str::<Vec<String>>(tk).ok())
            .and_then(|parts| parts.first().cloned())
            .is_some_and(|mid| mid == event.from_machine);
        if !target_machine_ok {
            return Vec::new();
        }
        let del_opt = store.get_delivery_for_message(orig_msg_id).ok().flatten();
        if let Some(ref del) = del_opt {
            if del
                .pointer("/target_snapshot/adapter_id")
                .and_then(Value::as_str)
                != Some("core-remote-relay")
                || del
                    .pointer("/target_snapshot/machine_id")
                    .and_then(Value::as_str)
                    != Some(event.from_machine.as_str())
            {
                return Vec::new();
            }
        } else {
            return Vec::new();
        }

        // P1-G: Confirmed `message_recalled` is strictly absorbing — never allow a late
        // `processing_ack` to mutate processing state or revive a recalled delivery!
        let already_recalled = del_opt.as_ref().is_some_and(|d| {
            d.get("status").and_then(Value::as_str) == Some("failed_before_send")
                && d.pointer("/error/code").and_then(Value::as_str) == Some("message_recalled")
        });
        if already_recalled {
            return Vec::new();
        }

        // Strictly enforce monotonic partial order for `processing`, while STILL reconciling a
        // delivery stuck in `dispatching`/`unknown`/`prepared` even if `processing` is already
        // terminal (e.g. an early `done` arrived during `dispatching` before outbound settled).
        let cur_state = msg.get("processing").and_then(Value::as_str).unwrap_or("pending");
        let cur_rank = processing_rank(cur_state);
        let in_rank = processing_rank(processing);
        let prev_seq = msg
            .get("remote_processing_sequence")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let should_update_processing = cur_rank < 2 && in_rank >= cur_rank && ack_seq > prev_seq;

        let mut msg_updated = false;
        if should_update_processing {
            let mut patch = json!({
                "processing": processing,
                "remote_processing_sequence": ack_seq,
            });
            if let Some(note) = event.frame.pointer("/meta/note").and_then(Value::as_str) {
                patch["processing_note"] = json!(note);
            }
            if store.update_message(orig_msg_id, &patch).is_ok() {
                msg_updated = true;
            }
        }

        let mut delivery_promoted = false;
        if let Some(del) = del_opt {
            let prev_status = del["status"].as_str().unwrap_or("");
            let prev_attempt = del["attempt_count"].as_i64().unwrap_or(0);
            if matches!(prev_status, "unknown" | "prepared" | "dispatching") {
                if let Some(did) = del["delivery_id"].as_str() {
                    let del_patch = json!({
                        "status": "accepted",
                        "updated_at": now_iso(),
                        "error": Value::Null,
                        "evidence": {
                            "outcome": "accepted",
                            "source": "remote_relay_processing_ack",
                            "relay_id": event.relay_id,
                        }
                    });
                    if store
                        .commit_delivery_transition(
                            did,
                            prev_status,
                            prev_attempt,
                            &del_patch,
                            Some("accepted"),
                        )
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        delivery_promoted = true;
                        accepted_mids.push(orig_msg_id.to_string());
                    }
                }
            } else if prev_status == "accepted" {
                let pending_cleanup = msg
                    .pointer("/attachment_cleanup/enabled")
                    .and_then(Value::as_bool)
                    == Some(true)
                    && msg
                        .pointer("/attachment_cleanup_result/status")
                        .and_then(Value::as_str)
                        != Some("completed");
                if pending_cleanup {
                    accepted_mids.push(orig_msg_id.to_string());
                }
            }
        }

        if msg_updated {
            let _ = store.append_event(
                orig_msg_id,
                "processing",
                &json!({
                    "processing": processing,
                    "source": "remote_relay_processing_ack",
                    "ack_seq": ack_seq,
                }),
            );
        }
        if msg_updated || delivery_promoted {
            engine.notify_message_event(orig_msg_id);
        }
    }
    accepted_mids
}
