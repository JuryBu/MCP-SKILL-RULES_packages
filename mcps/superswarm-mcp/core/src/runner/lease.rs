use std::collections::HashSet;

use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Tx, active, gemini, lifecycle::lease_elapsed, phase, text, token};

use super::{
    Begin, Credentials, Device, LeaseRef, LeaseReport, MAX_ACTIVE_PER_SLOT, MAX_LEASE_REPORTS,
    MAX_PULL_RECEIPTS, Policy, Progress, Pull, Reconcile, Runner, attachment, check_id, deadline,
    device,
    presence::{
        PageHold, Slot, account_ready, needs_offline_reap, pull_receipt_key, reap_offline,
        should_drain,
    },
    session,
};

pub(super) mod dispatch_failure;
mod nudge_retry;

#[derive(Clone, Deserialize, Serialize)]
struct Gate {
    route: String,
    session_gen: u64,
    op_id: Option<String>,
    expires_at: u64,
    send_permitted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery_received_at: Option<u64>,
    stage: String,
}

impl Gate {
    fn new(route: &str, session_gen: u64, op_id: Option<String>, expires_at: u64) -> Self {
        Self {
            route: route.to_owned(),
            session_gen,
            op_id,
            expires_at,
            send_permitted_at: None,
            recovery_received_at: None,
            stage: "reserved".to_owned(),
        }
    }

    fn settled(&self) -> bool {
        self.recovery_received_at.is_some()
            || matches!(
                self.stage.as_str(),
                "prompt_sent_unconfirmed"
                    | "busy_pending"
                    | "heartbeat_pending"
                    | "dispatch_failed"
                    | "reconcile_confirmed_failed"
                    | "slot_paused"
            )
    }

    fn bind(&mut self, requested: &str) -> bool {
        if let Some(op_id) = &self.op_id {
            op_id == requested
        } else {
            self.op_id = Some(requested.to_owned());
            true
        }
    }
}

fn gate(task: &Value, sequence: u64) -> Result<Option<Gate>> {
    let value = &task["runner_gates"][sequence.to_string().as_str()];
    if value.is_null() {
        Ok(None)
    } else {
        Ok(Some(serde_json::from_value(value.clone())?))
    }
}

pub(super) fn gate_settled(task: &Value, sequence: u64) -> Result<bool> {
    Ok(gate(task, sequence)?.is_some_and(|operation| operation.settled()))
}

pub(super) fn delayed_close_is_safe(
    task: &Value,
    hold: &PageHold,
    latest: u64,
    reported: u64,
) -> Result<bool> {
    Ok(reported < latest
        && gate(task, latest)?.is_some_and(|operation| {
            operation.settled()
                && ((!hold.page_open && !hold.open_requested)
                    || (hold.accepts_page_report(Some(reported))
                        && (hold.page_sequence.is_some() || operation.route != "follow_up")))
        }))
}

fn put_gate(task: &mut Value, sequence: u64, gate: &Gate) -> Result<()> {
    task["runner_gates"][sequence.to_string().as_str()] = serde_json::to_value(gate)?;
    Ok(())
}

fn task_lease(task: &Value) -> Result<LeaseRef> {
    Ok(LeaseRef {
        task_id: text(task, "id")?.to_owned(),
        lease_generation: task["lease_generation"]
            .as_u64()
            .ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?,
    })
}

pub(super) fn matches_task(
    task: &Value,
    runner_id: &str,
    slot_id: &str,
    fence: u64,
    reference: &LeaseRef,
) -> bool {
    task["provider"] == "gemini_web"
        && task["id"] == reference.task_id.as_str()
        && task["runner_id"] == runner_id
        && task["slot_id"] == slot_id
        && task["lease_generation"] == reference.lease_generation
        && task["slot_fence_gen"] == fence
}

pub(super) fn save(tx: &mut Tx<'_>, task: &mut Value) -> Result<()> {
    let revision = task["revision"]
        .as_u64()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("REVISION_EXHAUSTED"))?;
    task["revision"] = json!(revision);
    tx.save_task(task)
}

pub(super) fn recover_unsent(tx: &mut Tx<'_>, task: &mut Value) -> Result<bool> {
    if !can_recover_unsent(task)? {
        return Ok(false);
    }
    let reference = task_lease(task)?;
    let slot_id = text(task, "slot_id")?;
    let mut slot = Slot::load(tx, slot_id)?;
    if slot.holds(text(task, "runner_id")?, &reference)
        && task["slot_fence_gen"] == slot.slot_fence_gen
    {
        slot.holds.retain(|hold| hold.lease != reference);
        slot.save(tx, slot_id)?;
    }
    let generation = reference
        .lease_generation
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("GENERATION_EXHAUSTED"))?;
    task["internal_phase"] = json!("queued");
    task["status"] = json!("queued");
    task["lease_generation"] = json!(generation);
    let fields = task
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?;
    for key in [
        "runner_id",
        "slot_fence_gen",
        "runner_gates",
        "runner_last_dispatch_seq",
        "runner_progress",
        "runner_lease_expires_at",
        "claim_token_hint",
    ] {
        fields.remove(key);
    }
    save(tx, task)?;
    Ok(true)
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    #[serde(flatten)]
    lease: LeaseRef,
    message_seq: u64,
}

pub(super) struct Candidate {
    task: Value,
    sequence: u64,
}

pub(super) enum PullPlan {
    Return(Option<Value>),
    Assign(Runner, Candidate),
}

pub(super) fn next_steer(task: &Value) -> Result<Option<&Value>> {
    let Some(steers) = task["steers"].as_array() else {
        return Ok(None);
    };
    let mut next = None;
    let mut earliest = u64::MAX;
    for steer in steers {
        let sequence = steer["message_seq"].as_u64().unwrap_or(0);
        if steer["delivery_route"] == "pending_steers"
            || steer["delivery_route"] == "nudge_withdrawn"
            || sequence == 0
            || sequence > task["message_seq"].as_u64().unwrap_or(0)
            || (next.is_some() && sequence >= earliest)
        {
            continue;
        }
        if !gate(task, sequence)?.is_some_and(|gate| gate.settled()) {
            earliest = sequence;
            next = Some(steer);
        }
    }
    Ok(next)
}

fn offerable(task: &Value, sequence: u64, route: &str, session_gen: u64, at: u64) -> Result<bool> {
    Ok(gate(task, sequence)?.is_none_or(|gate| {
        gate.send_permitted_at.is_none()
            && !gate.settled()
            && gate.expires_at > at
            && (gate.session_gen != session_gen || gate.route == route)
    }))
}

pub(super) fn reopen_in_progress(task: &Value, runner: &Runner, at: u64) -> Result<bool> {
    let Some(sequence) = task["runner_last_dispatch_seq"]
        .as_u64()
        .filter(|sequence| *sequence > 0)
    else {
        return Ok(false);
    };
    Ok(gate(task, sequence)?.is_some_and(|gate| {
        gate.route == "follow_up"
            && !gate.settled()
            && if gate.send_permitted_at.is_some() {
                runner.same_boot(gate.session_gen)
            } else {
                gate.session_gen == runner.session_gen && gate.expires_at > at
            }
    }))
}

