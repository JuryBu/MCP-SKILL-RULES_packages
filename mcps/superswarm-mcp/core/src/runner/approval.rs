use super::{Credentials, Http, LeaseRef, check_id, lease, presence, reply, session};
use crate::{App, Tx, now, phase};
use anyhow::{Result, anyhow, ensure};
use axum::{
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, header},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LEASE_FLOOR_MS: u64 = 120_000;
const MAX_EXTENSIONS: u64 = 3;
pub(super) const PAGE_RESERVATION_MS: u64 = 90_000;
const NUDGE_COOLDOWN_MS: u64 = 180_000;
pub(super) const NUDGE_LIMIT: u64 = 2;
const NUDGE_MIN_REMAINING_MS: u64 = 900_000;
const NUDGE_EXTEND_TO_MS: u64 = 1_200_000;
const MAX_NUDGE_LEASE_EXTENDS: u64 = 2;
const GENERATING_MIN_REMAINING_MS: u64 = 900_000;
const GENERATING_EXTEND_MS: u64 = 900_000;
const MAX_GENERATING_EXTENDS: u64 = 4;
const IO_MIN_WINDOW_MS: u64 = 30_000;
const IO_MAX_WINDOW_MS: u64 = 300_000;
const IO_MAX_CREDIT_MS: u64 = 1_800_000;
const NUDGE: &str = "原任务尚未收到交卷回执。请沿用当前任务和租约，先检查补充消息；若已完成，请将现有答复或 Canvas 成果按原要求交回并调用 complete_task，不要重做或重复提交。若仍在工作，请汇报进度；若确实受阻，请报告原因并按原规则退回。";

fn released_key(task: &Value) -> Option<String> {
    task["id"]
        .as_str()
        .map(|id| format!("approval_probe_released:{id}"))
}

fn probe_released(tx: &Tx<'_>, task: &Value, pending: &Value) -> bool {
    let Some(key) = released_key(task) else {
        return false;
    };
    let Ok(Some(record)) = tx.get(&key) else {
        return false;
    };
    record["session_gen"] == pending["session_gen"]
        && record["lease_generation"] == pending["lease_generation"]
        && record["at"] == pending["at"]
        && record["heartbeat_seq"] == pending["heartbeat_seq"]
}

