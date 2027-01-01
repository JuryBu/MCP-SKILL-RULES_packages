use super::*;
use axum::{
    Json, Router,
    extract::State as WebState,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};

const TASK: &str = "test_task";
const KEY: &str = "superswarm:done:test_task:7";

fn caller() -> Value {
    json!({"machine_id":"test-machine","host":"codex","surface":"desktop","conversation_id":"test-service"})
}

fn recipient() -> Value {
    json!({"machine_id":"test-machine","host":"antigravity","surface":"desktop","conversation_id":"test-owner"})
}

fn settings(profile: &Path) -> Value {
    json!({
        "logical_ingress_urls": ["https://gateway.example.com"],
        "notify_enabled": true,
        "communication": {
            "connection_file": profile,
            "caller": caller(),
            "trusted_recipients": [recipient()]
        }
    })
}

fn task() -> Value {
    json!({
        "id": TASK,
        "provider": "dot",
        "queue": "test_queue",
        "slot_id": "private-account-identifier",
        "internal_phase": "completed",
        "revision": 7,
        "created_at": 1_000,
        "claimed_at": 1_500,
        "completed_at": 5_500,
        "retry_count": 2,
        "cooldown_until": 6_000,
        "notify_caller": {"host":"antigravity","conversation_id":"test-owner"},
        "requested_runtime": {"model":"default-model","effort":"max","private":"runtime-secret"},
        "verified_runtime": {"model":"confirmed-model","subagent_count":2},
        "active_agent_seconds": 4.0,
        "gateway_visible_bytes_in": 12,
        "gateway_visible_bytes_out": 23,
        "gateway_visible_tokens_floor": 11,
        "manifest": [
            {"artifact_id":"test_a","rel_path":"fake-sensitive-path","total_bytes":13},
            {"artifact_id":"test_b","rel_path":"other","total_bytes":7}
        ],
        "workspace": {"root_path":"must-not-appear","access":"rw"},
        "result": "fake-private-result",
        "prompt": "fake-private-prompt"
    })
}

fn enqueue(app: &App) -> Result<()> {
    app.write(|tx| finish(tx, &task()))
}

fn snapshot(app: &App) -> Result<Notice> {
    app.read(|tx| load_notice(tx, TASK))
}

fn assert_no_due(app: &App) -> Result<()> {
    for prefix in [DUE_PREFIX, RECOVERY_PREFIX] {
        assert!(app.read(|tx| tx.page(prefix, prefix, 1))?.is_empty());
    }
    Ok(())
}

fn force_due(app: &App) -> Result<()> {
    place_due_at(app, 0)
}

fn place_due_at(app: &App, stamp: u64) -> Result<()> {
    app.write(|tx| {
        let mut notice = load_notice(tx, TASK)?;
        let previous = notice.scheduled_key().context("TEST_RETRY_NOT_SCHEDULED")?;
        if let Some(flight) = notice.in_flight.as_mut() {
            flight.lock_until = stamp;
        } else {
            notice.next_attempt_at = Some(stamp);
        }
        reschedule(tx, &notice, Some(&previous))
    })
}

#[test]
fn terminal_note_freezes_the_first_delivery_snapshot_and_never_copies_prompts() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut record = task();
    record["lease_generation"] = json!(3);
    record["steer_lease_generation"] = json!(3);
    record["steers"] = json!([{"message_seq":3,"prompt":"private-steer-content"}]);
    record["message_seq"] = json!(3);
    record["delivered_steer_seq"] = json!(2);
    record["acknowledged_steer_seq"] = json!(1);
    app.write(|tx| finish(tx, &record))?;
    record["delivered_steer_seq"] = json!(3);
    record["acknowledged_steer_seq"] = json!(3);
    app.write(|tx| finish(tx, &record))?;
    let event = app.read(|tx| tx.require("notice-log:completion:test_task"))?;
    assert_eq!(event["steer_delivery"]["state"], "not_offered");
    assert_eq!(event["steer_delivery"]["last_acknowledged"], 1);
    let notice = snapshot(&app)?;
    let body = transport::message_text(&notice)?;
    assert!(body.contains("第 2 条已提供但未确认，第 3 条尚未提供"));
    assert!(body.contains(text(&event["steer_delivery"], "note")?));
    assert!(!event.to_string().contains("private-steer-content"));
    assert!(!body.contains("private-steer-content"));
    let mut old = serde_json::to_value(&notice)?;
    old.as_object_mut().unwrap().remove("steer_delivery");
    assert!(!transport::message_text(&serde_json::from_value(old)?)?.contains("追加要求"));
    Ok(())
}