pub(super) fn inspecting_follow_up(task: &Value, session_gen: u64, at: u64) -> Result<Option<u64>> {
    let Some(sequence) = task["runner_last_dispatch_seq"]
        .as_u64()
        .filter(|sequence| *sequence > 0)
    else {
        return Ok(None);
    };
    Ok(gate(task, sequence)?
        .filter(|operation| {
            operation.route == "follow_up"
                && operation.session_gen == session_gen
                && operation.expires_at > at
                && operation.send_permitted_at.is_none()
                && matches!(operation.stage.as_str(), "reserved" | "dispatching")
        })
        .map(|_| sequence))
}

fn page_capacity(tx: &Tx<'_>, runner: &Runner, inspecting: u64) -> Result<bool> {
    let mut observed = inspecting;
    let mut opening = u64::from(
        super::speed::reservation(tx)?.is_some_and(|sample| sample.reserves_page(runner)),
    );
    for registered in &runner.slots {
        let slot = Slot::load(tx, &registered.slot_id)?;
        if slot.owned_by(&runner.runner_id) {
            for hold in &slot.holds {
                observed += u64::from(hold.page_open);
                opening += u64::from(hold.open_requested && !hold.page_open);
            }
        }
    }
    Ok(observed.max(runner.counters.browser_active_pages) + opening < runner.max_browser_pages)
}

pub(super) fn slot_limit(account: &Value, policy: &Policy) -> usize {
    if policy.early_close_verified {
        account["hard_cap"]
            .as_u64()
            .unwrap_or(1)
            .min(MAX_ACTIVE_PER_SLOT) as usize
    } else {
        1
    }
}

fn delivery_model(task: &Value, runner: &Runner) -> Option<&'static str> {
    match (task["mode"].as_str(), &task["effort"]) {
        (Some("chat" | "task"), Value::Null) => {}
        (Some("chat"), Value::String(level))
            if runner.gemini_chat_effort && gemini::effort(level) => {}
        _ => return None,
    }
    gemini::wire_model(task["model"].as_str()?, runner.gemini_v2_models)
}

fn find_candidate(
    tx: &Tx<'_>,
    paired: &Device,
    runner: &Runner,
    request: &Pull,
    policy: &Policy,
    at: u64,
) -> Result<Option<Candidate>> {
    let mut tasks = tx.active_tasks()?;
    let inspecting = tasks
        .iter()
        .filter(|task| super::approval::holds_page(tx, task, runner, at))
        .filter_map(|task| task["slot_id"].as_str().map(str::to_owned))
        .collect::<HashSet<_>>();
    if !page_capacity(tx, runner, inspecting.len() as u64)? {
        return Ok(None);
    }
    let probe = tx.get("speed:pending")?;
    tasks.retain(|task| {
        task["provider"] == "gemini_web"
            && !task["slot_id"]
                .as_str()
                .is_some_and(|slot| inspecting.contains(slot))
            && !probe.as_ref().is_some_and(|record| {
                record["dispatched_at"].is_u64() && record["slot_id"] == task["slot_id"]
            })
    });
    if let Some(slots) = &request.available_slot_ids {
        tasks.retain(|task| slots.iter().any(|id| task["slot_id"] == id.as_str()));
    }
    tasks.sort_by_key(|task| {
        (
            task["created_at"].as_u64().unwrap_or_default(),
            task["cursor"].as_u64().unwrap_or_default(),
        )
    });
    for task in &tasks {
        if phase(task) != "claimed_by_model"
            || lease_elapsed(task, at)
            || task["runner_id"] != runner.runner_id.as_str()
        {
            continue;
        }
        let slot_id = text(task, "slot_id")?;
        if !paired.permits(slot_id)
            || !runner
                .slots
                .iter()
                .any(|report| report.slot_id == slot_id && report.state == "ready")
            || super::presence::account_enabled(tx, slot_id, at)?.is_none()
        {
            continue;
        }
        let slot = Slot::load(tx, slot_id)?;
        if !slot.owned_by(&runner.runner_id)
            || task["slot_fence_gen"] != slot.slot_fence_gen
            || slot.page_busy()
            || !slot
                .find(&task_lease(task)?)
                .is_some_and(|hold| hold.has_chat_url)
        {
            continue;
        }
        if let Some(steer) = next_steer(task)? {
            let sequence = steer["message_seq"].as_u64().unwrap_or(0);
            if nudge_retry::allows_send(task, sequence, runner.session_gen)
                && offerable(task, sequence, "follow_up", runner.session_gen, at)?
            {
                return Ok(Some(Candidate {
                    task: task.clone(),
                    sequence,
                }));
            }
        }
    }
    let blocked: HashSet<_> = tasks
        .iter()
        .filter(|task| {
            phase(task) != "queued"
                && (!policy.early_close_verified
                    || phase(task) != "claimed_by_model"
                    || task["mode"] != "task"
                    || task["runner_id"] != runner.runner_id.as_str())
        })
        .filter_map(|task| task["slot_id"].as_str())
        .collect();
    for task in &tasks {
        if phase(task) != "queued"
            || task["slot_retry_at"]
                .as_u64()
                .is_some_and(|until| at < until)
            || !task["send_permitted_at"].is_null()
            || gate(task, 0)?.is_some_and(|gate| gate.send_permitted_at.is_some())
        {
            continue;
        }
        let slot_id = text(task, "slot_id")?;
        if !paired.permits(slot_id)
            || !runner
                .slots
                .iter()
                .any(|report| report.slot_id == slot_id && report.state == "ready")
            || blocked.contains(slot_id)
        {
            continue;
        }
        let Some(account) = account_ready(tx, slot_id, at)? else {
            continue;
        };
        if account["queue"] != task["queue"]
            || account["queue"].as_str().is_none()
            || delivery_model(task, runner).is_none()
            || !task["model"]
                .as_str()
                .is_some_and(|name| gemini::allowed(&account, name))
        {
            continue;
        }
        if Slot::load(tx, slot_id)?.can_take(
            tx,
            slot_id,
            runner,
            slot_limit(&account, policy),
            at,
        )? {
            return Ok(Some(Candidate {
                task: task.clone(),
                sequence: 0,
            }));
        }
    }
    Ok(None)
}

pub(super) fn prepare_pull(
    tx: &Tx<'_>,
    credentials: &Credentials,
    request: &Pull,
    policy: &Policy,
    at: u64,
    finalize: bool,
) -> Result<PullPlan> {
    let (paired, runner) = session(
        tx,
        credentials,
        request.runner_id.as_deref(),
        request.session_gen,
    )?;
    let key = pull_receipt_key(&runner, &request.request_id);
    if let Some(stored) = tx.get(&key)? {
        let lease = if runner.online(at) && !stored.is_null() {
            let receipt: Receipt = serde_json::from_value(stored)?;
            replay(tx, &paired, &runner, &receipt, request, policy, at)?
        } else {
            None
        };
        return Ok(PullPlan::Return(Some(json!({"lease": lease}))));
    }
    if !runner.admitted(at) || should_drain(tx, &runner, at)? {
        return Ok(PullPlan::Return(Some(json!({"lease": null}))));
    }
    let Some(candidate) = find_candidate(tx, &paired, &runner, request, policy, at)? else {
        return Ok(PullPlan::Return(finalize.then(|| json!({"lease": null}))));
    };
    ensure!(
        runner.pull_receipt_count < MAX_PULL_RECEIPTS,
        "SESSION_RENEW_REQUIRED"
    );
    Ok(PullPlan::Assign(runner, candidate))
}