pub(super) fn holds_page(tx: &Tx<'_>, task: &Value, runner: &super::Runner, at: u64) -> bool {
    let pending = &task["approval_probe_pending"];
    task["runner_id"] == runner.runner_id
        && phase(task) == "claimed_by_model"
        && task["lease_expires_at"]
            .as_u64()
            .is_some_and(|expiry| expiry > at)
        && pending["session_gen"]
            .as_u64()
            .is_some_and(|session| runner.same_boot(session))
        && pending["lease_generation"] == task["lease_generation"]
        && pending["at"]
            .as_u64()
            .is_some_and(|issued| issued <= at && at - issued < PAGE_RESERVATION_MS)
        && !probe_released(tx, task, pending)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Clear,
    WaitingApproval,
    AutoApproved,
    FinishedWithoutComplete,
    PlatformTransientError,
    PolicyRefusal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ClearReason {
    Generating,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Report {
    session_gen: u64,
    task_id: String,
    lease_generation: u64,
    slot_id: String,
    outcome: Outcome,
    approval_kind: Value,
    #[serde(default)]
    pub(super) clear_reason: Option<ClearReason>,
}

impl Report {
    fn validate(&self) -> Result<()> {
        check_id(&self.task_id)?;
        check_id(&self.slot_id)?;
        let valid = match self.outcome {
            Outcome::Clear
            | Outcome::FinishedWithoutComplete
            | Outcome::PlatformTransientError
            | Outcome::PolicyRefusal => self.approval_kind.is_null(),
            Outcome::WaitingApproval if self.approval_kind == "other_confirmation" => true,
            Outcome::AutoApproved | Outcome::WaitingApproval => matches!(
                self.approval_kind.as_str(),
                Some("sandbox_run_command" | "superswarm_mcp_tool" | "cloud_tool_action")
            ),
        };
        ensure!(
            valid && (self.outcome == Outcome::Clear || self.clear_reason.is_none()),
            "INVALID_REQUEST"
        );
        Ok(())
    }
}

pub(super) async fn http(
    State(app): State<App>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let bytes = body.map_err(|_| anyhow!("INVALID_REQUEST"))?;
    let json_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"));
    if !json_type || bytes.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{') {
        return Err(anyhow!("INVALID_REQUEST").into());
    }
    let request = serde_json::from_slice(&bytes).map_err(|_| anyhow!("INVALID_REQUEST"))?;
    let mut references = headers.get_all("x-approval-ref").iter();
    let reference = references
        .next()
        .map(|value| value.to_str().map_err(|_| anyhow!("INVALID_REQUEST")))
        .transpose()?;
    if references.next().is_some() || reference.is_some_and(|value| value.len() > 110) {
        return Err(anyhow!("INVALID_REQUEST").into());
    }
    Ok(reply(app.write(|tx| {
        report(tx, &credentials, request, reference, now())
    })?))
}

fn matches_pending_probe_identity(
    task: &Value,
    request: &Report,
    reference: Option<&str>,
    at: u64,
) -> Option<u64> {
    let pending = &task["approval_probe_pending"];
    let expected = match reference {
        Some(value) => pending["heartbeat_seq"]
            .as_u64()
            .is_some_and(|sequence| value == format!("probe:{sequence}")),
        None => pending["first"] == true,
    };
    if !(expected
        && pending["session_gen"] == request.session_gen
        && pending["lease_generation"] == request.lease_generation)
    {
        return None;
    }
    pending["at"]
        .as_u64()
        .filter(|issued| *issued == task["last_approval_probe_at"] && *issued <= at)
}

fn release_in_flight_probe_lock(tx: &mut Tx<'_>, task: &mut Value) -> Result<()> {
    if tx.file_busy(task) {
        if let Some(key) = released_key(task) {
            let pending = &task["approval_probe_pending"];
            tx.put(
                &key,
                &json!({
                    "session_gen": pending["session_gen"],
                    "lease_generation": pending["lease_generation"],
                    "at": pending["at"],
                    "heartbeat_seq": pending["heartbeat_seq"],
                }),
            )?;
        }
        return Ok(());
    }
    task["approval_probe_pending"] = Value::Null;
    if let Some(key) = released_key(task)
        && tx.get(&key)?.is_some()
    {
        tx.del(&key)?;
    }
    tx.save_task(task)
}

fn sync_io_window(task: &mut Value, at: u64, deadline: u64) {
    let Some(generation) = task["lease_generation"]
        .as_u64()
        .filter(|generation| *generation != 0)
    else {
        return;
    };
    let Some(io) = task.get_mut("ws_io").and_then(Value::as_object_mut) else {
        return;
    };
    let valid_last_at = io
        .get("last_at")
        .is_some_and(|value| value.is_null() || value.is_u64());
    let Some(window_ms) = io.get("window_ms").and_then(Value::as_u64) else {
        return;
    };
    let Some(left_ms) = io.get("left_ms").and_then(Value::as_u64) else {
        return;
    };
    if io.get("gen").and_then(Value::as_u64) != Some(generation)
        || !valid_last_at
        || !(IO_MIN_WINDOW_MS..=IO_MAX_WINDOW_MS).contains(&window_ms)
        || left_ms > IO_MAX_CREDIT_MS
    {
        return;
    }
    let next_window = window_ms
        .max(deadline.saturating_sub(at).min(IO_MAX_WINDOW_MS))
        .clamp(IO_MIN_WINDOW_MS, IO_MAX_WINDOW_MS);
    io.insert("window_ms".to_owned(), json!(next_window));
}

fn record_auto(task: &mut Value, generation: u64, at: u64, expires: u64) {
    let count = task["approval_auto_count"].as_u64().unwrap_or_default();
    task["approval_auto_count"] = json!(count.saturating_add(1));
    task["last_approval_activity_at"] = json!(at);
    task["approval_activity_generation"] = json!(generation);
    let extensions = task["approval_auto_extensions"]
        .as_u64()
        .unwrap_or_default();
    let floor = at.saturating_add(LEASE_FLOOR_MS);
    if extensions < MAX_EXTENSIONS && expires < floor {
        task["approval_auto_extensions"] = json!(extensions + 1);
        task["lease_expires_at"] = json!(floor);
    }
}

fn ignored() -> Value {
    json!({"ok":true,"applied":false})
}

pub(super) fn nudge_outcome(task: &Value) -> bool {
    matches!(
        task["runner_approval"]["outcome"].as_str(),
        Some("finished_without_complete" | "platform_transient_error")
    )
}

fn lease_extend_count(task: &Value, field: &str) -> u64 {
    if task["lease_extend_generation"] == task["lease_generation"] {
        task[field].as_u64().unwrap_or(0)
    } else {
        0
    }
}

fn record_lease_extend(task: &mut Value, field: &str, count: u64) {
    if task["lease_extend_generation"] != task["lease_generation"] {
        task["lease_extend_generation"] = task["lease_generation"].clone();
        task["nudge_lease_extends"] = Value::Null;
        task["generating_lease_extends"] = Value::Null;
    }
    task[field] = json!(count);
}

pub(super) fn nudge(tx: &Tx<'_>, task: &mut Value, at: u64, retry: bool) -> Result<&'static str> {
    let count = task["auto_nudge_count"].as_u64().unwrap_or_default();
    if count >= NUDGE_LIMIT {
        return Ok("manual_review");
    }
    if !retry
        && task["last_auto_nudge_at"]
            .as_u64()
            .is_some_and(|last| at.saturating_sub(last) < NUDGE_COOLDOWN_MS)
    {
        return Ok("cooldown");
    }
    if lease::next_steer(task)?.is_some() || lease::check_follow_up(tx, task, at).is_err() {
        return Ok("deferred");
    }
    let prompt = if task["runner_approval"]["outcome"] == "platform_transient_error" {
        "网页刚才出现临时错误。请在本对话继续原任务，检查已有进度与补充消息，保留已有文件和 Canvas 成果。完成后调用 complete_task 交卷，不要重复提交。"
    } else {
        NUDGE
    };
    let Some((sequence, operation)) =
        crate::local::tasks::append_steer(task, prompt, Vec::new(), "follow_up", "auto")?
    else {
        return Ok("manual_review");
    };
    task["auto_nudge_count"] = json!(count + 1);
    task["last_auto_nudge_at"] = json!(at);
    task["last_auto_nudge_seq"] = json!(sequence);
    let extends = lease_extend_count(task, "nudge_lease_extends");
    if task["provider"] == "gemini_web"
        && !crate::sampling::is_sample(task)
        && let Some(expires) = task["lease_expires_at"].as_u64()
        && expires
            .checked_sub(at)
            .is_some_and(|remaining| remaining > 0 && remaining < NUDGE_MIN_REMAINING_MS)
        && extends < MAX_NUDGE_LEASE_EXTENDS
    {
        let new_deadline = at.saturating_add(NUDGE_EXTEND_TO_MS).max(expires);
        task["lease_expires_at"] = json!(new_deadline);
        record_lease_extend(task, "nudge_lease_extends", extends + 1);
        sync_io_window(task, at, new_deadline);
    }
    tx.recovery.issue(task, sequence, &operation, at)?;
    Ok("queued")
}

fn unresolved_input(task: &Value) -> bool {
    let acknowledged = task["acknowledged_steer_seq"].as_u64().unwrap_or_default();
    let through = if !task["recovery_steers_through"].is_u64()
        && task["lease_generation"].is_u64()
        && task["steer_lease_generation"] == task["lease_generation"]
    {
        task["delivered_steer_seq"].as_u64().unwrap_or(acknowledged)
    } else {
        acknowledged
    };
    let Some(steers) = task["steers"].as_array() else {
        return false;
    };
    if steers.iter().any(|steer| {
        steer["delivery_route"] == "pending_steers"
            && steer
                .get("heartbeat_seq")
                .unwrap_or(&steer["message_seq"])
                .as_u64()
                .is_some_and(|seq| seq > through)
    }) {
        return true;
    }
    let Some(latest) = steers
        .iter()
        .rev()
        .find(|entry| entry["delivery_route"] != "nudge_withdrawn")
    else {
        return false;
    };
    if latest["delivery_route"] != "follow_up" {
        return false;
    }
    let Some(sequence) = latest["message_seq"].as_u64() else {
        return true;
    };
    let gate = &task["runner_gates"][sequence.to_string().as_str()];
    gate["op_id"] != latest["op_id"]
        || !gate["send_permitted_at"].is_u64()
        || (gate["stage"] != "prompt_sent_unconfirmed" && !gate["recovery_received_at"].is_u64())
}

fn refusal_confirmed(task: &Value, session: u64, sequence: u64) -> bool {
    let previous = &task["runner_approval"];
    previous["outcome"] == "policy_refusal"
        && previous["input_unconfirmed"] != true
        && task["policy_refusal_count"] == 1
        && previous["session_gen"] == session
        && previous["heartbeat_seq"]
            .as_u64()
            .is_some_and(|last| last < sequence)
        && previous["message_seq"] == task["message_seq"]
        && previous["lease_generation"] == task["lease_generation"]
        && previous["activity_at"].as_u64() == crate::lifecycle::last_activity_at(task)
}

pub(super) fn report(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Report,
    reference: Option<&str>,
    at: u64,
) -> Result<Value> {
    let (paired, runner) = session(tx, credentials, None, request.session_gen)?;
    request.validate()?;
    ensure!(paired.permits(&request.slot_id), "RUNNER_FORBIDDEN");
    let target = LeaseRef {
        task_id: request.task_id.clone(),
        lease_generation: request.lease_generation,
    };
    let slot = presence::Slot::load(tx, &request.slot_id)?;
    if !runner.online(at)
        || !slot.holds(&runner.runner_id, &target)
        || presence::account_enabled(tx, &request.slot_id, at)?.is_none()
    {
        return Ok(ignored());
    }
    let Some(mut task) = tx.get(&format!("task:{}", request.task_id))? else {
        return Ok(ignored());
    };
    if !lease::matches_task(
        &task,
        &runner.runner_id,
        &request.slot_id,
        slot.slot_fence_gen,
        &target,
    ) || task["mode"] != "task"
        || phase(&task) != "claimed_by_model"
        || request.lease_generation == 0
    {
        return Ok(ignored());
    }
    let Some(expires) = task["lease_expires_at"].as_u64().filter(|end| *end > at) else {
        return Ok(ignored());
    };
    let follow_up = lease::inspecting_follow_up(&task, runner.session_gen, at)?;
    let stopped = matches!(
        request.outcome,
        Outcome::FinishedWithoutComplete | Outcome::PlatformTransientError | Outcome::PolicyRefusal
    );
    if stopped
        && (follow_up.is_some()
            || reference.is_none()
            || task["provider"] != "gemini_web"
            || crate::sampling::is_sample(&task)
            || slot.page_busy()
            || !slot.find(&target).is_some_and(|hold| hold.has_chat_url))
    {
        return Ok(ignored());
    }
    if let Some(sequence) = follow_up {
        let operation = &task["runner_gates"][sequence.to_string().as_str()];
        let expected = match reference {
            Some(value) => operation["op_id"]
                .as_str()
                .is_some_and(|id| value == format!("follow_up:{id}")),
            None => task["last_approval_probe_at"].is_null() && sequence == 1,
        };
        if !expected || task["approval_reported_follow_up"] == sequence {
            return Ok(ignored());
        }
        task["approval_reported_follow_up"] = json!(sequence);
        if request.outcome != Outcome::Clear {
            task["approval_blocked_follow_up"] = json!(sequence);
        }
    } else {
        if !holds_page(tx, &task, &runner, at) {
            return Ok(ignored());
        }
        let Some(issued) = matches_pending_probe_identity(&task, &request, reference, at) else {
            return Ok(ignored());
        };
        let message_seq_changed = task["approval_probe_pending"]["message_seq"]
            != task["message_seq"].as_u64().unwrap_or_default();
        let activity = crate::lifecycle::last_activity_at(&task);
        let superseded_by_activity = activity.is_some_and(|last| {
            if stopped {
                last >= issued
            } else {
                last > issued
            }
        });
        if message_seq_changed || superseded_by_activity {
            // 同源在途探针已由执行器关页后发回报告，仅因期间出现新 steer(message_seq 递增) 或模型新活动而忽略本次结论：
            // 原子释放页锁（遇 file_busy 时落轻量释放键，绝不抛 409 吞掉唯一关页回执）。
            release_in_flight_probe_lock(tx, &mut task)?;
            return Ok(ignored());
        }
        if activity.is_none() {
            return Ok(ignored());
        }
    }
    ensure!(!tx.file_busy(&task), "TASK_IO_BUSY");
    if let Some(key) = released_key(&task)
        && tx.get(&key)?.is_some()
    {
        tx.del(&key)?;
    }
    let probe_seq = task["approval_probe_pending"]["heartbeat_seq"]
        .as_u64()
        .unwrap_or_default();
    let unconfirmed = request.outcome == Outcome::PolicyRefusal && unresolved_input(&task);
    let confirmed = request.outcome == Outcome::PolicyRefusal
        && !unconfirmed
        && refusal_confirmed(&task, request.session_gen, probe_seq);
    task["approval_probe_pending"] = Value::Null;
    task["last_approval_probe_at"] = json!(at);
    if follow_up.is_none() && !task["manual_follow_up"].is_null() {
        task["manual_follow_up"] = Value::Null;
    }
    task["runner_approval"] = json!({
        "lease_generation": request.lease_generation, "at": at,
        "outcome": request.outcome, "approval_kind": request.approval_kind
    });
    if request.outcome != Outcome::PolicyRefusal && !task["policy_refusal_count"].is_null() {
        task["policy_refusal_count"] = json!(0);
    }
    if request.outcome == Outcome::PolicyRefusal {
        task["policy_refusal_count"] = json!(if confirmed { 2 } else { 1 });
        task["runner_approval"]["session_gen"] = json!(request.session_gen);
        task["runner_approval"]["input_unconfirmed"] = json!(unconfirmed);
        task["runner_approval"]["heartbeat_seq"] = json!(probe_seq);
        task["runner_approval"]["message_seq"] = task["message_seq"].clone();
        task["runner_approval"]["activity_at"] = json!(crate::lifecycle::last_activity_at(&task));
        crate::lifecycle::web_recovery::revoke(&mut task);
        if confirmed {
            task["internal_phase"] = json!("failed");
            task["status"] = json!("failed");
            task["completed_at"] = json!(at);
            task["error"] = json!({"code":"TASK_FAILED","stage":"approval_probe","reason_code":"POLICY_REFUSAL"});
        }
    } else if request.outcome == Outcome::AutoApproved {
        record_auto(&mut task, request.lease_generation, at, expires);
    } else if stopped {
        let status = nudge(tx, &mut task, at, false)?;
        task["runner_approval"]["nudge_status"] = json!(status);
        if status == "queued" {
            task["last_auto_nudge_session_gen"] = json!(runner.session_gen);
        }
    } else if request.outcome == Outcome::Clear
        && follow_up.is_none()
        && task["provider"] == "gemini_web"
        && !crate::sampling::is_sample(&task)
        && request.clear_reason == Some(ClearReason::Generating)
    {
        task["runner_approval"]["clear_reason"] = json!(ClearReason::Generating);
        let extends = lease_extend_count(&task, "generating_lease_extends");
        if expires
            .checked_sub(at)
            .is_some_and(|remaining| remaining > 0 && remaining < GENERATING_MIN_REMAINING_MS)
            && extends < MAX_GENERATING_EXTENDS
        {
            let new_deadline = expires
                .saturating_add(GENERATING_EXTEND_MS)
                .max(at.saturating_add(GENERATING_EXTEND_MS));
            task["lease_expires_at"] = json!(new_deadline);
            record_lease_extend(&mut task, "generating_lease_extends", extends + 1);
            task["runner_approval"]["lease_extended"] = json!(true);
            sync_io_window(&mut task, at, new_deadline);
        }
    }
    lease::save(tx, &mut task)?;
    Ok(json!({"ok":true,"applied":true}))
}
