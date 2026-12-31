//! Plan 22 MCP tool `communication_manage_pending` (`list` | `edit` | `recall`).
//!
//! Allows any sender conversation to inspect, edit (text / delivery_policy / when_idle_mode /
//! expires_at), promote (`when_idle -> next_model_boundary`), or recall (single / explicit batch /
//! target snapshot) its own unsent messages locally and across machines.
//!
//! Implements Codex counterexample #2: target snapshot recall with `control_id` freezes the
//! exact matched `(message_id, edit_revision)` set (including empty set) on first call and replays
//! the stored result verbatim on retry — never re-scanning with a newer `now`!

use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use crate::serve::config::PrincipalConfig;
use crate::serve::engine::delivery_policy::{sha256_hex, IdleMode};
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::relay_control::{
    canonical_expiry_digest_value, send_remote_message_control,
};
use crate::serve::engine::status::resolve_target_for_caller_async;
use crate::serve::engine::CoreEngine;
use crate::serve::store::{
    identity_key, is_sender_controllable_origin, ExpiryInputPatch, PendingEditRequest,
    PendingListQuery, PendingRecallRequest, RemoteEditSnapshot, StoreError, StoreIdentity,
    TargetRecallFreezeResult, TargetRecallFrozenItem,
};

const MAX_RECALL_ITEMS: usize = 64;
const MAX_REMOTE_EDIT_TEXT_BYTES: usize = 240 * 1024;

fn map_pending_store_err(err: StoreError) -> EngineError {
    match err {
        StoreError::Conflict("delivery_in_flight") => EngineError::new(
            "delivery_in_flight",
            "消息正在投递途中，暂不可编辑或撤回，请稍后查询原消息状态",
        )
        .with_next_step("调用 communication_get_message 核对原消息是否已送达或回到待发队列。"),
        StoreError::Conflict("revision_conflict") => EngineError::new(
            "revision_conflict",
            "消息版本已变更，与 expected_revision 不一致",
        )
        .with_next_step("先用 communication_manage_pending(action=\"list\") 或 communication_get_message 核对最新 edit_revision 后再试。"),
        StoreError::Conflict("control_id_conflict") => EngineError::new(
            "control_id_conflict",
            "相同 control_id 已用于不同操作或参数，拒绝重复执行",
        )
        .with_next_step("请更换新的 control_id，或严格保持原请求参数查询/重试。"),
        other => EngineError::from_store(other),
    }
}

fn validate_optional_control_id(args: &Value) -> Result<Option<String>, EngineError> {
    let Some(val) = args.get("control_id") else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(EngineError::invalid_input("control_id 必须为非空字符串"));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(EngineError::invalid_input("control_id 长度须在 1～128 字符之间"));
    }
    Ok(Some(trimmed.to_string()))
}

