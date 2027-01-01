use super::{
    EventKind, Subscription, TENANT, account_allows, budget, deactivate, network, opened_key,
    read_subscription, route_prefix, signature_headers, timestamp,
};
use crate::notice::paging::DuePage;
use crate::{App, Tx, ident, now, uid};
use anyhow::{Context, Result, anyhow, ensure};
use axum::http::HeaderMap;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::Write,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};
use tokio::{
    runtime::Handle,
    sync::{Mutex, OwnedMutexGuard},
    task::{JoinSet, spawn_blocking},
};

const DUE_PREFIX: &str = "event_due:";
const QUEUE_BELL_PREFIX: &str = "queue_bell:";
const LOCK_MS: u64 = 120_000;
const COALESCE_GRACE_MS: u64 = 15_000;
const MAX_INFLIGHT_WAIT_MS: u64 = 45_000;
const MAX_ATTEMPTS: u32 = 8;
const SUPERSEDED: &str = "superseded";
const PAGE_SIZE: usize = 64;
const MAX_LANES: usize = 4;
const MAX_PER_SUBSCRIPTION: usize = 2;
const AUDIT_PER_MINUTE: u32 = 60;
const AUDIT_PER_DAY: u32 = 4096;
const AUDIT_MINUTES_PER_DAY: u64 = 24 * 60;
static AUDIT_STARTED: LazyLock<Instant> = LazyLock::new(Instant::now);
static EVENT_AUDIT: LazyLock<EventAudit> = LazyLock::new(EventAudit::default);

#[derive(Default)]
struct AuditBudget {
    minute: u64,
    written: u32,
    daily: u32,
    needs_newline: bool,
}

impl AuditBudget {
    fn take(&mut self, minute: u64) -> bool {
        if minute > self.minute {
            if minute / AUDIT_MINUTES_PER_DAY != self.minute / AUDIT_MINUTES_PER_DAY {
                self.daily = 0;
            }
            self.minute = minute;
            self.written = 0;
        }
        if self.written >= AUDIT_PER_MINUTE || self.daily >= AUDIT_PER_DAY {
            return false;
        }
        self.written += 1;
        self.daily += 1;
        true
    }
}

#[derive(Default)]
struct EventAudit {
    writer: Arc<Mutex<AuditBudget>>,
    suppressed: AtomicU64,
}

impl EventAudit {
    fn admit(&self, minute: u64) -> Option<(OwnedMutexGuard<AuditBudget>, u64)> {
        if let Ok(mut writer) = Arc::clone(&self.writer).try_lock_owned()
            && writer.take(minute)
        {
            return Some((writer, self.suppressed.swap(0, Ordering::Relaxed)));
        }
        self.suppress(1);
        None
    }

    fn suppress(&self, amount: u64) {
        let _ = self
            .suppressed
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                Some(count.saturating_add(amount))
            });
    }

    fn write(
        &self,
        writer: &mut AuditBudget,
        mut output: impl Write,
        record: &Value,
        suppressed: u64,
    ) {
        let prefix = if writer.needs_newline { "\n" } else { "" };
        let line = format!("{prefix}superswarm_event {record}\n");
        writer.needs_newline = output.write_all(line.as_bytes()).is_err();
        if writer.needs_newline {
            self.suppress(suppressed.saturating_add(1));
        }
    }
}

enum AuditTarget<'a> {
    Slot(&'a str),
    Subscription(&'a str),
}

fn safe_reason(reason: &str) -> &str {
    if !reason.is_empty()
        && reason.len() <= 48
        && reason
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        reason
    } else {
        "unknown"
    }
}

fn audit_record(time_ms: u64, target: AuditTarget<'_>, reason: &str, suppressed: u64) -> Value {
    let reason = safe_reason(reason);
    let mut entry = match target {
        AuditTarget::Slot(principal_id) => {
            let digest = crate::sha(principal_id);
            serde_json::json!({
                "time_ms": time_ms,
                "slot_hash": &digest[..8],
                "reason": reason,
            })
        }
        AuditTarget::Subscription(sub_id) => {
            let digest = crate::sha(sub_id);
            serde_json::json!({
                "time_ms": time_ms,
                "sub_id_hash": &digest[..8],
                "reason": reason,
            })
        }
    };
    if suppressed > 0 {
        entry["suppressed"] = serde_json::json!(suppressed);
    }
    entry
}

fn audit_event(stamp: u64, target: AuditTarget<'_>, reason: &str) {
    let Some((mut writer, suppressed)) = EVENT_AUDIT.admit(AUDIT_STARTED.elapsed().as_secs() / 60)
    else {
        return;
    };
    let record = audit_record(stamp, target, reason, suppressed);
    if let Ok(handle) = Handle::try_current() {
        let _ = handle.spawn_blocking(move || {
            EVENT_AUDIT.write(&mut writer, std::io::stderr().lock(), &record, suppressed);
            drop(writer);
        });
    } else {
        EVENT_AUDIT.write(&mut writer, std::io::stderr().lock(), &record, suppressed);
    }
}

fn audit_dead_delivery(
    tx: &Tx<'_>,
    stamp: u64,
    sub_id: &str,
    known_principal: Option<&str>,
    reason: Option<&str>,
) {
    let reason = reason.unwrap_or("unknown");
    if let Some(principal_id) = known_principal {
        audit_event(stamp, AuditTarget::Slot(principal_id), reason);
        return;
    }
    if let Ok(Some(sub)) = read_subscription(tx, sub_id) {
        audit_event(stamp, AuditTarget::Slot(&sub.principal_id), reason);
    } else {
        audit_event(stamp, AuditTarget::Subscription(sub_id), reason);
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Pending,
    Sending,
    Delivered,
    Dead,
}

#[derive(Deserialize, Serialize)]
struct Delivery {
    id: String,
    sub_id: String,
    generation: String,
    task_id: String,
    body: String,
    state: State,
    attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivered_at: Option<u64>,
    due_at: u64,
    lock_until: u64,
    last_reason: Option<String>,
}

impl Delivery {
    fn next_action(&self) -> Option<u64> {
        match self.state {
            State::Pending => Some(self.due_at),
            State::Sending => Some(self.lock_until),
            State::Delivered | State::Dead => None,
        }
    }
}

#[derive(Serialize)]
struct Payload<'event> {
    queue: &'event str,
    revision: u64,
    status: &'event str,
    task_id: &'event str,
}

#[derive(Serialize)]
struct Event<'event> {
    cursor: Option<String>,
    data: Payload<'event>,
    #[serde(rename = "eventId")]
    event_id: &'event str,
    name: &'event str,
    timestamp: &'event str,
}

fn delivery_key(id: &str) -> String {
    format!("event_outbox:{id}")
}

fn due_key(at: u64, id: &str) -> String {
    format!("{DUE_PREFIX}{at:020}:{id}")
}

fn pending_prefix(sub_id: &str) -> String {
    format!("event_pending:{sub_id}:")
}

