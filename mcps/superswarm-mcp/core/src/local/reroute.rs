use super::{
    pool::{self, Pool},
    revise,
};
use crate::lifecycle::{
    StopReason, claim_deadline, claim_start_at, doorbell, has_no_claim_activity,
    record_stalled_first_report, stalled_activity_after,
};
use crate::{App, Tx, ident, ledger::ASSIGNMENT_COUNTER, now, phase, sampling, text};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
mod tests;

fn blocked_slot(task: &Value) -> Option<&str> {
    if task["provider"] == "gemini_web" && phase(task) == "unknown_needs_reconcile" {
        task["slot_id"].as_str()
    } else {
        None
    }
}

fn fresh_slot(task: &Value) -> Option<&str> {
    let model = task["model"].as_str()?;
    let supported = match task["provider"].as_str()? {
        "dot" => task["mode"].is_null() && pool::valid_model(model),
        "gemini_web" => {
            crate::gemini::canonical(model).is_some()
                && match (task["mode"].as_str(), &task["effort"]) {
                    (Some("task" | "chat"), Value::Null) => true,
                    (Some("chat"), Value::String(effort)) => crate::gemini::effort(effort),
                    _ => false,
                }
        }
        _ => false,
    };
    let valid_generation = task["lease_generation"] == 0
        || (task["provider"] == "dot"
            && task["lease_generation"]
                .as_u64()
                .is_some_and(|generation| generation > 0)
            && task["dot_first_report_rerouted_gen"] == task["lease_generation"]
            && task["verified_runtime"].is_null()
            && task["ws_io"].is_null()
            && !StopReason::has_release_output(task));
    if !supported
        || phase(task) != "queued"
        || sampling::is_sample(task)
        || task["message_seq"] != 0
        || !valid_generation
        || !task["send_permitted_at"].is_null()
        || !task["claimed_at"].is_null()
        || !task["lease_expires_at"].is_null()
        || !task["runner_id"].is_null()
        || !task["runner_last_dispatch_seq"].is_null()
        || !task["claim_token_hint"].is_null()
        || !task["lease_hash"].is_null()
        || !task["retry_unclaimed_generation"].is_null()
        || task["retry_count"].as_u64().unwrap_or_default() != 0
        || task["reroute_count"].as_u64().unwrap_or_default() >= 2
        || !(task["runner_gates"].is_null()
            || task["runner_gates"]
                .as_object()
                .is_some_and(|gates| gates.is_empty()))
        || !(task["steers"].is_null() || task["steers"].as_array().is_some_and(Vec::is_empty))
    {
        return None;
    }
    task["slot_id"].as_str().filter(|slot| ident(slot))
}

fn dot_previous_slots_valid(task: &Value) -> bool {
    let visited = match &task["dot_previous_slots"] {
        Value::Null => 0,
        Value::Array(slots) if slots.iter().all(|item| item.as_str().is_some_and(ident)) => {
            slots.len()
        }
        _ => return false,
    };
    visited as u64 == task["reroute_count"].as_u64().unwrap_or_default()
}

fn stalled_first_report_slot<'task>(
    app: &App,
    tx: &Tx<'_>,
    task: &'task Value,
    at: u64,
) -> Result<Option<(&'task str, u64)>> {
    let Some(timeout_ms) = doorbell::first_report_timeout_ms(app) else {
        return Ok(None);
    };
    let Some(model) = task["model"].as_str() else {
        return Ok(None);
    };
    if task["provider"] != "dot"
        || !task["mode"].is_null()
        || !pool::valid_model(model)
        || sampling::is_sample(task)
        || phase(task) != "claimed_by_model"
        || task["message_seq"] != 0
        || !task["lease_generation"]
            .as_u64()
            .is_some_and(|generation| generation > 0)
        || task["retry_count"].as_u64().unwrap_or_default() != 0
        || task["reroute_count"].as_u64().unwrap_or_default() >= 2
        || !(task["steers"].is_null() || task["steers"].as_array().is_some_and(Vec::is_empty))
        || !dot_previous_slots_valid(task)
    {
        return Ok(None);
    }
    let Some(slot) = task["slot_id"].as_str().filter(|slot| ident(slot)) else {
        return Ok(None);
    };
    let Some(start) = claim_start_at(task) else {
        return Ok(None);
    };
    if at.saturating_sub(start) < timeout_ms
        || !task["lease_expires_at"]
            .as_u64()
            .is_some_and(|deadline| at < deadline)
        || !has_no_claim_activity(app, tx, task)?
    {
        return Ok(None);
    }
    Ok(Some((slot, start)))
}

