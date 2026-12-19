use super::recovery::claimable_at;
use crate::{Tx, events, ident, text};
use anyhow::Result;
use serde_json::{Value, json};

const FIRST_REMINDER_MS: u64 = 90_000;
const SECOND_REMINDER_MS: u64 = 240_000;
const AUTO_COOLDOWN_MS: u64 = 900_000;
const AUTO_COOLDOWN_REASON: &str = "auto_unclaimed_cooldown";
const UNCLAIMED_LIMIT: u64 = 2;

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
        && account["cooldown_reason"] == AUTO_COOLDOWN_REASON
        && let Some(fields) = account.as_object_mut()
    {
        fields.remove("cooldown_reason");
    }
}

pub(super) fn record_claim(tx: &mut Tx<'_>, task: &Value, epoch: u64) -> Result<()> {
    let key = format!("acct:{}", text(task, "slot_id")?);
    let mut account = tx.require(&key)?;
    reset_unclaimed(&mut account, epoch);
    tx.put(&key, &account)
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
        extend_cooldown(&mut account, epoch.saturating_add(AUTO_COOLDOWN_MS));
        account["cooldown_reason"] = json!(AUTO_COOLDOWN_REASON);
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
    let elapsed = claimable_at(task).map_or(0, |ready| epoch.saturating_sub(ready));
    if elapsed >= SECOND_REMINDER_MS {
        2
    } else if elapsed >= FIRST_REMINDER_MS {
        1
    } else {
        0
    }
}

pub(super) fn notify_if_due(tx: &mut Tx<'_>, task: &mut Value, epoch: u64) -> Result<()> {
    let deferred = task["defer_notify"] == true;
    if deferred && task["available_at"].as_u64().unwrap_or_default() > epoch {
        return Ok(());
    }
    let tier = reminder_tier(task, epoch);
    let previous = task["claim_reminders"].as_u64().unwrap_or_default();
    if !deferred && tier <= previous {
        return Ok(());
    }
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
