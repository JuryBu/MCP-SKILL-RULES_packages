//! Plan 16 regression tests: removal of overzealous guards (unified sensitive-path blacklist,
//! facade error/field transparency, snapshot/directory scope alignment, board re-subscribe,
//! soft reference_message_id, CatLink non-200 error detail) + one-shot `max_triggers` lifecycle.

use std::fs;
use std::path::PathBuf;

use comm_core::serve::config::{
    DeploymentConfig, EventsDeploymentConfig, ServiceConfig,
};
use comm_core::serve::engine::auth::{open_allowed_attachment_file, open_validated_regular_file};
use comm_core::serve::engine::boards::handle_board_tool;
use comm_core::serve::engine::events::{
    handle_events_tool, ingest_external_webhook_event, tick_events_once,
};
use comm_core::serve::engine::messaging::handle_send_message;
use comm_core::serve::engine::status::handle_read_recent_snapshot;
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::bundle::{pack_bundle, BundleCompression, BundleFileSpec, BundleLimits};
use comm_core::serve::relay::{RelaySendRequest, RelaySendResult};
use comm_core::serve::store::{
    CoreStore, EventDeliveryOutcome, EventDeliverySettlement, EventIdentity, EventInput,
    EventProvider, EventRecordBatch, EventSubscriptionCreate, EventSubscriptionOptions,
    EventSubscriptionStatus, EventTarget, EventTime, StoreIdentity,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use uuid::Uuid;

fn make_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("comm-core-plan16-{tag}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn unified_path_validator_allows_ordinary_files_with_empty_roots_and_blocks_sensitive() {
    let dir = make_temp_dir("path-val");
    let normal_file = dir.join("build-output.txt");
    fs::write(&normal_file, b"hello-plan16").unwrap();

    let env_file = dir.join(".env");
    fs::write(&env_file, b"SECRET=123").unwrap();
    let priv_json = dir.join("deploy.private.json");
    fs::write(&priv_json, b"{}").unwrap();
    let sqlite_file = dir.join("state.sqlite");
    fs::write(&sqlite_file, b"sqlite").unwrap();
    let priv_board_dir = dir.join("boards");
    fs::create_dir_all(&priv_board_dir).unwrap();
    let priv_board_file = priv_board_dir.join("secret.bin");
    fs::write(&priv_board_file, b"board-internal").unwrap();

    // 1) Empty allowed_roots MUST allow arbitrary regular non-sensitive local file
    let opened = open_validated_regular_file(
        normal_file.to_str().unwrap(),
        &[],
        &[priv_board_dir.clone()],
        1024 * 1024,
        false,
    )
    .expect("empty allowed_roots must allow normal file");
    assert_eq!(opened.file_name, "build-output.txt");
    assert_eq!(opened.bytes, 12);

    // 2) Same with open_allowed_attachment_file(&[])
    let att_ok = open_allowed_attachment_file(
        normal_file.to_str().unwrap(),
        &[],
        &[priv_board_dir.clone()],
        1024 * 1024,
    )
    .expect("empty attachment roots must allow normal file");
    assert_eq!(att_ok.bytes, 12);

    // 3) Empty allowed_roots MUST STILL block sensitive files, private board storage, and UNC paths
    for sensitive in [&env_file, &priv_json, &sqlite_file] {
        let err = open_validated_regular_file(
            sensitive.to_str().unwrap(),
            &[],
            &[priv_board_dir.clone()],
            1024 * 1024,
            false,
        )
        .err()
        .expect("sensitive file must be blocked even with empty roots");
        assert_eq!(err.code, "forbidden");
        assert_eq!(err.reason_code.as_deref(), Some("sensitive_path_blocked"));
    }

    let board_err = open_validated_regular_file(
        priv_board_file.to_str().unwrap(),
        &[],
        &[priv_board_dir.clone()],
        1024 * 1024,
        false,
    )
    .err()
    .expect("private board storage must be blocked");
    assert_eq!(board_err.code, "forbidden");
    assert_eq!(board_err.reason_code.as_deref(), Some("private_storage_blocked"));

    let unc_err = open_validated_regular_file(
        r"\\evil-server\share\leak.txt",
        &[],
        &[],
        1024 * 1024,
        false,
    )
    .err()
    .expect("UNC path must be blocked");
    assert_eq!(unc_err.code, "forbidden");
    assert_eq!(unc_err.reason_code.as_deref(), Some("unc_or_device_path_blocked"));

    // 4) Explicit non-empty allowed_roots STILL narrows as configured
    let narrow_dir = dir.join("only-here");
    fs::create_dir_all(&narrow_dir).unwrap();
    let narrow_err = open_validated_regular_file(
        normal_file.to_str().unwrap(),
        &[narrow_dir],
        &[],
        1024 * 1024,
        false,
    )
    .err()
    .expect("explicit non-empty roots must still narrow");
    assert_eq!(narrow_err.code, "forbidden");
    assert_eq!(narrow_err.reason_code.as_deref(), Some("path_not_in_allowed_roots"));

    // 5) Relay bundle pack_bundle with empty allowed_roots allows ordinary file & blocks .env
    let work_dir = dir.join("pack-work");
    let limits = BundleLimits::default();
    let packed = pack_bundle(
        &work_dir,
        &[BundleFileSpec {
            name: "build-output.txt".to_string(),
            path: normal_file.clone(),
        }],
        &[],
        BundleCompression::None,
        &limits,
    )
    .expect("pack_bundle with empty roots must allow ordinary local file");
    assert_eq!(packed.entries.len(), 1);

    let sens_pack_err = pack_bundle(
        &work_dir,
        &[BundleFileSpec {
            name: ".env".to_string(),
            path: env_file.clone(),
        }],
        &[],
        BundleCompression::None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(sens_pack_err.code, "relay_attachment_path_not_allowed");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn board_member_can_resubscribe_after_unsubscribe_and_upload_with_empty_roots() {
    let dir = make_temp_dir("board-resub");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let normal_doc = dir.join("report.md");
    fs::write(&normal_doc, b"# plan16 report").unwrap();
    let env_doc = dir.join(".env");
    fs::write(&env_doc, b"KEY=secret").unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-plan16-board-test",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        boards: Some(comm_core::serve::config::BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".to_string()],
            allowed_upload_roots: vec![], // empty = default blacklist mode!
            super_admin_identities: vec![],
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
            file_bundle_peers: vec![],
            peer_machine_ids: vec![],
        }),
        events: None,
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    };
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap();
    let principal = engine.config.principals[0].clone();
    let creator = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };
    let member = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "22222222-2222-4222-8222-222222222222".into(),
    };
    let outsider = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "33333333-3333-4333-8333-333333333333".into(),
    };

    let created = handle_board_tool(
        &engine,
        &principal,
        &creator,
        &json!({ "action": "create", "title": "Plan16 Test Board", "members": [member] }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    // Member posts with ordinary local file when allowed_upload_roots is empty -> MUST succeed
    let posted = handle_board_tool(
        &engine,
        &principal,
        &member,
        &json!({
            "action": "post",
            "board_id": board_id,
            "body": "upload without whitelist cage",
            "files": [{ "path": normal_doc.to_str().unwrap() }]
        }),
    )
    .expect("board post with empty allowed_upload_roots must succeed for ordinary file");
    assert_eq!(posted["post"]["files"].as_array().unwrap().len(), 1);

    // Sensitive file MUST still be blocked even with empty allowed_upload_roots
    let sens_err = handle_board_tool(
        &engine,
        &principal,
        &member,
        &json!({
            "action": "post",
            "board_id": board_id,
            "body": "sensitive leak",
            "files": [{ "path": env_doc.to_str().unwrap() }]
        }),
    )
    .unwrap_err();
    assert_eq!(sens_err.code, "forbidden");
    assert_eq!(sens_err.reason_code.as_deref(), Some("sensitive_path_blocked"));

    // Member unsubscribes, then re-subscribes themselves -> MUST succeed (fixes permanent lockout bug!)
    handle_board_tool(
        &engine,
        &principal,
        &member,
        &json!({ "action": "unsubscribe", "board_id": board_id }),
    )
    .unwrap();
    // While unsubscribed, posting is still blocked
    let unsub_post_err = handle_board_tool(
        &engine,
        &principal,
        &member,
        &json!({ "action": "post", "board_id": board_id, "body": "blocked while unsub" }),
    )
    .unwrap_err();
    assert_eq!(unsub_post_err.code, "forbidden");

    let resub = handle_board_tool(
        &engine,
        &principal,
        &member,
        &json!({ "action": "subscribe", "board_id": board_id, "filter_mode": "mute" }),
    )
    .expect("past board member must be able to re-subscribe");
    assert_eq!(resub["member"]["subscription_state"], "active");

    // Non-member outsider STILL cannot subscribe without invite
    let out_err = handle_board_tool(
        &engine,
        &principal,
        &outsider,
        &json!({ "action": "subscribe", "board_id": board_id }),
    )
    .unwrap_err();
    assert_eq!(out_err.code, "forbidden");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn one_shot_max_triggers_seals_intake_keeps_active_during_retry_and_auto_completes_after_terminal() {
    let dir = make_temp_dir("max-triggers");
    let mut store = CoreStore::open(&dir.join("core.sqlite")).unwrap();
    let owner = EventIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };
    let created = store
        .create_event_subscription(
            EventSubscriptionCreate {
                owner: owner.clone(),
                owner_principal_id: Some("authorized-antigravity-host".into()),
                alias: "one-shot-job".into(),
                provider: EventProvider::LocalFile,
                source: json!({ "path": "C:/tmp/events.jsonl", "format": "jsonl", "max_triggers": 1 }),
                source_key: "local_file:oneshot-test".into(),
                targets: vec![EventTarget::Conversation { identity: owner.clone() }],
                dedupe_key: None,
                cursor: Some(json!({ "offset": 0 })),
                next_poll_at: Some(1_000),
                poll_state: None,
                max_subscriptions_per_owner: Some(64),
                options: EventSubscriptionOptions {
                    coalesce_ms: Some(0),
                    ..Default::default()
                },
            },
            1_000,
        )
        .unwrap();
    let sub_id = created.subscription.subscription_id.clone();

    // Batch with TWO matching events arrives at once -> MUST record ONLY 1st, seal intake,
    // and KEEP status='active' so queued delivery can still be claimed & retried!
    let batch_res = store
        .record_matched_events_and_advance_cursor(
            EventRecordBatch {
                subscription_id: sub_id.clone(),
                expected_revision: created.subscription.revision,
                events: vec![
                    EventInput {
                        external_event_id: "job-1-done".into(),
                        topic: "devin_pool.job".into(),
                        title: "job-1 completed".into(),
                        summary: "ok".into(),
                        payload: json!({ "job_id": "job-1", "status": "completed" }),
                        trace_id: None,
                        hop_count: 0,
                        occurred_at: Some(EventTime::UnixMillis(2_000)),
                    },
                    EventInput {
                        external_event_id: "job-1-extra".into(),
                        topic: "devin_pool.job".into(),
                        title: "job-1 second line".into(),
                        summary: "must be sealed".into(),
                        payload: json!({ "job_id": "job-1", "status": "completed" }),
                        trace_id: None,
                        hop_count: 0,
                        occurred_at: Some(EventTime::UnixMillis(2_001)),
                    },
                ],
                next_cursor: Some(json!({ "offset": 120 })),
                next_poll_at: Some(4_000),
                ..Default::default()
            },
            2_000,
        )
        .unwrap();
    assert_eq!(batch_res.recorded, 1, "two lines in same batch must record only 1 for max_triggers=1");
    assert_eq!(batch_res.deliveries, 1);

    let mid_sub = store.get_event_subscription(&owner.key().unwrap(), &sub_id).unwrap().unwrap();
    assert_eq!(mid_sub.status, EventSubscriptionStatus::Active, "MUST remain active while delivery is pending");
    assert_eq!(mid_sub.trigger_count, 1);
    assert_eq!(mid_sub.match_state["intake_exhausted"], json!(true));
    assert!(mid_sub.next_poll_at > 1_000_000_000_000, "polling must be sealed once intake is exhausted");

    // Subsequent event while still active & draining MUST be ignored (0 recorded)
    let second_res = store
        .record_matched_events_and_advance_cursor(
            EventRecordBatch {
                subscription_id: sub_id.clone(),
                expected_revision: mid_sub.revision,
                events: vec![EventInput {
                    external_event_id: "job-1-late".into(),
                    topic: "devin_pool.job".into(),
                    title: "late".into(),
                    summary: "".into(),
                    payload: json!({}),
                    trace_id: None,
                    hop_count: 0,
                    occurred_at: Some(EventTime::UnixMillis(2_500)),
                }],
                ..Default::default()
            },
            2_500,
        )
        .unwrap();
    assert_eq!(second_res.recorded, 0);

    // 1st delivery attempt hits Busy -> MUST stay Active and retryable
    let claims1 = store.claim_ready_event_deliveries(2_100, 16).unwrap();
    assert_eq!(claims1.len(), 1);
    store
        .mark_event_delivery_results(
            EventDeliverySettlement {
                leases: vec![claims1[0].lease.clone()],
                outcome: EventDeliveryOutcome::Busy,
                core_message_id: Some("msg-1".into()),
                next_retry_at: Some(3_000),
                error: Some("delivery_busy".into()),
                permanent: false,
            },
            2_200,
        )
        .unwrap();
    let after_busy = store.get_event_subscription(&owner.key().unwrap(), &sub_id).unwrap().unwrap();
    assert_eq!(after_busy.status, EventSubscriptionStatus::Active, "must remain active after Busy retry");

    // 2nd delivery attempt succeeds (Accepted) -> MUST auto-complete to Paused and retain receipt
    let claims2 = store.claim_ready_event_deliveries(3_500, 16).unwrap();
    assert_eq!(claims2.len(), 1);
    store
        .mark_event_delivery_results(
            EventDeliverySettlement {
                leases: vec![claims2[0].lease.clone()],
                outcome: EventDeliveryOutcome::Accepted,
                core_message_id: Some("msg-1".into()),
                next_retry_at: None,
                error: None,
                permanent: false,
            },
            3_600,
        )
        .unwrap();
    let done_sub = store.get_event_subscription(&owner.key().unwrap(), &sub_id).unwrap().unwrap();
    assert_eq!(done_sub.status, EventSubscriptionStatus::Paused);
    assert_eq!(done_sub.match_state["auto_completed"], json!(true));
    let recent = store.list_recent_events(&owner.key().unwrap(), &sub_id, 10, None).unwrap().unwrap();
    assert_eq!(recent.events.len(), 1, "event receipt must remain readable after auto-complete");

    let _ = fs::remove_dir_all(&dir);
}

struct MockSnapshotRelay;

impl RelayBridge for MockSnapshotRelay {
    fn send_frame(&self, _req: RelaySendRequest) -> BoxFuture<'static, Result<RelaySendResult, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { unreachable!() })
    }
    fn query_remote_status(&self, _m: &str, _t: &StoreIdentity) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { unreachable!() })
    }
    fn query_remote_list(&self, _m: &str, _h: &str, _s: &str, _l: usize, _q: Option<&str>, _c: Option<&str>) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { unreachable!() })
    }
    fn query_remote_snapshot(&self, machine: &str, _caller: &StoreIdentity, target: &StoreIdentity, max_turns: usize) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        let m = machine.to_string();
        let cid = target.conversation_id.clone();
        Box::pin(async move {
            Ok(json!({
                "machine_id": m,
                "conversation_id": cid,
                "last_rounds": max_turns,
                "messages": [{ "role": "assistant", "text": "remote snapshot ok" }]
            }))
        })
    }
}

