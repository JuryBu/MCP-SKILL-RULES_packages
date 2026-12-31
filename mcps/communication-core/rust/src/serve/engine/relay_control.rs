//! Plan 22 authenticated cross-machine pending-message control (`message_control` /
//! `message_control_reply`) over M4 relay transport.
//!
//! Security invariants:
//! - Only the recipient machine holding the final-hop `prepared` queue is authoritative.
//! - Rejects unauthenticated / QQ fallback frames (`transport_mode == "onebot"` or missing
//!   verified peer route) for mutating control requests.
//! - Enforces 4-tuple `(from_machine, frame.source, meta.caller)` strict match, exact
//!   `relay_inbound_map` binding match, and `local_msg["source_key"] == caller_key` before
//!   executing `edit` or `recall`.

use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};

use crate::serve::engine::delivery_policy::sha256_hex;
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::inbound_relay::{
    build_remote_error_meta, parse_verified_remote_snapshot_caller, send_reply_frame,
};
use crate::serve::engine::CoreEngine;
use crate::serve::relay::RelayInboundEvent;
use crate::serve::store::{
    identity_key, ExpiryInputPatch, PendingEditRequest, PendingRecallRequest, StoreError,
    StoreIdentity,
};

pub(crate) fn is_trusted_control_transport(transport_mode: &str) -> bool {
    matches!(transport_mode, "cloud" | "lan")
}

pub(crate) fn canonical_expiry_digest_value(raw_exp: Option<&Value>) -> Value {
    match raw_exp {
        None => json!({ "state": "omitted" }),
        Some(Value::Null) => json!({ "state": "explicit_null" }),
        Some(other) => json!({ "state": "value", "value": other }),
    }
}

fn map_control_store_err(err: StoreError) -> EngineError {
    match err {
        StoreError::Conflict("delivery_in_flight") => EngineError::new(
            "delivery_in_flight",
            "消息正在向目标宿主投递途中，暂不可编辑或撤回，请稍后查询原消息状态",
        ),
        StoreError::Conflict("revision_conflict") => EngineError::new(
            "revision_conflict",
            "消息版本已变化，请先重新查询最新待发状态后再操作",
        ),
        StoreError::Conflict("control_id_conflict") => EngineError::new(
            "control_id_conflict",
            "相同 control_id 已用于不同的待发控制参数，请更换新的 control_id 或保持原参数重试",
        ),
        other => EngineError::from_store(other),
    }
}

