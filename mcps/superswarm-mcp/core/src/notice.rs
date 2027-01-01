use crate::{App, Tx, ident, now, phase, text};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::Metadata;
use std::sync::Arc;
use tokio::task::{JoinSet, spawn_blocking};

mod journal;
pub(crate) mod paging;
mod recovery;
mod reply;
mod transport;
mod usage;
pub(crate) use journal::{enqueue_sample, flush_samples};
pub(crate) use usage::{account_aliases, slot_digest};

#[cfg(test)]
mod tests;

const DUE_PREFIX: &str = "notice-due:";
const RECOVERY_PREFIX: &str = "notice-recovery-due:";
const MAX_PER_PUMP: usize = 4;
const PER_ROUTE: usize = 2;
const PAGE_SIZE: usize = 64;
const LOCK_MS: u64 = 30_000;
const CONNECTION_RECHECK_MS: [u64; 3] = [3_000, 10_000, 30_000];
const RETRY_DELAYS_MS: [u64; 4] = [5_000, 15_000, 30_000, 120_000];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Pending,
    OutcomeUnknown,
    Accepted,
    Blocked,
    RetryExhausted,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
struct Flight {
    lock_until: u64,
}

#[derive(Deserialize, Serialize)]
struct Notice {
    task_id: String,
    revision: u64,
    terminal: String,
    #[serde(default)]
    stop_reason: Option<crate::lifecycle::StopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    steer_delivery: Option<crate::lifecycle::SteerDelivery>,
    artifact_count: usize,
    dedupe_key: String,
    request: Option<transport::Target>,
    route: Option<transport::Route>,
    state: State,
    attempts: usize,
    next_attempt_at: Option<u64>,
    last_attempt_at: Option<u64>,
    last_failure: Option<String>,
    receipt: Option<transport::Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    in_flight: Option<Flight>,
    #[serde(default)]
    receipt_unconfirmed: bool,
    #[serde(default)]
    connection_failures: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wire_text: Option<String>,
}

fn record_key(task_id: &str) -> String {
    format!("notice:{task_id}")
}

fn due_key(timestamp: u64, task_id: &str) -> String {
    format!("{DUE_PREFIX}{timestamp:020}:{task_id}")
}

fn recovery_key(timestamp: u64, task_id: &str) -> String {
    format!("{RECOVERY_PREFIX}{timestamp:020}:{task_id}")
}

impl Notice {
    fn scheduled_at(&self) -> Option<u64> {
        if let Some(flight) = self.in_flight {
            Some(flight.lock_until)
        } else if matches!(self.state, State::Pending | State::OutcomeUnknown) {
            self.next_attempt_at
        } else {
            None
        }
    }

    fn scheduled_key(&self) -> Option<String> {
        let stamp = self.scheduled_at()?;
        if self.in_flight.is_some() || self.state == State::OutcomeUnknown {
            Some(recovery_key(stamp, &self.task_id))
        } else {
            Some(due_key(stamp, &self.task_id))
        }
    }

    fn has_identity(&self, task_id: &str) -> bool {
        self.task_id == task_id
            && self.dedupe_key == format!("superswarm:done:{task_id}:{}", self.revision)
    }
}

fn save_notice(tx: &mut Tx<'_>, notice: &Notice) -> Result<()> {
    tx.put(&record_key(&notice.task_id), &serde_json::to_value(notice)?)
}

fn load_notice(tx: &Tx<'_>, task_id: &str) -> Result<Notice> {
    let notice: Notice = serde_json::from_value(tx.require(&record_key(task_id))?)
        .context("NOTICE_RECORD_INVALID")?;
    ensure!(notice.has_identity(task_id), "NOTICE_RECORD_INVALID");
    Ok(notice)
}

fn reschedule(tx: &mut Tx<'_>, notice: &Notice, previous: Option<&str>) -> Result<()> {
    if let Some(previous) = previous {
        tx.del(previous)?;
    }
    if let Some(next) = notice.scheduled_key() {
        tx.put(&next, &json!(notice.task_id))?;
    }
    save_notice(tx, notice)
}

