//! Regression suite for:
//! 1. Paginated `dispatch_pending_once` (>32 backed-off/offline `prepared` deliveries NEVER starve
//!    healthy targets, and an offline target bucket stops after 1 failed probe per tick).
//! 2. Rolling scan cursor (`dispatch_pending_once_with_limit`): even when cold `prepared` rows
//!    exceed a single pass's scan cap, subsequent passes resume forward past the cold prefix.
//! 3. Recurring `timer` event delivery coalescing when target is offline/busy: `tick_events_once`
//!    inspects real `deliveries` status (never premature false-green `accepted`), bounding `deliveries`
//!    at 1 row across repeated timer ticks and settling `accepted` cleanly upon target recovery.
//! 4. Recurring `timer` with `unknown` core delivery (e.g. `delivery_dispatch_timeout`): keeps
//!    read-only reconciliation bound to the original `core_message_id`, prevents duplicate timer
//!    deliveries, and settles `accepted` once a late ACK promotes the core delivery.
//! 5. Structured M4 `known_unsent` handling: `INVALID_ATTACHMENT` (`known_unsent=true`) ->
//!    `failed_before_send`; `relay_transport_busy` (`known_unsent=true`) -> retries in `prepared`
//!    and succeeds; post-send `TOMBSTONED` (`known_unsent=false`) -> stays honest `unknown`.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use comm_core::serve::config::{DeploymentConfig, EventsDeploymentConfig, ServiceConfig};
use comm_core::serve::engine::errors::EngineError;
use comm_core::serve::engine::events::tick_events_once;
use comm_core::serve::engine::messaging::{
    delivery_hard_timeout, dispatch_pending_once, dispatch_pending_once_with_limit,
    handle_send_message,
};
use comm_core::serve::engine::relay_bridge::M4RelayBridge;
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::hosts::antigravity::{AntigravityLsClient, ResolvedLsEndpoint};
use comm_core::serve::relay::{
    FallbackPolicy, FallbackRelayTransport, RelayBackend, RelayError, RelayFuture,
    RelayInboundEvent, RelayPollKind, RelayRouteIdentity, RelaySendRequest, RelaySendResult,
};
use comm_core::serve::store::{
    CoreStore, EventDeliveryPolicy, EventIdentity, EventInput, EventMisfirePolicy, EventNotifyMode,
    EventProvider, EventRecordBatch, EventSubscriptionCreate, EventSubscriptionOptions,
    EventTarget, EventTime, StoreIdentity,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-dispatch-ev-{}-{}-{}",
        label,
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct MockLsControl {
    healthy_cid: String,
    toggle_cid: String,
    toggle_online: AtomicBool,
    all_traj_hits: AtomicUsize,
    send_hits: AtomicUsize,
}

async fn spawn_mock_ls(ctrl: Arc<MockLsControl>) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let ctrl = Arc::clone(&ctrl);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 32768];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("");

                let (status_code, resp_body) = if path.ends_with("/GetAllCascadeTrajectories") {
                    ctrl.all_traj_hits.fetch_add(1, Ordering::SeqCst);
                    let mut summaries = serde_json::Map::new();
                    if !ctrl.healthy_cid.is_empty() {
                        summaries.insert(
                            ctrl.healthy_cid.clone(),
                            json!({
                                "summary": "健康在线对话",
                                "status": "CASCADE_RUN_STATUS_IDLE",
                                "stepCount": 12,
                                "lastModifiedTime": "2026-12-09T13:00:00.000Z",
                                "trajectoryMetadata": { "rootConversationId": ctrl.healthy_cid }
                            }),
                        );
                    }
                    if !ctrl.toggle_cid.is_empty() && ctrl.toggle_online.load(Ordering::SeqCst) {
                        summaries.insert(
                            ctrl.toggle_cid.clone(),
                            json!({
                                "summary": "恢复上线定时目标",
                                "status": "CASCADE_RUN_STATUS_IDLE",
                                "stepCount": 8,
                                "lastModifiedTime": "2026-12-09T13:00:00.000Z",
                                "trajectoryMetadata": { "rootConversationId": ctrl.toggle_cid }
                            }),
                        );
                    }
                    (200u16, json!({ "trajectorySummaries": Value::Object(summaries) }))
                } else if path.ends_with("/GetCascadeTrajectorySteps") {
                    (404u16, json!({ "code": "not_found", "message": "not found" }))
                } else if path.ends_with("/SendUserCascadeMessage") {
                    ctrl.send_hits.fetch_add(1, Ordering::SeqCst);
                    (200u16, json!({}))
                } else {
                    (200u16, json!({}))
                };

                let bytes = serde_json::to_vec(&resp_body).unwrap();
                let reason = if status_code == 200 { "OK" } else { "Not Found" };
                let resp = format!(
                    "HTTP/1.1 {status_code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&bytes).await;
            });
        }
    });
    (port, handle)
}

fn build_ag_engine(
    state_dir: PathBuf,
    ag_data_dir: PathBuf,
    ls_port: u16,
    enable_events: bool,
) -> Arc<CoreEngine> {
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&ag_data_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 2000,
        "adapters": [
            { "id": "antigravity-ls", "kind": "antigravity" }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-dispatch-regression-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": [],
                "allowed_target_scopes": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                    { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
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
        ]
    }))
    .unwrap();

    let deployment = if enable_events {
        Some(DeploymentConfig {
            events: Some(EventsDeploymentConfig {
                enabled: true,
                principal_ids: vec!["authorized-antigravity-host".to_string()],
                ..EventsDeploymentConfig::default()
            }),
            ..DeploymentConfig::default()
        })
    } else {
        None
    };

    let mut engine = CoreEngine::build(store, cfg, state_dir, deployment).unwrap();
    let ep = ResolvedLsEndpoint {
        pid: 4242,
        csrf: "test-csrf-token".to_string(),
        ports: vec![ls_port],
        known_http_port: Some(ls_port),
        known_https_port: None,
        host_pid: Some(4242),
        host_ports: vec![ls_port],
    };
    let ag = AntigravityLsClient::new(PathBuf::from("language_server.exe"), None, 2000)
        .with_data_dir(Some(ag_data_dir))
        .with_static_endpoints(vec![ep]);
    Arc::get_mut(&mut engine).unwrap().ag_client = Some(Arc::new(ag));
    engine
}