pub(super) fn pull(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: &Pull,
    policy: &Policy,
    at: u64,
    finalize: bool,
) -> Result<Option<Value>> {
    let (mut runner, candidate) =
        match prepare_pull(tx, credentials, request, policy, at, finalize)? {
            PullPlan::Return(response) => return Ok(response),
            PullPlan::Assign(runner, candidate) => (runner, candidate),
        };
    let (receipt, response) = assign(tx, candidate, &runner, policy, at)?;
    let key = pull_receipt_key(&runner, &request.request_id);
    tx.put(&key, &serde_json::to_value(receipt)?)?;
    runner.pull_receipt_count += 1;
    runner.save(tx)?;
    Ok(Some(json!({"lease": response})))
}

fn assign(
    tx: &mut Tx<'_>,
    candidate: Candidate,
    runner: &Runner,
    policy: &Policy,
    at: u64,
) -> Result<(Receipt, Value)> {
    let Candidate { mut task, sequence } = candidate;
    let slot_id = text(&task, "slot_id")?.to_owned();
    let mut slot = Slot::load(tx, &slot_id)?;
    let expires_at = deadline(at, policy.lease_sec);
    let operation = if sequence == 0 {
        let account =
            account_ready(tx, &slot_id, at)?.ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
        ensure!(
            slot.can_take(tx, &slot_id, runner, slot_limit(&account, policy), at)?,
            "STALE_GENERATION"
        );
        if !slot.owned_by(&runner.runner_id) {
            slot.slot_fence_gen = slot
                .slot_fence_gen
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("GENERATION_EXHAUSTED"))?;
            slot.active_owner_runner_id = Some(runner.runner_id.clone());
        }
        task["runner_id"] = json!(runner.runner_id);
        task["slot_fence_gen"] = json!(slot.slot_fence_gen);
        task["lease_generation"] = json!(task["lease_generation"].as_u64().unwrap_or(0).max(1));
        task["internal_phase"] = json!("lease_reserved");
        task["runner_lease_expires_at"] = json!(expires_at);
        task["claim_token_hint"] = json!(token());
        slot.holds.push(PageHold {
            lease: task_lease(&task)?,
            open_requested: true,
            page_open: false,
            has_chat_url: false,
            release_notice: None,
            page_sequence: None,
        });
        Gate::new("new_chat", runner.session_gen, None, expires_at)
    } else {
        ensure!(
            !slot.page_busy() && !lease_elapsed(&task, at),
            "STALE_GENERATION"
        );
        let hold = slot
            .find_mut(&task_lease(&task)?)
            .ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
        hold.open_requested = true;
        hold.page_sequence = Some(sequence);
        task["approval_probe_pending"] = Value::Null;
        let steer = next_steer(&task)?.ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?;
        let op_id = text(steer, "op_id")?;
        check_id(op_id)?;
        Gate::new(
            "follow_up",
            runner.session_gen,
            Some(op_id.to_owned()),
            expires_at,
        )
    };
    task["runner_last_dispatch_seq"] = json!(sequence);
    put_gate(&mut task, sequence, &operation)?;
    slot.save(tx, &slot_id)?;
    save(tx, &mut task)?;
    let receipt = Receipt {
        lease: task_lease(&task)?,
        message_seq: sequence,
    };
    let response = lease_payload(tx, &task, &receipt, &operation, policy, runner, at)?;
    Ok((receipt, response))
}

fn replay(
    tx: &Tx<'_>,
    paired: &Device,
    runner: &Runner,
    receipt: &Receipt,
    request: &Pull,
    policy: &Policy,
    at: u64,
) -> Result<Option<Value>> {
    let Some(task) = tx.get(&format!("task:{}", receipt.lease.task_id))? else {
        return Ok(None);
    };
    let slot_id = text(&task, "slot_id")?;
    let slot = Slot::load(tx, slot_id)?;
    if !paired.permits(slot_id)
        || request
            .available_slot_ids
            .as_ref()
            .is_some_and(|slots| !slots.iter().any(|id| id == slot_id))
        || !runner.slots.iter().any(|slot| slot.slot_id == slot_id)
        || task["runner_last_dispatch_seq"] != receipt.message_seq
        || lease_elapsed(&task, at)
        || super::presence::account_enabled(tx, slot_id, at)?
            .is_none_or(|account| account["queue"] != task["queue"])
        || !slot.holds(&runner.runner_id, &receipt.lease)
        || !matches_task(
            &task,
            &runner.runner_id,
            slot_id,
            slot.slot_fence_gen,
            &receipt.lease,
        )
    {
        return Ok(None);
    }
    let Some(operation) = gate(&task, receipt.message_seq)? else {
        return Ok(None);
    };
    if operation.session_gen != runner.session_gen
        || operation.expires_at <= at
        || operation.send_permitted_at.is_some()
        || operation.settled()
        || !matches!(
            (operation.route.as_str(), phase(&task)),
            ("new_chat", "lease_reserved") | ("follow_up", "claimed_by_model")
        )
    {
        return Ok(None);
    }
    if operation.route == "new_chat" && delivery_model(&task, runner).is_none() {
        return Ok(None);
    }
    Ok(Some(lease_payload(
        tx, &task, receipt, &operation, policy, runner, at,
    )?))
}