pub fn status(tx: &Tx<'_>, task_id: &str) -> Result<Option<Value>> {
    ensure!(ident(task_id), "INVALID_TASK_ID");
    let Some(record) = tx.get(&record_key(task_id))? else {
        return Ok(None);
    };
    let notice: Notice = serde_json::from_value(record).context("NOTICE_RECORD_INVALID")?;
    ensure!(notice.has_identity(task_id), "NOTICE_RECORD_INVALID");
    let delivering = notice
        .in_flight
        .is_some_and(|flight| flight.lock_until > now());
    let state = if delivering {
        json!("delivering")
    } else {
        json!(notice.state)
    };
    let last_failure = if delivering {
        None
    } else {
        notice.last_failure
    };
    Ok(Some(json!({
        "task_id": task_id,
        "revision": notice.revision,
        "dedupe_key": notice.dedupe_key,
        "state": state,
        "attempts": notice.attempts,
        "last_attempt_at": notice.last_attempt_at,
        "next_attempt_at": notice.next_attempt_at,
        "last_failure": last_failure,
        "receipt": notice.receipt
    })))
}

pub fn status_by_key(tx: &Tx<'_>, dedupe_key: &str) -> Result<Option<Value>> {
    let (task_id, revision) = dedupe_key
        .strip_prefix("superswarm:done:")
        .and_then(|suffix| suffix.split_once(':'))
        .context("NOTICE_KEY_INVALID")?;
    ensure!(
        ident(task_id)
            && revision
                .parse::<u64>()
                .is_ok_and(|value| value.to_string() == revision),
        "NOTICE_KEY_INVALID"
    );
    Ok(status(tx, task_id)?.filter(|record| record["dedupe_key"].as_str() == Some(dedupe_key)))
}

pub(crate) fn valid_target(value: &Value) -> bool {
    transport::Target::parse(value).is_some()
}

pub fn finish(tx: &mut Tx<'_>, task: &Value) -> Result<()> {
    let task_id = text(task, "id")?;
    let terminal = phase(task);
    ensure!(ident(task_id), "INVALID_TASK_ID");
    ensure!(
        matches!(terminal, "completed" | "failed" | "cancelled" | "expired"),
        "NOTICE_TASK_NOT_TERMINAL"
    );
    let usage_key = format!("usage:{task_id}");
    if tx.get(&usage_key)?.is_some() {
        return Ok(());
    }
    let revision = task["revision"]
        .as_u64()
        .context("NOTICE_REVISION_INVALID")?;
    let dedupe_key = format!("superswarm:done:{task_id}:{revision}");
    let (artifact_count, artifact_bytes) = usage::artifacts(task);
    let record = usage::record(
        tx,
        task,
        task_id,
        revision,
        &dedupe_key,
        artifact_count,
        artifact_bytes,
    )?;
    tx.put(&usage_key, &record)?;
    let steer_delivery = crate::lifecycle::SteerDelivery::from_task(task);
    let mut completion = json!({
        "event_id": dedupe_key,
        "event": "task_terminal",
        "task_id": task_id,
        "revision": revision,
        "status": terminal,
        "completed_at": record["completed_at"],
        "artifact_count": artifact_count,
        "artifact_total_bytes": artifact_bytes
    });
    if let Some(delivery) = steer_delivery {
        completion["steer_delivery"] = delivery.view();
    }
    journal::enqueue(tx, task_id, &completion)?;

    if terminal == "cancelled" && task["suppress_terminal_notice"] == true {
        return Ok(());
    }
    if let Some(raw) = task.get("notify_caller").filter(|value| !value.is_null()) {
        let request = transport::Target::parse(raw);
        let failure = if request.is_none() {
            Some("NOTICE_TARGET_INVALID")
        } else if dedupe_key.len() > 128 {
            Some("NOTICE_DEDUPE_KEY_TOO_LONG")
        } else {
            None
        };
        let next_attempt_at = failure.is_none().then(now);
        let notice = Notice {
            task_id: task_id.to_owned(),
            revision,
            terminal: terminal.to_owned(),
            steer_delivery,
            stop_reason: crate::lifecycle::StopReason::from_task(task).map(|reason| match reason {
                crate::lifecycle::StopReason::LeaseExpiredWithArtifacts => {
                    crate::lifecycle::StopReason::LeaseExpired
                }
                other => other,
            }),
            artifact_count,
            dedupe_key,
            request,
            route: None,
            state: if failure.is_some() {
                State::Blocked
            } else {
                State::Pending
            },
            attempts: 0,
            next_attempt_at,
            last_attempt_at: None,
            last_failure: failure.map(str::to_owned),
            receipt: None,
            in_flight: None,
            receipt_unconfirmed: false,
            connection_failures: 0,
            wire_text: None,
        };
        reschedule(tx, &notice, None)?;
    }
    Ok(())
}