/// Handle an inbound cross-machine `message_control` RPC frame on the recipient machine.
pub async fn answer_remote_message_control(engine: &Arc<CoreEngine>, event: &RelayInboundEvent) {
    let meta = event
        .frame
        .get("meta")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let req_id = meta
        .get("request_id")
        .cloned()
        .unwrap_or_else(|| json!(event.relay_id));
    let control_id = meta
        .get("control_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 160)
        .map(str::to_string);

    // 1) P0-4: Strict allowlist for authenticated control transport (`cloud` | `lan` ONLY).
    // Reject `qq_fallback`, `onebot`, and any unknown/degraded mode WITHOUT touching DB or sending QQ replies!
    if !is_trusted_control_transport(&event.transport_mode) {
        return;
    }

    // 2) Strict 4-tuple caller verification (`event.from_machine` == `frame.source` == `meta.caller`).
    let verified_caller = match parse_verified_remote_snapshot_caller(event) {
        Ok(c) => c,
        Err(err) => {
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_caller_denied",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    let caller_key = match identity_key(&verified_caller) {
        Ok(k) => k,
        Err(e) => {
            let err = EngineError::from_store(e);
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_caller_key_err",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };

    // 3) Validate action and target binding fields.
    let action = meta.get("action").and_then(Value::as_str).unwrap_or("");
    if !matches!(action, "edit" | "recall") {
        let err = EngineError::invalid_input("不支持的跨机待发控制动作");
        send_reply_frame(
            engine,
            event,
            "message_control_reply",
            "ctl_bad_action",
            build_remote_error_meta(req_id, &err),
            String::new(),
        )
        .await;
        return;
    }
    let Some(origin_message_id) = meta
        .get("origin_message_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
    else {
        let err = EngineError::invalid_input("缺少 origin_message_id");
        send_reply_frame(
            engine,
            event,
            "message_control_reply",
            "ctl_bad_mid",
            build_remote_error_meta(req_id, &err),
            String::new(),
        )
        .await;
        return;
    };
    let Some(target_key) = meta
        .get("target_key")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 1024)
    else {
        let err = EngineError::invalid_input("缺少 target_key");
        send_reply_frame(
            engine,
            event,
            "message_control_reply",
            "ctl_bad_tk",
            build_remote_error_meta(req_id, &err),
            String::new(),
        )
        .await;
        return;
    };
    let origin_relay_id = meta
        .get("origin_relay_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let hint_local_mid = meta
        .get("local_message_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let expected_revision = meta.get("expected_revision").and_then(Value::as_i64);

    // 4) Locate unique inbound message on recipient machine.
    let fm_q = event.from_machine.clone();
    let orid_q = origin_relay_id.clone();
    let omid_q = origin_message_id.to_string();
    let tk_q = target_key.to_string();
    let hint_q = hint_local_mid.clone();
    let route_res = engine
        .with_store(move |store| {
            store.find_relay_inbound_by_origin(
                &fm_q,
                orid_q.as_deref(),
                &omid_q,
                &tk_q,
                hint_q.as_deref(),
            )
        })
        .await;
    let route = match route_res {
        Ok(Some(r)) => r,
        Ok(None) => {
            let err = EngineError::new(
                "remote_not_staged",
                "目标机器尚未查到该跨机消息的入站记录（可能仍在传输途中或不存在）",
            );
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_not_staged",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
        Err(e) => {
            let err = map_control_store_err(e);
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_lookup_err",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };

    let body_patch: Value = if event.frame.get("body").and_then(Value::as_str).unwrap_or("").is_empty()
    {
        json!({})
    } else {
        match serde_json::from_str::<Value>(
            event.frame.get("body").and_then(Value::as_str).unwrap_or("{}"),
        ) {
            Ok(v) if v.is_object() => v,
            _ => {
                let err = EngineError::invalid_input("跨机控制载荷 JSON 格式无效");
                send_reply_frame(
                    engine,
                    event,
                    "message_control_reply",
                    "ctl_bad_body",
                    build_remote_error_meta(req_id, &err),
                    String::new(),
                )
                .await;
                return;
            }
        }
    };

    let now = Utc::now();
    let local_mid = route.local_message_id.clone();

    if action == "recall" {
        let reason = match body_patch.get("reason") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else if t.chars().count() > 280 {
                    let err = EngineError::invalid_input("reason 长度不能超过 280 个字符");
                    send_reply_frame(
                        engine,
                        event,
                        "message_control_reply",
                        "ctl_bad_reason",
                        build_remote_error_meta(req_id, &err),
                        String::new(),
                    )
                    .await;
                    return;
                } else {
                    Some(t.to_string())
                }
            }
            Some(_) => {
                let err = EngineError::invalid_input("reason 必须为字符串");
                send_reply_frame(
                    engine,
                    event,
                    "message_control_reply",
                    "ctl_bad_reason",
                    build_remote_error_meta(req_id, &err),
                    String::new(),
                )
                .await;
                return;
            }
        };
        let req_digest = sha256_hex(
            json!({
                "action": "recall",
                "origin_message_id": origin_message_id,
                "expected_revision": expected_revision,
                "reason": reason,
            })
            .to_string()
            .as_bytes(),
        );
        let req = PendingRecallRequest {
            message_id: local_mid.clone(),
            actor_source_key: caller_key,
            allow_relay_inbound_control: true,
            control_id: control_id.clone(),
            request_digest: req_digest,
            expected_revision,
            reason,
            is_remote_host_stage: true,
            now,
        };
        let res = engine
            .with_store(move |store| store.recall_prepared_message(&req))
            .await;
        match res {
            Ok(outcome) => {
                engine.clear_delivery_backoff(&outcome.delivery_id);
                engine.notify_message_event(&outcome.message_id);
                let reply_meta = json!({
                    "ok": true,
                    "in_reply_to_request_id": req_id,
                    "control_id": control_id,
                    "action": "recall",
                    "origin_message_id": origin_message_id,
                    "local_message_id": outcome.message_id,
                    "delivery_status": outcome.status,
                    "authoritative_revision": outcome.edit_revision,
                    "already_recalled": outcome.already_recalled,
                    "duplicate": outcome.duplicate,
                });
                send_reply_frame(
                    engine,
                    event,
                    "message_control_reply",
                    "ctl_recall_ok",
                    reply_meta,
                    String::new(),
                )
                .await;
            }
            Err(e) => {
                let err = map_control_store_err(e);
                let mut err_meta = build_remote_error_meta(req_id, &err);
                if let Some(obj) = err_meta.as_object_mut() {
                    let lmid_chk = local_mid.clone();
                    let cur_st = engine
                        .with_store(move |store| {
                            store
                                .get_delivery_for_message(&lmid_chk)
                                .ok()
                                .flatten()
                                .and_then(|d| {
                                    d.get("status").and_then(Value::as_str).map(str::to_string)
                                })
                        })
                        .await;
                    if let Some(st) = cur_st {
                        obj.insert("current_delivery_status".to_string(), json!(st));
                    }
                    obj.insert("local_message_id".to_string(), json!(local_mid));
                }
                send_reply_frame(
                    engine,
                    event,
                    "message_control_reply",
                    "ctl_recall_err",
                    err_meta,
                    String::new(),
                )
                .await;
            }
        }
        return;
    }

    // action == "edit": parse raw field types only; ALL time-dependent and live-state
    // validation runs INSIDE `store.edit_prepared_message` AFTER `control_id` replay check!
    let new_text = match body_patch.get("text") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() && s.len() <= 262_144 => Some(s.clone()),
        Some(_) => {
            let err = EngineError::invalid_input("text 必须为长度 1～262144 字节的非空字符串");
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_bad_text",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    let raw_pol_val = body_patch.get("delivery_policy");
    let raw_pol = match raw_pol_val {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            let err = EngineError::invalid_input("delivery_policy 必须为字符串");
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_bad_pol",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    let raw_mode_val = body_patch.get("when_idle_mode");
    let raw_mode = match raw_mode_val {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            let err = EngineError::invalid_input("when_idle_mode 必须为字符串");
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_bad_mode",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };
    let raw_exp_val = body_patch.get("expires_at");
    let raw_expires_at = match raw_exp_val {
        None => ExpiryInputPatch::Omitted,
        Some(Value::Null) => ExpiryInputPatch::ClearToNever,
        Some(Value::String(s)) => ExpiryInputPatch::RawTimestamp(s.clone()),
        Some(_) => {
            let err = EngineError::invalid_input("expires_at 必须为 RFC3339 字符串或 null");
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_bad_exp",
                build_remote_error_meta(req_id, &err),
                String::new(),
            )
            .await;
            return;
        }
    };

    // P1-L: Tri-state canonical digest distinguishes omitted vs explicit null expires_at!
    let req_digest = sha256_hex(
        json!({
            "v": 2,
            "action": "edit",
            "origin_message_id": origin_message_id,
            "expected_revision": expected_revision,
            "text": new_text,
            "policy": raw_pol,
            "mode": raw_mode,
            "expires_at": canonical_expiry_digest_value(raw_exp_val),
        })
        .to_string()
        .as_bytes(),
    );

    let req = PendingEditRequest {
        message_id: local_mid.clone(),
        actor_source_key: caller_key,
        allow_relay_inbound_control: true,
        control_id: control_id.clone(),
        request_digest: req_digest,
        expected_revision,
        new_text,
        raw_policy: raw_pol,
        raw_when_idle_mode: raw_mode,
        raw_expires_at,
        now,
    };

    let res = engine
        .with_store(move |store| store.edit_prepared_message(&req))
        .await;
    match res {
        Ok(outcome) => {
            if outcome.promoted_to_boundary {
                engine.clear_delivery_backoff(&outcome.delivery_id);
                engine.wake_dispatcher();
            }
            engine.notify_message_event(&outcome.message_id);
            // P1-H: Return full authoritative canonical snapshot in reply body (and meta summary)
            // so origin mirror applies complete state monotonically without out-of-order delta loss!
            let reply_meta = json!({
                "ok": true,
                "in_reply_to_request_id": req_id,
                "control_id": control_id,
                "action": "edit",
                "origin_message_id": origin_message_id,
                "local_message_id": outcome.message_id,
                "changed": outcome.changed,
                "duplicate": outcome.duplicate,
                "authoritative_revision": outcome.edit_revision,
                "delivery_policy": outcome.delivery_policy,
                "when_idle_mode": outcome.when_idle_mode,
                "expires_at": outcome.expires_at,
                "promoted_to_boundary": outcome.promoted_to_boundary,
                "delivery_status": "prepared",
            });
            let effective_text = outcome.effective_editable_text.unwrap_or_default();
            let full_reply_body = serde_json::to_string(&json!({
                "ok": true,
                "action": "edit",
                "origin_message_id": origin_message_id,
                "authoritative_revision": outcome.edit_revision,
                "changed": outcome.changed,
                "duplicate": outcome.duplicate,
                "promoted_to_boundary": outcome.promoted_to_boundary,
                "delivery_status": "prepared",
                "snapshot": {
                    "text": effective_text,
                    "text_omitted": false,
                    "delivery_policy": outcome.delivery_policy,
                    "when_idle_mode": outcome.when_idle_mode,
                    "expires_at": outcome.expires_at,
                    "edit_revision": outcome.edit_revision,
                }
            }))
            .unwrap_or_default();
            // P1-2: Keep reply body strictly within the 256 KiB relay frame body ceiling so
            // policy/expiry edits on large (~250 KiB) messages ALWAYS return a receipt cleanly!
            let reply_body = if full_reply_body.len() <= 256 * 1024 {
                full_reply_body
            } else {
                serde_json::to_string(&json!({
                    "ok": true,
                    "action": "edit",
                    "origin_message_id": origin_message_id,
                    "authoritative_revision": outcome.edit_revision,
                    "changed": outcome.changed,
                    "duplicate": outcome.duplicate,
                    "promoted_to_boundary": outcome.promoted_to_boundary,
                    "delivery_status": "prepared",
                    "snapshot": {
                        "text": Value::Null,
                        "text_omitted": true,
                        "text_sha256": crate::serve::engine::auth::sha256_hex(effective_text.as_bytes()),
                        "delivery_policy": outcome.delivery_policy,
                        "when_idle_mode": outcome.when_idle_mode,
                        "expires_at": outcome.expires_at,
                        "edit_revision": outcome.edit_revision,
                    }
                }))
                .unwrap_or_default()
            };
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_ok",
                reply_meta,
                reply_body,
            )
            .await;
        }
        Err(e) => {
            let err = map_control_store_err(e);
            let mut err_meta = build_remote_error_meta(req_id, &err);
            if let Some(obj) = err_meta.as_object_mut() {
                obj.insert("local_message_id".to_string(), json!(local_mid));
            }
            send_reply_frame(
                engine,
                event,
                "message_control_reply",
                "ctl_edit_err",
                err_meta,
                String::new(),
            )
            .await;
        }
    }
}

/// Send an authenticated `message_control` RPC from the origin machine to the recipient machine.
#[allow(clippy::too_many_arguments)]
pub async fn send_remote_message_control(
    engine: &Arc<CoreEngine>,
    target_machine: &str,
    caller: &StoreIdentity,
    origin_msg: &Value,
    action: &str,
    control_id: Option<&str>,
    expected_revision: Option<i64>,
    body_patch: Value,
) -> Result<Value, EngineError> {
    let Some(bridge) = engine.await_relay_bridge(std::time::Duration::from_secs(6)).await else {
        return Err(EngineError::new(
            "relay_transport_busy",
            "跨机中继模块尚未挂载就绪，暂无法执行跨机待发控制",
        ));
    };
    let origin_message_id = origin_msg
        .get("message_id")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("消息缺少 message_id"))?;
    let target_key = origin_msg
        .get("target_key")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("消息缺少 target_key"))?;
    let req_id_opt = origin_msg
        .get("relay_request_id")
        .and_then(Value::as_str)
        .map(str::to_string);

    let (origin_relay_id, hint_local_mid) = if let Some(ref rq) = req_id_opt {
        let rq_q = rq.clone();
        engine
            .with_store(move |store| {
                store.read_relay_dispatch(&rq_q).ok().flatten().map(|d| {
                    (
                        d.get("relay_id")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        d.pointer("/remote/local_message_id")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    )
                })
            })
            .await
            .unwrap_or((None, None))
    } else {
        (None, None)
    };

    let mut meta = json!({
        "v": 1,
        "action": action,
        "caller": caller,
        "origin_message_id": origin_message_id,
        "target_key": target_key,
    });
    if let Some(rq) = req_id_opt {
        meta["origin_request_id"] = json!(rq);
    }
    if let Some(rid) = origin_relay_id {
        meta["origin_relay_id"] = json!(rid);
    }
    if let Some(lmid) = hint_local_mid {
        meta["local_message_id"] = json!(lmid);
    }
    if let Some(cid) = control_id {
        meta["control_id"] = json!(cid);
    }
    if let Some(rev) = expected_revision {
        meta["expected_revision"] = json!(rev);
    }

    bridge
        .send_remote_message_control(target_machine, caller, meta, body_patch)
        .await
}
