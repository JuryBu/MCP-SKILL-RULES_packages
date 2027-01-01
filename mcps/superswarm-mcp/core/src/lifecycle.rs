use crate::{App, Tx, active, events, ident, now, phase, runner, sha, text, token, uid, workspace};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

pub(crate) mod doorbell;
mod io;
pub(crate) use io::{ReadChanges, ReadLedger};
pub(crate) fn has_ws_io_activity(task: &Value) -> bool {
    io::last_activity_at(task).is_some()
}
#[cfg(test)]
mod io_tests;
mod queued;
mod recovery;
mod runtime;
mod steer;
pub(crate) use steer::SteerDelivery;
#[cfg(test)]
mod tests;
pub(crate) mod web_recovery;
pub(crate) const MAX_LEASE_SECONDS: u64 = 7200;
const PLATFORM_TRANSIENT_COOLDOWN_MS: u64 = 240_000;
pub(crate) use queued::claim_start_at;
pub(crate) use queued::has_no_claim_activity;
pub(crate) use queued::record_cooldown as record_rate_limit;
pub(crate) use queued::record_stalled_first_report;
pub(crate) use queued::reset_stalled;
pub(crate) use queued::reset_stalled_on_activity;
pub(crate) use queued::reset_unclaimed;
pub(crate) use queued::stalled_activity_after;
pub(crate) use recovery::{
    GEMINI_MAX_SUBAGENTS, GeminiParallelism, StopReason, claim_deadline, compare_runtime,
};
use runtime::record_runtime;
pub(crate) use runtime::{record_observed, verified_value, visible_verification};

fn external(task: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "id",
        "task_id",
        "queue",
        "name",
        "status",
        "internal_phase",
        "revision",
        "cursor",
        "instructions",
        "payload",
        "model",
        "mode",
        "effort",
        "subagent_count",
        "gemini_parallelism",
        "created_at",
        "claimed_at",
        "lease_ttl_sec",
        "soft_deadline_minutes",
        "completed_at",
        "requested_runtime",
        "verified_runtime",
        "progress",
        "result",
        "result_id",
        "error",
    ] {
        if let Some(value) = task.get(key)
            && (key != "gemini_parallelism" || !value.is_null())
        {
            result[key] = value.clone();
        }
    }
    if result["instructions"].is_null() {
        result["instructions"] = task["prompt"].clone();
    }
    let prompt = if crate::sampling::is_sample(task) {
        let prompt = crate::sampling::instructions(task);
        result["instructions"] = json!(prompt);
        json!(prompt)
    } else {
        task["prompt"].clone()
    };
    result["payload"] = json!({"prompt":prompt,"requested_runtime":task["requested_runtime"]});
    result
}

fn permitted_account(tx: &Tx<'_>, principal: &Value) -> Result<Value> {
    let slot = text(principal, "principal_id")?;
    ensure!(ident(slot), "UNAUTHORIZED");
    let account = tx.require(&format!("acct:{slot}"))?;
    ensure!(account["enabled"] == true, "ACCOUNT_DISABLED");
    Ok(account)
}

#[cfg(test)]
fn list(tx: &Tx<'_>, account: &Value, args: &Value) -> Result<Value> {
    list_at(None, tx, account, args, now())
}