#[test]
fn first_terminal_snapshot_is_atomic_and_idempotent() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let failed: Result<()> = app.write(|tx| {
        finish(tx, &task())?;
        anyhow::bail!("TEST_ROLLBACK")
    });
    assert!(failed.is_err());
    assert_eq!(app.read(|tx| tx.get("usage:test_task"))?, None);
    assert!(app.read(|tx| tx.scan("notice-log:"))?.is_empty());
    assert_no_due(&app)?;

    let mut queued = task();
    queued["internal_phase"] = json!("queued");
    app.write(|tx| tx.save_task(&queued))?;
    assert_eq!(app.read(|tx| tx.get("usage:test_task"))?, None);
    app.write(|tx| tx.save_task(&task()))?;
    let mut changed = task();
    changed["revision"] = json!(8);
    changed["gateway_visible_bytes_out"] = json!(9999);
    app.write(|tx| {
        tx.save_task(&changed)?;
        finish(tx, &changed)
    })?;

    let record = app.read(|tx| tx.require("usage:test_task"))?;
    assert_eq!(record["revision"], 7);
    assert_eq!(record["gateway_visible_bytes_out"], 23);
    assert_eq!(record["active_agent_seconds"], 4.0);
    assert_eq!(snapshot(&app)?.dedupe_key, KEY);
    assert_eq!(app.read(|tx| tx.scan(DUE_PREFIX))?.len(), 1);
    Ok(())
}

#[tokio::test]
async fn disabled_delivery_still_produces_private_bounded_usage_and_completion_logs() -> Result<()>
{
    let (directory, app) = crate::test_app()?;
    enqueue(&app)?;
    pump(&app).await?;
    pump(&app).await?;
    let usage = fs::read_to_string(directory.path().join("telemetry/usage-records.jsonl"))?;
    let completion = fs::read_to_string(directory.path().join("events/task-completions.jsonl"))?;
    assert_eq!(usage.lines().count(), 1);
    assert_eq!(completion.lines().count(), 1);
    for secret in [
        "private-account-identifier",
        "fake-sensitive-path",
        "must-not-appear",
        "fake-private-prompt",
        "fake-private-result",
        "runtime-secret",
        "test-owner",
    ] {
        assert!(!usage.contains(secret) && !completion.contains(secret));
    }
    let row: Value = serde_json::from_str(&usage)?;
    assert_eq!(row["task_id"], TASK);
    assert_eq!(row["slot_id"].as_str().map(str::len), Some(64));
    assert_eq!(row["wall_duration_ms"], 4_500);
    assert_eq!(row["claimed_duration_ms"], 4_000);
    assert_eq!(row["active_agent_seconds"], 4.0);
    assert_eq!(row["gateway_visible_tokens_floor"], 11);
    assert_eq!(
        row["usage_basis"]["active_agent_seconds"]["method"],
        "claimed_to_terminal_wall_seconds"
    );
    assert_eq!(
        row["usage_basis"]["gateway_visible_tokens_floor"]["method"],
        "one_per_nonempty_gateway_frame"
    );
    assert_eq!(
        row["usage_basis"],
        app.read(|tx| tx.require("usage:test_task"))?["usage_basis"]
    );
    assert_eq!(row["estimated_cloud_tokens"]["value"], 11);
    assert_eq!(row["estimated_cloud_tokens"]["method"], "estimated_v1");
    assert_eq!(row["artifact_count"], 2);
    assert_eq!(row["artifact_total_bytes"], 20);
    assert_eq!(row["cooldown_until"], 6_000);
    assert_eq!(row["retry_count"], 2);
    assert_eq!(row["provider_quota_observation"], "unknown");
    assert_eq!(snapshot(&app)?.attempts, 0);
    Ok(())
}

#[test]
fn missing_measurements_do_not_turn_into_exact_zeroes() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut terminal = task();
    terminal["created_at"] = json!(8_000);
    terminal["claimed_at"] = Value::Null;
    terminal["active_agent_seconds"] = Value::Null;
    terminal["gateway_visible_bytes_in"] = Value::Null;
    terminal["gateway_visible_tokens_floor"] = Value::Null;
    terminal["provider_quota_observation"] = json!({"unexpected":"fake-credential"});
    terminal["manifest"][0]["total_bytes"] = Value::Null;
    terminal["verified_runtime"] = Value::Null;
    app.write(|tx| finish(tx, &terminal))?;
    let row = app.read(|tx| tx.require("usage:test_task"))?;
    for key in [
        "wall_duration_ms",
        "claimed_duration_ms",
        "active_agent_seconds",
        "gateway_visible_bytes_in",
        "gateway_visible_tokens_floor",
        "artifact_total_bytes",
        "verified_runtime",
    ] {
        assert!(row[key].is_null(), "{key}");
    }
    assert!(row["estimated_cloud_tokens"]["value"].is_null());
    assert_eq!(row["provider_quota_observation"], "unknown");
    Ok(())
}

#[tokio::test]
async fn mismatched_and_ambiguous_targets_never_open_the_connection() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let mut config = settings(&directory.path().join("missing-profile.json"));
    config["communication"]["trusted_recipients"][0]["machine_id"] = json!("machine-one");
    let mut second = recipient();
    second["machine_id"] = json!("machine-two");
    config["communication"]["trusted_recipients"]
        .as_array_mut()
        .context("TEST_CONFIG")?
        .push(second);
    let app = App::open(directory.path(), config)?;
    enqueue(&app)?;
    let mut other = task();
    other["id"] = json!("untrusted");
    other["notify_caller"]["conversation_id"] = json!("other");
    app.write(|tx| finish(tx, &other))?;
    pump(&app).await?;
    for task_id in [TASK, "untrusted"] {
        let notice = app.read(|tx| load_notice(tx, task_id))?;
        assert_eq!(notice.state, State::Blocked);
        assert_eq!(notice.attempts, 0);
    }
    assert_no_due(&app)
}

