use super::{doorbell, io, lease_elapsed, recovery::StopReason};
use crate::{App, Tx, events, ident, text};
use anyhow::Result;
use serde_json::{Value, json};

const FIRST_REMINDER_MS: u64 = 90_000;
const SECOND_REMINDER_MS: u64 = 240_000;
const AUTO_COOLDOWN_MS: u64 = 900_000;
const AUTO_COOLDOWN_REASON: &str = "auto_unclaimed_cooldown";
const UNCLAIMED_LIMIT: u64 = 2;
const STALLED_COOLDOWN_REASON: &str = "auto_stalled_cooldown";
const STALLED_LIMIT: u64 = 2;

#[cfg(test)]
mod tests;

fn reset_generation(account: &Value) -> u64 {
    account["unclaimed_reset_generation"]
        .as_u64()
        .unwrap_or_default()
}

pub(crate) fn reset_unclaimed(account: &mut Value, epoch: u64) {
    account["consecutive_unclaimed"] = json!(0);
    account["unclaimed_reset_seq"] =
        json!(account["last_assigned_seq"].as_u64().unwrap_or_default());
    account["unclaimed_reset_at"] = json!(epoch);
    account["unclaimed_reset_generation"] = json!(reset_generation(account).saturating_add(1));
}

fn extend_cooldown(account: &mut Value, until: u64) -> bool {
    if until <= account["cooldown_until"].as_u64().unwrap_or_default() {
        return false;
    }
    account["cooldown_until"] = json!(until);
    if let Some(fields) = account.as_object_mut() {
        fields.remove("stride_pass");
    }
    true
}

pub(crate) fn record_cooldown(account: &mut Value, until: u64) {
    if extend_cooldown(account, until)
        && matches!(
            account["cooldown_reason"].as_str(),
            Some(AUTO_COOLDOWN_REASON | STALLED_COOLDOWN_REASON)
        )
        && let Some(fields) = account.as_object_mut()
    {
        fields.remove("cooldown_reason");
    }
}

pub(super) fn record_claim(tx: &mut Tx<'_>, task: &Value, epoch: u64) -> Result<()> {
    let key = format!("acct:{}", text(task, "slot_id")?);
    let mut account = tx.require(&key)?;
    doorbell::mark_alive_on_claim(&mut account, text(task, "id")?, epoch);
    reset_unclaimed(&mut account, epoch);
    tx.put(&key, &account)
}

fn stalled_slot(task: &Value) -> Option<&str> {
    if task["provider"] != "dot" || crate::sampling::is_sample(task) || !task["claimed_at"].is_u64()
    {
        return None;
    }
    task["slot_id"].as_str().filter(|slot| ident(slot))
}

fn stalled_key(slot: &str) -> String {
    format!("stalled:dot:{slot}")
}

fn stalled_generation(record: &Value) -> u64 {
    record["reset_generation"].as_u64().unwrap_or_default()
}

fn current_stalled_claim(record: &Value, task: &Value) -> bool {
    if let Some(generation) = task.get("stalled_generation") {
        return generation.as_u64() == Some(stalled_generation(record));
    }
    record["reset_at"]
        .as_u64()
        .is_none_or(|reset_at| task["claimed_at"].as_u64().is_some_and(|at| at > reset_at))
}

fn activity_since_manual_reset(record: &Value, task: &Value) -> bool {
    if let Some(generation) = task.get("stalled_generation") {
        let manual = record["manual_reset_generation"]
            .as_u64()
            .unwrap_or_default();
        return generation
            .as_u64()
            .is_some_and(|generation| (manual..=stalled_generation(record)).contains(&generation));
    }
    record["manual_reset_at"]
        .as_u64()
        .is_none_or(|reset_at| task["claimed_at"].as_u64().is_some_and(|at| at > reset_at))
}

fn reset_stalled_record(record: &mut Value, epoch: u64) {
    record["consecutive_stalled"] = json!(0);
    record["reset_generation"] = json!(stalled_generation(record).saturating_add(1));
    record["reset_at"] = json!(epoch);
}

pub(crate) fn reset_stalled(tx: &mut Tx<'_>, slot: &str, epoch: u64) -> Result<()> {
    let key = stalled_key(slot);
    let mut record = tx.get(&key)?.unwrap_or_else(|| json!({}));
    reset_stalled_record(&mut record, epoch);
    record["manual_reset_generation"] = json!(stalled_generation(&record));
    record["manual_reset_at"] = json!(epoch);
    record["last_activity_at"] = json!(epoch);
    tx.put(&key, &record)
}

