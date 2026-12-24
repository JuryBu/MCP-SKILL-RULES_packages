use std::time::Duration;

use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use crate::{App, Tx, ident, now, sha};

mod approval;
mod attachment;
mod lease;
pub(crate) use lease::dispatch_failure::reason as dispatch_failure_reason;
mod presence;
pub(crate) mod quota;
mod speed;
#[cfg(test)]
pub(crate) use speed::sample_slot_available;
pub(crate) use speed::{
    DEFAULT_SAMPLE_DURATION_SEC, SAMPLE_RAM_MB, SAMPLE_REPORT_MARGIN_SEC,
    owner_may_hold_sample_page, sample_slot_available_for,
};
#[cfg(test)]
mod tests;

const MIN_RAM_MB: u64 = 3584;
const MAX_SLOTS: usize = 20;
pub(crate) const MAX_ACTIVE_PER_SLOT: u64 = 15;
const MAX_LEASE_REPORTS: usize = MAX_SLOTS * (MAX_ACTIVE_PER_SLOT as usize + 1);
const MAX_PULL_RECEIPTS: u64 = 8192;

pub fn router() -> Router<App> {
    Router::new()
        .route("/runner/v1/register", post(register_http))
        .route("/runner/v1/heartbeat", post(heartbeat_http))
        .route("/runner/v1/approval_report", post(approval::http))
        .route("/runner/v1/sample_report", post(speed::http))
        .route("/runner/v1/pull_lease", post(pull_http))
        .route("/runner/v1/begin_send", post(begin_http))
        .route("/runner/v1/report_progress", post(progress_http))
        .route("/runner/v1/reconcile_query", post(reconcile_http))
        .route(
            "/runner/v1/tasks/{task_id}/attachments/{file_id}",
            get(attachment::download),
        )
        .layer(DefaultBodyLimit::max(256 * 1024))
}

pub fn tick(app: &App, tx: &mut Tx<'_>) -> Result<()> {
    lease::tick(tx, &Policy::from_app(app), now())
}

pub(crate) fn needs_tick(app: &App, tx: &Tx<'_>, tasks: &[Value], at: u64) -> Result<bool> {
    lease::needs_tick(tx, &Policy::from_app(app), tasks, at)
}

pub(crate) fn tick_with_tasks(
    app: &App,
    tx: &mut Tx<'_>,
    tasks: &mut [Value],
    at: u64,
) -> Result<()> {
    lease::tick_with_tasks(tx, &Policy::from_app(app), tasks, at)
}

pub(crate) use lease::{page_open, prefer_heartbeat};

pub(crate) fn can_queue(
    tx: &Tx<'_>,
    slot_id: &str,
    runner: &str,
    immediate: bool,
    at: u64,
) -> bool {
    presence::Slot::load(tx, slot_id).is_ok_and(|mut slot| {
        matches!(slot.can_queue(tx, slot_id, runner, at), Ok(true))
            && (!immediate || !slot.page_busy())
    })
}

pub fn check_follow_up(tx: &Tx<'_>, task: &Value) -> Result<()> {
    lease::check_follow_up(tx, task, now())
}

struct Policy {
    heartbeat_sec: u64,
    offline_sec: u64,
    lease_sec: u64,
    grace_sec: u64,
    max_pages: u64,
    early_close_verified: bool,
}