fn lease_payload(
    tx: &Tx<'_>,
    task: &Value,
    receipt: &Receipt,
    operation: &Gate,
    policy: &Policy,
    runner: &Runner,
    at: u64,
) -> Result<Value> {
    let model = if operation.route == "new_chat" {
        json!(delivery_model(task, runner).ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE"))?)
    } else {
        task["model"].clone()
    };
    let (claim_prompt, hint, manifest) = if receipt.message_seq == 0 {
        let hint = text(task, "claim_token_hint")?;
        let soft_deadline = task["soft_deadline_minutes"]
            .as_u64()
            .map(|minutes| format!("建议在领单后 {minutes} 分钟内收敛并交卷。"))
            .unwrap_or_default();
        let parallelism = if operation.route == "new_chat" {
            gemini_task_prompt(task)
        } else {
            String::new()
        };
        let prompt = format!(
            "请先通过 SuperSwarm 调用 claim_task，传入 task_id={0} 和 claim_token_hint={hint}。\
             认领和续租通常省略 lease_seconds，沿用任务租期，不要自行缩短。\
             每阶段完成时及长阶段中定期调用 report_progress 或 heartbeat_task 续租，检查回包 pending_steers 中的补充消息。\
             核心结论及时写入 outbox，workspace_write_chunk 每块原始数据建议 <=8KB（8192 字节），按已写原始字节数累加偏移，\
             写完用 workspace_commit_artifact 提交，完成后用同一租约调用 complete_task 交卷。{soft_deadline}{parallelism}\n\n{1}\n\n{2}",
            receipt.lease.task_id,
            task["instructions"].as_str().unwrap_or(""),
            text(task, "prompt")?
        );
        (prompt, Some(hint), &task["inbox_manifest"])
    } else {
        let steer = next_steer(task)?.ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
        ensure!(
            steer["message_seq"] == receipt.message_seq,
            "STALE_GENERATION"
        );
        let mut prompt = text(steer, "prompt")?.to_owned();
        if operation.route == "follow_up" && steer["delivery_mode"] == "auto" {
            tx.recovery.append_hint(
                task,
                receipt.message_seq,
                text(steer, "op_id")?,
                at,
                &mut prompt,
            )?;
        }
        (prompt, None, &steer["fallback_attachments"])
    };
    let mut result = json!({
        "task_id": receipt.lease.task_id,
        "lease_generation": receipt.lease.lease_generation,
        "slot_id": task["slot_id"],
        "slot_fence_gen": task["slot_fence_gen"],
        "action_kind": operation.route,
        "message_seq": receipt.message_seq,
        "mode": task["mode"],
        "model": model,
        "claim_prompt": claim_prompt,
        "claim_token_hint": hint,
        "fallback_attachments": attachment::wire_manifest(&receipt.lease.task_id, manifest)?,
        "lease_ttl_sec": policy.lease_sec
    });
    if task["mode"] == "chat" && !task["effort"].is_null() {
        result["effort"] = task["effort"].clone();
    }
    if receipt.message_seq > 0 {
        result["op_id"] = json!(operation.op_id);
    }
    Ok(result)
}

fn gemini_task_prompt(task: &Value) -> String {
    use crate::lifecycle::{GEMINI_MAX_SUBAGENTS, GeminiParallelism};

    let Some(policy) = GeminiParallelism::from_record(task) else {
        return String::new();
    };
    let hint = policy
        .suggested()
        .map(|max| format!("本任务建议按需使用，不超过 {max} 路。"))
        .unwrap_or_default();
    format!(
        "\n\n仅在本次 Gemini task 主对话中，平台支持且原任务允许时，按需并行使用平台自带的云端子代理，最多 {GEMINI_MAX_SUBAGENTS} 路，仅一层。{hint}\
         原任务有更严限制就遵守，不支持时如实说明，不另开对话、不另派 SuperSwarm 任务，不向子代理传递认领提示、租约令牌或账号凭据。\
         由主对话统一认领、持租、续租、处理补充、核验并交卷，子代理不另领单。\
         上传期间定期心跳，提交产物后、调用 complete_task 前再用 heartbeat_task 读取并处理 pending_steers；无文件时也在交卷前检查。\
         实际子代理数可核实时才填 verified_runtime.subagent_count，不明填 unknown 或省略，不把建议数当实绩。"
    )
}

pub(crate) fn page_open(tx: &Tx<'_>, task: &Value) -> Result<bool> {
    let slot = Slot::load(tx, text(task, "slot_id")?)?;
    let lease = task_lease(task)?;
    Ok(task["slot_fence_gen"] == slot.slot_fence_gen
        && task["runner_id"]
            .as_str()
            .is_some_and(|id| slot.owned_by(id))
        && slot.find(&lease).is_some_and(|hold| hold.page_open))
}

pub(super) fn check_follow_up(tx: &Tx<'_>, task: &Value, at: u64) -> Result<()> {
    if task["provider"] != "gemini_web" {
        return Ok(());
    }
    ensure!(
        phase(task) != "unknown_needs_reconcile",
        "UNKNOWN_NEEDS_RECONCILE"
    );
    ensure!(active(task), "TASK_NOT_RUNNING");
    ensure!(!lease_elapsed(task, at), "LEASE_EXPIRED");
    let runner_id = task["runner_id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("RUNNER_PINNED_OFFLINE"))?;
    let runner =
        Runner::load(tx, runner_id)?.ok_or_else(|| anyhow::anyhow!("RUNNER_PINNED_OFFLINE"))?;
    let paired = device(tx, runner_id)?.ok_or_else(|| anyhow::anyhow!("RUNNER_PINNED_OFFLINE"))?;
    let slot_id = text(task, "slot_id")?;
    let slot = Slot::load(tx, slot_id)?;
    ensure!(
        runner.online(at)
            && paired.enabled
            && paired.machine_role == runner.machine_role
            && paired.permits(slot_id)
            && slot.holds(runner_id, &task_lease(task)?)
            && task["slot_fence_gen"] == slot.slot_fence_gen,
        "RUNNER_PINNED_OFFLINE"
    );
    let hold = slot
        .find(&task_lease(task)?)
        .ok_or_else(|| anyhow::anyhow!("RUNNER_PINNED_OFFLINE"))?;
    ensure!(hold.has_chat_url, "CHAT_URL_MISSING");
    ensure!(
        hold.page_open || !should_drain(tx, &runner, at)?,
        "RUNNER_PINNED_OFFLINE"
    );
    Ok(())
}

pub(super) fn retry_steer(
    tx: &mut Tx<'_>,
    task: Value,
    runner: &Runner,
    policy: &Policy,
    at: u64,
) -> Result<Option<Value>> {
    let sequence = task["runner_last_dispatch_seq"].as_u64().unwrap_or(0);
    if gate(&task, sequence)?.is_some_and(|entry| {
        entry.route == "steer"
            && entry.session_gen == runner.session_gen
            && !entry.settled()
            && entry.send_permitted_at.is_none()
            && entry.expires_at > at
    }) {
        return steer_on_page(tx, task, runner, policy, at);
    }
    Ok(None)
}

pub(super) fn steer_on_page(
    tx: &mut Tx<'_>,
    mut task: Value,
    runner: &Runner,
    policy: &Policy,
    at: u64,
) -> Result<Option<Value>> {
    if phase(&task) != "claimed_by_model" || lease_elapsed(&task, at) {
        return Ok(None);
    }
    let Some(steer) = next_steer(&task)? else {
        return Ok(None);
    };
    let sequence = steer["message_seq"].as_u64().unwrap_or(0);
    if nudge_retry::queued(&task, sequence) && gate(&task, sequence)?.is_some() {
        return Ok(None);
    }
    if steer["delivery_mode"] == "auto" && gate(&task, sequence)?.is_none() {
        nudge_retry::record_unsent(&mut task, sequence, runner.session_gen, None, at);
        route_automatic_steers(&mut task, false)?;
        save(tx, &mut task)?;
        return Ok(None);
    }
    if !offerable(&task, sequence, "steer", runner.session_gen, at)? {
        return Ok(None);
    }
    let op_id = text(steer, "op_id")?;
    check_id(op_id)?;
    let task_id = text(&task, "id")?;
    let payload = json!({
        "task_id": task_id,
        "lease_generation": task["lease_generation"],
        "message_seq": sequence,
        "op_id": op_id,
        "prompt": text(steer, "prompt")?,
        "fallback_attachments": attachment::wire_manifest(task_id, &steer["fallback_attachments"])?
    });
    if gate(&task, sequence)?.is_none_or(|gate| gate.session_gen != runner.session_gen) {
        let operation = Gate::new(
            "steer",
            runner.session_gen,
            Some(op_id.to_owned()),
            deadline(at, policy.lease_sec),
        );
        put_gate(&mut task, sequence, &operation)?;
        task["runner_last_dispatch_seq"] = json!(sequence);
        save(tx, &mut task)?;
    }
    Ok(Some(payload))
}

fn deny(reason: &str) -> Value {
    json!({"permit_granted": false, "reason": reason})
}

fn confirmed_chat_settings(task: &Value, observed: &Value) -> bool {
    observed["mode"] == "chat"
        && observed["effort"] == task["effort"]
        && observed["model"]
            .as_str()
            .and_then(gemini::canonical)
            .is_some_and(|actual| {
                Some(actual) == task["model"].as_str().and_then(gemini::canonical)
            })
}

pub(super) fn begin(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Begin,
    at: u64,
) -> Result<Value> {
    request.attempt.validate()?;
    check_id(&request.slot_id)?;
    let paired = credentials.authorize(tx)?;
    if request.runner_id != credentials.runner_id {
        return Ok(deny("runner_mismatch"));
    }
    let Some(runner) = Runner::load(tx, &request.runner_id)? else {
        return Ok(deny("session_superseded"));
    };
    if runner.session_gen != request.session_gen || !runner.online(at) {
        return Ok(deny("session_superseded"));
    }
    ensure!(
        runner.machine_role == paired.machine_role,
        "RUNNER_FORBIDDEN"
    );
    let target = &request.attempt.lease;
    let Some(mut task) = tx.get(&format!("task:{}", target.task_id))? else {
        return Ok(deny("stale_generation"));
    };
    if task["lease_generation"] != target.lease_generation {
        return Ok(deny("stale_generation"));
    }
    if task["runner_id"] != runner.runner_id.as_str() {
        return Ok(deny("runner_mismatch"));
    }
    if !active(&task) {
        return Ok(deny("task_cancelled"));
    }
    let slot = Slot::load(tx, &request.slot_id)?;
    let Some(account) = super::presence::account_enabled(tx, &request.slot_id, at)? else {
        return Ok(deny("slot_fenced"));
    };
    if !paired.permits(&request.slot_id)
        || !slot.holds(&runner.runner_id, target)
        || slot.slot_fence_gen != request.slot_fence_gen
        || !matches_task(
            &task,
            &runner.runner_id,
            &request.slot_id,
            slot.slot_fence_gen,
            target,
        )
    {
        return Ok(deny("slot_fenced"));
    }
    let sequence = request.attempt.message_seq;
    if sequence == 0 && (phase(&task) != "lease_reserved" || !task["send_permitted_at"].is_null())
        || sequence > 0 && (phase(&task) != "claimed_by_model" || lease_elapsed(&task, at))
    {
        return Ok(deny("stale_generation"));
    }
    let Some(mut operation) = gate(&task, sequence)? else {
        return Ok(deny("stale_generation"));
    };
    if operation.session_gen != request.session_gen
        || operation.expires_at <= at
        || operation.send_permitted_at.is_some()
        || operation.settled()
        || (operation.route == "follow_up" && task["runner_last_dispatch_seq"] != sequence)
        || (sequence > 0 && task["approval_blocked_follow_up"] == sequence)
        || !operation.bind(&request.attempt.op_id)
    {
        return Ok(deny("stale_generation"));
    }
    if sequence == 0
        && ((slot.holds.len() as u64) > account["hard_cap"].as_u64().unwrap_or(0)
            || delivery_model(&task, &runner).is_none()
            || !task["model"]
                .as_str()
                .is_some_and(|name| gemini::allowed(&account, name)))
    {
        recover_unsent(tx, &mut task)?;
        return Ok(deny("slot_fenced"));
    }
    if sequence == 0
        && task["mode"] == "chat"
        && task["effort"].is_string()
        && !confirmed_chat_settings(&task, &request.observed_runtime)
    {
        operation.stage = "dispatch_failed".to_owned();
        put_gate(&mut task, sequence, &operation)?;
        update_progress(&mut task, sequence, &operation.stage, at);
        task["runner_progress"]["unsent_lease_generation"] = json!(target.lease_generation);
        task["runner_progress"]["reason_code"] = json!("DOM_VERIFICATION_FAILED");
        task["internal_phase"] = json!("failed");
        task["completed_at"] = json!(at);
        save(tx, &mut task)?;
        return Ok(deny("DOM_VERIFICATION_FAILED"));
    }
    if sequence > 0 && task["last_auto_nudge_seq"] == sequence {
        if !nudge_retry::is_current(&task, sequence)
            || !nudge_retry::allows_send(&task, sequence, runner.session_gen)
            || !tx
                .recovery
                .permits_dispatch(&task, sequence, &request.attempt.op_id, at)
            || tx.file_busy(&task)
        {
            return Ok(deny("stale_generation"));
        }
    }
    operation.send_permitted_at = Some(at);
    operation.stage = "send_permitted".to_owned();
    put_gate(&mut task, sequence, &operation)?;
    if sequence == 0 {
        task["internal_phase"] = json!("send_permitted_unclaimed");
        task["send_permitted_at"] = json!(at);
        crate::lifecycle::record_observed(&mut task, &request.observed_runtime);
    } else if task["last_auto_nudge_seq"] == sequence && super::approval::nudge_outcome(&task) {
        task["runner_approval"]["nudge_status"] = json!("awaiting_result");
    }
    save(tx, &mut task)?;
    Ok(json!({"permit_granted": true}))
}

pub(crate) fn prefer_heartbeat(task: &mut Value) -> Result<()> {
    route_automatic_steers(task, true)
}

fn route_automatic_steers(task: &mut Value, model_heartbeat: bool) -> Result<()> {
    let mut steers = task["steers"].take();
    for steer in steers.as_array_mut().into_iter().flatten() {
        if steer["delivery_mode"] != "auto" || steer["delivery_route"] != "follow_up" {
            continue;
        }
        let sequence = steer["message_seq"]
            .as_u64()
            .ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?;
        if let Some(mut operation) = gate(task, sequence)? {
            if operation.send_permitted_at.is_some() || operation.settled() {
                continue;
            }
            operation.stage = "heartbeat_pending".to_owned();
            put_gate(task, sequence, &operation)?;
        }
        if nudge_retry::queued(task, sequence)
            || !model_heartbeat && task["last_auto_nudge_seq"] == sequence
        {
            steer["delivery_route"] = json!("nudge_withdrawn");
            if super::approval::nudge_outcome(task) {
                task["runner_approval"]["nudge_status"] = json!("not_sent");
            }
        } else {
            steer["delivery_route"] = json!("pending_steers");
        }
    }
    task["steers"] = steers;
    Ok(())
}

fn automatic(task: &Value, sequence: u64) -> bool {
    task["steers"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| item["message_seq"] == sequence && item["delivery_mode"] == "auto")
    })
}

