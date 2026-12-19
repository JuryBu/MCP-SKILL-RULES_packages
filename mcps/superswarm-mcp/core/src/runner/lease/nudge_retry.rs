use anyhow::Result;
use serde_json::{Value, json};

use super::super::{approval, presence};
use super::{Gate, Progress, Runner, Slot, Tx, gate, task_lease, text};

const RETRY_COOLDOWN_MS: u64 = 5_000;

pub(super) fn is_current(task: &Value, sequence: u64) -> bool {
    task["last_auto_nudge_seq"] == sequence
        && task["message_seq"] == sequence
        && task["last_auto_nudge_at"].as_u64().is_some_and(|issued| {
            crate::lifecycle::last_activity_at(task).is_some_and(|last| last < issued)
        })
}

fn nudge_steer(task: &Value, sequence: u64) -> bool {
    task["steers"].as_array().is_some_and(|steers| {
        steers.iter().any(|steer| {
            steer["message_seq"] == sequence
                && steer["delivery_route"] == "follow_up"
                && steer["delivery_mode"] == "auto"
        })
    })
}

pub(super) fn queued(task: &Value, sequence: u64) -> bool {
    task["auto_nudge_retry"]["queued_seq"] == sequence
}

pub(super) fn allows_send(task: &Value, sequence: u64, session_gen: u64) -> bool {
    if !queued(task, sequence) {
        return true;
    }
    let retry = &task["auto_nudge_retry"];
    retry["lease_generation"] == task["lease_generation"]
        && retry["session_gen"] == session_gen
        && is_current(task, sequence)
        && nudge_steer(task, sequence)
}

pub(super) fn withdraw(task: &mut Value, sequence: u64, op_id: Option<&str>) -> bool {
    let Some(steer) = task["steers"].as_array_mut().and_then(|steers| {
        steers.iter_mut().find(|steer| {
            steer["message_seq"] == sequence && op_id.is_none_or(|op_id| steer["op_id"] == op_id)
        })
    }) else {
        return false;
    };
    steer["delivery_route"] = json!("nudge_withdrawn");
    true
}

pub(super) fn record_failure(task: &mut Value, operation: &Gate, request: &Progress, at: u64) {
    if request.retryable != true
        || request.reason_code != "SLOT_NOT_AVAILABLE"
        || request.page_open == true
        || operation.expires_at <= at
    {
        return;
    }
    record_unsent(
        task,
        request.attempt.message_seq,
        request.session_gen,
        Some(operation),
        at,
    );
}

pub(super) fn record_unsent(
    task: &mut Value,
    sequence: u64,
    session_gen: u64,
    operation: Option<&Gate>,
    at: u64,
) {
    let last_dispatch = task["runner_last_dispatch_seq"].as_u64();
    let unsent = match operation {
        Some(entry) => {
            entry.route == "follow_up"
                && entry.session_gen == session_gen
                && entry.send_permitted_at.is_none()
                && matches!(entry.stage.as_str(), "reserved" | "dispatching")
                && last_dispatch == Some(sequence)
        }
        None => {
            last_dispatch.is_some_and(|last| last < sequence)
                && task["runner_gates"][sequence.to_string().as_str()].is_null()
        }
    };
    if !unsent
        || task["last_auto_nudge_session_gen"] != session_gen
        || task["runner_approval"]["lease_generation"] != task["lease_generation"]
        || !task["lease_expires_at"]
            .as_u64()
            .is_some_and(|end| end > at)
        || !is_current(task, sequence)
        || !nudge_steer(task, sequence)
        || !task["auto_nudge_count"]
            .as_u64()
            .is_some_and(|count| count > 0 && count < approval::NUDGE_LIMIT)
        || task["runner_approval"]["outcome"] != "finished_without_complete"
        || task["approval_blocked_follow_up"] == sequence
    {
        return;
    }
    task["auto_nudge_retry"] = json!({
        "source_seq": sequence,
        "reserved": operation.is_some(),
        "lease_generation": task["lease_generation"],
        "session_gen": session_gen,
        "ready_at": at.saturating_add(RETRY_COOLDOWN_MS)
    });
}