pub async fn pump(app: &App) -> Result<()> {
    let journal_app = app.clone();
    let audit = async {
        spawn_blocking(move || journal::flush(&journal_app))
            .await
            .context("NOTICE_LOG_WORKER_FAILED")?
    };
    let (audit, delivery) = tokio::join!(audit, dispatch(app));
    audit.and(delivery)
}

struct Lane {
    route: transport::Route,
    ready: Vec<(String, String)>,
}

fn select_due(app: &App, settings: &transport::Settings) -> Result<Vec<Lane>> {
    let stamp = now();
    let (normal, recovery, expired, untrusted, mut lanes) = app.read(|tx| {
        let normal = paging::DuePage::read(tx, DUE_PREFIX, stamp, PAGE_SIZE)?;
        let recovery = paging::DuePage::read(tx, RECOVERY_PREFIX, stamp, PAGE_SIZE)?;
        let mut rows = normal.rows.iter().chain(&recovery.rows).collect::<Vec<_>>();
        rows.sort_by(|(left, _), (right, _)| {
            let left = left.split_once(':').map(|(_, suffix)| suffix);
            let right = right.split_once(':').map(|(_, suffix)| suffix);
            left.cmp(&right)
        });
        let mut expired = Vec::new();
        let mut untrusted = Vec::new();
        let mut lanes = Vec::<Lane>::new();
        for (index, value) in rows {
            let Some(task_id) = value.as_str().filter(|task_id| ident(task_id)) else {
                continue;
            };
            let Some(raw) = tx.get(&record_key(task_id))? else {
                continue;
            };
            let Ok(notice) = serde_json::from_value::<Notice>(raw) else {
                continue;
            };
            if !notice.has_identity(task_id) || !is_due(&notice, index, stamp) {
                continue;
            }
            if notice.in_flight.is_some() {
                expired.push((index.clone(), notice.task_id));
                continue;
            }
            let Some(route) = notice
                .request
                .as_ref()
                .and_then(|target| settings.route(target))
                .filter(|route| {
                    notice
                        .route
                        .as_ref()
                        .is_none_or(|original| original == route)
                })
            else {
                untrusted.push((index.clone(), notice.task_id));
                continue;
            };
            if let Some(lane) = lanes.iter_mut().find(|lane| lane.route == route) {
                if lane.ready.len() < PER_ROUTE {
                    lane.ready.push((index.clone(), notice.task_id));
                }
            } else if lanes.len() < MAX_PER_PUMP {
                lanes.push(Lane {
                    route,
                    ready: vec![(index.clone(), notice.task_id)],
                });
            }
        }
        Ok((normal, recovery, expired, untrusted, lanes))
    })?;

    if normal.moved() || recovery.moved() || !expired.is_empty() || !untrusted.is_empty() {
        app.write(|tx| {
            normal.advance(tx)?;
            recovery.advance(tx)?;
            for (index, task_id) in expired {
                let mut notice = load_notice(tx, &task_id)?;
                if is_due(&notice, &index, stamp)
                    && let Some(flight) = notice.in_flight
                {
                    apply_outcome(
                        tx,
                        &mut notice,
                        &transport::Outcome::Unknown,
                        flight.lock_until,
                    )?;
                }
            }
            for (index, task_id) in untrusted {
                let mut notice = load_notice(tx, &task_id)?;
                if is_due(&notice, &index, stamp) && notice.in_flight.is_none() {
                    block(&mut notice, "NOTICE_TARGET_NOT_TRUSTED");
                    reschedule(tx, &notice, Some(&index))?;
                }
            }
            Ok(())
        })?;
    }
    let mut spare = MAX_PER_PUMP - lanes.len();
    for lane in &mut lanes {
        let extra = spare.min(lane.ready.len() - 1);
        lane.ready.truncate(1 + extra);
        spare -= extra;
    }
    Ok(lanes)
}