#[tokio::test]
async fn unavailable_credentials_and_completion_log_do_not_stop_usage_projection() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let config = settings(&directory.path().join("missing-profile.json"));
    let app = App::open(directory.path(), config)?;
    let path = app.root().join("events/task-completions.jsonl");
    fs::create_dir(&path)?;
    enqueue(&app)?;
    assert!(pump(&app).await.is_err());
    let notice = snapshot(&app)?;
    assert_eq!(notice.state, State::Pending);
    assert_eq!(notice.attempts, 0);
    assert_eq!(
        notice.last_failure.as_deref(),
        Some("NOTICE_CONNECTION_UNAVAILABLE")
    );
    assert!(app.root().join("telemetry/usage-records.jsonl").is_file());
    assert_eq!(app.read(|tx| tx.scan("notice-log:completion:"))?.len(), 1);
    assert!(app.read(|tx| tx.scan("notice-log:usage:"))?.is_empty());
    Ok(())
}

#[test]
fn notification_pages_rotate_past_one_recipient_with_a_dense_backlog() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let mut config = settings(&directory.path().join("profile.json"));
    let mut another = recipient();
    another["conversation_id"] = json!("other-owner");
    config["communication"]["trusted_recipients"]
        .as_array_mut()
        .unwrap()
        .push(another);
    let policy = transport::Settings::from_config(&config).context("TEST_CONFIG")?;
    app.write(|tx| {
        for ordinal in 0..=PAGE_SIZE {
            let id = format!("notice_{ordinal:04}");
            let mut input = task();
            input["id"] = json!(id);
            if ordinal == PAGE_SIZE {
                input["notify_caller"]["conversation_id"] = json!("other-owner");
            }
            finish(tx, &input)?;
            let mut notice = load_notice(tx, &id)?;
            let previous = notice.scheduled_key().context("TEST_INDEX")?;
            notice.next_attempt_at = Some(1 + ordinal as u64);
            reschedule(tx, &notice, Some(&previous))?;
        }
        Ok(())
    })?;
    let first = select_due(&app, &policy)?;
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].ready.len(), PER_ROUTE);
    let second = select_due(&app, &policy)?;
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].ready[0].1, format!("notice_{PAGE_SIZE:04}"));
    Ok(())
}

#[tokio::test]
async fn crash_after_reservation_recovers_only_after_lock_with_original_key() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::Accepted).await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    let notice = snapshot(&app)?;
    let policy = transport::Settings::from_config(&config).context("TEST_CONFIG")?;
    let route = policy
        .route(notice.request.as_ref().context("TEST_TARGET")?)
        .context("TEST_ROUTE")?;
    let index = due_key(notice.next_attempt_at.context("TEST_SCHEDULE")?, TASK);
    let first = reserve(&app, &index, TASK, route.clone(), now())?.context("TEST_RESERVATION")?;
    assert!(reserve(&app, &index, TASK, route, now())?.is_none());
    let status = app.read(|tx| status(tx, TASK))?.context("TEST_STATUS")?;
    assert_eq!(status["state"], "delivering");
    assert!(status["last_failure"].is_null());
    assert!(snapshot(&app)?.wire_text.is_some());
    let stored = app.read(|tx| tx.require(&record_key(TASK)))?;
    assert_eq!(stored["state"], "outcome_unknown");
    assert_eq!(
        stored["in_flight"]["lock_until"].as_u64(),
        first.in_flight.map(|flight| flight.lock_until)
    );
    assert!(
        app.read(|tx| tx.page(DUE_PREFIX, DUE_PREFIX, 1))?
            .is_empty()
    );
    drop(app);

    let reopened = App::open(directory.path(), config)?;
    pump(&reopened).await?;
    assert!(fixture.sent().is_empty());
    force_due(&reopened)?;
    pump(&reopened).await?;
    let notice = snapshot(&reopened)?;
    assert_eq!(notice.state, State::OutcomeUnknown);
    assert_eq!(notice.dedupe_key, KEY);
    assert_eq!(notice.attempts, 1);
    assert_eq!(notice.next_attempt_at, Some(RETRY_DELAYS_MS[0]));
    assert!(notice.in_flight.is_none());
    assert!(fixture.sent().is_empty());
    pump(&reopened).await?;
    let notice = snapshot(&reopened)?;
    assert_eq!(notice.state, State::Accepted);
    assert_eq!(notice.attempts, 2);
    let sent = fixture.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["dedupe_key"], KEY);
    assert_eq!(sent[0]["text"].as_str(), first.wire_text.as_deref());
    assert_no_due(&reopened)
}

