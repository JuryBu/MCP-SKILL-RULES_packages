//! Plan 13 Reply Overdue Monitor (`src/reply-overdue-monitor.mjs` parity).
//! Periodically scans local-origin `reply_required=true` messages accepted >= 10 min ago
//! (or marked `processing=done` >= 60 s ago without reply) and sends a deduplicated notice
//! back to the original sender conversation via CoreEngine.

use std::sync::Arc;

use chrono::{Duration, SecondsFormat, Utc};
use serde_json::json;

use crate::serve::engine::messaging::handle_send_message;
use crate::serve::engine::CoreEngine;
use crate::serve::store::ReplyRequiredQuery;

const STALL_THRESHOLD_MS: i64 = 600_000; // 10 minutes
const DONE_GRACE_MS: i64 = 60_000; // 60 seconds

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub async fn tick_reply_overdue_once(engine: &Arc<CoreEngine>) {
    let now = Utc::now();
    let now_str = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let accepted_before = (now - Duration::milliseconds(STALL_THRESHOLD_MS))
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let done_before = (now - Duration::milliseconds(DONE_GRACE_MS))
        .to_rfc3339_opts(SecondsFormat::Millis, true);

    let local_mid = engine.local_machine_id.clone();
    let now_str_q = now_str.clone();
    let accepted_before_q = accepted_before.clone();
    let done_before_q = done_before.clone();
    let candidates = engine
        .with_store(move |store| {
            let overdue = store.open_reply_overdue_store();
            let Ok(since) = overdue.ensure_enabled_since_at(&now_str_q) else {
                return Vec::new();
            };
            let mut q = ReplyRequiredQuery::since(&since);
            q.local_machine_id = Some(&local_mid);
            q.accepted_before = Some(&accepted_before_q);
            q.done_before = Some(&done_before_q);
            q.page_size = 32;
            store.list_reply_required_candidates(q).unwrap_or_default()
        })
        .await;

    for cand in candidates {
        if engine.shutdown.is_cancelled() {
            break;
        }
        let alert_kind = if cand.processing == "done" {
            "done_without_reply"
        } else {
            "unanswered_timeout"
        };
        let mid_check = cand.message_id.clone();
        let kind_check = alert_kind.to_string();
        let already = engine
            .with_store(move |store| {
                store
                    .open_reply_overdue_store()
                    .has_alerted(&mid_check, &kind_check)
                    .unwrap_or(true)
            })
            .await;
        if already {
            continue;
        }

        let overdue_caller = crate::serve::store::StoreIdentity {
            machine_id: engine.local_machine_id.clone(),
            host: "reply-overdue".to_string(),
            surface: "system".to_string(),
            conversation_id: "reply-overdue-monitor".to_string(),
        };
        let overdue_principal = crate::serve::config::PrincipalConfig {
            id: "system:reply-overdue-monitor".to_string(),
            token: String::new(),
            identity: crate::serve::config::IdentityConfig {
                machine_id: overdue_caller.machine_id.clone(),
                host: overdue_caller.host.clone(),
                surface: overdue_caller.surface.clone(),
                conversation_id: overdue_caller.conversation_id.clone(),
            },
            caller_scope: None,
            address_book_identity_bound: false,
            allowed_targets: Vec::new(),
            allowed_target_scopes: vec![crate::serve::config::ScopeConfig {
                machine_id: cand.source.machine_id.clone(),
                host: cand.source.host.clone(),
                surface: cand.source.surface.clone(),
            }],
            origin_kinds: vec!["agent_message".to_string()],
            allowed_channel_reads: Vec::new(),
            allowed_channel_downloads: Vec::new(),
            allowed_host_lists: Vec::new(),
            allowed_host_snapshots: Vec::new(),
            channel_component: None,
        };

        let alert_text = if alert_kind == "done_without_reply" {
            format!(
                "【需回信消息已标 done 但未回信提醒】\n原消息 ID：{}\n目标对话：{}/{}/{}\n对方已确认 processing=done 超过 60 秒但尚未附带 in_reply_to 回信，请核对是否漏回或改查状态。",
                cand.message_id, cand.target.machine_id, cand.target.host, cand.target.conversation_id
            )
        } else {
            format!(
                "【需回信消息超期未回应提醒】\n原消息 ID：{}\n目标对话：{}/{}/{}\n状态：processing={}，已投递超过 10 分钟仍未收到回信，建议调 communication_get_status 核查对端是否停摆。",
                cand.message_id, cand.target.machine_id, cand.target.host, cand.target.conversation_id, cand.processing
            )
        };

        let dedupe_key = format!("reply-overdue:{}:{alert_kind}", cand.message_id);
        let send_args = json!({
            "caller": overdue_caller,
            "target": cand.source,
            "origin": {
                "kind": "agent_message",
                "channel": "reply_overdue_monitor",
                "source_ref": cand.message_id,
            },
            "dedupe_key": dedupe_key,
            "delivery_policy": "next_model_boundary",
            "reply_required": false,
            "text": alert_text,
        });

        if let Ok(resp) = handle_send_message(engine, &overdue_principal, &overdue_caller, &send_args).await {
            if let Some(alert_msg_id) = resp
                .pointer("/message/message_id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
            {
                let mid_rec = cand.message_id.clone();
                let kind_rec = alert_kind.to_string();
                let ts_rec = now_iso();
                engine
                    .with_store(move |store| {
                        let _ = store.open_reply_overdue_store().record_alert(
                            &mid_rec,
                            &kind_rec,
                            &ts_rec,
                            &alert_msg_id,
                            &kind_rec,
                        );
                    })
                    .await;
            }
        }
    }
}
