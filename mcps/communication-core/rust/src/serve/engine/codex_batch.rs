//! Plan 22 Codex multi-message `when_idle(together)` pack delivery, versioned edited-singleton
//! wire delivery (preventing `:18631` 409 `delivery_id_conflict`), and single-GET unknown group
//! reconciliation.
//!
//! Zero changes required to `:18631` `codex-communication-control.mjs` or its allowlists.

use std::sync::Arc;

use chrono::Utc;
use http::Method;
use serde_json::{json, Value};

use crate::serve::engine::codex_delivery::{
    build_codex_delivery_context, check_confirmed_codex_busy_retry_for_wire_async,
    validate_codex_receipt, CodexDeliveryContext, CodexReceiptOutcome,
};
use crate::serve::engine::dispatch_plan::{
    render_merged_pack_text, PackCandidate, DISPATCH_META_KEY,
};
use crate::serve::engine::messaging::{
    spawn_relay_inbound_terminal_ack_by_id, DeliveryExecOutcome,
};
use crate::serve::engine::CoreEngine;
use crate::serve::hosts::codex::CodexProxyError;
use crate::serve::store::ClaimedDispatchMember;

/// Build a canonical `CodexDeliveryContext` for a frozen multi-message pack (`members.len() >= 2`).
pub(crate) fn build_codex_pack_context(
    engine: &CoreEngine,
    members: &[ClaimedDispatchMember],
    wire_delivery_id: &str,
    wire_message_id: &str,
    wire_origin: &Value,
    post_visibility: &str,
) -> Result<CodexDeliveryContext, (&'static str, String)> {
    let first = members
        .first()
        .ok_or(("invalid_input", "空合包无法投递".to_string()))?;
    for m in members {
        if m.message
            .pointer("/envelope/attachment_refs")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            return Err((
                "attachment_mapping_unsupported",
                "该目标暂不支持发送附件".to_string(),
            ));
        }
    }
    let first_ctx =
        build_codex_delivery_context(&engine.config.principals, &first.message, &first.delivery)?;
    let candidates: Vec<PackCandidate> = members
        .iter()
        .filter_map(|m| {
            PackCandidate::from_records(
                &engine.config.principals,
                &engine.local_machine_id,
                m.message.clone(),
                m.delivery.clone(),
                false,
            )
        })
        .collect();
    if candidates.len() != members.len() {
        return Err(("invalid_input", "合包成员记录不完整".to_string()));
    }
    let refs: Vec<&PackCandidate> = candidates.iter().collect();
    let merged_text = render_merged_pack_text(&refs, Some(wire_message_id), true);

    Ok(CodexDeliveryContext {
        delivery_id: wire_delivery_id.to_string(),
        message_id: wire_message_id.to_string(),
        target_key: first_ctx.target_key,
        adapter_id: first_ctx.adapter_id,
        identity_version: first_ctx.identity_version,
        machine_id: first_ctx.machine_id,
        surface: first_ctx.surface,
        conversation_id: first_ctx.conversation_id,
        binding_generation: first_ctx.binding_generation,
        delivery_policy: "when_idle".to_string(),
        explicit_visibility: Some(post_visibility.to_string()),
        post_visibility: post_visibility.to_string(),
        body_text: merged_text,
        is_human: false,
        orig_channel: "agent_pack".to_string(),
        orig_source_ref: wire_message_id.to_string(),
        caller: first_ctx.caller,
        in_reply_to: None,
        forward_of: None,
        window_source: None,
        agent_origin: wire_origin.clone(),
    })
}

/// Build a canonical `CodexDeliveryContext` for an edited singleton (`edit_revision > 0`) that uses
/// a versioned `wire_delivery_id` so `:18631` never rejects the edited body with 409 conflict.
pub(crate) fn build_codex_edited_singleton_context(
    engine: &CoreEngine,
    member: &ClaimedDispatchMember,
    wire_delivery_id: &str,
) -> Result<CodexDeliveryContext, (&'static str, String)> {
    let mut ctx =
        build_codex_delivery_context(&engine.config.principals, &member.message, &member.delivery)?;
    ctx.delivery_id = wire_delivery_id.to_string();
    Ok(ctx)
}