#[tokio::test]
async fn delayed_worker_does_not_start_a_request_outside_its_lock_window() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::Accepted).await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    let pending = snapshot(&app)?;
    let settings = transport::Settings::from_config(&config).context("TEST_CONFIG")?;
    let route = settings
        .route(pending.request.as_ref().context("TEST_TARGET")?)
        .context("TEST_ROUTE")?;
    let mut attempted = reserve(
        &app,
        &pending.scheduled_key().context("TEST_INDEX")?,
        TASK,
        route,
        now(),
    )?
    .context("TEST_RESERVATION")?;
    let connection = transport::Connection::from_files(&settings)?;
    let version = connection
        .handshake()
        .await
        .map_err(|_| anyhow::anyhow!("TEST_HANDSHAKE"))?;
    attempted.in_flight = Some(Flight {
        lock_until: now() + 1_000,
    });
    assert!(matches!(
        connection.send(&attempted, &version).await,
        transport::Outcome::Retry("NOTICE_SEND_WINDOW_ELAPSED")
    ));
    assert!(fixture.sent().is_empty());
    Ok(())
}

#[test]
fn safe_failures_retry_only_four_times_with_the_original_key() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let policy =
        transport::Settings::from_config(&settings(&directory.path().join("profile.json")))
            .context("TEST_CONFIG")?;
    enqueue(&app)?;
    for attempt in 0..=RETRY_DELAYS_MS.len() {
        let notice = snapshot(&app)?;
        let timestamp = notice.next_attempt_at.context("TEST_SCHEDULE")?;
        let route = policy
            .route(notice.request.as_ref().context("TEST_TARGET")?)
            .context("TEST_ROUTE")?;
        let index = due_key(timestamp, TASK);
        let reserved =
            reserve(&app, &index, TASK, route, timestamp)?.context("TEST_RESERVATION")?;
        assert_eq!(reserved.dedupe_key, KEY);
        settle(
            &app,
            &reserved,
            transport::Outcome::Retry("NOTICE_CORE_BUSY"),
            timestamp,
        )?;
        let persisted = snapshot(&app)?;
        assert_eq!(persisted.attempts, attempt + 1);
        assert_eq!(
            persisted.next_attempt_at,
            RETRY_DELAYS_MS.get(attempt).map(|delay| timestamp + delay)
        );
    }
    assert_eq!(snapshot(&app)?.state, State::RetryExhausted);
    assert_no_due(&app)
}

#[test]
fn late_settlement_cannot_overwrite_new_flight_and_exhaustion_preserves_uncertainty() -> Result<()>
{
    let (directory, app) = crate::test_app()?;
    let policy =
        transport::Settings::from_config(&settings(&directory.path().join("profile.json")))
            .context("TEST_CONFIG")?;
    enqueue(&app)?;
    let pending = snapshot(&app)?;
    let route = policy
        .route(pending.request.as_ref().context("TEST_TARGET")?)
        .context("TEST_ROUTE")?;
    let first = reserve(
        &app,
        &pending.scheduled_key().context("TEST_INDEX")?,
        TASK,
        route.clone(),
        pending.scheduled_at().context("TEST_SCHEDULE")?,
    )?
    .context("TEST_RESERVATION")?;
    let expired = first.in_flight.context("TEST_LOCK")?.lock_until;
    app.write(|tx| {
        let mut current = load_notice(tx, TASK)?;
        apply_outcome(tx, &mut current, &transport::Outcome::Unknown, expired)
    })?;
    for _ in 0..RETRY_DELAYS_MS.len() {
        let pending = snapshot(&app)?;
        let stamp = pending.scheduled_at().context("TEST_SCHEDULE")?;
        let active = reserve(
            &app,
            &pending.scheduled_key().context("TEST_INDEX")?,
            TASK,
            route.clone(),
            stamp,
        )?
        .context("TEST_RETRY")?;
        settle(&app, &first, transport::Outcome::Blocked("LATE"), stamp)?;
        assert_eq!(
            snapshot(&app)?.in_flight.map(|entry| entry.lock_until),
            Some(stamp + LOCK_MS)
        );
        assert_eq!(active.dedupe_key, first.dedupe_key);
        assert_eq!(active.wire_text, first.wire_text);
        settle(
            &app,
            &active,
            transport::Outcome::Retry("NOTICE_CORE_BUSY"),
            stamp,
        )?;
    }
    let outcome = snapshot(&app)?;
    assert_eq!(outcome.attempts, RETRY_DELAYS_MS.len() + 1);
    assert_eq!(outcome.state, State::OutcomeUnknown);
    assert!(outcome.receipt_unconfirmed);
    assert!(outcome.next_attempt_at.is_none());
    assert_no_due(&app)
}

#[derive(Clone, Copy)]
enum FixtureReply {
    Accepted,
    BusyDuringHandshake,
    BusyThenAccepted,
    LostAfterSubmit(StatusCode),
    SharedEvents,
    TruncatedEvents,
}

struct Captured {
    method: String,
    arguments: Value,
    shared_facade: Option<String>,
}

type Capture = Arc<Mutex<Vec<Captured>>>;

