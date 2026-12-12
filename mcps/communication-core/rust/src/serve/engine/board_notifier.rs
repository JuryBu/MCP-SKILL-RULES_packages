//! Local board notification dispatcher (`src/board-local-notifier.mjs` parity).
//! Delivers pending `board_notifications` rows (mentions, `event` delivery mode posts,
//! and board dissolved notices) to local member conversations via `CoreEngine`.

use std::sync::Arc;

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};

use crate::serve::engine::auth::safe_utf8_prefix;
use crate::serve::engine::messaging::handle_send_message;
use crate::serve::engine::CoreEngine;
use crate::serve::store::{
    Board, BoardCursor, BoardDeliveryMode, BoardFilterMode, BoardNotificationEnqueue,
    BoardNotificationKind, BoardNotificationPatch, BoardNotificationStatus, BoardPost, CoreStore,
    StoreIdentity,
};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Enqueue local member notifications after a new board post is persisted.
pub fn enqueue_post_notifications(
    store: &mut CoreStore,
    board: &Board,
    post: &BoardPost,
    local_machine_id: &str,
) {
    let Ok(members) = store.list_board_members(&board.board_id, true) else {
        return;
    };
    let now = now_iso();
    for member in members {
        if member.identity.machine_id != local_machine_id {
            continue;
        }
        if member.member_key == post.author_key {
            continue;
        }
        let mentioned = post.mentions.iter().any(|m| {
            m == &member.member_key
                || m == &member.identity.conversation_id
                || m == "@all"
                || m == "*"
        });
        let should_notify = match member.filter_mode {
            BoardFilterMode::Mute => mentioned,
            BoardFilterMode::Only => {
                mentioned
                    || member
                        .filter_targets
                        .iter()
                        .any(|t| t == &post.author_key || t == &post.author.conversation_id)
            }
            BoardFilterMode::All => member.delivery_mode == BoardDeliveryMode::Event || mentioned,
        };
        if !should_notify {
            continue;
        }
        let dedupe_key = format!(
            "board-post:{}:{}:{}",
            board.board_id, post.seq, member.member_key
        );
        let preview: String = post.body.chars().take(240).collect();
        let payload = json!({
            "board_id": board.board_id,
            "title": board.title,
            "seq": post.seq,
            "author": post.author,
            "mentioned": mentioned,
            "body_preview": preview,
            "files_count": post.files.len(),
        });
        let _ = store.enqueue_board_notification(BoardNotificationEnqueue {
            dedupe_key: &dedupe_key,
            board_id: &board.board_id,
            member: &member.identity,
            kind: BoardNotificationKind::EventPost,
            state_version: board.state_version,
            payload: &payload,
            now_iso: &now,
        });
    }
}

/// Drain due `board_notifications` and deliver them via local `handle_send_message`.
pub async fn tick_board_notifications_once(engine: &Arc<CoreEngine>) {
    if !engine
        .boards_config
        .as_ref()
        .is_some_and(|b| b.enabled && b.auto_notify_local_members)
    {
        return;
    }
    let now_ms = Utc::now().timestamp_millis();
    let due = engine
        .with_store(move |store| {
            store
                .list_due_board_notifications(now_ms, 32)
                .unwrap_or_default()
        })
        .await;

    for item in due {
        if engine.shutdown.is_cancelled() {
            break;
        }
        if item.member.machine_id != engine.local_machine_id {
            continue;
        }
        let target_id = StoreIdentity {
            machine_id: item.member.machine_id.clone(),
            host: item.member.host.clone(),
            surface: item.member.surface.clone(),
            conversation_id: item.member.conversation_id.clone(),
        };
        let board_caller = StoreIdentity {
            machine_id: engine.local_machine_id.clone(),
            host: "board".to_string(),
            surface: "system".to_string(),
            conversation_id: item.board_id.clone(),
        };
        let board_principal = crate::serve::config::PrincipalConfig {
            id: "system:board-notifier".to_string(),
            token: String::new(),
            identity: crate::serve::config::IdentityConfig {
                machine_id: board_caller.machine_id.clone(),
                host: board_caller.host.clone(),
                surface: board_caller.surface.clone(),
                conversation_id: board_caller.conversation_id.clone(),
            },
            caller_scope: None,
            address_book_identity_bound: false,
            allowed_targets: Vec::new(),
            allowed_target_scopes: vec![crate::serve::config::ScopeConfig {
                machine_id: target_id.machine_id.clone(),
                host: target_id.host.clone(),
                surface: target_id.surface.clone(),
            }],
            origin_kinds: vec!["agent_message".to_string()],
            allowed_channel_reads: Vec::new(),
            allowed_channel_downloads: Vec::new(),
            allowed_host_lists: Vec::new(),
            allowed_host_snapshots: Vec::new(),
            channel_component: None,
        };

        let title = item
            .payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(&item.board_id);
        let text = match item.kind {
            BoardNotificationKind::Dissolved => format!(
                "【交流板归档通知】「{}」（{}）已被解散归档。",
                title, item.board_id
            ),
            _ => {
                let seq = item.payload.get("seq").and_then(Value::as_i64).unwrap_or(0);
                let preview = item
                    .payload
                    .get("body_preview")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                format!(
                    "【交流板新帖通知】「{}」（{}）#{}\n{}\n查阅请调：communication_board(action=\"read\", board={{\"board_id\":\"{}\"}}, after_seq={})",
                    title,
                    item.board_id,
                    seq,
                    preview,
                    item.board_id,
                    seq.saturating_sub(1)
                )
            }
        };

        let send_args = json!({
            "caller": board_caller,
            "target": target_id,
            "origin": {
                "kind": "agent_message",
                "channel": "board_notification",
                "source_ref": item.board_id,
            },
            "dedupe_key": format!("bn-{}", safe_utf8_prefix(&item.dedupe_key, 96)),
            "delivery_policy": "next_model_boundary",
            "reply_required": false,
            "text": text,
        });

        let now = now_iso();
        match handle_send_message(engine, &board_principal, &board_caller, &send_args).await {
            Ok(_) => {
                let dedupe_k = item.dedupe_key.clone();
                let board_id = item.board_id.clone();
                let member = item.member.clone();
                let seq_opt = item.payload.get("seq").and_then(Value::as_i64);
                engine
                    .with_store(move |store| {
                        let _ = store.patch_board_notification_status(
                            &dedupe_k,
                            BoardNotificationPatch {
                                expected_status: BoardNotificationStatus::Pending,
                                status: BoardNotificationStatus::Sent,
                                retry_count: None,
                                next_retry_at: None,
                                now_iso: &now,
                            },
                        );
                        if let Some(seq) = seq_opt {
                            let _ = store.advance_board_member_cursor(
                                &board_id,
                                &member,
                                BoardCursor::Notified,
                                seq,
                            );
                        }
                    })
                    .await;
            }
            Err(_) => {
                let next_retry = item.retry_count + 1;
                let backoff_ms = (15_000_i64 << next_retry.min(6)).min(1_800_000);
                let dedupe_k = item.dedupe_key.clone();
                engine
                    .with_store(move |store| {
                        let _ = store.patch_board_notification_status(
                            &dedupe_k,
                            BoardNotificationPatch {
                                expected_status: BoardNotificationStatus::Pending,
                                status: if next_retry >= 10 {
                                    BoardNotificationStatus::Failed
                                } else {
                                    BoardNotificationStatus::Pending
                                },
                                retry_count: Some(next_retry),
                                next_retry_at: Some(now_ms + backoff_ms),
                                now_iso: &now,
                            },
                        );
                    })
                    .await;
            }
        }
    }
}