pub(super) fn stamp_stalled_claim(tx: &Tx<'_>, task: &mut Value) -> Result<()> {
    if let Some(slot) = stalled_slot(task) {
        let record = tx.get(&stalled_key(slot))?.unwrap_or_default();
        task["stalled_generation"] = json!(stalled_generation(&record));
    }
    Ok(())
}

pub(crate) fn reset_stalled_on_activity(tx: &mut Tx<'_>, task: &Value, epoch: u64) -> Result<()> {
    let Some(slot) = stalled_slot(task) else {
        return Ok(());
    };
    let key = stalled_key(slot);
    let mut record = tx.get(&key)?.unwrap_or_else(|| json!({}));
    if activity_since_manual_reset(&record, task) {
        reset_stalled_record(&mut record, epoch);
        record["last_activity_at"] = json!(epoch);
        tx.put(&key, &record)?;
    }
    let acct_key = format!("acct:{slot}");
    if let Some(mut account) = tx.get(&acct_key)?
        && account.get("dot_reprobe_pending_task_id").is_some()
    {
        doorbell::clear_pending_reprobe(&mut account);
        tx.put(&acct_key, &account)?;
    }
    Ok(())
}

pub(crate) fn stalled_activity_after(tx: &Tx<'_>, slot: &str, claim_start: u64) -> Result<bool> {
    if !ident(slot) {
        return Ok(false);
    }
    Ok(tx
        .get(&stalled_key(slot))?
        .and_then(|record| record["last_activity_at"].as_u64())
        .is_some_and(|at| at > claim_start))
}

fn has_lease_signal(value: &Value, stamp: Option<u64>, claimed_at: u64) -> bool {
    !value.is_null() && stamp.is_none_or(|at| at >= claimed_at)
}

pub(crate) fn claim_start_at(task: &Value) -> Option<u64> {
    let claimed_at = task["claimed_at"].as_u64()?;
    Some(
        task["lease_recovered_at"]
            .as_u64()
            .unwrap_or(claimed_at)
            .max(claimed_at),
    )
}

pub(crate) fn has_no_claim_activity(app: &App, tx: &Tx<'_>, task: &Value) -> Result<bool> {
    let Some(id) = task["id"].as_str().filter(|id| ident(id)) else {
        return Ok(false);
    };
    let Some(claimed_at) = task["claimed_at"].as_u64() else {
        return Ok(false);
    };
    if has_lease_signal(
        &task["last_heartbeat_at"],
        task["last_heartbeat_at"].as_u64(),
        claimed_at,
    ) || has_lease_signal(
        &task["progress"],
        task["progress"]["at"].as_u64(),
        claimed_at,
    ) || io::last_activity_at(task).is_some()
        || task["dot_had_io_activity"] == true
        || StopReason::has_release_output(task)
        || !task["verified_runtime"].is_null()
        || app.workspace_reads.has_any_read(id)
        || tx.file_busy(task)
        || app.workspace_read_busy(id)?
    {
        return Ok(false);
    }
    let upload_prefix = format!("workspace_upload:{id}:");
    Ok(tx.page(&upload_prefix, &upload_prefix, 1)?.is_empty())
}