async fn fixture_handler(
    WebState((reply, capture)): WebState<(FixtureReply, Capture)>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> impl IntoResponse {
    if headers
        .get("authorization")
        .and_then(|header| header.to_str().ok())
        != Some("Bearer fictional-test-profile")
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let method = request["method"].as_str().unwrap_or_default();
    let request_id = &request["id"];
    let call_count = {
        let mut calls = capture.lock().expect("测试收据记录锁不可用");
        calls.push(Captured {
            method: method.into(),
            arguments: request["params"]["arguments"].clone(),
            shared_facade: headers
                .get("x-communication-core-shared-facade")
                .and_then(|header| header.to_str().ok())
                .map(str::to_owned),
        });
        calls
            .iter()
            .filter(|call| call.method == "tools/call")
            .count()
    };
    match method {
        "initialize" => {
            if matches!(reply,FixtureReply::BusyDuringHandshake) {
                let attempts=capture.lock().expect("测试记录").len();
                if let Some(status)=[StatusCode::INTERNAL_SERVER_ERROR,StatusCode::SERVICE_UNAVAILABLE,StatusCode::BAD_GATEWAY,StatusCode::GATEWAY_TIMEOUT,StatusCode::TOO_MANY_REQUESTS,StatusCode::INTERNAL_SERVER_ERROR].get(attempts-1) {
                    return (*status).into_response();
                }
            }
            let packet = json!({
                "jsonrpc":"2.0","id":request_id,"result":{
                    "protocolVersion":"2025-11-25","capabilities":{"tools":{}},
                    "serverInfo":{"name":"communication-core-rust","version":"0.2.0"}
                }
            });
            if matches!(reply, FixtureReply::SharedEvents | FixtureReply::TruncatedEvents) {
                ([("content-type", "text/event-stream; charset=utf-8")],
                    format!(": initial\r\nevent: message\r\ndata: {packet}\r\n\r\n")).into_response()
            } else {
                Json(packet).into_response()
            }
        }
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "tools/call" if request["params"]["name"] == "communication_send_message" => {
            match reply {
                FixtureReply::BusyThenAccepted if call_count == 1 => (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({"jsonrpc":"2.0","id":null,"error":{"code":-32000,"data":{"code":"busy"}}}))
                ).into_response(),
                FixtureReply::LostAfterSubmit(status) if call_count == 1 => status.into_response(),
                FixtureReply::LostAfterSubmit(_) => Json(json!({
                    "jsonrpc":"2.0","id":request_id,"result":{"structuredContent":{
                        "message":{"message_id":"original-message","dedupe_key":request_id},
                        "delivery":{"delivery_id":"original-delivery"},"duplicate":true
                    }}
                })).into_response(),
                FixtureReply::SharedEvents | FixtureReply::TruncatedEvents => {
                    let other = json!({"jsonrpc":"2.0","id":"other","result":{"isError":true}});
                    let packet = json!({"jsonrpc":"2.0","id":request_id,"result":{"structuredContent":{
                        "message":{"message_id":"test-sse-message","dedupe_key":request_id},
                        "delivery":{"delivery_id":"test-sse-delivery"},"duplicate":false
                    }}});
                    let end = if matches!(reply, FixtureReply::SharedEvents) { "\r\n\r\n" } else { "\r\n" };
                    ([("content-type", "text/event-stream; charset=utf-8")],
                        format!("data: {other}\n\nevent: message\r\ndata: {packet}{end}")).into_response()
                }
                FixtureReply::Accepted | FixtureReply::BusyThenAccepted | FixtureReply::BusyDuringHandshake => Json(json!({
                    "jsonrpc":"2.0","id":request_id,"result":{"structuredContent":{
                        "message":{"message_id":"test-message","dedupe_key":request_id},
                        "delivery":{"delivery_id":"test-delivery"},"duplicate":false
                    }}
                })).into_response(),
            }
        }
        _ => StatusCode::BAD_REQUEST.into_response(),
    }
}

struct Fixture {
    listener: tokio::task::JoinHandle<()>,
    capture: Capture,
    profile: std::path::PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl Fixture {
    async fn start(root: &Path, reply: FixtureReply) -> Result<Self> {
        let root = root.canonicalize()?;
        let profile = root.join("test-profile.json");
        let endpoint = root.join("active-service.endpoint.json");
        let capture = Arc::new(Mutex::new(Vec::new()));
        let routes = Router::new()
            .route("/mcp", post(fixture_handler))
            .with_state((reply, capture.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        fs::write(
            &endpoint,
            serde_json::to_vec(&json!({
                "version":1, "state":"listening", "owner_id":"fictional-owner", "pid":std::process::id(),
                "config_path":root.join("test-config.json"),"state_dir":root.join("test-state"),
                "endpoint_file":endpoint,"started_at":"2026-01-01T00:00:00Z","url":format!("http://127.0.0.1:{port}/mcp")
            }))?,
        )?;
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&profile)?
            .write_all(&serde_json::to_vec(&json!({
                "endpoint_file": endpoint, "identity": caller(), "token": "fictional-test-profile"
            }))?)?;
        let listener = tokio::spawn(async move {
            let _ = axum::serve(listener, routes).await;
        });
        Ok(Self {
            listener,
            capture,
            profile,
        })
    }

    fn sent(&self) -> Vec<Value> {
        self.capture
            .lock()
            .expect("测试收据记录锁不可用")
            .iter()
            .filter(|call| call.method == "tools/call")
            .map(|call| call.arguments.clone())
            .collect()
    }
}

#[tokio::test]
async fn failed_worker_sends_only_fixed_reason_to_original_target() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::SharedEvents).await?;
    let app = App::open(directory.path(), settings(&fixture.profile))?;
    let mut data = task();
    data["internal_phase"] = json!("failed");
    data["error"] = json!({"code":"WORKER_REFUSED","message":"private-error-detail"});
    app.write(|tx| finish(tx, &data))?;
    pump(&app).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["target"]["conversation_id"], "test-owner");
    let message = sent[0]["text"].as_str().expect("完成通知");
    assert!(message.contains("拒绝") && message.contains("swarm_collect"));
    assert!(!message.contains("private-error-detail"));
    Ok(())
}

