use super::recovery::claimable_at;
use crate::App;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

const AVOID_MS: u64 = 15 * 60_000;
const RECOMMEND_MS: u64 = 24 * 60 * 60_000;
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
    since(account).map_or(0, |start| start.saturating_add(AVOID_MS))
}

pub(crate) fn recommended(account: &Value, at: u64) -> bool {
    since(account).is_some_and(|start| at < start.saturating_add(RECOMMEND_MS))
}

pub(crate) fn annotate(view: &mut Value, account: &Value, at: u64) {
    if recommended(account, at) {
        let until = avoid_until(account);
        view["suspected"] = json!(until > at);
        view["suspect_until"] = json!(until);
        view["resubscribe_recommended"] = json!(true);
        view["resubscribe_until"] = json!(
            since(account)
                .unwrap_or_default()
                .saturating_add(RECOMMEND_MS)
        );
    }
}

pub(crate) fn is_suspect_sub_id(account: &Value, sub_id: &str) -> bool {
    account["dot_suspect_sub_ids"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|item| item.as_str() == Some(sub_id)))
}

pub(crate) fn mark_alive(account: &mut Value, at: u64) {
    if let Some(fields) = account.as_object_mut() {
        fields.remove("dot_suspect_at");
        fields.remove("dot_suspect_sub_ids");
        fields.insert("dot_last_live_at".into(), json!(at));
    }
}

#[cfg(test)]
pub(crate) fn mark_suspect(account: &mut Value, task: &Value, at: u64) {
    mark_suspect_with_subs(account, task, at, Vec::new());
}

fn apply_suspect(account: &mut Value, at: u64, sub_ids: Vec<String>) {
    account["dot_suspect_at"] = json!(at);
    let mut merged = account["dot_suspect_sub_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    for id in sub_ids {
        if !merged.iter().any(|existing| existing == &id) {
            merged.push(id);
        }
    }
    if merged.len() > 8 {
        let drop_count = merged.len() - 8;
        merged.drain(0..drop_count);
    }
    if !merged.is_empty() {
        account["dot_suspect_sub_ids"] = json!(merged);
    }
}

pub(crate) fn mark_suspect_with_subs(
    account: &mut Value,
    task: &Value,
    at: u64,
    sub_ids: Vec<String>,
) {
    if avoid_until(account) > at
        || account["dot_last_live_at"].as_u64().is_some_and(|alive| {
            alive >= task["last_claim_reminder_at"].as_u64().unwrap_or_default()
        })
    {
        return;
    }
    apply_suspect(account, at, sub_ids);
}

pub(crate) fn mark_stalled_suspect_with_subs(
    account: &mut Value,
    claim_start: u64,
    at: u64,
    sub_ids: Vec<String>,
) {
    if avoid_until(account) > at
        || account["dot_last_live_at"]
            .as_u64()
            .is_some_and(|alive| alive > claim_start)
    {
        return;
    }
    apply_suspect(account, at, sub_ids);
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
        && task["claim_reminders"]
            .as_u64()
            .is_some_and(|tier| tier >= 2)
        && task["last_claim_reminder_at"]
            .as_u64()
            .is_some_and(|last| at.saturating_sub(last) >= AFTER_REMINDER_MS)
        && slot_start(task)
            .is_some_and(|start| at.saturating_sub(start) >= delay.saturating_mul(1000))
}
