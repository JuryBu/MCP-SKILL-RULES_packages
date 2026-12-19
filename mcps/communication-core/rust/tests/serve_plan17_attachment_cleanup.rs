//! Plan 17 regression suite: `cleanup_after_accepted` post-accepted temporary attachment cleanup
//! across single/batch remote relay sends, cross-restart persistence, active/unknown peer
//! reference guards, post-send tamper protection, safety blocks, idempotent replay, and
//! CatLink late reconciliation.

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use std::time::Duration;

use comm_core::serve::config::{ScopeConfig, ServiceConfig};
use comm_core::serve::engine::attachment_cleanup::{
    reconcile_pending_accepted_cleanups_batch_blocking,
    reconcile_pending_accepted_cleanups_blocking,
};
use comm_core::serve::engine::auth::open_validated_regular_file;
use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
use comm_core::serve::engine::messaging::{
    dispatch_pending_once, handle_ack_processing, handle_get_message, handle_send_message,
    reconcile_unknown_catlink_deliveries_once,
};
use comm_core::serve::engine::{CoreEngine, RelayBridge, RelayPeerInboundPolicy};
use comm_core::serve::relay::{
    RelayInboundAttachment, RelayInboundEvent, RelaySendRequest, RelaySendResult,
};
use comm_core::serve::store::{CoreStore, StoreIdentity};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

fn make_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("comm-core-plan17-clean-{tag}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct MockRelayBridge {
    sent: Mutex<Vec<RelaySendRequest>>,
}

impl MockRelayBridge {
    fn new() -> Self {
        Self {
            sent: Mutex::new(Vec::new()),
        }
    }

    fn take_sent(&self) -> Vec<RelaySendRequest> {
        std::mem::take(&mut *self.sent.lock().unwrap())
    }
}

impl RelayBridge for MockRelayBridge {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, comm_core::serve::engine::errors::EngineError>>
    {
        self.sent.lock().unwrap().push(req);
        let rid = format!("crly_{}", Uuid::new_v4().simple());
        Box::pin(async move {
            Ok(RelaySendResult {
                relay_id: rid,
                transport_mode: "cloud".to_string(),
                node_id: Some("mock-cloud-1".to_string()),
                bundle_id: None,
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async move { Ok(json!({})) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async move { Ok(json!({})) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async move { Ok(json!({})) })
    }
}

fn build_test_engine(state_dir: PathBuf, catlink_base_url: Option<&str>) -> Arc<CoreEngine> {
    let mut cfg_val = json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-plan17-test",
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "*"
            },
            "caller_scope": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop"
            },
            "allowed_targets": ["owner-private-chat"],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "conversation_routes": [
            {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "adapter_id": "antigravity-ls",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            },
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "adapter_id": "core-remote-relay",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ],
        "targets": []
    });
    if let Some(url) = catlink_base_url {
        cfg_val["adapters"] = json!([{
            "id": "napcat-owner-private",
            "kind": "napcat_owner",
            "base_url": "http://127.0.0.1:1/napcat/mcp",
            "route_key": "owner-private",
            "allowed_attachment_roots": []
        }]);
        cfg_val["targets"] = json!([{
            "binding_id": "owner-private-chat",
            "binding_generation": 1,
            "machine_id": "development",
            "host": "qq",
            "surface": "private",
            "conversation_id": "owner-private",
            "adapter_id": "napcat-owner-private",
            "capabilities": { "next_model_boundary": true, "when_idle": false },
            "evidence": "plan17_test"
        }]);
        cfg_val["catlink_outbound"] = json!({
            "base_url": url,
            "bearer_token": "tok-plan17-catlink-valid-bearer-token-32chars",
            "timeout_ms": 2000,
            "routes": [{ "binding_id": "owner-private-chat", "mode": "catlink_primary" }],
            "allowed_attachment_roots": []
        });
    }
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    CoreEngine::build(store, cfg, state_dir, None).unwrap()
}

fn make_delivery_ack_event(origin_message_id: &str, delivery_status: &str) -> RelayInboundEvent {
    RelayInboundEvent {
        seq: 1,
        relay_id: format!("crly_ack_{}", Uuid::new_v4().simple()),
        from_machine: "training".to_string(),
        op: "delivery_ack".to_string(),
        frame: json!({
            "meta": {
                "ok": true,
                "origin_message_id": origin_message_id,
                "delivery_status": delivery_status,
            }
        }),
        attachments: Vec::new(),
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T07:35:00.000Z".to_string(),
    }
}

fn dev_caller() -> StoreIdentity {
    StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    }
}

