use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use comm_core::serve::config::{DeploymentConfig, ScopeConfig, ServiceConfig};
use comm_core::serve::engine::events::{
    handle_events_tool, pending_event_denial, tick_events_once,
};
use comm_core::serve::engine::messaging::dispatch_pending_once;
use comm_core::serve::engine::relay_bridge::M4RelayBridge;
use comm_core::serve::engine::status::handle_get_status;
use comm_core::serve::engine::{CoreEngine, RelayPeerInboundPolicy};
use comm_core::serve::hosts::antigravity::{
    classify_error_step, evaluate_execution_failure, extract_waiting_interaction,
    AntigravityLsClient, ErrorRetryability, ResolvedLsEndpoint,
};
use comm_core::serve::relay::{
    FallbackRelayTransport, RelayBackend, RelayFuture, RelayInboundEvent, RelaySendRequest,
    RelaySendResult,
};
use comm_core::serve::store::{
    BoardCreate, BoardIdentity, BoardSettings, CoreStore, EventSubscriptionPatch, StoreIdentity,
};
use http_body_util::Full;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const OWNER: &str = "11111111-1111-4111-8111-111111111111";
const OTHER: &str = "22222222-2222-4222-8222-222222222222";
const MISSING: &str = "failed to construct executor: unknown model key MODEL_TEST: model not found";

fn error_step(text: &str) -> Value {
    json!({"type":"CORTEX_STEP_TYPE_ERROR_MESSAGE","errorMessage":{"error":{"shortError":text}}})
}

#[test]
fn model_catalog_miss_is_never_a_recovery_or_an_upstream_404() {
    for (text, code, detail, retry) in [
        (
            MISSING,
            "executor_error",
            "executor_model_not_found",
            ErrorRetryability::Never,
        ),
        (
            "failed to construct executor: other",
            "executor_error",
            "executor_construct_error",
            ErrorRetryability::Never,
        ),
        (
            "failed to construct executor: unknown model key X",
            "executor_error",
            "executor_construct_error",
            ErrorRetryability::Never,
        ),
        (
            "models/example is not found",
            "api_error",
            "fatal_request_error",
            ErrorRetryability::Never,
        ),
        (
            "failed to construct executor: plan model not specified",
            "plan_model_not_specified",
            "plan_model_not_specified",
            ErrorRetryability::PlanModel,
        ),
    ] {
        let step = error_step(text);
        let classified = classify_error_step(&step).unwrap();
        assert_eq!(classified.code, code);
        assert_eq!(classified.detail_code, detail);
        assert_eq!(classified.retryability, retry);
        let summary = evaluate_execution_failure(&[step], Some("IDLE"), None).unwrap();
        assert_eq!(summary.retryable, Some(retry.is_auto_recoverable()));
        assert_eq!(summary.detail_code.as_deref(), Some(detail));
        assert!(!json!(summary).to_string().contains("MODEL_TEST"));
    }
    let mut split = error_step("failed to construct executor:");
    split["errorMessage"]["error"]["details"] = json!("unknown model key X: model not found");
    assert_eq!(
        classify_error_step(&split).unwrap().detail_code,
        "executor_construct_error"
    );
}

fn waiting(action: &str, target: &str) -> Value {
    json!({
        "stepIndex":4537,
        "step":{
            "status":"CORTEX_STEP_STATUS_WAITING",
            "requestedInteraction":{"permission":{"resource":{
                "action":action, "target":target, "args":"PRIVATE_INPUT"
            }}}
        }
    })
}

#[test]
fn permission_details_are_reduced_to_a_bounded_projection() {
    for summary in [
        json!({}),
        json!({"waitingSteps":[]}),
        json!({"waitingSteps":null}),
    ] {
        assert_eq!(extract_waiting_interaction(&summary), None);
    }
    for target in [
        "communication-core/communication_events",
        "sandbox/sandbox_exec",
        "superswarm/swarm_spawn",
    ] {
        let projection =
            extract_waiting_interaction(&json!({"waitingSteps":[waiting("mcp", target)]})).unwrap();
        assert_eq!(projection["kind"], "permission");
        assert_eq!(projection["action"], "mcp");
        assert_eq!(projection["target"], target);
        assert!(!projection.to_string().contains("PRIVATE_INPUT"));
    }
    for (action, target) in [
        ("command", "service/tool"),
        ("read", "PRIVATE_INPUT"),
        ("mcp", "C:/private"),
        ("mcp", "notes/draft.txt"),
        ("mcp", "fs/../private"),
        ("mcp", "one/two/three"),
        ("mcp", "tool/call --secret"),
        ("mcp", "server/tool\n"),
        ("mcp", "server\\key"),
        ("mcp", "https://server/tool"),
        ("mcp", "server/tool?token=KEY"),
        ("mcp", &format!("server/{}", "x".repeat(200))),
    ] {
        let projection =
            extract_waiting_interaction(&json!({"waitingSteps":[waiting(action,target)]})).unwrap();
        assert_eq!(projection["kind"], "permission");
        assert_eq!(projection["action"], action);
        assert!(projection.get("target").is_none(), "{projection}");
        assert!(!projection.to_string().contains("PRIVATE_INPUT"));
    }
    let mut step = waiting("PRIVATE_INPUT", "server/tool");
    step["stepIndex"] = json!("PRIVATE_INPUT");
    step["step"]["status"] = json!("PRIVATE_INPUT");
    let result = extract_waiting_interaction(&json!({"waitingSteps":[step]})).unwrap();
    assert_eq!(result, json!({"waiting_step_count":1,"kind":"permission"}));

    // Malformed arrays / non-object step values MUST return None
    for malformed in [
        json!({"waitingSteps":[null]}),
        json!({"waitingSteps":[{"step":null}]}),
        json!({"waitingSteps":[{"step":"bad"}]}),
    ] {
        assert_eq!(extract_waiting_interaction(&malformed), None, "{malformed}");
    }

    // Mixed array: skip null & non-waiting entries, select real waiting item, count only valid objects
    let mixed = json!({
        "waitingSteps": [
            null,
            {"stepIndex": 10, "step": {"status": "CORTEX_STEP_STATUS_DONE"}},
            waiting("mcp", "sandbox/sandbox_exec")
        ]
    });
    let mixed_proj = extract_waiting_interaction(&mixed).unwrap();
    assert_eq!(mixed_proj["waiting_step_count"], 2);
    assert_eq!(mixed_proj["step_index"], 4537);
    assert_eq!(mixed_proj["action"], "mcp");
    assert_eq!(mixed_proj["target"], "sandbox/sandbox_exec");

    // Expanded safe action whitelist (browser/terminal/edit_file) preserves action and strips target
    for action in ["browser", "terminal", "bash", "powershell", "edit_file"] {
        let proj =
            extract_waiting_interaction(&json!({"waitingSteps":[waiting(action, "server/tool")]})).unwrap();
        assert_eq!(proj["action"], action);
        assert!(proj.get("target").is_none());
    }

    // High-risk secret / token prefixes in MCP target segments MUST be stripped
    for secret_target in [
        "server/sk-demo123456",
        "server/ghp_secret123",
        "server/AIzaSyDemoKey",
        "server/eyJhbGciOiJIUzI1NiJ9",
        "sk-leak/tool",
    ] {
        let proj =
            extract_waiting_interaction(&json!({"waitingSteps":[waiting("mcp", secret_target)]}))
                .unwrap();
        assert_eq!(proj["action"], "mcp");
        assert!(proj.get("target").is_none(), "{secret_target} -> {proj}");
    }
}

