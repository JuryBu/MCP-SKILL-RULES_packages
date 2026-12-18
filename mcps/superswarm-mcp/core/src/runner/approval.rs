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
const NUDGE: &str = "原任务尚未收到交卷回执。请沿用当前任务和租约，先检查补充消息；若已完成，请将现有答复或 Canvas 成果按原要求交回并调用 complete_task，不要重做或重复提交。若仍在工作，请汇报进度；若确实受阻，请报告原因并按原规则退回。";

pub(super) fn holds_page(task: &Value, runner: &super::Runner, at: u64) -> bool {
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
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Clear,
    WaitingApproval,
    AutoApproved,
    FinishedWithoutComplete,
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
}

impl Report {
    fn validate(&self) -> Result<()> {
        check_id(&self.task_id)?;
        check_id(&self.slot_id)?;
        let valid = match self.outcome {
            Outcome::Clear | Outcome::FinishedWithoutComplete => self.approval_kind.is_null(),
            Outcome::WaitingApproval if self.approval_kind == "other_confirmation" => true,
            Outcome::AutoApproved | Outcome::WaitingApproval => matches!(
                self.approval_kind.as_str(),
                Some("sandbox_run_command" | "superswarm_mcp_tool" | "cloud_tool_action")
            ),
        };
        ensure!(valid, "INVALID_REQUEST");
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

fn pending_probe(task: &Value, request: &Report, reference: Option<&str>, at: u64) -> bool {
    let pending = &task["approval_probe_pending"];
    let expected = match reference {
        Some(value) => pending["heartbeat_seq"]
            .as_u64()
            .is_some_and(|sequence| value == format!("probe:{sequence}")),
        None => pending["first"] == true,
    };
    expected
        && pending["session_gen"] == request.session_gen
        && pending["lease_generation"] == request.lease_generation
        && pending["message_seq"] == task["message_seq"].as_u64().unwrap_or_default()
        && pending["at"].as_u64().is_some_and(|issued| {
            issued == task["last_approval_probe_at"]
                && issued <= at
                && crate::lifecycle::last_activity_at(task).is_some_and(|last| last <= issued)
        })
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
    let Some((sequence, _)) =
        crate::local::tasks::append_steer(task, NUDGE, Vec::new(), "follow_up", "auto")?
    else {
        return Ok("manual_review");
    };
    task["auto_nudge_count"] = json!(count + 1);
    task["last_auto_nudge_at"] = json!(at);
    task["last_auto_nudge_seq"] = json!(sequence);
    Ok("queued")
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
    let finished = request.outcome == Outcome::FinishedWithoutComplete;
    if finished
        && (follow_up.is_some()
            || reference.is_none()
            || task["provider"] != "gemini_web"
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
    } else if !holds_page(&task, &runner, at) || !pending_probe(&task, &request, reference, at) {
        return Ok(ignored());
    }
    ensure!(!tx.file_busy(&task), "TASK_IO_BUSY");
    task["approval_probe_pending"] = Value::Null;
    task["last_approval_probe_at"] = json!(at);
    if follow_up.is_none() && !task["manual_follow_up"].is_null() {
        task["manual_follow_up"] = Value::Null;
    }
    task["runner_approval"] = json!({
        "lease_generation": request.lease_generation, "at": at,
        "outcome": request.outcome, "approval_kind": request.approval_kind
    });
    if request.outcome == Outcome::AutoApproved {
        record_auto(&mut task, request.lease_generation, at, expires);
    } else if finished {
        let status = nudge(tx, &mut task, at, false)?;
        task["runner_approval"]["nudge_status"] = json!(status);
        if status == "queued" {
            task["last_auto_nudge_session_gen"] = json!(runner.session_gen);
        }
    }
    lease::save(tx, &mut task)?;
    Ok(json!({"ok":true,"applied":true}))
}