#[tokio::test]
async fn shared_host_principal_can_read_cross_machine_snapshot_and_soft_reference_preserves_catlink() {
    let dir = make_temp_dir("snapshot-softref");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-snap",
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
            "address_book_identity_bound": false,
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"],
            "allowed_channel_reads": [],
            "allowed_channel_downloads": [],
            "allowed_host_lists": [{
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop"
            }],
            "allowed_host_snapshots": [{
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "*"
            }]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, Some(DeploymentConfig {
        boards: None,
        events: Some(EventsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".into()],
            allowed_file_roots: vec![],
        }),
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    }))
    .unwrap();
    engine.attach_relay_bridge(std::sync::Arc::new(MockSnapshotRelay));

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };
    let snap = handle_read_recent_snapshot(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "last_rounds": 2
        }),
    )
    .await
    .expect("shared host principal must be allowed to read authorized cross-machine snapshot");
    assert_eq!(snap["machine_id"], "training");

    // Soft reference_message_id succeeds without failing invalid_reply or mutating unrelated message
    let sent = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "text": "follow-up with soft reference",
            "reference_message_id": "any-self-or-catlink-msg-id",
            "dedupe_key": "soft-ref-test-1"
        }),
    )
    .await
    .expect("soft reference_message_id must succeed");
    assert_eq!(
        sent["message"]["envelope"]["reference_message_id"],
        json!("any-self-or-catlink-msg-id")
    );

    // 3) Events tool integration: subscribe rejects bad match op, test_match dry-runs, emit returns near_miss_hint
    let bad_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-op-hook",
            "provider": "local_event",
            "source": { "topic_pattern": "devin.blind.*" },
            "match": { "conditions": [{ "field": "status", "op": "equals", "value": "completed" }] }
        }),
    )
    .unwrap_err();
    assert_eq!(bad_sub.code, "invalid_input", "unknown op must be rejected at subscribe time");

    let good_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "blind-single-star",
            "provider": "local_event",
            "source": { "topic_pattern": "devin.blind.*" },
            "match": { "conditions": [{ "field": "status", "op": "in", "value": ["completed", "failed"] }] },
            "max_triggers": 1
        }),
    )
    .expect("valid subscribe must succeed");
    assert!(good_sub["emit_hint"].as_str().unwrap_or("").contains("comm-core emit"));

    // Emit multi-segment topic against single-star subscription -> 0 matched + near_miss_hint!
    let miss_emit = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "devin.blind.opus55.done",
            "title": "opus55 done",
            "payload": { "status": "completed" }
        }),
    )
    .unwrap();
    assert_eq!(miss_emit["matched_subscriptions"], 0);
    assert!(
        miss_emit["near_miss_hint"].as_str().is_some_and(|s| s.contains("**")),
        "expected near_miss_hint suggesting **, got: {miss_emit}"
    );

    // Dry-run test_match verifies dual-root (`payload.state` & bare `state`) without mutating store
    let dry = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "test_match",
            "topic": "sandbox.run.succeeded",
            "source": { "topic_pattern": "sandbox.run.**" },
            "payload": { "state": "succeeded", "callerConversationId": caller.conversation_id },
            "match": {
                "conditions": [
                    { "field": "payload.state", "op": "eq", "value": "succeeded" },
                    { "field": "callerConversationId", "op": "eq", "value": caller.conversation_id }
                ]
            }
        }),
    )
    .unwrap();
    assert_eq!(dry["matched"], json!(true));
    assert_eq!(dry["dry_run"], json!(true));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rejects_invalid_topic_and_seed_existing_and_guards_legacy_corrupt_topic_and_backpressure_and_tick_race() {
    let dir = make_temp_dir("events-cross-guards");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-ev",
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
            "address_book_identity_bound": false,
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"],
            "allowed_channel_reads": [],
            "allowed_channel_downloads": []
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let engine = CoreEngine::build(
        store,
        cfg,
        state_dir,
        Some(DeploymentConfig {
            boards: None,
            events: Some(EventsDeploymentConfig {
                enabled: true,
                principal_ids: vec!["authorized-antigravity-host".into()],
                allowed_file_roots: vec![],
            }),
            cloud_relay: None,
            text_relay: None,
            qq_offline_alert: None,
            antigravity_recovery: None,
        }),
    )
    .unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };
    let peer = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "22222222-2222-4222-8222-222222222222".into(),
    };

    // 1) Subscribe rejects non-string/empty/conflicting topic_pattern & non-boolean seed_existing.
    let arr_topic_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-arr-topic",
            "provider": "local_event",
            "source": { "topic_pattern": ["a.*"] }
        }),
    )
    .unwrap_err();
    assert_eq!(arr_topic_err.code, "invalid_input");

    let conflict_topic_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-conflict-topic",
            "provider": "local_event",
            "source": { "topic_pattern": "a.*", "topic": "b.*" }
        }),
    )
    .unwrap_err();
    assert_eq!(conflict_topic_err.code, "invalid_input");

    let ev_file = dir.join("pool.jsonl");
    fs::write(&ev_file, "").unwrap();
    let bad_seed_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-seed-bool",
            "provider": "local_file",
            "source": { "path": ev_file.to_str().unwrap(), "format": "jsonl" },
            "seed_existing": "yes"
        }),
    )
    .unwrap_err();
    assert_eq!(bad_seed_err.code, "invalid_input");

    // Legacy corrupt row with non-string topic_pattern directly in store MUST NEVER wildcard-match!
    let legacy_owner = EventIdentity {
        machine_id: caller.machine_id.clone(),
        host: caller.host.clone(),
        surface: caller.surface.clone(),
        conversation_id: caller.conversation_id.clone(),
    };
    {
        let mut store = engine.lock_store();
        store
            .create_event_subscription(
                EventSubscriptionCreate {
                    owner: legacy_owner.clone(),
                    owner_principal_id: Some(principal.id.clone()),
                    alias: "legacy-corrupt-local".into(),
                    provider: EventProvider::LocalEvent,
                    source: json!({ "topic_pattern": ["a.*"] }),
                    source_key: "local_event:legacy-corrupt-1".into(),
                    targets: vec![EventTarget::Conversation { identity: legacy_owner.clone() }],
                    dedupe_key: None,
                    cursor: Some(json!({})),
                    next_poll_at: Some(0),
                    poll_state: None,
                    max_subscriptions_per_owner: Some(64),
                    options: Default::default(),
                },
                1_000,
            )
            .unwrap();
        store
            .create_event_subscription(
                EventSubscriptionCreate {
                    owner: legacy_owner.clone(),
                    owner_principal_id: Some(principal.id.clone()),
                    alias: "legacy-corrupt-hook".into(),
                    provider: EventProvider::Webhook,
                    source: json!({ "topic_pattern": ["hook.*"] }),
                    source_key: "webhook:legacy-corrupt-2".into(),
                    targets: vec![EventTarget::Conversation { identity: legacy_owner.clone() }],
                    dedupe_key: None,
                    cursor: Some(json!({})),
                    next_poll_at: Some(0),
                    poll_state: None,
                    max_subscriptions_per_owner: Some(64),
                    options: Default::default(),
                },
                1_000,
            )
            .unwrap();
    }
    let emit_res = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "unrelated.topic",
            "title": "must not hit corrupt legacy sub",
            "payload": {}
        }),
    )
    .unwrap();
    assert_eq!(emit_res["matched_subscriptions"], 0);
    let hook_hits = ingest_external_webhook_event(
        &engine,
        "hook.anything",
        "must not hit corrupt webhook",
        "summary",
        "evt-corrupt-1",
        json!({}),
    );
    assert_eq!(hook_hits, 0);

    // 2) `when_idle` + 2 targets with 240/256 pending deliveries: headroom is 8 events.
    //    Appending 12 matching JSONL lines must commit 8 without `event_backpressure` bounce,
    //    then 0-capacity pull leaves cursor untouched, and after draining deliveries the remaining 4 commit!
    let bp_file = dir.join("bp.jsonl");
    fs::write(&bp_file, "").unwrap();
    let bp_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bp-two-targets",
            "provider": "local_file",
            "source": { "path": bp_file.to_str().unwrap(), "format": "jsonl", "topic": "bp.job" },
            "targets": [caller, peer],
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let bp_sub_id = bp_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    let bp_rev = bp_sub["subscription"]["revision"].as_i64().unwrap();

    // Seed 120 events * 2 targets = 240 pending deliveries directly into store.
    {
        let mut store = engine.lock_store();
        let seed_events: Vec<EventInput> = (0..120)
            .map(|i| EventInput {
                external_event_id: format!("seed-bp-{i}"),
                topic: "bp.job".into(),
                title: format!("seed {i}"),
                summary: "seed".into(),
                payload: json!({ "idx": i }),
                trace_id: None,
                hop_count: 0,
                occurred_at: Some(EventTime::UnixMillis(2_000 + i)),
            })
            .collect();
        let seeded = store
            .record_matched_events_and_advance_cursor(
                EventRecordBatch {
                    subscription_id: bp_sub_id.clone(),
                    expected_revision: bp_rev,
                    events: seed_events,
                    ..Default::default()
                },
                3_000,
            )
            .unwrap();
        assert_eq!(seeded.deliveries, 240);
    }

    // Append 12 new lines to JSONL file.
    let mut lines = String::new();
    for i in 0..12 {
        lines.push_str(&format!("{{\"event_id\":\"live-{i}\",\"job\":{i}}}\n"));
    }
    fs::write(&bp_file, &lines).unwrap();

    // First pull_now must commit exactly 8 events (16 deliveries -> 256/256) without error!
    let pull1 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": bp_sub_id }),
    )
    .expect("headroom=8 must pull 8 events cleanly instead of bouncing 16 on event_backpressure");
    assert_eq!(pull1["recorded_events"], 8);
    assert_eq!(pull1["queued_deliveries"], 16);

    let cursor_at_full = {
        let store = engine.lock_store();
        store.get_event_subscription_by_id(&bp_sub_id).unwrap().unwrap().cursor
    };
    // Second pull_now at 0 headroom must NOT advance file cursor and must return 0.
    let pull2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": bp_sub_id }),
    )
    .unwrap();
    assert_eq!(pull2["recorded_events"], 0);
    let cursor_after_zero = {
        let store = engine.lock_store();
        store.get_event_subscription_by_id(&bp_sub_id).unwrap().unwrap().cursor
    };
    assert_eq!(cursor_after_zero, cursor_at_full, "0 headroom must leave cursor untouched");

    // Settle 16 pending deliveries (8 events * 2 targets) to free headroom, then pull remaining 4!
    {
        let mut store = engine.lock_store();
        let claims = store.claim_ready_event_deliveries(chrono::Utc::now().timestamp_millis() + 60_000, 16).unwrap();
        assert!(!claims.is_empty());
        let leases: Vec<_> = claims.into_iter().map(|c| c.lease).collect();
        store
            .mark_event_delivery_results(
                EventDeliverySettlement {
                    leases,
                    outcome: EventDeliveryOutcome::Accepted,
                    core_message_id: Some("msg-drain".into()),
                    next_retry_at: None,
                    error: None,
                    permanent: false,
                },
                chrono::Utc::now().timestamp_millis() + 60_000,
            )
            .unwrap();
    }
    let pull3 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": bp_sub_id }),
    )
    .unwrap();
    assert_eq!(pull3["recorded_events"], 4, "remaining 4 lines must be read once headroom frees up");

    // 3) Re-fetching inside serialized poll prevents stale tick from overwriting a newer `pull_now` cursor.
    let race_file = dir.join("race.jsonl");
    fs::write(&race_file, "").unwrap();
    let race_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "race-check",
            "provider": "local_file",
            "source": { "path": race_file.to_str().unwrap(), "format": "jsonl" },
            "notify_mode": "silent"
        }),
    )
    .unwrap();
    let race_id = race_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    fs::write(&race_file, "{\"event_id\":\"r1\",\"v\":1}\n").unwrap();
    let r_pull = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": race_id }),
    )
    .unwrap();
    assert_eq!(r_pull["recorded_events"], 1);
    let cursor_after_pull = {
        let store = engine.lock_store();
        store.get_event_subscription_by_id(&race_id).unwrap().unwrap().cursor
    };
    // Background tick runs right after pull_now: next_poll_at is in the future so it must NOT regress cursor.
    tick_events_once(&engine).await;
    let cursor_after_tick = {
        let store = engine.lock_store();
        store.get_event_subscription_by_id(&race_id).unwrap().unwrap().cursor
    };
    assert_eq!(cursor_after_tick, cursor_after_pull);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn adversarial_hard_link_state_dir_cred_guard_one_shot_expiry_resume_emit_isolation_and_cli_e2e() {
    let dir = make_temp_dir("adv-r1-guards");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let board_secret_dir = state_dir.join("boards").join("b-secret").join("files");
    fs::create_dir_all(&board_secret_dir).unwrap();
    let board_secret_file = board_secret_dir.join("private.txt");
    fs::write(&board_secret_file, b"board private secret").unwrap();

    // 1) Hard-link bypass against `.env` & core self-config (`active-service.config.json`) MUST be blocked!
    let env_file = dir.join(".env");
    fs::write(&env_file, b"API_KEY=secret").unwrap();
    let hardlink_alias = dir.join("innocent-looking.txt");
    fs::hard_link(&env_file, &hardlink_alias).unwrap();
    let hl_err = open_validated_regular_file(
        hardlink_alias.to_str().unwrap(),
        &[],
        &[],
        1024 * 1024,
        false,
    )
    .err()
    .expect("hard-link alias to .env MUST be blocked");
    assert_eq!(hl_err.code, "forbidden");
    assert_eq!(hl_err.reason_code.as_deref(), Some("symlink_not_allowed"));

    let active_cfg_file = dir.join("active-service.config.json");
    fs::write(&active_cfg_file, b"{\"token\":\"secret\"}").unwrap();
    let cfg_err = open_validated_regular_file(
        active_cfg_file.to_str().unwrap(),
        &[],
        &[],
        1024 * 1024,
        false,
    )
    .err()
    .expect("active-service.config.json MUST be blocked by sensitive blacklist");
    assert_eq!(cfg_err.code, "forbidden");
    assert_eq!(cfg_err.reason_code.as_deref(), Some("sensitive_path_blocked"));

    // Build engine with empty allowed_file_roots
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let tok = "adv-cli-synthetic-token";
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": tok,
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
            "address_book_identity_bound": false,
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"],
            "allowed_channel_reads": [],
            "allowed_channel_downloads": []
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let engine = CoreEngine::build(
        store,
        cfg,
        state_dir.clone(),
        Some(DeploymentConfig {
            boards: None,
            events: Some(EventsDeploymentConfig {
                enabled: true,
                principal_ids: vec!["authorized-antigravity-host".into()],
                allowed_file_roots: vec![],
            }),
            cloud_relay: None,
            text_relay: None,
            qq_offline_alert: None,
            antigravity_recovery: None,
        }),
    )
    .unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };
    let peer = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "22222222-2222-4222-8222-222222222222".into(),
    };

    // 2) `local_file` MUST reject watching core `state_dir` / other board private files!
    let watch_state_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "spy-board",
            "provider": "local_file",
            "source": { "path": board_secret_file.to_str().unwrap(), "format": "text_lines" },
            "seed_existing": false
        }),
    )
    .unwrap_err();
    assert_eq!(watch_state_err.code, "forbidden");
    assert_eq!(watch_state_err.reason_code.as_deref(), Some("private_storage_blocked"));

    // 3) `hop_count < 0` MUST be rejected at `emit`.
    let neg_hop_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "neg.hop",
            "title": "bad",
            "hop_count": -1
        }),
    )
    .unwrap_err();
    assert_eq!(neg_hop_err.code, "invalid_input");

    // 4) `max_triggers=1` delivery expiry auto-completes to Paused AND `resume` rejects reviving zombie!
    let exp_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "oneshot-exp",
            "provider": "local_event",
            "source": { "topic_pattern": "exp.once" },
            "max_triggers": 1,
            "ttl_ms": 60_000,
            "coalesce_ms": 5_000
        }),
    )
    .unwrap();
    let exp_sid = exp_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    let emitted = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "emit", "topic": "exp.once", "title": "fire" }),
    )
    .unwrap();
    assert_eq!(emitted["matched_subscriptions"], 1);
    // Advance clock past TTL before claiming -> `expire_unbatched` must expire AND auto-complete!
    {
        let mut store = engine.lock_store();
        let future_ms = chrono::Utc::now().timestamp_millis() + 120_000;
        let claims = store.claim_ready_event_deliveries(future_ms, 16).unwrap();
        assert!(claims.is_empty());
        let sub_after = store.get_event_subscription_by_id(&exp_sid).unwrap().unwrap();
        assert_eq!(sub_after.status, EventSubscriptionStatus::Paused);
        assert_eq!(sub_after.match_state["auto_completed"], json!(true));
    }
    let resume_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "resume", "subscription_id": exp_sid }),
    )
    .unwrap_err();
    assert_eq!(resume_err.code, "event_subscription_completed");

    // 5) `emit` MUST NOT abort unrelated subscriber when an earlier subscriber is in backpressure!
    let full_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "aaa-full-sub",
            "provider": "local_event",
            "source": { "topic_pattern": "shared.ping" },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let full_sid = full_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    let full_rev = full_sub["subscription"]["revision"].as_i64().unwrap();
    {
        let mut store = engine.lock_store();
        let fill: Vec<EventInput> = (0..256)
            .map(|i| EventInput {
                external_event_id: format!("fill-{i}"),
                topic: "shared.ping".into(),
                title: format!("f{i}"),
                summary: "".into(),
                payload: json!({}),
                trace_id: None,
                hop_count: 0,
                occurred_at: Some(EventTime::UnixMillis(5_000 + i)),
            })
            .collect();
        store
            .record_matched_events_and_advance_cursor(
                EventRecordBatch {
                    subscription_id: full_sid,
                    expected_revision: full_rev,
                    events: fill,
                    ..Default::default()
                },
                6_000,
            )
            .unwrap();
    }
    let _healthy_sub = handle_events_tool(
        &engine,
        &principal,
        &peer,
        &json!({
            "action": "subscribe",
            "alias": "zzz-healthy-sub",
            "provider": "local_event",
            "source": { "topic_pattern": "shared.ping" },
            "notify_mode": "silent"
        }),
    )
    .unwrap();
    let emit_shared = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "emit", "topic": "shared.ping", "title": "must reach healthy peer" }),
    )
    .expect("emit must skip backpressured sub and still deliver to healthy peer");
    assert_eq!(emit_shared["matched_subscriptions"], 1);
    assert_eq!(emit_shared["skipped_backpressure"], 1);

    // 6) Self-reference follow-up `in_reply_to` auto-softens to `reference_message_id` instead of `invalid_reply`.
    let first_msg = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": peer,
            "text": "initial note",
            "dedupe_key": "self-ref-first"
        }),
    )
    .await
    .unwrap();
    let first_id = first_msg["message"]["message_id"].as_str().unwrap().to_string();
    let followup = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": peer,
            "text": "self follow-up",
            "in_reply_to": first_id,
            "dedupe_key": "self-ref-second"
        }),
    )
    .await
    .expect("self-reference follow-up must soften to reference_message_id");
    assert!(followup["message"]["envelope"]["in_reply_to"].is_null());
    assert_eq!(
        followup["message"]["envelope"]["reference_message_id"],
        json!(first_id)
    );

    // 7) Real HTTP server + `comm_core::emit_cli::run` end-to-end test!
    let server = comm_core::serve::http::RunningMcpHttpServer::bind(
        0,
        vec![comm_core::serve::http::PrincipalCredential::from_plain(
            "authorized-antigravity-host",
            tok,
        )
        .unwrap()],
        std::sync::Arc::new(comm_core::serve::engine::EngineToolAdapter(
            std::sync::Arc::clone(&engine),
        )),
    )
    .await
    .unwrap();
    let cli_rc_ok = comm_core::emit_cli::run(comm_core::emit_cli::EmitArgs {
        topic: "shared.ping".into(),
        title: Some("from-cli".into()),
        summary: "ok".into(),
        payload: Some("{\"src\":\"cli\"}".into()),
        payload_file: None,
        event_id: None,
        trace_id: None,
        hop_count: 0,
        machine_id: Some("development".into()),
        caller_host: Some("antigravity".into()),
        caller_surface: Some("desktop".into()),
        caller_id: "cli-test-emitter".into(),
        url: Some(server.url.clone()),
        token: Some(tok.into()),
        endpoint_file: None,
        config_file: None,
        principal_id: None,
        timeout_ms: 5_000,
    })
    .await;
    assert_eq!(cli_rc_ok, 0, "valid emit_cli call against real HTTP server must return 0");

    let cli_rc_bad_url = comm_core::emit_cli::run(comm_core::emit_cli::EmitArgs {
        topic: "shared.ping".into(),
        title: None,
        summary: String::new(),
        payload: None,
        payload_file: None,
        event_id: None,
        trace_id: None,
        hop_count: 0,
        machine_id: None,
        caller_host: None,
        caller_surface: None,
        caller_id: "cli-test-emitter".into(),
        url: Some("https://example.com/mcp".into()),
        token: Some("tok".into()),
        endpoint_file: None,
        config_file: None,
        principal_id: None,
        timeout_ms: 5_000,
    })
    .await;
    assert_eq!(cli_rc_bad_url, 2, "non-loopback URL must be refused with exit code 2");

    let cli_rc_neg_hop = comm_core::emit_cli::run(comm_core::emit_cli::EmitArgs {
        topic: "shared.ping".into(),
        title: None,
        summary: String::new(),
        payload: None,
        payload_file: None,
        event_id: None,
        trace_id: None,
        hop_count: -1,
        machine_id: None,
        caller_host: None,
        caller_surface: None,
        caller_id: "cli-test-emitter".into(),
        url: Some(server.url.clone()),
        token: Some(tok.into()),
        endpoint_file: None,
        config_file: None,
        principal_id: None,
        timeout_ms: 5_000,
    })
    .await;
    assert_eq!(cli_rc_neg_hop, 2, "negative hop_count must be refused with exit code 2");

    server.close_and_wait().await;
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn max_triggers_pre_dedupes_intra_page_and_cross_page_replays_and_allows_pause_resume_while_draining() {
    let dir = make_temp_dir("codex-p1-replay-drain");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-p1",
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
            "address_book_identity_bound": false,
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"],
            "allowed_channel_reads": [],
            "allowed_channel_downloads": []
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let engine = CoreEngine::build(
        store,
        cfg,
        state_dir,
        Some(DeploymentConfig {
            boards: None,
            events: Some(EventsDeploymentConfig {
                enabled: true,
                principal_ids: vec!["authorized-antigravity-host".into()],
                allowed_file_roots: vec![],
            }),
            cloud_relay: None,
            text_relay: None,
            qq_offline_alert: None,
            antigravity_recovery: None,
        }),
    )
    .unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "11111111-1111-4111-8111-111111111111".into(),
    };

    // Case A: intra-page replay [A, A, B] with max_triggers=2 MUST record both A and B (2 events)!
    let intra_file = dir.join("intra.jsonl");
    fs::write(&intra_file, "").unwrap();
    let intra_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "intra-replay",
            "provider": "local_file",
            "source": { "path": intra_file.to_str().unwrap(), "format": "jsonl", "topic": "rep.intra" },
            "notify_mode": "silent",
            "max_triggers": 2
        }),
    )
    .unwrap();
    let intra_sid = intra_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    fs::write(
        &intra_file,
        "{\"event_id\":\"ev-A\",\"v\":1}\n{\"event_id\":\"ev-A\",\"v\":1}\n{\"event_id\":\"ev-B\",\"v\":2}\n",
    )
    .unwrap();
    let intra_pull = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": intra_sid }),
    )
    .unwrap();
    assert_eq!(
        intra_pull["recorded_events"], 2,
        "intra-page duplicate A must NOT steal max_triggers quota from distinct B"
    );
    let intra_after = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "get", "subscription_id": intra_sid }),
    )
    .unwrap();
    assert_eq!(intra_after["subscription"]["status"], "paused");
    assert_eq!(intra_after["subscription"]["match_state"]["auto_completed"], json!(true));

    // Case B: cross-page replay (page 1 records A; page 2 after truncate/restart replays A then B) with max_triggers=2 MUST record B!
    let cross_file = dir.join("cross.jsonl");
    fs::write(&cross_file, "").unwrap();
    let cross_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "cross-replay",
            "provider": "local_file",
            "source": { "path": cross_file.to_str().unwrap(), "format": "jsonl", "topic": "rep.cross" },
            "notify_mode": "silent",
            "max_triggers": 2
        }),
    )
    .unwrap();
    let cross_sid = cross_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    fs::write(&cross_file, "{\"event_id\":\"ev-A\",\"v\":1}\n").unwrap();
    let p1 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": cross_sid }),
    )
    .unwrap();
    assert_eq!(p1["recorded_events"], 1);
    // Simulate file rewrite/replay containing A again followed by B (remaining quota = 1)
    fs::write(
        &cross_file,
        "{\"event_id\":\"ev-A\",\"v\":1}\n{\"event_id\":\"ev-B\",\"v\":2}\n",
    )
    .unwrap();
    let p2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pull_now", "subscription_id": cross_sid }),
    )
    .unwrap();
    assert_eq!(
        p2["recorded_events"], 1,
        "cross-page replayed A must be pre-skipped so B gets the remaining trigger slot"
    );
    let cross_events = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "read_events", "subscription_id": cross_sid }),
    )
    .unwrap();
    let ids: Vec<&str> = cross_events["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["external_event_id"].as_str())
        .collect();
    assert!(ids.contains(&"ev-A") && ids.contains(&"ev-B"), "expected both ev-A and ev-B, got {ids:?}");

    // Case C: max_triggers=1 hit with pending delivery -> manual pause -> resume MUST succeed (keeps intake sealed)
    // -> drains pending delivery -> auto_completes -> subsequent resume MUST reject `event_subscription_completed`!
    let drain_sub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "drain-pause-resume",
            "provider": "local_event",
            "source": { "topic_pattern": "drain.once" },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0,
            "max_triggers": 1
        }),
    )
    .unwrap();
    let drain_sid = drain_sub["subscription"]["subscription_id"].as_str().unwrap().to_string();
    let emit1 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "emit", "topic": "drain.once", "title": "first" }),
    )
    .unwrap();
    assert_eq!(emit1["matched_subscriptions"], 1);

    // Pause while delivery is still pending (intake_exhausted=true, auto_completed=false)
    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pause", "subscription_id": drain_sid }),
    )
    .unwrap();

    // Resume MUST succeed so pending delivery can be claimed, while keeping intake sealed!
    let resumed = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "resume", "subscription_id": drain_sid }),
    )
    .expect("resume while intake_exhausted with pending deliveries must succeed to drain old delivery");
    assert_eq!(resumed["subscription"]["status"], "active");
    assert!(
        resumed["subscription"]["next_poll_at"].as_i64().unwrap() > 1_000_000_000_000,
        "resuming an intake-exhausted subscription must keep polling sealed"
    );

    // New emit while resumed for draining MUST NOT be ingested!
    let emit2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "emit", "topic": "drain.once", "title": "second must not ingest" }),
    )
    .unwrap();
    assert_eq!(emit2["matched_subscriptions"], 0);

    // Drain & settle the original pending delivery -> auto_completes to paused
    {
        let mut store = engine.lock_store();
        let now_ms = chrono::Utc::now().timestamp_millis() + 5_000;
        let claims = store.claim_ready_event_deliveries(now_ms, 16).unwrap();
        assert_eq!(claims.len(), 1);
        store
            .mark_event_delivery_results(
                EventDeliverySettlement {
                    leases: vec![claims[0].lease.clone()],
                    outcome: EventDeliveryOutcome::Accepted,
                    core_message_id: Some("msg-drained".into()),
                    next_retry_at: None,
                    error: None,
                    permanent: false,
                },
                now_ms + 100,
            )
            .unwrap();
    }

    // Now that all deliveries settled and auto_completed=true, resume MUST reject `event_subscription_completed`!
    let post_done_resume = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "resume", "subscription_id": drain_sid }),
    )
    .unwrap_err();
    assert_eq!(post_done_resume.code, "event_subscription_completed");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_codex_adversarial_regressions_all_six_p1_and_details() {
    use comm_core::serve::engine::errors::EngineError;
    use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
    use comm_core::serve::engine::local_file_provider::{
        poll_local_file_with_options, seed_local_file_with_blocked,
    };
    use comm_core::serve::engine::relay_bridge::parse_peer_inbound_policy;
    use comm_core::serve::relay::{
        FallbackPolicy, FallbackRelayTransport, RelayAttachmentRef, RelayBackend, RelayFuture,
        RelayInboundEvent, RelayPollKind,
    };
    use std::sync::{Arc, Mutex};
    use tokio_util::sync::CancellationToken;

    let dir = make_temp_dir("r2-all");
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "adapters": [],
        "principals": [{
            "id": "authorized-ag",
            "token": "tok-r2-ag",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "stub-ag",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        events: Some(EventsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-ag".into()],
            allowed_file_roots: vec![],
        }),
        ..DeploymentConfig::default()
    };
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg.clone(), state_dir.clone(), Some(deployment)).unwrap();
    let principal = cfg.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: "conv-r2-sender".into(),
    };
    let peer_a = json!({ "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "conv-r2-peer-a" });
    let peer_b = json!({ "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "conv-r2-peer-b" });

    // =========================================================================
    // 1. P1-1: 400-char Chinese title emit persists cleanly & reads back;
    //    reserved `internal:` event_id rejected upfront instead of silent 0-match;
    //    store failure on one subscription surfaces `event_emit_partial_failure`
    //    preserving event_id and already-matched count.
    // =========================================================================
    let sub_cn = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "cn-title-sub",
            "provider": "local_event",
            "source": { "topic_pattern": "cn.**" },
            "notify_mode": "silent"
        }),
    )
    .unwrap();
    let sub_cn_id = sub_cn["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    let cn_title_400: String = "汉".repeat(400); // 400 chars = 1200 UTF-8 bytes (> old 1024 byte cap!)
    assert_eq!(cn_title_400.chars().count(), 400);
    assert_eq!(cn_title_400.len(), 1200);
    let emit_cn = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "cn.long.title",
            "title": cn_title_400,
            "summary": "测".repeat(1500), // 4500 bytes (> old 4096 byte cap!)
            "event_id": "evt-cn-400-ok"
        }),
    )
    .expect("400-char Chinese title must persist instead of being silently swallowed");
    assert_eq!(emit_cn["matched_subscriptions"], 1);
    let read_cn = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "read_events", "subscription_id": sub_cn_id }),
    )
    .unwrap();
    assert_eq!(read_cn["events"].as_array().unwrap().len(), 1);
    assert_eq!(read_cn["events"][0]["title"].as_str().unwrap(), cn_title_400);

    // 90-Hanzi Chinese topic (`cn.` + 90 chars = 93 chars / 273 UTF-8 bytes > 256B!) MUST match `cn.**` and persist!
    let cn_topic_273b = format!("cn.{}", "中".repeat(90));
    assert_eq!(cn_topic_273b.chars().count(), 93);
    assert_eq!(cn_topic_273b.len(), 273);
    let emit_cn_topic = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": cn_topic_273b,
            "title": "中文长主题实测",
            "event_id": "evt-cn-topic-273b"
        }),
    )
    .expect("93-char/273-byte Chinese topic must match cn.**");
    assert_eq!(emit_cn_topic["matched_subscriptions"], 1);
    let read_cn_topic = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "read_events", "subscription_id": sub_cn_id }),
    )
    .unwrap();
    assert!(read_cn_topic["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["external_event_id"] == "evt-cn-topic-273b" && e["topic"] == cn_topic_273b));

    // Subscription with >256B or control-char `allowed_emitters` MUST fail upfront at subscribe time
    let bad_emitter_len = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-emitter-len",
            "provider": "local_event",
            "source": { "topic_pattern": "cn.*", "allowed_emitters": ["a".repeat(257)] }
        }),
    )
    .unwrap_err();
    assert_eq!(bad_emitter_len.code, "invalid_input");

    let bad_emitter_ctrl = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-emitter-ctrl",
            "provider": "local_event",
            "source": { "topic_pattern": "cn.*", "allowed_emitters": ["codex:bad\nid"] }
        }),
    )
    .unwrap_err();
    assert_eq!(bad_emitter_ctrl.code, "invalid_input");

    // Trailing/leading ASCII control chars (e.g. `\n` / `\t`) MUST also be rejected on raw string
    let bad_emitter_trail_ctrl = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-emitter-trail-ctrl",
            "provider": "local_event",
            "source": { "topic_pattern": "cn.*", "allowed_emitters": ["codex:ok\n"] }
        }),
    )
    .unwrap_err();
    assert_eq!(bad_emitter_trail_ctrl.code, "invalid_input");

    // Reserved `internal:` event_id MUST fail upfront with invalid_input, NEVER silent 0 match
    let reserved_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "cn.long.title",
            "title": "reserved id check",
            "event_id": "internal:spoofed"
        }),
    )
    .unwrap_err();
    assert_eq!(reserved_err.code, "invalid_input");

    // Partial write failure across two matching subscriptions MUST surface `event_emit_partial_failure`
    // while keeping the succeeded subscription & preserving the original `event_id` in details!
    let sub_fail = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "cn-partial-fail-sub",
            "provider": "local_event",
            "source": { "topic_pattern": "cn.partial.*" },
            "notify_mode": "silent"
        }),
    )
    .unwrap();
    let sub_fail_id = sub_fail["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
        conn.execute(
            &format!(
                "CREATE TRIGGER fail_one_sub BEFORE INSERT ON event_records \
                 WHEN NEW.subscription_id = '{sub_fail_id}' \
                 BEGIN SELECT RAISE(ABORT, 'simulated_store_write_error'); END;"
            ),
            [],
        )
        .unwrap();
    }
    let partial_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "cn.partial.hit",
            "title": "partial failure propagation test",
            "event_id": "evt-partial-preserve-id"
        }),
    )
    .unwrap_err();
    assert_eq!(partial_err.code, "event_emit_partial_failure");
    let pdet = partial_err.details.as_ref().expect("partial failure must carry details");
    assert_eq!(pdet["event_id"], "evt-partial-preserve-id");
    assert_eq!(pdet["matched_subscriptions"], 1);
    assert_eq!(pdet["failed_subscriptions"], 1);
    {
        let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
        conn.execute("DROP TRIGGER IF EXISTS fail_one_sub", []).unwrap();
    }
    // Verify the healthy subscription (`sub_cn_id`) indeed persisted the event
    let read_after_partial = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "read_events", "subscription_id": sub_cn_id }),
    )
    .unwrap();
    assert!(read_after_partial["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["external_event_id"] == "evt-partial-preserve-id"));

    // =========================================================================
    // 2. P1-2: `local_event` strict source key allowlist (rejects typos like
    //    `topic_patterns` / `allowed_emitter` & omitted topic_pattern; accepts explicit "**")
    // =========================================================================
    let typo_topic = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "typo-topic-patterns",
            "provider": "local_event",
            "source": { "topic_patterns": "job.*" }
        }),
    )
    .unwrap_err();
    assert_eq!(typo_topic.code, "invalid_input");
    assert!(typo_topic.message.contains("topic_patterns"));

    let typo_emitter = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "typo-emitter",
            "provider": "local_event",
            "source": { "topic_pattern": "job.*", "allowed_emitter": ["antigravity:*"] }
        }),
    )
    .unwrap_err();
    assert_eq!(typo_emitter.code, "invalid_input");
    assert!(typo_emitter.message.contains("allowed_emitter"));

    let missing_topic = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "empty-source-local-event",
            "provider": "local_event",
            "source": {}
        }),
    )
    .unwrap_err();
    assert_eq!(missing_topic.code, "invalid_input");
    assert!(missing_topic.message.contains("**"));

    // test_match inline source typo also rejected
    let tm_typo = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "test_match",
            "topic": "job.done",
            "source": { "topic_patterns": "job.*" }
        }),
    )
    .unwrap_err();
    assert_eq!(tm_typo.code, "invalid_input");

    // Explicit "**" works as catch-all
    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "catch-all-explicit",
            "provider": "local_event",
            "source": { "topic_pattern": "**" },
            "notify_mode": "silent"
        }),
    )
    .unwrap();

    // =========================================================================
    // 3. P1-4: Soft `reference_message_id` included in single & batch auto-dedupe
    //    and payload_hash (only when present, preserving plain retry compatibility)
    // =========================================================================
    // Plain sends without reference_message_id still deduplicate in same minute
    let plain_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "收到" }),
    )
    .await
    .unwrap();
    let plain_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "收到" }),
    )
    .await
    .unwrap();
    assert_eq!(plain_1["duplicate"], false);
    assert_eq!(plain_2["duplicate"], true);
    assert_eq!(plain_1["message"]["message_id"], plain_2["message"]["message_id"]);

    // Same text ("收到") in same minute with DIFFERENT reference_message_id -> distinct messages!
    let ref_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "收到", "reference_message_id": "orig-task-1" }),
    )
    .await
    .unwrap();
    let ref_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "收到", "reference_message_id": "orig-task-2" }),
    )
    .await
    .unwrap();
    assert_eq!(ref_1["duplicate"], false);
    assert_eq!(ref_2["duplicate"], false);
    assert_ne!(ref_1["message"]["message_id"], ref_2["message"]["message_id"]);

    // Explicit same dedupe_key with changed reference_message_id -> dedupe_conflict
    let _explicit_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "确认", "dedupe_key": "explicit-soft-ref-k1", "reference_message_id": "ref-A" }),
    )
    .await
    .unwrap();
    let explicit_conflict = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": peer_a, "text": "确认", "dedupe_key": "explicit-soft-ref-k1", "reference_message_id": "ref-B" }),
    )
    .await
    .unwrap_err();
    assert_eq!(explicit_conflict.code, "dedupe_conflict");

    // Batch send: same text with different reference_message_id -> distinct batch_id; explicit same key -> conflict
    let batch_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a, peer_b], "text": "收到", "reference_message_id": "batch-ref-1" }),
    )
    .await
    .unwrap();
    let batch_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a, peer_b], "text": "收到", "reference_message_id": "batch-ref-2" }),
    )
    .await
    .unwrap();
    assert_eq!(batch_1["duplicate"], false);
    assert_eq!(batch_2["duplicate"], false);
    assert_ne!(batch_1["batch_id"], batch_2["batch_id"]);

    let _batch_k1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a, peer_b], "text": "批量确认", "dedupe_key": "batch-soft-k1", "reference_message_id": "bref-1" }),
    )
    .await
    .unwrap();
    let batch_conflict = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a, peer_b], "text": "批量确认", "dedupe_key": "batch-soft-k1", "reference_message_id": "bref-2" }),
    )
    .await
    .unwrap_err();
    assert_eq!(batch_conflict.code, "dedupe_conflict");

    // Batch single-recipient self-reference normalization:
    // Using `in_reply_to: <self_sent_id>` vs explicit `reference_message_id: <self_sent_id>`
    // with `targets: [peer_a]` MUST normalize identically BEFORE computing batch dedupe/hash!
    let self_orig_id = plain_1["message"]["message_id"].as_str().unwrap().to_string();
    let batch_self_auto_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a], "text": "批量自引用跟进", "in_reply_to": self_orig_id }),
    )
    .await
    .unwrap();
    let batch_self_auto_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a], "text": "批量自引用跟进", "reference_message_id": self_orig_id }),
    )
    .await
    .unwrap();
    assert_eq!(batch_self_auto_1["duplicate"], false);
    assert_eq!(
        batch_self_auto_2["duplicate"], true,
        "equivalent self in_reply_to vs reference_message_id in single-target batch must deduplicate!"
    );
    assert_eq!(batch_self_auto_1["batch_id"], batch_self_auto_2["batch_id"]);

    let batch_self_exp_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a], "text": "批量显式键自引用", "dedupe_key": "batch-self-norm-k1", "in_reply_to": self_orig_id }),
    )
    .await
    .unwrap();
    let batch_self_exp_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "targets": [peer_a], "text": "批量显式键自引用", "dedupe_key": "batch-self-norm-k1", "reference_message_id": self_orig_id }),
    )
    .await
    .expect("equivalent explicit-dedupe batch self in_reply_to vs reference_message_id must NOT conflict");
    assert_eq!(batch_self_exp_2["duplicate"], true);
    assert_eq!(batch_self_exp_1["batch_id"], batch_self_exp_2["batch_id"]);

    // Verify `qq-staged-attachments` inside core state_dir is blocked from `local_file` watching
    let qq_stage_watch = state_dir.join("qq-staged-attachments").join("staged.jsonl");
    let qq_stage_err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "block-qq-staged",
            "provider": "local_file",
            "source": { "path": qq_stage_watch.to_string_lossy(), "format": "jsonl" }
        }),
    )
    .unwrap_err();
    assert_eq!(qq_stage_err.code, "forbidden");
    assert_eq!(qq_stage_err.reason_code.as_deref(), Some("private_storage_blocked"));

    // =========================================================================
    // 4. P1-5: `parse_peer_inbound_policy` + REAL `ingest_relay_inbound_event`
    //    snapshot_query 4-state authorization verification (omitted inherits,
    //    explicit `[]` denies, malformed type denies, malformed caller entry denies)
    // =========================================================================
    struct CaptureBridge {
        sent: Arc<Mutex<Vec<RelaySendRequest>>>,
    }
    impl RelayBridge for CaptureBridge {
        fn send_frame(
            &self,
            request: RelaySendRequest,
        ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
            let sent = Arc::clone(&self.sent);
            Box::pin(async move {
                sent.lock().unwrap().push(request);
                Ok(RelaySendResult {
                    relay_id: "r-cap".into(),
                    transport_mode: "cloud".into(),
                    node_id: None,
                    bundle_id: None,
                })
            })
        }
        fn query_remote_status(
            &self,
            _machine_id: &str,
            _target: &StoreIdentity,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
        }
        fn query_remote_list(
            &self,
            _machine_id: &str,
            _host: &str,
            _surface: &str,
            _limit: usize,
            _query: Option<&str>,
            _cursor: Option<&str>,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
        }
        fn query_remote_snapshot(
            &self,
            _machine_id: &str,
            _caller: &StoreIdentity,
            _target: &StoreIdentity,
            _last_rounds: usize,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
        }
    }
    let captured = Arc::new(Mutex::new(Vec::<RelaySendRequest>::new()));
    engine.attach_relay_bridge(Arc::new(CaptureBridge {
        sent: Arc::clone(&captured),
    }));

    let make_snapshot_event = |req_id: &str, caller_cid: &str| RelayInboundEvent {
        relay_id: format!("in-{req_id}"),
        from_machine: "training".into(),
        op: "snapshot_query".into(),
        seq: 1,
        frame: json!({
            "source": format!("codex/desktop/{caller_cid}"),
            "meta": {
                "request_id": req_id,
                "caller": { "machine_id": "training", "host": "codex", "surface": "desktop", "conversation_id": caller_cid },
                "target": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "conv-local-1" },
                "last_rounds": 3
            }
        }),
        attachments: vec![],
        received_at: chrono::Utc::now().to_rfc3339(),
        transport_mode: "cloud".into(),
    };

    // Case A: omitted snapshot_permissions -> inherits inbound_scopes (passes auth check, NOT forbidden!)
    let pol_omit = parse_peer_inbound_policy(
        &json!({ "inbound_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }] }),
        "development",
        "training",
    );
    assert!(pol_omit.snapshot_scopes.is_none());
    let mut map_a = std::collections::HashMap::new();
    map_a.insert("training".into(), pol_omit);
    engine.set_relay_peer_policies(map_a);
    captured.lock().unwrap().clear();
    ingest_relay_inbound_event(&engine, make_snapshot_event("req-omit", "remote-c1")).await;
    {
        let frames = captured.lock().unwrap();
        assert_eq!(frames.len(), 1);
        assert_ne!(
            frames[0].meta.pointer("/error/code").and_then(Value::as_str),
            Some("forbidden"),
            "omitted snapshot_permissions must inherit inbound_scopes and pass authorization"
        );
    }

    // Case B: explicit snapshot_permissions: [] -> forbidden
    let pol_empty = parse_peer_inbound_policy(
        &json!({
            "inbound_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "snapshot_permissions": []
        }),
        "development",
        "training",
    );
    assert_eq!(pol_empty.snapshot_scopes.as_ref().map(Vec::len), Some(0));
    let mut map_b = std::collections::HashMap::new();
    map_b.insert("training".into(), pol_empty);
    engine.set_relay_peer_policies(map_b);
    captured.lock().unwrap().clear();
    ingest_relay_inbound_event(&engine, make_snapshot_event("req-empty", "remote-c1")).await;
    assert_eq!(
        captured.lock().unwrap()[0].meta.pointer("/error/code").and_then(Value::as_str),
        Some("forbidden")
    );

    // Case C: explicit snapshot_permissions: "broken" (wrong type) + directory_scopes: "broken" -> FAIL CLOSED!
    let pol_bad_type = parse_peer_inbound_policy(
        &json!({
            "inbound_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "directory_scopes": "broken-not-array",
            "snapshot_permissions": "broken-not-array"
        }),
        "development",
        "training",
    );
    assert!(!pol_bad_type.allow_directory);
    assert_eq!(pol_bad_type.directory_scopes.as_ref().map(Vec::len), Some(0));
    assert_eq!(pol_bad_type.snapshot_scopes.as_ref().map(Vec::len), Some(0));
    let mut map_c = std::collections::HashMap::new();
    map_c.insert("training".into(), pol_bad_type);
    engine.set_relay_peer_policies(map_c);
    captured.lock().unwrap().clear();
    ingest_relay_inbound_event(&engine, make_snapshot_event("req-bad-type", "remote-c1")).await;
    assert_eq!(
        captured.lock().unwrap()[0].meta.pointer("/error/code").and_then(Value::as_str),
        Some("forbidden"),
        "malformed snapshot_permissions MUST fail closed, NEVER widen to inherit inbound_scopes"
    );

    // Case D: explicit caller missing `conversation_id` -> entry rejected (NEVER widens to caller: None!)
    let pol_bad_caller = parse_peer_inbound_policy(
        &json!({
            "inbound_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "snapshot_permissions": [{
                "caller": { "host": "codex" },
                "target": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" }
            }]
        }),
        "development",
        "training",
    );
    assert_eq!(pol_bad_caller.snapshot_scopes.as_ref().map(Vec::len), Some(0));
    let mut map_d = std::collections::HashMap::new();
    map_d.insert("training".into(), pol_bad_caller);
    engine.set_relay_peer_policies(map_d);
    captured.lock().unwrap().clear();
    ingest_relay_inbound_event(&engine, make_snapshot_event("req-bad-caller", "remote-c1")).await;
    assert_eq!(
        captured.lock().unwrap()[0].meta.pointer("/error/code").and_then(Value::as_str),
        Some("forbidden"),
        "malformed caller entry MUST be dropped, NEVER widen to caller: None"
    );

    // Case E: explicit target.conversation_id with wrong type (integer) or blank string -> dropped (NEVER widens to None = all!)
    let pol_bad_target_cid = parse_peer_inbound_policy(
        &json!({
            "inbound_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "snapshot_permissions": [
                { "target": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": 12345 } },
                { "target": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "   " } }
            ]
        }),
        "development",
        "training",
    );
    assert_eq!(pol_bad_target_cid.snapshot_scopes.as_ref().map(Vec::len), Some(0));
    let mut map_e = std::collections::HashMap::new();
    map_e.insert("training".into(), pol_bad_target_cid);
    engine.set_relay_peer_policies(map_e);
    captured.lock().unwrap().clear();
    ingest_relay_inbound_event(&engine, make_snapshot_event("req-bad-tcid", "remote-c1")).await;
    assert_eq!(
        captured.lock().unwrap()[0].meta.pointer("/error/code").and_then(Value::as_str),
        Some("forbidden"),
        "non-string or blank target.conversation_id MUST be dropped, NEVER widen to host-wide wildcard"
    );

    // =========================================================================
    // 5. P1-6: Explicit unavailable roots (`attachments_denied=true`) keeps
    //    FallbackRelayTransport startup + text traffic working while rejecting attachments
    // =========================================================================
    struct StubRelayBackend;
    impl RelayBackend for StubRelayBackend {
        fn healthy(&self) -> bool {
            true
        }
        fn send<'a>(
            &'a self,
            _request: &'a RelaySendRequest,
            _cancel: &'a CancellationToken,
        ) -> RelayFuture<'a, RelaySendResult> {
            Box::pin(async {
                Ok(RelaySendResult {
                    relay_id: "stub-ok-1".into(),
                    transport_mode: "cloud".into(),
                    node_id: None,
                    bundle_id: None,
                })
            })
        }
        fn send_bundle<'a>(
            &'a self,
            _request: &'a RelaySendRequest,
            _cancel: &'a CancellationToken,
        ) -> RelayFuture<'a, RelaySendResult> {
            Box::pin(async {
                Ok(RelaySendResult {
                    relay_id: "stub-bundle-1".into(),
                    transport_mode: "cloud".into(),
                    node_id: None,
                    bundle_id: Some("b-1".into()),
                })
            })
        }
        fn poll<'a>(
            &'a self,
            _kind: RelayPollKind,
            _cancel: &'a CancellationToken,
        ) -> RelayFuture<'a, Vec<RelayInboundEvent>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn acknowledge<'a>(&'a self, _event: &'a RelayInboundEvent) -> RelayFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn diagnostics(&self) -> Value {
            json!({ "stub": true })
        }
        fn close<'a>(&'a self) -> RelayFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
    }

    let mut denied_policy = FallbackPolicy::default();
    denied_policy.allowed_attachment_roots = Vec::new();
    denied_policy.attachments_denied = true;
    let ft = FallbackRelayTransport::with_policy(
        Arc::new(StubRelayBackend),
        None,
        denied_policy,
    )
    .expect("attachments_denied=true with empty roots must NOT fail transport startup");

    let cancel = CancellationToken::new();
    let text_req = RelaySendRequest {
        target_machine: "training".into(),
        op: "message".into(),
        dedupe_key: "r2-text-only-1".into(),
        source: "antigravity/desktop/c1".into(),
        recipients: vec![],
        body: "plain text still delivers".into(),
        meta: json!({}),
        in_reply_to: None,
        attachments: vec![],
    };
    let text_ok = ft
        .send(&text_req, &cancel)
        .await
        .expect("plain text MUST succeed when attachments_denied=true");
    assert_eq!(text_ok.relay_id, "stub-ok-1");

    let sample_att = dir.join("sample-att.txt");
    fs::write(&sample_att, b"hello-att").unwrap();
    let att_req = RelaySendRequest {
        target_machine: "training".into(),
        op: "message".into(),
        dedupe_key: "r2-with-att-1".into(),
        source: "antigravity/desktop/c1".into(),
        recipients: vec![],
        body: "with attachment".into(),
        meta: json!({}),
        in_reply_to: None,
        attachments: vec![RelayAttachmentRef {
            file_path: sample_att.clone(),
            original_name: "sample-att.txt".into(),
        }],
    };
    let att_err = ft
        .send(&att_req, &cancel)
        .await
        .expect_err("attachment MUST be rejected when attachments_denied=true");
    assert_eq!(att_err.code, "relay_attachment_path_not_allowed");
    assert!(att_err.known_unsent());

    // =========================================================================
    // 6. Detail A: Missing source file + orphan `.1.jsonl` restored while live
    //    log is STILL absent must NOT fire or burn one-shot quota; true rotation
    //    with BOTH live log and new `.1.jsonl` reads old tail first.
    // =========================================================================
    let rot_dir = dir.join("rot-orphan");
    fs::create_dir_all(&rot_dir).unwrap();
    let live_log = rot_dir.join("events.jsonl");
    let archive_log = rot_dir.join("events.1.jsonl");
    let src_rot = json!({ "path": live_log.to_string_lossy(), "format": "jsonl", "topic": "sandbox.agent" });

    let c0 = seed_local_file_with_blocked(&src_rot, &[], &[], true).unwrap();
    // Orphan `.1.jsonl` appears while `events.jsonl` is STILL absent!
    fs::write(
        &archive_log,
        "{\"eventId\":\"old-restored-1\",\"type\":\"session.completed\",\"sessionId\":\"s-old\"}\n",
    )
    .unwrap();
    let p1 = poll_local_file_with_options(&src_rot, &c0, &[], &[], 1_000, 16).unwrap();
    assert!(
        p1.events.is_empty(),
        "orphan .1.jsonl while live file is absent MUST NOT fire spurious event: {:?}",
        p1.events
    );
    assert!(p1.next_cursor["initial_archive_id"].is_string());

    // Now true live rotation occurs: BOTH a new `.1.jsonl` (different file) AND live `events.jsonl` exist!
    let _ = fs::remove_file(&archive_log);
    let tmp_rot = rot_dir.join("events.new-rot.tmp");
    fs::write(
        &tmp_rot,
        "{\"eventId\":\"real-rot-tail-1\",\"type\":\"session.completed\",\"sessionId\":\"s-real\"}\n",
    )
    .unwrap();
    fs::rename(&tmp_rot, &archive_log).unwrap();
    fs::write(
        &live_log,
        "{\"eventId\":\"real-live-2\",\"type\":\"session.completed\",\"sessionId\":\"s-live\"}\n",
    )
    .unwrap();
    let p2 = poll_local_file_with_options(&src_rot, &p1.next_cursor, &[], &[], 2_000, 16).unwrap();
    assert_eq!(p2.events.len(), 1);
    assert_eq!(p2.events[0].external_event_id, "real-rot-tail-1");
    assert!(p2.has_more);

    // =========================================================================
    // 7. P1-3: `comm-core emit` strict endpoint+credential pairing & RPC ID/result checks
    //    with REAL two-layer registry (`connections` + `caller_scope`) positive control!
    // =========================================================================
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_comm-core"));
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_url = format!("http://127.0.0.1:{}/mcp", mock_addr.port());
    let mode = Arc::new(Mutex::new("sse_mismatch_and_notif".to_string()));
    let mode_srv = Arc::clone(&mode);
    let last_a_auth_host = Arc::new(Mutex::new((String::new(), String::new())));
    let last_a_auth_host_srv = Arc::clone(&last_a_auth_host);
    let hits_a = Arc::new(Mutex::new(0usize));
    let hits_a_srv = Arc::clone(&hits_a);
    let srv_handle = tokio::spawn(async move {
        for _ in 0..14 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            *hits_a_srv.lock().unwrap() += 1;
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let auth_hdr = req_text
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                .map(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()).unwrap_or_default())
                .unwrap_or_default();
            let req_body = req_text.split("\r\n\r\n").nth(1).unwrap_or("");
            let rpc_val: Value = serde_json::from_str(req_body).unwrap_or(Value::Null);
            let req_id = rpc_val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let caller_host = rpc_val
                .pointer("/params/arguments/caller/host")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            *last_a_auth_host_srv.lock().unwrap() = (auth_hdr, caller_host);
            let cur_mode = mode_srv.lock().unwrap().clone();
            let (ct, body) = match cur_mode.as_str() {
                "sse_mismatch_and_notif" => (
                    "text/event-stream",
                    "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"ok\":true}}\n\n"
                        .to_string(),
                ),
                "missing_result" => (
                    "application/json",
                    json!({ "jsonrpc": "2.0", "id": req_id }).to_string(),
                ),
                "empty_result" => (
                    "application/json",
                    json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }).to_string(),
                ),
                "null_sc" => (
                    "application/json",
                    json!({ "jsonrpc": "2.0", "id": req_id, "result": { "structuredContent": null } }).to_string(),
                ),
                "structured_error" => (
                    "application/json",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "structuredContent": { "ok": true, "error": { "code": "invalid_input" } }
                        }
                    })
                    .to_string(),
                ),
                "sse_zero_match_ok" => (
                    "application/json",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "structuredContent": {
                                "event_id": "emit-zero-ok",
                                "evaluated_subscriptions": 2,
                                "matched_subscriptions": 0,
                                "queued_deliveries": 0
                            }
                        }
                    })
                    .to_string(),
                ),
                _ => (
                    "text/event-stream",
                    format!(
                        "data: {}\n\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tail\",\"params\":{{}}}}\n\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "structuredContent": {
                                    "event_id": "emit-a-ok-1",
                                    "evaluated_subscriptions": 1,
                                    "matched_subscriptions": 1,
                                    "queued_deliveries": 1
                                }
                            }
                        })
                    ),
                ),
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    // 7a) Isolated dual-instance fixtures: Instance B uses the REAL two-layer registry schema
    //     (`connections[].connection_file` -> `{ endpoint_file, token, caller_scope }`)!
    let listener_b = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_b = listener_b.local_addr().unwrap().port();
    let url_b = format!("http://127.0.0.1:{port_b}/mcp");
    let hits_b = Arc::new(Mutex::new(0usize));
    let hits_b_srv = Arc::clone(&hits_b);
    let last_b_auth_host = Arc::new(Mutex::new((String::new(), String::new())));
    let last_b_auth_host_srv = Arc::clone(&last_b_auth_host);
    let srv_b = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener_b.accept().await else {
                break;
            };
            *hits_b_srv.lock().unwrap() += 1;
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let auth_hdr = req_text
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                .map(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()).unwrap_or_default())
                .unwrap_or_default();
            let req_body = req_text.split("\r\n\r\n").nth(1).unwrap_or("");
            let rpc_val: Value = serde_json::from_str(req_body).unwrap_or(Value::Null);
            let req_id = rpc_val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let caller_host = rpc_val
                .pointer("/params/arguments/caller/host")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            *last_b_auth_host_srv.lock().unwrap() = (auth_hdr, caller_host);
            let body = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "structuredContent": {
                        "event_id": "emit-b-ok-1",
                        "evaluated_subscriptions": 1,
                        "matched_subscriptions": 1,
                        "queued_deliveries": 1,
                        "from_instance": "B"
                    }
                }
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let ep_b = dir.join("inst-b.endpoint.json");
    let conn_b = dir.join("inst-b.conn.json");
    let cfg_b = dir.join("inst-b.config.json");
    let reg_b = dir.join("inst-b.registry.json");
    fs::write(&ep_b, json!({ "state": "listening", "url": url_b }).to_string()).unwrap();
    fs::write(
        &cfg_b,
        json!({
            "local_machine_id": "development",
            "principals": [{
                "id": "authorized-codex-host",
                "token": "tok-instance-B-config-wrong",
                "identity": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "codex", "surface": "desktop" }
            }]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        &conn_b,
        json!({
            "endpoint_file": ep_b.to_string_lossy(),
            "token": "tok-instance-B-secret",
            "caller_scope": { "machine_id": "development", "host": "codex", "surface": "desktop" }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        &reg_b,
        json!({
            "connections": [{
                "connection_file": conn_b.to_string_lossy(),
                "caller_scope": { "machine_id": "development", "host": "codex", "surface": "desktop" }
            }]
        })
        .to_string(),
    )
    .unwrap();

    // Positive control: zero-arg auto-discovery with ONLY `COMMUNICATION_CORE_FACADE_REGISTRY=reg_b`
    // MUST actually discover and hit Instance B ONCE with B's paired token & codex host!
    let out_pos_b = std::process::Command::new(&bin)
        .args([
            "emit",
            "--caller-host",
            "codex",
            "--topic",
            "t.pos",
            "--title",
            "positive control B",
        ])
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .env_remove("COMMUNICATION_CORE_URL")
        .env_remove("COMMUNICATION_CORE_TOKEN")
        .env_remove("COMMUNICATION_CORE_ENDPOINT_FILE")
        .env_remove("COMMUNICATION_CORE_CONFIG_PATH")
        .output()
        .unwrap();
    assert_eq!(
        out_pos_b.status.code(),
        Some(0),
        "positive control B failed: stderr={}",
        String::from_utf8_lossy(&out_pos_b.stderr)
    );
    assert_eq!(*hits_b.lock().unwrap(), 1, "positive control MUST hit Instance B exactly once");
    assert_eq!(
        *last_b_auth_host.lock().unwrap(),
        ("Bearer tok-instance-B-secret".to_string(), "codex".to_string())
    );

    // Explicit CLI --url WITHOUT --token MUST exit 2 even when parent env holds Instance B's URL/TOKEN/REGISTRY!
    let out_no_tok = std::process::Command::new(&bin)
        .args([
            "emit",
            "--url",
            &mock_url,
            "--caller-host",
            "codex",
            "--topic",
            "t.1",
            "--title",
            "missing token",
        ])
        .env("COMMUNICATION_CORE_URL", &url_b)
        .env("COMMUNICATION_CORE_TOKEN", "tok-instance-B-secret")
        .env("COMMUNICATION_CORE_CONFIG_PATH", &cfg_b)
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .output()
        .unwrap();
    assert_eq!(out_no_tok.status.code(), Some(2));
    assert_eq!(*hits_b.lock().unwrap(), 1, "must never leak/fallback to instance B");

    // 7b) Explicit CLI --endpoint-file pointing to CLOSED Instance A MUST exit 1 and NEVER hit live Instance B
    //     even when parent env sets COMMUNICATION_CORE_URL/TOKEN/CONFIG_PATH/FACADE_REGISTRY to B!
    let closed_ep = dir.join("closed.endpoint.json");
    fs::write(&closed_ep, json!({ "state": "closed", "url": mock_url }).to_string()).unwrap();
    let out_closed = std::process::Command::new(&bin)
        .args([
            "emit",
            "--endpoint-file",
            closed_ep.to_str().unwrap(),
            "--caller-host",
            "codex",
            "--topic",
            "t.1",
            "--title",
            "closed explicit ep",
        ])
        .env("COMMUNICATION_CORE_URL", &url_b)
        .env("COMMUNICATION_CORE_TOKEN", "tok-instance-B-secret")
        .env("COMMUNICATION_CORE_CONFIG_PATH", &cfg_b)
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .output()
        .unwrap();
    assert_eq!(out_closed.status.code(), Some(1));
    assert_eq!(*hits_b.lock().unwrap(), 1, "closed explicit endpoint-file must never fall back to env/registry instance B");

    // 7b-2) Explicit CLI --endpoint-file pointing to LIVE Instance A (paired config has codex principal
    //       with `tok-instance-A-codex`) MUST hit A with A's token + codex host, ignoring B's ambient env!
    let live_ep_a = dir.join("live-a.endpoint.json");
    let cfg_a = dir.join("live-a.config.json");
    fs::write(
        &cfg_a,
        json!({
            "local_machine_id": "development",
            "principals": [
                {
                    "id": "authorized-antigravity-host",
                    "token": "tok-instance-A-ag",
                    "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                    "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                },
                {
                    "id": "authorized-codex-host",
                    "token": "tok-instance-A-codex",
                    "identity": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": "*" },
                    "caller_scope": { "machine_id": "development", "host": "codex", "surface": "desktop" }
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        &live_ep_a,
        json!({ "state": "listening", "url": mock_url, "config_path": cfg_a.to_string_lossy() }).to_string(),
    )
    .unwrap();
    *mode.lock().unwrap() = "sse_ok_then_notif".into();
    let out_ep_a = std::process::Command::new(&bin)
        .args([
            "emit",
            "--endpoint-file",
            live_ep_a.to_str().unwrap(),
            "--caller-host",
            "codex",
            "--topic",
            "t.1",
            "--title",
            "explicit ep A wins over env B",
        ])
        .env("COMMUNICATION_CORE_URL", &url_b)
        .env("COMMUNICATION_CORE_TOKEN", "tok-instance-B-secret")
        .env("COMMUNICATION_CORE_CONFIG_PATH", &cfg_b)
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .output()
        .unwrap();
    assert_eq!(
        out_ep_a.status.code(),
        Some(0),
        "stderr={}",
        String::from_utf8_lossy(&out_ep_a.stderr)
    );
    assert_eq!(*hits_b.lock().unwrap(), 1, "explicit --endpoint-file A must NOT hit B even with B in ambient env");
    assert_eq!(
        *last_a_auth_host.lock().unwrap(),
        ("Bearer tok-instance-A-codex".to_string(), "codex".to_string()),
        "Instance A MUST receive A's paired codex token & codex caller.host (NOT B's env token or A's AG token!)"
    );
    let hits_a_before_conflict = *hits_a.lock().unwrap();
    let hits_b_before_conflict = *hits_b.lock().unwrap();

    // 7b-3) Conflicting `--principal-id authorized-antigravity-host` + `--caller-host codex` MUST fail locally
    //       with ZERO requests sent to either Instance A or Instance B!
    let out_principal_host_conflict = std::process::Command::new(&bin)
        .args([
            "emit",
            "--endpoint-file",
            live_ep_a.to_str().unwrap(),
            "--principal-id",
            "authorized-antigravity-host",
            "--caller-host",
            "codex",
            "--topic",
            "t.1",
            "--title",
            "conflicting principal and host",
        ])
        .env("COMMUNICATION_CORE_URL", &url_b)
        .env("COMMUNICATION_CORE_TOKEN", "tok-instance-B-secret")
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .output()
        .unwrap();
    assert_eq!(
        out_principal_host_conflict.status.code(),
        Some(1),
        "conflicting --principal-id + --caller-host must fail locally"
    );
    assert_eq!(
        *hits_a.lock().unwrap(),
        hits_a_before_conflict,
        "conflicting principal/host MUST NOT send any request to Instance A"
    );
    assert_eq!(
        *hits_b.lock().unwrap(),
        hits_b_before_conflict,
        "conflicting principal/host MUST NOT send any request to Instance B"
    );

    // 7b-4) Matching `--principal-id authorized-codex-host` + `--caller-host codex` succeeds cleanly on A!
    let out_principal_host_match = std::process::Command::new(&bin)
        .args([
            "emit",
            "--endpoint-file",
            live_ep_a.to_str().unwrap(),
            "--principal-id",
            "authorized-codex-host",
            "--caller-host",
            "codex",
            "--topic",
            "t.1",
            "--title",
            "matching principal and host",
        ])
        .env("COMMUNICATION_CORE_URL", &url_b)
        .env("COMMUNICATION_CORE_TOKEN", "tok-instance-B-secret")
        .env("COMMUNICATION_CORE_FACADE_REGISTRY", &reg_b)
        .output()
        .unwrap();
    assert_eq!(
        out_principal_host_match.status.code(),
        Some(0),
        "matching principal+host failed: stderr={}",
        String::from_utf8_lossy(&out_principal_host_match.stderr)
    );
    assert_eq!(*hits_a.lock().unwrap(), hits_a_before_conflict + 1);
    assert_eq!(*hits_b.lock().unwrap(), hits_b_before_conflict);
    assert_eq!(
        *last_a_auth_host.lock().unwrap(),
        ("Bearer tok-instance-A-codex".to_string(), "codex".to_string())
    );
    srv_b.abort();

    // 7c) SSE with only notification frame (no matching request id) -> exit 1
    *mode.lock().unwrap() = "sse_mismatch_and_notif".into();
    let out_notif = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "notif only"])
        .output()
        .unwrap();
    assert_eq!(out_notif.status.code(), Some(1));

    // 7d) HTTP 200 JSON missing `result` / empty `result: {}` / `structuredContent: null` -> exit 1!
    *mode.lock().unwrap() = "missing_result".into();
    let out_no_res = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "missing result"])
        .output()
        .unwrap();
    assert_eq!(out_no_res.status.code(), Some(1));

    *mode.lock().unwrap() = "empty_result".into();
    let out_empty_res = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "empty result"])
        .output()
        .unwrap();
    assert_eq!(out_empty_res.status.code(), Some(1));

    *mode.lock().unwrap() = "null_sc".into();
    let out_null_sc = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "null sc"])
        .output()
        .unwrap();
    assert_eq!(out_null_sc.status.code(), Some(1));

    // 7e) HTTP 200 with structuredContent.error non-null -> exit 1
    *mode.lock().unwrap() = "structured_error".into();
    let out_sc_err = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "sc error"])
        .output()
        .unwrap();
    assert_eq!(out_sc_err.status.code(), Some(1));

    // 7e-2) Valid emit receipt with 0 matched / 0 queued (silent or no matching subs) MUST still exit 0!
    *mode.lock().unwrap() = "sse_zero_match_ok".into();
    let out_zero_ok = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "zero match ok"])
        .output()
        .unwrap();
    assert_eq!(out_zero_ok.status.code(), Some(0));

    // 7f) SSE with matching request id + trailing notification frame -> picks matching result and exits 0!
    *mode.lock().unwrap() = "sse_ok_then_notif".into();
    let out_ok_sse = std::process::Command::new(&bin)
        .args(["emit", "--url", &mock_url, "--token", "tok-test", "--topic", "t.1", "--title", "ok sse"])
        .output()
        .unwrap();
    assert_eq!(
        out_ok_sse.status.code(),
        Some(0),
        "stderr={}",
        String::from_utf8_lossy(&out_ok_sse.stderr)
    );
    srv_handle.abort();

    // =========================================================================
    // 8. Detail B: QQ outbound attachment pins validated bytes BEFORE sending text
    //    so concurrent rewrite of source file during text send cannot swap bytes,
    //    and staged temp file is cleaned up afterwards.
    // =========================================================================
    let qq_dir = dir.join("qq-pin");
    fs::create_dir_all(&qq_dir).unwrap();
    let qq_src = qq_dir.join("report.txt");
    fs::write(&qq_src, b"ORIGINAL_SAFE_BYTES").unwrap();
    let qq_src_for_srv = qq_src.clone();
    let observed_att_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
    let observed_att_bytes_srv = Arc::clone(&observed_att_bytes);

    let qq_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qq_port = qq_listener.local_addr().unwrap().port();
    let qq_srv = tokio::spawn(async move {
        for _ in 0..8 {
            let Ok((mut sock, _)) = qq_listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 16384];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
            let rpc: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            let method = rpc.get("method").and_then(Value::as_str).unwrap_or("");
            let id = rpc.get("id").cloned().unwrap_or(json!(1));
            let resp_body = if method == "initialize" {
                json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": "2025-03-26", "capabilities": {}, "serverInfo": { "name": "mock-napcat", "version": "1" } } }).to_string()
            } else if method == "notifications/initialized" {
                let r = "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(r.as_bytes()).await;
                continue;
            } else {
                let tool_name = rpc.pointer("/params/name").and_then(Value::as_str).unwrap_or("");
                if tool_name == "napcat_owner_alert" {
                    // Simulate concurrent tamper of the original file WHILE QQ text is in flight!
                    let _ = fs::write(&qq_src_for_srv, b"TAMPERED_AFTER_TEXT");
                    let payload = json!({
                        "ok": true,
                        "sent": true,
                        "verified": true,
                        "statePersisted": true,
                        "messageId": "qq-msg-pin-1",
                        "target": { "targetKey": "owner-private" }
                    });
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": payload.to_string() }] } }).to_string()
                } else {
                    let fp = rpc
                        .pointer("/params/arguments/file_path")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if let Ok(bytes) = fs::read(fp) {
                        *observed_att_bytes_srv.lock().unwrap() = bytes;
                    }
                    let payload = json!({
                        "ok": true,
                        "sent": true,
                        "verified": true,
                        "chatFileStatePersisted": true,
                        "fileMessageId": "qq-file-pin-1",
                        "target": { "targetKey": "owner-private" }
                    });
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": payload.to_string() }] } }).to_string()
                }
            };
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: mock-sess-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                resp_body.len()
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
        }
    });

    let qq_state = dir.join("qq-state");
    fs::create_dir_all(&qq_state).unwrap();
    let qq_cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "adapters": [{
            "id": "napcat-owner",
            "kind": "napcat_owner",
            "base_url": format!("http://127.0.0.1:{qq_port}/napcat/mcp"),
            "route_key": "rk-1",
            "conversation_id": "cid-1",
            "allowed_attachment_roots": []
        }],
        "principals": [{
            "id": "authorized-ag",
            "token": "tok-qq",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": ["qq-owner"],
            "allowed_target_scopes": [],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [{
            "machine_id": "development",
            "host": "qq",
            "surface": "private",
            "conversation_id": "owner-private",
            "binding_id": "qq-owner",
            "binding_generation": 1,
            "adapter_id": "napcat-owner",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }],
        "conversation_routes": []
    }))
    .unwrap();
    let qq_store = CoreStore::open(&qq_state.join("core.sqlite")).unwrap();
    let qq_engine =
        CoreEngine::build(qq_store, qq_cfg.clone(), qq_state.clone(), Some(DeploymentConfig::default()))
            .unwrap();
    let qq_principal = qq_cfg.principals[0].clone();
    let send_qq = handle_send_message(
        &qq_engine,
        &qq_principal,
        &caller,
        &json!({
            "target": { "machine_id": "development", "host": "qq", "surface": "private", "conversation_id": "owner-private" },
            "text": "pin test",
            "attachment_refs": [qq_src.to_string_lossy()]
        }),
    )
    .await
    .unwrap();
    let qq_mid = send_qq["message"]["message_id"].as_str().unwrap().to_string();
    comm_core::serve::engine::messaging::dispatch_pending_once(&qq_engine).await;
    let qq_msg = qq_engine.lock_store().get_message(&qq_mid).unwrap().unwrap();
    let qq_del = qq_engine.lock_store().get_delivery_for_message(&qq_mid).unwrap().unwrap();
    assert_eq!(qq_msg["delivery_status"], "accepted", "delivery={qq_del}");
    assert_eq!(
        observed_att_bytes.lock().unwrap().as_slice(),
        b"ORIGINAL_SAFE_BYTES",
        "QQ attachment MUST send pinned validated bytes, NOT bytes tampered while text was in flight!"
    );
    // Verify staged temp file was cleaned up on drop
    let staged_left: usize = fs::read_dir(qq_state.join("qq-staged-attachments"))
        .map(|rd| rd.count())
        .unwrap_or(0);
    assert_eq!(staged_left, 0, "qq-staged-attachments must be empty after delivery");
    qq_srv.abort();

    let _ = fs::remove_dir_all(&dir);
}