#[tokio::test]
async fn dispatch_paginates_past_32_backed_off_deliveries_without_starving_healthy_target() {
    let root = temp_dir("paginate-32");
    let offline_cid = "00000000-0000-4000-8000-000000000001";
    let healthy_cid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let ctrl = Arc::new(MockLsControl {
        healthy_cid: healthy_cid.to_string(),
        toggle_cid: String::new(),
        toggle_online: AtomicBool::new(false),
        all_traj_hits: AtomicUsize::new(0),
        send_hits: AtomicUsize::new(0),
    });
    let (ls_port, ls_handle) = spawn_mock_ls(Arc::clone(&ctrl)).await;
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, false);
    let principal = engine.config.principals[0].clone();

    let mut offline_dids = Vec::new();
    for idx in 0..40 {
        let res = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": offline_cid
                },
                "dedupe_key": format!("offline-backlog-{idx:02}"),
                "text": format!("offline backlog message #{idx}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        offline_dids.push(res["delivery"]["delivery_id"].as_str().unwrap().to_string());
    }

    let healthy_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": healthy_cid
            },
            "dedupe_key": "healthy-target-after-40",
            "text": "urgent message for healthy target",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let healthy_did = healthy_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let healthy_mid = healthy_res["message"]["message_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        let hd = store.get_delivery(&healthy_did).unwrap().unwrap();
        let hm = store.get_message(&healthy_mid).unwrap().unwrap();
        assert_eq!(hd["status"], "accepted", "healthy target must NOT be starved past 32 rows");
        assert_eq!(hm["delivery_status"], "accepted");

        let mut attempted_offline = 0usize;
        for did in &offline_dids {
            let d = store.get_delivery(did).unwrap().unwrap();
            assert_eq!(d["status"], "prepared");
            if d["attempt_count"].as_i64().unwrap_or(0) > 0 {
                attempted_offline += 1;
            }
        }
        assert_eq!(
            attempted_offline, 1,
            "offline target bucket must stop after first unavailable probe in a single tick"
        );
    }
    assert_eq!(ctrl.send_hits.load(Ordering::SeqCst), 1);

    let healthy_res2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": healthy_cid
            },
            "dedupe_key": "healthy-target-second-wave",
            "text": "second wave for healthy target",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let healthy_did2 = healthy_res2["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let hd2 = store.get_delivery(&healthy_did2).unwrap().unwrap();
        assert_eq!(hd2["status"], "accepted");
    }
    assert_eq!(ctrl.send_hits.load(Ordering::SeqCst), 2);

    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn dispatch_scan_cursor_advances_past_scan_limit_without_starving_tail_targets() {
    let root = temp_dir("cursor-wrap");
    let offline_cid = "00000000-0000-4000-8000-000000000002";
    let healthy_cid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let ctrl = Arc::new(MockLsControl {
        healthy_cid: healthy_cid.to_string(),
        toggle_cid: String::new(),
        toggle_online: AtomicBool::new(false),
        all_traj_hits: AtomicUsize::new(0),
        send_hits: AtomicUsize::new(0),
    });
    let (ls_port, ls_handle) = spawn_mock_ls(Arc::clone(&ctrl)).await;
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, false);
    let principal = engine.config.principals[0].clone();

    // Stage 20 offline rows + 6 healthy rows with scan_limit = 5 so multiple passes are required
    for idx in 0..20 {
        handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": offline_cid
                },
                "dedupe_key": format!("cursor-offline-{idx:02}"),
                "text": format!("cursor cold backlog #{idx}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
    }
    let mut healthy_dids = Vec::new();
    for idx in 0..6 {
        let res = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": healthy_cid
                },
                "dedupe_key": format!("cursor-healthy-{idx:02}"),
                "text": format!("tail healthy delivery #{idx}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        healthy_dids.push(res["delivery"]["delivery_id"].as_str().unwrap().to_string());
    }

    // Pass 1 scans at most 5 rows -> CANNOT deliver all 6 healthy rows in one pass
    dispatch_pending_once_with_limit(&engine, 5).await;
    let after_one = {
        let store = engine.lock_store();
        healthy_dids
            .iter()
            .filter(|did| store.get_delivery(did).unwrap().unwrap()["status"] == "accepted")
            .count()
    };
    assert!(after_one < 6, "first capped pass must stop at scan_limit=5");

    // Subsequent passes MUST advance cursor through the remaining pages until all 6 are delivered
    for _ in 0..8 {
        dispatch_pending_once_with_limit(&engine, 5).await;
    }
    {
        let store = engine.lock_store();
        for did in &healthy_dids {
            assert_eq!(
                store.get_delivery(did).unwrap().unwrap()["status"],
                "accepted",
                "rolling scan cursor must reach every healthy delivery past single-pass scan_limit"
            );
        }
    }

    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn recurring_timer_coalesces_per_target_while_offline_and_accepts_on_recovery() {
    let root = temp_dir("timer-coalesce");
    let target_cid = "22222222-2222-4222-8222-222222222222";
    let owner = EventIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: target_cid.to_string(),
    };
    let target_key = owner.key().unwrap();

    let ctrl = Arc::new(MockLsControl {
        healthy_cid: String::new(),
        toggle_cid: target_cid.to_string(),
        toggle_online: AtomicBool::new(false),
        all_traj_hits: AtomicUsize::new(0),
        send_hits: AtomicUsize::new(0),
    });
    let (ls_port, ls_handle) = spawn_mock_ls(Arc::clone(&ctrl)).await;
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, true);

    let bg_engine = Arc::clone(&engine);
    let disp_handle = tokio::spawn(async move {
        loop {
            dispatch_pending_once(&bg_engine).await;
            tokio::select! {
                _ = bg_engine.shutdown.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    });

    let now_ms = Utc::now().timestamp_millis();
    let sub = {
        let mut store = engine.lock_store();
        store
            .create_event_subscription(
                EventSubscriptionCreate {
                    owner: owner.clone(),
                    owner_principal_id: Some("authorized-antigravity-host".to_string()),
                    alias: "巡查防堆叠回归定时".to_string(),
                    provider: EventProvider::Timer,
                    source: json!({ "kind": "interval", "interval_sec": 5, "title": "巡查定时" }),
                    source_key: "timer:test-coalesce-offline".to_string(),
                    targets: vec![EventTarget::Conversation { identity: owner.clone() }],
                    dedupe_key: Some("sub-timer-coalesce-test".to_string()),
                    cursor: Some(json!({})),
                    next_poll_at: Some(now_ms - 1_000),
                    poll_state: None,
                    max_subscriptions_per_owner: Some(64),
                    options: EventSubscriptionOptions {
                        notify_mode: Some(EventNotifyMode::Instant),
                        delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
                        coalesce_ms: Some(0),
                        misfire_policy: Some(EventMisfirePolicy::CoalesceOnce),
                        poll_interval_ms: Some(5_000),
                        ..EventSubscriptionOptions::default()
                    },
                },
                now_ms,
            )
            .unwrap()
            .subscription
    };

    tick_events_once(&engine).await;

    let (first_delivery_id, first_message_id) = {
        let store = engine.lock_store();
        let health = store.event_delivery_health(&sub.subscription_id).unwrap();
        assert_eq!(
            health.pending_deliveries, 1,
            "event_deliveries must remain pending while underlying core delivery is still prepared/busy"
        );
        let dels = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 32, None)
            .unwrap();
        assert_eq!(dels.len(), 1, "exactly 1 prepared core delivery after first tick");
        assert!(dels[0]["attempt_count"].as_i64().unwrap_or(0) >= 1);
        (
            dels[0]["delivery_id"].as_str().unwrap().to_string(),
            dels[0]["message_id"].as_str().unwrap().to_string(),
        )
    };

    for round in 1..=3 {
        let cur_sub = engine
            .lock_store()
            .get_event_subscription_by_id(&sub.subscription_id)
            .unwrap()
            .unwrap();
        let tick_now = Utc::now().timestamp_millis() + round * 30_000;
        let res = engine
            .lock_store()
            .record_matched_events_and_advance_cursor(
                EventRecordBatch {
                    subscription_id: sub.subscription_id.clone(),
                    expected_revision: cur_sub.revision,
                    events: vec![EventInput {
                        external_event_id: format!("timer:tick-{round}"),
                        topic: "timer.fired".to_string(),
                        title: "巡查定时".to_string(),
                        summary: format!("第 {round} 次后续触发"),
                        payload: json!({}),
                        trace_id: None,
                        hop_count: 0,
                        occurred_at: Some(EventTime::UnixMillis(tick_now)),
                    }],
                    next_poll_at: Some(tick_now + 30_000),
                    ..Default::default()
                },
                tick_now,
            )
            .unwrap();
        assert_eq!(res.recorded, 1);
        assert_eq!(res.deliveries, 0, "round {round} must coalesce instead of creating duplicate delivery");
        assert_eq!(res.coalesced_pending, Some(1));
    }

    {
        let store = engine.lock_store();
        let dels = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 32, None)
            .unwrap();
        assert_eq!(dels.len(), 1, "repeated offline timer firings must NEVER pile up >1 prepared delivery");
    }

    ctrl.toggle_online.store(true, Ordering::SeqCst);
    let recovery_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        engine.clear_delivery_backoff(&first_delivery_id);
        engine.clear_target_unavailable_backoff(&target_key);
        dispatch_pending_once(&engine).await;
        let settled = {
            let store = engine.lock_store();
            let d = store.get_delivery(&first_delivery_id).unwrap().unwrap();
            let m = store.get_message(&first_message_id).unwrap().unwrap();
            d["status"] == "accepted" && m["delivery_status"] == "accepted"
        };
        if settled {
            break;
        }
        assert!(
            tokio::time::Instant::now() < recovery_deadline,
            "timed out waiting for offline coalesced delivery to settle to accepted"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    tokio::time::sleep(Duration::from_millis(2_200)).await;
    tick_events_once(&engine).await;

    {
        let store = engine.lock_store();
        let health = store.event_delivery_health(&sub.subscription_id).unwrap();
        assert_eq!(
            health.pending_deliveries, 0,
            "event_deliveries must settle to accepted once underlying delivery succeeds"
        );
    }
    assert_eq!(ctrl.send_hits.load(Ordering::SeqCst), 1);

    engine.shutdown.cancel();
    let _ = disp_handle.await;
    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn recurring_timer_unknown_delivery_reconciles_on_late_ack_without_duplicating() {
    let root = temp_dir("timer-late-ack");
    let target_cid = "66666666-6666-4666-8666-666666666666";
    let owner = EventIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: target_cid.to_string(),
    };
    let target_key = owner.key().unwrap();

    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), 1, true);
    let now_ms = Utc::now().timestamp_millis();
    let sub = {
        let mut store = engine.lock_store();
        store
            .create_event_subscription(
                EventSubscriptionCreate {
                    owner: owner.clone(),
                    owner_principal_id: Some("authorized-antigravity-host".to_string()),
                    alias: "迟到ACK对账回归定时".to_string(),
                    provider: EventProvider::Timer,
                    source: json!({ "kind": "interval", "interval_sec": 5, "title": "巡查对账" }),
                    source_key: "timer:test-late-ack".to_string(),
                    targets: vec![EventTarget::Conversation { identity: owner.clone() }],
                    dedupe_key: Some("sub-timer-late-ack-test".to_string()),
                    cursor: Some(json!({})),
                    next_poll_at: Some(now_ms - 1_000),
                    poll_state: None,
                    max_subscriptions_per_owner: Some(64),
                    options: EventSubscriptionOptions {
                        notify_mode: Some(EventNotifyMode::Instant),
                        delivery_policy: Some(EventDeliveryPolicy::WhenIdle),
                        coalesce_ms: Some(0),
                        misfire_policy: Some(EventMisfirePolicy::CoalesceOnce),
                        poll_interval_ms: Some(5_000),
                        ..EventSubscriptionOptions::default()
                    },
                },
                now_ms,
            )
            .unwrap()
            .subscription
    };

    tick_events_once(&engine).await;
    let (did, mid) = {
        let store = engine.lock_store();
        let dels = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 32, None)
            .unwrap();
        assert_eq!(dels.len(), 1);
        (
            dels[0]["delivery_id"].as_str().unwrap().to_string(),
            dels[0]["message_id"].as_str().unwrap().to_string(),
        )
    };

    // Simulate delivery transitioning into `unknown` (`delivery_dispatch_timeout`)
    {
        let mut store = engine.lock_store();
        let iso = Utc::now().to_rfc3339();
        let _ = store.commit_delivery_transition(
            &did,
            "prepared",
            0,
            &json!({ "status": "dispatching", "attempt_count": 1, "updated_at": iso }),
            None,
        );
        let _ = store.commit_delivery_transition(
            &did,
            "dispatching",
            1,
            &json!({
                "status": "unknown",
                "updated_at": iso,
                "error": { "code": "delivery_dispatch_timeout", "message": "timeout" }
            }),
            Some("unknown"),
        );
    }

    // Reconcile while `unknown`: MUST stay `pending` (NOT permanent `failed`), preventing duplicate timers
    tokio::time::sleep(Duration::from_millis(3_200)).await;
    tick_events_once(&engine).await;
    {
        let store = engine.lock_store();
        let health = store.event_delivery_health(&sub.subscription_id).unwrap();
        assert_eq!(
            health.pending_deliveries, 1,
            "unknown core delivery must keep event_deliveries pending for late ACK reconciliation"
        );
    }

    {
        let cur_sub = engine
            .lock_store()
            .get_event_subscription_by_id(&sub.subscription_id)
            .unwrap()
            .unwrap();
        let tick_now = Utc::now().timestamp_millis() + 30_000;
        let res = engine
            .lock_store()
            .record_matched_events_and_advance_cursor(
                EventRecordBatch {
                    subscription_id: sub.subscription_id.clone(),
                    expected_revision: cur_sub.revision,
                    events: vec![EventInput {
                        external_event_id: "timer:late-ack-next-tick".to_string(),
                        topic: "timer.fired".to_string(),
                        title: "巡查对账".to_string(),
                        summary: "未知态期间后续触发".to_string(),
                        payload: json!({}),
                        trace_id: None,
                        hop_count: 0,
                        occurred_at: Some(EventTime::UnixMillis(tick_now)),
                    }],
                    next_poll_at: Some(tick_now + 30_000),
                    ..Default::default()
                },
                tick_now,
            )
            .unwrap();
        assert_eq!(res.deliveries, 0, "must NOT duplicate recurring timer while previous is unknown");
        assert_eq!(res.coalesced_pending, Some(1));
    }

    // Late ACK promotes original core delivery `unknown -> accepted`
    {
        let mut store = engine.lock_store();
        let iso = Utc::now().to_rfc3339();
        let _ = store.commit_delivery_transition(
            &did,
            "unknown",
            1,
            &json!({ "status": "accepted", "updated_at": iso, "error": Value::Null }),
            Some("accepted"),
        );
        let m = store.get_message(&mid).unwrap().unwrap();
        assert_eq!(m["delivery_status"], "accepted");
    }

    tokio::time::sleep(Duration::from_millis(10_200)).await;
    tick_events_once(&engine).await;
    {
        let store = engine.lock_store();
        let health = store.event_delivery_health(&sub.subscription_id).unwrap();
        assert_eq!(
            health.pending_deliveries, 0,
            "late ACK promoting core delivery to accepted must settle event_deliveries cleanly"
        );
        let all_dels = store
            .list_deliveries_for_targets(&[target_key.as_str()], None, 32, None)
            .unwrap();
        assert_eq!(all_dels.len(), 1, "zero duplicate core messages created across late ACK");
    }

    let _ = fs::remove_dir_all(&root);
}