fn redirect_unpermitted(task: &mut Value, sequence: u64, op_id: &str) -> Result<()> {
    if task["last_auto_nudge_seq"] == sequence {
        ensure!(
            nudge_retry::withdraw(task, sequence, Some(op_id)),
            "STALE_GENERATION"
        );
        if super::approval::nudge_outcome(task) {
            task["runner_approval"]["nudge_status"] = json!("not_sent");
        }
        return Ok(());
    }
    let delivered = task["delivered_steer_seq"].as_u64().unwrap_or_default();
    let heartbeat_seq = if sequence <= delivered {
        let next = task["message_seq"]
            .as_u64()
            .and_then(|last| last.checked_add(1))
            .ok_or_else(|| anyhow::anyhow!("STEER_LIMIT"))?;
        task["message_seq"] = json!(next);
        Some(next)
    } else {
        None
    };
    let steer = task["steers"]
        .as_array_mut()
        .and_then(|items| {
            items
                .iter_mut()
                .find(|item| item["message_seq"] == sequence && item["op_id"] == op_id)
        })
        .ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
    steer["delivery_route"] = json!("pending_steers");
    if let Some(next) = heartbeat_seq {
        steer["heartbeat_seq"] = json!(next);
    }
    Ok(())
}

pub(super) fn progress(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Progress,
    at: u64,
) -> Result<Value> {
    request.attempt.validate()?;
    let (paired, mut runner) = session(
        tx,
        credentials,
        request.runner_id.as_deref(),
        request.session_gen,
    )?;
    let target = &request.attempt.lease;
    let mut task = tx
        .get(&format!("task:{}", target.task_id))?
        .ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
    let slot_id = text(&task, "slot_id")?.to_owned();
    let mut slot = Slot::load(tx, &slot_id)?;
    ensure!(paired.permits(&slot_id), "RUNNER_FORBIDDEN");
    ensure!(
        request
            .slot_id
            .as_ref()
            .is_none_or(|reported| reported == &slot_id)
            && request
                .slot_fence_gen
                .is_none_or(|fence| fence == slot.slot_fence_gen)
            && slot.holds(&runner.runner_id, target)
            && matches_task(
                &task,
                &runner.runner_id,
                &slot_id,
                slot.slot_fence_gen,
                target
            ),
        "STALE_GENERATION"
    );
    let sequence = request.attempt.message_seq;
    let mut operation =
        gate(&task, sequence)?.ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
    ensure!(operation.bind(&request.attempt.op_id), "STALE_GENERATION");
    let stage = match request.stage.as_str() {
        "sent" => "prompt_sent_unconfirmed",
        stage => stage,
    };
    ensure!(
        matches!(
            stage,
            "dispatching"
                | "prompt_sent_unconfirmed"
                | "dispatch_failed"
                | "slot_paused"
                | "reconcile_confirmed_failed"
                | "reconcile_unknown"
        ),
        "INVALID_REQUEST"
    );
    let reconciliation = matches!(stage, "reconcile_confirmed_failed" | "reconcile_unknown");
    ensure!(
        operation.session_gen == runner.session_gen || reconciliation,
        "STALE_GENERATION"
    );
    let initial_sequence_failure = sequence == 0 && stage == "dispatch_failed";
    if operation.recovery_received_at.is_some() {
        return Ok(json!({"ok":true}));
    }
    let permitted = operation.send_permitted_at.is_some();
    let permit_evidence =
        permitted || (initial_sequence_failure && !task["send_permitted_at"].is_null());
    let redirected = operation.stage == "heartbeat_pending";
    let busy = request.reason_code == "page_generating_busy";
    if stage == "dispatch_failed"
        && (busy || redirected || automatic(&task, sequence))
        && !permit_evidence
    {
        ensure!(
            sequence > 0
                && operation.route == "follow_up"
                && (!busy || request.page_open == false)
                && matches!(
                    operation.stage.as_str(),
                    "reserved"
                        | "dispatching"
                        | "dispatch_failed"
                        | "heartbeat_pending"
                        | "busy_pending"
                )
                && phase(&task) == "claimed_by_model",
            "STALE_GENERATION"
        );
        if operation.stage == "busy_pending" {
            return Ok(json!({"ok": true}));
        }
        nudge_retry::record_failure(&mut task, &operation, &request, at);
        if !redirected {
            redirect_unpermitted(&mut task, sequence, &request.attempt.op_id)?;
        }
        operation.stage = "busy_pending".to_owned();
        put_gate(&mut task, sequence, &operation)?;
        if task["runner_last_dispatch_seq"] == sequence {
            update_progress(&mut task, sequence, &operation.stage, at);
            if let Some(hold) = slot.find_mut(target)
                && hold.accepts_page_report(Some(sequence))
            {
                let was_opening = hold.open_requested;
                let was_open = hold.page_open;
                hold.open_requested = false;
                if request.page_open == false {
                    hold.close_page();
                }
                if was_opening || was_open != hold.page_open {
                    slot.save(tx, &slot_id)?;
                }
            }
        }
        save(tx, &mut task)?;
        return Ok(json!({"ok": true}));
    }
    if operation.route == "follow_up" && task["runner_last_dispatch_seq"] != sequence {
        return Ok(json!({"ok": true}));
    }
    if sequence == 0
        && stage == "prompt_sent_unconfirmed"
        && operation.stage == stage
        && operation.send_permitted_at.is_some()
        && active(&task)
        && crate::lifecycle::record_observed(&mut task, &request.observed_runtime)
    {
        save(tx, &mut task)?;
    }
    if !active(&task) || operation.stage == stage || (operation.settled() && !reconciliation) {
        return Ok(json!({"ok": true}));
    }
    if !reconciliation && !permit_evidence && operation.expires_at <= at {
        bail!("STALE_GENERATION");
    }
    let confirmed_unsent = initial_sequence_failure
        && !permit_evidence
        && phase(&task) == "lease_reserved"
        && task["runner_last_dispatch_seq"] == 0
        && operation.route == "new_chat"
        && matches!(operation.stage.as_str(), "reserved" | "dispatching")
        && task["claimed_at"].is_null()
        && !matches!(
            task["runner_progress"]["stage"].as_str(),
            Some("prompt_sent_unconfirmed" | "reconcile_unknown" | "reconcile_confirmed_failed")
        );
    let mut unknown = false;
    match stage {
        "dispatching" => {
            if permitted {
                return Ok(json!({"ok": true}));
            }
        }
        "prompt_sent_unconfirmed" => {
            ensure!(permitted, "STALE_GENERATION");
            if operation.stage == "reconcile_unknown" {
                return Ok(json!({"ok": true}));
            }
            if sequence == 0 {
                crate::lifecycle::record_observed(&mut task, &request.observed_runtime);
            }
        }
        "dispatch_failed" | "slot_paused" => {
            if stage == "slot_paused" {
                for report in &mut runner.slots {
                    if report.slot_id == slot_id {
                        report.state = "reauth_paused".to_owned();
                    }
                }
                runner.save(tx)?;
            }
            if permitted || (initial_sequence_failure && !confirmed_unsent) {
                if sequence == 0 && phase(&task) == "claimed_by_model" {
                    return Ok(json!({"ok": true}));
                }
                unknown = true;
            } else if sequence == 0 {
                if stage == "slot_paused" {
                    recover_unsent(tx, &mut task)?;
                    return Ok(json!({"ok": true}));
                }
                let retries = task["slot_retry_count"].as_u64().unwrap_or_default();
                if confirmed_unsent
                    && request.reason_code == "SLOT_NOT_AVAILABLE"
                    && request.retryable == true
                    && (request.page_open == false
                        || request.page_open.is_null()
                            && slot.find(target).is_some_and(|hold| !hold.page_open))
                    && retries < 2
                {
                    task["slot_retry_count"] = json!(retries + 1);
                    task["slot_retry_at"] = json!(deadline(at, if retries == 0 { 5 } else { 15 }));
                    ensure!(recover_unsent(tx, &mut task)?, "STALE_GENERATION");
                    return Ok(json!({"ok":true}));
                }
                task["internal_phase"] = json!("failed");
                task["completed_at"] = json!(at);
            }
        }
        "reconcile_confirmed_failed" => {
            ensure!(
                permitted && slot.find(target).is_some_and(|hold| hold.has_chat_url),
                "STALE_GENERATION"
            );
            if sequence == 0 {
                if phase(&task) == "claimed_by_model"
                    || task["runner_unknown_from"] == "claimed_by_model"
                {
                    return Ok(json!({"ok": true}));
                }
                task["internal_phase"] = json!("failed");
                task["completed_at"] = json!(at);
            } else if phase(&task) == "unknown_needs_reconcile"
                && task["runner_unknown_from"] == "claimed_by_model"
                && task["runner_progress"]["message_seq"] == sequence
            {
                task["internal_phase"] = json!("claimed_by_model");
            }
        }
        "reconcile_unknown" => {
            ensure!(permitted, "STALE_GENERATION");
            if sequence == 0
                && (phase(&task) == "claimed_by_model"
                    || task["runner_unknown_from"] == "claimed_by_model")
            {
                return Ok(json!({"ok": true}));
            }
            unknown = true;
        }
        _ => bail!("INVALID_REQUEST"),
    }
    if unknown && phase(&task) == "unknown_needs_reconcile" {
        return Ok(json!({"ok": true}));
    }
    if sequence > 0 && reconciliation && task["runner_last_dispatch_seq"] != sequence {
        return Ok(json!({"ok": true}));
    }
    operation.stage = if unknown { "reconcile_unknown" } else { stage }.to_owned();
    put_gate(&mut task, sequence, &operation)?;
    update_progress(&mut task, sequence, &operation.stage, at);
    if confirmed_unsent {
        task["runner_progress"]["unsent_lease_generation"] = json!(target.lease_generation);
        if let Some((reason_code, _)) = dispatch_failure::reason(&request.reason_code) {
            task["runner_progress"]["reason_code"] = json!(reason_code);
        }
    }
    if unknown {
        return mark_unknown(tx, &mut task, sequence, at).map(|()| json!({"ok": true}));
    }
    if sequence > 0
        && !permitted
        && operation.settled()
        && let Some(hold) = slot.find_mut(target)
        && hold.accepts_page_report(Some(sequence))
    {
        let was_opening = hold.open_requested;
        let was_open = hold.page_open;
        hold.open_requested = false;
        if request.page_open == false {
            hold.close_page();
        }
        if was_opening || was_open != hold.page_open {
            slot.save(tx, &slot_id)?;
        }
    }
    save(tx, &mut task)?;
    Ok(json!({"ok": true}))
}