pub(super) fn prepare<'task>(
    tx: &Tx<'_>,
    task: &Value,
    other_tasks: impl Iterator<Item = &'task Value>,
    at: u64,
) -> Result<Option<Value>> {
    let retry = &task["auto_nudge_retry"];
    let Some(source) = retry["source_seq"].as_u64() else {
        return Ok(None);
    };
    let queued = retry["queued_seq"].as_u64();
    let runner = Runner::load(tx, text(task, "runner_id")?)?;
    let same_live_lease = retry["lease_generation"] == task["lease_generation"]
        && task["lease_expires_at"]
            .as_u64()
            .is_some_and(|end| end > at)
        && runner
            .as_ref()
            .is_some_and(|runner| retry["session_gen"] == runner.session_gen);
    if let Some(sequence) = queued {
        if (!same_live_lease || !is_current(task, sequence))
            && nudge_steer(task, sequence)
            && gate(task, sequence)?.is_none_or(|gate| gate.send_permitted_at.is_none())
        {
            let mut updated = task.clone();
            if withdraw(&mut updated, sequence, None) {
                if updated["runner_approval"]["outcome"] == "finished_without_complete" {
                    updated["runner_approval"]["nudge_status"] = json!("not_sent");
                }
                return Ok(Some(updated));
            }
        }
        return Ok(None);
    }
    let still_unsent = match gate(task, source)? {
        Some(entry) => {
            retry["reserved"] == true
                && task["runner_last_dispatch_seq"] == source
                && entry.stage == "busy_pending"
                && entry.send_permitted_at.is_none()
                && retry["session_gen"] == entry.session_gen
        }
        None => {
            retry["reserved"] == false
                && task["runner_last_dispatch_seq"]
                    .as_u64()
                    .is_some_and(|last| last < source)
        }
    };
    if !same_live_lease
        || !still_unsent
        || !is_current(task, source)
        || task["runner_approval"]["outcome"] != "finished_without_complete"
        || task["runner_approval"]["nudge_status"] != "not_sent"
    {
        let mut updated = task.clone();
        updated["auto_nudge_retry"] = Value::Null;
        return Ok(Some(updated));
    }
    let Some(runner) = runner.filter(|runner| runner.admitted(at)) else {
        return Ok(None);
    };
    if !retry["ready_at"].as_u64().is_some_and(|ready| ready <= at) {
        return Ok(None);
    }
    let slot_id = text(task, "slot_id")?;
    let slot = Slot::load(tx, slot_id)?;
    if slot.page_busy()
        || !slot.holds(&runner.runner_id, &task_lease(task)?)
        || task["slot_fence_gen"] != slot.slot_fence_gen
        || !runner
            .slots
            .iter()
            .any(|report| report.slot_id == slot_id && report.state == "ready")
        || presence::account_enabled(tx, slot_id, at)?.is_none()
    {
        return Ok(None);
    }
    if approval::holds_page(task, &runner, at) {
        return Ok(None);
    }
    let mut inspecting = 0;
    for other in other_tasks {
        if approval::holds_page(other, &runner, at) {
            if other["slot_id"] == slot_id {
                return Ok(None);
            }
            inspecting += 1;
        }
    }
    if !super::page_capacity(tx, &runner, inspecting)? {
        return Ok(None);
    }
    let mut updated = task.clone();
    let status = approval::nudge(tx, &mut updated, at, true)?;
    if status == "deferred" {
        return Ok(None);
    }
    if status == "queued" {
        updated["auto_nudge_retry"]["queued_seq"] = updated["last_auto_nudge_seq"].clone();
    } else {
        updated["auto_nudge_retry"] = Value::Null;
    }
    updated["runner_approval"]["nudge_status"] = json!(status);
    Ok(Some(updated))
}
