use super::recovery::{StopReason, claimable_at};
use crate::{App, Tx};
use anyhow::Result;
use serde_json::{Value, json};

pub(crate) mod diagnostics;
pub(crate) mod poll_ledger;
pub(crate) mod wake;
pub(crate) use diagnostics::DotDiagnostics;
pub(crate) use poll_ledger::{PollLedger, PollRecord};

#[cfg(test)]
mod tests;
#[cfg(test)]
mod v2220_tests;

const AVOID_MS: u64 = 15 * 60_000;
const REPROBE_BACKOFF_1_MS: u64 = 30 * 60_000;
const REPROBE_BACKOFF_2_MS: u64 = 60 * 60_000;
const REPROBE_BACKOFF_3_MS: u64 = 120 * 60_000;
const REPROBE_BACKOFF_4_MS: u64 = 240 * 60_000;
const REPROBE_BACKOFF_MAX_MS: u64 = 480 * 60_000;
#[cfg(test)]
pub(crate) const POLL_STALLED_MS: u64 = 65 * 60_000;
const RECOMMEND_MS: u64 = 48 * 60 * 60_000;
pub(crate) const AFTER_REMINDER_MS: u64 = 30_000;
const DEFAULT_FIRST_REPORT_TIMEOUT_SEC: u64 = 300;
const MIN_FIRST_REPORT_TIMEOUT_SEC: u64 = 60;
const MAX_FIRST_REPORT_TIMEOUT_SEC: u64 = 3600;

fn since(account: &Value) -> Option<u64> {
    if account["provider"] != "dot" {
        return None;
    }
    account["dot_suspect_at"].as_u64()
}

pub(crate) fn avoid_until(account: &Value) -> u64 {
    since(account).map_or(0, |start| {
        let reprobe = account["dot_reprobe_next_at"].as_u64().unwrap_or_default();
        if account["dot_reprobe_immediate"] == true {
            return reprobe;
        }
        let base = start.saturating_add(AVOID_MS);
        base.max(reprobe)
    })
}

pub(crate) fn recommend_until(account: &Value) -> u64 {
    since(account).map_or(0, |start| {
        start.saturating_add(RECOMMEND_MS).max(avoid_until(account))
    })
}

pub(crate) fn reprobe_failures(account: &Value) -> u64 {
    if since(account).is_none() {
        return 0;
    }
    account["dot_reprobe_failures"].as_u64().unwrap_or_default()
}

pub(crate) fn recommended(account: &Value, at: u64) -> bool {
    since(account).is_some() && at < recommend_until(account)
}

pub(crate) fn has_pending_reprobe(account: &Value, at: u64) -> bool {
    if account["provider"] != "dot" {
        return false;
    }
    let Some(orig_start) = account["dot_reprobe_pending_suspect_at"].as_u64() else {
        return false;
    };
    account["dot_reprobe_pending_task_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty())
        && at < orig_start.saturating_add(RECOMMEND_MS)
}

#[cfg(test)]
pub(crate) fn is_cloud_background_stalled(
    _account: &Value,
    _poll: Option<&PollRecord>,
    _started_at: u64,
    _at: u64,
) -> bool {
    false
}

pub(crate) fn reprobe_promote_ready(
    account: &Value,
    _poll: Option<&PollRecord>,
    _started_at: u64,
    at: u64,
) -> bool {
    since(account).is_some() && recommended(account, at) && avoid_until(account) <= at
}

pub(crate) fn diagnosis(
    account: &Value,
    live: bool,
    _poll: Option<&PollRecord>,
    _started_at: u64,
    at: u64,
) -> &'static str {
    if !live {
        return "no_subscription";
    }
    if !recommended(account, at) {
        return "healthy";
    }
    if avoid_until(account) > at {
        return "suspect_avoiding";
    }
    "suspect_reprobe_ready"
}

pub(crate) fn annotate(view: &mut Value, account: &Value, at: u64) {
    if recommended(account, at) {
        let until = avoid_until(account);
        view["suspected"] = json!(until > at);
        view["suspect_until"] = json!(until);
        view["resubscribe_recommended"] = json!(true);
        view["resubscribe_until"] = json!(recommend_until(account));
        let failures = reprobe_failures(account);
        if failures > 0 {
            view["reprobe_failures"] = json!(failures);
        }
    }
}