/// Reconstruct a query-only `CodexDeliveryContext` from any surviving `unknown` member's
/// `cc_dispatch_v1` metadata so crash recovery works even if ordinal=0 was already ACK'd.
pub(crate) fn build_codex_query_context_from_dispatch_meta(
    engine: &CoreEngine,
    sample_message: &Value,
    sample_delivery: &Value,
) -> Option<(String, CodexDeliveryContext)> {
    let meta = sample_delivery.get(DISPATCH_META_KEY)?;
    let wire_did = meta
        .get("wire_delivery_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_string();
    let is_pack = meta.get("is_pack").and_then(Value::as_bool) == Some(true);
    let mut ctx =
        build_codex_delivery_context(&engine.config.principals, sample_message, sample_delivery)
            .ok()?;
    ctx.delivery_id = wire_did.clone();
    if is_pack {
        let wire_mid = meta
            .get("wire_message_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?
            .to_string();
        let wire_origin = meta.get("wire_origin")?.clone();
        let post_vis = meta
            .get("post_visibility")
            .and_then(Value::as_str)
            .unwrap_or(&ctx.post_visibility)
            .to_string();
        ctx.message_id = wire_mid;
        ctx.agent_origin = wire_origin;
        ctx.is_human = false;
        ctx.delivery_policy = "when_idle".to_string();
        ctx.explicit_visibility = Some(post_vis.clone());
        ctx.post_visibility = post_vis;
        if let Some(bg) = meta.get("binding_generation").and_then(Value::as_i64) {
            ctx.binding_generation = bg;
        }
    }
    Some((wire_did, ctx))
}

async fn post_codex_context(
    engine: &CoreEngine,
    ctx: &CodexDeliveryContext,
    retry_failed_before_send: bool,
) -> DeliveryExecOutcome {
    let Some(mut client) = engine
        .get_codex_client(&ctx.adapter_id)
        .or_else(|| engine.reload_codex_client_if_changed(Some(&ctx.adapter_id), None))
    else {
        return DeliveryExecOutcome::Busy(
            "codex_proxy_unavailable".to_string(),
            "未找到 Codex 代理客户端或连接文件尚未就绪".to_string(),
        );
    };

    let mut payload = ctx.build_post_payload(&client, retry_failed_before_send);
    let mut resp_res = client
        .request_json(
            Method::POST,
            "/v1/communication/deliveries",
            Some(&payload),
            false,
        )
        .await;

    let should_try_reload = match &resp_res {
        Err(CodexProxyError::ProxyUnavailable(_)) => true,
        Err(CodexProxyError::HttpError(401)) => true,
        Err(CodexProxyError::PreSendRejection { control_code, .. })
            if control_code == "unauthorized" =>
        {
            true
        }
        _ => false,
    };
    if should_try_reload {
        if let Some(fresh_client) =
            engine.reload_codex_client_if_changed(Some(&ctx.adapter_id), Some(client.as_ref()))
        {
            client = fresh_client;
            payload = ctx.build_post_payload(&client, retry_failed_before_send);
            resp_res = client
                .request_json(
                    Method::POST,
                    "/v1/communication/deliveries",
                    Some(&payload),
                    false,
                )
                .await;
        }
    }

    match resp_res {
        Ok(resp) => match validate_codex_receipt(&resp, ctx, &client, false) {
            CodexReceiptOutcome::Accepted {
                turn_id,
                injection_method,
            } => DeliveryExecOutcome::Accepted(json!({
                "outcome": "accepted",
                "delivery_id": ctx.delivery_id,
                "wire_delivery_id": ctx.delivery_id,
                "wire_message_id": ctx.message_id,
                "target_key": ctx.target_key,
                "turn_id": turn_id,
                "injection_method": injection_method,
                "evidence": {
                    "operation": "deliver",
                    "kind": "receipt",
                    "request_sent": true
                }
            })),
            CodexReceiptOutcome::Busy => DeliveryExecOutcome::BusyWithEvidence(
                "busy".to_string(),
                "Codex 对话繁忙".to_string(),
                json!({
                    "outcome": "busy",
                    "delivery_id": ctx.delivery_id,
                    "wire_delivery_id": ctx.delivery_id,
                    "target_key": ctx.target_key,
                    "evidence": {
                        "operation": "deliver",
                        "kind": "receipt",
                        "request_sent": false
                    }
                }),
            ),
            CodexReceiptOutcome::FailedBeforeSend => DeliveryExecOutcome::FailedBeforeSend(
                "failed_before_send".to_string(),
                "Codex 本地控制入口发送前拒收".to_string(),
            ),
            CodexReceiptOutcome::Unknown(code, msg) => DeliveryExecOutcome::Unknown(code, msg),
        },
        Err(CodexProxyError::ProxyUnavailable(detail)) => DeliveryExecOutcome::Busy(
            "codex_proxy_unavailable".to_string(),
            format!(
                "Codex 本地控制代理暂不可达（重启空窗或未监听），将自动退避重投: {detail}"
            ),
        ),
        Err(CodexProxyError::InvalidConfig(detail)) => {
            DeliveryExecOutcome::FailedBeforeSend("codex_config_invalid".to_string(), detail)
        }
        Err(CodexProxyError::PreSendRejection { control_code, .. }) => {
            let mapped = match control_code.as_str() {
                "origin_not_allowed" => "codex_control_origin_not_allowed",
                "target_not_allowed" => "codex_control_target_not_allowed",
                "unauthorized" | "loopback_required" => "forbidden",
                _ => "codex_control_invalid_delivery",
            };
            DeliveryExecOutcome::FailedBeforeSend(mapped.to_string(), control_code)
        }
        Err(err) => DeliveryExecOutcome::Unknown("adapter_error".to_string(), err.to_string()),
    }
}

/// Execute a frozen multi-message Codex `when_idle(together)` pack POST.
pub(crate) async fn execute_codex_pack_delivery(
    engine: &CoreEngine,
    members: &[ClaimedDispatchMember],
    wire_delivery_id: &str,
    wire_message_id: &str,
    wire_origin: &Value,
    post_visibility: &str,
) -> DeliveryExecOutcome {
    let ctx = match build_codex_pack_context(
        engine,
        members,
        wire_delivery_id,
        wire_message_id,
        wire_origin,
        post_visibility,
    ) {
        Ok(c) => c,
        Err((code, msg)) => return DeliveryExecOutcome::FailedBeforeSend(code.to_string(), msg),
    };
    // P1-F: Only reuse `retry_failed_before_send: true` when EVERY member passes full
    // `operation`, `target_key`, receipt, static/dynamic binding rotation, AND exact
    // `wire_delivery_id` verification!
    let mut all_same_wire_busy = !members.is_empty();
    for m in members {
        if !check_confirmed_codex_busy_retry_for_wire_async(
            engine,
            &m.message,
            &m.delivery,
            wire_delivery_id,
        )
        .await
        {
            all_same_wire_busy = false;
            break;
        }
    }
    post_codex_context(engine, &ctx, all_same_wire_busy).await
}

/// Execute a versioned edited-singleton Codex POST (`edit_revision > 0`).
pub(crate) async fn execute_codex_edited_singleton_delivery(
    engine: &CoreEngine,
    member: &ClaimedDispatchMember,
    wire_delivery_id: &str,
) -> DeliveryExecOutcome {
    let ctx = match build_codex_edited_singleton_context(engine, member, wire_delivery_id) {
        Ok(c) => c,
        Err((code, msg)) => return DeliveryExecOutcome::FailedBeforeSend(code.to_string(), msg),
    };
    let same_wire_busy = check_confirmed_codex_busy_retry_for_wire_async(
        engine,
        &member.message,
        &member.delivery,
        wire_delivery_id,
    )
    .await;
    post_codex_context(engine, &ctx, same_wire_busy).await
}

/// Reconcile an entire `unknown` Codex wire group (pack or versioned edited singleton) with ONE
/// `GET /v1/communication/deliveries/{wire_delivery_id}` call and settle all members atomically.
/// Returns `Ok(resolved_member_count)` or `Err(adapter_unavailable)` so the outer reconciler can
/// short-circuit an offline adapter cleanly.
pub(crate) async fn reconcile_codex_wire_unknown_group(
    engine: &Arc<CoreEngine>,
    adapter_id: &str,
    target_key: &str,
    wire_delivery_id: &str,
    sample_message: &Value,
    sample_delivery: &Value,
) -> Result<usize, bool> {
    let Some((_, ctx)) =
        build_codex_query_context_from_dispatch_meta(engine, sample_message, sample_delivery)
    else {
        return Ok(0);
    };
    let Some(mut client) = engine
        .get_codex_client(adapter_id)
        .or_else(|| engine.reload_codex_client_if_changed(Some(adapter_id), None))
    else {
        return Err(true);
    };
    let Some(query_path) = ctx.build_query_path(&client) else {
        return Ok(0);
    };

    let mut resp_res = client.request_json(Method::GET, &query_path, None, false).await;
    if matches!(
        resp_res,
        Err(CodexProxyError::ProxyUnavailable(_)) | Err(CodexProxyError::HttpError(401))
    ) {
        if let Some(fresh) =
            engine.reload_codex_client_if_changed(Some(adapter_id), Some(client.as_ref()))
        {
            client = fresh;
            if let Some(qp2) = ctx.build_query_path(&client) {
                resp_res = client.request_json(Method::GET, &qp2, None, false).await;
            }
        }
    }

    let tk_owned = target_key.to_string();
    let wdid_owned = wire_delivery_id.to_string();
    let group_rows = engine
        .with_store(move |store| {
            store
                .list_unknown_deliveries_for_wire_id(&tk_owned, &wdid_owned)
                .unwrap_or_default()
        })
        .await;
    if group_rows.is_empty() {
        return Ok(0);
    }

    let members_meta: Vec<(String, String, i64, Option<String>)> = group_rows
        .iter()
        .filter_map(|(d, m)| {
            Some((
                d.get("delivery_id")?.as_str()?.to_string(),
                m.get("message_id")?.as_str()?.to_string(),
                d.get("attempt_count")?.as_i64()?,
                d.pointer("/error/code").and_then(Value::as_str).map(str::to_string),
            ))
        })
        .collect();

    let (final_status, outcome_label, err_val, ev_val, proven_unsent_requeue) = match resp_res {
        Ok(resp) => match validate_codex_receipt(&resp, &ctx, &client, true) {
            CodexReceiptOutcome::Accepted {
                turn_id,
                injection_method,
            } => (
                "accepted",
                Some("accepted"),
                Value::Null,
                json!({
                    "outcome": "accepted",
                    "wire_delivery_id": wire_delivery_id,
                    "wire_message_id": ctx.message_id,
                    "target_key": target_key,
                    "turn_id": turn_id,
                    "injection_method": injection_method,
                    "evidence": {
                        "operation": "query",
                        "kind": "receipt",
                        "request_sent": true,
                        "reconciled": true,
                    }
                }),
                false,
            ),
            CodexReceiptOutcome::Busy => (
                "prepared",
                Some("busy"),
                json!({ "code": "busy", "message": "Codex 对话繁忙" }),
                json!({
                    "outcome": "busy",
                    "wire_delivery_id": wire_delivery_id,
                    "target_key": target_key,
                    "evidence": {
                        "operation": "query",
                        "kind": "receipt",
                        "request_sent": false,
                        "reconciled": true,
                    }
                }),
                true,
            ),
            CodexReceiptOutcome::FailedBeforeSend => (
                "failed_before_send",
                Some("failed_before_send"),
                json!({
                    "code": "failed_before_send",
                    "message": "Codex 本地控制入口发送前拒收"
                }),
                json!({
                    "outcome": "failed_before_send",
                    "wire_delivery_id": wire_delivery_id,
                    "target_key": target_key,
                    "evidence": {
                        "operation": "query",
                        "kind": "receipt",
                        "request_sent": false,
                        "reconciled": true,
                    }
                }),
                false,
            ),
            CodexReceiptOutcome::Unknown(_, _) => {
                for (did, _, _, _) in &members_meta {
                    engine.record_codex_query_backoff(did);
                }
                return Ok(0);
            }
        },
        Err(CodexProxyError::ProxyUnavailable(_))
        | Err(CodexProxyError::HttpError(401 | 502 | 503 | 504)) => {
            return Err(true);
        }
        Err(CodexProxyError::HttpError(400 | 403 | 404)) => {
            // Deterministic 404/403/400 fails closed: keep `unknown` and back off 300s (never re-send!)
            for (did, _, _, _) in &members_meta {
                engine.record_codex_query_not_found_backoff(did);
            }
            return Ok(0);
        }
        Err(_) => {
            for (did, _, _, _) in &members_meta {
                engine.record_codex_query_backoff(did);
            }
            return Ok(0);
        }
    };

    let m_commit = members_meta.clone();
    let f_st = final_status.to_string();
    let o_lbl = outcome_label.map(str::to_string);
    let now_utc = Utc::now();
    let notices = engine
        .with_store(move |store| {
            store
                .commit_dispatch_batch_outcome(
                    "unknown",
                    &m_commit,
                    &f_st,
                    o_lbl.as_deref(),
                    &err_val,
                    &ev_val,
                    proven_unsent_requeue,
                    now_utc,
                )
                .unwrap_or_default()
        })
        .await;

    let mut resolved = 0usize;
    let mut should_wake = false;
    for n in notices {
        engine.clear_codex_query_backoff(&n.delivery_id);
        if n.cas_matched {
            resolved += 1;
            engine.notify_message_event(&n.message_id);
            if n.final_status == "prepared" {
                engine.record_delivery_busy_backoff(&n.delivery_id);
                should_wake = true;
            } else {
                engine.clear_delivery_backoff(&n.delivery_id);
                if n.relay_inbound
                    && matches!(n.final_status.as_str(), "accepted" | "failed_before_send")
                {
                    let err_pair = if n.final_status == "failed_before_send" {
                        Some((
                            if n.cancelled_on_unsubscribe {
                                "subscription_unsubscribed".to_string()
                            } else {
                                "failed_before_send".to_string()
                            },
                            "Codex 本地控制入口未送达".to_string(),
                        ))
                    } else {
                        None
                    };
                    spawn_relay_inbound_terminal_ack_by_id(
                        engine,
                        n.message_id.clone(),
                        n.final_status.clone(),
                        err_pair,
                    );
                }
            }
        }
    }
    if final_status == "accepted" {
        engine.clear_target_unavailable_backoff(target_key);
        engine.record_target_when_idle_post_accept_cooldown(target_key);
    } else if should_wake {
        engine.wake_dispatcher();
    }
    Ok(resolved)
}