fn list_at(
    polls: Option<&doorbell::PollLedger>,
    tx: &Tx<'_>,
    account: &Value,
    args: &Value,
    at: u64,
) -> Result<Value> {
    const BATCH: usize = 256;
    const BUDGET: usize = 384 * 1024;

    let slot = text(account, "principal_id")?;
    let prefix = format!("queue:{slot}:");
    ensure!(args["queue"] == account["queue"], "FORBIDDEN");
    let after = args["after"].as_u64().unwrap_or_default();
    let limit = args["limit"].as_u64().unwrap_or(25) as usize;
    let mut position = format!("{prefix}{after:020}");
    let mut found = Vec::<Value>::new();
    let mut reply = json!({"tasks":[],"next_cursor":u64::MAX});
    if account["provider"] == "dot" {
        if let Some(ledger) = polls {
            ledger.record_poll(slot, at);
            tx.dot_diag.record(slot, "list_polled", None, None, at);
        }
        let mut health = crate::events::slot_subscription_health(tx, slot, at)?;
        health["remaining_sec"] = health["expires_at"]
            .as_u64()
            .map(|end| json!(end.saturating_sub(at) / 1000))
            .unwrap_or(Value::Null);
        if doorbell::recommended(account, at) {
            doorbell::annotate(&mut health, account, at);
        }
        reply["subscription_health"] = health;
    }
    let mut bytes = serde_json::to_vec(&reply)?.len();
    let visible = |task: &Value| {
        task["slot_id"] == account["principal_id"]
            && task["queue"] == account["queue"]
            && args
                .get("status")
                .is_none_or(|status| status == &task["status"])
            && task["available_at"].as_u64().unwrap_or(0) <= at
    };
    let mut append = |task: &Value| -> Result<Option<Value>> {
        let view = external(task);
        bytes += serde_json::to_vec(&view)?.len() + usize::from(!found.is_empty());
        if let Some(previous) = found.last()
            && (found.len() >= limit || bytes > BUDGET)
        {
            return Ok(Some(previous["cursor"].clone()));
        }
        found.push(view);
        Ok(None)
    };
    if matches!(args["status"].as_str(), Some("queued" | "running")) {
        let verified = tx
            .get("system:active_index_verified_v1")?
            .and_then(|value| value.as_bool());
        let indexed = match verified {
            Some(verified) => verified,
            None => match tx.get("system:cursor")?.and_then(|value| value.as_u64()) {
                Some(last) => tx
                    .page(&prefix, &format!("{prefix}{last:020}"), 1)?
                    .is_empty(),
                None => tx.page(&prefix, &position, 1)?.is_empty(),
            },
        };
        if indexed {
            let capacity = limit.max(1).saturating_add(1);
            let mut pending = std::collections::BTreeMap::new();
            let mut anchor = "active:".to_owned();
            loop {
                let rows = tx.page("active:", &anchor, BATCH)?;
                let exhausted = rows.len() < BATCH;
                for (key, _) in rows {
                    let id = &key["active:".len()..];
                    if let Some(task) = tx.get(&format!("task:{id}"))?
                        && active(&task)
                        && visible(&task)
                        && let Some(cursor) =
                            task["cursor"].as_u64().filter(|cursor| *cursor > after)
                        && (pending.len() < capacity
                            || pending
                                .last_key_value()
                                .is_some_and(|(last, _)| cursor < *last))
                        && tx
                            .get(&format!("{prefix}{cursor:020}"))?
                            .as_ref()
                            .and_then(Value::as_str)
                            == Some(id)
                    {
                        pending.insert(cursor, task);
                        if pending.len() > capacity {
                            pending.pop_last();
                        }
                    }
                    anchor = key;
                }
                if exhausted {
                    break;
                }
            }
            let mut next_cursor = Value::Null;
            for task in pending.into_values() {
                if let Some(cursor) = append(&task)? {
                    next_cursor = cursor;
                    break;
                }
            }
            reply["tasks"] = Value::Array(found);
            reply["next_cursor"] = next_cursor;
            return Ok(reply);
        }
    }
    let cursor = 'scan: loop {
        let keys = tx.page(&prefix, &position, BATCH)?;
        let exhausted = keys.len() < BATCH;
        for (key, id) in keys {
            ensure!(key > position, "CORRUPT_TASK_CURSOR");
            position = key;
            let Some(id) = id.as_str() else {
                bail!("INVALID_TASK_ID")
            };
            let task = tx.require(&format!("task:{id}"))?;
            if visible(&task)
                && let Some(cursor) = append(&task)?
            {
                break 'scan cursor;
            }
        }
        if exhausted {
            break Value::Null;
        }
    };
    reply["tasks"] = Value::Array(found);
    reply["next_cursor"] = cursor;
    Ok(reply)
}

fn lease_valid(task: &Value, args: &Value) -> Result<()> {
    let digest = sha(text(args, "lease_token")?);
    let expected = task["lease_hash"].as_str().unwrap_or("");
    ensure!(
        bool::from(expected.as_bytes().ct_eq(digest.as_bytes())),
        "LEASE_INVALID"
    );
    Ok(())
}

pub(crate) fn last_activity_at(task: &Value) -> Option<u64> {
    let approval = task["last_approval_activity_at"].as_u64().filter(|_| {
        task["provider"] == "gemini_web"
            && task["mode"] == "task"
            && task["lease_generation"].as_u64().is_some_and(|generation| {
                generation != 0 && task["approval_activity_generation"] == generation
            })
    });
    [
        task["last_heartbeat_at"].as_u64(),
        task["progress"]["at"].as_u64(),
        task["claimed_at"].as_u64(),
        task["lease_recovered_at"].as_u64(),
        io::last_activity_at(task),
        approval,
    ]
    .into_iter()
    .flatten()
    .max()
    .or_else(|| task["created_at"].as_u64())
}

pub(crate) fn idle_sec(task: &Value, at: u64) -> Option<u64> {
    last_activity_at(task).map(|last| at.saturating_sub(last) / 1000)
}

pub(crate) fn lease_elapsed(task: &Value, at: u64) -> bool {
    phase(task) == "claimed_by_model"
        && task["lease_expires_at"]
            .as_u64()
            .is_some_and(|deadline| at >= deadline)
}

fn lease_deadline(start: u64, task: &Value, args: &Value) -> u64 {
    let default = if task["provider"] == "gemini_web" && task["mode"] == "task" {
        1800
    } else {
        900
    };
    start.saturating_add(
        args["lease_seconds"]
            .as_u64()
            .or_else(|| task["lease_ttl_sec"].as_u64())
            .unwrap_or(default)
            .clamp(30, MAX_LEASE_SECONDS)
            .saturating_mul(1000),
    )
}

fn cap_sample_lease(task: &Value, deadline: u64) -> u64 {
    if task["provider"] == "dot"
        && crate::sampling::is_sample(task)
        && task["sample_lease_cap_sec"] == 900
        && let Some(claimed) = task["claimed_at"].as_u64()
    {
        return deadline.min(claimed.saturating_add(900_000));
    }
    deadline
}