#[tokio::test]
async fn unavailable_handshake_never_consumes_submission_attempts() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::BusyDuringHandshake).await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    for check in 0..6 {
        let before = now();
        pump(&app).await?;
        let notice = snapshot(&app)?;
        let delay = CONNECTION_RECHECK_MS[check.min(CONNECTION_RECHECK_MS.len() - 1)];
        assert!(
            (before + delay..=now() + delay)
                .contains(&notice.next_attempt_at.context("TEST_RECHECK")?)
        );
        assert_eq!(notice.attempts, 0);
        assert_eq!(notice.state, State::Pending);
        assert_eq!(notice.dedupe_key, KEY);
        assert!(notice.route.is_some());
        assert!(fixture.sent().is_empty());
        force_due(&app)?;
    }
    drop(app);
    let reopened = App::open(directory.path(), config)?;
    pump(&reopened).await?;
    let final_notice = snapshot(&reopened)?;
    assert_eq!(final_notice.state, State::Accepted);
    assert_eq!(final_notice.attempts, 1);
    assert_eq!(fixture.sent().len(), 1);
    assert_eq!(fixture.sent()[0]["dedupe_key"], KEY);
    Ok(())
}

#[tokio::test]
async fn real_loopback_wire_shape_keeps_payload_and_dedupe_key_on_known_busy() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::BusyThenAccepted).await?;
    let app = App::open(directory.path(), settings(&fixture.profile))?;
    enqueue(&app)?;
    pump(&app).await?;
    let first = snapshot(&app)?;
    assert_eq!(first.state, State::Pending);
    assert_eq!(first.attempts, 1);
    assert_eq!(fixture.sent().len(), 1);
    force_due(&app)?;
    pump(&app).await?;
    pump(&app).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    assert!(
        fixture
            .capture
            .lock()
            .expect("测试收据记录锁不可用")
            .iter()
            .all(|request| request.shared_facade.is_none())
    );
    let arguments = &sent[0];
    assert_eq!(arguments["caller"], caller());
    assert_eq!(arguments["target"], recipient());
    assert_eq!(arguments["dedupe_key"], KEY);
    assert_eq!(arguments["delivery_policy"], "next_model_boundary");
    assert_eq!(arguments["reply_required"], false);
    let body = arguments["text"]
        .as_str()
        .context("TEST_NOTIFICATION_TEXT")?;
    assert!(body.contains("workspaces/test_task/outbox/"));
    assert!(!body.contains("fake-sensitive-path") && !body.contains("fake-private-result"));
    let stored = app.read(|tx| tx.require("notice:test_task"))?;
    assert_eq!(stored["state"], "accepted");
    assert_eq!(stored["receipt"]["message_id"], "test-message");
    assert_eq!(stored["receipt"]["delivery_id"], "test-delivery");
    assert_no_due(&app)
}

#[tokio::test]
async fn unknown_wire_outcome_reposts_identical_arguments_and_accepts_duplicate_receipt()
-> Result<()> {
    for status in [
        StatusCode::INTERNAL_SERVER_ERROR,
        StatusCode::GATEWAY_TIMEOUT,
    ] {
        check_lost_reply(status).await?;
    }
    Ok(())
}

async fn check_lost_reply(status: StatusCode) -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::LostAfterSubmit(status)).await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    pump(&app).await?;
    assert_eq!(fixture.sent().len(), 1);
    place_due_at(&app, now() + 60_000)?;
    drop(app);
    let reopened = App::open(directory.path(), config)?;
    pump(&reopened).await?;
    let notice = snapshot(&reopened)?;
    assert_eq!(notice.state, State::OutcomeUnknown);
    assert_eq!(notice.attempts, 1);
    assert_eq!(notice.dedupe_key, KEY);
    assert_eq!(fixture.sent().len(), 1);
    let local = reopened
        .read(|tx| status_by_key(tx, KEY))?
        .context("TEST_NOTICE_MISSING")?;
    assert_eq!(local["state"], "outcome_unknown");
    assert_eq!(local["attempts"], 1);
    assert!(local["next_attempt_at"].as_u64().is_some());
    assert!(local["receipt"].is_null());
    assert!(local.get("request").is_none() && local.get("route").is_none());
    assert!(
        reopened
            .read(|tx| status_by_key(tx, "superswarm:done:test_task:8"))?
            .is_none()
    );
    assert!(
        reopened
            .read(|tx| status_by_key(tx, "superswarm:done:test_task:07"))
            .is_err()
    );
    assert_eq!(fixture.sent().len(), 1);
    force_due(&reopened)?;
    pump(&reopened).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    let local = reopened
        .read(|tx| status_by_key(tx, KEY))?
        .context("TEST_NOTICE_MISSING")?;
    assert_eq!(local["state"], "accepted");
    assert_eq!(local["receipt"]["duplicate"], true);
    assert_eq!(local["receipt"]["message_id"], "original-message");
    assert_no_due(&reopened)
}