pub(crate) fn early_close_verified(config: &Value) -> bool {
    config["runner"]
        .get("early_close_verified")
        .or_else(|| config.get("early_close_verified"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

impl Policy {
    fn from_app(app: &App) -> Self {
        let setting = |key: &str, default: u64| {
            app.config["runner"][key]
                .as_u64()
                .or_else(|| app.config[key].as_u64())
                .unwrap_or(default)
        };
        let heartbeat_sec = setting("heartbeat_interval_sec", 5).clamp(1, 30);
        Self {
            heartbeat_sec,
            offline_sec: setting("offline_threshold_sec", 60).clamp(heartbeat_sec * 2, 300),
            lease_sec: setting("lease_ttl_sec", 180).clamp(1, 600),
            grace_sec: setting("claim_grace_timeout_sec", 240).clamp(1, 3600),
            max_pages: setting("max_browser_pages", 3).clamp(1, MAX_SLOTS as u64),
            early_close_verified: early_close_verified(&app.config),
        }
    }
}

fn deadline(at: u64, seconds: u64) -> u64 {
    at.saturating_add(seconds.saturating_mul(1000))
}

fn check_id(value: &str) -> Result<()> {
    ensure!(ident(value), "INVALID_REQUEST");
    Ok(())
}

struct Credentials {
    runner_id: String,
    digest: String,
}

impl Credentials {
    fn parse(headers: &HeaderMap) -> Result<Self> {
        let runner_id = headers
            .get("x-runner-id")
            .and_then(|value| value.to_str().ok())
            .filter(|value| ident(value))
            .ok_or_else(|| anyhow::anyhow!("RUNNER_UNAUTHORIZED"))?;
        let (_, secret) = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, secret)| {
                scheme.eq_ignore_ascii_case("Bearer")
                    && !secret.is_empty()
                    && secret.len() <= 256
                    && !secret.bytes().any(|byte| byte.is_ascii_whitespace())
            })
            .ok_or_else(|| anyhow::anyhow!("RUNNER_UNAUTHORIZED"))?;
        Ok(Self {
            runner_id: runner_id.to_owned(),
            digest: sha(secret),
        })
    }

    fn authorize(&self, tx: &Tx<'_>) -> Result<Device> {
        let device = device(tx, &self.runner_id)?;
        let stored = device
            .as_ref()
            .map(|value| value.hash.as_str())
            .unwrap_or("");
        let absent = "0000000000000000000000000000000000000000000000000000000000000000";
        let stored_hash_valid = stored.len() == self.digest.len();
        let expected = if stored_hash_valid { stored } else { absent };
        let matches = bool::from(expected.as_bytes().ct_eq(self.digest.as_bytes()));
        ensure!(matches && stored_hash_valid, "RUNNER_UNAUTHORIZED");
        let device = device.ok_or_else(|| anyhow::anyhow!("RUNNER_UNAUTHORIZED"))?;
        ensure!(
            device.enabled && valid_role(&device.machine_role),
            "RUNNER_FORBIDDEN"
        );
        Ok(device)
    }
}

#[derive(Deserialize)]
struct Device {
    hash: String,
    slots: Vec<String>,
    machine_role: String,
    enabled: bool,
}

impl Device {
    fn permits(&self, slot_id: &str) -> bool {
        self.slots.iter().any(|candidate| candidate == slot_id)
    }
}

fn device(tx: &Tx<'_>, runner_id: &str) -> Result<Option<Device>> {
    tx.get(&format!("device:{runner_id}"))?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

fn valid_role(role: &str) -> bool {
    matches!(role, "training" | "dev_fallback")
}

#[derive(Clone, Deserialize, Serialize)]
struct SlotReport {
    slot_id: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    cdp_port: Option<u16>,
    state: String,
    #[serde(default, skip_serializing, deserialize_with = "quota::decode")]
    quota_observation: Option<quota::Observation>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
struct LeaseRef {
    task_id: String,
    lease_generation: u64,
}

#[derive(Deserialize)]
struct LeaseReport {
    #[serde(flatten)]
    lease: LeaseRef,
    slot_id: Option<String>,
    slot_fence_gen: Option<u64>,
    #[serde(default)]
    message_seq: Option<u64>,
    op_id: Option<String>,
    page_open: Option<bool>,
    #[serde(alias = "chat_url_available", alias = "has_local_chat_url")]
    has_chat_url: Option<bool>,
}

impl LeaseReport {
    fn validate(&self) -> Result<()> {
        check_id(&self.lease.task_id)?;
        if let Some(slot_id) = &self.slot_id {
            check_id(slot_id)?;
        }
        if let Some(op_id) = &self.op_id {
            check_id(op_id)?;
        }
        Ok(())
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Counters {
    browser_active_pages: u64,
}

#[derive(Clone, Deserialize, Serialize)]
struct Runner {
    runner_id: String,
    machine_role: String,
    #[serde(default)]
    gemini_v2_models: bool,
    #[serde(default)]
    gemini_chat_effort: bool,
    #[serde(default)]
    gemini_speed_v2: bool,
    #[serde(default)]
    gemini_task_speed_v1: bool,
    #[serde(default)]
    gemini_short_turn_verify: bool,
    #[serde(default)]
    gemini_natural_prompt_v3: bool,
    session_gen: u64,
    #[serde(default)]
    boot_first_session_gen: u64,
    boot_instance_id: String,
    max_browser_pages: u64,
    last_seen_at: u64,
    online_until: u64,
    heartbeat_seq: Option<u64>,
    slots: Vec<SlotReport>,
    avail_ram_mb: u64,
    mem_load_pct: u64,
    admit_new_dispatch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    admit_reason: Option<String>,
    counters: Counters,
    drain: bool,
    drained: bool,
    pull_receipt_count: u64,
}

impl Runner {
    fn load(tx: &Tx<'_>, runner_id: &str) -> Result<Option<Self>> {
        tx.get(&format!("runner:{runner_id}"))?
            .map(serde_json::from_value)
            .transpose()
            .map_err(Into::into)
    }

    fn save(&self, tx: &mut Tx<'_>) -> Result<()> {
        tx.put(
            &format!("runner:{}", self.runner_id),
            &serde_json::to_value(self)?,
        )
    }

    fn online(&self, at: u64) -> bool {
        self.heartbeat_seq.is_some() && at < self.online_until
    }

    fn disconnected(&self, at: u64) -> bool {
        let threshold = if self.online_until > 0 || self.heartbeat_seq.is_some() {
            self.online_until
        } else {
            deadline(self.last_seen_at, 300)
        };
        at >= threshold
    }

    fn same_boot(&self, generation: u64) -> bool {
        generation == self.session_gen
            || (self.boot_first_session_gen != 0
                && (self.boot_first_session_gen..self.session_gen).contains(&generation))
    }

    fn admitted(&self, at: u64) -> bool {
        self.online(at) && self.admit_new_dispatch && self.avail_ram_mb >= MIN_RAM_MB
    }
}

#[derive(Deserialize)]
struct Register {
    runner_id: String,
    machine_role: String,
    protocol_version: String,
    #[serde(default)]
    capabilities: Value,
    boot_instance_id: String,
    max_browser_pages: u64,
    slots: Vec<SlotReport>,
}

#[derive(Deserialize)]
struct Heartbeat {
    runner_id: Option<String>,
    session_gen: u64,
    heartbeat_seq: u64,
    avail_ram_mb: u64,
    mem_load_pct: u64,
    admit_new_dispatch: bool,
    #[serde(default)]
    admit_reason: Option<String>,
    counters: Counters,
    slots: Vec<SlotReport>,
    active_leases: Vec<LeaseReport>,
}

#[derive(Deserialize)]
struct Pull {
    runner_id: Option<String>,
    session_gen: u64,
    request_id: String,
    available_slot_ids: Option<Vec<String>>,
    wait_ms: Option<u64>,
    #[serde(default = "default_wait")]
    wait_seconds: u64,
}

fn default_wait() -> u64 {
    25
}

#[derive(Deserialize)]
struct Attempt {
    #[serde(flatten)]
    lease: LeaseRef,
    message_seq: u64,
    op_id: String,
}

impl Attempt {
    fn validate(&self) -> Result<()> {
        check_id(&self.lease.task_id)?;
        check_id(&self.op_id)
    }
}

#[derive(Deserialize)]
struct Begin {
    runner_id: String,
    session_gen: u64,
    slot_id: String,
    slot_fence_gen: u64,
    #[serde(default)]
    observed_runtime: Value,
    #[serde(flatten)]
    attempt: Attempt,
}

#[derive(Deserialize)]
struct Progress {
    runner_id: Option<String>,
    session_gen: u64,
    slot_id: Option<String>,
    slot_fence_gen: Option<u64>,
    #[serde(alias = "phase")]
    stage: String,
    #[serde(default)]
    observed_runtime: Value,
    #[serde(default)]
    reason_code: Value,
    #[serde(default)]
    retryable: Value,
    #[serde(default)]
    page_open: Value,
    #[serde(flatten)]
    attempt: Attempt,
}

#[derive(Deserialize)]
struct Reconcile {
    runner_id: Option<String>,
    session_gen: u64,
    #[serde(alias = "active_leases", alias = "items")]
    entries: Vec<LeaseReport>,
}

fn session(
    tx: &Tx<'_>,
    credentials: &Credentials,
    requested_runner_id: Option<&str>,
    session_gen: u64,
) -> Result<(Device, Runner)> {
    let device = credentials.authorize(tx)?;
    ensure!(
        requested_runner_id.is_none_or(|runner_id| runner_id == credentials.runner_id),
        "RUNNER_FORBIDDEN"
    );
    let runner = Runner::load(tx, &credentials.runner_id)?
        .ok_or_else(|| anyhow::anyhow!("SESSION_SUPERSEDED"))?;
    ensure!(runner.session_gen == session_gen, "SESSION_SUPERSEDED");
    ensure!(
        runner.machine_role == device.machine_role,
        "RUNNER_FORBIDDEN"
    );
    Ok((device, runner))
}

type Input = std::result::Result<Json<Value>, JsonRejection>;
type Http = std::result::Result<Response, HttpError>;

struct HttpError(anyhow::Error);

impl From<anyhow::Error> for HttpError {
    fn from(error: anyhow::Error) -> Self {
        Self(error)
    }
}

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        let (status, code) = match self.0.to_string().split_ascii_whitespace().next() {
            Some("RUNNER_UNAUTHORIZED") => (StatusCode::UNAUTHORIZED, "RUNNER_UNAUTHORIZED"),
            Some("RUNNER_FORBIDDEN") => (StatusCode::FORBIDDEN, "RUNNER_FORBIDDEN"),
            Some("SESSION_SUPERSEDED") => (StatusCode::CONFLICT, "SESSION_SUPERSEDED"),
            Some("SESSION_RENEW_REQUIRED") => (StatusCode::CONFLICT, "SESSION_RENEW_REQUIRED"),
            Some("STALE_GENERATION") => (StatusCode::CONFLICT, "STALE_GENERATION"),
            Some("TASK_IO_BUSY") => (StatusCode::CONFLICT, "TASK_IO_BUSY"),
            Some("NOT_FOUND") => (StatusCode::NOT_FOUND, "NOT_FOUND"),
            Some("INVALID_REQUEST") => (StatusCode::BAD_REQUEST, "INVALID_REQUEST"),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"),
        };
        let mut response =
            (status, Json(json!({"ok": false, "error": {"code": code}}))).into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }
}

fn decode<Request: serde::de::DeserializeOwned>(input: Input) -> Result<Request> {
    let Json(body) = input.map_err(|_| anyhow::anyhow!("INVALID_REQUEST"))?;
    serde_json::from_value(body).map_err(|_| anyhow::anyhow!("INVALID_REQUEST"))
}

fn reply(value: Value) -> Response {
    let mut response = Json(value).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn register_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request = decode(input)?;
    let policy = Policy::from_app(&app);
    Ok(reply(app.write(|tx| {
        presence::register(tx, &credentials, request, &policy, now())
    })?))
}

async fn heartbeat_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request = decode(input)?;
    let policy = Policy::from_app(&app);
    Ok(reply(app.write(|tx| {
        presence::heartbeat(tx, &credentials, request, &policy, now())
    })?))
}

async fn pull_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request: Pull = decode(input)?;
    check_id(&request.request_id)?;
    let policy = Policy::from_app(&app);
    if let Some(ids) = &request.available_slot_ids {
        if ids.len() > MAX_SLOTS || ids.iter().any(|id| !ident(id)) {
            return Err(anyhow::anyhow!("INVALID_REQUEST").into());
        }
    }
    let budget = Duration::from_millis(
        request
            .wait_ms
            .unwrap_or_else(|| request.wait_seconds.saturating_mul(1000))
            .min(25_000),
    );
    let stop = tokio::time::Instant::now() + budget;
    loop {
        let time_left = stop.saturating_duration_since(tokio::time::Instant::now());
        let finalize = time_left.is_zero();
        let plan = app
            .read(|tx| lease::prepare_pull(tx, &credentials, &request, &policy, now(), finalize))?;
        let result = match plan {
            lease::PullPlan::Return(response) => response,
            lease::PullPlan::Assign(..) => {
                app.write(|tx| lease::pull(tx, &credentials, &request, &policy, now(), finalize))?
            }
        };
        if let Some(result) = result {
            return Ok(reply(result));
        }
        tokio::time::sleep(
            stop.saturating_duration_since(tokio::time::Instant::now())
                .min(Duration::from_millis(400)),
        )
        .await;
    }
}

async fn begin_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request = decode(input)?;
    Ok(reply(app.write(|tx| {
        lease::begin(tx, &credentials, request, now())
    })?))
}

async fn progress_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request = decode(input)?;
    Ok(reply(app.write(|tx| {
        lease::progress(tx, &credentials, request, now())
    })?))
}

async fn reconcile_http(State(app): State<App>, headers: HeaderMap, input: Input) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let request = decode(input)?;
    Ok(reply(app.write(|tx| {
        lease::reconcile(tx, &credentials, request, now())
    })?))
}