pub(crate) fn annotate_observability(
    view: &mut Value,
    account: &Value,
    poll: Option<&PollRecord>,
    started_at: u64,
    at: u64,
    compact: bool,
) {
    let live = view["live"].as_bool().unwrap_or(false);
    let diag = diagnosis(account, live, poll, started_at, at);
    if diag != "healthy" {
        view["diagnosis"] = json!(diag);
    }
    if let Some(last_poll) = poll.and_then(|record| record.last_poll_at) {
        view["last_poll_at"] = json!(last_poll);
        view["poll_idle_sec"] = json!(at.saturating_sub(last_poll) / 1000);
    }
    if let Some(err) = poll.and_then(|record| record.last_subscribe_error.as_deref()) {
        view["last_subscribe_error"] = json!(err);
    }
    if (!compact || diag != "healthy" || view.get("last_subscribe_error").is_some())
        && let Some(sub_at) = poll.and_then(|record| record.last_subscribe_at)
    {
        view["last_subscribe_at"] = json!(sub_at);
    }
}

pub(crate) fn is_suspect_sub_id(account: &Value, sub_id: &str) -> bool {
    account["dot_suspect_sub_ids"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|item| item.as_str() == Some(sub_id)))
}

fn collect_sub_ids(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn merge_sub_ids(existing: Vec<String>, added: Vec<String>) -> Vec<String> {
    let mut merged = existing;
    for id in added {
        if !merged.iter().any(|item| item == &id) {
            merged.push(id);
        }
    }
    if merged.len() > 8 {
        let drop_count = merged.len() - 8;
        merged.drain(0..drop_count);
    }
    merged
}

pub(crate) fn clear_pending_reprobe(account: &mut Value) {
    if let Some(fields) = account.as_object_mut() {
        fields.remove("dot_reprobe_pending_failures");
        fields.remove("dot_reprobe_pending_task_id");
        fields.remove("dot_reprobe_pending_generation");
        fields.remove("dot_reprobe_pending_progress");
        fields.remove("dot_reprobe_pending_suspect_at");
        fields.remove("dot_reprobe_pending_sub_ids");
    }
}

pub(crate) fn pending_for(account: &Value, task: &Value) -> bool {
    task["id"].is_string()
        && account["dot_reprobe_pending_task_id"] == task["id"]
        && account["dot_reprobe_pending_generation"]
            .as_u64()
            .is_none_or(|generation| task["lease_generation"] == generation)
}

pub(super) fn rebind_reprobe(tx: &mut Tx<'_>, task: &Value) -> Result<()> {
    let Some(slot) = task["slot_id"].as_str() else {
        return Ok(());
    };
    let key = format!("acct:{slot}");
    if let Some(mut account) = tx.get(&key)?
        && account["dot_reprobe_pending_task_id"] == task["id"]
        && account["dot_reprobe_pending_generation"]
            .as_u64()
            .is_none_or(|previous| {
                previous
                    .checked_add(1)
                    .is_some_and(|next| task["lease_generation"] == next)
            })
    {
        account["dot_reprobe_pending_generation"] = task["lease_generation"].clone();
        if let Some(fields) = account.as_object_mut() {
            fields.remove("dot_reprobe_pending_progress");
        }
        tx.put(&key, &account)?;
    }
    Ok(())
}

pub(crate) fn record_reprobe(tx: &mut Tx<'_>, task: &Value, at: u64) -> Result<()> {
    let Some(slot) = task["slot_id"].as_str() else {
        return Ok(());
    };
    let key = format!("acct:{slot}");
    let Some(mut account) = tx.get(&key)?.filter(|account| pending_for(account, task)) else {
        return Ok(());
    };
    let event = if crate::phase(task) == "completed" || StopReason::has_artifacts(task) {
        clear_pending_reprobe(&mut account);
        Some(("reprobe_recovered", "result_verified"))
    } else if has_pending_reprobe(&account, at) {
        if account["dot_reprobe_pending_progress"] == true {
            return Ok(());
        }
        account["dot_reprobe_pending_progress"] = json!(true);
        None
    } else {
        clear_pending_reprobe(&mut account);
        None
    };
    tx.put(&key, &account)?;
    if let Some((kind, detail)) = event {
        tx.dot_diag
            .record(slot, kind, task["id"].as_str(), Some(detail), at);
    }
    Ok(())
}

pub(super) fn end_reprobe(tx: &mut Tx<'_>, task: &Value, at: u64) -> Result<()> {
    let Some(slot) = task["slot_id"].as_str() else {
        return Ok(());
    };
    let key = format!("acct:{slot}");
    let Some(mut account) = tx.get(&key)?.filter(|account| pending_for(account, task)) else {
        return Ok(());
    };
    if account["enabled"] == true
        && has_pending_reprobe(&account, at)
        && !StopReason::has_artifacts(task)
    {
        apply_suspect(&mut account, at, Vec::new());
        tx.dot_diag.record(
            slot,
            "suspect_marked",
            task["id"].as_str(),
            Some("reprobe_no_output"),
            at,
        );
    } else {
        clear_pending_reprobe(&mut account);
    }
    tx.put(&key, &account)
}

pub(crate) fn cancel_reprobe(tx: &mut Tx<'_>, task: &Value, at: u64) -> Result<()> {
    let Some(slot) = task["slot_id"].as_str() else {
        return Ok(());
    };
    let key = format!("acct:{slot}");
    let Some(mut account) = tx.get(&key)?.filter(|account| pending_for(account, task)) else {
        return Ok(());
    };
    if let Some((start, failures, subs)) = take_pending_reprobe(&mut account, at)
        && account["enabled"] == true
        && !StopReason::has_artifacts(task)
    {
        account["dot_suspect_at"] = json!(start);
        account["dot_suspect_updated_at"] = json!(at);
        account["dot_reprobe_failures"] = json!(failures.saturating_sub(1));
        account["dot_suspect_sub_ids"] = json!(subs);
        account["dot_reprobe_immediate"] = json!(true);
        account["dot_reprobe_next_at"] = json!(at);
    }
    tx.put(&key, &account)
}

pub(crate) fn clear_pending_reprobe_for_task(account: &mut Value, task_id: &str) -> bool {
    if account["dot_reprobe_pending_task_id"].as_str() == Some(task_id) {
        clear_pending_reprobe(account);
        true
    } else {
        false
    }
}

pub(crate) fn mark_alive(account: &mut Value, at: u64) {
    clear_pending_reprobe(account);
    if let Some(fields) = account.as_object_mut() {
        fields.remove("dot_suspect_at");
        fields.remove("dot_suspect_updated_at");
        fields.remove("dot_suspect_sub_ids");
        fields.remove("dot_reprobe_failures");
        fields.remove("dot_reprobe_next_at");
        fields.remove("dot_reprobe_immediate");
        fields.insert("dot_last_live_at".into(), json!(at));
    }
}

pub(crate) fn promote_reprobe_now(account: &mut Value, at: u64) {
    if !recommended(account, at) {
        return;
    }
    clear_pending_reprobe(account);
    account["dot_reprobe_next_at"] = json!(at);
    account["dot_reprobe_immediate"] = json!(true);
    account["dot_suspect_updated_at"] = json!(at);
}

pub(crate) fn mark_alive_on_claim(account: &mut Value, task_id: &str, at: u64) {
    if recommended(account, at) {
        let orig_start = since(account);
        let next_failures = reprobe_failures(account).saturating_add(1);
        let old_subs = collect_sub_ids(&account["dot_suspect_sub_ids"]);
        mark_alive(account, at);
        if let Some(orig_start) = orig_start {
            account["dot_reprobe_pending_suspect_at"] = json!(orig_start);
            account["dot_reprobe_pending_failures"] = json!(next_failures);
            account["dot_reprobe_pending_task_id"] = json!(task_id);
            if !old_subs.is_empty() {
                account["dot_reprobe_pending_sub_ids"] = json!(old_subs);
            }
        }
        return;
    }
    if has_pending_reprobe(account, at) {
        if let Some(fields) = account.as_object_mut() {
            fields.insert("dot_last_live_at".into(), json!(at));
        }
        return;
    }
    mark_alive(account, at);
}

#[cfg(test)]
pub(crate) fn mark_suspect(account: &mut Value, task: &Value, at: u64) -> bool {
    mark_suspect_with_subs(account, task, at, Vec::new())
}

fn reprobe_backoff_ms(failures: u64) -> u64 {
    match failures {
        0 => AVOID_MS,
        1 => REPROBE_BACKOFF_1_MS,
        2 => REPROBE_BACKOFF_2_MS,
        3 => REPROBE_BACKOFF_3_MS,
        4 => REPROBE_BACKOFF_4_MS,
        _ => REPROBE_BACKOFF_MAX_MS,
    }
}

fn take_pending_reprobe(account: &mut Value, at: u64) -> Option<(u64, u64, Vec<String>)> {
    if !has_pending_reprobe(account, at) {
        clear_pending_reprobe(account);
        return None;
    }
    let orig_start = account["dot_reprobe_pending_suspect_at"].as_u64()?;
    let failures = account["dot_reprobe_pending_failures"].as_u64()?;
    let subs = collect_sub_ids(&account["dot_reprobe_pending_sub_ids"]);
    clear_pending_reprobe(account);
    Some((orig_start, failures, subs))
}

fn apply_suspect(account: &mut Value, at: u64, sub_ids: Vec<String>) {
    if let Some(fields) = account.as_object_mut() {
        fields.remove("dot_reprobe_immediate");
    }
    let continuing = recommended(account, at);
    let merged = if continuing {
        let failures = reprobe_failures(account).saturating_add(1);
        account["dot_suspect_updated_at"] = json!(at);
        account["dot_reprobe_failures"] = json!(failures);
        account["dot_reprobe_next_at"] = json!(at.saturating_add(reprobe_backoff_ms(failures)));
        clear_pending_reprobe(account);
        merge_sub_ids(collect_sub_ids(&account["dot_suspect_sub_ids"]), sub_ids)
    } else if let Some((orig_start, failures, pending_subs)) = take_pending_reprobe(account, at) {
        account["dot_suspect_at"] = json!(orig_start);
        account["dot_suspect_updated_at"] = json!(at);
        account["dot_reprobe_failures"] = json!(failures);
        account["dot_reprobe_next_at"] = json!(at.saturating_add(reprobe_backoff_ms(failures)));
        merge_sub_ids(pending_subs, sub_ids)
    } else {
        account["dot_suspect_at"] = json!(at);
        account["dot_suspect_updated_at"] = json!(at);
        account["dot_reprobe_failures"] = json!(0);
        account["dot_reprobe_next_at"] = json!(at.saturating_add(AVOID_MS));
        merge_sub_ids(Vec::new(), sub_ids)
    };
    if !merged.is_empty() {
        account["dot_suspect_sub_ids"] = json!(merged);
    } else if let Some(fields) = account.as_object_mut() {
        fields.remove("dot_suspect_sub_ids");
    }
}

pub(crate) fn mark_suspect_with_subs(
    account: &mut Value,
    task: &Value,
    at: u64,
    sub_ids: Vec<String>,
) -> bool {
    let bell_ref = task["dot_bell_sent_at"]
        .as_u64()
        .or_else(|| task["last_claim_reminder_at"].as_u64())
        .or_else(|| slot_start(task))
        .unwrap_or(at);
    if avoid_until(account) > at
        || account["dot_last_live_at"]
            .as_u64()
            .is_some_and(|alive| alive > bell_ref)
    {
        return false;
    }
    apply_suspect(account, at, sub_ids);
    true
}

pub(crate) fn mark_stalled_suspect_with_subs(
    account: &mut Value,
    task_id: &str,
    claim_start: u64,
    at: u64,
    sub_ids: Vec<String>,
) -> bool {
    let matches_pending = account["dot_reprobe_pending_task_id"].as_str() == Some(task_id)
        && has_pending_reprobe(account, at);
    if avoid_until(account) > at
        || (!matches_pending
            && account["dot_last_live_at"]
                .as_u64()
                .is_some_and(|alive| alive > claim_start))
    {
        clear_pending_reprobe_for_task(account, task_id);
        return false;
    }
    apply_suspect(account, at, sub_ids);
    true
}

pub(crate) fn first_report_timeout_ms(app: &App) -> Option<u64> {
    let seconds = app.config["dot_first_report_timeout_sec"]
        .as_u64()
        .unwrap_or(DEFAULT_FIRST_REPORT_TIMEOUT_SEC);
    (seconds > 0).then(|| {
        seconds
            .clamp(MIN_FIRST_REPORT_TIMEOUT_SEC, MAX_FIRST_REPORT_TIMEOUT_SEC)
            .saturating_mul(1000)
    })
}

pub(crate) fn slot_start(task: &Value) -> Option<u64> {
    Some(claimable_at(task)?.max(task["dot_rerouted_at"].as_u64().unwrap_or_default()))
}

pub(crate) fn overdue(app: &App, task: &Value, at: u64) -> bool {
    let delay = app.config["dot_reroute_after_sec"].as_u64().unwrap_or(270);
    delay > 0
        && task["provider"] == "dot"
        && task["defer_notify"] != true
        && slot_start(task)
            .is_some_and(|start| at.saturating_sub(start) >= delay.saturating_mul(1000))
}