#[tokio::test]
async fn legacy_unknown_recovery_requires_the_original_trusted_route() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(
        directory.path(),
        FixtureReply::LostAfterSubmit(StatusCode::GATEWAY_TIMEOUT),
    )
    .await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    pump(&app).await?;
    app.write(|tx| {
        let notice = load_notice(tx, TASK)?;
        tx.del(&notice.scheduled_key().context("TEST_INDEX")?)?;
        let mut legacy = serde_json::to_value(notice)?;
        let fields = legacy.as_object_mut().context("TEST_RECORD")?;
        for key in [
            "in_flight",
            "wire_text",
            "receipt_unconfirmed",
            "connection_failures",
        ] {
            fields.remove(key);
        }
        fields.insert("next_attempt_at".into(), Value::Null);
        fields.insert("last_attempt_at".into(), json!(1));
        tx.put(&record_key(TASK), &legacy)
    })?;
    drop(app);
    let mut changed = config.clone();
    changed["communication"]["trusted_recipients"][0]["machine_id"] = json!("different-machine");
    let app = App::open(directory.path(), changed)?;
    pump(&app).await?;
    assert_eq!(fixture.sent().len(), 1);
    assert_eq!(snapshot(&app)?.state, State::OutcomeUnknown);
    assert_no_due(&app)?;
    drop(app);
    let app = App::open(directory.path(), config)?;
    pump(&app).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    assert_eq!(snapshot(&app)?.state, State::Accepted);
    assert_no_due(&app)
}

fn local_scope() -> Value {
    json!({"machine_id":"test-machine","host":"antigravity","surface":"desktop"})
}

fn scoped_config(profile: &Path) -> Value {
    let mut config = settings(profile);
    config["communication"]
        .as_object_mut()
        .expect("测试配置应是对象")
        .remove("trusted_recipients");
    config["communication"]["trusted_scopes"] = json!([local_scope()]);
    config
}

fn shared_profile() -> Value {
    let mut identity = caller();
    identity["conversation_id"] = json!("*");
    identity["display_name"] = json!("fixture");
    json!({
        "identity": identity,
        "caller_scope": {"machine_id":"test-machine","host":"codex","surface":"desktop","display_name":"fixture"},
        "token":"fictional-test-profile"
    })
}

#[tokio::test]
async fn local_opt_in_scope_and_shared_profile_reach_only_the_requested_new_conversation()
-> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::SharedEvents).await?;
    fs::write(&fixture.profile, serde_json::to_vec(&shared_profile())?)?;
    let app = App::open(directory.path(), scoped_config(&fixture.profile))?;
    let mut entry = task();
    entry["notify_caller"]["conversation_id"] = json!("new-conversation");
    app.write(|tx| finish(tx, &entry))?;
    pump(&app).await?;
    pump(&app).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["caller"], caller());
    let mut expected = recipient();
    expected["conversation_id"] = json!("new-conversation");
    assert_eq!(sent[0]["target"], expected);
    let calls = fixture.capture.lock().expect("测试收据记录锁不可用");
    assert_eq!(calls.len(), 3);
    assert!(
        calls
            .iter()
            .all(|call| call.shared_facade.as_deref() == Some("1"))
    );
    drop(calls);
    let result = app
        .read(|tx| status_by_key(tx, KEY))?
        .context("TEST_NOTICE_MISSING")?;
    assert_eq!(result["state"], "accepted");
    assert_eq!(result["receipt"]["message_id"], "test-sse-message");
    assert_eq!(result["receipt"]["delivery_id"], "test-sse-delivery");
    assert_eq!(app.read(|tx| status(tx, TASK))?, Some(result));
    assert_no_due(&app)
}

#[tokio::test]
async fn missing_sse_terminator_persists_an_unknown_retry_not_a_receipt() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::TruncatedEvents).await?;
    let config = settings(&fixture.profile);
    let app = App::open(directory.path(), config.clone())?;
    enqueue(&app)?;
    pump(&app).await?;
    place_due_at(&app, now() + 60_000)?;
    drop(app);
    let reopened = App::open(directory.path(), config)?;
    pump(&reopened).await?;
    let result = reopened
        .read(|tx| status_by_key(tx, KEY))?
        .context("TEST_NOTICE_MISSING")?;
    assert_eq!(result["state"], "outcome_unknown");
    assert!(result["receipt"].is_null());
    assert!(result["next_attempt_at"].as_u64().is_some());
    assert_eq!(fixture.sent().len(), 1);
    force_due(&reopened)?;
    pump(&reopened).await?;
    let sent = fixture.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    assert_eq!(snapshot(&reopened)?.state, State::OutcomeUnknown);
    Ok(())
}