fn record_stalled_inner(
    tx: &mut Tx<'_>,
    task: &Value,
    epoch: u64,
    require_elapsed: bool,
) -> Result<bool> {
    let (Some(slot), Some(claimed_at)) = (stalled_slot(task), task["claimed_at"].as_u64()) else {
        return Ok(false);
    };
    if (require_elapsed && !lease_elapsed(task, epoch))
        || has_lease_signal(
            &task["last_heartbeat_at"],
            task["last_heartbeat_at"].as_u64(),
            claimed_at,
        )
        || has_lease_signal(
            &task["progress"],
            task["progress"]["at"].as_u64(),
            claimed_at,
        )
        || io::last_activity_at(task).is_some()
        || task["dot_had_io_activity"] == true
        || StopReason::has_release_output(task)
        || !task["verified_runtime"].is_null()
    {
        return Ok(false);
    }
    if let Some(id) = task["id"].as_str().filter(|id| ident(id)) {
        let upload_prefix = format!("workspace_upload:{id}:");
        if !tx.page(&upload_prefix, &upload_prefix, 1)?.is_empty() {
            return Ok(false);
        }
    }
    let account_key = format!("acct:{slot}");
    let Some(mut account) = tx
        .get(&account_key)?
        .filter(|account| account["provider"] == "dot")
    else {
        return Ok(false);
    };
    let key = stalled_key(slot);
    let mut record = tx.get(&key)?.unwrap_or_else(|| json!({}));
    if !current_stalled_claim(&record, task) {
        return Ok(false);
    }
    let count = record["consecutive_stalled"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(1);
    if count >= STALLED_LIMIT {
        if extend_cooldown(&mut account, epoch.saturating_add(AUTO_COOLDOWN_MS)) {
            account["cooldown_reason"] = json!(STALLED_COOLDOWN_REASON);
            tx.put(&account_key, &account)?;
        }
        reset_stalled_record(&mut record, epoch);
    } else {
        record["consecutive_stalled"] = json!(count);
    }
    tx.put(&key, &record)?;
    Ok(true)
}

pub(super) fn record_stalled(tx: &mut Tx<'_>, task: &Value, epoch: u64) -> Result<()> {
    let _ = record_stalled_inner(tx, task, epoch, true)?;
    Ok(())
}

pub(crate) fn record_stalled_first_report(
    tx: &mut Tx<'_>,
    task: &Value,
    epoch: u64,
) -> Result<bool> {
    record_stalled_inner(tx, task, epoch, false)
}

pub(super) fn record_retry(tx: &Tx<'_>, task: &mut Value, epoch: u64, delay: u64) -> Result<()> {
    let account = tx.require(&format!("acct:{}", text(task, "slot_id")?))?;
    task["retry_unclaimed_generation"] = json!(reset_generation(&account));
    task["available_at"] = json!(epoch.saturating_add(1000 * delay));
    task["defer_notify"] = json!(delay > 0);
    task["claim_reminders"] = json!(0);
    task["last_claim_reminder_at"] = Value::Null;
    Ok(())
}

fn can_count(account: &Value, task: &Value) -> bool {
    if let Some(generation) = task["retry_unclaimed_generation"].as_u64() {
        return generation == reset_generation(account);
    }
    let reset_seq = account["unclaimed_reset_seq"].as_u64().unwrap_or_default();
    if let Some(assigned) = task["assigned_seq"]
        .as_u64()
        .filter(|sequence| *sequence > 0)
    {
        return assigned > reset_seq;
    }
    reset_seq == 0 && reset_generation(account) == 0 && !account["unclaimed_reset_at"].is_u64()
}

pub(super) fn record_unclaimed(tx: &mut Tx<'_>, task: &Value, epoch: u64) -> Result<()> {
    let Some(slot) = task["slot_id"].as_str().filter(|slot| ident(slot)) else {
        return Ok(());
    };
    let key = format!("acct:{slot}");
    let Some(mut account) = tx.get(&key)?.filter(Value::is_object) else {
        return Ok(());
    };
    if !can_count(&account, task) {
        return Ok(());
    }
    let count = account["consecutive_unclaimed"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(1);
    if count >= UNCLAIMED_LIMIT {
        if extend_cooldown(&mut account, epoch.saturating_add(AUTO_COOLDOWN_MS)) {
            account["cooldown_reason"] = json!(AUTO_COOLDOWN_REASON);
        }
        reset_unclaimed(&mut account, epoch);
    } else {
        account["consecutive_unclaimed"] = json!(count);
    }
    tx.put(&key, &account)
}

fn reminder_tier(task: &Value, epoch: u64) -> u64 {
    if task["provider"] != "dot" {
        return 0;
    }
    let elapsed = doorbell::slot_start(task).map_or(0, |ready| epoch.saturating_sub(ready));
    if elapsed >= SECOND_REMINDER_MS {
        2
    } else if elapsed >= FIRST_REMINDER_MS {
        1
    } else {
        0
    }
}

pub(super) fn notification_due(task: &Value, epoch: u64) -> bool {
    if task["defer_notify"] == true {
        return task["available_at"].as_u64().unwrap_or_default() <= epoch;
    }
    reminder_tier(task, epoch) > task["claim_reminders"].as_u64().unwrap_or_default()
}

pub(super) fn notify_if_due(tx: &mut Tx<'_>, task: &mut Value, epoch: u64) -> Result<()> {
    if !notification_due(task, epoch) {
        return Ok(());
    }
    let deferred = task["defer_notify"] == true;
    let tier = reminder_tier(task, epoch);
    let previous = task["claim_reminders"].as_u64().unwrap_or_default();
    if deferred {
        task["defer_notify"] = json!(false);
    }
    if tier > previous {
        task["claim_reminders"] = json!(tier);
        task["last_claim_reminder_at"] = json!(epoch);
    }
    task["revision"] = json!(task["revision"].as_u64().unwrap_or_default() + 1);
    events::enqueue(tx, task, "task.available")?;
    tx.save_task(task)
}
