use super::{
    pool::{self, Pool},
    revise,
};
use crate::lifecycle::doorbell;
use crate::{
    App, Tx, ident, ledger::ASSIGNMENT_COUNTER, lifecycle::claim_deadline, now, phase, sampling,
    text,
};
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
    if !supported
        || phase(task) != "queued"
        || sampling::is_sample(task)
        || task["message_seq"] != 0
        || task["lease_generation"] != 0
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

struct Candidate {
    index: usize,
    silent: bool,
}

impl Candidate {
    fn accepts(&self, pool: &Pool<'_>, task: &Value, slot: &str) -> bool {
        task["slot_id"] != slot
            && (!self.silent || pool.has_live_doorbell(slot))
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
    let mut accounts = BTreeMap::<&str, Option<Value>>::new();
    let mut rows = Vec::new();
    for (index, task) in tasks.iter().enumerate() {
        let Some(slot) = fresh_slot(task) else {
            continue;
        };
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
        if task["provider"] == "dot" {
            let visited = match &task["dot_previous_slots"] {
                Value::Null => 0,
                Value::Array(slots)
                    if slots.iter().all(|item| item.as_str().is_some_and(ident)) =>
                {
                    slots.len()
                }
                _ => continue,
            };
            if visited as u64 != task["reroute_count"].as_u64().unwrap_or_default()
                || task["available_at"]
                    .as_u64()
                    .is_some_and(|ready| ready > at)
            {
                continue;
            }
        }
        let silent = !account_closed(account, at) && !blocked.contains(slot);
        if !silent
            || (doorbell::overdue(app, task, at)
                && !crate::events::waiting_for_bell(tx, task, at, doorbell::AFTER_REMINDER_MS)?)
        {
            rows.push(Candidate { index, silent });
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
        .filter(|candidate| candidate.silent)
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
        let (route, units) = route(task)?;
        if pool
            .choose_where(&route, units, task["effort"].as_str(), |slot| {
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
    redistribute_waiting(app, tx, &mut tasks, Some(slot), now())
}

pub(crate) fn redistribute(app: &App, tx: &mut Tx<'_>, tasks: &mut [Value], at: u64) -> Result<()> {
    redistribute_waiting(app, tx, tasks, None, at)
}

fn redistribute_waiting(
    app: &App,
    tx: &mut Tx<'_>,
    tasks: &mut [Value],
    only: Option<&str>,
    at: u64,
) -> Result<()> {
    let mut waiting = waiting(app, tx, tasks, only, at)?;
    if waiting.is_empty() {
        return Ok(());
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
    for candidate in waiting {
        let task = &mut tasks[candidate.index];
        if deadline_too_close(app, task, at) {
            continue;
        }
        let (route, units) = route(task)?;
        let Ok((mut target, cohort)) =
            pool.choose_where(&route, units, task["effort"].as_str(), |slot| {
                candidate.accepts(&pool, task, slot)
            })
        else {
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
            if candidate.silent {
                let key = format!("acct:{source}");
                let mut account = tx.require(&key)?;
                let sub_ids = crate::events::slot_available_sub_ids(tx, &source)?;
                doorbell::mark_suspect_with_subs(&mut account, task, at, sub_ids);
                tx.put(&key, &account)?;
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
    Ok(())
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