struct MockRelayDispositionBridge {
    calls: AtomicUsize,
    mode: &'static str,
}

impl RelayBridge for MockRelayDispositionBridge {
    fn send_frame(
        &self,
        _req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        let mode = self.mode;
        let prev = self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            match mode {
                "invalid_attachment" => Err(EngineError::new(
                    "INVALID_ATTACHMENT",
                    "relay attachment is not an authorized regular file",
                )
                .with_known_unsent(true)),
                "busy_then_ok" => {
                    if prev == 0 {
                        Err(EngineError::new(
                            "relay_transport_busy",
                            "relay request is already active or capacity is full",
                        )
                        .with_known_unsent(true))
                    } else {
                        Ok(RelaySendResult {
                            relay_id: "crly_test_retry_ok_001".to_string(),
                            transport_mode: "cloud".to_string(),
                            node_id: Some("mock-node-1".to_string()),
                            bundle_id: None,
                        })
                    }
                }
                _ => Err(EngineError::new(
                    "TOMBSTONED",
                    "remote cloud node rejected after transmission",
                )
                .with_known_unsent(false)),
            }
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }
}

#[tokio::test]
async fn cross_machine_invalid_attachment_fails_before_send_instead_of_unknown() {
    let root = temp_dir("invalid-att");
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), 1, false);
    engine.attach_relay_bridge(Arc::new(MockRelayDispositionBridge {
        calls: AtomicUsize::new(0),
        mode: "invalid_attachment",
    }));
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let sample_file = root.join("sample.bin");
    fs::write(&sample_file, b"sample-attachment-bytes").unwrap();
    let res = handle_send_message(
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
            "dedupe_key": "invalid-att-pre-send-test",
            "text": "attachment pre-send rejection test",
            "attachment_refs": [sample_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        let m = store.get_message(&mid).unwrap().unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(m["delivery_status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "INVALID_ATTACHMENT");
    }

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn relay_capacity_busy_retries_while_post_send_tombstone_stays_unknown() {
    let root = temp_dir("relay-disp");
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let eng_a = build_ag_engine(root.join("state-a"), root.join("ag-a"), 1, false);
    let bridge_a = Arc::new(MockRelayDispositionBridge {
        calls: AtomicUsize::new(0),
        mode: "busy_then_ok",
    });
    eng_a.attach_relay_bridge(Arc::clone(&bridge_a) as Arc<dyn RelayBridge>);
    let p_a = eng_a.config.principals[0].clone();
    let res_a = handle_send_message(
        &eng_a,
        &p_a,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "44444444-4444-4444-8444-444444444444"
            },
            "dedupe_key": "relay-busy-retry-test",
            "text": "capacity backpressure retry test",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_a = res_a["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&eng_a).await;
    {
        let store = eng_a.lock_store();
        let d = store.get_delivery(&did_a).unwrap().unwrap();
        assert_eq!(d["status"], "prepared", "known_unsent relay_transport_busy must retry as prepared");
        assert_eq!(d["error"]["code"], "relay_transport_busy");
    }

    eng_a.clear_delivery_backoff(&did_a);
    let tk_a = eng_a
        .lock_store()
        .get_delivery(&did_a)
        .unwrap()
        .unwrap()["target_key"]
        .as_str()
        .unwrap()
        .to_string();
    eng_a.clear_target_unavailable_backoff(&tk_a);
    dispatch_pending_once(&eng_a).await;
    {
        let store = eng_a.lock_store();
        let d = store.get_delivery(&did_a).unwrap().unwrap();
        assert_eq!(d["status"], "unknown");
        assert_eq!(d["error"]["code"], "awaiting_remote_delivery_ack");
        assert_eq!(bridge_a.calls.load(Ordering::SeqCst), 2);
    }

    let eng_b = build_ag_engine(root.join("state-b"), root.join("ag-b"), 1, false);
    let bridge_b = Arc::new(MockRelayDispositionBridge {
        calls: AtomicUsize::new(0),
        mode: "post_send_tombstone",
    });
    eng_b.attach_relay_bridge(Arc::clone(&bridge_b) as Arc<dyn RelayBridge>);
    let p_b = eng_b.config.principals[0].clone();
    let res_b = handle_send_message(
        &eng_b,
        &p_b,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "55555555-5555-4555-8555-555555555555"
            },
            "dedupe_key": "relay-post-send-tombstone-test",
            "text": "post-send tombstone must remain unknown",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_b = res_b["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&eng_b).await;
    {
        let store = eng_b.lock_store();
        let d = store.get_delivery(&did_b).unwrap().unwrap();
        assert_eq!(
            d["status"], "unknown",
            "post-send TOMBSTONED with known_unsent=false must stay unknown, never failed_before_send"
        );
        assert_eq!(d["error"]["code"], "relay_provider_error");
    }

    let _ = fs::remove_dir_all(&root);
}

struct MockStallingAndAttachmentRelayBridge {
    stall_release: Arc<tokio::sync::Notify>,
    stall_entered: Arc<tokio::sync::Notify>,
    att_slots: Arc<tokio::sync::Semaphore>,
    att_release: Arc<tokio::sync::Notify>,
    att_started: AtomicUsize,
}

impl RelayBridge for MockStallingAndAttachmentRelayBridge {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        if !req.attachments.is_empty() {
            let slots = Arc::clone(&self.att_slots);
            let release = Arc::clone(&self.att_release);
            let started = self.att_started.fetch_add(1, Ordering::SeqCst);
            return Box::pin(async move {
                let Ok(_permit) = tokio::time::timeout(
                    Duration::from_millis(120),
                    slots.acquire_owned(),
                )
                .await
                else {
                    return Err(EngineError::new(
                        "relay_transport_busy",
                        "cloud relay attachment concurrency limit reached",
                    )
                    .with_known_unsent(true));
                };
                let _permit = _permit.unwrap();
                if started < 2 {
                    release.notified().await;
                }
                Ok(RelaySendResult {
                    relay_id: format!("crly_att_ok_{started}"),
                    transport_mode: "cloud".to_string(),
                    node_id: Some("mock-node-1".to_string()),
                    bundle_id: Some(format!("bndl_{started}")),
                })
            });
        }
        let release = Arc::clone(&self.stall_release);
        let entered = Arc::clone(&self.stall_entered);
        Box::pin(async move {
            entered.notify_one();
            release.notified().await;
            Ok(RelaySendResult {
                relay_id: "crly_stalled_done".to_string(),
                transport_mode: "cloud".to_string(),
                node_id: Some("mock-node-1".to_string()),
                bundle_id: None,
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
    }
}

#[tokio::test]
async fn nonblocking_dispatcher_delivers_33rd_and_newly_arrived_targets_while_first_slot_stalls() {
    let root = temp_dir("nonblock-33");
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    // Mock LS accepts ALL local antigravity targets dynamically!
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ls_port = listener.local_addr().unwrap().port();
    let local_cids: Vec<String> = (1..=35)
        .map(|i| format!("aaaaaaaa-0000-4000-8000-{i:012}"))
        .collect();
    let cids_for_ls = local_cids.clone();
    let ls_handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let cids = cids_for_ls.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 32768];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let path = raw.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("");
                let resp_body = if path.ends_with("/GetAllCascadeTrajectories") {
                    let mut summaries = serde_json::Map::new();
                    for cid in &cids {
                        summaries.insert(
                            cid.clone(),
                            json!({
                                "summary": "在线健康目标",
                                "status": "CASCADE_RUN_STATUS_IDLE",
                                "stepCount": 4,
                                "lastModifiedTime": "2026-12-09T14:00:00.000Z",
                                "trajectoryMetadata": { "rootConversationId": cid }
                            }),
                        );
                    }
                    json!({ "trajectorySummaries": Value::Object(summaries) })
                } else {
                    json!({})
                };
                let bytes = serde_json::to_vec(&resp_body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&bytes).await;
            });
        }
    });

    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, false);
    let stall_release = Arc::new(tokio::sync::Notify::new());
    let stall_entered = Arc::new(tokio::sync::Notify::new());
    let bridge = Arc::new(MockStallingAndAttachmentRelayBridge {
        stall_release: Arc::clone(&stall_release),
        stall_entered: Arc::clone(&stall_entered),
        att_slots: Arc::new(tokio::sync::Semaphore::new(2)),
        att_release: Arc::new(tokio::sync::Notify::new()),
        att_started: AtomicUsize::new(0),
    });
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);
    let principal = engine.config.principals[0].clone();

    // 1) Stage 1 stalling remote target + 34 distinct local healthy targets (>32 concurrency cap!)
    let stalled_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "99999999-9999-4999-8999-999999999999"
            },
            "dedupe_key": "stalled-slot-1",
            "text": "slow stalling remote target",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let stalled_did = stalled_res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    let mut initial_local_dids = Vec::new();
    for cid in &local_cids[..34] {
        let r = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": cid
                },
                "dedupe_key": format!("fast-target-{cid}"),
                "text": "fast healthy target",
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        initial_local_dids.push(r["delivery"]["delivery_id"].as_str().unwrap().to_string());
    }

    // Start real non-blocking background scheduler loop
    let bg = engine.spawn_background_loops();

    // Wait until stalled remote target is actively in flight
    tokio::time::timeout(Duration::from_secs(2), stall_entered.notified())
        .await
        .expect("stalled remote target must start");

    // All 34 healthy targets (including #33 and #34 past the 32-slot cap!) MUST finish while slot 1 is still stalled!
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let done_cnt = {
            let store = engine.lock_store();
            initial_local_dids
                .iter()
                .filter(|did| store.get_delivery(did).unwrap().unwrap()["status"] == "accepted")
                .count()
        };
        if done_cnt == initial_local_dids.len() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "all 34 healthy targets (past 32 cap) must complete without waiting on stalled slot 1 (done={done_cnt}/34)"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    // Confirm stalled slot 1 is STILL in `dispatching` (has NOT completed yet)
    {
        let store = engine.lock_store();
        assert_eq!(store.get_delivery(&stalled_did).unwrap().unwrap()["status"], "dispatching");
    }

    // 2) Send a BRAND-NEW message (#35) while slot 1 is STILL stalled -> MUST consume notify immediately!
    let fresh_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": &local_cids[34]
            },
            "dedupe_key": "fresh-realtime-while-stalled",
            "text": "realtime newly arrived message",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let fresh_did = fresh_res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    let fresh_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let st = engine
            .lock_store()
            .get_delivery(&fresh_did)
            .unwrap()
            .unwrap()["status"]
            .as_str()
            .unwrap()
            .to_string();
        if st == "accepted" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < fresh_deadline,
            "newly arrived message must be dispatched immediately even while slot 1 stalls"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Release stalled target and clean shutdown
    stall_release.notify_waiters();
    tokio::time::sleep(Duration::from_millis(100)).await;
    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }
    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn slow_attachment_has_no_outer_truncation_and_queue_overflow_stays_prepared() {
    let root = temp_dir("slow-att-queue");
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), 1, false);
    let att_release = Arc::new(tokio::sync::Notify::new());
    let bridge = Arc::new(MockStallingAndAttachmentRelayBridge {
        stall_release: Arc::new(tokio::sync::Notify::new()),
        stall_entered: Arc::new(tokio::sync::Notify::new()),
        att_slots: Arc::new(tokio::sync::Semaphore::new(2)),
        att_release: Arc::clone(&att_release),
        att_started: AtomicUsize::new(0),
    });
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    // Stage 3 concurrent cross-machine attachment deliveries to 3 distinct targets (2 inner slots!)
    let mut dids = Vec::new();
    for idx in 1..=3 {
        let att_file = root.join(format!("large-{idx}.bin"));
        fs::write(&att_file, format!("large-payload-{idx}")).unwrap();
        let r = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": format!("77777777-0000-4000-8000-{idx:012}")
                },
                "dedupe_key": format!("slow-att-{idx}"),
                "text": format!("attachment transfer #{idx}"),
                "attachment_refs": [att_file.to_string_lossy()],
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        let did = r["delivery"]["delivery_id"].as_str().unwrap().to_string();
        let mid = r["message"]["message_id"].as_str().unwrap().to_string();
        // Verify outer engine timeout is `None` for cross-machine attachments (never truncates queued/slow bundles!)
        let store = engine.lock_store();
        let m = store.get_message(&mid).unwrap().unwrap();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(
            delivery_hard_timeout(&engine, &m, &d),
            None,
            "cross-machine attachment delivery must rely on M4 inner deadlines without outer hard truncation"
        );
        dids.push(did);
    }

    // Run non-blocking background scheduler: first 2 occupy the 2 attachment slots, 3rd hits bounded
    // inner wait -> returns `relay_transport_busy` (known_unsent=true) and MUST remain `prepared` (NOT `unknown`!)
    let bg = engine.spawn_background_loops();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut overflow_did: Option<String> = None;
    loop {
        {
            let store = engine.lock_store();
            for did in &dids {
                let d = store.get_delivery(did).unwrap().unwrap();
                if d["status"] == "prepared"
                    && d.pointer("/error/code").and_then(Value::as_str) == Some("relay_transport_busy")
                {
                    overflow_did = Some(did.clone());
                    break;
                }
            }
        }
        if overflow_did.is_some() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "3rd concurrent attachment exceeding 2 inner slots must stay prepared with relay_transport_busy"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    // Release the first 2 slow attachments -> all 3 MUST eventually reach relayed (`awaiting_remote_delivery_ack`)
    att_release.notify_waiters();
    if let Some(ref odid) = overflow_did {
        engine.clear_delivery_backoff(odid);
        let otk = engine
            .lock_store()
            .get_delivery(odid)
            .unwrap()
            .unwrap()["target_key"]
            .as_str()
            .unwrap()
            .to_string();
        engine.clear_target_unavailable_backoff(&otk);
        engine.wake_dispatcher();
    }
    let finish_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let relayed_cnt = {
            let store = engine.lock_store();
            dids.iter()
                .filter(|did| {
                    let d = store.get_delivery(did).unwrap().unwrap();
                    d["status"] == "unknown"
                        && d.pointer("/error/code").and_then(Value::as_str)
                            == Some("awaiting_remote_delivery_ack")
                })
                .count()
        };
        if relayed_cnt == 3 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < finish_deadline,
            "all 3 attachments must complete after inner slots free (relayed={relayed_cnt}/3)"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn graceful_shutdown_drains_inflight_worker_receipt_within_budget() {
    let root = temp_dir("shutdown-drain");
    let target_cid = "bbbbbbbb-1111-4111-8111-111111111111";
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let send_started = Arc::new(tokio::sync::Notify::new());
    let send_started_srv = Arc::clone(&send_started);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ls_port = listener.local_addr().unwrap().port();
    let ls_handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let notified = Arc::clone(&send_started_srv);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 32768];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let path = raw.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("");
                let resp_body = if path.ends_with("/GetAllCascadeTrajectories") {
                    json!({
                        "trajectorySummaries": {
                            target_cid: {
                                "summary": "优雅停机回执落盘测试",
                                "status": "CASCADE_RUN_STATUS_IDLE",
                                "stepCount": 4,
                                "lastModifiedTime": "2026-12-09T14:15:00.000Z",
                                "trajectoryMetadata": { "rootConversationId": target_cid }
                            }
                        }
                    })
                } else if path.ends_with("/SendUserCascadeMessage") {
                    notified.notify_one();
                    // Simulate host taking 250ms to return HTTP 200 receipt while shutdown starts!
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    json!({})
                } else {
                    json!({})
                };
                let bytes = serde_json::to_vec(&resp_body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&bytes).await;
            });
        }
    });

    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, false);
    let principal = engine.config.principals[0].clone();
    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": target_cid
            },
            "dedupe_key": "shutdown-drain-receipt-test",
            "text": "in-flight receipt must persist during shutdown drain",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let mid = res["message"]["message_id"].as_str().unwrap().to_string();

    let bg = engine.spawn_background_loops();
    tokio::time::timeout(Duration::from_secs(2), send_started.notified())
        .await
        .expect("SendUserCascadeMessage must start");

    // Trigger shutdown WHILE host receipt is still in flight (250ms < 1800ms drain budget!)
    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }

    // Receipt MUST have been durably persisted as `accepted` before scheduler exited!
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        let m = store.get_message(&mid).unwrap().unwrap();
        assert_eq!(
            d["status"], "accepted",
            "in-flight host receipt within shutdown drain budget must persist cleanly instead of dropping"
        );
        assert_eq!(m["delivery_status"], "accepted");
    }

    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn offline_target_with_32_messages_shares_backoff_without_rpc_storm() {
    let root = temp_dir("shared-backoff-32");
    let offline_cid = "cccccccc-2222-4222-8222-222222222222";
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let ctrl = Arc::new(MockLsControl {
        healthy_cid: String::new(),
        toggle_cid: String::new(),
        toggle_online: AtomicBool::new(false),
        all_traj_hits: AtomicUsize::new(0),
        send_hits: AtomicUsize::new(0),
    });
    let (ls_port, ls_handle) = spawn_mock_ls(Arc::clone(&ctrl)).await;
    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), ls_port, false);
    let principal = engine.config.principals[0].clone();

    let mut dids = Vec::new();
    for idx in 0..32 {
        let r = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": offline_cid
                },
                "dedupe_key": format!("storm-offline-{idx:02}"),
                "text": format!("queued offline #{idx}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        dids.push(r["delivery"]["delivery_id"].as_str().unwrap().to_string());
    }

    // Run real background scheduler for 700ms (< 2s initial target backoff):
    // Shared target backoff MUST cap attempts to EXACTLY 1 (never 32 rapid-fire self-wakes!).
    let bg = engine.spawn_background_loops();
    tokio::time::sleep(Duration::from_millis(700)).await;
    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }

    {
        let store = engine.lock_store();
        let attempted: usize = dids
            .iter()
            .filter(|did| store.get_delivery(did).unwrap().unwrap()["attempt_count"].as_i64().unwrap_or(0) > 0)
            .count();
        assert_eq!(
            attempted, 1,
            "shared target unavailable backoff must prevent 32 back-to-back RPC probes on offline target"
        );
    }

    ls_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