fn update_progress(task: &mut Value, sequence: u64, stage: &str, at: u64) {
    task["runner_progress"] = json!({"message_seq": sequence, "stage": stage, "at": at});
}

fn mark_unknown(tx: &mut Tx<'_>, task: &mut Value, sequence: u64, at: u64) -> Result<()> {
    if phase(task) == "unknown_needs_reconcile" {
        return Ok(());
    }
    task["runner_unknown_from"] = json!(phase(task));
    task["internal_phase"] = json!("unknown_needs_reconcile");
    task["status"] = json!("failed");
    update_progress(task, sequence, "reconcile_unknown", at);
    save(tx, task)?;
    let task_id = text(task, "id")?;
    let revision = task["revision"].as_u64().unwrap_or(0);
    tx.put(
        &format!("runner_alert:{task_id}:{revision}"),
        &json!({
            "task_id": task_id, "revision": revision, "message_seq": sequence,
            "code": "UNKNOWN_NEEDS_RECONCILE", "at": at
        }),
    )
}

fn can_recover_unsent(task: &Value) -> Result<bool> {
    Ok(phase(task) == "lease_reserved"
        && task["send_permitted_at"].is_null()
        && gate(task, 0)?.is_none_or(|gate| gate.send_permitted_at.is_none()))
}