fn identity(machine: &str, conversation: &str) -> StoreIdentity {
    StoreIdentity {
        machine_id: machine.into(),
        host: "antigravity".into(),
        surface: "desktop".into(),
        conversation_id: conversation.into(),
    }
}

fn scope(machine: &str) -> Value {
    json!({"machine_id":machine,"host":"antigravity","surface":"desktop"})
}

fn configuration(machine: &str) -> (ServiceConfig, DeploymentConfig) {
    let cfg = serde_json::from_value(json!({
        "local_machine_id":machine, "adapter_mode":"mock",
        "principals":[
            {"id":"bound","token":"test-only-bound","identity":identity(machine, OWNER),
             "allowed_target_scopes":[scope("local"),scope("peer")]},
            {"id":"shared","token":"test-only-shared","identity":identity(machine, "*"),
             "caller_scope":scope(machine),"allowed_target_scopes":[scope(machine)]}
        ],
        "conversation_routes":[
            {"machine_id":machine,"host":"antigravity","surface":"desktop","adapter_id":"antigravity-ls",
             "capabilities":{"next_model_boundary":true,"when_idle":true}},
            {"machine_id":"peer","host":"antigravity","surface":"desktop","adapter_id":"core-remote-relay",
             "capabilities":{"next_model_boundary":true,"when_idle":true}}
        ]
    })).unwrap();
    let deployment = serde_json::from_value(json!({
        "events":{"enabled":true,"principalIds":["bound"]},
        "boards":{"enabled":true,"principalIds":["bound"]}
    }))
    .unwrap();
    (cfg, deployment)
}

struct Database(PathBuf);

impl Database {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("event-auth-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn open(&self, settings: &(ServiceConfig, DeploymentConfig)) -> Arc<CoreEngine> {
        let store = CoreStore::open(&self.0.join("core.sqlite")).unwrap();
        CoreEngine::build(
            store,
            settings.0.clone(),
            self.0.clone(),
            Some(settings.1.clone()),
        )
        .unwrap()
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        for file in ["core.sqlite", "core.sqlite-shm", "core.sqlite-wal"] {
            let _ = std::fs::remove_file(self.0.join(file));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

struct Link {
    machine: String,
    inbound: broadcast::Sender<RelayInboundEvent>,
    outbound: broadcast::Sender<RelayInboundEvent>,
}

impl RelayBackend for Link {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            let relay_id = Uuid::new_v4().to_string();
            self.outbound
                .send(RelayInboundEvent {
                    seq: 1,
                    relay_id: relay_id.clone(),
                    from_machine: self.machine.clone(),
                    transport_mode: "cloud".into(),
                    op: request.op.clone(),
                    frame: json!(request),
                    attachments: Vec::new(),
                    received_at: Utc::now().to_rfc3339(),
                })
                .unwrap();
            Ok(RelaySendResult {
                relay_id,
                transport_mode: "cloud".into(),
                node_id: None,
                bundle_id: None,
            })
        })
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
        Some(self.inbound.subscribe())
    }

    fn healthy(&self) -> bool {
        true
    }
    fn diagnostics(&self) -> Value {
        json!({})
    }
    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

async fn serve_summaries() -> (u16, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let handler = service_fn(|req: hyper::Request<hyper::body::Incoming>| async move {
                let body = match req.uri().path().rsplit('/').next().unwrap() {
                    "GetAllCascadeTrajectories" => json!({"trajectorySummaries":{
                        (OWNER):{"status":"IDLE","stepCount":1,"waitingSteps":[
                            waiting("mcp","communication-core/communication_events"),
                            waiting("read","PRIVATE_INPUT")
                        ]},
                        (OTHER):{"status":"RUNNING","waitingSteps":[]}
                    }}),
                    "GetCascadeTrajectorySteps" => json!({"steps":[error_step(MISSING)]}),
                    method => panic!("Unexpected LS request {method}"),
                };
                Ok::<_, std::convert::Infallible>(hyper::Response::new(Full::new(Bytes::from(
                    body.to_string(),
                ))))
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(socket), handler)
                .await;
        }
    });
    (port, task)
}