async fn dispatch(app: &App) -> Result<()> {
    let Some(settings) = transport::Settings::from_config(&app.config) else {
        return Ok(());
    };
    let reader = app.clone();
    let (settings, ready) = spawn_blocking(move || {
        recovery::adopt_legacy(&reader, &settings)?;
        let ready = select_due(&reader, &settings)?;
        Ok::<_, anyhow::Error>((settings, ready))
    })
    .await
    .context("NOTICE_SCAN_WORKER_FAILED")??;
    if ready.is_empty() {
        return Ok(());
    }
    let connection = spawn_blocking(move || transport::Connection::from_files(&settings))
        .await
        .context("NOTICE_CONNECTION_WORKER_FAILED")?;
    let connection = match connection {
        Ok(connection) => connection,
        Err(error) => return defer_connection(app, ready, error.to_string(), true).await,
    };
    let version = match connection.handshake().await {
        Ok(version) => version,
        Err(transport::Outcome::Retry(code)) => {
            return defer_connection(app, ready, code.into(), true).await;
        }
        Err(transport::Outcome::Blocked(code)) => {
            return defer_connection(app, ready, code.into(), false).await;
        }
        Err(_) => anyhow::bail!("NOTICE_HANDSHAKE_OUTCOME_INVALID"),
    };
    let session = Arc::new((connection, version));
    let mut jobs = JoinSet::new();
    for lane in ready {
        jobs.spawn(deliver_lane(app.clone(), session.clone(), lane));
    }
    let mut result = Ok(());
    while let Some(job) = jobs.join_next().await {
        let outcome = job
            .context("NOTICE_DELIVERY_WORKER_FAILED")
            .and_then(|job| job);
        if result.is_ok() {
            result = outcome;
        }
    }
    result
}

async fn deliver_lane(
    app: App,
    session: Arc<(transport::Connection, String)>,
    lane: Lane,
) -> Result<()> {
    for (index, task_id) in lane.ready {
        let route = lane.route.clone();
        let writer = app.clone();
        let Some(notice) = spawn_blocking(move || reserve(&writer, &index, &task_id, route, now()))
            .await
            .context("NOTICE_RESERVE_WORKER_FAILED")??
        else {
            continue;
        };
        let outcome = session.0.send(&notice, &session.1).await;
        let writer = app.clone();
        spawn_blocking(move || settle(&writer, &notice, outcome, now()))
            .await
            .context("NOTICE_SETTLE_WORKER_FAILED")??;
    }
    Ok(())
}

async fn defer_connection(app: &App, ready: Vec<Lane>, reason: String, retry: bool) -> Result<()> {
    let writer = app.clone();
    spawn_blocking(move || {
        let stamp = now();
        writer.write(|tx| {
            for lane in ready {
                for (index, task_id) in lane.ready {
                    let mut notice = load_notice(tx, &task_id)?;
                    if !is_due(&notice, &index, stamp)
                        || notice.in_flight.is_some()
                        || notice
                            .route
                            .as_ref()
                            .is_some_and(|original| original != &lane.route)
                    {
                        continue;
                    }
                    notice.route = Some(lane.route.clone());
                    if retry {
                        let failures = notice
                            .connection_failures
                            .min(CONNECTION_RECHECK_MS.len() - 1);
                        notice.connection_failures =
                            (failures + 1).min(CONNECTION_RECHECK_MS.len() - 1);
                        notice.next_attempt_at =
                            Some(stamp.saturating_add(CONNECTION_RECHECK_MS[failures]));
                        notice.last_failure = Some(reason.clone());
                    } else {
                        block(&mut notice, &reason);
                    }
                    reschedule(tx, &notice, Some(&index))?;
                }
            }
            Ok(())
        })
    })
    .await
    .context("NOTICE_DEFER_WORKER_FAILED")?
}