struct MockFallbackPrimaryBackend {
    primary_calls: AtomicUsize,
}

impl RelayBackend for MockFallbackPrimaryBackend {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call tokio_util::sync::CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        let has_att = !request.attachments.is_empty();
        let n = self.primary_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if has_att {
                Err(RelayError::new(
                    "relay_transport_busy",
                    "cloud relay attachment concurrency limit reached",
                )
                .before_send())
            } else {
                Ok(RelaySendResult {
                    relay_id: format!("crly_primary_ok_{n}"),
                    transport_mode: "cloud".to_string(),
                    node_id: Some("mock-cloud-1".to_string()),
                    bundle_id: None,
                })
            }
        })
    }

    fn poll<'call>(
        &'call self,
        _kind: RelayPollKind,
        _cancel: &'call tokio_util::sync::CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn acknowledge<'call>(&'call self, _event: &'call RelayInboundEvent) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.to_string(),
            peer_id: format!("M_{target_machine}"),
            sender_account: String::new(),
            relay_key: format!("cloud-{target_machine}"),
            group_id: format!("M_{target_machine}"),
            route_generation: 1,
        })
    }

    fn bundles_enabled(&self) -> bool {
        true
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "mock_cloud_primary", "healthy": true })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

struct MockFallbackQqBackend {
    qq_send_calls: AtomicUsize,
}