pub(super) fn account_closed(account: &Value, at: u64) -> bool {
    matches!(account["provider"].as_str(), Some("dot" | "gemini_web"))
        && (account["enabled"] == false
            || account["cooldown_until"].as_u64().unwrap_or_default() > at)
}

fn dot_min_reroute_window_ms(app: &App) -> u64 {
    let timeout_ms = app.config["dot_unclaimed_timeout_sec"]
        .as_u64()
        .unwrap_or(900)
        .clamp(30, 86400)
        .saturating_mul(1000);
    (timeout_ms / 4).min(120_000)
}

fn deadline_too_close(app: &App, task: &Value, at: u64) -> bool {
    claim_deadline(app, task).is_some_and(|deadline| {
        let min_window = if task["provider"] == "dot" {
            dot_min_reroute_window_ms(app)
        } else {
            0
        };
        deadline.saturating_sub(at) <= min_window
    })
}

enum CandidateKind {
    Queued { silent: bool, penalize_source: bool },
    StalledFirstReport { claim_start: u64 },
}

struct Candidate {
    index: usize,
    kind: CandidateKind,
}

impl Candidate {
    fn requires_live_doorbell(&self) -> bool {
        match self.kind {
            CandidateKind::Queued { silent, .. } => silent,
            CandidateKind::StalledFirstReport { .. } => true,
        }
    }

    fn excludes_source_slot(&self) -> bool {
        self.requires_live_doorbell()
    }

    fn accepts(&self, pool: &Pool<'_>, task: &Value, slot: &str) -> bool {
        task["slot_id"] != slot
            && (!self.requires_live_doorbell() || pool.has_live_doorbell(slot))
            && !task["dot_previous_slots"]
                .as_array()
                .is_some_and(|visited| visited.iter().any(|previous| previous == slot))
    }
}

fn waiting(
    app: &App,
    tx: &Tx<'_>,
    tasks: &[Value],
    only: Option<&str>,
    at: u64,
) -> Result<Vec<Candidate>> {
    let blocked: BTreeSet<_> = tasks.iter().filter_map(blocked_slot).collect();
    let reroute_delay_ms = app.config["dot_reroute_after_sec"]
        .as_u64()
        .unwrap_or(270)
        .saturating_mul(1000);
    let mut accounts = BTreeMap::<&str, Option<Value>>::new();
    let mut rows = Vec::new();
    for (index, task) in tasks.iter().enumerate() {
        if let Some(slot) = fresh_slot(task) {
            if only.is_some_and(|source| source != slot)
                || tx.file_busy(task)
                || deadline_too_close(app, task, at)
            {
                continue;
            }
            let account = match accounts.entry(slot) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(tx.get(&format!("acct:{slot}"))?)
                }
            };
            let Some(account) = account.as_ref().filter(|account| {
                account["provider"] == task["provider"] && account["queue"] == task["queue"]
            }) else {
                continue;
            };
            if task["provider"] == "dot"
                && (!dot_previous_slots_valid(task)
                    || task["available_at"]
                        .as_u64()
                        .is_some_and(|ready| ready > at))
            {
                continue;
            }
            let silent = !account_closed(account, at) && !blocked.contains(slot);
            if !silent {
                rows.push(Candidate {
                    index,
                    kind: CandidateKind::Queued {
                        silent: false,
                        penalize_source: false,
                    },
                });
            } else if doorbell::overdue(app, task, at) {
                match crate::events::waiting_for_bell(
                    tx,
                    task,
                    at,
                    doorbell::AFTER_REMINDER_MS,
                    reroute_delay_ms,
                )? {
                    crate::events::BellWaitState::ReadyForReroute => {
                        rows.push(Candidate {
                            index,
                            kind: CandidateKind::Queued {
                                silent: true,
                                penalize_source: true,
                            },
                        });
                    }
                    crate::events::BellWaitState::LocalBudgetDeferred {
                        overdue_can_reroute: true,
                    }
                    | crate::events::BellWaitState::NoLiveSubscription => {
                        rows.push(Candidate {
                            index,
                            kind: CandidateKind::Queued {
                                silent: true,
                                penalize_source: false,
                            },
                        });
                    }
                    crate::events::BellWaitState::InFlightGrace
                    | crate::events::BellWaitState::LocalBudgetDeferred {
                        overdue_can_reroute: false,
                    } => {}
                }
            }
            continue;
        }
        if only.is_none()
            && let Some((slot, claim_start)) = stalled_first_report_slot(app, tx, task, at)?
        {
            let account = match accounts.entry(slot) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(tx.get(&format!("acct:{slot}"))?)
                }
            };
            let Some(_account) = account.as_ref().filter(|account| {
                account["provider"] == "dot" && account["queue"] == task["queue"]
            }) else {
                continue;
            };
            rows.push(Candidate {
                index,
                kind: CandidateKind::StalledFirstReport { claim_start },
            });
        }
    }
    Ok(rows)
}