fn pristine_retired_task(task: &Value) -> bool {
    task["model"].as_str().is_some_and(gemini::retired)
        && task["message_seq"] == 0
        && task["send_permitted_at"].is_null()
        && task["claimed_at"].is_null()
        && task["runner_id"].is_null()
        && task["runner_last_dispatch_seq"].is_null()
        && task["lease_hash"].is_null()
        && task["runner_progress"].is_null()
        && (task["runner_gates"].is_null()
            || task["runner_gates"]
                .as_object()
                .is_some_and(|gates| gates.is_empty()))
}

fn grace_elapsed(permitted: Option<u64>, policy: &Policy, at: u64) -> bool {
    permitted.is_some_and(|granted| deadline(granted, policy.grace_sec) <= at)
}

fn expired_follow_up(task: &Value, policy: &Policy, at: u64) -> Result<Option<(u64, Gate)>> {
    let Some(sequence) = task["runner_last_dispatch_seq"]
        .as_u64()
        .filter(|seq| *seq > 0)
    else {
        return Ok(None);
    };
    Ok(gate(task, sequence)?
        .filter(|operation| {
            (!operation.settled() || operation.stage == "heartbeat_pending")
                && (grace_elapsed(operation.send_permitted_at, policy, at)
                    || (operation.send_permitted_at.is_none() && operation.expires_at <= at))
        })
        .map(|operation| (sequence, operation)))
}

#[derive(Clone, Copy)]
enum TickAction {
    Retire,
    RecoverUnsent,
    UnclaimedUnknown,
    CheckClaimed,
}

fn tick_action(tx: &Tx<'_>, task: &Value, policy: &Policy, at: u64) -> Result<Option<TickAction>> {
    if task["provider"] != "gemini_web" || tx.file_busy(task) {
        return Ok(None);
    }
    Ok(match phase(task) {
        "queued" if pristine_retired_task(task) => Some(TickAction::Retire),
        "lease_reserved"
            if task["runner_lease_expires_at"]
                .as_u64()
                .is_some_and(|expires| expires <= at)
                && can_recover_unsent(task)? =>
        {
            Some(TickAction::RecoverUnsent)
        }
        "send_permitted_unclaimed"
            if grace_elapsed(task["send_permitted_at"].as_u64(), policy, at) =>
        {
            Some(TickAction::UnclaimedUnknown)
        }
        "claimed_by_model" => Some(TickAction::CheckClaimed),
        _ => None,
    })
}

pub(super) fn needs_tick(tx: &Tx<'_>, policy: &Policy, tasks: &[Value], at: u64) -> Result<bool> {
    for (index, task) in tasks.iter().enumerate() {
        match tick_action(tx, task, policy, at)? {
            Some(TickAction::CheckClaimed) => {
                if expired_follow_up(task, policy, at)?.is_some()
                    || nudge_retry::prepare(
                        tx,
                        task,
                        tasks[..index].iter().chain(&tasks[index + 1..]),
                        at,
                    )?
                    .is_some()
                {
                    return Ok(true);
                }
            }
            Some(_) => return Ok(true),
            None => {}
        }
    }
    needs_offline_reap(tx, at)
}

pub(super) fn tick_with_tasks(
    tx: &mut Tx<'_>,
    policy: &Policy,
    tasks: &mut [Value],
    at: u64,
) -> Result<()> {
    reap_offline(tx, at)?;
    for index in 0..tasks.len() {
        let (before, remaining) = tasks.split_at_mut(index);
        let (current, after) = remaining.split_at_mut(1);
        let task = &mut current[0];
        match tick_action(tx, task, policy, at)? {
            Some(TickAction::Retire) => {
                task["internal_phase"] = json!("failed");
                task["status"] = json!("failed");
                task["completed_at"] = json!(at);
                task["error"] = json!({"code":"MODEL_UNAVAILABLE","message":gemini::RETIRED_HINT});
                save(tx, task)?;
            }
            Some(TickAction::RecoverUnsent) => {
                recover_unsent(tx, task)?;
            }
            Some(TickAction::UnclaimedUnknown) => {
                if let Some(mut operation) = gate(task, 0)? {
                    operation.stage = "reconcile_unknown".to_owned();
                    put_gate(task, 0, &operation)?;
                }
                mark_unknown(tx, task, 0, at)?;
            }
            Some(TickAction::CheckClaimed) => {
                if let Some(updated) =
                    nudge_retry::prepare(tx, task, before.iter().chain(after.iter()), at)?
                {
                    *task = updated;
                    save(tx, task)?;
                }
                if let Some((sequence, operation)) = expired_follow_up(task, policy, at)? {
                    expire_follow_up(tx, task, sequence, operation, at)?;
                }
            }
            None => {}
        }
    }
    Ok(())
}