impl RelayBackend for MockFallbackQqBackend {
    fn send<'call>(
        &'call self,
        _request: &'call RelaySendRequest,
        _cancel: &'call tokio_util::sync::CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        self.qq_send_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {
            Ok(RelaySendResult {
                relay_id: "rly_qq_should_never_be_called".to_string(),
                transport_mode: "qq_fallback".to_string(),
                node_id: None,
                bundle_id: None,
            })
        })
    }

    fn poll<'call>(
        &'call self,
        _kind: RelayPollKind,
        _cancel: &'call tokio_util::sync::CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn acknowledge<'call>(&'call self, _event: &'call RelayInboundEvent) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.to_string(),
            peer_id: format!("M_{target_machine}"),
            sender_account: "qq-bot".to_string(),
            relay_key: format!("qq-{target_machine}"),
            group_id: "999999".to_string(),
            route_generation: 1,
        })
    }

    fn bundles_enabled(&self) -> bool {
        true
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "mock_qq_fallback" })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn fallback_relay_transport_busy_never_cools_cloud_or_hits_qq_and_stays_prepared() {
    let root = temp_dir("fallback-busy-no-qq");
    let upload_dir = root.join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    // 4 KiB attachment: exceeds configured 1 KiB QQ limit while valid for cloud primary!
    let big_file = upload_dir.join("cloud-only-bundle.bin");
    fs::write(&big_file, vec![0x5Au8; 4096]).unwrap();

    let primary = Arc::new(MockFallbackPrimaryBackend {
        primary_calls: AtomicUsize::new(0),
    });
    let qq_fallback = Arc::new(MockFallbackQqBackend {
        qq_send_calls: AtomicUsize::new(0),
    });
    let mut policy = FallbackPolicy::default();
    policy.fallback_max_attachment_bytes = 1024;
    policy.fallback_max_total_bytes = 1024;
    policy.allowed_attachment_roots = vec![upload_dir.clone()];

    let transport = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq_fallback) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );

    let engine = build_ag_engine(root.join("state"), root.join("ag-data"), 1, false);
    let bridge = M4RelayBridge::new(
        Arc::clone(&transport),
        "development".to_string(),
        vec!["training".to_string()],
        engine.shutdown.clone(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    // 1) Send cloud-allowed (>QQ limit) attachment when primary hits `relay_transport_busy`
    let att_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "dddddddd-3333-4333-8333-333333333333"
            },
            "dedupe_key": "fallback-busy-att-1",
            "text": "large attachment hitting local cloud concurrency cap",
            "attachment_refs": [big_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let att_did = att_res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        let d = store.get_delivery(&att_did).unwrap().unwrap();
        assert_eq!(
            d["status"], "prepared",
            "real FallbackRelayTransport + M4RelayBridge must preserve relay_transport_busy as prepared (never relay_bundle_too_large/failed_before_send!)"
        );
        assert_eq!(d["error"]["code"], "relay_transport_busy");
    }
    assert_eq!(
        qq_fallback.qq_send_calls.load(Ordering::SeqCst),
        0,
        "local relay_transport_busy must NEVER fall back to QQ"
    );
    assert_eq!(primary.primary_calls.load(Ordering::SeqCst), 1);

    // 2) Send a normal text message right after -> MUST still use healthy cloud primary (zero cooldown!) and 0 QQ calls!
    let txt_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "eeeeeeee-4444-4444-8444-444444444444"
            },
            "dedupe_key": "fallback-busy-text-after",
            "text": "follow-up text confirming cloud is NOT cooled down",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let txt_did = txt_res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        let d = store.get_delivery(&txt_did).unwrap().unwrap();
        assert_eq!(d["status"], "unknown");
        assert_eq!(d["error"]["code"], "awaiting_remote_delivery_ack");
        assert_eq!(d["evidence"]["evidence"]["transport_mode"], "cloud");
    }
    assert_eq!(
        qq_fallback.qq_send_calls.load(Ordering::SeqCst),
        0,
        "cloud must remain un-cooled so follow-up text goes directly to cloud primary with 0 QQ calls"
    );
    assert_eq!(primary.primary_calls.load(Ordering::SeqCst), 2);

    let _ = fs::remove_dir_all(&root);
}