#[tokio::test]
async fn get_status_round_trips_waiting_and_failure_over_real_status_reply() {
    let local_db = Database::new();
    let peer_db = Database::new();
    let local = local_db.open(&configuration("local"));
    let mut peer = peer_db.open(&configuration("peer"));
    let (port, server) = serve_summaries().await;
    let client = AntigravityLsClient::new("fixture.exe".into(), None, 2000)
        .with_data_dir(Some(peer_db.0.clone()))
        .with_static_endpoints(vec![ResolvedLsEndpoint {
            pid: 42,
            csrf: "fixture".into(),
            ports: vec![port],
            known_http_port: Some(port),
            known_https_port: None,
            host_pid: Some(42),
            host_ports: vec![port],
        }]);
    Arc::get_mut(&mut peer).unwrap().ag_client = Some(Arc::new(client));
    peer.set_relay_peer_policies(
        [(
            "local".to_owned(),
            RelayPeerInboundPolicy {
                allow_status: true,
                status_hosts: vec![ScopeConfig {
                    machine_id: "peer".into(),
                    host: "antigravity".into(),
                    surface: "desktop".into(),
                }],
                ..Default::default()
            },
        )]
        .into(),
    );
    let (left, _) = broadcast::channel(8);
    let (right, _) = broadcast::channel(8);
    let mut workers = Vec::new();
    for (engine, inbound, outbound) in [(&local, &left, &right), (&peer, &right, &left)] {
        let backend = Link {
            machine: engine.local_machine_id.clone(),
            inbound: inbound.clone(),
            outbound: outbound.clone(),
        };
        let transport = Arc::new(FallbackRelayTransport::new(Arc::new(backend), None));
        let bridge = M4RelayBridge::new(
            transport,
            engine.local_machine_id.clone(),
            Vec::new(),
            engine.shutdown.clone(),
        );
        engine.attach_relay_bridge(bridge.clone());
        workers.extend(bridge.spawn_workers(engine.clone()));
    }
    tokio::task::yield_now().await;
    for conversation in [OWNER, OTHER] {
        let target = json!(identity("peer", conversation));
        let direct = handle_get_status(
            &peer,
            &peer.config.principals[0],
            &identity("peer", OWNER),
            &target,
        )
        .await
        .unwrap();
        let remote = tokio::time::timeout(
            Duration::from_secs(5),
            handle_get_status(
                &local,
                &local.config.principals[0],
                &identity("local", OWNER),
                &target,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        for status in [&direct, &remote] {
            assert!(status["host_online"].as_bool().unwrap());
            if conversation == OWNER {
                assert_eq!(
                    status["waiting_interaction"],
                    json!({
                        "waiting_step_count":2,"step_index":4537,"step_status":"CORTEX_STEP_STATUS_WAITING",
                        "kind":"permission","action":"mcp","target":"communication-core/communication_events"
                    })
                );
                assert_eq!(
                    status["execution_failure"]["detail_code"],
                    "executor_model_not_found"
                );
                assert_eq!(status["execution_failure"]["retryable"], false);
            } else {
                assert!(status.get("waiting_interaction").is_none());
            }
            assert!(!status.to_string().contains("PRIVATE_INPUT"));
        }
    }
    local.shutdown.cancel();
    peer.shutdown.cancel();
    for worker in workers {
        worker.await.unwrap();
    }
    server.abort();
    let _ = server.await;
}

const BOARD: &str = "b-example";

fn subscribe_and_queue(engine: &CoreEngine, targets: Value, principal_index: usize) -> String {
    let caller = identity("local", OWNER);
    let principal = &engine.config.principals[principal_index];
    let result = handle_events_tool(
        engine,
        principal,
        &caller,
        &json!({
            "action":"subscribe","alias":"fixture","provider":"local_event",
            "source":{"topic":"job.done"},"targets":targets,
            "delivery_policy":"when_idle","coalesce_ms":0
        }),
    )
    .unwrap();
    let sub = &result["subscription"];
    assert_eq!(sub["owner_principal_id"], principal.id);
    let response = handle_events_tool(
        engine,
        principal,
        &caller,
        &json!({
            "action":"emit","topic":"job.done","title":"completed"
        }),
    )
    .unwrap();
    assert_eq!(
        response["queued_deliveries"],
        targets.as_array().unwrap().len()
    );
    sub["subscription_id"].as_str().unwrap().to_owned()
}

fn create_board(engine: &CoreEngine) {
    let creator: BoardIdentity = serde_json::from_value(json!(identity("local", OWNER))).unwrap();
    engine
        .lock_store()
        .create_board(BoardCreate {
            board_id: BOARD,
            host_machine_id: "local",
            title: "fixture",
            settings: BoardSettings::default(),
            creator: &creator,
            now_iso: &Utc::now().to_rfc3339(),
        })
        .unwrap();
}

fn assert_denied(engine: &CoreEngine, sub_id: &str) {
    let store = engine.lock_store();
    let health = store.event_delivery_health(sub_id).unwrap();
    assert_eq!(health.pending_deliveries, 0);
    assert_eq!(
        health.last_delivery_issue.unwrap().last_error,
        "target_permission_denied"
    );
    assert!(store.list_deliveries(None, 10, None).unwrap().is_empty());
}

async fn tick_with_mock_dispatch(engine: &Arc<CoreEngine>) {
    let dispatch = async {
        loop {
            dispatch_pending_once(engine).await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::select! {
        _ = tick_events_once(engine) => {},
        _ = dispatch => unreachable!(),
    }
}

#[tokio::test]
async fn delayed_self_reminder_checks_exact_owner_and_feature_even_with_another_shared_principal() {
    for case in ["missing", "moved", "revoked", "disabled", "changed_scope"] {
        let db = Database::new();
        let mut settings = configuration("local");
        let initial = db.open(&settings);
        let index = usize::from(case == "changed_scope");
        let sub = subscribe_and_queue(&initial, json!([identity("local", OWNER)]), index);
        drop(initial);
        match case {
            "missing" => {
                settings.0.principals.remove(0);
            }
            "moved" => settings.0.principals[0].identity.conversation_id = OTHER.into(),
            "revoked" => settings.1.events.as_mut().unwrap().principal_ids = vec!["shared".into()],
            "disabled" => settings.1.events.as_mut().unwrap().enabled = false,
            "changed_scope" => {
                settings.0.principals[1].caller_scope.as_mut().unwrap().host = "codex".into()
            }
            _ => unreachable!(),
        }
        let restarted = db.open(&settings);
        tick_events_once(&restarted).await;
        assert_denied(&restarted, &sub);
    }
}

#[tokio::test]
async fn target_narrowing_never_borrows_a_higher_priority_shared_scope() {
    let db = Database::new();
    let mut settings = configuration("local");
    let initial = db.open(&settings);
    let sub = subscribe_and_queue(&initial, json!([identity("local", OTHER)]), 0);
    drop(initial);
    settings.0.principals[0].allowed_target_scopes.clear();
    settings.0.principals.reverse();
    let restarted = db.open(&settings);
    tick_events_once(&restarted).await;
    assert_denied(&restarted, &sub);
}

#[tokio::test]
async fn board_rechecks_owner_events_and_board_access_before_posting() {
    for case in ["missing", "events", "board", "disabled", "removed"] {
        let db = Database::new();
        let mut settings = configuration("local");
        let initial = db.open(&settings);
        create_board(&initial);
        let sub = subscribe_and_queue(&initial, json!([{"board_id":BOARD}]), 0);
        drop(initial);
        match case {
            "missing" => {
                settings.0.principals.remove(0);
            }
            "events" => settings.1.events.as_mut().unwrap().principal_ids = vec!["other".into()],
            "board" => settings.1.boards.as_mut().unwrap().principal_ids = vec!["shared".into()],
            "disabled" => settings.1.boards.as_mut().unwrap().enabled = false,
            "removed" => settings.1.boards = None,
            _ => unreachable!(),
        }
        let restarted = db.open(&settings);
        tick_events_once(&restarted).await;
        assert_denied(&restarted, &sub);
        assert_eq!(
            restarted
                .lock_store()
                .get_board(BOARD)
                .unwrap()
                .unwrap()
                .board_seq,
            0
        );
    }
}

#[tokio::test]
async fn authorized_self_peer_board_and_legacy_owners_survive_restart() {
    for case in ["shared", "bound", "legacy_exact", "legacy_scope"] {
        let db = Database::new();
        let mut settings = configuration("local");
        let initial = db.open(&settings);
        create_board(&initial);
        let sub = subscribe_and_queue(
            &initial,
            json!([
                identity("local", OWNER), identity("local",OTHER), {"board_id":BOARD}
            ]),
            usize::from(case == "shared"),
        );
        if case.starts_with("legacy") {
            let owner_key =
                comm_core::serve::store::identity_key(&identity("local", OWNER)).unwrap();
            initial
                .lock_store()
                .update_event_subscription(
                    &owner_key,
                    &sub,
                    EventSubscriptionPatch {
                        owner_principal_id: Some(None),
                        ..Default::default()
                    },
                    Utc::now().timestamp_millis(),
                )
                .unwrap()
                .unwrap();
            settings
                .0
                .principals
                .remove(usize::from(case == "legacy_exact"));
        }
        drop(initial);
        let restarted = db.open(&settings);
        tick_with_mock_dispatch(&restarted).await;
        let store = restarted.lock_store();
        let health = store.event_delivery_health(&sub).unwrap();
        assert_eq!(health.pending_deliveries, 0, "{case}");
        assert_eq!(health.last_delivery_issue, None, "{case}");
        let messages = store.list_deliveries(Some(&["accepted"]), 8, None).unwrap();
        assert_eq!(messages.len(), 2, "{case}");
        assert_ne!(messages[0]["target_key"], messages[1]["target_key"]);
        assert_eq!(
            store.get_board(BOARD).unwrap().unwrap().board_seq,
            1,
            "{case}"
        );
    }
}

#[tokio::test]
async fn prepared_before_restart_is_checked_again_at_actual_dispatch() {
    let db = Database::new();
    let mut settings = configuration("local");
    settings.0.principals[0].allowed_target_scopes.clear();
    let initial = db.open(&settings);
    subscribe_and_queue(&initial, json!([identity("local", OWNER)]), 0);
    tick_events_once(&initial).await;
    let prepared = initial
        .lock_store()
        .list_deliveries(Some(&["prepared"]), 2, None)
        .unwrap();
    assert_eq!(prepared.len(), 1);
    drop(initial);
    settings.0.principals.remove(0);
    let restarted = db.open(&settings);
    dispatch_pending_once(&restarted).await;
    let after = restarted
        .lock_store()
        .list_deliveries(None, 2, None)
        .unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0]["delivery_id"], prepared[0]["delivery_id"]);
    assert_eq!(after[0]["status"], "failed_before_send");
    assert_eq!(after[0]["error"]["code"], "target_permission_denied");
}

fn allow_reconciliation_now(db: &Database, sub: &str) {
    let connection = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
    let rows = connection
        .execute(
            "UPDATE event_deliveries SET next_retry_at=0 WHERE subscription_id=? AND status='pending'",
            [sub],
        )
        .unwrap();
    assert_eq!(rows, 1);
}

#[tokio::test]
async fn revocation_never_relabels_an_unknown_or_discards_its_late_ack() {
    let db = Database::new();
    let mut settings = configuration("local");
    let initial = db.open(&settings);
    let sub = subscribe_and_queue(&initial, json!([identity("local", OWNER)]), 0);
    tick_events_once(&initial).await;
    let delivery_id = {
        let mut store = initial.lock_store();
        let deliveries = store.list_deliveries(Some(&["prepared"]), 2, None).unwrap();
        assert_eq!(deliveries.len(), 1);
        let id = deliveries[0]["delivery_id"].as_str().unwrap();
        for (before, attempt, after) in [
            ("prepared", 0, "dispatching"),
            ("dispatching", 1, "unknown"),
        ] {
            store
                .commit_delivery_transition(
                    id,
                    before,
                    attempt,
                    &json!({"status":after,"attempt_count":1,"updated_at":Utc::now().to_rfc3339()}),
                    None,
                )
                .unwrap()
                .unwrap();
        }
        id.to_owned()
    };
    drop(initial);
    settings.0.principals.clear();
    let restarted = db.open(&settings);
    allow_reconciliation_now(&db, &sub);
    tick_events_once(&restarted).await;
    {
        let mut store = restarted.lock_store();
        let health = store.event_delivery_health(&sub).unwrap();
        assert_eq!(health.pending_deliveries, 1);
        assert_eq!(
            health.last_delivery_issue.unwrap().last_error,
            "delivery_unconfirmed"
        );
        store
            .commit_delivery_transition(
                &delivery_id,
                "unknown",
                1,
                &json!({"status":"accepted","updated_at":Utc::now().to_rfc3339()}),
                Some("accepted"),
            )
            .unwrap()
            .unwrap();
    }
    allow_reconciliation_now(&db, &sub);
    tick_events_once(&restarted).await;
    let store = restarted.lock_store();
    let health = store.event_delivery_health(&sub).unwrap();
    assert_eq!(health.pending_deliveries, 0);
    assert!(health.last_delivery_issue.is_none());
    let deliveries = store.list_deliveries(None, 4, None).unwrap();
    assert_eq!(deliveries.len(), 1);
    assert_eq!(deliveries[0]["delivery_id"], delivery_id);
    assert_eq!(deliveries[0]["attempt_count"], 1);
    assert_eq!(deliveries[0]["status"], "accepted");
}

#[tokio::test]
async fn ordinary_unsubscribe_preserves_pending_without_allowing_revoked_authority() {
    for revoke in [false, true] {
        let db = Database::new();
        let mut settings = configuration("local");
        let initial = db.open(&settings);
        let receiver = identity("local", OTHER);
        let sub = subscribe_and_queue(&initial, json!([receiver]), 0);
        tick_events_once(&initial).await;
        let pending = initial
            .lock_store()
            .list_deliveries(Some(&["prepared"]), 2, None)
            .unwrap();
        assert_eq!(pending.len(), 1);
        let receipt = comm_core::serve::engine::messaging::handle_get_message(
            &initial,
            &receiver,
            &json!({"message_id":pending[0]["message_id"]}),
        )
        .await
        .unwrap();
        assert!(receipt["message"].get("event_authority").is_none());
        let removed = handle_events_tool(
            &initial,
            &initial.config.principals[0],
            &identity("local", OWNER),
            &json!({"action":"unsubscribe","subscription_id":sub}),
        )
        .unwrap();
        assert_eq!(removed["removed"], true);
        drop(initial);
        if revoke {
            settings.0.principals.remove(0);
        }
        let restarted = db.open(&settings);
        dispatch_pending_once(&restarted).await;
        let after = restarted
            .lock_store()
            .list_deliveries(None, 2, None)
            .unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0]["delivery_id"], pending[0]["delivery_id"]);
        if revoke {
            assert_eq!(after[0]["status"], "failed_before_send");
            assert_eq!(after[0]["error"]["code"], "target_permission_denied");
        } else {
            assert_eq!(after[0]["status"], "accepted");
        }
    }
}