#[test]
fn a_host_name_or_shared_caller_is_not_a_trusted_recipient_scope() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let profile = directory.path().join("fixture.json");
    let mut config = scoped_config(&profile);
    config["communication"]["trusted_scopes"] = json!([]);
    config["communication"]["trusted_hosts"] = json!(["antigravity"]);
    assert!(transport::Settings::from_config(&config).is_none());
    let mut disabled = scoped_config(&profile);
    disabled["notify_enabled"] = json!(false);
    assert!(transport::Settings::from_config(&disabled).is_none());
    for invalid in [
        json!({"machine_id":"different","host":"antigravity","surface":"desktop"}),
        json!({"machine_id":"test-machine","host":"qq","surface":"desktop"}),
        json!({"machine_id":"test-machine","host":"antigravity","surface":"*"}),
        json!({"machine_id":"test-machine","host":"antigravity"}),
        json!({"machine_id":"test-machine","host":"antigravity","surface":"desktop","conversation_id":"*"}),
    ] {
        let mut invalid_settings = scoped_config(&profile);
        invalid_settings["communication"]["trusted_scopes"] = json!([invalid]);
        assert!(transport::Settings::from_config(&invalid_settings).is_none());
    }
    let mut scopes = scoped_config(&profile);
    let policy = transport::Settings::from_config(&scopes).context("TEST_CONFIG")?;
    for (field, replacement) in [
        ("host", "codex"),
        ("surface", "other"),
        ("machine_id", "elsewhere"),
    ] {
        let mut target = recipient();
        target[field] = json!(replacement);
        let request = transport::Target::parse(&target).context("TEST_TARGET")?;
        assert!(policy.route(&request).is_none());
    }
    let mut second = local_scope();
    second["surface"] = json!("secondary");
    scopes["communication"]["trusted_scopes"] = json!([local_scope(), second]);
    let ambiguous = transport::Settings::from_config(&scopes).context("TEST_CONFIG")?;
    let partial = transport::Target::parse(&task()["notify_caller"]).context("TEST_TARGET")?;
    assert!(ambiguous.route(&partial).is_none());
    let specific = transport::Target::parse(&recipient()).context("TEST_TARGET")?;
    assert!(ambiguous.route(&specific).is_some());
    Ok(())
}

#[tokio::test]
async fn mismatched_scopes_wildcards_and_bad_endpoint_overrides_never_reach_the_wire() -> Result<()>
{
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::SharedEvents).await?;
    let config = scoped_config(&fixture.profile);
    let policy = transport::Settings::from_config(&config).context("TEST_CONFIG")?;
    let mut invalid = Vec::new();
    let mut absent = shared_profile();
    absent
        .as_object_mut()
        .context("TEST_PROFILE")?
        .remove("caller_scope");
    invalid.push(absent);
    for field in ["host", "surface", "machine_id"] {
        let mut drift = shared_profile();
        drift["caller_scope"][field] = json!("different");
        invalid.push(drift.clone());
        drift["identity"][field] = json!("different");
        invalid.push(drift);
    }
    let mut concrete = shared_profile();
    concrete["identity"] = caller();
    invalid.push(concrete.clone());
    concrete["caller_scope"] = Value::Null;
    invalid.push(concrete);
    for bad_path in [
        Value::Null,
        json!(""),
        json!("untrusted-relative-endpoint.json"),
        json!(directory.path().join("missing.json")),
    ] {
        let mut bad = shared_profile();
        bad["endpoint_file"] = bad_path;
        invalid.push(bad);
    }
    for profile in invalid {
        fs::write(&fixture.profile, serde_json::to_vec(&profile)?)?;
        assert!(transport::Connection::from_files(&policy).is_err());
    }
    let mut wildcard = config;
    wildcard["communication"]["caller"]["conversation_id"] = json!("*");
    assert!(transport::Settings::from_config(&wildcard).is_none());
    assert!(
        fixture
            .capture
            .lock()
            .expect("测试收据记录锁不可用")
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn a_profile_bound_to_a_different_caller_never_reaches_the_loopback_service() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let fixture = Fixture::start(directory.path(), FixtureReply::BusyThenAccepted).await?;
    let mut config = settings(&fixture.profile);
    config["communication"]["caller"]["conversation_id"] = json!("different-source");
    let app = App::open(directory.path(), config)?;
    enqueue(&app)?;
    pump(&app).await?;
    let notice = snapshot(&app)?;
    assert_eq!(notice.state, State::Pending);
    assert_eq!(notice.attempts, 0);
    assert_eq!(
        notice.last_failure.as_deref(),
        Some("NOTICE_CALLER_UNVERIFIED")
    );
    assert!(
        fixture
            .capture
            .lock()
            .expect("测试收据记录锁不可用")
            .is_empty()
    );
    assert!(app.root().join("telemetry/usage-records.jsonl").is_file());
    Ok(())
}