fn is_remote_pending_awaiting_ack(del: &Value) -> Option<String> {
    if del.get("status").and_then(Value::as_str) != Some("unknown") {
        return None;
    }
    if del
        .pointer("/evidence/evidence/awaiting_remote_delivery_ack")
        .and_then(Value::as_bool)
        != Some(true)
    {
        return None;
    }
    del.pointer("/target_snapshot/machine_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub async fn handle_manage_pending(
    engine: &Arc<CoreEngine>,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少必填字段 action（支持 list / edit / recall）"))?;

    match action {
        "list" => handle_list_pending(engine, principal, caller, args).await,
        "edit" => handle_edit_pending(engine, caller, args).await,
        "recall" => handle_recall_pending(engine, principal, caller, args).await,
        _ => Err(EngineError::invalid_input(
            "action 仅支持 list、edit 或 recall",
        )),
    }
}

async fn handle_list_pending(
    engine: &Arc<CoreEngine>,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let source_key = identity_key(caller).map_err(EngineError::from_store)?;
    let target_key = if let Some(tval) = args.get("target") {
        let resolved = resolve_target_for_caller_async(engine, principal, caller, tval).await?;
        Some(resolved.target_key)
    } else {
        None
    };

    let delivery_policy = match args.get("delivery_policy") {
        None => None,
        Some(Value::String(s)) if matches!(s.as_str(), "next_model_boundary" | "when_idle") => {
            Some(s.clone())
        }
        Some(_) => {
            return Err(EngineError::invalid_input(
                "delivery_policy 过滤仅支持 next_model_boundary 或 when_idle",
            ))
        }
    };
    let when_idle_mode = match args.get("when_idle_mode") {
        None => None,
        Some(Value::String(s)) => Some(IdleMode::parse_str(s).ok_or_else(|| {
            EngineError::invalid_input("when_idle_mode 过滤仅支持 together 或 sequential")
        })?),
        Some(_) => {
            return Err(EngineError::invalid_input(
                "when_idle_mode 必须为 together 或 sequential",
            ))
        }
    };
    if delivery_policy.as_deref() == Some("next_model_boundary") && when_idle_mode.is_some() {
        return Err(EngineError::invalid_input(
            "delivery_policy=\"next_model_boundary\" 时不能同时按 when_idle_mode 过滤",
        ));
    }

    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50)
        .clamp(1, 100) as usize;
    let include_remote_pending = args
        .get("include_remote_pending")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let cursor = args
        .get("cursor")
        .and_then(Value::as_str)
        .map(str::to_string);

    let query = PendingListQuery {
        source_key,
        target_key,
        delivery_policy,
        when_idle_mode,
        include_remote_pending,
        limit,
        cursor,
    };
    let page = engine
        .with_store(move |store| store.list_sender_pending(&query))
        .await
        .map_err(map_pending_store_err)?;

    Ok(json!({
        "action": "list",
        "caller": caller,
        "count": page.items.len(),
        "items": page.items,
        "has_more": page.has_more,
        "next_cursor": page.next_cursor,
    }))
}