#[tokio::test]
async fn disabled_scheduler_retires_pending_without_collecting_new_events() {
    let db = Database::new();
    let mut settings = configuration("local");
    let initial = db.open(&settings);
    let sub = subscribe_and_queue(&initial, json!([identity("local", OWNER)]), 0);
    // Also register a timer subscription and force it overdue BEFORE disabling events
    let timer_res = handle_events_tool(
        &initial,
        &initial.config.principals[0],
        &identity("local", OWNER),
        &json!({
            "action":"subscribe","alias":"overdue-timer","provider":"timer",
            "source":{"kind":"interval","interval_sec":60},
            "targets":[identity("local", OWNER)]
        }),
    )
    .unwrap();
    let timer_sub = timer_res["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();
    drop(initial);
    {
        let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
        conn.execute(
            "UPDATE event_subscriptions SET next_poll_at = 1 WHERE subscription_id = ?",
            [&timer_sub],
        )
        .unwrap();
    }
    settings.1.events.as_mut().unwrap().enabled = false;
    let restarted = db.open(&settings);
    let workers = restarted.spawn_background_loops();
    let retired = tokio::time::timeout(Duration::from_secs(5), async {
        while restarted
            .lock_store()
            .event_delivery_health(&sub)
            .unwrap()
            .pending_deliveries
            > 0
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    restarted.shutdown.cancel();
    for worker in workers {
        worker.await.unwrap();
    }
    retired.unwrap();
    assert_denied(&restarted, &sub);
    // Overdue timer MUST NOT have collected any new event while `events.enabled == false`
    let timer_after = restarted
        .lock_store()
        .get_event_subscription_by_id(&timer_sub)
        .unwrap()
        .unwrap();
    assert_eq!(timer_after.trigger_count, 0);
    drop(restarted);
    settings.1.events.as_mut().unwrap().enabled = true;
    let enabled = db.open(&settings);
    tick_events_once(&enabled).await;
    assert_denied(&enabled, &sub);
}

#[tokio::test]
async fn legacy_subscription_survives_when_narrow_bound_and_wide_shared_principals_coexist() {
    let db = Database::new();
    let mut settings = configuration("local");
    // Production shape: narrow exact bound principal (no cross-target / no board access)
    // coexists alongside a wider shared-host principal (`caller_scope` with full target & board access).
    settings.0.principals[0].allowed_target_scopes.clear();
    settings.1.events.as_mut().unwrap().principal_ids = vec!["bound".into(), "shared".into()];
    settings.1.boards.as_mut().unwrap().principal_ids = vec!["shared".into()];

    let initial = db.open(&settings);
    create_board(&initial);
    let sub = subscribe_and_queue(
        &initial,
        json!([identity("local", OWNER), identity("local", OTHER), {"board_id": BOARD}]),
        1, // created via shared principal
    );
    // Clear owner_principal_id to simulate a pre-Plan-17 legacy row in production core.sqlite
    let owner_key = comm_core::serve::store::identity_key(&identity("local", OWNER)).unwrap();
    initial
        .lock_store()
        .update_event_subscription(
            &owner_key,
            &sub,
            EventSubscriptionPatch {
                owner_principal_id: Some(None),
                ..Default::default()
            },
            Utc::now().timestamp_millis(),
        )
        .unwrap()
        .unwrap();
    drop(initial);

    let restarted = db.open(&settings);
    tick_with_mock_dispatch(&restarted).await;
    let store = restarted.lock_store();
    let health = store.event_delivery_health(&sub).unwrap();
    assert_eq!(health.pending_deliveries, 0);
    assert_eq!(health.last_delivery_issue, None);
    let accepted = store.list_deliveries(Some(&["accepted"]), 8, None).unwrap();
    assert_eq!(accepted.len(), 2);
    assert_eq!(store.get_board(BOARD).unwrap().unwrap().board_seq, 1);
}

#[tokio::test]
async fn legacy_unsubscribed_prepared_message_blocked_when_events_disabled() {
    let db = Database::new();
    let mut settings = configuration("local");
    let initial = db.open(&settings);
    let sub = subscribe_and_queue(&initial, json!([identity("local", OWNER)]), 0);
    tick_events_once(&initial).await;
    let pending = initial
        .lock_store()
        .list_deliveries(Some(&["prepared"]), 2, None)
        .unwrap();
    assert_eq!(pending.len(), 1);
    let mid = pending[0]["message_id"].as_str().unwrap().to_owned();

    // Unsubscribe and strip `event_authority` directly in SQLite to simulate a pre-Plan-17 staged message
    handle_events_tool(
        &initial,
        &initial.config.principals[0],
        &identity("local", OWNER),
        &json!({"action":"unsubscribe","subscription_id":sub}),
    )
    .unwrap();
    drop(initial);
    {
        let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT record_json FROM messages WHERE message_id = ?",
                [&mid],
                |r| r.get(0),
            )
            .unwrap();
        let mut parsed: Value = serde_json::from_str(&raw).unwrap();
        parsed.as_object_mut().unwrap().remove("event_authority");
        conn.execute(
            "UPDATE messages SET record_json = ? WHERE message_id = ?",
            rusqlite::params![parsed.to_string(), &mid],
        )
        .unwrap();
    }

    settings.1.events.as_mut().unwrap().enabled = false;
    let restarted = db.open(&settings);
    dispatch_pending_once(&restarted).await;
    let after = restarted.lock_store().list_deliveries(None, 2, None).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0]["status"], "failed_before_send");
    assert_eq!(after[0]["error"]["code"], "target_permission_denied");
}

