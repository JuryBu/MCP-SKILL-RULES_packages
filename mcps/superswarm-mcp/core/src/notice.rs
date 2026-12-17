use crate::{App, Tx, ident, now, phase, text};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::Metadata;

mod journal;
mod reply;
mod transport;
mod usage;
pub(crate) use journal::{enqueue_sample, flush_samples};
pub(crate) use usage::account_aliases;

#[cfg(test)]
mod tests;

const DUE_PREFIX: &str = "notice-due:";
const MAX_PER_PUMP: usize = 4;
const CONNECTION_RECHECK_MS: u64 = 30_000;
const RETRY_DELAYS_MS: [u64; 4] = [1_000, 5_000, 30_000, 120_000];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Pending,
    OutcomeUnknown,
    Accepted,
    Blocked,
    RetryExhausted,
}

#[derive(Deserialize, Serialize)]
struct Notice {
    task_id: String,
    revision: u64,
    terminal: String,
    #[serde(default)]
    stop_reason: Option<crate::lifecycle::StopReason>,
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
}

fn record_key(task_id: &str) -> String {
    format!("notice:{task_id}")
}

fn due_key(timestamp: u64, task_id: &str) -> String {
    format!("{DUE_PREFIX}{timestamp:020}:{task_id}")
}

fn save_notice(tx: &mut Tx<'_>, notice: &Notice) -> Result<()> {
    tx.put(&record_key(&notice.task_id), &serde_json::to_value(notice)?)
}

fn load_notice(tx: &Tx<'_>, task_id: &str) -> Result<Notice> {
    serde_json::from_value(tx.require(&record_key(task_id))?).context("NOTICE_RECORD_INVALID")
}