fn load(tx: &Tx<'_>, id: &str) -> Result<Option<Delivery>> {
    tx.get(&delivery_key(id))?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

fn save(tx: &mut Tx<'_>, delivery: &Delivery, last_action: Option<u64>) -> Result<()> {
    let pending = format!("{}{}", pending_prefix(&delivery.sub_id), delivery.id);
    if let Some(last) = last_action {
        tx.del(&due_key(last, &delivery.id))?;
    }
    if let Some(next) = delivery.next_action() {
        tx.put(&due_key(next, &delivery.id), &Value::Null)?;
        tx.put(&pending, &Value::Null)?;
    } else {
        tx.del(&pending)?;
    }
    tx.put(
        &delivery_key(&delivery.id),
        &serde_json::to_value(delivery)?,
    )
}

pub(super) fn cancel_pending(tx: &mut Tx<'_>, sub_id: &str) -> Result<()> {
    let prefix = pending_prefix(sub_id);
    for (key, _) in tx.scan(&prefix)? {
        if let Some(id) = key.strip_prefix(&prefix)
            && let Some(mut delivery) = load(tx, id)?
            && delivery.state == State::Pending
            && delivery.sub_id == sub_id
        {
            let last_action = delivery.next_action();
            delivery.state = State::Dead;
            delivery.last_reason = Some("subscription_inactive".into());
            save(tx, &delivery, last_action)?;
        }
    }
    Ok(())
}

pub fn enqueue(tx: &mut Tx<'_>, task: &Value, name: &str) -> Result<()> {
    enqueue_to(tx, task, name, None, now())
}

pub(super) fn preserve_running_bells(
    tx: &mut Tx<'_>,
    sub_id: &str,
    old: &str,
    next: &Subscription,
    at: u64,
) -> Result<()> {
    let prefix = pending_prefix(sub_id);
    for (key, _) in tx.scan(&prefix)? {
        if let Some(id) = key.strip_prefix(&prefix)
            && let Some(mut delivery) = load(tx, id)?
            && delivery.sub_id == sub_id
            && delivery.generation == old
            && delivery.state == State::Pending
            && delivery.attempts == 0
            && next.verified_at >= delivery.due_at
            && let Some((_, task)) = permitted(tx, &delivery, at)?
            && crate::phase(&task) == "claimed_by_model"
            && task["lease_expires_at"]
                .as_u64()
                .is_some_and(|end| end > at)
        {
            let Ok(event) = serde_json::from_str::<Value>(&delivery.body) else {
                continue;
            };
            let Some(revision) = event["data"]["revision"].as_u64() else {
                continue;
            };
            let receipt = format!(
                "event_once:{}:{}:{}:{revision}",
                next.id, next.generation, delivery.task_id
            );
            if tx.get(&receipt)?.is_some() {
                continue;
            }
            tx.put(&receipt, &Value::String(delivery.id.clone()))?;
            tx.del(&key)?;
            delivery.sub_id = next.id.clone();
            delivery.generation = next.generation.clone();
            save(tx, &delivery, None)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BellWaitState {
    ReadyForReroute,
    InFlightGrace,
    LocalBudgetDeferred { overdue_can_reroute: bool },
    NoLiveSubscription,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct QueueBell {
    sub_id: String,
    principal_id: String,
    queue: String,
    generation: String,
    #[serde(default)]
    eligible_version: u64,
    #[serde(default)]
    sent_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inflight_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inflight_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivered_at: Option<u64>,
    #[serde(default)]
    needs_followup: bool,
}

impl QueueBell {
    fn belongs_to(&self, sub: &Subscription) -> bool {
        sub.tenant == TENANT
            && sub.provider == "dot"
            && sub.kind == EventKind::Available
            && sub.id == self.sub_id
            && sub.principal_id == self.principal_id
            && sub.queue == self.queue
            && sub.generation == self.generation
    }

    fn represents(&self, delivery: &Delivery) -> bool {
        self.sub_id == delivery.sub_id
            && self.generation == delivery.generation
            && self.inflight_event_id.as_deref() == Some(delivery.id.as_str())
            && self
                .inflight_task_id
                .as_deref()
                .is_none_or(|task_id| task_id == delivery.task_id)
    }
}

fn queue_bell_key(sub_id: &str) -> String {
    format!("{QUEUE_BELL_PREFIX}{sub_id}")
}

fn load_queue_bell(tx: &Tx<'_>, sub_id: &str) -> Result<Option<QueueBell>> {
    tx.get(&queue_bell_key(sub_id))?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

fn save_queue_bell(tx: &mut Tx<'_>, bell: &QueueBell) -> Result<()> {
    tx.put(&queue_bell_key(&bell.sub_id), &serde_json::to_value(bell)?)
}

fn is_queued_dot_bell(delivery: &Delivery) -> bool {
    serde_json::from_str::<Value>(&delivery.body)
        .ok()
        .is_some_and(|event| {
            event["name"] == "task.available" && event["data"]["status"] == "queued"
        })
}

fn representative(tx: &Tx<'_>, bell: &QueueBell) -> Result<Option<Delivery>> {
    let Some(event_id) = bell.inflight_event_id.as_deref() else {
        return Ok(None);
    };
    Ok(load(tx, event_id)?
        .filter(|delivery| bell.represents(delivery) && is_queued_dot_bell(delivery)))
}

fn supersede(tx: &mut Tx<'_>, delivery: &mut Delivery) -> Result<()> {
    let last_action = delivery.next_action();
    match delivery.state {
        State::Pending => delivery.state = State::Dead,
        State::Sending => {}
        State::Delivered | State::Dead => return Ok(()),
    }
    delivery.last_reason = Some(SUPERSEDED.into());
    save(tx, delivery, last_action)
}

pub(crate) fn waiting_for_bell(
    tx: &Tx<'_>,
    task: &Value,
    at: u64,
    grace_ms: u64,
    reroute_delay_ms: u64,
) -> Result<BellWaitState> {
    let slot = crate::text(task, "slot_id")?;
    let id = crate::text(task, "id")?;
    let revision = task["revision"].as_u64().unwrap_or_default();
    let slot_start = crate::lifecycle::doorbell::slot_start(task).unwrap_or(at);
    let prefix = route_prefix(slot, EventKind::Available);
    let mut state = BellWaitState::ReadyForReroute;
    let mut saw_live_sub = false;
    for (key, _) in tx.scan(&prefix)? {
        let Some(sub_id) = key.strip_prefix(&prefix) else {
            continue;
        };
        let Some(sub) = read_subscription(tx, sub_id)?.filter(|sub| {
            sub.live(at)
                && sub.tenant == TENANT
                && sub.id == sub_id
                && sub.principal_id == slot
                && sub.queue == task["queue"]
                && sub.provider == "dot"
                && sub.kind == EventKind::Available
        }) else {
            continue;
        };
        if !sub.authorized(tx)? {
            continue;
        }
        saw_live_sub = true;
        let receipt = format!("event_once:{sub_id}:{}:{id}:{revision}", sub.generation);
        let delivery = waiting_delivery(tx, &sub, task, &receipt, at)?;
        let Some(delivery) = delivery else {
            continue;
        };
        match delivery.state {
            State::Delivered => {
                if delivery
                    .delivered_at
                    .is_none_or(|sent| at.saturating_sub(sent) >= grace_ms)
                {
                    return Ok(BellWaitState::ReadyForReroute);
                }
                state = BellWaitState::InFlightGrace;
            }
            State::Pending if delivery.last_reason.as_deref() == Some("local_budget_deferred") => {
                let overdue_can_reroute =
                    at.saturating_sub(slot_start) >= reroute_delay_ms.saturating_add(grace_ms);
                if matches!(state, BellWaitState::ReadyForReroute) {
                    state = BellWaitState::LocalBudgetDeferred {
                        overdue_can_reroute,
                    };
                }
            }
            State::Pending if delivery.attempts == 0 => {
                if at.saturating_sub(delivery.due_at) < MAX_INFLIGHT_WAIT_MS {
                    state = BellWaitState::InFlightGrace;
                } else if matches!(state, BellWaitState::ReadyForReroute) {
                    state = BellWaitState::LocalBudgetDeferred {
                        overdue_can_reroute: true,
                    };
                }
            }
            State::Sending if delivery.attempts == 1 => {
                if at.saturating_sub(delivery.due_at) < MAX_INFLIGHT_WAIT_MS {
                    state = BellWaitState::InFlightGrace;
                } else if matches!(state, BellWaitState::ReadyForReroute) {
                    state = BellWaitState::LocalBudgetDeferred {
                        overdue_can_reroute: true,
                    };
                }
            }
            _ => {}
        }
    }
    if !saw_live_sub {
        return Ok(BellWaitState::NoLiveSubscription);
    }
    Ok(state)
}

fn waiting_delivery(
    tx: &Tx<'_>,
    sub: &Subscription,
    task: &Value,
    receipt: &str,
    at: u64,
) -> Result<Option<Delivery>> {
    if let Some(event_id) = tx
        .get(receipt)?
        .and_then(|value| value.as_str().map(str::to_owned))
        && let Some(delivery) = load(tx, &event_id)?.filter(|delivery| {
            delivery.sub_id == sub.id
                && delivery.generation == sub.generation
                && task["id"] == delivery.task_id
                && delivery.last_reason.as_deref() != Some(SUPERSEDED)
        })
    {
        return Ok(Some(delivery));
    }
    let mut current = match load_queue_bell(tx, &sub.id)?.filter(|bell| bell.belongs_to(sub)) {
        Some(bell) => representative(tx, &bell)?,
        None => None,
    };
    if let Some(delivery) = current.as_ref()
        && matches!(delivery.state, State::Pending | State::Sending)
    {
        if permitted(tx, delivery, at)?.is_some() {
            return Ok(current);
        }
        current = None;
    }
    let batch = match task["dot_bell_batch_id"].as_str() {
        Some(event_id) => load(tx, event_id)?
            .filter(|delivery| delivery.sub_id == sub.id && delivery.generation == sub.generation),
        None => None,
    };
    Ok(batch.or(current))
}

fn queued_here(task: &Value, sub: &Subscription) -> bool {
    task["slot_id"] == sub.principal_id
        && task["queue"] == sub.queue
        && task["provider"] == "dot"
        && crate::phase(task) == "queued"
}

fn live_queue_subscription(
    tx: &Tx<'_>,
    bell: &QueueBell,
    stamp: u64,
) -> Result<Option<Subscription>> {
    Ok(read_subscription(tx, &bell.sub_id)?.filter(|sub| bell.belongs_to(sub) && sub.live(stamp)))
}

fn find_unnotified_queued(
    tx: &Tx<'_>,
    sub: &Subscription,
    stamp: u64,
) -> Result<(Option<Value>, usize)> {
    let mut earliest = None::<Value>;
    let mut count = 0;
    for task in tx.active_tasks()? {
        if !queued_here(&task, sub)
            || task["defer_notify"] == true
            || task["available_at"].as_u64().unwrap_or_default() > stamp
        {
            continue;
        }
        let Some(task_id) = task["task_id"].as_str().filter(|id| ident(id)) else {
            continue;
        };
        let Some(revision) = task["revision"].as_u64() else {
            continue;
        };
        let receipt = format!(
            "event_once:{}:{}:{task_id}:{revision}",
            sub.id, sub.generation
        );
        if tx.get(&receipt)?.is_some() {
            continue;
        }
        count += 1;
        if earliest.as_ref().is_none_or(|current| {
            task["cursor"].as_u64().unwrap_or(u64::MAX)
                < current["cursor"].as_u64().unwrap_or(u64::MAX)
        }) {
            earliest = Some(task);
        }
    }
    Ok((earliest, count))
}

fn recover_followup(tx: &mut Tx<'_>, delivery: &Delivery, stamp: u64) -> Result<()> {
    if !is_queued_dot_bell(delivery) {
        return Ok(());
    }
    if let Some(mut bell) = load_queue_bell(tx, &delivery.sub_id)?
        .filter(|bell| bell.represents(delivery) && !bell.needs_followup)
        && let Some(sub) = live_queue_subscription(tx, &bell, stamp)?
        && sub.authorized(tx)?
        && find_unnotified_queued(tx, &sub, stamp)?.0.is_some()
    {
        bell.needs_followup = true;
        save_queue_bell(tx, &bell)?;
    }
    Ok(())
}

enum Followup {
    Wait,
    Drop,
    Ready(Subscription, Option<Delivery>),
}

fn delivery_grace(bell: &QueueBell, delivery: Option<&Delivery>) -> Option<(Option<u64>, u64)> {
    match delivery {
        Some(delivery) if delivery.state == State::Delivered => {
            let sent_at = delivery.delivered_at.or(bell.delivered_at);
            Some((sent_at, sent_at.unwrap_or(delivery.due_at)))
        }
        None => bell.delivered_at.map(|sent_at| (Some(sent_at), sent_at)),
        _ => None,
    }
}

fn polled_after(last_poll_at: Option<u64>, sent_at: Option<u64>) -> bool {
    last_poll_at
        .zip(sent_at)
        .is_some_and(|(poll, sent)| poll > sent)
}

fn followup(
    tx: &Tx<'_>,
    bell: &QueueBell,
    last_poll_at: Option<u64>,
    stamp: u64,
) -> Result<Followup> {
    if !bell.needs_followup {
        return Ok(Followup::Wait);
    }
    let Some(sub) = live_queue_subscription(tx, bell, stamp)? else {
        return Ok(Followup::Drop);
    };
    if !sub.authorized(tx)? {
        return Ok(Followup::Wait);
    }
    let delivery = representative(tx, bell)?;
    if let Some(delivery) = delivery.as_ref()
        && matches!(delivery.state, State::Pending | State::Sending)
        && permitted(tx, delivery, stamp)?.is_some()
    {
        return Ok(Followup::Wait);
    }
    if let Some((sent_at, grace_start)) = delivery_grace(bell, delivery.as_ref()) {
        if stamp.saturating_sub(grace_start) < COALESCE_GRACE_MS {
            return Ok(Followup::Wait);
        }
        let task_id = delivery
            .as_ref()
            .map(|delivery| delivery.task_id.as_str())
            .or(bell.inflight_task_id.as_deref());
        if !polled_after(last_poll_at, sent_at)
            && let Some(task_id) = task_id
            && tx
                .get(&format!("task:{task_id}"))?
                .is_some_and(|task| queued_here(&task, &sub))
        {
            return Ok(Followup::Wait);
        }
    }
    Ok(Followup::Ready(sub, delivery))
}

pub(crate) fn has_followup_due(tx: &Tx<'_>, stamp: u64) -> Result<bool> {
    let polls = tx.dot_polls.snapshot_all();
    for (_, value) in tx.scan(QUEUE_BELL_PREFIX)? {
        let Ok(bell) = serde_json::from_value::<QueueBell>(value) else {
            continue;
        };
        let last_poll_at = polls
            .get(&bell.principal_id)
            .and_then(|poll| poll.last_poll_at);
        if matches!(
            followup(tx, &bell, last_poll_at, stamp)?,
            Followup::Ready(..)
        ) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn pump_queue_followup(tx: &mut Tx<'_>, stamp: u64) -> Result<()> {
    let polls = tx.dot_polls.snapshot_all();
    let rows = tx.scan(QUEUE_BELL_PREFIX)?;
    for (_, value) in rows {
        let Ok(mut bell) = serde_json::from_value::<QueueBell>(value) else {
            continue;
        };
        let last_poll_at = polls
            .get(&bell.principal_id)
            .and_then(|poll| poll.last_poll_at);
        let (sub, delivery) = match followup(tx, &bell, last_poll_at, stamp)? {
            Followup::Wait => continue,
            Followup::Drop => {
                bell.needs_followup = false;
                save_queue_bell(tx, &bell)?;
                continue;
            }
            Followup::Ready(sub, delivery) => (sub, delivery),
        };
        if let Some(mut delivery) = delivery {
            supersede(tx, &mut delivery)?;
        }
        let (earliest, remaining_count) = find_unnotified_queued(tx, &sub, stamp)?;
        bell.needs_followup = remaining_count > 1;
        bell.inflight_event_id = None;
        bell.inflight_task_id = None;
        bell.delivered_at = None;
        save_queue_bell(tx, &bell)?;
        if let Some(task) = earliest {
            enqueue_to(tx, &task, "task.available", Some(&sub.id), stamp)?;
        }
    }
    Ok(())
}

pub(super) fn backfill(tx: &mut Tx<'_>, sub: &Subscription, stamp: u64) -> Result<()> {
    if sub.kind != EventKind::Available || sub.provider != "dot" {
        return Ok(());
    }
    for task in tx.active_tasks()? {
        if queued_here(&task, sub)
            && task["defer_notify"] != true
            && task["available_at"].as_u64().unwrap_or_default() <= stamp
        {
            enqueue_to(tx, &task, "task.available", Some(&sub.id), stamp)?;
        }
    }
    Ok(())
}

fn enqueue_to(
    tx: &mut Tx<'_>,
    task: &Value,
    name: &str,
    only: Option<&str>,
    stamp: u64,
) -> Result<()> {
    let kind = EventKind::parse(name)?;
    let Some(principal_id) = task["slot_id"].as_str().filter(|id| ident(id)) else {
        return Ok(());
    };
    let Some(provider) = task["provider"].as_str() else {
        return Ok(());
    };
    let Some(queue) = task["queue"].as_str().filter(|queue| ident(queue)) else {
        return Ok(());
    };
    let prefix = route_prefix(principal_id, kind);
    let targets = tx.scan(&prefix)?;
    if targets.is_empty() || !account_allows(tx, principal_id, provider, queue, kind)? {
        return Ok(());
    }
    let task_id = crate::text(task, "task_id")?;
    let status = crate::text(task, "status")?;
    ensure!(ident(task_id), "EVENT_TASK_ID");
    let revision = task["revision"]
        .as_u64()
        .ok_or_else(|| anyhow!("EVENT_TASK_REVISION"))?;
    let event_time = timestamp(stamp)?;
    let is_queued_dot = provider == "dot" && kind == EventKind::Available && status == "queued";
    let polls = if is_queued_dot {
        Some(tx.dot_polls.snapshot_all())
    } else {
        None
    };
    for (key, _) in targets {
        let Some(sub_id) = key.strip_prefix(&prefix) else {
            continue;
        };
        if only.is_some_and(|wanted| wanted != sub_id) {
            continue;
        }
        let Some(sub) = read_subscription(tx, sub_id)?.filter(|sub| {
            sub.tenant == TENANT
                && sub.id == sub_id
                && sub.principal_id == principal_id
                && sub.provider == provider
                && sub.queue == queue
                && sub.kind == kind
        }) else {
            continue;
        };
        if !sub.live(stamp) {
            audit_event(
                stamp,
                AuditTarget::Slot(principal_id),
                "subscription_expired",
            );
            continue;
        }
        let receipt = format!(
            "event_once:{}:{}:{task_id}:{revision}",
            sub.id, sub.generation
        );
        if tx.get(&receipt)?.is_some() {
            continue;
        }
        let mut queue_bell_state = None;
        if is_queued_dot {
            let mut qb = load_queue_bell(tx, &sub.id)?
                .filter(|existing| existing.belongs_to(&sub))
                .unwrap_or_else(|| QueueBell {
                    sub_id: sub.id.clone(),
                    principal_id: principal_id.to_owned(),
                    queue: queue.to_owned(),
                    generation: sub.generation.clone(),
                    ..Default::default()
                });
            qb.eligible_version = qb.eligible_version.saturating_add(1);
            let mut existing = representative(tx, &qb)?;
            let coalesced = if let Some(delivery) = existing.as_mut()
                && matches!(delivery.state, State::Pending | State::Sending)
            {
                if permitted(tx, delivery, stamp)?.is_some() {
                    true
                } else {
                    supersede(tx, delivery)?;
                    false
                }
            } else if let Some((sent_at, grace_start)) = delivery_grace(&qb, existing.as_ref()) {
                let last_poll_at = polls
                    .as_ref()
                    .and_then(|map| map.get(principal_id))
                    .and_then(|poll| poll.last_poll_at);
                !polled_after(last_poll_at, sent_at)
                    && stamp.saturating_sub(grace_start) < COALESCE_GRACE_MS
            } else {
                false
            };
            if coalesced {
                qb.needs_followup = true;
                save_queue_bell(tx, &qb)?;
                tx.dot_diag.record(
                    principal_id,
                    "bell_coalesced",
                    Some(task_id),
                    qb.inflight_event_id.as_deref(),
                    stamp,
                );
                continue;
            }
            queue_bell_state = Some(qb);
        }
        let id = uid("evt_");
        tx.put(&receipt, &serde_json::json!(id))?;
        let body = serde_json::to_string(&Event {
            cursor: None,
            data: Payload {
                queue,
                revision,
                status,
                task_id,
            },
            event_id: &id,
            name,
            timestamp: &event_time,
        })?;
        save(
            tx,
            &Delivery {
                id: id.clone(),
                sub_id: sub.id.clone(),
                generation: sub.generation.clone(),
                task_id: task_id.into(),
                body,
                state: State::Pending,
                attempts: 0,
                delivered_at: None,
                due_at: stamp,
                lock_until: 0,
                last_reason: None,
            },
            None,
        )?;
        if let Some(mut qb) = queue_bell_state {
            qb.inflight_event_id = Some(id);
            qb.inflight_task_id = Some(task_id.to_owned());
            qb.sent_version = qb.eligible_version;
            qb.delivered_at = None;
            save_queue_bell(tx, &qb)?;
            tx.dot_diag
                .record(principal_id, "bell_enqueued", Some(task_id), None, stamp);
        }
    }
    Ok(())
}

fn current_bell(delivery: &Delivery, task: &Value, stamp: u64) -> bool {
    let Ok(event) = serde_json::from_str::<Value>(&delivery.body) else {
        return false;
    };
    match event["data"]["status"].as_str() {
        Some("queued") => {
            crate::phase(task) == "queued"
                && task["defer_notify"] != true
                && task["available_at"].as_u64().unwrap_or_default() <= stamp
                && event["data"]["revision"] == task["revision"]
        }
        Some("running") => crate::phase(task) == "claimed_by_model",
        _ => false,
    }
}

fn permitted(
    tx: &Tx<'_>,
    delivery: &Delivery,
    stamp: u64,
) -> Result<Option<(Subscription, Value)>> {
    if delivery.last_reason.as_deref() == Some(SUPERSEDED) {
        return Ok(None);
    }
    let Some(sub) = read_subscription(tx, &delivery.sub_id)?.filter(|sub| {
        sub.tenant == TENANT
            && sub.id == delivery.sub_id
            && sub.generation == delivery.generation
            && sub.live(stamp)
    }) else {
        return Ok(None);
    };
    if !sub.authorized(tx)? {
        return Ok(None);
    }
    let Some(task) = tx.get(&format!("task:{}", delivery.task_id))? else {
        return Ok(None);
    };
    let owned = task["slot_id"] == sub.principal_id
        && task["provider"] == sub.provider
        && task["queue"] == sub.queue;
    if !owned
        || (sub.kind == EventKind::Available
            && sub.provider == "dot"
            && !current_bell(delivery, &task, stamp))
    {
        return Ok(None);
    }
    Ok(Some((sub, task)))
}

fn reserve(
    tx: &mut Tx<'_>,
    config: &Value,
    id: &str,
    at: u64,
    stamp: u64,
) -> Result<Option<(Delivery, String)>> {
    let Some(mut delivery) = load(tx, id)? else {
        tx.del(&due_key(at, id))?;
        return Ok(None);
    };
    if delivery.next_action() != Some(at) {
        tx.del(&due_key(at, id))?;
        return Ok(None);
    }
    if at > stamp {
        return Ok(None);
    }
    let sub = if delivery.attempts < MAX_ATTEMPTS {
        permitted(tx, &delivery, stamp)?
    } else {
        None
    };
    let Some((sub, _)) = sub else {
        delivery.state = State::Dead;
        delivery.lock_until = 0;
        delivery.last_reason = Some(if delivery.last_reason.as_deref() == Some(SUPERSEDED) {
            SUPERSEDED.into()
        } else if delivery.attempts >= MAX_ATTEMPTS {
            "attempts_exhausted".into()
        } else {
            "authorization_changed".into()
        });
        save(tx, &delivery, Some(at))?;
        recover_followup(tx, &delivery, stamp)?;
        audit_dead_delivery(
            tx,
            stamp,
            &delivery.sub_id,
            None,
            delivery.last_reason.as_deref(),
        );
        return Ok(None);
    };
    if sub.provider == "dot" && delivery.attempts == 0 {
        let priority = if is_queued_dot_bell(&delivery) {
            budget::Priority::Queued
        } else {
            budget::Priority::Critical
        };
        if let budget::Decision::DeferredUntil(next_at) =
            budget::check_and_reserve(tx, config, &sub.principal_id, priority, stamp)?
        {
            delivery.state = State::Pending;
            delivery.due_at = next_at;
            delivery.lock_until = 0;
            delivery.last_reason = Some("local_budget_deferred".into());
            save(tx, &delivery, Some(at))?;
            tx.dot_diag.record(
                &sub.principal_id,
                "bell_budget_deferred",
                Some(&delivery.task_id),
                Some(&format!("until={next_at}")),
                stamp,
            );
            return Ok(None);
        }
    }
    delivery.state = State::Sending;
    delivery.attempts += 1;
    delivery.lock_until = stamp.saturating_add(LOCK_MS);
    delivery.last_reason = None;
    save(tx, &delivery, Some(at))?;
    Ok(Some((delivery, sub.url)))
}

fn same_attempt(current: &Delivery, reserved: &Delivery) -> bool {
    current.state == State::Sending
        && current.attempts == reserved.attempts
        && current.lock_until == reserved.lock_until
        && current.generation == reserved.generation
}

fn prepare(app: &App, reserved: &Delivery, url: &str) -> Result<Option<(HeaderMap, Vec<u8>)>> {
    app.read(|tx| {
        let stamp = now();
        let Some(current) = load(tx, &reserved.id)?
            .filter(|current| same_attempt(current, reserved) && current.lock_until > stamp)
        else {
            return Ok(None);
        };
        let Some((sub, task)) = permitted(tx, &current, stamp)? else {
            return Ok(None);
        };
        if sub.url != url
            || (sub.kind == EventKind::Available
                && crate::lifecycle::claim_deadline(app, &task).is_some_and(|end| stamp >= end))
        {
            return Ok(None);
        }
        let current = opened_key(app, &sub.sealed_key)?;
        let previous = sub
            .previous_key
            .filter(|previous| stamp < previous.until)
            .map(|previous| opened_key(app, &previous.sealed))
            .transpose()?;
        let body = reserved.body.as_bytes().to_vec();
        let headers = signature_headers(
            current.as_slice(),
            previous.as_ref().map(|previous| previous.as_slice()),
            &sub.id,
            &reserved.id,
            stamp,
            &body,
        )?;
        Ok(Some((headers, body)))
    })
}

enum Attempt {
    Http(u16),
    Network(network::CallbackError),
    Cancelled,
}

fn record_queue_delivery(
    tx: &mut Tx<'_>,
    delivery: &Delivery,
    sub: &Subscription,
    stamp: u64,
) -> Result<()> {
    if sub.kind != EventKind::Available
        || !sub.live(stamp)
        || !sub.authorized(tx)?
        || !is_queued_dot_bell(delivery)
    {
        return Ok(());
    }
    if let Some(mut bell) = load_queue_bell(tx, &delivery.sub_id)? {
        if !bell.belongs_to(sub) || !bell.represents(delivery) {
            return Ok(());
        }
        bell.delivered_at = Some(stamp);
        bell.needs_followup |= bell.eligible_version > bell.sent_version;
        save_queue_bell(tx, &bell)?;
    }
    if !tx
        .get(&format!("task:{}", delivery.task_id))?
        .is_some_and(|task| queued_here(&task, sub) && current_bell(delivery, &task, stamp))
    {
        return Ok(());
    }
    for mut task in tx.active_tasks()? {
        if queued_here(&task, sub)
            && task["defer_notify"] != true
            && task["available_at"].as_u64().unwrap_or_default() <= stamp
            && !tx.file_busy(&task)
        {
            let slot_start = crate::lifecycle::doorbell::slot_start(&task).unwrap_or_default();
            let previous = task["dot_bell_sent_at"].as_u64().unwrap_or(0);
            if (previous < slot_start || previous == 0)
                && let Some(task_id) = task["id"].as_str().map(str::to_owned)
            {
                task["dot_bell_sent_at"] = json!(stamp);
                task["dot_bell_batch_id"] = json!(delivery.id);
                tx.put(&format!("task:{task_id}"), &task)?;
            }
        }
    }
    Ok(())
}

fn settle(tx: &mut Tx<'_>, reserved: &Delivery, attempt: Attempt, stamp: u64) -> Result<()> {
    let Some(mut delivery) =
        load(tx, &reserved.id)?.filter(|current| same_attempt(current, reserved))
    else {
        return Ok(());
    };
    let last_action = delivery.next_action();
    let superseded = delivery.last_reason.as_deref() == Some(SUPERSEDED);
    delivery.lock_until = 0;
    let sub_meta = read_subscription(tx, &delivery.sub_id)?.filter(|sub| {
        sub.tenant == TENANT && sub.id == delivery.sub_id && sub.generation == delivery.generation
    });
    let mut deactivated_principal = None::<String>;
    let is_rate_limited = matches!(attempt, Attempt::Http(429));
    let (reason, retry) = match attempt {
        Attempt::Http(200..=299) => (None, false),
        Attempt::Http(410) => {
            if let Some(mut sub) = read_subscription(tx, &delivery.sub_id)?.filter(|sub| {
                sub.active
                    && sub.tenant == TENANT
                    && sub.id == delivery.sub_id
                    && sub.generation == delivery.generation
            }) {
                deactivate(tx, &mut sub)?;
                deactivated_principal = Some(sub.principal_id);
            }
            (Some("http_410".into()), false)
        }
        Attempt::Http(status) => (
            Some(format!("http_{status}")),
            matches!(status, 408 | 429) || status >= 500,
        ),
        Attempt::Network(error) => (Some(error.reason().into()), error.retryable()),
        Attempt::Cancelled => (Some("authorization_changed".into()), false),
    };
    delivery.state = if reason.is_none() {
        delivery.delivered_at = Some(stamp);
        State::Delivered
    } else if retry
        && delivery.attempts < MAX_ATTEMPTS
        && permitted(tx, &delivery, stamp)?.is_some()
    {
        let delay = if is_rate_limited {
            (60_u64 << delivery.attempts.saturating_sub(1).min(4)).min(600) * 1000
        } else {
            (1_u64 << delivery.attempts).min(300) * 1000
        };
        let jitter = rand::thread_rng().gen_range(0..=1000_u64);
        delivery.due_at = stamp.saturating_add(delay).saturating_add(jitter);
        State::Pending
    } else {
        State::Dead
    };
    delivery.last_reason = reason;
    save(tx, &delivery, last_action)?;
    if delivery.state == State::Delivered
        && let Some(sub) = sub_meta.as_ref().filter(|s| s.provider == "dot")
    {
        tx.dot_diag.record(
            &sub.principal_id,
            "bell_sent_2xx",
            Some(&delivery.task_id),
            Some(&delivery.id),
            stamp,
        );
        if !superseded {
            record_queue_delivery(tx, &delivery, sub, stamp)?;
        }
    }
    if let Some(principal_id) = deactivated_principal.as_deref() {
        audit_event(
            stamp,
            AuditTarget::Slot(principal_id),
            "deactivated_http_410",
        );
        tx.dot_diag.record(
            principal_id,
            "sub_410",
            Some(&delivery.task_id),
            Some(&delivery.sub_id),
            stamp,
        );
    }
    if delivery.state == State::Dead {
        if !superseded {
            recover_followup(tx, &delivery, stamp)?;
        }
        if let Some(sub) = sub_meta.as_ref().filter(|s| s.provider == "dot") {
            tx.dot_diag.record(
                &sub.principal_id,
                "bell_failed",
                Some(&delivery.task_id),
                delivery.last_reason.as_deref(),
                stamp,
            );
        }
        audit_dead_delivery(
            tx,
            stamp,
            &delivery.sub_id,
            deactivated_principal.as_deref(),
            delivery.last_reason.as_deref(),
        );
    }
    Ok(())
}

struct Lane {
    subscription: String,
    ready: Vec<(u64, String)>,
}

fn select_due(app: &App, stamp: u64) -> Result<Vec<Lane>> {
    let (page, lanes, stale) = app.read(|tx| {
        let page = DuePage::read(tx, DUE_PREFIX, stamp, PAGE_SIZE)?;
        let mut lanes = Vec::<Lane>::new();
        let mut stale = Vec::new();
        for (key, _) in &page.rows {
            let Some((time, id)) = key
                .strip_prefix(DUE_PREFIX)
                .and_then(|key| key.split_once(':'))
            else {
                continue;
            };
            let Ok(at) = time.parse::<u64>() else {
                continue;
            };
            let raw = tx.get(&delivery_key(id))?;
            let Ok(delivery) = raw.map(serde_json::from_value::<Delivery>).transpose() else {
                continue;
            };
            let Some(delivery) = delivery.filter(|delivery| delivery.next_action() == Some(at))
            else {
                stale.push((at, id.to_owned()));
                continue;
            };
            if let Some(lane) = lanes
                .iter_mut()
                .find(|lane| lane.subscription == delivery.sub_id)
            {
                if lane.ready.len() < MAX_PER_SUBSCRIPTION {
                    lane.ready.push((at, id.to_owned()));
                }
            } else if lanes.len() < MAX_LANES {
                lanes.push(Lane {
                    subscription: delivery.sub_id,
                    ready: vec![(at, id.to_owned())],
                });
            }
        }
        Ok((page, lanes, stale))
    })?;
    if page.moved() || !stale.is_empty() {
        app.write(|tx| {
            page.advance(tx)?;
            for (at, id) in stale {
                if load(tx, &id)?.is_none_or(|delivery| delivery.next_action() != Some(at)) {
                    tx.del(&due_key(at, &id))?;
                }
            }
            Ok(())
        })?;
    }
    Ok(lanes)
}

async fn send_delivery(app: App, reserved: Delivery, raw_url: String) -> (Delivery, Attempt) {
    let wire_result = match network::callback_url(&raw_url) {
        Ok(url) => network::deliver(&app, url, || prepare(&app, &reserved, &raw_url)).await,
        Err(error) => Err(error),
    };
    let attempt = match wire_result {
        Ok(Some(reply)) => Attempt::Http(reply.status.as_u16()),
        Ok(None) => Attempt::Cancelled,
        Err(error) => Attempt::Network(error),
    };
    (reserved, attempt)
}

async fn deliver_lanes<SendAttempt, AttemptFuture>(
    app: &App,
    lanes: Vec<Lane>,
    send: SendAttempt,
) -> Result<()>
where
    SendAttempt: Fn(App, Delivery, String) -> AttemptFuture + Clone + Send + 'static,
    AttemptFuture: std::future::Future<Output = (Delivery, Attempt)> + Send + 'static,
{
    let mut jobs = JoinSet::new();
    for lane in lanes {
        let app = app.clone();
        let send = send.clone();
        jobs.spawn(async move {
            for (at, id) in lane.ready {
                let writer = app.clone();
                let Some((reserved, raw_url)) = spawn_blocking(move || {
                    let config = writer.config.clone();
                    writer.write(|tx| reserve(tx, &config, &id, at, now()))
                })
                .await
                .context("EVENT_RESERVE_WORKER_FAILED")??
                else {
                    continue;
                };
                let (reserved, attempt) = send(app.clone(), reserved, raw_url).await;
                let writer = app.clone();
                spawn_blocking(move || writer.write(|tx| settle(tx, &reserved, attempt, now())))
                    .await
                    .context("EVENT_SETTLE_WORKER_FAILED")??;
            }
            Ok::<_, anyhow::Error>(())
        });
    }
    let mut result = Ok(());
    while let Some(job) = jobs.join_next().await {
        let outcome = job
            .context("EVENT_DELIVERY_WORKER_FAILED")
            .and_then(|job| job);
        if result.is_ok() {
            result = outcome;
        }
    }
    result
}

pub async fn pump(app: &App) -> Result<()> {
    let reader = app.clone();
    let lanes = spawn_blocking(move || select_due(&reader, now()))
        .await
        .context("EVENT_SCAN_WORKER_FAILED")??;
    deliver_lanes(app, lanes, send_delivery).await
}

#[cfg(test)]
pub(crate) fn deliver_due_for_test(app: &App, at: u64, code: u16) -> Result<usize> {
    let config = app.config.clone();
    app.write(|tx| {
        let mut sent = 0;
        for (_, value) in tx.scan("event_outbox:")? {
            let row = serde_json::from_value::<Delivery>(value)?;
            if row.state == State::Pending
                && row.due_at <= at
                && let Some((reserved, _)) = reserve(tx, &config, &row.id, row.due_at, at)?
            {
                settle(tx, &reserved, Attempt::Http(code), at)?;
                sent += 1;
            }
        }
        Ok(sent)
    })
}

#[cfg(test)]
pub(super) fn deliver_http_410_for_test(app: &App) -> Result<()> {
    delayed_http_410_for_test(app)?()
}

#[cfg(test)]
pub(super) fn delayed_http_410_for_test(app: &App) -> Result<impl FnOnce() -> Result<()> + '_> {
    let pending = app.read(|tx| {
        tx.scan("event_outbox:")?
            .into_iter()
            .map(|(_, row)| serde_json::from_value::<Delivery>(row).map_err(Into::into))
            .collect::<Result<Vec<_>>>()
    })?;
    let first = pending
        .into_iter()
        .find(|row| row.state == State::Pending)
        .ok_or_else(|| anyhow!("NO_PENDING_DELIVERY"))?;
    let stamp = now().max(first.due_at);
    let config = app.config.clone();
    let (reserved, _) = app
        .write(|tx| reserve(tx, &config, &first.id, first.due_at, stamp))?
        .ok_or_else(|| anyhow!("RESERVE_FAILED"))?;
    Ok(move || app.write(|tx| settle(tx, &reserved, Attempt::Http(410), stamp)))
}

#[cfg(test)]
mod followup_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{
        KEY_WINDOW_MS, PreviousKey, rpc, save_subscription, subscribe,
        tests::{CALLBACK, QUEUE, account, echo, params},
    };
    use serde_json::json;

    fn task(id: &str, slot: &str, revision: u64) -> Value {
        json!({
            "id": id,
            "slot_id": slot,
            "provider": "dot",
            "queue": QUEUE,
            "revision": revision,
            "internal_phase": "queued",
            "message_seq": 0,
            "prompt": "not-in-doorbell",
            "instructions": "not-in-doorbell",
            "lease_token": "synthetic"
        })
    }

    fn records(app: &App) -> Result<Vec<Delivery>> {
        app.read(|tx| {
            tx.scan("event_outbox:")?
                .into_iter()
                .map(|(_, row)| serde_json::from_value(row).map_err(Into::into))
                .collect()
        })
    }

    #[test]
    fn bounded_pages_rotate_past_a_dense_subscription_and_never_take_future_rows() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let stamp = 1_000;
        app.write(|tx| {
            for ordinal in 0..(PAGE_SIZE + 300) {
                let (subscription, due_at) = match ordinal {
                    ordinal if ordinal < PAGE_SIZE + 1 => ("busy", 10 + ordinal as u64),
                    ordinal if ordinal == PAGE_SIZE + 1 => ("healthy", 500),
                    ordinal => ("future", stamp + 1 + ordinal as u64),
                };
                save(
                    tx,
                    &Delivery {
                        id: format!("evt_{ordinal:04}"),
                        sub_id: subscription.into(),
                        generation: "test-generation".into(),
                        task_id: "test_task".into(),
                        body: String::new(),
                        state: State::Pending,
                        attempts: 0,
                        delivered_at: None,
                        due_at,
                        lock_until: 0,
                        last_reason: None,
                    },
                    None,
                )?;
            }
            Ok(())
        })?;
        let first = select_due(&app, stamp)?;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].subscription, "busy");
        assert_eq!(first[0].ready.len(), MAX_PER_SUBSCRIPTION);
        let second = select_due(&app, stamp)?;
        assert_eq!(second.len(), 2);
        assert_eq!(second[0].subscription, "busy");
        assert_eq!(second[1].subscription, "healthy");
        assert_eq!(
            second[1].ready,
            vec![(500, format!("evt_{:04}", PAGE_SIZE + 1))]
        );
        assert_eq!(select_due(&app, stamp)?[0].ready, first[0].ready);
        Ok(())
    }

    #[tokio::test]
    async fn blocked_callback_does_not_hold_another_subscription() -> Result<()> {
        use std::{sync::Arc, time::Duration};
        use tokio::{sync::Notify, time::timeout};

        let (_directory, app) = crate::test_app()?;
        let slow = account(&app, "dot-a")?;
        let fast = account(&app, "dot-b")?;
        subscribe(&app, &slow, &params(17), echo).await?;
        subscribe(&app, &fast, &params(34), echo).await?;
        app.write(|tx| {
            tx.put(
                &delivery_key("evt_incompatible"),
                &json!({"state":"unrecognized"}),
            )?;
            tx.put(&due_key(1, "evt_incompatible"), &Value::Null)?;
            tx.save_task(&task("slow_one", "dot-a", 1))?;
            tx.save_task(&task("slow_two", "dot-a", 1))?;
            tx.save_task(&task("fast_one", "dot-b", 1))
        })?;
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let fast_wire = Arc::new(Notify::new());
        let lanes = select_due(&app, now())?;
        let sender = {
            let started = started.clone();
            let release = release.clone();
            let fast_wire = fast_wire.clone();
            move |app: App, delivery: Delivery, url: String| {
                let started = started.clone();
                let release = release.clone();
                let fast_wire = fast_wire.clone();
                async move {
                    assert!(prepare(&app, &delivery, &url).unwrap().is_some());
                    let status = if delivery.task_id.starts_with("slow_") {
                        started.notify_one();
                        release.notified().await;
                        410
                    } else {
                        fast_wire.notify_one();
                        200
                    };
                    (delivery, Attempt::Http(status))
                }
            }
        };
        let delivery_app = app.clone();
        let mut work =
            tokio::spawn(async move { deliver_lanes(&delivery_app, lanes, sender).await });
        let observation = timeout(Duration::from_secs(5), async {
            started.notified().await;
            fast_wire.notified().await;
            loop {
                if app.read(|tx| {
                    for (key, _) in tx.page("event_outbox:", "event_outbox:", 10)? {
                        if key == delivery_key("evt_incompatible") {
                            continue;
                        }
                        if let Some(id) = key.strip_prefix("event_outbox:")
                            && load(tx, id)?.is_some_and(|row| {
                                row.task_id == "fast_one" && row.state == State::Delivered
                            })
                        {
                            return Ok(true);
                        }
                    }
                    Ok(false)
                })? {
                    break Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        release.notify_one();
        match timeout(Duration::from_secs(5), &mut work).await {
            Ok(result) => result.context("EVENT_TEST_WORKER_FAILED")??,
            Err(_) => {
                work.abort();
                let _ = work.await;
                anyhow::bail!("EVENT_TEST_WORKER_TIMEOUT");
            }
        }
        observation.context("HEALTHY_SUBSCRIPTION_WAS_BLOCKED")??;
        assert_eq!(
            app.read(|tx| tx.require(&delivery_key("evt_incompatible")))?,
            json!({"state":"unrecognized"})
        );
        app.write(|tx| tx.del(&delivery_key("evt_incompatible")))?;
        let rows = records(&app)?;
        assert_eq!(
            rows.iter()
                .filter(|row| row.state == State::Delivered)
                .count(),
            1
        );
        assert!(
            rows.iter()
                .any(|row| row.task_id == "fast_one" && row.state == State::Delivered)
        );
        // V2.2.20: slow_one & slow_two share one subscription queue, so they coalesce into a single bell
        assert_eq!(
            rows.iter()
                .filter(|row| row.task_id.starts_with("slow_"))
                .count(),
            1
        );
        assert!(
            rows.iter()
                .filter(|row| row.task_id.starts_with("slow_"))
                .all(|row| row.state == State::Dead)
        );
        Ok(())
    }

    #[tokio::test]
    async fn queued_reminders_survive_reopen_and_coalesce_missed_tiers() -> Result<()> {
        let (directory, app) = crate::test_app()?;
        let worker = account(&app, "dot-a")?;
        subscribe(&app, &worker, &params(17), echo).await?;
        let mut normal = task("normal", "dot-a", 1);
        normal["created_at"] = json!(now() - 95_000);
        let mut missed = task("missed", "dot-a", 1);
        missed["created_at"] = json!(now() - 245_000);
        app.write(|tx| {
            tx.save_task(&normal)?;
            tx.save_task(&missed)
        })?;
        crate::lifecycle::maintain(&app)?;
        let config = app.config.as_ref().clone();
        drop(app);
        let app = App::open(directory.path(), config)?;
        crate::lifecycle::maintain(&app)?;
        // V2.2.20: queue-level single pending bell coalesces normal & missed into 1 bell and disables 90s/240s reminders
        assert_eq!(records(&app)?.len(), 1);
        app.write(|tx| {
            let mut pending = tx.require("task:normal")?;
            pending["created_at"] = json!(now() - 245_000);
            tx.save_task(&pending)
        })?;
        crate::lifecycle::maintain(&app)?;
        crate::lifecycle::maintain(&app)?;
        let rows = records(&app)?;
        assert_eq!(rows.len(), 1);
        let body: Value = serde_json::from_str(&rows[0].body)?;
        assert_eq!(body["name"], "task.available");
        assert_eq!(body["data"]["status"], "queued");
        assert!(!rows[0].body.contains("not-in-doorbell"));
        Ok(())
    }

    #[tokio::test]
    async fn expired_queue_bell_stops_even_before_maintenance_sweeps() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let worker = account(&app, "dot-a")?;
        subscribe(&app, &worker, &params(17), echo).await?;
        let mut overdue = task("overdue", "dot-a", 1);
        overdue["created_at"] = json!(now() - 86_401_000);
        app.write(|tx| tx.save_task(&overdue))?;
        let pending = records(&app)?.pop().unwrap();
        let (reserved, url) = app
            .write(|tx| reserve(tx, &app.config, &pending.id, pending.due_at, now()))?
            .unwrap();
        assert!(prepare(&app, &reserved, &url)?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn queued_bell_must_still_be_current_at_reservation_and_send() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let worker = account(&app, "dot-a")?;
        subscribe(&app, &worker, &params(17), echo).await?;
        app.write(|tx| tx.save_task(&task("pending", "dot-a", 1)))?;
        let initial = records(&app)?.pop().unwrap();
        app.write(|tx| {
            let mut reminder = tx.require("task:pending")?;
            reminder["revision"] = json!(2);
            enqueue(tx, &reminder, "task.available")?;
            enqueue(tx, &reminder, "task.available")?;
            tx.save_task(&reminder)
        })?;
        // V2.2.20: while initial bell is still Pending, same-queue enqueue coalesces into the existing single bell
        let rows = records(&app)?;
        assert_eq!(rows.len(), 1);
        // Existing initial bell had revision=1 while task moved to revision=2 -> reserve detects stale revision and drops it
        assert!(
            app.write(|tx| reserve(tx, &app.config, &initial.id, initial.due_at, now()))?
                .is_none()
        );
        // Enqueue fresh bell after previous was dropped
        app.write(|tx| {
            let current_task = tx.require("task:pending")?;
            enqueue(tx, &current_task, "task.available")
        })?;
        let rows = records(&app)?;
        let current = rows.iter().find(|row| row.id != initial.id).unwrap();
        let (reserved, url) = app
            .write(|tx| reserve(tx, &app.config, &current.id, current.due_at, now()))?
            .unwrap();
        assert!(prepare(&app, &reserved, &url)?.is_some());
        app.write(|tx| {
            let mut claimed = tx.require("task:pending")?;
            claimed["internal_phase"] = json!("claimed_by_model");
            claimed["revision"] = json!(3);
            tx.save_task(&claimed)
        })?;
        assert!(prepare(&app, &reserved, &url)?.is_none());
        app.write(|tx| settle(tx, &reserved, Attempt::Http(503), now()))?;
        assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn late_subscription_only_notifies_its_own_pending_tasks_once() -> Result<()> {
        let (_dir, app) = crate::test_app()?;
        let account_a = account(&app, "dot-a")?;
        let _account_b = account(&app, "dot-b")?;
        app.write(|tx| {
            tx.save_task(&task("pending_one", "dot-a", 1))?;
            tx.save_task(&task("other_queue_owner", "dot-b", 1))
        })?;
        assert!(records(&app)?.is_empty());
        let request = params(18);
        let response = subscribe(&app, &account_a, &request, echo).await?;
        subscribe(&app, &account_a, &request, echo).await?;
        app.write(|tx| {
            let sub = read_subscription(tx, response["id"].as_str().unwrap())?.unwrap();
            backfill(tx, &sub, now())
        })?;
        let records = records(&app)?;
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].task_id, "pending_one");
        Ok(())
    }

    #[tokio::test]
    async fn shared_queue_delivers_only_to_selected_account_and_unsubscribe_is_exact() -> Result<()>
    {
        let (_directory, app) = crate::test_app()?;
        let first = account(&app, "dot-a")?;
        let second = account(&app, "dot-b")?;
        let request = params(17);
        let first_subscription = subscribe(&app, &first, &request, echo).await?;
        let second_subscription = subscribe(&app, &second, &request, echo).await?;
        let first_id = first_subscription["id"].as_str().unwrap();
        let second_id = second_subscription["id"].as_str().unwrap();
        assert_ne!(first_id, second_id);
        app.write(|tx| tx.save_task(&task("task_one", "dot-a", 1)))?;
        let queued = records(&app)?;
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].sub_id, first_id);
        let body: Value = serde_json::from_str(&queued[0].body)?;
        assert_eq!(body["eventId"], queued[0].id.as_str());
        assert_eq!(
            body["data"],
            json!({
                "queue": QUEUE, "revision": 1, "status": "queued", "task_id": "task_one"
            })
        );
        assert_eq!(body["cursor"], Value::Null);
        assert!(
            queued[0]
                .body
                .starts_with("{\"cursor\":null,\"data\":{\"queue\":")
        );
        assert!(!queued[0].body.contains("not-in-doorbell"));
        let unsub = json!({
            "name": "task.available", "arguments": {"queue": QUEUE},
            "delivery": {"mode": "webhook", "url": CALLBACK},
            "ttlMs": 1000, "cursor": null
        });
        assert_eq!(
            rpc(&app, &first, "events/unsubscribe", &unsub).await?,
            json!({})
        );
        assert!(
            !app.read(|tx| read_subscription(tx, first_id))?
                .unwrap()
                .active
        );
        assert!(
            app.read(|tx| read_subscription(tx, second_id))?
                .unwrap()
                .active
        );
        assert!(
            records(&app)?
                .iter()
                .all(|delivery| delivery.state == State::Dead)
        );
        assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn crash_recovers_after_lock_and_retries_same_event_bytes_with_limit() -> Result<()> {
        let (directory, app) = crate::test_app()?;
        let account = account(&app, "dot-a")?;
        subscribe(&app, &account, &params(17), echo).await?;
        app.write(|tx| tx.save_task(&task("task_one", "dot-a", 1)))?;
        let pending = records(&app)?.pop().unwrap();
        let (first, _) = app
            .write(|tx| reserve(tx, &app.config, &pending.id, pending.due_at, pending.due_at))?
            .unwrap();
        assert_eq!(first.attempts, 1);
        assert_eq!(first.lock_until - pending.due_at, LOCK_MS);
        let config = app.config.as_ref().clone();
        drop(app);
        let app = App::open(directory.path(), config)?;
        assert!(
            app.write(|tx| reserve(tx, &app.config, &first.id, first.lock_until, first.lock_until - 1))?
                .is_none()
        );
        let stamp = first.lock_until;
        let (second, _) = app
            .write(|tx| reserve(tx, &app.config, &first.id, stamp, stamp))?
            .unwrap();
        app.write(|tx| settle(tx, &first, Attempt::Http(200), stamp))?;
        assert!(records(&app)?.pop().unwrap().state == State::Sending);
        assert_eq!(second.attempts, 2);
        assert_eq!(second.body, first.body);
        assert_eq!(second.id, first.id);
        app.write(|tx| settle(tx, &second, Attempt::Http(429), stamp))?;
        let mut retry = records(&app)?.pop().unwrap();
        assert!(retry.state == State::Pending);
        // attempts == 2 -> 429 backoff = (60 << 1) = 120s + 0..=1s jitter
        assert!((stamp + 120_000..=stamp + 121_000).contains(&retry.due_at));
        while retry.state == State::Pending {
            let due_at = retry.due_at;
            let (reserved, _) = app
                .write(|tx| reserve(tx, &app.config, &retry.id, due_at, due_at))?
                .unwrap();
            assert_eq!(reserved.body, pending.body);
            app.write(|tx| {
                settle(
                    tx,
                    &reserved,
                    Attempt::Network(network::CallbackError::Timeout),
                    due_at,
                )
            })?;
            retry = records(&app)?.pop().unwrap();
            assert!(retry.attempts <= MAX_ATTEMPTS);
        }
        assert!(retry.state == State::Dead);
        assert_eq!(retry.attempts, MAX_ATTEMPTS);
        assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn signing_window_and_revocation_are_checked_before_sending() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let principal = account(&app, "dot-a")?;
        subscribe(&app, &principal, &params(17), echo).await?;
        let response = subscribe(&app, &principal, &params(34), echo).await?;
        let id = response["id"].as_str().unwrap();
        app.write(|tx| tx.save_task(&task("task_one", "dot-a", 1)))?;
        let queued = records(&app)?.pop().unwrap();
        let (reserved, url) = app
            .write(|tx| reserve(tx, &app.config, &queued.id, queued.due_at, now()))?
            .unwrap();
        let (headers, body) = prepare(&app, &reserved, &url)?.unwrap();
        let signed = headers["webhook-signature"].to_str()?;
        assert_eq!(signed.split(' ').count(), 2);
        assert_eq!(headers["webhook-id"], reserved.id.as_str());
        assert_eq!(body.as_slice(), reserved.body.as_bytes());
        let sealed = crate::platform::seal(&app, &[17; 32])?;
        app.write(|tx| {
            let mut subscription = read_subscription(tx, id)?.unwrap();
            subscription.previous_key = Some(PreviousKey {
                sealed,
                until: now().saturating_sub(KEY_WINDOW_MS),
            });
            save_subscription(tx, &subscription)
        })?;
        let (headers, _) = prepare(&app, &reserved, &url)?.unwrap();
        assert_eq!(headers["webhook-signature"].to_str()?.split(' ').count(), 1);
        app.write(|tx| {
            let mut account = tx.require("acct:dot-a")?;
            account["enabled"] = json!(false);
            tx.put("acct:dot-a", &account)
        })?;
        assert!(prepare(&app, &reserved, &url)?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn gone_disables_subscription_and_cancels_other_pending_deliveries() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let account = account(&app, "dot-a")?;
        let response = subscribe(&app, &account, &params(17), echo).await?;
        let id = response["id"].as_str().unwrap();
        app.write(|tx| {
            tx.save_task(&task("task_one", "dot-a", 1))?;
            tx.save_task(&task("task_two", "dot-a", 1))?;
            Ok(())
        })?;
        let pending = records(&app)?.pop().unwrap();
        let (reserved, _) = app
            .write(|tx| reserve(tx, &app.config, &pending.id, pending.due_at, now()))?
            .unwrap();
        app.write(|tx| settle(tx, &reserved, Attempt::Http(410), now()))?;
        let subscription = app.read(|tx| read_subscription(tx, id))?.unwrap();
        assert!(!subscription.active);
        assert!(
            records(&app)?
                .iter()
                .all(|delivery| delivery.state == State::Dead)
        );
        assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn dispatch_reassignment_suppresses_prior_accounts_pending_delivery() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let first = account(&app, "dot-a")?;
        let second = account(&app, "dot-b")?;
        subscribe(&app, &first, &params(17), echo).await?;
        let response = subscribe(&app, &second, &params(34), echo).await?;
        app.write(|tx| tx.save_task(&task("task_one", "dot-a", 1)))?;
        let first_bell = records(&app)?.pop().unwrap();
        app.write(|tx| tx.save_task(&task("task_one", "dot-b", 2)))?;
        assert!(
            app.write(|tx| reserve(tx, &app.config, &first_bell.id, first_bell.due_at, now()))?
                .is_none()
        );
        let records = records(&app)?;
        assert_eq!(records.len(), 2);
        let queued = records
            .iter()
            .find(|delivery| delivery.state == State::Pending)
            .unwrap();
        assert_eq!(queued.sub_id, response["id"].as_str().unwrap());
        let (reserved, _) = app
            .write(|tx| reserve(tx, &app.config, &queued.id, queued.due_at, now()))?
            .unwrap();
        app.write(|tx| settle(tx, &reserved, Attempt::Http(302), now()))?;
        assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
        assert!(
            app.read(|tx| read_subscription(tx, &queued.sub_id))?
                .unwrap()
                .active
        );
        Ok(())
    }

    #[test]
    fn event_audit_redacts_sensitive_fields_and_bounds_budget() -> Result<()> {
        let slot_secret = "private-dot-account-slot";
        let sub_secret = "sub_private_subscription_id";
        let slot_entry = audit_record(
            1_700_000_000_000,
            AuditTarget::Slot(slot_secret),
            "subscription_expired",
            0,
        );
        let expected_slot_hash = crate::sha(slot_secret);
        assert_eq!(
            slot_entry,
            json!({
                "time_ms": 1_700_000_000_000_u64,
                "slot_hash": &expected_slot_hash[..8],
                "reason": "subscription_expired"
            })
        );
        assert!(!slot_entry.to_string().contains(slot_secret));

        let sub_entry = audit_record(
            1_700_000_000_001,
            AuditTarget::Subscription(sub_secret),
            "attempts_exhausted",
            5,
        );
        let expected_sub_hash = crate::sha(sub_secret);
        assert_eq!(
            sub_entry,
            json!({
                "time_ms": 1_700_000_000_001_u64,
                "sub_id_hash": &expected_sub_hash[..8],
                "reason": "attempts_exhausted",
                "suppressed": 5
            })
        );
        assert!(!sub_entry.to_string().contains(sub_secret));

        let too_long = "a".repeat(49);
        for dirty in [
            "",
            "https://callback.example.com/secret?token=whsec_abc",
            "BAD_UPPER",
            "reason with space",
            too_long.as_str(),
        ] {
            let entry = audit_record(1_700_000_000_002, AuditTarget::Slot(slot_secret), dirty, 0);
            assert_eq!(entry["reason"], "unknown");
            let text = entry.to_string();
            assert!(!text.contains("https://"));
            assert!(!text.contains("whsec_"));
            assert!(!text.contains(slot_secret));
        }

        let audit = EventAudit::default();
        for _ in 0..AUDIT_PER_MINUTE {
            let (writer, skipped) = audit.admit(0).context("within minute")?;
            assert_eq!(skipped, 0);
            drop(writer);
        }
        for _ in 0..9 {
            assert!(audit.admit(0).is_none());
        }
        let (mut writer, skipped) = audit.admit(1).context("next minute")?;
        assert_eq!(skipped, 9);
        let mut partial = [0_u8; 6];
        audit.write(&mut writer, &mut partial[..], &slot_entry, skipped);
        assert!(writer.needs_newline);
        drop(writer);

        let (mut writer, recovered) = audit.admit(1).context("recovered writer")?;
        assert_eq!(recovered, 10);
        let mut output = Vec::new();
        audit.write(&mut writer, &mut output, &slot_entry, recovered);
        let rendered = String::from_utf8(output)?;
        assert!(rendered.starts_with("\nsuperswarm_event "));
        assert!(rendered.ends_with('\n'));
        assert!(!rendered.contains(slot_secret));
        assert!(!writer.needs_newline);
        drop(writer);

        let held = audit.admit(1).context("held lock")?;
        assert!(audit.admit(2).is_none());
        drop(held);
        assert_eq!(audit.admit(2).context("after release")?.1, 1);

        let daily_audit = EventAudit::default();
        for index in 0..AUDIT_PER_DAY {
            let minute = u64::from(index / AUDIT_PER_MINUTE);
            let (writer, skipped) = daily_audit.admit(minute).context("within day")?;
            assert_eq!(skipped, 0);
            drop(writer);
        }
        assert!(daily_audit.admit(AUDIT_MINUTES_PER_DAY - 1).is_none());
        assert_eq!(
            daily_audit
                .admit(AUDIT_MINUTES_PER_DAY)
                .context("next day")?
                .1,
            1
        );
        Ok(())
    }

    #[tokio::test]
    async fn expired_route_skips_enqueue_and_marks_health_not_live() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let principal = account(&app, "dot-a")?;
        let reply = subscribe(&app, &principal, &params(17), echo).await?;
        let id = reply["id"].as_str().unwrap();
        let past = now().saturating_sub(1);
        app.write(|tx| {
            let mut sub = read_subscription(tx, id)?.unwrap();
            sub.expires_at = past;
            save_subscription(tx, &sub)
        })?;
        app.write(|tx| tx.save_task(&task("task_expired_sub", "dot-a", 1)))?;
        assert!(records(&app)?.is_empty());
        assert_eq!(
            app.read(|tx| crate::events::slot_subscription_health(tx, "dot-a", now()))?,
            json!({"live": false, "active_count": 0, "expires_at": null})
        );
        Ok(())
    }
}