#[tokio::test]
async fn update_targets_refreshes_owner_principal_id_for_delayed_trigger() {
    let db = Database::new();
    let mut settings = configuration("local");
    // `bound` can only self-notify; `shared` can notify OTHER and post to BOARD
    settings.0.principals[0].allowed_target_scopes.clear();
    settings.1.boards.as_mut().unwrap().principal_ids = vec!["shared".into()];

    let engine = db.open(&settings);
    create_board(&engine);
    let caller = identity("local", OWNER);
    let created = handle_events_tool(
        &engine,
        &engine.config.principals[0], // narrow bound principal
        &caller,
        &json!({
            "action":"subscribe","alias":"expand-me","provider":"local_event",
            "source":{"topic":"expand.done"},"targets":[caller],
            "delivery_policy":"when_idle","coalesce_ms":0
        }),
    )
    .unwrap();
    let sub_id = created["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(created["subscription"]["owner_principal_id"], "bound");

    // Wider `shared` principal updates targets to include OTHER and BOARD
    let updated = handle_events_tool(
        &engine,
        &engine.config.principals[1], // shared principal
        &caller,
        &json!({
            "action":"update","subscription_id":sub_id,
            "targets":[identity("local", OTHER), {"board_id": BOARD}]
        }),
    )
    .unwrap();
    assert_eq!(updated["subscription"]["owner_principal_id"], "shared");

    handle_events_tool(
        &engine,
        &engine.config.principals[1],
        &caller,
        &json!({"action":"emit","topic":"expand.done","title":"expanded"}),
    )
    .unwrap();
    tick_with_mock_dispatch(&engine).await;
    let store = engine.lock_store();
    let health = store.event_delivery_health(&sub_id).unwrap();
    assert_eq!(health.pending_deliveries, 0);
    assert_eq!(health.last_delivery_issue, None);
    assert_eq!(
        store.list_deliveries(Some(&["accepted"]), 4, None).unwrap().len(),
        1
    );
    assert_eq!(store.get_board(BOARD).unwrap().unwrap().board_seq, 1);
}

#[tokio::test]
async fn queued_old_event_deliveries_never_borrow_new_updater_principal_authority() {
    let db = Database::new();
    let mut settings = configuration("local");
    settings.1.events.as_mut().unwrap().principal_ids = vec!["bound".into(), "shared".into()];
    settings.1.boards.as_mut().unwrap().principal_ids = vec!["bound".into(), "shared".into()];
    let initial = db.open(&settings);
    create_board(&initial);

    // 1) `bound` creates subscription targeting OTHER + BOARD and enqueues deliveries
    let sub = subscribe_and_queue(
        &initial,
        json!([identity("local", OTHER), {"board_id": BOARD}]),
        0, // bound
    );
    drop(initial);

    // 2) Revoke `bound`'s target & board permissions, then restart
    settings.0.principals[0].allowed_target_scopes.clear();
    settings.1.boards.as_mut().unwrap().principal_ids = vec!["shared".into()];
    let restarted = db.open(&settings);

    // 3) `shared` updates the subscription to self-only (`OWNER`) and emits a fresh event
    let caller = identity("local", OWNER);
    handle_events_tool(
        &restarted,
        &restarted.config.principals[1], // shared
        &caller,
        &json!({
            "action":"update","subscription_id":sub,
            "targets":[caller]
        }),
    )
    .unwrap();
    handle_events_tool(
        &restarted,
        &restarted.config.principals[1],
        &caller,
        &json!({"action":"emit","topic":"job.done","title":"fresh under shared"}),
    )
    .unwrap();

    // 4) Tick: old queued OTHER & BOARD deliveries MUST evaluate under original `bound` and FAIL
    //    (zero board posts, zero deliveries to OTHER), while the fresh `OWNER` event under `shared`
    //    MUST succeed!
    tick_with_mock_dispatch(&restarted).await;
    let store = restarted.lock_store();
    assert_eq!(
        store.get_board(BOARD).unwrap().unwrap().board_seq,
        0,
        "old board delivery must NOT borrow new shared updater principal"
    );
    let accepted = store.list_deliveries(Some(&["accepted"]), 8, None).unwrap();
    assert_eq!(accepted.len(), 1, "only fresh self delivery under shared should succeed");
    assert_eq!(
        accepted[0]["target_key"],
        comm_core::serve::store::identity_key(&caller).unwrap()
    );
    let health = store.event_delivery_health(&sub).unwrap();
    assert_eq!(health.pending_deliveries, 0);
}

#[tokio::test]
async fn legacy_prepared_message_snapshots_authority_on_ordinary_unsubscribe_and_fails_closed_if_orphaned() {
    for case in ["valid_after_unsub", "revoked_after_unsub", "orphaned_no_provenance"] {
        let db = Database::new();
        let mut settings = configuration("local");
        let initial = db.open(&settings);
        let receiver = identity("local", OTHER);
        let sub = subscribe_and_queue(&initial, json!([receiver]), 0);
        tick_events_once(&initial).await;
        let pending = initial
            .lock_store()
            .list_deliveries(Some(&["prepared"]), 2, None)
            .unwrap();
        assert_eq!(pending.len(), 1);
        let mid = pending[0]["message_id"].as_str().unwrap().to_owned();

        // Strip `event_authority` BEFORE unsubscribe to simulate a pre-Plan-17 legacy staged message
        drop(initial);
        {
            let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
            let raw: String = conn
                .query_row(
                    "SELECT record_json FROM messages WHERE message_id = ?",
                    [&mid],
                    |r| r.get(0),
                )
                .unwrap();
            let mut parsed: Value = serde_json::from_str(&raw).unwrap();
            parsed.as_object_mut().unwrap().remove("event_authority");
            conn.execute(
                "UPDATE messages SET record_json = ? WHERE message_id = ?",
                rusqlite::params![parsed.to_string(), &mid],
            )
            .unwrap();
        }

        let reopened = db.open(&settings);
        handle_events_tool(
            &reopened,
            &reopened.config.principals[0],
            &identity("local", OWNER),
            &json!({"action":"unsubscribe","subscription_id":sub}),
        )
        .unwrap();
        drop(reopened);

        if case == "orphaned_no_provenance" {
            // Simulate an already-unsubscribed legacy message with neither `event_authority` nor sub row
            let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
            let raw: String = conn
                .query_row(
                    "SELECT record_json FROM messages WHERE message_id = ?",
                    [&mid],
                    |r| r.get(0),
                )
                .unwrap();
            let mut parsed: Value = serde_json::from_str(&raw).unwrap();
            parsed.as_object_mut().unwrap().remove("event_authority");
            conn.execute(
                "UPDATE messages SET record_json = ? WHERE message_id = ?",
                rusqlite::params![parsed.to_string(), &mid],
            )
            .unwrap();
        } else if case == "revoked_after_unsub" {
            // Keep events.enabled = true, revoke ONLY the original principal!
            settings.0.principals.remove(0);
        }

        let restarted = db.open(&settings);
        dispatch_pending_once(&restarted).await;
        let after = restarted.lock_store().list_deliveries(None, 2, None).unwrap();
        assert_eq!(after.len(), 1, "{case}");
        if case == "valid_after_unsub" {
            assert_eq!(after[0]["status"], "accepted", "{case}");
        } else {
            assert_eq!(after[0]["status"], "failed_before_send", "{case}");
            assert_eq!(after[0]["error"]["code"], "target_permission_denied", "{case}");
        }
    }
}

#[tokio::test]
async fn board_post_and_receipt_commit_together_across_recovery() {
    let db = Database::new();
    let settings = configuration("local");
    let engine = db.open(&settings);
    create_board(&engine);
    let sub = subscribe_and_queue(&engine, json!([{"board_id":BOARD}]), 0);
    let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER block_accept BEFORE UPDATE ON event_deliveries
        WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    )
    .unwrap();
    tick_events_once(&engine).await;
    assert_eq!(
        engine
            .lock_store()
            .get_board(BOARD)
            .unwrap()
            .unwrap()
            .board_seq,
        0
    );
    conn.execute_batch("DROP TRIGGER block_accept").unwrap();
    drop(conn);
    allow_reconciliation_now(&db, &sub);
    tick_events_once(&engine).await;
    let store = engine.lock_store();
    assert_eq!(store.get_board(BOARD).unwrap().unwrap().board_seq, 1);
    assert_eq!(
        store
            .event_delivery_health(&sub)
            .unwrap()
            .pending_deliveries,
        0
    );
}

