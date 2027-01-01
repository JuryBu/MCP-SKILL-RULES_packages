use crate::{App, Tx, events, ident, local, now, uid};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;

mod process;
#[cfg(test)]
mod tests;

const DEFAULT_COOLDOWN_SEC: u64 = 4 * 3600;
const UNCERTAIN_COOLDOWN_SEC: u64 = 12 * 3600;
const SCAN_MS: u64 = 60_000;
const SUBSCRIPTION_GRACE_MS: u64 = 120_000;

#[derive(Clone, Debug)]
pub(crate) struct WakeCommand {
    pub(crate) slot: String,
    pub(crate) reason: String,
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
    attempt_id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SendState {
    Sent,
    NotSent,
    Uncertain,
}

impl SendState {
    fn label(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::NotSent => "not_sent",
            Self::Uncertain => "uncertain",
        }
    }
}

fn wake_key(slot: &str) -> String {
    format!("dot_wake_last:{slot}")
}

fn attempt_key(slot: &str) -> String {
    format!("dot_wake_attempt:{slot}")
}

fn program<'config>(section: &'config Value, slot: &str) -> Option<&'config str> {
    if !ident(slot)
        || section["enabled"] != true
        || !section["slots"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item == slot))
    {
        return None;
    }
    section["command"]
        .as_str()
        .map(str::trim)
        .filter(|cmd| !cmd.is_empty())
}

fn cooldown_ms(section: &Value, state: &str) -> u64 {
    let success = section["cooldown_sec"]
        .as_u64()
        .unwrap_or(DEFAULT_COOLDOWN_SEC)
        .max(3600);
    match state {
        "sent" => success,
        "not_sent" => section["not_sent_cooldown_sec"]
            .as_u64()
            .unwrap_or(1800)
            .clamp(1800, 3600),
        _ => success.max(UNCERTAIN_COOLDOWN_SEC),
    }
    .saturating_mul(1000)
}

fn last_attempt(tx: &Tx<'_>, slot: &str) -> Result<Option<Value>> {
    let Some(at) = tx.get(&wake_key(slot))?.and_then(|value| value.as_u64()) else {
        return Ok(None);
    };
    Ok(Some(
        tx.get(&attempt_key(slot))?
            .filter(|attempt| attempt["reserved_at"] == at)
            .unwrap_or_else(|| json!({"reserved_at":at,"state":"legacy"})),
    ))
}

fn cooldown_until(section: &Value, attempt: &Value) -> u64 {
    let since = attempt["reserved_at"]
        .as_u64()
        .unwrap_or_default()
        .max(attempt["finished_at"].as_u64().unwrap_or_default());
    since.saturating_add(cooldown_ms(
        section,
        attempt["state"].as_str().unwrap_or_default(),
    ))
}

pub(super) fn status(tx: &Tx<'_>, config: &Value, slot: &str, at: u64) -> Result<Value> {
    let section = &config["dot_wake"];
    let configured = program(section, slot).is_some();
    let Some(attempt) = last_attempt(tx, slot)? else {
        return Ok(json!({"configured":configured}));
    };
    let mut state = match attempt["state"].as_str() {
        Some(valid @ ("sent" | "not_sent" | "reserved" | "sending" | "legacy")) => valid,
        _ => "uncertain",
    };
    if matches!(state, "reserved" | "sending")
        && at.saturating_sub(attempt["reserved_at"].as_u64().unwrap_or_default()) > SCAN_MS
    {
        state = "uncertain";
    }
    Ok(json!({
        "configured":configured,"state":state,"reserved_at":attempt["reserved_at"],
        "finished_at":attempt["finished_at"],"cooldown_until":cooldown_until(section, &attempt)
    }))
}

fn is_eligible(tx: &Tx<'_>, account: &Value, slot: &str, reason: &str, at: u64) -> Result<bool> {
    if account["principal_id"] != slot || account["provider"] != "dot" || account["enabled"] != true
    {
        return Ok(false);
    }
    if reason == "no_subscription" {
        let Some(queue) = account["queue"].as_str() else {
            return Ok(false);
        };
        let missing = events::missing_dot_subscription_since(tx, slot, queue, at)?;
        if !missing.is_some_and(|since| at.saturating_sub(since) >= SUBSCRIPTION_GRACE_MS)
            || tx
                .active_tasks()?
                .iter()
                .any(|task| task["slot_id"] == slot && task["internal_phase"] == "claimed_by_model")
        {
            return Ok(false);
        }
    }
    local::pool::dot_wake_allowed(tx, account, at)
}