async fn handle_edit_pending(
    engine: &Arc<CoreEngine>,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let message_id = args
        .get("message_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| EngineError::invalid_input("edit 必须提供 message_id"))?
        .to_string();
    let control_id = validate_optional_control_id(args)?;
    let expected_revision = match args.get("expected_revision") {
        None => None,
        Some(v) => Some(
            v.as_i64()
                .filter(|&n| n >= 0)
                .ok_or_else(|| EngineError::invalid_input("expected_revision 必须是非负整数"))?,
        ),
    };

    let raw_text = args.get("text");
    let raw_pol_val = args.get("delivery_policy");
    let raw_mode_val = args.get("when_idle_mode");
    let raw_exp_val = args.get("expires_at");
    if raw_text.is_none() && raw_pol_val.is_none() && raw_mode_val.is_none() && raw_exp_val.is_none()
    {
        return Err(EngineError::invalid_input(
            "edit 至少需要提供 text、delivery_policy、when_idle_mode 或 expires_at 之一",
        ));
    }
    let new_text = match raw_text {
        None => None,
        Some(Value::String(s)) if !s.is_empty() && s.len() <= 262_144 => Some(s.clone()),
        Some(_) => {
            return Err(EngineError::invalid_input(
                "text 必须为长度 1～262144 字节的非空字符串",
            ))
        }
    };
    let raw_pol = match raw_pol_val {
        None => None,
        Some(Value::String(s)) if matches!(s.as_str(), "next_model_boundary" | "when_idle") => {
            Some(s.clone())
        }
        Some(_) => {
            return Err(EngineError::invalid_input(
                "delivery_policy 仅支持 next_model_boundary 或 when_idle",
            ))
        }
    };
    let raw_mode = match raw_mode_val {
        None => None,
        Some(Value::String(s)) if matches!(s.as_str(), "together" | "sequential") => Some(s.clone()),
        Some(_) => {
            return Err(EngineError::invalid_input(
                "when_idle_mode 仅支持 together 或 sequential",
            ))
        }
    };
    let raw_expires_at = match raw_exp_val {
        None => ExpiryInputPatch::Omitted,
        Some(Value::Null) => ExpiryInputPatch::ClearToNever,
        Some(Value::String(s)) => ExpiryInputPatch::RawTimestamp(s.clone()),
        Some(_) => {
            return Err(EngineError::invalid_input(
                "expires_at 必须为 RFC3339 时间戳字符串或 null",
            ))
        }
    };

    let source_key = identity_key(caller).map_err(EngineError::from_store)?;
    let mid_read = message_id.clone();
    let (msg_opt, del_opt) = engine
        .with_store(move |store| {
            let m = store.get_message(&mid_read).ok().flatten();
            let d = store.get_delivery_for_message(&mid_read).ok().flatten();
            (m, d)
        })
        .await;
    let Some(msg) = msg_opt else {
        return Err(EngineError::not_found("未找到该消息"));
    };
    if msg["source_key"].as_str() != Some(source_key.as_str()) {
        return Err(EngineError::forbidden("仅原发件对话可以编辑自己的待发消息"));
    }
    if msg.get("relay_inbound").and_then(Value::as_bool) == Some(true)
        || !is_sender_controllable_origin(&msg)
    {
        return Err(EngineError::forbidden(
            "人类消息、系统通知或跨机入站副本不可由普通代理编辑",
        ));
    }
    let Some(del) = del_opt else {
        return Err(EngineError::new("delivery_mismatch", "消息缺少对应投递记录"));
    };

    let now = Utc::now();

    // Remote pending branch: forward raw patch to authoritative recipient machine so recipient's
    // SQLite write tx runs `control_id` replay BEFORE time/live-state checks, then mirror full
    // authoritative canonical snapshot back monotonically!
    if let Some(target_machine) = is_remote_pending_awaiting_ack(&del) {
        if target_machine != engine.local_machine_id {
            if let Some(ref t) = new_text {
                if t.len() > MAX_REMOTE_EDIT_TEXT_BYTES {
                    return Err(EngineError::invalid_input(
                        "跨机 edit 的 text 长度不能超过 240 KiB（预留控制帧封装余量）",
                    ));
                }
            }
            let mut body_patch = serde_json::Map::new();
            if let Some(ref t) = new_text {
                body_patch.insert("text".to_string(), json!(t));
            }
            if let Some(ref p) = raw_pol {
                body_patch.insert("delivery_policy".to_string(), json!(p));
            }
            if let Some(ref m) = raw_mode {
                body_patch.insert("when_idle_mode".to_string(), json!(m));
            }
            match &raw_expires_at {
                ExpiryInputPatch::Omitted => {}
                ExpiryInputPatch::ClearToNever => {
                    body_patch.insert("expires_at".to_string(), Value::Null);
                }
                ExpiryInputPatch::RawTimestamp(ts) => {
                    body_patch.insert("expires_at".to_string(), json!(ts));
                }
            }
            let body_patch_val = Value::Object(body_patch);
            if serde_json::to_string(&body_patch_val)
                .map_or(usize::MAX, |s| s.len())
                > 256 * 1024
            {
                return Err(EngineError::invalid_input(
                    "跨机 edit 序列化后的控制帧体积超过 256 KiB 上限，请缩减 text 长度后重试",
                ));
            }
            let remote_reply = send_remote_message_control(
                engine,
                &target_machine,
                caller,
                &msg,
                "edit",
                control_id.as_deref(),
                expected_revision,
                body_patch_val,
            )
            .await?;

            // P1-H: Require authoritative revision & full canonical snapshot; NEVER synthesize
            // missing revision or silently swallow local mirror failure!
            let Some(auth_rev) = remote_reply
                .get("authoritative_revision")
                .and_then(Value::as_i64)
            else {
                return Err(EngineError::new(
                    "remote_error",
                    "远端编辑回执缺少权威版本号",
                ));
            };
            let snap_opt: Option<RemoteEditSnapshot> = remote_reply
                .get("snapshot")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let mirror_synced = if let Some(snap) = snap_opt {
                let mid_m = message_id.clone();
                engine
                    .with_store(move |store| store.apply_remote_control_mirror_edit(&mid_m, &snap))
                    .await
                    .is_ok()
            } else {
                false
            };
            engine.notify_message_event(&message_id);
            let resp_pol = remote_reply
                .pointer("/snapshot/delivery_policy")
                .or_else(|| remote_reply.get("delivery_policy"))
                .cloned()
                .unwrap_or_else(|| json!("next_model_boundary"));
            let resp_mode = remote_reply
                .pointer("/snapshot/when_idle_mode")
                .or_else(|| remote_reply.get("when_idle_mode"))
                .cloned()
                .unwrap_or(Value::Null);
            let resp_exp = remote_reply
                .pointer("/snapshot/expires_at")
                .or_else(|| remote_reply.get("expires_at"))
                .cloned()
                .unwrap_or(Value::Null);
            return Ok(json!({
                "action": "edit",
                "caller": caller,
                "location": "remote_pending",
                "target_machine": target_machine,
                "message_id": message_id,
                "changed": remote_reply.get("changed").and_then(Value::as_bool).unwrap_or(true),
                "duplicate": remote_reply.get("duplicate").and_then(Value::as_bool).unwrap_or(false),
                "edit_revision": auth_rev,
                "delivery_policy": resp_pol,
                "when_idle_mode": resp_mode,
                "expires_at": resp_exp,
                "promoted_to_boundary": remote_reply.get("promoted_to_boundary").and_then(Value::as_bool).unwrap_or(false),
                "local_mirror_synced": mirror_synced,
            }));
        }
    }

    // Local pending branch: ALL time-dependent & live-state combination checks execute INSIDE
    // `store.edit_prepared_message` AFTER `control_id` idempotent replay check (P1-L / P1-M)!
    let req_digest = sha256_hex(
        json!({
            "v": 2,
            "action": "edit",
            "message_id": message_id,
            "expected_revision": expected_revision,
            "text": new_text,
            "delivery_policy": raw_pol,
            "when_idle_mode": raw_mode,
            "expires_at": canonical_expiry_digest_value(raw_exp_val),
        })
        .to_string()
        .as_bytes(),
    );
    let edit_req = PendingEditRequest {
        message_id: message_id.clone(),
        actor_source_key: source_key,
        allow_relay_inbound_control: false,
        control_id,
        request_digest: req_digest,
        expected_revision,
        new_text,
        raw_policy: raw_pol,
        raw_when_idle_mode: raw_mode,
        raw_expires_at,
        now,
    };
    let outcome = engine
        .with_store(move |store| store.edit_prepared_message(&edit_req))
        .await
        .map_err(|e| {
            // If expired was committed inside store tx, notify listeners before returning error!
            if matches!(e, StoreError::Conflict("invalid_state")) {
                engine.notify_message_event(&message_id);
            }
            map_pending_store_err(e)
        })?;

    if outcome.promoted_to_boundary {
        // Clear per-delivery busy backoff immediately so promoted urgent message dispatches at once!
        engine.clear_delivery_backoff(&outcome.delivery_id);
        engine.wake_dispatcher();
    }
    engine.notify_message_event(&outcome.message_id);

    Ok(json!({
        "action": "edit",
        "caller": caller,
        "location": "local_queue",
        "message_id": outcome.message_id,
        "delivery_id": outcome.delivery_id,
        "changed": outcome.changed,
        "duplicate": outcome.duplicate,
        "edit_revision": outcome.edit_revision,
        "delivery_policy": outcome.delivery_policy,
        "when_idle_mode": outcome.when_idle_mode,
        "expires_at": outcome.expires_at,
        "promoted_to_boundary": outcome.promoted_to_boundary,
        "text_length": outcome.text_length,
    }))
}

async fn recall_one_message(
    engine: &Arc<CoreEngine>,
    caller: &StoreIdentity,
    source_key: &str,
    message_id: &str,
    expected_revision: Option<i64>,
    control_id: Option<&str>,
    reason: Option<&str>,
) -> Value {
    let mid_read = message_id.to_string();
    let (msg_opt, del_opt) = engine
        .with_store(move |store| {
            let m = store.get_message(&mid_read).ok().flatten();
            let d = store.get_delivery_for_message(&mid_read).ok().flatten();
            (m, d)
        })
        .await;
    let Some(msg) = msg_opt else {
        return json!({
            "message_id": message_id,
            "ok": false,
            "outcome": "not_found",
            "error": { "code": "message_not_found", "message": "未找到该消息" }
        });
    };
    if msg["source_key"].as_str() != Some(source_key) {
        return json!({
            "message_id": message_id,
            "ok": false,
            "outcome": "forbidden",
            "error": { "code": "forbidden", "message": "仅原发件对话可以撤回自己的待发消息" }
        });
    }
    if msg.get("relay_inbound").and_then(Value::as_bool) == Some(true)
        || !is_sender_controllable_origin(&msg)
    {
        return json!({
            "message_id": message_id,
            "ok": false,
            "outcome": "forbidden",
            "error": { "code": "forbidden", "message": "人类消息、系统通知或入站副本不可撤回" }
        });
    }
    let Some(del) = del_opt else {
        return json!({
            "message_id": message_id,
            "ok": false,
            "outcome": "error",
            "error": { "code": "delivery_mismatch", "message": "缺少投递记录" }
        });
    };

    let req_digest = sha256_hex(
        json!({
            "action": "recall",
            "message_id": message_id,
            "expected_revision": expected_revision,
            "reason": reason,
        })
        .to_string()
        .as_bytes(),
    );

    // Remote pending path
    if let Some(target_machine) = is_remote_pending_awaiting_ack(&del) {
        if target_machine != engine.local_machine_id {
            let body_patch = match reason {
                Some(r) => json!({ "reason": r }),
                None => json!({}),
            };
            match send_remote_message_control(
                engine,
                &target_machine,
                caller,
                &msg,
                "recall",
                control_id,
                expected_revision,
                body_patch,
            )
            .await
            {
                Ok(reply) => {
                    let auth_rev = reply
                        .get("authoritative_revision")
                        .and_then(Value::as_i64)
                        .unwrap_or_else(|| {
                            msg.get("edit_revision").and_then(Value::as_i64).unwrap_or(0) + 1
                        });
                    let already_recalled = reply
                        .get("already_recalled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let mid_m = message_id.to_string();
                    let r_m = reason.map(str::to_string);
                    let cid_m = control_id.map(str::to_string);
                    let sk_m = source_key.to_string();
                    let dig_m = req_digest.clone();
                    let mirror = engine
                        .with_store(move |store| {
                            let rcpt = cid_m
                                .as_deref()
                                .map(|c| (c, sk_m.as_str(), dig_m.as_str(), already_recalled));
                            store.apply_remote_control_mirror_recall(
                                &mid_m,
                                auth_rev,
                                r_m.as_deref(),
                                rcpt,
                            )
                        })
                        .await;
                    match mirror {
                        Ok(_) => {
                            if let Some(did) = del.get("delivery_id").and_then(Value::as_str) {
                                engine.clear_delivery_backoff(did);
                            }
                            engine.notify_message_event(message_id);
                            return json!({
                                "message_id": message_id,
                                "ok": true,
                                "location": "remote_pending",
                                "target_machine": target_machine,
                                "outcome": if already_recalled {
                                    "already_recalled"
                                } else {
                                    "recalled"
                                },
                                "duplicate": reply.get("duplicate").and_then(Value::as_bool).unwrap_or(false),
                                "edit_revision": auth_rev,
                                "delivery_status": "failed_before_send",
                            });
                        }
                        Err(e) => {
                            let err = map_pending_store_err(e);
                            return json!({
                                "message_id": message_id,
                                "ok": false,
                                "location": "remote_pending",
                                "outcome": "conflict",
                                "error": { "code": err.code, "message": err.message }
                            });
                        }
                    }
                }
                Err(err) => {
                    // Timeout or remote error NEVER claims recall succeeded!
                    let outcome = match err.code.as_str() {
                        "remote_timeout" | "control_outcome_unknown" => "control_outcome_unknown",
                        "delivery_in_flight" => "in_flight",
                        "revision_conflict" => "revision_conflict",
                        "control_id_conflict" => "control_id_conflict",
                        "remote_not_staged" => "remote_not_staged",
                        "invalid_state" => "not_pending",
                        _ => "error",
                    };
                    let outcome_unknown = outcome == "control_outcome_unknown"
                        || err
                            .details
                            .as_ref()
                            .and_then(|d| d.get("outcome_unknown"))
                            .and_then(Value::as_bool)
                            == Some(true);
                    return json!({
                        "message_id": message_id,
                        "ok": false,
                        "location": "remote_pending",
                        "outcome": outcome,
                        "outcome_unknown": outcome_unknown,
                        "request_sent": outcome_unknown,
                        "error": { "code": err.code, "message": err.message }
                    });
                }
            }
        }
    }

    // Local pending path
    let req = PendingRecallRequest {
        message_id: message_id.to_string(),
        actor_source_key: source_key.to_string(),
        allow_relay_inbound_control: false,
        control_id: control_id.map(str::to_string),
        request_digest: req_digest,
        expected_revision,
        reason: reason.map(str::to_string),
        is_remote_host_stage: false,
        now: Utc::now(),
    };
    match engine
        .with_store(move |store| store.recall_prepared_message(&req))
        .await
    {
        Ok(outcome) => {
            engine.clear_delivery_backoff(&outcome.delivery_id);
            engine.notify_message_event(&outcome.message_id);
            json!({
                "message_id": outcome.message_id,
                "delivery_id": outcome.delivery_id,
                "ok": true,
                "location": "local_queue",
                "outcome": if outcome.already_recalled { "already_recalled" } else { "recalled" },
                "duplicate": outcome.duplicate,
                "edit_revision": outcome.edit_revision,
                "delivery_status": outcome.status,
                "attachment_cleanup_retained_group": outcome.attachment_cleanup_retained_group,
            })
        }
        Err(e) => {
            let err = map_pending_store_err(e);
            let outcome = match err.code.as_str() {
                "delivery_in_flight" => "in_flight",
                "revision_conflict" => "revision_conflict",
                "control_id_conflict" => "control_id_conflict",
                "invalid_state" => "not_pending",
                "forbidden" => "forbidden",
                _ => "error",
            };
            json!({
                "message_id": message_id,
                "ok": false,
                "location": "local_queue",
                "outcome": outcome,
                "error": { "code": err.code, "message": err.message }
            })
        }
    }
}

async fn handle_recall_pending(
    engine: &Arc<CoreEngine>,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let source_key = identity_key(caller).map_err(EngineError::from_store)?;
    let control_id = validate_optional_control_id(args)?;
    let reason = match args.get("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > 280 {
                return Err(EngineError::invalid_input("reason 长度不能超过 280 个字符"));
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(EngineError::invalid_input("reason 必须为字符串")),
    };

    let has_single = args.get("message_id").is_some();
    let has_message_ids = args.get("message_ids").is_some();
    let has_items = args.get("items").is_some();
    let has_target = args.get("target").is_some();
    let selector_count = (has_single as u8)
        + (has_message_ids as u8)
        + (has_items as u8)
        + (has_target as u8);
    if selector_count != 1 {
        return Err(EngineError::invalid_input(
            "recall 必须在 message_id、message_ids、items、target 四种定位方式中恰选其一",
        ));
    }

    // Mode 1: single message recall
    if has_single {
        let mid = args
            .get("message_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EngineError::invalid_input("message_id 必须为非空字符串"))?;
        let exp_rev = match args.get("expected_revision") {
            None => None,
            Some(v) => Some(
                v.as_i64()
                    .filter(|&n| n >= 0)
                    .ok_or_else(|| EngineError::invalid_input("expected_revision 必须是非负整数"))?,
            ),
        };
        let item_res = recall_one_message(
            engine,
            caller,
            &source_key,
            mid,
            exp_rev,
            control_id.as_deref(),
            reason.as_deref(),
        )
        .await;
        if item_res.get("ok").and_then(Value::as_bool) != Some(true) {
            let code = item_res
                .pointer("/error/code")
                .and_then(Value::as_str)
                .unwrap_or("invalid_state");
            let msg = item_res
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("撤回未完成");
            let mut err = EngineError::new(code, msg);
            if item_res.get("outcome_unknown").and_then(Value::as_bool) == Some(true)
                || matches!(code, "control_outcome_unknown" | "remote_timeout")
            {
                err = err.with_details(json!({
                    "outcome_unknown": true,
                    "request_sent": true,
                    "outcome": "control_outcome_unknown"
                }));
            }
            return Err(err);
        }
        return Ok(json!({
            "action": "recall",
            "mode": "single",
            "caller": caller,
            "result": item_res,
        }));
    }

    // Mode 2: explicit batch recall (`message_ids` or `items: [{message_id, expected_revision?}]`)
    if has_message_ids || has_items {
        let mut batch_specs: Vec<(String, Option<i64>)> = Vec::new();
        if has_items {
            let arr = args
                .get("items")
                .and_then(Value::as_array)
                .ok_or_else(|| EngineError::invalid_input("items 必须为数组"))?;
            if arr.is_empty() || arr.len() > MAX_RECALL_ITEMS {
                return Err(EngineError::invalid_input("items 数量须在 1～64 之间"));
            }
            for entry in arr {
                let mid = entry
                    .get("message_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| EngineError::invalid_input("items 每项须包含非空 message_id"))?;
                let rev = match entry.get("expected_revision") {
                    None => None,
                    Some(v) => Some(v.as_i64().filter(|&n| n >= 0).ok_or_else(|| {
                        EngineError::invalid_input("expected_revision 必须是非负整数")
                    })?),
                };
                batch_specs.push((mid.to_string(), rev));
            }
        } else {
            let arr = args
                .get("message_ids")
                .and_then(Value::as_array)
                .ok_or_else(|| EngineError::invalid_input("message_ids 必须为数组"))?;
            if arr.is_empty() || arr.len() > MAX_RECALL_ITEMS {
                return Err(EngineError::invalid_input("message_ids 数量须在 1～64 之间"));
            }
            for entry in arr {
                let mid = entry
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| EngineError::invalid_input("message_ids 每项须为非空字符串"))?;
                batch_specs.push((mid.to_string(), None));
            }
        }

        let mut results = Vec::with_capacity(batch_specs.len());
        let mut recalled_count = 0usize;
        let mut already_recalled_count = 0usize;
        let mut failed_count = 0usize;
        for (idx, (mid, rev)) in batch_specs.iter().enumerate() {
            let item_cid = control_id.as_deref().map(|c| format!("{c}#{idx}"));
            let r = recall_one_message(
                engine,
                caller,
                &source_key,
                mid,
                *rev,
                item_cid.as_deref(),
                reason.as_deref(),
            )
            .await;
            match r.get("outcome").and_then(Value::as_str) {
                Some("recalled") => recalled_count += 1,
                Some("already_recalled") => already_recalled_count += 1,
                _ => failed_count += 1,
            }
            results.push(r);
        }
        return Ok(json!({
            "action": "recall",
            "mode": "batch",
            "caller": caller,
            "requested_count": batch_specs.len(),
            "recalled_count": recalled_count,
            "already_recalled_count": already_recalled_count,
            "failed_count": failed_count,
            "results": results,
        }));
    }

    // Mode 3: target snapshot recall (P0-5: atomic zero-DDL persistence in SQLite
    // `reply_overdue_state` + per-`(source_key, control_id)` single-flight serialization so
    // concurrent calls, crash/retry, and process restarts NEVER re-scan or recall newer messages!).
    let Some(target_val) = args.get("target") else {
        return Err(EngineError::invalid_input("缺少 target 参数"));
    };
    let resolved = resolve_target_for_caller_async(engine, principal, caller, target_val).await?;
    let policy_filter = match args.get("delivery_policy") {
        None => Some("when_idle".to_string()),
        Some(Value::String(s)) if s == "all" => None,
        Some(Value::String(s)) if matches!(s.as_str(), "when_idle" | "next_model_boundary") => {
            Some(s.clone())
        }
        Some(_) => {
            return Err(EngineError::invalid_input(
                "按目标撤回的 delivery_policy 仅支持 when_idle（默认）、next_model_boundary 或 all",
            ))
        }
    };
    let explicit_created_before = match args.get("created_before") {
        None => None,
        Some(Value::String(s)) => {
            let parsed = DateTime::parse_from_rfc3339(s.trim())
                .map_err(|_| EngineError::invalid_input("created_before 必须是合法 RFC3339 时间戳"))?;
            Some(parsed.to_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        }
        Some(_) => {
            return Err(EngineError::invalid_input(
                "created_before 必须为 RFC3339 字符串",
            ))
        }
    };

    let req_digest = sha256_hex(
        json!({
            "v": 2,
            "action": "recall_target_snapshot",
            "source_key": source_key,
            "target_key": resolved.target_key,
            "policy_filter": policy_filter,
            "created_before": explicit_created_before,
            "reason": reason,
        })
        .to_string()
        .as_bytes(),
    );

    // Serialize concurrent callers sharing the same `(source_key, control_id)`
    let _single_flight_guard = if let Some(ref cid) = control_id {
        let lock = engine.acquire_target_recall_lock(&source_key, cid);
        Some(lock.lock_owned().await)
    } else {
        None
    };

    let (frozen_items, created_before_iso, truncated, is_frozen_replay): (
        Vec<TargetRecallFrozenItem>,
        String,
        bool,
        bool,
    ) = if let Some(ref cid) = control_id {
        let cutoff = explicit_created_before
            .clone()
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let sk_q = source_key.clone();
        let cid_q = cid.clone();
        let dig_q = req_digest.clone();
        let tk_q = resolved.target_key.clone();
        let pf_q = policy_filter.clone();
        let cb_q = cutoff.clone();
        let freeze_res = engine
            .with_store(move |store| {
                store.freeze_or_load_target_recall_plan(
                    &sk_q,
                    &cid_q,
                    &dig_q,
                    &tk_q,
                    pf_q.as_deref(),
                    &cb_q,
                    MAX_RECALL_ITEMS,
                )
            })
            .await
            .map_err(map_pending_store_err)?;
        match freeze_res {
            TargetRecallFreezeResult::ReplaySettled(mut replayed) => {
                if let Some(obj) = replayed.as_object_mut() {
                    obj.insert("duplicate".to_string(), json!(true));
                }
                return Ok(replayed);
            }
            TargetRecallFreezeResult::FrozenPlan { plan, duplicate } => {
                (plan.frozen_items, plan.frozen_at, plan.truncated, duplicate)
            }
        }
    } else {
        let cutoff = explicit_created_before
            .clone()
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let sk_q = source_key.clone();
        let tk_q = resolved.target_key.clone();
        let pf_q = policy_filter.clone();
        let cb_q = cutoff.clone();
        let page = engine
            .with_store(move |store| {
                store.snapshot_sender_pending_for_target(
                    &sk_q,
                    &tk_q,
                    pf_q.as_deref(),
                    &cb_q,
                    MAX_RECALL_ITEMS,
                )
            })
            .await
            .map_err(map_pending_store_err)?;
        (page.items, cutoff, page.truncated, false)
    };

    let mut results = Vec::with_capacity(frozen_items.len());
    let mut recalled_count = 0usize;
    let mut already_recalled_count = 0usize;
    let mut failed_count = 0usize;
    let mut has_uncertain = false;

    for (idx, item) in frozen_items.iter().enumerate() {
        let item_cid = control_id.as_deref().map(|c| format!("{c}#t{idx}"));
        let r = recall_one_message(
            engine,
            caller,
            &source_key,
            &item.message_id,
            Some(item.expected_revision),
            item_cid.as_deref(),
            reason.as_deref(),
        )
        .await;
        match r.get("outcome").and_then(Value::as_str) {
            Some("recalled") => recalled_count += 1,
            Some("already_recalled") => already_recalled_count += 1,
            Some("control_outcome_unknown") => {
                failed_count += 1;
                has_uncertain = true;
            }
            _ => failed_count += 1,
        }
        results.push(r);
    }

    let response = json!({
        "action": "recall",
        "mode": "target_snapshot",
        "caller": caller,
        "target": resolved.to_snapshot_json(),
        "delivery_policy_filter": policy_filter.as_deref().unwrap_or("all"),
        "created_before": created_before_iso,
        "frozen_count": frozen_items.len(),
        "truncated": truncated,
        "recalled_count": recalled_count,
        "already_recalled_count": already_recalled_count,
        "failed_count": failed_count,
        "duplicate": is_frozen_replay,
        "results": results,
    });

    if let Some(ref cid) = control_id {
        let sk_s = source_key.clone();
        let cid_s = cid.clone();
        let dig_s = req_digest.clone();
        let resp_s = response.clone();
        let settled = !has_uncertain;
        let _ = engine
            .with_store(move |store| {
                store.save_target_recall_plan_result(&sk_s, &cid_s, &dig_s, &resp_s, settled)
            })
            .await;
    }

    Ok(response)
}