fn grant(app: &App, task: &mut Value, args: &Value, epoch: u64) -> Result<Value> {
    let recovering = matches!(task["provider"].as_str(), Some("dot" | "gemini_web"))
        && phase(task) == "claimed_by_model"
        && !crate::sampling::is_sample(task);
    let web_rotation = recovering && task["provider"] == "gemini_web";
    ensure!(
        task["available_at"].as_u64().unwrap_or(0) <= epoch,
        "NOT_READY"
    );
    let prior_io = recovering && io::last_activity_at(task).is_some();
    if web_rotation {
        app.recovery.consume(task, args, epoch)?;
    } else if task["provider"] == "gemini_web" {
        ensure!(phase(task) == "send_permitted_unclaimed", "NOT_PERMITTED");
        ensure!(
            bool::from(
                text(task, "claim_token_hint")?
                    .as_bytes()
                    .ct_eq(text(args, "claim_token_hint")?.as_bytes())
            ),
            "LEASE_INVALID"
        );
    } else {
        if recovering {
            ensure!(
                task["lease_expires_at"]
                    .as_u64()
                    .is_some_and(|end| epoch < end),
                "LEASE_EXPIRED"
            );
            ensure!(
                task["claimed_at"].is_u64()
                    && task["lease_generation"]
                        .as_u64()
                        .is_some_and(|generation| generation > 0),
                "LEASE_INVALID"
            );
        } else {
            ensure!(phase(task) == "queued", "ALREADY_CLAIMED");
            ensure!(
                claim_deadline(app, task).is_none_or(|deadline| epoch < deadline),
                "LEASE_EXPIRED"
            );
        }
        let next = task["lease_generation"]
            .as_u64()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("LEASE_INVALID"))?;
        task["lease_generation"] = json!(next);
    }
    let lease = token();
    task["lease_hash"] = json!(sha(&lease));
    if recovering {
        if prior_io {
            task["dot_had_io_activity"] = json!(true);
        }
        task["lease_recovered_at"] = json!(epoch);
    } else {
        task["claimed_at"] = json!(epoch);
        task["lease_recovered_at"] = Value::Null;
        if let Some(fields) = task.as_object_mut() {
            fields.remove("dot_first_report_rerouted_gen");
            fields.remove("dot_first_report_rerouted_at");
            fields.remove("dot_had_io_activity");
        }
    }
    task["internal_phase"] = json!("claimed_by_model");
    task["status"] = json!("running");
    if !web_rotation {
        let mut deadline = lease_deadline(epoch, task, args);
        if recovering && args["lease_seconds"].is_null() {
            deadline = deadline.max(task["lease_expires_at"].as_u64().unwrap_or_default());
        }
        let deadline = cap_sample_lease(task, deadline);
        task["lease_expires_at"] = json!(deadline);
        io::grant(task, epoch, deadline);
        task["reminders"] = json!(0);
    }
    let mut policy = json!({
        "access":task["workspace"]["access"].as_str().unwrap_or("none"),
        "applies_to":"workspace",
        "inbox":{"access":"ro"},
        "outbox":{"writable":true,"target_root":"outbox","write_once":true},
        "description":"access 只表示额外挂载目录 workspace 的权限。任务附件 inbox 只读。持有效租约可向交卷箱 outbox 提交新文件，即使 access 为 none 或 ro。rel_path 填相对文件名，不加 outbox/ 前缀。"
    });
    if task["workspace"].is_object() {
        for key in ["allowed_globs", "read_globs", "write_globs"] {
            if key == "allowed_globs" || task["workspace"].get(key).is_some() {
                policy[key] = task["workspace"][key].clone();
            }
        }
    }
    if crate::sampling::is_sample(task) {
        policy = json!({"access":"none","applies_to":"workspace","outbox":{"writable":false},
            "description":"只接受本次纯文本取样，禁止所有工作区读写。"});
    }
    let mut response = json!({"task":external(task),"lease_token":lease,"lease_generation":task["lease_generation"],
        "lease_expires_at":task["lease_expires_at"],
        "workspace_policy":policy,"inbox_manifest":task["inbox_manifest"]});
    if recovering {
        response["recovered"] = json!(true);
        response["artifact_count"] = json!(task["manifest"].as_array().map_or(0, Vec::len));
        response["recovery_note"] = json!(
            "已换发本任务凭证，旧凭证失效。用 workspace_list 查看已提交文件，未完成的分块请用新 file_id 从头上传；先用 heartbeat_task 核对补充消息，按 op_id 去重，处理后用 ack_steer_seq 确认连续序号。"
        );
    }
    Ok(response)
}