#[test]
fn facade_contract_exposes_cleanup_after_accepted_in_single_and_multi_schemas() {
    let contract: Value =
        serde_json::from_str(comm_core::facade::FACADE_CONTRACT_JSON).expect("parse contract");
    let send_tool = contract["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "communication_send_message")
        .expect("send tool");
    for key in ["definition", "multi_recipient_definition"] {
        let prop = &send_tool[key]["inputSchema"]["properties"]["cleanup_after_accepted"];
        assert_eq!(prop["type"].as_str(), Some("boolean"), "missing in {key}");
        assert_eq!(prop["default"], json!(false), "default missing in {key}");
    }
    let status_tool = contract["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "communication_get_status")
        .expect("status tool");
    assert!(status_tool["definition"]["description"]
        .as_str()
        .unwrap()
        .contains("waiting_interaction"));
    let get_msg_tool = contract["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "communication_get_message")
        .expect("get_message tool");
    assert!(get_msg_tool["definition"]["description"]
        .as_str()
        .unwrap()
        .contains("attachment_cleanup_result"));
}

#[tokio::test]
async fn cross_machine_single_send_cleans_only_after_accepted_and_sanitizes_receipt() {
    let dir = make_temp_dir("single");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let tmp_pkg = dir.join("lean4-src.tar.gz");
    fs::write(&tmp_pkg, b"lean4-temp-archive-bytes-001").unwrap();
    let keep_pkg = dir.join("keep-src.tar.gz");
    fs::write(&keep_pkg, b"keep-by-default-bytes-002").unwrap();
    let rej_pkg = dir.join("rejected-src.tar.gz");
    fs::write(&rej_pkg, b"keep-when-rejected-bytes-003").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    // 1) cleanup_after_accepted = true
    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-single-cleanup-ok",
            "text": "send temp archive",
            "attachment_refs": [tmp_pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    // Receipt must not leak internal handle identity fields
    assert_eq!(res["message"]["attachment_cleanup"]["enabled"], json!(true));
    assert_eq!(res["message"]["attachment_cleanup"]["file_count"], json!(1));
    assert!(res["message"]["attachment_cleanup"].get("files").is_none());

    // Dispatch sends to relay and holds in `unknown (awaiting_remote_delivery_ack)`:
    // source file MUST still exist before remote `delivery_ack: accepted`!
    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.take_sent().len(), 1);
    assert!(tmp_pkg.exists(), "must not delete before remote accepted");

    // Remote returns `delivery_ack: accepted` -> file MUST now be deleted!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;
    assert!(
        !tmp_pkg.exists(),
        "temp file must be deleted after accepted"
    );

    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(got["message"]["delivery_status"], json!("accepted"));
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["status"],
        json!("completed")
    );
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["deleted_count"],
        json!(1)
    );
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["file_name"],
        json!("lean4-src.tar.gz")
    );
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );
    assert!(got["message"]["attachment_cleanup"].get("files").is_none());

    // Idempotent replay AFTER file is already deleted MUST return `duplicate: true`!
    let replay = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-single-cleanup-ok",
            "text": "send temp archive",
            "attachment_refs": [tmp_pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    assert_eq!(replay["duplicate"], json!(true));
    assert_eq!(replay["message"]["message_id"], json!(mid));

    // Same dedupe_key with flipped cleanup_after_accepted=false MUST conflict
    let conflict = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-single-cleanup-ok",
            "text": "send temp archive",
            "attachment_refs": [tmp_pkg.to_str().unwrap()],
            "cleanup_after_accepted": false
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(conflict.code, "dedupe_conflict");

    // 2) Default cleanup_after_accepted (omitted / false) MUST preserve file
    let res_keep = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-single-keep-default",
            "text": "keep archive",
            "attachment_refs": [keep_pkg.to_str().unwrap()]
        }),
    )
    .await
    .unwrap();
    let keep_mid = res_keep["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&keep_mid, "accepted")).await;
    assert!(keep_pkg.exists(), "default false must preserve source file");

    // 3) Rejected delivery with cleanup_after_accepted=true MUST preserve file
    let res_rej = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-single-rejected",
            "text": "rejected archive",
            "attachment_refs": [rej_pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let rej_mid = res_rej["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    ingest_relay_inbound_event(
        &engine,
        make_delivery_ack_event(&rej_mid, "failed_before_send"),
    )
    .await;
    assert!(
        rej_pkg.exists(),
        "failed_before_send must preserve source file"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn multi_recipient_waits_for_all_accepted_before_deleting() {
    let dir = make_temp_dir("batch");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("batch-shared.tar.gz");
    fs::write(&pkg, b"multi-recipient-payload").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "targets": [
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "22222222-2222-4222-8222-222222222222"
                },
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "33333333-3333-4333-8333-333333333333"
                }
            ],
            "dedupe_key": "plan17-batch-two-remote",
            "text": "batch send",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let recipients = res["recipients"].as_array().unwrap();
    assert_eq!(recipients.len(), 2);
    let m1 = recipients[0]["message_id"].as_str().unwrap().to_string();
    let m2 = recipients[1]["message_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.take_sent().len(), 2);
    assert!(pkg.exists());

    // First recipient accepted -> second still unknown -> MUST NOT delete!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m1, "accepted")).await;
    assert!(pkg.exists(), "must wait until ALL recipients are accepted");

    // Second recipient accepted -> NOW delete & record on BOTH messages!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m2, "accepted")).await;
    assert!(
        !pkg.exists(),
        "must delete once all recipients are accepted"
    );

    for mid in [&m1, &m2] {
        let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
            .await
            .unwrap();
        assert_eq!(
            got["message"]["attachment_cleanup_result"]["files"][0]["status"],
            json!("deleted")
        );
    }

    // Batch idempotent replay AFTER file deleted MUST return duplicate: true
    let replay = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "targets": [
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "22222222-2222-4222-8222-222222222222"
                },
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "33333333-3333-4333-8333-333333333333"
                }
            ],
            "dedupe_key": "plan17-batch-two-remote",
            "text": "batch send",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    assert_eq!(replay["duplicate"], json!(true));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn active_unknown_peer_reference_blocks_premature_deletion_then_last_sender_cleans() {
    let dir = make_temp_dir("shared-ref");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let shared = dir.join("shared-artifact.bin");
    fs::write(&shared, b"shared-between-two-independent-sends").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-shared-m1",
            "text": "first send",
            "attachment_refs": [shared.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let r2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan17-shared-m2",
            "text": "second send",
            "attachment_refs": [shared.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let m1 = r1["message"]["message_id"].as_str().unwrap().to_string();
    let m2 = r2["message"]["message_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.take_sent().len(), 2);

    // M1 accepted while M2 is still `unknown` -> MUST skip deletion!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m1, "accepted")).await;
    assert!(shared.exists(), "must not delete while M2 is still unknown");
    let got1 = handle_get_message(&engine, &caller, &json!({ "message_id": m1 }))
        .await
        .unwrap();
    assert_eq!(
        got1["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("skipped_referenced")
    );

    // M2 now accepted -> no other active reference -> M2 deletes cleanly!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m2, "accepted")).await;
    assert!(!shared.exists(), "last active sender must clean up file");
    let got2 = handle_get_message(&engine, &caller, &json!({ "message_id": m2 }))
        .await
        .unwrap();
    assert_eq!(
        got2["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn modified_file_after_send_is_skipped_not_deleted() {
    let dir = make_temp_dir("tamper");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("mutable.txt");
    fs::write(&pkg, b"version-1-bytes!").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-modified-guard",
            "text": "send mutable",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    // Overwrite file with SAME length but different bytes before delivery_ack arrives!
    fs::write(&pkg, b"version-2-bytes!").unwrap();

    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;
    assert!(pkg.exists(), "modified file must NEVER be deleted");
    assert_eq!(fs::read(&pkg).unwrap(), b"version-2-bytes!");
    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("skipped_modified")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn safety_blocks_local_model_target_sensitive_private_and_hardlink() {
    let dir = make_temp_dir("safety");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir.clone(), None);

    let normal = dir.join("normal.txt");
    fs::write(&normal, b"normal-content").unwrap();
    let env_file = dir.join(".env");
    fs::write(&env_file, b"TOKEN=secret").unwrap();
    let internal_file = state_dir.join("internal-note.txt");
    fs::write(&internal_file, b"core-state-internal").unwrap();
    let link_base = dir.join("hardlink-base.txt");
    let link_alias = dir.join("hardlink-alias.txt");
    fs::write(&link_base, b"hardlink-target").unwrap();
    let hardlink_created = fs::hard_link(&link_base, &link_alias).is_ok();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    // 1) Local model target MUST reject cleanup_after_accepted=true
    let local_err = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "44444444-4444-4444-8444-444444444444"
            },
            "dedupe_key": "plan17-local-deny",
            "text": "local send",
            "attachment_refs": [normal.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(local_err.code, "invalid_input");
    assert!(normal.exists());

    // 2) Sensitive `.env` MUST reject with forbidden
    let sens_err = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-sens-deny",
            "text": "env send",
            "attachment_refs": [env_file.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(sens_err.code, "forbidden");
    assert!(env_file.exists());

    // 3) Core internal `state_dir` file MUST reject with forbidden
    let priv_err = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-priv-deny",
            "text": "state dir send",
            "attachment_refs": [internal_file.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(priv_err.code, "forbidden");
    assert!(internal_file.exists());

    // 4) Hard-link alias MUST reject with forbidden
    if hardlink_created {
        let hl_err = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "caller": caller,
                "target": {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "22222222-2222-4222-8222-222222222222"
                },
                "dedupe_key": "plan17-hl-deny",
                "text": "hardlink send",
                "attachment_refs": [link_alias.to_str().unwrap()],
                "cleanup_after_accepted": true
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(hl_err.code, "forbidden");
        assert!(link_base.exists());
        assert!(link_alias.exists());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cleanup_persists_across_engine_restart_for_late_delivery_ack() {
    let dir = make_temp_dir("restart");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    let pkg = dir.join("survives-restart.tar.gz");
    fs::write(&pkg, b"persisted-across-restart-bytes").unwrap();
    let caller = dev_caller();

    let mid = {
        let engine1 = build_test_engine(state_dir.clone(), None);
        let bridge1 = Arc::new(MockRelayBridge::new());
        engine1.attach_relay_bridge(bridge1);
        let principal = engine1.config.principals[0].clone();

        let res = handle_send_message(
            &engine1,
            &principal,
            &caller,
            &json!({
                "caller": caller,
                "target": {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "22222222-2222-4222-8222-222222222222"
                },
                "dedupe_key": "plan17-restart-persist",
                "text": "restart send",
                "attachment_refs": [pkg.to_str().unwrap()],
                "cleanup_after_accepted": true
            }),
        )
        .await
        .unwrap();
        dispatch_pending_once(&engine1).await;
        assert!(pkg.exists());
        res["message"]["message_id"].as_str().unwrap().to_string()
    };

    // Fresh engine instance reopens same SQLite state_dir and receives late delivery_ack
    let engine2 = build_test_engine(state_dir, None);
    ingest_relay_inbound_event(&engine2, make_delivery_ack_event(&mid, "accepted")).await;
    assert!(
        !pkg.exists(),
        "restarted engine must still clean up temp file"
    );

    let got = handle_get_message(&engine2, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn catlink_late_reconciliation_triggers_cleanup_only_after_confirmed_accepted() {
    let dir = make_temp_dir("catlink");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // Local mock CatLink bridge:
    // - POST /internal/owner-outbound closes connection immediately (simulating empty-body/unknown)
    // - GET /internal/owner-outbound/{delivery_id} returns 200 accepted receipt
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let engine = build_test_engine(state_dir, Some(&base_url));
    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let shot = dir.join("temp-shot.png");
    fs::write(&shot, b"fake-png-bytes-for-catlink-reconcile").unwrap();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan17-catlink-reconcile",
            "text": "catlink shot",
            "attachment_refs": [shot.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    let mid_srv = mid.clone();
    let did_srv = did.clone();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            if req.starts_with("POST ") {
                // Simulate unconfirmed empty response -> `unknown`
                drop(sock);
            } else if req.starts_with("GET ") {
                let body = json!({
                    "status": "accepted",
                    "route_key": "owner-private",
                    "message_id": mid_srv,
                    "delivery_id": did_srv,
                    "receipt_id": "rcpt_plan17_reconciled",
                    "persisted_at": "2026-12-19T07:30:00.000Z"
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        }
    });

    // First dispatch hits empty body -> unknown -> file MUST remain intact!
    dispatch_pending_once(&engine).await;
    assert!(shot.exists(), "unknown catlink delivery must keep file");

    // Reconcile confirms accepted -> file MUST now be deleted!
    let promoted = reconcile_unknown_catlink_deliveries_once(&engine).await;
    assert_eq!(promoted, 1);
    assert!(
        !shot.exists(),
        "reconciled accepted catlink must delete file"
    );

    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(got["message"]["delivery_status"], json!("accepted"));
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = server.await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn catlink_immediate_accepted_triggers_cleanup_directly() {
    let dir = make_temp_dir("catlink-imm");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let engine = build_test_engine(state_dir, Some(&base_url));
    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let shot = dir.join("instant-shot.png");
    fs::write(&shot, b"instant-catlink-accepted-bytes").unwrap();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan17-catlink-instant",
            "text": "instant shot",
            "attachment_refs": [shot.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    let mid_srv = mid.clone();
    let did_srv = did.clone();
    let server = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = vec![0u8; 8192];
            let _ = sock.read(&mut buf).await;
            let body = json!({
                "status": "accepted",
                "route_key": "owner-private",
                "message_id": mid_srv,
                "delivery_id": did_srv,
                "receipt_id": "rcpt_plan17_instant",
                "persisted_at": "2026-12-19T07:31:00.000Z"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    dispatch_pending_once(&engine).await;
    assert!(
        !shot.exists(),
        "immediate accepted catlink must delete file"
    );
    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(got["message"]["delivery_status"], json!("accepted"));
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = server.await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn dispatching_peer_reference_blocks_premature_deletion() {
    let dir = make_temp_dir("dispatching-ref");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let shared = dir.join("in-flight-dispatching.tar.gz");
    fs::write(&shared, b"shared-with-dispatching-peer").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    // Message 1: cleanup_after_accepted = true -> dispatch -> unknown
    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-disp-m1",
            "text": "first send",
            "attachment_refs": [shared.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let m1 = r1["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.take_sent().len(), 1);

    // Message 2: references the SAME file and is actively claimed in `dispatching` state!
    let r2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan17-disp-m2",
            "text": "second send actively dispatching",
            "attachment_refs": [shared.to_str().unwrap()]
        }),
    )
    .await
    .unwrap();
    let d2 = r2["delivery"]["delivery_id"].as_str().unwrap().to_string();
    {
        let mut store = engine.lock_store();
        let claimed = store
            .claim_prepared_delivery_for_dispatch(
                &d2,
                0,
                &json!({
                    "status": "dispatching",
                    "attempt_count": 1,
                    "updated_at": "2026-12-19T07:33:00.000Z"
                }),
                false,
            )
            .unwrap();
        assert!(matches!(
            claimed,
            comm_core::serve::store::ClaimDeliveryOutcome::Claimed(_)
        ));
    }

    // M1 receives `delivery_ack: accepted` while M2 is in `dispatching` -> MUST NOT delete!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m1, "accepted")).await;
    assert!(
        shared.exists(),
        "must NEVER delete attachment while a peer delivery is actively in `dispatching`"
    );
    let got1 = handle_get_message(&engine, &caller, &json!({ "message_id": m1 }))
        .await
        .unwrap();
    assert_eq!(
        got1["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("skipped_referenced")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn concurrent_open_validated_reader_blocks_delete_safely_without_sharing_error() {
    let dir = make_temp_dir("concurrent-reader");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("shared-reader.tar.gz");
    fs::write(&pkg, b"payload-held-by-concurrent-reader").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-concurrent-reader",
            "text": "send while another reader opens",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    // Hold a genuine `open_validated_regular_file` share-read handle (exact mode used by concurrent
    // senders / packers) while `delivery_ack: accepted` runs cleanup.
    let held_reader =
        open_validated_regular_file(pkg.to_str().unwrap(), &[], &[], 1024 * 1024, false).unwrap();

    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;

    // Concurrent reader MUST still be able to open another share-read handle cleanly, and on
    // Windows the exclusive delete open MUST degrade safely to `skipped_in_use` leaving file intact.
    let second_reader =
        open_validated_regular_file(pkg.to_str().unwrap(), &[], &[], 1024 * 1024, false);
    #[cfg(windows)]
    {
        assert!(
            second_reader.is_ok(),
            "cleanup must not break concurrent share-read openers"
        );
        assert!(pkg.exists(), "in-use file must remain intact on Windows");
        let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
            .await
            .unwrap();
        assert_eq!(
            got["message"]["attachment_cleanup_result"]["files"][0]["status"],
            json!("skipped_in_use")
        );
    }
    drop(second_reader);
    drop(held_reader);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn expired_zombie_unknown_and_plain_text_unknowns_never_block_cleanup() {
    let dir = make_temp_dir("zombie-unknowns");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("fixed-path-bundle.tar.gz");
    fs::write(&pkg, b"reused-filename-payload-bytes").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();
    let source_key = comm_core::serve::store::identity_key(&caller).unwrap();
    let target_key = comm_core::serve::store::identity_key(&StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    })
    .unwrap();

    // Seed:
    // 1) An expired `unknown` referencing the SAME file path (`expires_at` in the past)
    // 2) An ancient (>48h) `unknown` with `expires_at: null` referencing the SAME file path
    // 3) 550 plain-text `unknown` rows (exceeds the old 512 global scan cap!)
    {
        let mut store = engine.lock_store();
        let insert_unknown = |store: &mut CoreStore,
                              idx: usize,
                              atts: Value,
                              created_at: &str,
                              expires_at: Value| {
            let mid = format!("zombie-msg-{idx}");
            let did = format!("zombie-del-{idx}");
            let msg = json!({
                "message_id": mid,
                "source_key": source_key,
                "target_key": target_key,
                "dedupe_key": format!("zombie-dk-{idx}"),
                "payload_hash": format!("{:064x}", idx + 1),
                "created_at": created_at,
                "delivery_status": "unknown",
                "envelope": {
                    "text": "historic",
                    "attachment_refs": atts,
                    "expires_at": expires_at,
                }
            });
            let del = json!({
                "delivery_id": did,
                "message_id": mid,
                "target_key": target_key,
                "status": "unknown",
                "attempt_count": 1,
                "created_at": created_at,
                "updated_at": created_at,
            });
            store.stage_message(&msg, &del).unwrap();
        };

        insert_unknown(
            &mut store,
            0,
            json!([pkg.to_str().unwrap()]),
            "2026-12-18T00:00:00.000Z",
            json!("2026-12-18T01:00:00.000Z"),
        );
        insert_unknown(
            &mut store,
            1,
            json!([pkg.to_str().unwrap()]),
            "2026-12-10T00:00:00.000Z",
            Value::Null,
        );
        for i in 2..552 {
            insert_unknown(
                &mut store,
                i,
                json!([]),
                "2026-12-19T06:00:00.000Z",
                json!("2026-12-20T06:00:00.000Z"),
            );
        }
    }

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-past-zombies",
            "text": "fresh send of reused filename",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;

    assert!(
        !pkg.exists(),
        "expired zombie unknowns & plain-text unknowns must NEVER block cleanup"
    );
    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn same_length_same_mtime_content_tamper_is_caught_by_sha256() {
    let dir = make_temp_dir("same-mtime-tamper");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("stealth-tamper.bin");
    fs::write(&pkg, b"aaaa-original-16").unwrap();
    let orig_mtime = fs::metadata(&pkg).unwrap().modified().unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-same-mtime-tamper",
            "text": "send stealth tamper test",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    // Overwrite in-place (preserving inode & size) AND restore exact original `last_write_time`
    // so only SHA-256 content verification can detect the tampering!
    {
        use std::io::Write;
        let mut f = fs::OpenOptions::new().write(true).open(&pkg).unwrap();
        f.write_all(b"bbbb-tampered-16").unwrap();
        f.flush().unwrap();
        f.set_modified(orig_mtime).unwrap();
    }

    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;
    assert!(pkg.exists(), "SHA-256 mismatch must prevent deletion");
    assert_eq!(fs::read(&pkg).unwrap(), b"bbbb-tampered-16");
    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("skipped_modified")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn post_send_deleted_reports_already_gone_and_new_hardlink_reports_skipped_unsafe() {
    let dir = make_temp_dir("gone-and-hardlink");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let gone_file = dir.join("gone-early.txt");
    fs::write(&gone_file, b"will-be-removed-before-ack").unwrap();
    let linked_file = dir.join("linked-after.txt");
    fs::write(&linked_file, b"will-get-hardlink-before-ack").unwrap();
    let linked_alias = dir.join("linked-after-alias.txt");

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-gone-and-hl",
            "text": "two attachments edge cases",
            "attachment_refs": [gone_file.to_str().unwrap(), linked_file.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    fs::remove_file(&gone_file).unwrap();
    let hl_ok = fs::hard_link(&linked_file, &linked_alias).is_ok();

    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;
    let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
        .await
        .unwrap();
    let files = got["message"]["attachment_cleanup_result"]["files"]
        .as_array()
        .unwrap();
    assert_eq!(files[0]["status"], json!("already_gone"));
    assert_eq!(
        got["message"]["attachment_cleanup_result"]["already_gone_count"],
        json!(1)
    );
    if hl_ok {
        assert_eq!(files[1]["status"], json!("skipped_unsafe"));
        assert!(
            linked_file.exists(),
            "newly hardlinked file must not be deleted"
        );
        assert!(linked_alias.exists());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn processing_ack_promotion_and_startup_reconciliation_clean_up_accepted_attachments() {
    let dir = make_temp_dir("proc-ack-and-reconcile");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir.clone(), None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg1 = dir.join("promoted-by-processing-ack.bin");
    fs::write(&pkg1, b"processing-ack-promotion-bytes").unwrap();
    let pkg2 = dir.join("interrupted-before-cleanup.bin");
    fs::write(&pkg2, b"crash-recovery-reconcile-bytes").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-proc-ack-clean",
            "text": "processing ack test",
            "attachment_refs": [pkg1.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let r2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan17-crash-reconcile-clean",
            "text": "crash reconcile test",
            "attachment_refs": [pkg2.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let m1 = r1["message"]["message_id"].as_str().unwrap().to_string();
    let m2 = r2["message"]["message_id"].as_str().unwrap().to_string();
    let d2 = r2["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    assert!(pkg1.exists());
    assert!(pkg2.exists());

    // 1) Remote `processing_ack` promotes `unknown` -> `accepted` and triggers cleanup!
    let proc_ack = RelayInboundEvent {
        seq: 2,
        relay_id: format!("crly_pack_{}", Uuid::new_v4().simple()),
        from_machine: "training".to_string(),
        op: "processing_ack".to_string(),
        frame: json!({
            "meta": {
                "origin_message_id": m1,
                "processing": "processing",
                "ack_seq": 1,
            }
        }),
        attachments: Vec::new(),
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T07:36:00.000Z".to_string(),
    };
    ingest_relay_inbound_event(&engine, proc_ack).await;
    assert!(
        !pkg1.exists(),
        "processing_ack promotion to accepted must clean up attachment"
    );

    // 2) Simulate crash right after committing `accepted` on m2 before cleanup ran
    {
        let mut store = engine.lock_store();
        let prev_attempt = store.get_delivery(&d2).unwrap().unwrap()["attempt_count"]
            .as_i64()
            .unwrap();
        store
            .commit_delivery_transition(
                &d2,
                "unknown",
                prev_attempt,
                &json!({
                    "status": "accepted",
                    "updated_at": "2026-12-19T07:37:00.000Z",
                    "error": null
                }),
                Some("accepted"),
            )
            .unwrap()
            .unwrap();
    }
    drop(engine);

    // Restarted engine runs startup reconciliation and cleans up the orphaned accepted file!
    let engine2 = build_test_engine(state_dir, None);
    let reconciled = reconcile_pending_accepted_cleanups_blocking(&engine2);
    assert_eq!(reconciled, 1);
    assert!(
        !pkg2.exists(),
        "startup reconciliation must delete orphaned accepted attachment"
    );
    let got2 = handle_get_message(&engine2, &caller, &json!({ "message_id": m2 }))
        .await
        .unwrap();
    assert_eq!(
        got2["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("deleted")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch_partial_failure_retry_preserves_deterministic_group_ids_and_cleans() {
    let dir = make_temp_dir("batch-partial-retry");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir.clone(), None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("partial-retry.tar.gz");
    fs::write(&pkg, b"deterministic-batch-group-payload").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();
    let batch_args = json!({
        "caller": caller,
        "targets": [
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            }
        ],
        "dedupe_key": "plan17-partial-retry-dk",
        "text": "retryable batch",
        "attachment_refs": [pkg.to_str().unwrap()],
        "cleanup_after_accepted": true
    });

    // Inject a one-shot SQLite trigger that aborts the 2nd recipient insert on the first attempt!
    let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER abort_second_recipient BEFORE INSERT ON messages
         WHEN (SELECT COUNT(*) FROM messages) >= 1
         BEGIN SELECT RAISE(ABORT, 'simulated_mid_batch_failure'); END;",
    )
    .unwrap();

    let first_attempt = handle_send_message(&engine, &principal, &caller, &batch_args).await;
    assert!(
        first_attempt.is_err(),
        "first attempt must fail mid-batch after recipient 1"
    );
    conn.execute_batch("DROP TRIGGER abort_second_recipient")
        .unwrap();
    drop(conn);

    // Retry with the exact same dedupe_key: recipient 1 deduplicates and recipient 2 stages with
    // IDENTICAL deterministic `group_id` & `group_message_ids`!
    let retried = handle_send_message(&engine, &principal, &caller, &batch_args)
        .await
        .unwrap();
    let recipients = retried["recipients"].as_array().unwrap();
    assert_eq!(recipients.len(), 2);
    assert_eq!(recipients[0]["duplicate"], json!(true));
    assert_eq!(recipients[1]["duplicate"], json!(false));
    let m1 = recipients[0]["message_id"].as_str().unwrap().to_string();
    let m2 = recipients[1]["message_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m1, "accepted")).await;
    assert!(pkg.exists(), "must wait for second recipient");
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m2, "accepted")).await;
    assert!(
        !pkg.exists(),
        "retried partial batch must share identical group_message_ids and clean up"
    );

    for mid in [&m1, &m2] {
        let got = handle_get_message(&engine, &caller, &json!({ "message_id": mid }))
            .await
            .unwrap();
        assert_eq!(
            got["message"]["attachment_cleanup_result"]["files"][0]["status"],
            json!("deleted")
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn policy_validation_auto_dedupe_and_sanitization_edges() {
    let dir = make_temp_dir("policy-edges");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // Engine with direct OneBot QQ adapter (unsupported attachments) + remote QQ route
    let cfg_val = json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [{
            "id": "onebot-direct",
            "kind": "napcat_owner",
            "base_url": "http://127.0.0.1:3010"
        }],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-plan17-edges",
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "*"
            },
            "caller_scope": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop"
            },
            "allowed_targets": ["onebot-qq-target"],
            "allowed_target_scopes": [
                { "machine_id": "training", "host": "antigravity", "surface": "desktop" },
                { "machine_id": "training", "host": "qq", "surface": "private" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "conversation_routes": [
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "adapter_id": "core-remote-relay",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            },
            {
                "machine_id": "training",
                "host": "qq",
                "surface": "private",
                "adapter_id": "core-remote-relay",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "targets": [{
            "binding_id": "onebot-qq-target",
            "binding_generation": 1,
            "machine_id": "development",
            "host": "qq",
            "surface": "private",
            "conversation_id": "owner-private",
            "adapter_id": "onebot-direct",
            "capabilities": { "next_model_boundary": true, "when_idle": false },
            "evidence": "plan17_test"
        }]
    });
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let mut five_files = Vec::new();
    for i in 0..5 {
        let p = dir.join(format!("att-{i}.txt"));
        fs::write(&p, format!("file-bytes-{i}")).unwrap();
        five_files.push(p.to_str().unwrap().to_string());
    }

    // 1) Direct OneBot adapter does NOT support attachments -> must reject cleanup_after_accepted
    let ob_err = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": { "binding_id": "onebot-qq-target" },
            "dedupe_key": "plan17-onebot-deny",
            "text": "onebot attach",
            "attachment_refs": [five_files[0]],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(ob_err.code, "invalid_input");

    // 2) Remote QQ target uses remote relay policy (allows 5 attachments, not local QQ 4-cap!)
    let remote_qq_ok = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "qq",
                "surface": "private",
                "conversation_id": "owner-private"
            },
            "dedupe_key": "plan17-remote-qq-5-atts",
            "text": "remote qq five files",
            "attachment_refs": five_files,
            "cleanup_after_accepted": true,
            "verbose_receipt": true
        }),
    )
    .await
    .unwrap();
    // verbose_receipt=true MUST still sanitize internal `attachment_cleanup.files`!
    assert_eq!(
        remote_qq_ok["message"]["attachment_cleanup"],
        json!({ "enabled": true, "file_count": 5 })
    );

    // 3) Auto dedupe key differentiates `cleanup_after_accepted=false` vs `true` in same minute
    let auto_false = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "text": "same text auto dedupe",
            "attachment_refs": [five_files[0]],
            "cleanup_after_accepted": false
        }),
    )
    .await
    .unwrap();
    let auto_true = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "text": "same text auto dedupe",
            "attachment_refs": [five_files[0]],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    assert_ne!(
        auto_false["message"]["message_id"],
        auto_true["message"]["message_id"]
    );

    // 4) `handle_ack_processing` also sanitizes internal `attachment_cleanup.files`
    let mid_ack = auto_true["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let did_ack = auto_true["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let mut store = engine.lock_store();
        store
            .commit_delivery_transition(
                &did_ack,
                "prepared",
                0,
                &json!({ "status": "accepted", "updated_at": "2026-12-19T07:40:00.000Z" }),
                Some("accepted"),
            )
            .unwrap()
            .unwrap();
    }
    let recipient = StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };
    let acked = handle_ack_processing(
        &engine,
        &recipient,
        &json!({
            "message_id": mid_ack,
            "processing": "done"
        }),
    )
    .await
    .unwrap();
    assert!(acked["message"]["attachment_cleanup"]
        .get("files")
        .is_none());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch_partial_failure_mixed_version_retry_rejected_and_group_mismatch_preserves_source() {
    let dir = make_temp_dir("mixed-version-batch");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir.clone(), None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("versioned-batch.tar.gz");
    fs::write(&pkg, b"version-1-original-payload").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();
    let batch_args = json!({
        "caller": caller,
        "targets": [
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            }
        ],
        "dedupe_key": "plan17-mixed-ver-batch",
        "text": "versioned batch",
        "attachment_refs": [pkg.to_str().unwrap()],
        "cleanup_after_accepted": true
    });

    // Fail 2nd recipient insert so recipient A is staged with v1 while B is absent
    let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER abort_second_mv BEFORE INSERT ON messages
         WHEN (SELECT COUNT(*) FROM messages) >= 1
         BEGIN SELECT RAISE(ABORT, 'mid_batch_fail'); END;",
    )
    .unwrap();
    assert!(
        handle_send_message(&engine, &principal, &caller, &batch_args)
            .await
            .is_err()
    );
    conn.execute_batch("DROP TRIGGER abort_second_mv").unwrap();
    drop(conn);

    // Dispatch A and let A reach `accepted`
    dispatch_pending_once(&engine).await;
    let m1 = engine.lock_store().list_deliveries(None, 4, None).unwrap()[0]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&m1, "accepted")).await;
    assert!(pkg.exists(), "must not delete before recipient B exists");

    // Replace file with v2 BEFORE retrying with the same dedupe_key!
    fs::write(&pkg, b"version-2-newer-payload!!!").unwrap();

    let err = handle_send_message(&engine, &principal, &caller, &batch_args)
        .await
        .unwrap_err();
    assert_eq!(
        err.code, "dedupe_conflict",
        "mixed-version retry under same dedupe_key MUST be rejected"
    );
    assert!(pkg.exists(), "v2 file must remain untouched");
    assert_eq!(fs::read(&pkg).unwrap(), b"version-2-newer-payload!!!");

    // Defense-in-depth: even if two members in SQLite somehow hold mismatched cleanup specs
    // and both become `accepted`, cleanup MUST refuse deletion with `skipped_group_mismatch`.
    let pkg2 = dir.join("mismatch-guard.bin");
    fs::write(&pkg2, b"mismatch-guard-bytes").unwrap();
    let batch2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "targets": [
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "22222222-2222-4222-8222-222222222222"
                },
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "33333333-3333-4333-8333-333333333333"
                }
            ],
            "dedupe_key": "plan17-db-mismatch-batch",
            "text": "db mismatch guard",
            "attachment_refs": [pkg2.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let bm1 = batch2["recipients"][0]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let bm2 = batch2["recipients"][1]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT record_json FROM messages WHERE message_id = ?",
                [&bm1],
                |r| r.get(0),
            )
            .unwrap();
        let mut parsed: Value = serde_json::from_str(&raw).unwrap();
        parsed["attachment_cleanup"]["files"][0]["sha256"] = json!("0".repeat(64));
        conn.execute(
            "UPDATE messages SET record_json = ? WHERE message_id = ?",
            rusqlite::params![parsed.to_string(), &bm1],
        )
        .unwrap();
    }
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&bm1, "accepted")).await;
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&bm2, "accepted")).await;
    assert!(pkg2.exists(), "mismatched group specs must preserve file");
    let got_bm2 = handle_get_message(&engine, &caller, &json!({ "message_id": bm2 }))
        .await
        .unwrap();
    assert_eq!(
        got_bm2["message"]["attachment_cleanup_result"]["files"][0]["status"],
        json!("skipped_group_mismatch")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn delivery_ack_rejects_wrong_machine_wrong_request_and_local_target() {
    let dir = make_temp_dir("ack-auth");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg_a = dir.join("remote-a.bin");
    fs::write(&pkg_a, b"remote-a-bytes").unwrap();
    let pkg_b = dir.join("remote-b.bin");
    fs::write(&pkg_b, b"remote-b-bytes").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    let r_a = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-ack-a",
            "text": "msg A",
            "attachment_refs": [pkg_a.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let r_b = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan17-ack-b",
            "text": "msg B",
            "attachment_refs": [pkg_b.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let r_local = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "44444444-4444-4444-8444-444444444444"
            },
            "dedupe_key": "plan17-ack-local",
            "text": "local msg"
        }),
    )
    .await
    .unwrap();
    let mid_a = r_a["message"]["message_id"].as_str().unwrap().to_string();
    let mid_b = r_b["message"]["message_id"].as_str().unwrap().to_string();
    let mid_local = r_local["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();

    dispatch_pending_once(&engine).await;
    let req_id_b = engine.lock_store().get_message(&mid_b).unwrap().unwrap()["relay_request_id"]
        .as_str()
        .unwrap()
        .to_string();

    // 1) Wrong source machine (`rogue-machine`) MUST cause zero transition and zero delete
    let mut wrong_machine = make_delivery_ack_event(&mid_a, "accepted");
    wrong_machine.from_machine = "rogue-machine".to_string();
    ingest_relay_inbound_event(&engine, wrong_machine).await;
    assert!(pkg_a.exists());
    assert_eq!(
        engine
            .lock_store()
            .get_delivery_for_message(&mid_a)
            .unwrap()
            .unwrap()["status"],
        json!("unknown")
    );

    // 2) Wrong request_id (request_id of B, claiming origin_message_id of A) MUST cause zero transition/delete
    let wrong_req = RelayInboundEvent {
        seq: 10,
        relay_id: format!("crly_badreq_{}", Uuid::new_v4().simple()),
        from_machine: "training".to_string(),
        op: "delivery_ack".to_string(),
        frame: json!({
            "meta": {
                "ok": true,
                "request_id": req_id_b,
                "recipient_deliveries": [{
                    "origin_message_id": mid_a,
                    "delivery_status": "accepted"
                }]
            }
        }),
        attachments: Vec::new(),
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T08:00:00.000Z".to_string(),
    };
    ingest_relay_inbound_event(&engine, wrong_req).await;
    assert!(pkg_a.exists());
    assert_eq!(
        engine
            .lock_store()
            .get_delivery_for_message(&mid_a)
            .unwrap()
            .unwrap()["status"],
        json!("unknown")
    );

    // 3) Forged ACK naming a local non-relay message MUST cause zero transition
    let mut forged_local = make_delivery_ack_event(&mid_local, "accepted");
    forged_local.from_machine = "development".to_string();
    ingest_relay_inbound_event(&engine, forged_local).await;
    assert_ne!(
        engine
            .lock_store()
            .get_delivery_for_message(&mid_local)
            .unwrap()
            .unwrap()["status"],
        json!("accepted")
    );

    // 4) Legitimate single-message ACK (compatible without request_id) from real `training` succeeds!
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid_a, "accepted")).await;
    assert!(!pkg_a.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn early_processing_ack_done_during_dispatching_settles_accepted_and_cleans_without_regression(
) {
    let dir = make_temp_dir("early-proc-ack");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);

    let pkg1 = dir.join("early-done-dispatching.bin");
    fs::write(&pkg1, b"early-done-bytes").unwrap();
    let pkg2 = dir.join("replayed-done-reconcile.bin");
    fs::write(&pkg2, b"replayed-done-bytes").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();

    // Case 1: Outbound delivery is actively in `dispatching` when remote `processing_ack(done)` arrives
    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-early-done-1",
            "text": "early done",
            "attachment_refs": [pkg1.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let m1 = r1["message"]["message_id"].as_str().unwrap().to_string();
    let d1 = r1["delivery"]["delivery_id"].as_str().unwrap().to_string();
    {
        let mut store = engine.lock_store();
        store
            .claim_prepared_delivery_for_dispatch(
                &d1,
                0,
                &json!({
                    "status": "dispatching",
                    "attempt_count": 1,
                    "updated_at": "2026-12-19T08:01:00.000Z"
                }),
                false,
            )
            .unwrap();
    }

    let early_done = RelayInboundEvent {
        seq: 20,
        relay_id: format!("crly_early_{}", Uuid::new_v4().simple()),
        from_machine: "training".to_string(),
        op: "processing_ack".to_string(),
        frame: json!({
            "meta": {
                "origin_message_id": m1,
                "processing": "done",
                "ack_seq": 1
            }
        }),
        attachments: Vec::new(),
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T08:01:01.000Z".to_string(),
    };
    ingest_relay_inbound_event(&engine, early_done).await;
    assert!(
        !pkg1.exists(),
        "early done during dispatching must promote and clean"
    );
    assert_eq!(
        engine.lock_store().get_delivery(&d1).unwrap().unwrap()["status"],
        json!("accepted")
    );
    // Late outbound settle trying `dispatching -> unknown` MUST NOT regress `accepted`
    let late_settle = engine
        .lock_store()
        .commit_dispatch_outcome_with_guard(
            &d1,
            1,
            &json!({
                "status": "unknown",
                "updated_at": "2026-12-19T08:01:02.000Z"
            }),
            Some("unknown"),
            true,
        )
        .unwrap();
    assert!(
        late_settle.is_none(),
        "must never regress accepted back to unknown"
    );

    // Case 2: Message already has `processing=done`, delivery was stuck in `unknown` -> replayed
    // `processing_ack` reconciles delivery to `accepted` and cleans attachment without regressing!
    let r2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan17-early-done-2",
            "text": "reconcile stuck unknown",
            "attachment_refs": [pkg2.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let m2 = r2["message"]["message_id"].as_str().unwrap().to_string();
    let d2 = r2["delivery"]["delivery_id"].as_str().unwrap().to_string();
    {
        let mut store = engine.lock_store();
        store
            .update_message(
                &m2,
                &json!({ "processing": "done", "remote_processing_sequence": 1 }),
            )
            .unwrap();
        store
            .commit_delivery_transition(
                &d2,
                "prepared",
                0,
                &json!({ "status": "unknown", "attempt_count": 1, "updated_at": "2026-12-19T08:02:00.000Z" }),
                Some("unknown"),
            )
            .unwrap();
    }
    let replay_done = RelayInboundEvent {
        seq: 21,
        relay_id: format!("crly_replay_{}", Uuid::new_v4().simple()),
        from_machine: "training".to_string(),
        op: "processing_ack".to_string(),
        frame: json!({
            "meta": {
                "origin_message_id": m2,
                "processing": "done",
                "ack_seq": 1
            }
        }),
        attachments: Vec::new(),
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T08:02:01.000Z".to_string(),
    };
    ingest_relay_inbound_event(&engine, replay_done).await;
    assert!(
        !pkg2.exists(),
        "replayed done must reconcile unknown->accepted and clean"
    );
    assert_eq!(
        engine.lock_store().get_delivery(&d2).unwrap().unwrap()["status"],
        json!("accepted")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn over_550_expired_attachment_zombies_and_multi_batch_cursor_reconcile_never_starve_cleanup() {
    let dir = make_temp_dir("cursor-paging");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let engine = build_test_engine(state_dir, None);
    let bridge = Arc::new(MockRelayBridge::new());
    engine.attach_relay_bridge(bridge.clone());

    let pkg = dir.join("past-550-att-zombies.tar.gz");
    fs::write(&pkg, b"cursor-paged-cleanup-bytes").unwrap();
    let tail_pkg = dir.join("tail-reconcile.tar.gz");
    fs::write(&tail_pkg, b"tail-reconcile-bytes").unwrap();

    let caller = dev_caller();
    let principal = engine.config.principals[0].clone();
    let source_key = comm_core::serve::store::identity_key(&caller).unwrap();
    let target_key = comm_core::serve::store::identity_key(&StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    })
    .unwrap();

    // 1) Insert 550 EXPIRED `unknown` deliveries that ALL carry `attachment_refs` (would have
    //    overflowed a naive pre-filter LIMIT 513 query!) AND 140 incomplete-batch `accepted` rows
    //    at the head of `messages` (exceeding a 1-page = 128-row batch budget).
    {
        let mut store = engine.lock_store();
        for i in 0..550 {
            let mid = format!("att-zombie-{i:04}");
            let did = format!("att-zombie-del-{i:04}");
            let msg = json!({
                "message_id": mid,
                "source_key": source_key,
                "target_key": target_key,
                "dedupe_key": format!("att-zombie-dk-{i}"),
                "payload_hash": format!("{:064x}", i + 10_000),
                "created_at": "2026-12-10T00:00:00.000Z",
                "delivery_status": "unknown",
                "envelope": {
                    "text": "expired attachment zombie",
                    "attachment_refs": [pkg.to_str().unwrap()],
                    "expires_at": "2026-12-11T00:00:00.000Z"
                }
            });
            let del = json!({
                "delivery_id": did,
                "message_id": mid,
                "target_key": target_key,
                "status": "unknown",
                "attempt_count": 1,
                "created_at": "2026-12-10T00:00:00.000Z",
                "updated_at": "2026-12-10T00:00:00.000Z"
            });
            store.stage_message(&msg, &del).unwrap();
        }
        for i in 0..140 {
            let mid = format!("incomplete-head-{i:04}");
            let did = format!("incomplete-head-del-{i:04}");
            let msg = json!({
                "message_id": mid,
                "source_key": source_key,
                "target_key": target_key,
                "dedupe_key": format!("incomplete-head-dk-{i}"),
                "payload_hash": format!("{:064x}", i + 20_000),
                "created_at": "2026-12-19T00:00:00.000Z",
                "delivery_status": "accepted",
                "attachment_cleanup": {
                    "enabled": true,
                    "group_id": format!("grp-incomplete-{i}"),
                    "group_message_ids": [mid, format!("missing-peer-{i}")],
                    "files": []
                },
                "envelope": { "text": "incomplete batch head" }
            });
            let del = json!({
                "delivery_id": did,
                "message_id": mid,
                "target_key": target_key,
                "status": "accepted",
                "attempt_count": 1,
                "created_at": "2026-12-19T00:00:00.000Z",
                "updated_at": "2026-12-19T00:00:00.000Z"
            });
            store.stage_message(&msg, &del).unwrap();
        }
    }

    // Fresh send past 550 expired attachment zombies MUST clean cleanly!
    let r = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-past-550-att-zombies",
            "text": "clean past 550 att zombies",
            "attachment_refs": [pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let mid = r["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    ingest_relay_inbound_event(&engine, make_delivery_ack_event(&mid, "accepted")).await;
    assert!(
        !pkg.exists(),
        "550 expired attachment zombies must NOT trigger false truncation"
    );

    // Tail accepted message behind 140 incomplete-batch head rows: verify bounded 1-page batch
    // stops at 128 returning `Some(next_cursor)`, then resuming from `next_cursor` drains the tail!
    let r_tail = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "caller": caller,
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan17-tail-reconcile",
            "text": "tail reconcile",
            "attachment_refs": [tail_pkg.to_str().unwrap()],
            "cleanup_after_accepted": true
        }),
    )
    .await
    .unwrap();
    let tail_did = r_tail["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let mut store = engine.lock_store();
        store
            .commit_delivery_transition(
                &tail_did,
                "prepared",
                0,
                &json!({ "status": "accepted", "updated_at": "2026-12-19T08:05:00.000Z" }),
                Some("accepted"),
            )
            .unwrap();
    }
    let (batch1_scanned, cursor1) = reconcile_pending_accepted_cleanups_batch_blocking(&engine, 0, 1);
    assert_eq!(batch1_scanned, 128, "first 1-page batch should stop at 128 rows");
    let next_cursor = cursor1.expect("140+ rows must return a resume cursor past batch 1");
    assert!(tail_pkg.exists(), "tail row sits beyond first 128-row batch");

    let (batch2_scanned, cursor2) =
        reconcile_pending_accepted_cleanups_batch_blocking(&engine, next_cursor, 1);
    assert!(batch2_scanned >= 13, "resumed batch must cover remaining head + tail rows");
    assert_eq!(cursor2, None, "exhausted table must terminate with None cursor");
    assert!(
        !tail_pkg.exists(),
        "resuming from preserved cursor must clean up the tail accepted message"
    );

    let _ = fs::remove_dir_all(&dir);
}

async fn spawn_mock_codex_proxy(
    outcome: &'static str,
    request_sent: bool,
    on_hit: Option<Arc<Notify>>,
    release: Option<Arc<Notify>>,
) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let mut header_end = None;
            let mut content_len = 0usize;
            while let Ok(n) = sock.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if header_end.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let hdr = String::from_utf8_lossy(&raw[..pos]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                        header_end = Some(pos + 4);
                    }
                }
                if let Some(end) = header_end {
                    if raw.len() >= end + content_len {
                        break;
                    }
                }
            }
            if let Some(ref hit) = on_hit {
                hit.notify_one();
            }
            if let Some(ref gate) = release {
                gate.notified().await;
            }
            let body_slice = header_end.map(|end| &raw[end..]).unwrap_or(&[]);
            let req_json: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let mut del = req_json.clone();
            let thread_id = req_json
                .pointer("/target/conversation_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(obj) = del.as_object_mut() {
                obj.insert("thread_id".into(), json!(thread_id));
                obj.insert("outcome".into(), json!(outcome));
                obj.insert("request_sent".into(), json!(request_sent));
                if outcome == "accepted" {
                    obj.insert("turn_id".into(), json!("turn-mock-1"));
                    obj.insert("injection_method".into(), json!("turn/start"));
                }
            }
            let resp_body = json!({ "ok": true, "delivery": del }).to_string();
            let http = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            let _ = sock.write_all(http.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    (port, handle)
}

fn build_dual_engines_for_codex_relay(
    dir: &std::path::Path,
    proxy_port: u16,
) -> (Arc<CoreEngine>, Arc<MockRelayBridge>, Arc<CoreEngine>, Arc<MockRelayBridge>) {
    let send_state = dir.join("sender-state");
    let recv_state = dir.join("receiver-state");
    fs::create_dir_all(&send_state).unwrap();
    fs::create_dir_all(&recv_state).unwrap();

    let conn_file = dir.join("mock-codex-proxy.json");
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port}"),
            "token": "tok-mock-codex"
        })
        .to_string(),
    )
    .unwrap();

    let send_cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-dev-send",
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "*"
            },
            "caller_scope": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop"
            },
            "allowed_target_scopes": [
                { "machine_id": "training", "host": "codex", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "conversation_routes": [{
            "machine_id": "training",
            "host": "codex",
            "surface": "desktop",
            "adapter_id": "core-remote-relay",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }],
        "targets": []
    }))
    .unwrap();
    let send_store = CoreStore::open(&send_state.join("core.sqlite")).unwrap();
    let send_engine = CoreEngine::build(send_store, send_cfg, send_state, None).unwrap();
    let send_bridge = Arc::new(MockRelayBridge::new());
    send_engine.attach_relay_bridge(send_bridge.clone());

    let recv_cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "training",
        "multi_recipient_enabled": true,
        "adapters": [{
            "id": "codex-local",
            "kind": "codex_proxy",
            "connection_file": conn_file.to_str().unwrap(),
            "timeout_ms": 5000
        }],
        "principals": [{
            "id": "authorized-relay-inbound",
            "token": "tok-train-recv",
            "identity": {
                "machine_id": "training",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "*"
            },
            "caller_scope": {
                "machine_id": "training",
                "host": "codex",
                "surface": "desktop"
            },
            "allowed_target_scopes": [
                { "machine_id": "training", "host": "codex", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "conversation_routes": [{
            "machine_id": "training",
            "host": "codex",
            "surface": "desktop",
            "adapter_id": "codex-local",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }],
        "targets": []
    }))
    .unwrap();
    let recv_store = CoreStore::open(&recv_state.join("core.sqlite")).unwrap();
    let recv_engine = CoreEngine::build(recv_store, recv_cfg, recv_state, None).unwrap();
    let recv_bridge = Arc::new(MockRelayBridge::new());
    recv_engine.attach_relay_bridge(recv_bridge.clone());
    recv_engine.set_relay_peer_policies(
        [(
            "development".to_string(),
            RelayPeerInboundPolicy {
                inbound_scopes: vec![ScopeConfig {
                    machine_id: "training".to_string(),
                    host: "codex".to_string(),
                    surface: "desktop".to_string(),
                }],
                ..Default::default()
            },
        )]
        .into(),
    );

    (send_engine, send_bridge, recv_engine, recv_bridge)
}

fn send_req_to_inbound_event(
    from_machine: &str,
    seq: u64,
    req: &RelaySendRequest,
    staged_dir: Option<&std::path::Path>,
) -> RelayInboundEvent {
    let mut attachments = Vec::new();
    if let Some(dir) = staged_dir {
        for (idx, att) in req.attachments.iter().enumerate() {
            let dst = dir.join(format!("staged-{idx}-{}", att.original_name));
            fs::copy(&att.file_path, &dst).unwrap();
            let bytes = fs::metadata(&dst).unwrap().len();
            attachments.push(RelayInboundAttachment {
                original_name: att.original_name.clone(),
                local_path: dst,
                bytes,
                sha256: "0".repeat(64),
            });
        }
    }
    RelayInboundEvent {
        seq,
        relay_id: format!("crly_wire_{}_{}", seq, Uuid::new_v4().simple()),
        from_machine: from_machine.to_string(),
        op: req.op.clone(),
        frame: json!({
            "source": req.source,
            "recipients": req.recipients,
            "in_reply_to": req.in_reply_to,
            "body": req.body,
            "meta": req.meta,
        }),
        attachments,
        transport_mode: "cloud".to_string(),
        received_at: "2026-12-19T09:05:00.000Z".to_string(),
    }
}

async fn wait_for_sent_frames(bridge: &MockRelayBridge, min_count: usize) -> Vec<RelaySendRequest> {
    for _ in 0..40 {
        {
            let guard = bridge.sent.lock().unwrap();
            if guard.len() >= min_count {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    bridge.take_sent()
}

#[tokio::test]
async fn receiver_terminal_ack_respects_persisted_status_on_cas_miss_write_error_and_dual_engine_roundtrip() {
    let caller = dev_caller();
    let recv_target = StoreIdentity {
        machine_id: "training".to_string(),
        host: "codex".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "55555555-5555-4555-8555-555555555555".to_string(),
    };

    // --- Case A: Receiver `ack_processing(done)` promotes `dispatching -> accepted` BEFORE a
    //     stale `failed_before_send` settles (CAS miss) -> MUST emit ONLY `accepted` ACK, NEVER
    //     stale `failed_before_send` that would poison sender's ledger! ---
    {
        let dir = make_temp_dir("recv-cas-miss");
        let staged_dir = dir.join("staged");
        fs::create_dir_all(&staged_dir).unwrap();
        let on_hit = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let (port, proxy_task) = spawn_mock_codex_proxy(
            "failed_before_send",
            false,
            Some(on_hit.clone()),
            Some(release.clone()),
        )
        .await;
        let (send_engine, send_bridge, recv_engine, recv_bridge) =
            build_dual_engines_for_codex_relay(&dir, port);
        let pkg = dir.join("cas-miss-payload.bin");
        fs::write(&pkg, b"cas-miss-payload-bytes").unwrap();

        let sent = handle_send_message(
            &send_engine,
            &send_engine.config.principals[0],
            &caller,
            &json!({
                "caller": caller,
                "target": recv_target,
                "dedupe_key": "plan17-recv-cas-miss",
                "text": "cas miss race test",
                "attachment_refs": [pkg.to_str().unwrap()],
                "cleanup_after_accepted": true
            }),
        )
        .await
        .unwrap();
        let origin_mid = sent["message"]["message_id"].as_str().unwrap().to_string();
        dispatch_pending_once(&send_engine).await;
        let wire_send = send_bridge.take_sent().pop().unwrap();
        assert_eq!(wire_send.op, "message");

        // Ingest on receiver (stages local `prepared` + sends initial `prepared` ACK)
        ingest_relay_inbound_event(
            &recv_engine,
            send_req_to_inbound_event("development", 1, &wire_send, Some(&staged_dir)),
        )
        .await;
        let init_acks = wait_for_sent_frames(&recv_bridge, 1).await;
        assert_eq!(init_acks.len(), 1);
        assert_eq!(
            init_acks[0].meta["recipient_deliveries"][0]["delivery_status"],
            json!("prepared")
        );
        let local_mid = init_acks[0].meta["recipient_deliveries"][0]["local_message_id"]
            .as_str()
            .unwrap()
            .to_string();

        // Start receiver dispatch; pause right while `dispatching` is in flight at mock proxy
        let recv_disp_eng = Arc::clone(&recv_engine);
        let disp_handle = tokio::spawn(async move {
            dispatch_pending_once(&recv_disp_eng).await;
        });
        on_hit.notified().await;

        // Recipient calls `ack_processing(done)` while still `dispatching` -> promotes to `accepted`!
        let ack_res = handle_ack_processing(
            &recv_engine,
            &recv_target,
            &json!({ "message_id": local_mid, "processing": "done" }),
        )
        .await
        .unwrap();
        assert_eq!(ack_res["delivery"]["status"], json!("accepted"));

        // Release mock proxy to return stale `failed_before_send` -> CAS misses in receiver store!
        release.notify_one();
        disp_handle.await.unwrap();

        let post_acks = wait_for_sent_frames(&recv_bridge, 1).await;
        let term_acks: Vec<&RelaySendRequest> = post_acks
            .iter()
            .filter(|r| r.op == "delivery_ack")
            .collect();
        assert_eq!(term_acks.len(), 1, "expected exactly 1 persisted terminal ACK");
        let emitted_status = term_acks[0].meta["recipient_deliveries"][0]["delivery_status"]
            .as_str()
            .unwrap();
        assert_eq!(
            emitted_status, "accepted",
            "CAS miss MUST emit authoritative persisted `accepted`, NEVER stale `failed_before_send`"
        );

        // Feed receiver's real wire ACK back into sender -> both ledgers agree `accepted` & source deleted
        ingest_relay_inbound_event(
            &send_engine,
            send_req_to_inbound_event("training", 2, term_acks[0], None),
        )
        .await;
        assert_eq!(
            send_engine
                .lock_store()
                .get_delivery_for_message(&origin_mid)
                .unwrap()
                .unwrap()["status"],
            json!("accepted")
        );
        assert!(!pkg.exists(), "sender source file must clean up once accepted");
        proxy_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    // --- Case B: Receiver store commit fails (SQLite write error) -> MUST emit ZERO terminal ACK ---
    {
        let dir = make_temp_dir("recv-write-fail");
        let (port, proxy_task) = spawn_mock_codex_proxy("accepted", true, None, None).await;
        let (send_engine, send_bridge, recv_engine, recv_bridge) =
            build_dual_engines_for_codex_relay(&dir, port);

        handle_send_message(
            &send_engine,
            &send_engine.config.principals[0],
            &caller,
            &json!({
                "caller": caller,
                "target": recv_target,
                "dedupe_key": "plan17-recv-write-err",
                "text": "write error must not emit ack"
            }),
        )
        .await
        .unwrap();
        dispatch_pending_once(&send_engine).await;
        let wire_send = send_bridge.take_sent().pop().unwrap();
        ingest_relay_inbound_event(
            &recv_engine,
            send_req_to_inbound_event("development", 1, &wire_send, None),
        )
        .await;
        let _ = wait_for_sent_frames(&recv_bridge, 1).await; // drain initial `prepared` ACK

        // Abort terminal delivery status updates on receiver SQLite
        let conn = rusqlite::Connection::open(dir.join("receiver-state").join("core.sqlite")).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER abort_terminal_commit BEFORE UPDATE ON deliveries
             WHEN NEW.status IN ('accepted', 'failed_before_send')
             BEGIN SELECT RAISE(ABORT, 'simulated_disk_fail'); END;",
        )
        .unwrap();
        drop(conn);

        dispatch_pending_once(&recv_engine).await;
        tokio::time::sleep(Duration::from_millis(120)).await;
        let leaked_acks: Vec<RelaySendRequest> = recv_bridge
            .take_sent()
            .into_iter()
            .filter(|r| r.op == "delivery_ack")
            .collect();
        assert!(
            leaked_acks.is_empty(),
            "failed store commit MUST NOT emit any cross-machine terminal ACK: {leaked_acks:?}"
        );
        proxy_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    // --- Case C: True dual-engine end-to-end wire round-trip (sender -> receiver -> real wire
    //     `delivery_ack` -> sender `accepted` & automatic attachment cleanup) ---
    {
        let dir = make_temp_dir("dual-engine-e2e");
        let staged_dir = dir.join("staged");
        fs::create_dir_all(&staged_dir).unwrap();
        let (port, proxy_task) = spawn_mock_codex_proxy("accepted", true, None, None).await;
        let (send_engine, send_bridge, recv_engine, recv_bridge) =
            build_dual_engines_for_codex_relay(&dir, port);
        let pkg = dir.join("dual-e2e-artifact.tar.gz");
        fs::write(&pkg, b"dual-engine-real-wire-ack-bytes").unwrap();

        let sent = handle_send_message(
            &send_engine,
            &send_engine.config.principals[0],
            &caller,
            &json!({
                "caller": caller,
                "target": recv_target,
                "dedupe_key": "plan17-dual-engine-e2e",
                "text": "full dual-engine wire roundtrip",
                "attachment_refs": [pkg.to_str().unwrap()],
                "cleanup_after_accepted": true
            }),
        )
        .await
        .unwrap();
        let origin_mid = sent["message"]["message_id"].as_str().unwrap().to_string();
        dispatch_pending_once(&send_engine).await;
        let wire_send = send_bridge.take_sent().pop().unwrap();

        // Step 1: Receiver ingests wire send and sends honest `prepared` ACK
        ingest_relay_inbound_event(
            &recv_engine,
            send_req_to_inbound_event("development", 1, &wire_send, Some(&staged_dir)),
        )
        .await;
        let prep_acks = wait_for_sent_frames(&recv_bridge, 1).await;
        assert_eq!(prep_acks.len(), 1);
        ingest_relay_inbound_event(
            &send_engine,
            send_req_to_inbound_event("training", 2, &prep_acks[0], None),
        )
        .await;
        assert!(pkg.exists(), "prepared ACK must keep source file intact");
        assert_eq!(
            send_engine
                .lock_store()
                .get_delivery_for_message(&origin_mid)
                .unwrap()
                .unwrap()["status"],
            json!("unknown")
        );

        // Step 2: Receiver dispatches to real mock Codex proxy -> commits `accepted` -> emits
        //         real wire `delivery_ack` carrying exact `request_id` & `origin_message_id`
        dispatch_pending_once(&recv_engine).await;
        let term_acks = wait_for_sent_frames(&recv_bridge, 1).await;
        assert_eq!(term_acks.len(), 1);
        assert_eq!(term_acks[0].op, "delivery_ack");
        assert_eq!(
            term_acks[0].meta["recipient_deliveries"][0]["delivery_status"],
            json!("accepted")
        );

        // Step 3: Feed receiver's real wire ACK into sender -> promotes to `accepted` & deletes file!
        ingest_relay_inbound_event(
            &send_engine,
            send_req_to_inbound_event("training", 3, &term_acks[0], None),
        )
        .await;
        assert_eq!(
            send_engine
                .lock_store()
                .get_delivery_for_message(&origin_mid)
                .unwrap()
                .unwrap()["status"],
            json!("accepted")
        );
        assert!(
            !pkg.exists(),
            "real dual-engine terminal ACK must trigger sender-side source file cleanup"
        );
        let got = handle_get_message(&send_engine, &caller, &json!({ "message_id": origin_mid }))
            .await
            .unwrap();
        assert_eq!(
            got["message"]["attachment_cleanup_result"]["files"][0]["status"],
            json!("deleted")
        );
        proxy_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