fn expire_follow_up(
    tx: &mut Tx<'_>,
    task: &mut Value,
    sequence: u64,
    mut operation: Gate,
    at: u64,
) -> Result<()> {
    if operation.send_permitted_at.is_some() {
        operation.stage = "reconcile_unknown".to_owned();
        put_gate(task, sequence, &operation)?;
        return mark_unknown(tx, task, sequence, at);
    }
    let slot_id = text(task, "slot_id")?;
    let mut slot = Slot::load(tx, slot_id)?;
    let reference = task_lease(task)?;
    if slot.owned_by(text(task, "runner_id")?)
        && task["slot_fence_gen"] == slot.slot_fence_gen
        && let Some(hold) = slot.find_mut(&reference)
        && hold.open_requested
    {
        hold.open_requested = false;
        slot.save(tx, slot_id)?;
    }
    let redirected = operation.stage == "heartbeat_pending";
    let auto = automatic(task, sequence);
    if auto && !redirected {
        nudge_retry::record_unsent(task, sequence, operation.session_gen, Some(&operation), at);
        let op_id = operation
            .op_id
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?;
        redirect_unpermitted(task, sequence, op_id)?;
    }
    operation.stage = if redirected || auto {
        "busy_pending"
    } else {
        "dispatch_failed"
    }
    .to_owned();
    put_gate(task, sequence, &operation)?;
    update_progress(task, sequence, &operation.stage, at);
    save(tx, task)
}

pub(super) fn tick(tx: &mut Tx<'_>, policy: &Policy, at: u64) -> Result<()> {
    let mut tasks = tx.active_tasks()?;
    tick_with_tasks(tx, policy, &mut tasks, at)
}

fn reconcile_entry(
    tx: &mut Tx<'_>,
    paired: &Device,
    runner: &Runner,
    report: &LeaseReport,
    at: u64,
) -> Result<&'static str> {
    let Some(mut task) = tx.get(&format!("task:{}", report.lease.task_id))? else {
        return Ok("release_page");
    };
    if !active(&task)
        || task["lease_generation"] != report.lease.lease_generation
        || task["runner_id"] != runner.runner_id.as_str()
    {
        return Ok("release_page");
    }
    let slot_id = text(&task, "slot_id")?.to_owned();
    let mut slot = Slot::load(tx, &slot_id)?;
    let sequence = report.message_seq.unwrap_or(0);
    if !paired.permits(&slot_id)
        || report
            .slot_id
            .as_ref()
            .is_some_and(|reported| reported != &slot_id)
        || report
            .slot_fence_gen
            .is_some_and(|fence| fence != slot.slot_fence_gen)
        || !slot.holds(&runner.runner_id, &report.lease)
        || !matches_task(
            &task,
            &runner.runner_id,
            &slot_id,
            slot.slot_fence_gen,
            &report.lease,
        )
        || task["runner_last_dispatch_seq"] != sequence
    {
        return Ok("wait_or_hold_page");
    }
    let Some(mut operation) = gate(&task, sequence)? else {
        return Ok("wait_or_hold_page");
    };
    if let (Some(reported), Some(expected)) = (&report.op_id, &operation.op_id) {
        if reported != expected {
            return Ok("wait_or_hold_page");
        }
    }
    let unknown = phase(&task) == "unknown_needs_reconcile";
    let claimed = phase(&task) == "claimed_by_model"
        && (sequence == 0
            || operation.recovery_received_at.is_some()
            || matches!(
                operation.stage.as_str(),
                "busy_pending" | "heartbeat_pending"
            ));
    let permitted = operation.send_permitted_at.is_some()
        || (sequence == 0 && !task["send_permitted_at"].is_null());
    if !unknown && !claimed && !permitted {
        if operation.settled() || operation.expires_at <= at {
            return Ok("release_page");
        }
        if !runner.same_boot(operation.session_gen) {
            return Ok("wait_or_hold_page");
        }
        if operation.session_gen != runner.session_gen {
            operation.session_gen = runner.session_gen;
            put_gate(&mut task, sequence, &operation)?;
            save(tx, &mut task)?;
        }
    }
    let hold = slot
        .find_mut(&report.lease)
        .ok_or_else(|| anyhow::anyhow!("STALE_GENERATION"))?;
    let before = hold.clone();
    if runner.heartbeat_seq.is_none() {
        if let Some(available) = report.has_chat_url {
            hold.has_chat_url = available;
        }
        if let Some(open) = report.page_open
            && hold.accepts_page_report(report.message_seq)
        {
            if open {
                hold.observe_open(report.message_seq);
            } else {
                hold.close_page();
                hold.open_requested = reopen_in_progress(&task, runner, at)?;
            }
        }
    }
    let has_chat_url = hold.has_chat_url;
    if before != *hold {
        slot.save(tx, &slot_id)?;
    }
    if unknown {
        return Ok(if has_chat_url {
            "inspect_readonly_chat_url"
        } else {
            "mark_unknown_needs_reconcile"
        });
    }
    if permitted
        && !claimed
        && has_chat_url
        && (sequence == 0 || operation.stage != "prompt_sent_unconfirmed")
    {
        return Ok("inspect_readonly_chat_url");
    }
    Ok("wait_or_hold_page")
}

pub(super) fn reconcile(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Reconcile,
    at: u64,
) -> Result<Value> {
    let (paired, runner) = session(
        tx,
        credentials,
        request.runner_id.as_deref(),
        request.session_gen,
    )?;
    ensure!(
        request.entries.len() <= MAX_LEASE_REPORTS,
        "INVALID_REQUEST"
    );
    let mut actions = Vec::with_capacity(request.entries.len());
    for report in request.entries {
        report.validate()?;
        if let Some(slot_id) = &report.slot_id {
            ensure!(paired.permits(slot_id), "RUNNER_FORBIDDEN");
        }
        let action = reconcile_entry(tx, &paired, &runner, &report, at)?;
        actions.push(json!({
            "task_id": report.lease.task_id,
            "lease_generation": report.lease.lease_generation,
            "message_seq": report.message_seq.unwrap_or(0),
            "op_id": report.op_id,
            "action": action
        }));
    }
    Ok(json!({"actions": actions, "directives": actions}))
}

pub(super) fn attachment_lists(task: &Value) -> Result<Vec<&Value>> {
    let mut manifests = vec![&task["inbox_manifest"]];
    if let Some(steers) = task["steers"].as_array() {
        for steer in steers {
            if let Some(sequence) = steer["message_seq"].as_u64() {
                if gate(task, sequence)?.is_some() {
                    manifests.push(&steer["fallback_attachments"]);
                }
            }
        }
    }
    Ok(manifests)
}