pub(crate) fn due_slots(app: &App, tx: &Tx<'_>, at: u64) -> Result<Vec<String>> {
    let section = &app.config["dot_wake"];
    let mut due = Vec::new();
    let Some(slots) = section["slots"]
        .as_array()
        .filter(|_| section["enabled"] == true)
    else {
        return Ok(due);
    };
    if app
        .dot_wake_scan
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |previous| {
            (previous == 0 || at < previous || at - previous >= SCAN_MS).then_some(at)
        })
        .is_err()
    {
        return Ok(due);
    }
    for slot in slots.iter().filter_map(Value::as_str) {
        if program(section, slot).is_some()
            && last_attempt(tx, slot)?.is_none_or(|last| at >= cooldown_until(section, &last))
            && let Some(account) = tx.get(&format!("acct:{slot}"))?
            && is_eligible(tx, &account, slot, "no_subscription", at)?
        {
            due.push(slot.to_owned());
        }
    }
    Ok(due)
}

pub(crate) fn claim_if_due(
    tx: &mut Tx<'_>,
    config: &Value,
    slot: &str,
    reason: &str,
    at: u64,
) -> Result<Option<WakeCommand>> {
    let section = &config["dot_wake"];
    let Some(program) = program(section, slot) else {
        return Ok(None);
    };
    if last_attempt(tx, slot)?.is_some_and(|last| at < cooldown_until(section, &last)) {
        return Ok(None);
    }
    let Some(account) = tx.get(&format!("acct:{slot}"))? else {
        return Ok(None);
    };
    if !is_eligible(tx, &account, slot, reason, at)? {
        return Ok(None);
    }
    let args = section["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|arg| arg.replace("{slot}", slot).replace("{reason}", reason))
        .collect();
    let attempt_id = uid("wake_");
    tx.put(&wake_key(slot), &json!(at))?;
    tx.put(
        &attempt_key(slot),
        &json!({"attempt_id":attempt_id,"state":"reserved","reserved_at":at,"reason":reason,
                "queue":account["queue"],"suspect_at":account["dot_suspect_updated_at"]}),
    )?;
    Ok(Some(WakeCommand {
        slot: slot.to_owned(),
        reason: reason.to_owned(),
        program: program.to_owned(),
        args,
        attempt_id,
    }))
}

fn begin(tx: &mut Tx<'_>, cmd: &WakeCommand, at: u64) -> Result<bool> {
    let Some(mut current) = last_attempt(tx, &cmd.slot)? else {
        return Ok(false);
    };
    if current["attempt_id"] != cmd.attempt_id || current["state"] != "reserved" {
        return Ok(false);
    }
    let account = tx.get(&format!("acct:{}", cmd.slot))?.unwrap_or_default();
    if current["queue"] != account["queue"]
        || at.saturating_sub(current["reserved_at"].as_u64().unwrap_or_default()) > SCAN_MS
        || !is_eligible(tx, &account, &cmd.slot, &cmd.reason, at)?
        || (cmd.reason != "no_subscription"
            && (current["suspect_at"] != account["dot_suspect_updated_at"]
                || account["dot_reprobe_immediate"] == true))
    {
        current["state"] = json!("not_sent");
        current["finished_at"] = json!(at);
        tx.put(&attempt_key(&cmd.slot), &current)?;
        return Ok(false);
    }
    current["state"] = json!("sending");
    tx.put(&attempt_key(&cmd.slot), &current)?;
    Ok(true)
}

fn finish(app: &App, cmd: &WakeCommand, state: SendState, at: u64) -> Result<bool> {
    let applied = app.write(|tx| {
        let Some(mut current) = last_attempt(tx, &cmd.slot)? else {
            return Ok(false);
        };
        if current["attempt_id"] != cmd.attempt_id || current["state"] != "sending" {
            return Ok(false);
        }
        current["state"] = json!(state.label());
        current["finished_at"] = json!(at);
        tx.put(&attempt_key(&cmd.slot), &current)?;
        Ok(true)
    })?;
    if applied {
        app.dot_diag.record(
            &cmd.slot,
            if state == SendState::Sent {
                "wake_triggered"
            } else {
                "wake_failed"
            },
            None,
            Some(&format!("{} {}", cmd.reason, state.label())),
            at,
        );
    }
    Ok(applied)
}

fn run(app: &App, cmd: &WakeCommand, execute: impl FnOnce(&WakeCommand) -> SendState) {
    if app
        .write(|tx| begin(tx, cmd, now()))
        .is_ok_and(|ready| ready)
    {
        let state = execute(cmd);
        if finish(app, cmd, state, now()).is_err() {
            app.dot_diag.record(
                &cmd.slot,
                "wake_failed",
                None,
                Some("receipt_not_saved"),
                now(),
            );
        }
    }
}

pub(crate) fn spawn_async(app: App, cmd: WakeCommand) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn_blocking(move || run(&app, &cmd, process::execute));
    } else {
        run(&app, &cmd, |_| SendState::NotSent);
    }
}