#[tokio::test]
async fn same_window_same_target_cross_principal_coalesce_partitions_without_starving_peers() {
    const PEER_Y: &str = "33333333-3333-4333-8333-333333333333";
    let db = Database::new();
    let mut settings = configuration("local");
    settings.1.events.as_mut().unwrap().principal_ids = vec!["bound".into(), "shared".into()];
    let initial = db.open(&settings);
    let caller = identity("local", OWNER);
    let target_x = identity("local", OTHER);
    let target_y = identity("local", PEER_Y);

    // 1) t0: `bound` subscribes to X with coalesce_ms = 5000 and emits event 1
    let created_x = handle_events_tool(
        &initial,
        &initial.config.principals[0], // bound
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "coalesce-cross-principal",
            "provider": "local_event",
            "source": { "topic": "window.hit" },
            "targets": [target_x],
            "delivery_policy": "when_idle",
            "coalesce_ms": 5000
        }),
    )
    .unwrap();
    let sub_x = created_x["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();
    handle_events_tool(
        &initial,
        &initial.config.principals[0],
        &caller,
        &json!({ "action": "emit", "topic": "window.hit", "title": "BOUND_EVENT_ONLY" }),
    )
    .unwrap();

    // 2) t0 + 1s (inside the same 5000ms coalesce window): `shared` updates the same
    //    subscription while keeping target X and emits event 2
    handle_events_tool(
        &initial,
        &initial.config.principals[1], // shared
        &caller,
        &json!({
            "action": "update",
            "subscription_id": sub_x,
            "targets": [target_x]
        }),
    )
    .unwrap();
    handle_events_tool(
        &initial,
        &initial.config.principals[1],
        &caller,
        &json!({ "action": "emit", "topic": "window.hit", "title": "SHARED_EVENT_ONLY" }),
    )
    .unwrap();

    // 3) Also enqueue an independent target Y behind X so head-of-line rollback would starve Y
    let created_y = handle_events_tool(
        &initial,
        &initial.config.principals[1], // shared
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "independent-y",
            "provider": "local_event",
            "source": { "topic": "peer.y" },
            "targets": [target_y],
            "delivery_policy": "when_idle",
            "coalesce_ms": 5000
        }),
    )
    .unwrap();
    let sub_y = created_y["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();
    handle_events_tool(
        &initial,
        &initial.config.principals[1],
        &caller,
        &json!({ "action": "emit", "topic": "peer.y", "title": "INDEPENDENT_PEER_Y" }),
    )
    .unwrap();
    drop(initial);

    // 4) Move both events into the exact same coalesce window (`created_at <= anchor.next_retry_at`)
    //    at t0 + 6s (ready now) and revoke `bound` target permission while keeping `shared` allowed.
    {
        let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
        let past_ms = Utc::now().timestamp_millis() - 10_000;
        let t0_iso = chrono::DateTime::from_timestamp_millis(past_ms - 5_000)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        conn.execute(
            "UPDATE event_deliveries SET created_at = ?, next_retry_at = ?",
            rusqlite::params![t0_iso, past_ms],
        )
        .unwrap();
    }
    settings.0.principals[0].allowed_target_scopes.clear();
    let restarted = db.open(&settings);

    // 5) Tick: `bound` -> X MUST fail under `bound`, `shared` -> X MUST succeed in a separate
    //    batch containing ONLY event 2, and independent target Y MUST NOT be starved!
    tick_with_mock_dispatch(&restarted).await;

    let store = restarted.lock_store();
    assert_eq!(store.event_delivery_health(&sub_x).unwrap().pending_deliveries, 0);
    assert_eq!(store.event_delivery_health(&sub_y).unwrap().pending_deliveries, 0);

    let accepted = store.list_deliveries(Some(&["accepted"]), 10, None).unwrap();
    assert_eq!(
        accepted.len(),
        2,
        "shared->X and independent Y must both deliver without head-of-line starvation"
    );
    let target_x_key = comm_core::serve::store::identity_key(&target_x).unwrap();
    let target_y_key = comm_core::serve::store::identity_key(&target_y).unwrap();
    let mut saw_x = false;
    let mut saw_y = false;
    for del in &accepted {
        let mid = del["message_id"].as_str().unwrap();
        let msg = store.get_message(mid).unwrap().unwrap();
        let text = msg["envelope"]["text"].as_str().unwrap();
        if del["target_key"] == target_x_key {
            assert!(text.contains("SHARED_EVENT_ONLY"), "X must receive shared event: {text}");
            assert!(!text.contains("BOUND_EVENT_ONLY"), "X must NOT coalesce revoked bound event: {text}");
            saw_x = true;
        } else if del["target_key"] == target_y_key {
            assert!(text.contains("INDEPENDENT_PEER_Y"), "Y must receive its event: {text}");
            saw_y = true;
        }
    }
    assert!(saw_x && saw_y);
    drop(store);

    // 6) Verify existing `batch_key` retry preserves the original frozen batch intact AND that
    //    missing `_enqueued_principal_id` (legacy) vs JSON `null` partition cleanly without error.
    let sub_retry = handle_events_tool(
        &restarted,
        &restarted.config.principals[1],
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "retry-and-null-partition",
            "provider": "local_event",
            "source": { "topic": "retry.part" },
            "targets": [target_x],
            "delivery_policy": "when_idle",
            "coalesce_ms": 5000
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_owned();
    for title in ["RETRY_A", "RETRY_B", "LEGACY_MISSING_KEY", "EXPLICIT_NULL_KEY"] {
        handle_events_tool(
            &restarted,
            &restarted.config.principals[1],
            &caller,
            &json!({ "action": "emit", "topic": "retry.part", "title": title }),
        )
        .unwrap();
    }
    {
        let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
        let past_ms = Utc::now().timestamp_millis() - 10_000;
        let t0_iso = chrono::DateTime::from_timestamp_millis(past_ms - 5_000)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut stmt = conn
            .prepare(
                "SELECT delivery_uid, target_json FROM event_deliveries
                 WHERE subscription_id = ? ORDER BY rowid ASC",
            )
            .unwrap();
        let uids: Vec<(String, String)> = stmt
            .query_map([&sub_retry], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(uids.len(), 4);
        // First 2 rows: frozen retry batch sharing `batch_key = "event-batch-frozen-retry"`
        for (uid, _) in &uids[0..2] {
            conn.execute(
                "UPDATE event_deliveries SET batch_key='event-batch-frozen-retry', status='pending',
                   created_at=?, next_retry_at=? WHERE delivery_uid=?",
                rusqlite::params![t0_iso, past_ms, uid],
            )
            .unwrap();
        }
        // Row 3: strip `_enqueued_principal_id` completely (`None`)
        let mut v2: Value = serde_json::from_str(&uids[2].1).unwrap();
        v2.as_object_mut().unwrap().remove("_enqueued_principal_id");
        conn.execute(
            "UPDATE event_deliveries SET target_json=?, created_at=?, next_retry_at=? WHERE delivery_uid=?",
            rusqlite::params![v2.to_string(), t0_iso, past_ms, &uids[2].0],
        )
        .unwrap();
        // Row 4: set `_enqueued_principal_id` to explicit JSON `null` (`Some(None)`)
        let mut v3: Value = serde_json::from_str(&uids[3].1).unwrap();
        v3.as_object_mut()
            .unwrap()
            .insert("_enqueued_principal_id".into(), Value::Null);
        conn.execute(
            "UPDATE event_deliveries SET target_json=?, created_at=?, next_retry_at=? WHERE delivery_uid=?",
            rusqlite::params![v3.to_string(), t0_iso, past_ms, &uids[3].0],
        )
        .unwrap();
    }
    let claims = restarted
        .lock_store()
        .claim_ready_event_deliveries(Utc::now().timestamp_millis(), 16)
        .unwrap();
    assert_eq!(claims.len(), 4, "all 4 rows must claim cleanly in 3 distinct batches");
    let mut by_batch: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for c in &claims {
        *by_batch.entry(c.lease.batch_key.clone()).or_default() += 1;
    }
    assert_eq!(by_batch.get("event-batch-frozen-retry"), Some(&2), "frozen retry batch stays intact");
    assert_eq!(by_batch.len(), 3, "frozen retry + missing-key + json-null form 3 separate batches");
}

#[tokio::test]
async fn legacy_prepared_message_freezes_authority_on_principal_update_and_blocks_preread_race() {
    for case in ["update_and_preread_race", "update_then_unsubscribe"] {
        let db = Database::new();
        let mut settings = configuration("local");
        settings.1.events.as_mut().unwrap().principal_ids = vec!["bound".into(), "shared".into()];
        let initial = db.open(&settings);
        let caller = identity("local", OWNER);
        let receiver = identity("local", OTHER);
        let sub = subscribe_and_queue(&initial, json!([receiver]), 0); // created under `bound`
        tick_events_once(&initial).await;
        let pending = initial
            .lock_store()
            .list_deliveries(Some(&["prepared"]), 2, None)
            .unwrap();
        assert_eq!(pending.len(), 1);
        let mid = pending[0]["message_id"].as_str().unwrap().to_owned();
        drop(initial);

        // Strip `event_authority` to simulate a pre-Plan-17 staged `prepared` core message
        {
            let conn = rusqlite::Connection::open(db.0.join("core.sqlite")).unwrap();
            let raw: String = conn
                .query_row(
                    "SELECT record_json FROM messages WHERE message_id = ?",
                    [&mid],
                    |r| r.get(0),
                )
                .unwrap();
            let mut parsed: Value = serde_json::from_str(&raw).unwrap();
            parsed.as_object_mut().unwrap().remove("event_authority");
            conn.execute(
                "UPDATE messages SET record_json = ? WHERE message_id = ?",
                rusqlite::params![parsed.to_string(), &mid],
            )
            .unwrap();
        }

        let reopened = db.open(&settings);
        // Simulate dispatcher pre-reading the legacy `message` BEFORE `shared` updates the sub
        let stale_preread_snapshot = reopened.lock_store().get_message(&mid).unwrap().unwrap();
        assert!(stale_preread_snapshot.get("event_authority").is_none());

        // `shared` updates the subscription (switches `owner_principal_id` from `bound` -> `shared`)
        let updated = handle_events_tool(
            &reopened,
            &reopened.config.principals[1], // shared
            &caller,
            &json!({ "action": "update", "subscription_id": sub, "targets": [receiver] }),
        )
        .unwrap();
        assert_eq!(updated["subscription"]["owner_principal_id"], "shared");

        // DB row MUST already be frozen under the PREVIOUS principal (`bound`), not `shared`!
        let persisted_after_update = reopened.lock_store().get_message(&mid).unwrap().unwrap();
        assert_eq!(
            persisted_after_update["event_authority"]["principal_id"],
            json!("bound"),
            "{case}: principal update must snapshot previous bound authority onto legacy messages"
        );

        if case == "update_then_unsubscribe" {
            // Subsequent ordinary unsubscribe must NOT overwrite frozen `bound` with `shared`
            handle_events_tool(
                &reopened,
                &reopened.config.principals[1],
                &caller,
                &json!({ "action": "unsubscribe", "subscription_id": sub }),
            )
            .unwrap();
            let after_unsub = reopened.lock_store().get_message(&mid).unwrap().unwrap();
            assert_eq!(after_unsub["event_authority"]["principal_id"], json!("bound"));
        }
        drop(reopened);

        // Revoke `bound`'s target scopes while keeping `shared` fully authorized, then restart
        settings.0.principals[0].allowed_target_scopes.clear();
        let restarted = db.open(&settings);

        // Even if the dispatcher still holds the stale pre-read snapshot lacking `event_authority`,
        // `pending_event_denial` re-reads the persisted message row atomically and MUST deny!
        let denial = pending_event_denial(&restarted, &stale_preread_snapshot)
            .await
            .unwrap();
        assert_eq!(
            denial,
            Some("target_permission_denied"),
            "{case}: stale pre-read snapshot must NOT borrow updated shared principal"
        );

        // Actual dispatch must also block and record `failed_before_send` / `target_permission_denied`
        dispatch_pending_once(&restarted).await;
        let after = restarted.lock_store().list_deliveries(None, 2, None).unwrap();
        assert_eq!(after.len(), 1, "{case}");
        assert_eq!(after[0]["status"], "failed_before_send", "{case}");
        assert_eq!(after[0]["error"]["code"], "target_permission_denied", "{case}");
    }
}