fn is_due(notice: &Notice, index: &str, stamp: u64) -> bool {
    notice.scheduled_at().is_some_and(|due| due <= stamp)
        && notice.scheduled_key().as_deref() == Some(index)
}

fn reserve(
    app: &App,
    index: &str,
    task_id: &str,
    route: transport::Route,
    stamp: u64,
) -> Result<Option<Notice>> {
    app.write(|tx| {
        let mut notice = load_notice(tx, task_id)?;
        if !is_due(&notice, index, stamp)
            || notice.in_flight.is_some()
            || notice
                .route
                .as_ref()
                .is_some_and(|original| *original != route)
        {
            return Ok(None);
        }
        if notice.attempts > RETRY_DELAYS_MS.len() {
            block(&mut notice, "NOTICE_RETRY_LIMIT_REACHED");
            reschedule(tx, &notice, Some(index))?;
            return Ok(None);
        }
        if notice.wire_text.is_none() {
            match transport::message_text(&notice) {
                Ok(body) => notice.wire_text = Some(body),
                Err(_) => {
                    block(&mut notice, "NOTICE_TASK_STATE_INVALID");
                    reschedule(tx, &notice, Some(index))?;
                    return Ok(None);
                }
            }
        }
        notice.route = Some(route);
        notice.state = State::OutcomeUnknown;
        notice.in_flight = Some(Flight {
            lock_until: stamp.saturating_add(LOCK_MS),
        });
        notice.attempts += 1;
        notice.connection_failures = 0;
        notice.next_attempt_at = None;
        notice.last_attempt_at = Some(stamp);
        notice.last_failure = None;
        reschedule(tx, &notice, Some(index))?;
        Ok(Some(notice))
    })
}

fn settle(app: &App, attempted: &Notice, outcome: transport::Outcome, stamp: u64) -> Result<()> {
    app.write(|tx| {
        let mut notice = load_notice(tx, &attempted.task_id)?;
        if notice.in_flight.is_some()
            && notice.in_flight == attempted.in_flight
            && notice.attempts == attempted.attempts
            && notice.dedupe_key == attempted.dedupe_key
        {
            apply_outcome(tx, &mut notice, &outcome, stamp)?;
        }
        Ok(())
    })
}

fn block(notice: &mut Notice, reason: &str) {
    notice.state = if notice.receipt_unconfirmed {
        State::OutcomeUnknown
    } else {
        State::Blocked
    };
    notice.next_attempt_at = None;
    notice.last_failure = Some(reason.into());
}

fn apply_outcome(
    tx: &mut Tx<'_>,
    notice: &mut Notice,
    outcome: &transport::Outcome,
    stamp: u64,
) -> Result<()> {
    let previous = notice.scheduled_key();
    notice.in_flight = None;
    notice.next_attempt_at = None;
    match outcome {
        transport::Outcome::Accepted(receipt) => {
            notice.state = State::Accepted;
            notice.receipt_unconfirmed = false;
            notice.last_failure = None;
            notice.receipt = Some(receipt.clone());
        }
        transport::Outcome::Blocked(code) => block(notice, code),
        transport::Outcome::Retry(_) | transport::Outcome::Unknown => {
            let code = match outcome {
                transport::Outcome::Retry(code) => *code,
                _ => {
                    notice.receipt_unconfirmed = true;
                    "NOTICE_RECEIPT_UNCONFIRMED"
                }
            };
            notice.last_failure = Some(code.into());
            notice.next_attempt_at = RETRY_DELAYS_MS
                .get(notice.attempts.saturating_sub(1))
                .map(|delay| stamp.saturating_add(*delay));
            notice.state = if notice.receipt_unconfirmed {
                State::OutcomeUnknown
            } else if notice.next_attempt_at.is_some() {
                State::Pending
            } else {
                State::RetryExhausted
            };
        }
    }
    reschedule(tx, notice, previous.as_deref())
}

fn is_redirected(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}