fn pending(task: &mut Value, args: &Value, heartbeat: bool) -> Result<Vec<Value>> {
    let dot = task["provider"] == "dot";
    if !dot {
        runner::prefer_heartbeat(task)?;
    }
    let same_lease = task["steer_lease_generation"] == task["lease_generation"];
    let acknowledged = task["acknowledged_steer_seq"].as_u64().unwrap_or_default();
    let delivered = if same_lease {
        task["delivered_steer_seq"].as_u64().unwrap_or(acknowledged)
    } else {
        acknowledged
    };
    let ack = args["ack_steer_seq"].as_u64().unwrap_or(acknowledged);
    ensure!(
        (acknowledged..=delivered).contains(&ack),
        "INVALID_ARGUMENT ack_steer_seq"
    );
    let after = args["steers_after"].as_u64().unwrap_or(delivered);
    ensure!(
        (ack..=delivered).contains(&after),
        "INVALID_ARGUMENT steers_after"
    );
    let through = task["recovery_steers_through"].as_u64();
    let replay = heartbeat && !dot && through.is_some_and(|limit| limit == 0 || ack < limit);
    let after = if replay { ack } else { after };
    task["acknowledged_steer_seq"] = json!(ack);
    let mut messages: Vec<_> = task["steers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|steer| dot || steer["delivery_route"] == "pending_steers")
        .filter_map(|steer| {
            let sequence = steer.get("heartbeat_seq").unwrap_or(&steer["message_seq"]);
            if sequence.as_u64()? <= after {
                return None;
            }
            let mut message = json!({
                "message_seq":sequence,"op_id":steer["op_id"],"prompt":steer["prompt"],
                "attachments":steer["fallback_attachments"]
            });
            if sequence != &steer["message_seq"] {
                message["original_message_seq"] = steer["message_seq"].clone();
            }
            Some(message)
        })
        .collect();
    messages.sort_by_key(|message| message["message_seq"].as_u64());
    if !dot || !messages.is_empty() {
        task["steer_lease_generation"] = task["lease_generation"].clone();
    }
    if let Some(last) = messages.last() {
        task["delivered_steer_seq"] =
            json!(delivered.max(last["message_seq"].as_u64().unwrap_or_default()));
    }
    if replay {
        let mut operations = std::collections::HashSet::new();
        for steer in task["steers"].as_array().into_iter().flatten() {
            let Some(sequence) = steer["message_seq"].as_u64() else {
                continue;
            };
            let gate = &task["runner_gates"][sequence.to_string().as_str()];
            let acknowledged = steer["delivery_route"] == "pending_steers"
                && steer["heartbeat_seq"].as_u64().unwrap_or(sequence) <= ack;
            let on_page = gate["send_permitted_at"].is_u64() && gate["op_id"] == steer["op_id"];
            if (acknowledged || on_page)
                && let Some(id) = steer["op_id"].as_str()
            {
                operations.insert(id.to_owned());
            }
        }
        messages.retain(|message| {
            message["op_id"]
                .as_str()
                .is_none_or(|id| operations.insert(id.to_owned()))
        });
        if through == Some(0) || messages.is_empty() {
            task["recovery_steers_through"] = messages
                .last()
                .map(|message| message["message_seq"].clone())
                .unwrap_or(Value::Null);
        }
    } else if through.is_some_and(|limit| limit > 0 && ack >= limit) {
        task["recovery_steers_through"] = Value::Null;
    }
    Ok(messages)
}

fn check_lease(task: &Value, args: &Value, at: u64) -> Result<()> {
    lease_valid(task, args)?;
    ensure!(
        phase(task) == "claimed_by_model"
            && task["lease_expires_at"].as_u64().unwrap_or_default() > at,
        "LEASE_EXPIRED"
    );
    Ok(())
}

fn account_io(task: &mut Value, input_size: u64, answer: &Value) -> Result<()> {
    let output_size = serde_json::to_vec(answer)?.len() as u64;
    task["gateway_visible_bytes_in"] = json!(
        task["gateway_visible_bytes_in"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(input_size)
    );
    task["gateway_visible_bytes_out"] = json!(
        task["gateway_visible_bytes_out"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(output_size)
    );
    let nonempty_frames = u64::from(input_size > 0) + u64::from(output_size > 0);
    task["gateway_visible_tokens_floor"] = json!(
        task["gateway_visible_tokens_floor"]
            .as_u64()
            .unwrap_or_default()
            .saturating_add(nonempty_frames)
    );
    Ok(())
}

fn complete_view(task: &Value) -> Value {
    json!({"task":external(task),"manifest":task["manifest"],"result_id":task["result_id"]})
}

fn finish_digest(args: &Value) -> Result<String> {
    let mut body = args.clone();
    if let Some(fields) = body.as_object_mut() {
        fields.remove("lease_token");
    }
    Ok(sha(serde_json::to_vec(&body)?))
}

pub fn call(
    app: &App,
    principal: &Value,
    name: &str,
    args: &Value,
    input_size: u64,
) -> Result<Value> {
    call_with_clock(app, principal, name, args, input_size, now)
}

fn call_with_clock(
    app: &App,
    principal: &Value,
    name: &str,
    args: &Value,
    input_size: u64,
    clock: impl Fn() -> u64,
) -> Result<Value> {
    call_at(app, principal, name, args, input_size, clock, None)
}

pub(crate) fn call_http(
    app: &App,
    principal: &Value,
    name: &str,
    args: &Value,
    input_size: u64,
    trace: Option<&crate::sampling::timing::Exchange>,
) -> Result<Value> {
    match trace {
        Some(exchange) => call_at(app, principal, name, args, input_size, now, Some(exchange)),
        None => call(app, principal, name, args, input_size),
    }
}

fn call_at(
    app: &App,
    principal: &Value,
    name: &str,
    args: &Value,
    input_size: u64,
    clock: impl Fn() -> u64,
    trace: Option<&crate::sampling::timing::Exchange>,
) -> Result<Value> {
    if name == "list_tasks" {
        return app.read(|tx| {
            list_at(
                Some(&app.dot_polls),
                tx,
                &permitted_account(tx, principal)?,
                args,
                clock(),
            )
        });
    }
    let id = text(args, "task_id")?;
    ensure!(ident(id), "TASK_NOT_FOUND");
    let load = |tx: &Tx<'_>| -> Result<Value> {
        let account = permitted_account(tx, principal)?;
        let task = tx.require(&format!("task:{id}"))?;
        ensure!(
            task["slot_id"] == account["principal_id"] && task["queue"] == account["queue"],
            "TASK_NOT_FOUND"
        );
        if name == "claim_task"
            && phase(&task) == "claimed_by_model"
            && task["provider"] == "gemini_web"
        {
            web_recovery::authorize(tx, principal, &account, &task)?;
        }
        if name == "claim_task" && phase(&task) == "claimed_by_model" && task["provider"] == "dot" {
            ensure!(
                account["provider"] == "dot"
                    && principal["principal_id"] == task["slot_id"]
                    && task["queue"]
                        .as_str()
                        .is_some_and(|queue| !queue.is_empty())
                    && principal
                        .get("queue")
                        .is_none_or(|queue| queue == &task["queue"]),
                "TASK_NOT_FOUND"
            );
        }
        Ok(task)
    };
    if name == "get_task" {
        return app.read(|tx| Ok(json!({"task":external(&load(tx)?)})));
    }
    if name.starts_with("workspace_")
        && app.read(|tx| Ok(crate::sampling::is_sample(&load(tx)?)))?
    {
        app.write(|tx| {
            let mut task = load(tx)?;
            check_lease(&task, args, clock())?;
            task["sample_fault"] = json!("workspace_attempt");
            tx.save_task(&task)
        })?;
        bail!("SAMPLE_TEXT_ONLY");
    }
    if matches!(
        name,
        "workspace_read_chunk" | "workspace_read_image" | "workspace_list"
    ) {
        let snapshot = app.read(|tx| {
            let snapshot = load(tx)?;
            check_lease(&snapshot, args, clock())?;
            Ok(snapshot)
        })?;
        let (answer, effect) = workspace::read_with_effect(app, &snapshot, name, args)?;
        io::finish_read(app, &answer, input_size, effect, |tx| {
            let task = load(tx)?;
            let at = clock();
            check_lease(&task, args, at)?;
            ensure!(
                task["lease_generation"] == snapshot["lease_generation"],
                "LEASE_INVALID"
            );
            Ok((task, at))
        })?;
        return Ok(answer);
    }
    let apply = |tx: &mut Tx<'_>| {
        let mut task = load(tx)?;
        let admitted_at = clock();
        if name != "claim_task" {
            lease_valid(&task, args)?;
            if name == "complete_task" && phase(&task) == "completed" {
                ensure!(
                    task["result_hash"] == finish_digest(args)?,
                    "RESULT_CONFLICT"
                );
                return Ok(complete_view(&task));
            }
            ensure!(
                phase(&task) == "claimed_by_model"
                    && task["lease_expires_at"].as_u64().unwrap_or(0) > admitted_at,
                "LEASE_EXPIRED"
            );
        }
        task["revision"] = json!(task["revision"].as_u64().unwrap_or(0) + 1);
        let sample = crate::sampling::is_sample(&task);
        let answer = match name {
            "claim_task" => {
                let granted = grant(app, &mut task, args, admitted_at)?;
                if task["provider"] == "dot" && granted["recovered"] != true {
                    crate::sampling::record_dot_claim(tx, &mut task)?;
                    if !sample {
                        queued::record_claim(tx, &task, admitted_at)?;
                        queued::stamp_stalled_claim(tx, &mut task)?;
                    }
                } else if task["provider"] == "dot" && !sample {
                    doorbell::rebind_reprobe(tx, &task)?;
                }
                granted
            }
            "heartbeat_task" | "report_progress" => {
                if sample {
                    crate::sampling::observe(&mut task, name, args, trace)?;
                } else {
                    record_runtime(&mut task, args);
                }
                let at = clock();
                let mut deadline = lease_deadline(at, &task, args);
                if args["lease_seconds"].is_null() {
                    deadline = deadline.max(task["lease_expires_at"].as_u64().unwrap_or_default());
                }
                let deadline = cap_sample_lease(&task, deadline);
                io::explicit_renew(&mut task, at, deadline);
                task["last_heartbeat_at"] = json!(at);
                if name == "report_progress" && !sample {
                    let summary = text(args, "summary")?;
                    ensure!(summary.len() <= 8192, "INVALID_ARGUMENT");
                    task["progress"] = json!({"summary":summary,"percent":args["percent"],"at":at});
                    if task["provider"] == "dot"
                        && args["percent"]
                            .as_u64()
                            .is_some_and(|value| (1..=100).contains(&value))
                        && !summary.trim().is_empty()
                    {
                        doorbell::record_reprobe(tx, &task, at)?;
                    }
                }
                queued::reset_stalled_on_activity(tx, &task, at)?;
                task["lease_expires_at"] = json!(deadline);
                task["reminders"] = json!(0);
                let mut report = json!({"ok":true,"pending_steers":pending(&mut task,args,name == "heartbeat_task")?,"lease_expires_at":task["lease_expires_at"]});
                if name == "heartbeat_task" {
                    report["task"] = external(&task);
                }
                report
            }
            "complete_task" => {
                ensure!(!args["result"].is_null(), "INVALID_ARGUMENT");
                if sample {
                    crate::sampling::observe(&mut task, name, args, trace)?;
                } else {
                    record_runtime(&mut task, args);
                    workspace::finish(app, tx, &mut task, args)?;
                    task["result"] = args["result"].clone();
                }
                task["result_id"] = json!(uid("result_"));
                task["result_hash"] = json!(finish_digest(args)?);
                task["internal_phase"] = json!("completed");
                task["status"] = json!("completed");
                task["completed_at"] = json!(now());
                complete_view(&task)
            }
            "release_task" => {
                let cause = &args["error"];
                let has_output = StopReason::has_release_output(&task)
                    || args["partial_artifacts"]
                        .as_array()
                        .is_some_and(|items| !items.is_empty());
                if !sample && let Some(items) = args.get("partial_artifacts") {
                    ensure!(
                        items
                            .as_array()
                            .is_some_and(|entries| entries.len() <= 1024),
                        "INVALID_ARGUMENT partial_artifacts"
                    );
                    task["partial_artifacts"] = items.clone();
                }
                if !sample {
                    record_runtime(&mut task, args);
                }
                let rate_limited = cause["code"] == 429
                    || cause["code"] == "RATE_LIMITED"
                    || cause["code"] == "QUOTA_EXHAUSTED"
                    || cause == "429";
                let cooldown_until = if rate_limited {
                    let delay = args["delay_seconds"]
                        .as_u64()
                        .unwrap_or(300)
                        .clamp(60, 86400);
                    Some(admitted_at.saturating_add(1000 * delay))
                } else if !sample
                    && task["provider"] == "dot"
                    && StopReason::platform_transient_release(cause)
                    && !has_output
                    && {
                        let prefix = format!("workspace_upload:{id}:");
                        tx.page(&prefix, &prefix, 1)?.is_empty()
                    }
                {
                    Some(admitted_at.saturating_add(PLATFORM_TRANSIENT_COOLDOWN_MS))
                } else {
                    None
                };
                if let Some(until) = cooldown_until {
                    let key = format!("acct:{}", text(&task, "slot_id")?);
                    let mut account = tx.require(&key)?;
                    queued::record_cooldown(&mut account, until);
                    task["cooldown_until"] = account["cooldown_until"].clone();
                    tx.put(&key, &account)?;
                }
                if !sample && task["provider"] == "dot" {
                    doorbell::end_reprobe(tx, &task, admitted_at)?;
                }
                let tries = task["retry_count"].as_u64().unwrap_or_default();
                if !sample
                    && cooldown_until.is_none()
                    && StopReason::may_retry_release(cause)
                    && args["retry"] == true
                    && task["provider"] == "dot"
                    && tries < 2
                    && task["manifest"].as_array().is_none_or(Vec::is_empty)
                    && task["workspace"]["access"] != "rw"
                {
                    task["internal_phase"] = json!("queued");
                    task["status"] = json!("queued");
                    task["lease_hash"] = Value::Null;
                    if let Some(fields) = task.as_object_mut() {
                        fields.remove("ws_io");
                        fields.remove("dot_had_io_activity");
                    }
                    task["verified_runtime"] = Value::Null;
                    task["runtime_mismatch"] = Value::Null;
                    task["verification_source"] = json!("unverified");
                    task["verification_field_sources"] = json!({});
                    task["verified_fields"] = json!([]);
                    task["retry_count"] = json!(tries + 1);
                    let delay = args["delay_seconds"].as_u64().unwrap_or_default().min(3600);
                    queued::record_retry(tx, &mut task, admitted_at, delay)?;
                } else {
                    task["internal_phase"] = json!("failed");
                    task["status"] = json!("failed");
                    task["completed_at"] = json!(now());
                }
                task["error"] = if sample {
                    json!({"code":if rate_limited { "RATE_LIMITED" } else { "SAMPLE_FAILED" }})
                } else {
                    StopReason::release_record(cause)
                };
                if !sample
                    && task["internal_phase"] == "failed"
                    && task["error"]["reason_code"] == "RUNTIME_MISMATCH"
                {
                    task["runtime_mismatch"] = json!(true);
                }
                json!({"task":external(&task)})
            }
            "workspace_write_chunk" | "workspace_commit_artifact" => {
                let permit = io::Permit::new(&task, admitted_at)?;
                let (answer, effect) =
                    workspace::write_with_effect(app, tx, &mut task, name, args, &|effect| {
                        permit.check(effect, clock())
                    })?;
                permit.record(&mut task, effect, clock());
                answer
            }
            _ => bail!("UNKNOWN_TOOL"),
        };
        if !sample {
            account_io(&mut task, input_size, &answer)?;
        }
        tx.save_task(&task)?;
        Ok(answer)
    };
    if matches!(
        name,
        "workspace_write_chunk" | "workspace_commit_artifact" | "complete_task"
    ) {
        app.file_write(Some(id), apply)
    } else {
        app.write(apply)
    }
}

pub fn maintain(app: &App) -> Result<()> {
    maintain_with_clock(app, now)
}

fn reminder_due(task: &Value, epoch: u64) -> bool {
    phase(task) == "claimed_by_model"
        && task["provider"] == "dot"
        && !crate::sampling::is_sample(task)
        && task["lease_expires_at"]
            .as_u64()
            .is_some_and(|deadline| epoch < deadline && deadline - epoch <= 60_000)
        && task["reminders"].as_u64().unwrap_or(0) < 2
        && task["last_reminder_at"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(30_000)
            < epoch
}

fn maintain_with_clock(app: &App, clock: impl Fn() -> u64) -> Result<()> {
    let at = clock();
    let (due, check_files, expired_slots) = app.read(|tx| {
        let tasks = tx.active_tasks()?;
        let mut due = runner::needs_tick(app, tx, &tasks, at)?
            || tx
                .get("speed:pending")?
                .is_some_and(|pending| crate::sampling::pending_expired(&pending, at))
            || events::has_followup_due(tx, at)?
            || crate::local::reroute::can_redistribute(app, tx, &tasks, at)?;
        let mut check_files = Vec::new();
        for task in &tasks {
            if reminder_due(task, at) {
                check_files.push(text(task, "id")?.to_owned());
            }
            due |= claim_deadline(app, task).is_some_and(|deadline| at >= deadline)
                || (phase(task) == "queued" && queued::notification_due(task, at))
                || (phase(task) == "claimed_by_model" && lease_elapsed(task, at));
        }
        Ok((due, check_files, doorbell::wake::due_slots(app, tx, at)?))
    })?;
    let needs_poll_flush = app.dot_polls.needs_flush(at);
    let needs_diag_flush = app.dot_diag.needs_flush(at);
    if !due
        && check_files.is_empty()
        && expired_slots.is_empty()
        && !needs_poll_flush
        && !needs_diag_flush
    {
        return Ok(());
    }
    let mut partial = std::collections::HashMap::new();
    for id in &check_files {
        if ident(id) {
            let folder = app.root().join("workspaces").join(id).join("outbox");
            partial.insert(
                id.clone(),
                folder
                    .read_dir()
                    .is_ok_and(|mut files| files.next().is_some()),
            );
        }
    }
    let assignment_lane = if due || !check_files.is_empty() {
        app.try_assignment_lane()
    } else {
        None
    };
    let dirty_polls = app.dot_polls.dirty_snapshot(at, false);
    let dirty_diag = app.dot_diag.dirty_snapshot(at, false);
    let mut flushed_polls = Vec::new();
    let mut wrote_poll_meta = false;
    let mut flushed_diag_version = None::<u64>;
    let mut wake_commands = Vec::new();
    let flush_epoch = app.write(|tx| {
        let epoch = clock();
        if !dirty_polls.is_empty() || app.dot_polls.needs_meta_flush(epoch) {
            let (outcomes, meta_written) = app
                .dot_polls
                .write_dirty_in_tx(tx, &dirty_polls, epoch)?;
            flushed_polls = outcomes;
            wrote_poll_meta = meta_written;
        }
        if let Some((ver, ref slots, ref evs)) = dirty_diag {
            doorbell::DotDiagnostics::write_snapshot_in_tx(tx, slots, evs)?;
            flushed_diag_version = Some(ver);
        }
        for slot in &expired_slots {
            if let Some(cmd) =
                doorbell::wake::claim_if_due(tx, &app.config, slot, "no_subscription", epoch)?
            {
                wake_commands.push(cmd);
            }
        }
        if !due && check_files.is_empty() {
            return Ok(epoch);
        }
        let mut tasks = tx.active_tasks()?;
        runner::tick_with_tasks(app, tx, &mut tasks, epoch)?;
        crate::sampling::expire(tx, epoch)?;
        events::pump_queue_followup(tx, epoch)?;
        for task in &mut tasks {
            if tx.file_busy(task) {
                continue;
            }
            if claim_deadline(app, task).is_some_and(|deadline| epoch >= deadline) {
                task["internal_phase"] = json!("expired");
                task["error"] = json!({"code":"DOT_UNCLAIMED"});
                task["completed_at"] = json!(epoch);
                task["revision"] = json!(task["revision"].as_u64().unwrap_or(0) + 1);
                if !crate::sampling::is_sample(&task) {
                    let budget_protected = task["provider"] == "dot"
                        && task["dot_bell_sent_at"].is_null()
                        && matches!(
                            events::waiting_for_bell(
                                tx,
                                &task,
                                epoch,
                                doorbell::AFTER_REMINDER_MS,
                                app.config["dot_reroute_after_sec"]
                                    .as_u64()
                                    .unwrap_or(270)
                                    .saturating_mul(1000),
                            )?,
                            events::BellWaitState::LocalBudgetDeferred { .. }
                        );
                    if !budget_protected {
                        queued::record_unclaimed(tx, &task, epoch)?;
                    }
                    if task["provider"] == "dot"
                        && let Some(slot) = task["slot_id"]
                            .as_str()
                            .filter(|slot| ident(slot))
                            .map(str::to_owned)
                    {
                        tx.dot_diag.record(
                            &slot,
                            "expired_unclaimed",
                            task["id"].as_str(),
                            if budget_protected {
                                Some("budget_deferred")
                            } else {
                                None
                            },
                            epoch,
                        );
                        let key = format!("acct:{slot}");
                        if !budget_protected
                            && task["dot_suspect_recorded_slot"] != slot.as_str()
                            && let Some(mut account) = tx.get(&key)?.filter(|acct| {
                                acct["provider"] == "dot" && acct["enabled"] == true
                            })
                        {
                            let sub_ids = events::slot_available_sub_ids(tx, &slot, epoch)?;
                            if (!sub_ids.is_empty() || doorbell::recommended(&account, epoch))
                                && doorbell::mark_suspect_with_subs(
                                    &mut account,
                                    &task,
                                    epoch,
                                    sub_ids,
                                )
                            {
                                task["dot_suspect_recorded_slot"] = json!(&slot);
                                tx.put(&key, &account)?;
                                tx.dot_diag.record(
                                    &slot,
                                    "suspect_marked",
                                    task["id"].as_str(),
                                    Some("expired_unclaimed"),
                                    epoch,
                                );
                                if let Some(cmd) = doorbell::wake::claim_if_due(
                                    tx,
                                    &app.config,
                                    &slot,
                                    "expired_unclaimed",
                                    epoch,
                                )? {
                                    wake_commands.push(cmd);
                                }
                            }
                        }
                    }
                }
                tx.save_task(&task)?;
                continue;
            }
            if phase(&task) == "queued" {
                queued::notify_if_due(tx, task, epoch)?;
                continue;
            }
            if !active(&task) || phase(&task) != "claimed_by_model" {
                continue;
            }
            let Some(deadline) = task["lease_expires_at"].as_u64() else {
                continue;
            };
            if epoch >= deadline {
                queued::record_stalled(tx, task, epoch)?;
                if task["provider"] == "dot"
                    && !crate::sampling::is_sample(task)
                    && let (Some(slot), Some(claim_start)) = (
                        task["slot_id"].as_str().filter(|slot| ident(slot)),
                        queued::claim_start_at(task),
                    )
                    && queued::has_no_claim_activity(app, tx, task)?
                    && !queued::stalled_activity_after(tx, slot, task, claim_start)?
                {
                    let key = format!("acct:{slot}");
                    if let Some(mut account) = tx
                        .get(&key)?
                        .filter(|acct| acct["provider"] == "dot" && acct["enabled"] == true)
                    {
                        let sub_ids = events::slot_available_sub_ids(tx, slot, epoch)?;
                        if doorbell::mark_stalled_suspect_with_subs(
                            &mut account,
                            text(task, "id")?,
                            claim_start,
                            epoch,
                            sub_ids,
                        ) {
                            tx.put(&key, &account)?;
                            tx.dot_diag.record(
                                slot,
                                "suspect_marked",
                                task["id"].as_str(),
                                Some("lease_expired_stalled"),
                                epoch,
                            );
                            if let Some(cmd) = doorbell::wake::claim_if_due(
                                tx,
                                &app.config,
                                slot,
                                "lease_expired_stalled",
                                epoch,
                            )? {
                                wake_commands.push(cmd);
                            }
                        } else {
                            tx.put(&key, &account)?;
                        }
                    }
                } else if task["provider"] == "dot" && !crate::sampling::is_sample(task) {
                    doorbell::end_reprobe(tx, task, epoch)?;
                }
                task["internal_phase"] = json!("expired");
                let (code, message) = StopReason::expiry(&task).description();
                task["error"] = json!({"code":code,"message":message});
                task["completed_at"] = json!(epoch);
            } else if reminder_due(task, epoch)
                && let Some(has_files) = partial.get(text(task, "id")?)
            {
                task["partial_present"] = json!(has_files);
                task["last_reminder_at"] = json!(epoch);
                task["reminders"] = json!(task["reminders"].as_u64().unwrap_or(0) + 1);
                events::enqueue(tx, &task, "task.available")?;
            } else {
                continue;
            }
            task["revision"] = json!(task["revision"].as_u64().unwrap_or(0) + 1);
            tx.save_task(&task)?;
        }
        if assignment_lane.is_some() {
            let mut cmds = crate::local::reroute::redistribute(app, tx, &mut tasks, epoch)?;
            wake_commands.append(&mut cmds);
        }
        Ok(epoch)
    })?;
    if !flushed_polls.is_empty() || wrote_poll_meta {
        app.dot_polls
            .mark_flushed(&flushed_polls, wrote_poll_meta, flush_epoch);
    }
    if let Some(ver) = flushed_diag_version {
        app.dot_diag.mark_flushed(ver, flush_epoch);
    }
    for cmd in wake_commands {
        doorbell::wake::spawn_async(app.clone(), cmd);
    }
    Ok(())
}