fn route(task: &Value) -> Result<([(&str, String); 1], u64)> {
    let provider = text(task, "provider")?;
    let model = text(task, "model")?;
    let units = task["subagent_count"].as_u64().unwrap_or(1).max(1);
    Ok(([(provider, model.to_owned())], units))
}

fn routing_pool<'config>(
    app: &'config App,
    tx: &Tx<'_>,
    tasks: &[Value],
    waiting: &[Candidate],
    at: u64,
) -> Result<Pool<'config>> {
    let silent_sources: BTreeSet<_> = waiting
        .iter()
        .filter(|candidate| candidate.excludes_source_slot())
        .filter_map(|candidate| tasks[candidate.index]["slot_id"].as_str())
        .collect();
    let mut pool = Pool::load_at(app, tx, at, |_| {})?;
    pool.accounts.retain(|account| {
        account["queue"].as_str().is_some_and(ident)
            && !account["principal_id"]
                .as_str()
                .is_some_and(|slot| silent_sources.contains(slot))
            && (account["provider"] != "gemini_web"
                || account["hard_cap"].as_u64().is_some_and(|cap| cap > 0))
    });
    pool.restrict_routes(tx, true);
    Ok(pool)
}

pub(crate) fn can_redistribute(app: &App, tx: &Tx<'_>, tasks: &[Value], at: u64) -> Result<bool> {
    let waiting = waiting(app, tx, tasks, None, at)?;
    if waiting.is_empty() {
        return Ok(false);
    }
    let pool = routing_pool(app, tx, tasks, &waiting, at)?;
    for candidate in waiting {
        let task = &tasks[candidate.index];
        if (matches!(
            candidate.kind,
            CandidateKind::Queued {
                silent: true,
                penalize_source: true
            }
        ) || matches!(candidate.kind, CandidateKind::StalledFirstReport { .. }))
            && task["provider"] == "dot"
            && task["dot_suspect_recorded_slot"] != task["slot_id"]
        {
            return Ok(true);
        }
        let (route, units) = route(task)?;
        if pool
            .choose_where(&route, units, task["effort"].as_str(), false, |slot| {
                candidate.accepts(&pool, task, slot)
            })
            .is_ok()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn redistribute_slot(app: &App, tx: &mut Tx<'_>, slot: &str) -> Result<()> {
    let mut tasks = Vec::new();
    for (key, _) in tx.scan("active:")? {
        if let Some(task) = tx.get(&format!("task:{}", &key[7..]))?
            && task["slot_id"] == slot
        {
            tasks.push(task);
        }
    }
    let _ = redistribute_waiting(app, tx, &mut tasks, Some(slot), now())?;
    Ok(())
}

pub(crate) fn redistribute(
    app: &App,
    tx: &mut Tx<'_>,
    tasks: &mut [Value],
    at: u64,
) -> Result<Vec<doorbell::wake::WakeCommand>> {
    redistribute_waiting(app, tx, tasks, None, at)
}

fn redistribute_waiting(
    app: &App,
    tx: &mut Tx<'_>,
    tasks: &mut [Value],
    only: Option<&str>,
    at: u64,
) -> Result<Vec<doorbell::wake::WakeCommand>> {
    let mut waiting = waiting(app, tx, tasks, only, at)?;
    if waiting.is_empty() {
        return Ok(Vec::new());
    }
    waiting.sort_unstable_by_key(|candidate| {
        tasks[candidate.index]["cursor"]
            .as_u64()
            .unwrap_or_default()
    });
    let mut pool = routing_pool(app, tx, tasks, &waiting, at)?;
    let mut assigned = tx
        .get(ASSIGNMENT_COUNTER)?
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    let mut wake_commands = Vec::new();
    for candidate in waiting {
        let task = &mut tasks[candidate.index];
        if deadline_too_close(app, task, at) {
            continue;
        }
        if matches!(candidate.kind, CandidateKind::StalledFirstReport { .. }) {
            let task_id = text(task, "id")?;
            if tx
                .workspace_reads
                .as_deref_mut()
                .is_some_and(|reads| reads.has_any_read(task_id))
                || tx.file_busy(task)
            {
                continue;
            }
        }
        let (route, units) = route(task)?;
        let Ok((mut target, cohort)) =
            pool.choose_where(&route, units, task["effort"].as_str(), false, |slot| {
                candidate.accepts(&pool, task, slot)
            })
        else {
            if let CandidateKind::Queued {
                silent: true,
                penalize_source: true,
            } = candidate.kind
                && route[0].0 == "dot"
                && let Some(source) = task["slot_id"].as_str().map(str::to_owned)
                && task["dot_suspect_recorded_slot"].as_str() != Some(source.as_str())
            {
                let key = format!("acct:{source}");
                let mut account = tx.require(&key)?;
                let sub_ids = crate::events::slot_available_sub_ids(tx, &source, at)?;
                if doorbell::mark_suspect_with_subs(&mut account, task, at, sub_ids) {
                    tx.put(&key, &account)?;
                    tx.dot_diag.record(
                        &source,
                        "suspect_marked",
                        task["id"].as_str(),
                        Some("no_reroute_target"),
                        at,
                    );
                    if let Some(cmd) = doorbell::wake::claim_if_due(
                        tx,
                        &app.config,
                        &source,
                        "unclaimed_no_target",
                        at,
                    )? {
                        wake_commands.push(cmd);
                    }
                }
                task["dot_suspect_recorded_slot"] = json!(source);
                if let Some(tid) = task["id"].as_str().map(str::to_owned) {
                    tx.put(&format!("task:{tid}"), task)?;
                }
            } else if let CandidateKind::StalledFirstReport { claim_start } = candidate.kind
                && route[0].0 == "dot"
                && let Some(source) = task["slot_id"].as_str().map(str::to_owned)
                && task["dot_suspect_recorded_slot"].as_str() != Some(source.as_str())
                && !stalled_activity_after(tx, &source, task, claim_start)?
            {
                let key = format!("acct:{source}");
                let mut account = tx.require(&key)?;
                let sub_ids = crate::events::slot_available_sub_ids(tx, &source, at)?;
                if doorbell::mark_stalled_suspect_with_subs(
                    &mut account,
                    text(task, "id")?,
                    claim_start,
                    at,
                    sub_ids,
                ) {
                    tx.put(&key, &account)?;
                    tx.dot_diag.record(
                        &source,
                        "suspect_marked",
                        task["id"].as_str(),
                        Some("stalled_no_reroute_target"),
                        at,
                    );
                    if let Some(cmd) = doorbell::wake::claim_if_due(
                        tx,
                        &app.config,
                        &source,
                        "stalled_no_target",
                        at,
                    )? {
                        wake_commands.push(cmd);
                    }
                }
                task["dot_suspect_recorded_slot"] = json!(source);
                if let Some(tid) = task["id"].as_str().map(str::to_owned) {
                    tx.put(&format!("task:{tid}"), task)?;
                }
            }
            continue;
        };
        let slot = text(&target, "principal_id")?;
        if task["slot_id"] == slot {
            continue;
        }
        tx.ensure_slot_alias(route[0].0, slot)?;
        let is_dot = route[0].0 == "dot";
        if is_dot {
            let source = text(task, "slot_id")?.to_owned();
            match candidate.kind {
                CandidateKind::Queued {
                    silent: true,
                    penalize_source,
                } => {
                    if penalize_source
                        && task["dot_suspect_recorded_slot"].as_str() != Some(source.as_str())
                    {
                        let key = format!("acct:{source}");
                        let mut account = tx.require(&key)?;
                        let sub_ids = crate::events::slot_available_sub_ids(tx, &source, at)?;
                        if doorbell::mark_suspect_with_subs(&mut account, task, at, sub_ids) {
                            tx.put(&key, &account)?;
                            tx.dot_diag.record(
                                &source,
                                "suspect_marked",
                                task["id"].as_str(),
                                Some("rerouted_unclaimed"),
                                at,
                            );
                            if let Some(cmd) = doorbell::wake::claim_if_due(
                                tx,
                                &app.config,
                                &source,
                                "rerouted_unclaimed",
                                at,
                            )? {
                                wake_commands.push(cmd);
                            }
                        }
                    }
                    tx.dot_diag.record(
                        &source,
                        "rerouted_unclaimed",
                        task["id"].as_str(),
                        Some(&format!("to={slot} penalized={penalize_source}")),
                        at,
                    );
                }
                CandidateKind::StalledFirstReport { claim_start } => {
                    let key = format!("acct:{source}");
                    let source_account = tx.require(&key)?;
                    let manual_closed = source_account["enabled"] == false
                        || (source_account["cooldown_until"]
                            .as_u64()
                            .unwrap_or_default()
                            > at
                            && source_account["cooldown_reason"] != "auto_stalled_cooldown");
                    let task_id = text(task, "id")?.to_owned();
                    let mut marked = false;
                    if !manual_closed {
                        let _ = record_stalled_first_report(tx, task, at)?;
                        if !stalled_activity_after(tx, &source, task, claim_start)? {
                            let mut account = tx.require(&key)?;
                            let sub_ids = crate::events::slot_available_sub_ids(tx, &source, at)?;
                            if doorbell::mark_stalled_suspect_with_subs(
                                &mut account,
                                &task_id,
                                claim_start,
                                at,
                                sub_ids,
                            ) {
                                tx.put(&key, &account)?;
                                tx.dot_diag.record(
                                    &source,
                                    "suspect_marked",
                                    Some(&task_id),
                                    Some("stalled_first_report"),
                                    at,
                                );
                                if let Some(cmd) = doorbell::wake::claim_if_due(
                                    tx,
                                    &app.config,
                                    &source,
                                    "stalled_first_report",
                                    at,
                                )? {
                                    wake_commands.push(cmd);
                                }
                            } else {
                                tx.put(&key, &account)?;
                            }
                            marked = true;
                        }
                    }
                    if !marked {
                        let mut account = tx.require(&key)?;
                        if doorbell::clear_pending_reprobe_for_task(&mut account, &task_id) {
                            tx.put(&key, &account)?;
                        }
                    }
                    tx.dot_diag.record(
                        &source,
                        "rerouted_stalled",
                        Some(&task_id),
                        Some(&format!("to={slot}")),
                        at,
                    );
                    task["internal_phase"] = json!("queued");
                    task["status"] = json!("queued");
                    task["lease_hash"] = Value::Null;
                    task["claimed_at"] = Value::Null;
                    task["lease_expires_at"] = Value::Null;
                    task["lease_recovered_at"] = Value::Null;
                    task["last_heartbeat_at"] = Value::Null;
                    task["progress"] = Value::Null;
                    task["reminders"] = json!(0);
                    task["last_reminder_at"] = Value::Null;
                    task["available_at"] = Value::Null;
                    if let Some(fields) = task.as_object_mut() {
                        fields.remove("ws_io");
                        fields.remove("stalled_generation");
                        fields.remove("partial_present");
                        fields.remove("delivered_steer_seq");
                        fields.remove("acknowledged_steer_seq");
                        fields.remove("steer_lease_generation");
                        fields.remove("dot_had_io_activity");
                    }
                    let recovered = task["dot_first_report_reroutes"]
                        .as_u64()
                        .unwrap_or_default()
                        .saturating_add(1);
                    task["dot_first_report_reroutes"] = json!(recovered);
                    task["dot_first_report_rerouted_gen"] = task["lease_generation"].clone();
                    task["dot_first_report_rerouted_at"] = json!(at);
                }
                _ => {}
            }
            let mut previous = task["dot_previous_slots"].take();
            if previous.is_null() {
                previous = json!([]);
            }
            previous
                .as_array_mut()
                .ok_or_else(|| anyhow!("INVALID_TASK"))?
                .push(json!(source));
            task["dot_previous_slots"] = previous;
            task["dot_rerouted_at"] = json!(at);
        }
        task["slot_id"] = json!(slot);
        task["queue"] = json!(text(&target, "queue")?);
        let reroutes = task["reroute_count"]
            .as_u64()
            .unwrap_or_default()
            .saturating_add(1);
        task["reroute_count"] = json!(reroutes);
        if is_dot {
            task["defer_notify"] = json!(false);
            task["claim_reminders"] = json!(0);
            task["last_claim_reminder_at"] = Value::Null;
            if let Some(fields) = task.as_object_mut() {
                fields.remove("dot_bell_sent_at");
                fields.remove("dot_bell_batch_id");
                fields.remove("dot_suspect_recorded_slot");
            }
        }
        assigned = assigned
            .checked_add(1)
            .ok_or_else(|| anyhow!("LEDGER_FULL"))?;
        task["assigned_seq"] = json!(assigned);
        let key = format!("acct:{slot}");
        target["last_assigned_seq"] = json!(assigned);
        tx.put(&key, &target)?;
        tx.put(ASSIGNMENT_COUNTER, &json!(assigned))?;
        revise(task)?;
        tx.save_task(task)?;
        pool.record_assignment(tx, task, cohort)?;
    }
    Ok(wake_commands)
}

#[derive(Default)]
pub(super) struct QueueHints(Option<BTreeMap<String, usize>>);

impl QueueHints {
    pub(super) fn annotate(&mut self, tx: &Tx<'_>, task: &mut Value) -> Result<()> {
        let Some(slot) = blocked_slot(task) else {
            return Ok(());
        };
        if self.0.is_none() {
            let mut counts = BTreeMap::new();
            for (key, _) in tx.scan("active:")? {
                if let Some(row) = tx.get(&format!("task:{}", &key[7..]))?
                    && row["provider"] == "gemini_web"
                    && phase(&row) == "queued"
                    && !sampling::is_sample(&row)
                    && let Some(source) = row["slot_id"].as_str()
                {
                    *counts.entry(source.to_owned()).or_default() += 1;
                }
            }
            self.0 = Some(counts);
        }
        if let Some(&count) = self.0.as_ref().and_then(|counts| counts.get(slot)) {
            task["blocked_same_slot"] = json!(count);
            task["blocked_hint"] = json!(format!("发送结果待核，勿重发；阻塞同槽 {count} 单"));
        }
        Ok(())
    }
}