pub fn status(tx: &Tx<'_>, task_id: &str) -> Result<Option<Value>> {
    ensure!(ident(task_id), "INVALID_TASK_ID");
    let Some(record) = tx.get(&record_key(task_id))? else {
        return Ok(None);
    };
    let notice: Notice = serde_json::from_value(record).context("NOTICE_RECORD_INVALID")?;
    ensure!(
        notice.task_id == task_id
            && notice.dedupe_key == format!("superswarm:done:{task_id}:{}", notice.revision),
        "NOTICE_RECORD_INVALID"
    );
    Ok(Some(json!({
        "task_id": task_id,
        "revision": notice.revision,
        "dedupe_key": notice.dedupe_key,
        "state": notice.state,
        "attempts": notice.attempts,
        "last_attempt_at": notice.last_attempt_at,
        "next_attempt_at": notice.next_attempt_at,
        "last_failure": notice.last_failure,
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
    journal::enqueue(
        tx,
        task_id,
        &json!({
            "event_id": dedupe_key,
            "event": "task_terminal",
            "task_id": task_id,
            "revision": revision,
            "status": terminal,
            "completed_at": record["completed_at"],
            "artifact_count": artifact_count,
            "artifact_total_bytes": artifact_bytes
        }),
    )?;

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
        };
        save_notice(tx, &notice)?;
        if let Some(timestamp) = next_attempt_at {
            tx.put(&due_key(timestamp, task_id), &json!(task_id))?;
        }
    }
    Ok(())
}

pub async fn pump(app: &App) -> Result<()> {
    let journal_app = app.clone();
    let audit = tokio::task::spawn_blocking(move || journal::flush(&journal_app))
        .await
        .context("NOTICE_LOG_WORKER_FAILED")
        .and_then(|result| result);
    let delivery = dispatch(app).await;
    audit.and(delivery)
}

async fn dispatch(app: &App) -> Result<()> {
    let Some(settings) = transport::Settings::from_config(&app.config) else {
        return Ok(());
    };
    let timestamp = now();
    let last_due = format!("{DUE_PREFIX}{timestamp:020};");
    let candidates = app.read(|tx| {
        tx.scan(DUE_PREFIX)?
            .into_iter()
            .take_while(|(key, _)| key < &last_due)
            .take(MAX_PER_PUMP)
            .map(|(key, value)| {
                let task_id = value
                    .as_str()
                    .filter(|task_id| ident(task_id))
                    .context("NOTICE_INDEX_INVALID")?;
                Ok((key, load_notice(tx, task_id)?))
            })
            .collect::<Result<Vec<_>>>()
    })?;
    let mut ready = Vec::new();
    for (index, notice) in candidates {
        if let Some(route) = notice
            .request
            .as_ref()
            .and_then(|target| settings.route(target))
            && notice
                .route
                .as_ref()
                .is_none_or(|original| *original == route)
        {
            ready.push((index, notice.task_id, route));
        } else {
            app.write(|tx| {
                let mut current = load_notice(tx, &notice.task_id)?;
                if is_due(&current, &index) {
                    tx.del(&index)?;
                    current.state = State::Blocked;
                    current.next_attempt_at = None;
                    current.last_failure = Some("NOTICE_TARGET_NOT_TRUSTED".into());
                    save_notice(tx, &current)?;
                }
                Ok(())
            })?;
        }
    }
    if ready.is_empty() {
        return Ok(());
    }

    let connection =
        tokio::task::spawn_blocking(move || transport::Connection::from_files(&settings))
            .await
            .context("NOTICE_CONNECTION_WORKER_FAILED")?;
    let connection = match connection {
        Ok(connection) => connection,
        Err(error) => {
            return defer_connection(app, &ready, &error.to_string());
        }
    };
    let version = match connection.handshake().await {
        Ok(version) => version,
        Err(transport::Outcome::Retry(code)) => return defer_connection(app, &ready, code),
        Err(outcome) => {
            app.write(|tx| {
                for (index, task_id, route) in ready {
                    let timestamp = now();
                    if let Some(mut notice) = claim_due(tx, &index, &task_id, route, timestamp)? {
                        apply_outcome(tx, &mut notice, &outcome, timestamp)?;
                    }
                }
                Ok(())
            })?;
            return Ok(());
        }
    };
    for (index, task_id, route) in ready {
        if let Some(notice) = reserve(app, &index, &task_id, route, now())? {
            let outcome = connection.send(&notice, &version).await;
            settle(app, &notice, outcome, now())?;
        }
    }
    Ok(())
}

fn defer_connection(
    app: &App,
    ready: &[(String, String, transport::Route)],
    reason: &str,
) -> Result<()> {
    let next = now().saturating_add(CONNECTION_RECHECK_MS);
    app.write(|tx| {
        for (index, task_id, route) in ready {
            let mut notice = load_notice(tx, task_id)?;
            if is_due(&notice, index)
                && notice
                    .route
                    .as_ref()
                    .is_none_or(|original| original == route)
            {
                tx.del(index)?;
                notice.route = Some(route.clone());
                notice.next_attempt_at = Some(next);
                notice.last_failure = Some(reason.to_owned());
                tx.put(&due_key(next, task_id), &json!(task_id))?;
                save_notice(tx, &notice)?;
            }
        }
        Ok(())
    })
}

fn is_due(notice: &Notice, index: &str) -> bool {
    notice.state == State::Pending
        && notice
            .next_attempt_at
            .is_some_and(|when| due_key(when, &notice.task_id) == index)
}

fn reserve(
    app: &App,
    index: &str,
    task_id: &str,
    route: transport::Route,
    timestamp: u64,
) -> Result<Option<Notice>> {
    app.write(|tx| {
        let Some(notice) = claim_due(tx, index, task_id, route, timestamp)? else {
            return Ok(None);
        };
        save_notice(tx, &notice)?;
        Ok(Some(notice))
    })
}

fn claim_due(
    tx: &mut Tx<'_>,
    index: &str,
    task_id: &str,
    route: transport::Route,
    timestamp: u64,
) -> Result<Option<Notice>> {
    let mut notice = load_notice(tx, task_id)?;
    if !is_due(&notice, index)
        || notice.next_attempt_at.is_some_and(|when| when > timestamp)
        || notice
            .route
            .as_ref()
            .is_some_and(|original| *original != route)
    {
        return Ok(None);
    }
    tx.del(index)?;
    notice.route = Some(route);
    notice.state = State::OutcomeUnknown;
    notice.attempts += 1;
    notice.next_attempt_at = None;
    notice.last_attempt_at = Some(timestamp);
    notice.last_failure = Some("NOTICE_RECEIPT_UNCONFIRMED".into());
    Ok(Some(notice))
}

fn settle(
    app: &App,
    attempted: &Notice,
    outcome: transport::Outcome,
    timestamp: u64,
) -> Result<()> {
    app.write(|tx| {
        let mut notice = load_notice(tx, &attempted.task_id)?;
        ensure!(
            notice.state == State::OutcomeUnknown && notice.attempts == attempted.attempts,
            "NOTICE_ATTEMPT_MISMATCH"
        );
        apply_outcome(tx, &mut notice, &outcome, timestamp)
    })
}

fn apply_outcome(
    tx: &mut Tx<'_>,
    notice: &mut Notice,
    outcome: &transport::Outcome,
    timestamp: u64,
) -> Result<()> {
    match outcome {
        transport::Outcome::Accepted(receipt) => {
            notice.state = State::Accepted;
            notice.last_failure = None;
            notice.receipt = Some(receipt.clone());
        }
        transport::Outcome::Retry(code) => {
            notice.last_failure = Some((*code).into());
            if let Some(delay) = RETRY_DELAYS_MS.get(notice.attempts.saturating_sub(1)) {
                let next = timestamp.saturating_add(*delay);
                notice.state = State::Pending;
                notice.next_attempt_at = Some(next);
                tx.put(&due_key(next, &notice.task_id), &json!(notice.task_id))?;
            } else {
                notice.state = State::RetryExhausted;
            }
        }
        transport::Outcome::Blocked(code) => {
            notice.state = State::Blocked;
            notice.last_failure = Some((*code).into());
        }
        transport::Outcome::Unknown => {}
    }
    save_notice(tx, notice)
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
