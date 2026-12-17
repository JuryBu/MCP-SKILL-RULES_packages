use super::*;
use crate::{lifecycle, local, now, text};

#[test]
fn simultaneous_queued_tasks_preserve_insertion_order_on_pull() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let runner = app.write(|tx| {
        spawn_task(tx, "z_first", START)?;
        spawn_task(tx, "a_second", START)?;
        pair(tx, "fifo_runner", "training")
    })?;
    let session = register(&app, &runner, "training", "fifo_boot", START)?;
    beat(&app, &runner, session, 1, START + 1, 0, json!([]))?;
    let first = pull(&app, &runner, session, "fifo_pull", START + 2)?;
    assert_eq!(first["task_id"], "z_first");
    Ok(())
}

fn model(app: &App, operation: &str, args: &Value) -> Result<Value> {
    lifecycle::call(app, &json!({"principal_id":SLOT}), operation, args, 0)
}

fn claim(app: &App) -> Result<(Credentials, u64, Value, Value)> {
    let (runner, session, lease) = started(app)?;
    assert!(text(&lease, "claim_prompt")?.contains("省略 lease_seconds"));
    let permit = begin(app, &runner, session, &lease, 0, "first", START + 3)?;
    assert_eq!(permit["permit_granted"], true);
    let result = model(
        app,
        "claim_task",
        &json!({"task_id":FIRST,"claim_token_hint":lease["claim_token_hint"]}),
    )?;
    let args = json!({"task_id":FIRST,"lease_token":result["lease_token"]});
    Ok((runner, session, lease, args))
}

fn started_with_parallelism(
    app: &App,
    mode: &str,
    parallelism: Value,
) -> Result<(Credentials, u64, Value)> {
    let runner = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        let mut task = tx.require(&format!("task:{FIRST}"))?;
        task["mode"] = json!(mode);
        task["instructions"] = json!("任务说明\n第二行");
        task["prompt"] = json!("原始题面\n第二行");
        task["lease_ttl_sec"] = json!(900);
        task["soft_deadline_minutes"] = json!(20);
        let count = if parallelism["kind"] == "hint" {
            parallelism["max"].as_u64().expect("测试建议数")
        } else {
            1
        };
        task["subagent_count"] = json!(count);
        task["requested_runtime"] = json!({
            "provider": "gemini_web", "model": "4_hydrogen", "mode": mode, "subagent_count": count
        });
        if !parallelism.is_null() {
            task["gemini_parallelism"] = parallelism;
        }
        tx.save_task(&task)?;
        pair(tx, "primary_fixture", "training")
    })?;
    let session = register(app, &runner, "training", "boot_first", START)?;
    beat(app, &runner, session, 1, START + 1, 0, json!([]))?;
    let assignment = pull(app, &runner, session, "parallelism_first", START + 2)?;
    Ok((runner, session, assignment))
}

#[test]
fn gemini_parallelism_frontloads_only_new_task_conversations_and_replays_identically() -> Result<()>
{
    for (mode, policy, allowed, hint) in [
        ("task", json!({"kind": "auto", "max": 10}), true, false),
        ("task", json!({"kind": "hint", "max": 8}), true, true),
        ("chat", json!({"kind": "hint", "max": 8}), false, false),
        ("task", Value::Null, false, false),
    ] {
        let (_directory, app) = crate::test_app()?;
        let (runner, session, assignment) = started_with_parallelism(&app, mode, policy)?;
        assert_eq!(assignment["action_kind"], "new_chat");
        assert_eq!(assignment["message_seq"], 0);
        let prompt = text(&assignment, "claim_prompt")?;
        assert!(prompt.contains("省略 lease_seconds"));
        assert!(prompt.contains("8192 字节"));
        assert!(prompt.contains("建议在领单后 20 分钟内"));
        assert!(prompt.ends_with("\n\n任务说明\n第二行\n\n原始题面\n第二行"));
        assert_eq!(
            prompt
                .matches(text(&assignment, "claim_token_hint")?)
                .count(),
            1
        );
        for fragment in [
            "最多 10 路，仅一层",
            "不向子代理传递认领提示、租约令牌或账号凭据",
            "由主对话统一认领、持租、续租",
            "调用 complete_task 前再用 heartbeat_task 读取并处理 pending_steers",
            "不把建议数当实绩",
        ] {
            assert_eq!(prompt.contains(fragment), allowed);
        }
        assert_eq!(prompt.contains("不超过 8 路"), hint);
        assert_eq!(
            pull(&app, &runner, session, "parallelism_first", START + 3)?,
            assignment
        );
        assert_eq!(
            app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.len()))?,
            1
        );
    }
    Ok(())
}

#[tokio::test]
async fn gemini_ten_suggested_does_not_add_a_hold_or_rewrite_a_follow_up() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (runner, session, assignment) =
        started_with_parallelism(&app, "task", json!({"kind": "hint", "max": 10}))?;
    assert_eq!(
        begin(&app, &runner, session, &assignment, 0, "first", START + 3)?["permit_granted"],
        true
    );
    let claim = model(
        &app,
        "claim_task",
        &json!({"task_id": FIRST, "claim_token_hint": assignment["claim_token_hint"]}),
    )?;
    closed(&app, &runner, session, &assignment)?;
    let follow_up = "补充：原文不改。\n请接着做。";
    local::call(
        &app,
        "swarm_send",
        &json!({"task_id": FIRST, "message": follow_up, "delivery_mode": "reopen_page"}),
    )
    .await?;
    let follow = pull(&app, &runner, session, "parallelism_follow_up", now())?;
    assert_eq!(follow["action_kind"], "follow_up");
    assert_eq!(follow["message_seq"], 1);
    assert_eq!(follow["lease_generation"], assignment["lease_generation"]);
    assert_eq!(follow["claim_prompt"], follow_up);
    assert!(follow["claim_token_hint"].is_null());
    assert!(!follow.to_string().contains(text(&claim, "lease_token")?));
    assert_eq!(
        app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.len()))?,
        1
    );
    Ok(())
}

#[test]
fn gemini_worker_report_records_actual_count_separately_from_the_hint_and_dom() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (runner, session, assignment) =
        started_with_parallelism(&app, "task", json!({"kind": "hint", "max": 8}))?;
    begin(&app, &runner, session, &assignment, 0, "first", START + 3)?;
    app.write(|tx| {
        lease::progress(
            tx,
            &runner,
            serde_json::from_value(json!({
                "session_gen": session, "task_id": FIRST, "lease_generation": assignment["lease_generation"],
                "message_seq": 0, "op_id": "first", "phase": "prompt_sent_unconfirmed",
                "observed_runtime": {"model": "4_hydrogen", "mode": "task"}
            }))?,
            START + 4,
        )
    })?;
    assert!(task(&app)?["verified_runtime"]["subagent_count"].is_null());
    let claimed = model(
        &app,
        "claim_task",
        &json!({"task_id": FIRST, "claim_token_hint": assignment["claim_token_hint"]}),
    )?;
    model(
        &app,
        "complete_task",
        &json!({
            "task_id": FIRST, "lease_token": claimed["lease_token"], "result": {"summary": "原稿"},
            "artifact_ids": [], "verified_runtime": {"subagent_count": 3},
        }),
    )?;
    let saved = task(&app)?;
    assert_eq!(saved["requested_runtime"]["subagent_count"], 8);
    assert_eq!(saved["verified_runtime"]["subagent_count"], 3);
    assert_eq!(saved["runtime_mismatch"], false);
    assert_eq!(saved["verification_source"], "mixed");
    assert_eq!(
        saved["verification_field_sources"],
        json!({"model": "runner_dom_verified", "mode": "runner_dom_verified", "subagent_count": "worker_report"})
    );
    Ok(())
}

fn busy(
    app: &App,
    runner: &Credentials,
    session: u64,
    lease: &Value,
    op_id: &str,
    at: u64,
) -> Result<Value> {
    app.write(|tx| {
        lease::progress(
            tx,
            runner,
            serde_json::from_value(json!({
                "task_id":FIRST,"slot_id":SLOT,"session_gen":session,"runner_id":runner.runner_id,
                "lease_generation":lease["lease_generation"],"message_seq":lease["message_seq"],
                "op_id":op_id,"phase":"dispatch_failed","retryable":true,
                "reason_code":"page_generating_busy","page_open":false
            }))?,
            at,
        )
    })
}

fn closed(app: &App, runner: &Credentials, session: u64, lease: &Value) -> Result<()> {
    let entry = ledger_entry(lease, false, true);
    beat(app, runner, session, 2, now(), 0, json!([entry]))?;
    Ok(())
}

#[tokio::test]
async fn recent_or_open_task_never_uses_the_page_or_requires_a_url() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, mut args) = claim(&app)?;
    let first = task(&app)?;
    assert_eq!(
        first["lease_expires_at"].as_u64(),
        first["claimed_at"].as_u64().map(|at| at + 1_800_000)
    );
    let message = json!({"task_id":FIRST,"message":"继续推理"});
    let receipt = local::call(&app, "swarm_send", &message).await?;
    assert_eq!(receipt["delivery_route"], "pending_steers");
    let entry = ledger_entry(&lease, true, true);
    let beat_response = beat(&app, &runner, session, 2, now(), 1, json!([entry]))?;
    assert_eq!(beat_response["steer_dispatches"], json!([]));
    let response = model(&app, "heartbeat_task", &args)?;
    assert_eq!(response["pending_steers"][0]["op_id"], receipt["op_id"]);
    let state = task(&app)?;
    assert_eq!(
        state["lease_expires_at"].as_u64(),
        state["last_heartbeat_at"].as_u64().map(|at| at + 1_800_000)
    );
    app.write(|tx| {
        let mut old = tx.require(&format!("task:{FIRST}"))?;
        old["claimed_at"] = json!(START);
        old["last_heartbeat_at"] = json!(START + 5);
        tx.save_task(&old)
    })?;
    let receipt = local::call(&app, "swarm_send", &message).await?;
    assert_eq!(receipt["delivery_route"], "pending_steers");
    assert!(receipt["idle_sec"].as_u64().unwrap_or(0) > 300);
    beat(
        &app,
        &runner,
        session,
        3,
        now(),
        0,
        json!([ledger_entry(&lease, false, true)]),
    )?;
    let stale = local::call(&app, "swarm_send", &message).await?;
    assert_eq!(stale["delivery_route"], "follow_up");
    args["summary"] = json!("恢复");
    let progress = model(&app, "report_progress", &args)?;
    assert_eq!(progress["pending_steers"][0]["op_id"], receipt["op_id"]);
    assert_eq!(progress["pending_steers"][1]["op_id"], stale["op_id"]);
    assert!(pull(&app, &runner, session, "empty", now())?.is_null());
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn busy_before_permission_preserves_late_message_after_a_newer_ack() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let dir = tempfile::tempdir()?;
    let (runner, session, lease, mut args) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    let input = dir.path().join("more.txt");
    std::fs::write(&input, b"proof")?;
    let first = local::call(
        &app,
        "swarm_send",
        &json!({
            "task_id":FIRST,"delivery_mode":"reopen_page","message":"补材料","attachments":[input]
        }),
    )
    .await?;
    let follow = pull(&app, &runner, session, "reopen", now())?;
    assert_eq!(follow["action_kind"], "follow_up");
    let second = local::call(
        &app,
        "swarm_send",
        &json!({
            "task_id":FIRST,"delivery_mode":"steer_only","message":"先看这条"
        }),
    )
    .await?;
    let next = model(&app, "heartbeat_task", &args)?;
    assert_eq!(next["pending_steers"].as_array().unwrap().len(), 1);
    assert_eq!(next["pending_steers"][0]["op_id"], second["op_id"]);
    args["ack_steer_seq"] = second["message_seq"].clone();
    model(&app, "heartbeat_task", &args)?;
    let op_id = text(&first, "op_id")?;
    assert!(busy(&app, &runner, session, &follow, "different", now()).is_err());
    assert!(busy(&app, &runner, session + 1, &follow, op_id, now()).is_err());
    let mut old = follow.clone();
    old["lease_generation"] = json!(42);
    assert!(busy(&app, &runner, session, &old, op_id, now()).is_err());
    busy(&app, &runner, session, &follow, op_id, now())?;
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    let mut entry = ledger_entry(&follow, false, true);
    entry["message_seq"] = first["message_seq"].clone();
    entry["op_id"] = first["op_id"].clone();
    let recovered_page = reconcile(&app, &runner, session, entry, now())?;
    assert_eq!(recovered_page["actions"][0]["action"], "wait_or_hold_page");
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    assert_eq!(
        begin(&app, &runner, session, &follow, 1, op_id, now())?["permit_granted"],
        false
    );
    let recovered = model(&app, "heartbeat_task", &args)?;
    let item = &recovered["pending_steers"][0];
    assert_eq!(item["op_id"], op_id);
    assert_eq!(item["original_message_seq"], first["message_seq"]);
    assert_eq!(item["message_seq"], 3);
    assert_eq!(item["prompt"], "补材料");
    assert_eq!(item["attachments"][0]["total_bytes"], 5);
    busy(&app, &runner, session, &follow, op_id, now())?;
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"],
        json!([])
    );
    args["steers_after"] = second["message_seq"].clone();
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"][0],
        *item
    );
    assert!(pull(&app, &runner, session, "no_second_send", now())?.is_null());
    Ok(())
}

#[tokio::test]
async fn delayed_busy_cannot_clear_new_page_or_repeat_permitted_send() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, _) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    let request = json!({"task_id":FIRST,"delivery_mode":"reopen_page","message":"再试"});
    local::call(&app, "swarm_send", &request).await?;
    let first = pull(&app, &runner, session, "first_reopen", now())?;
    let first_op = text(&first, "op_id")?;
    busy(&app, &runner, session, &first, first_op, now() + 11_000)?;
    local::call(&app, "swarm_send", &request).await?;
    let second = pull(&app, &runner, session, "next_reopen", now())?;
    busy(&app, &runner, session, &first, first_op, now())?;
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    let op_id = text(&second, "op_id")?;
    assert_eq!(
        begin(&app, &runner, session, &second, 2, op_id, now())?["permit_granted"],
        true
    );
    busy(&app, &runner, session, &second, op_id, now())?;
    let saved = task(&app)?;
    assert_eq!(phase(&saved), "unknown_needs_reconcile");
    assert_eq!(saved["steers"][1]["delivery_route"], "follow_up");
    Ok(())
}

#[tokio::test]
async fn resumed_worker_supersedes_automatic_page_before_begin_only() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, mut args) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    let send = || async {
        app.write(|tx| {
            let mut state = tx.require(&format!("task:{FIRST}"))?;
            state["claimed_at"] = json!(START);
            state["last_heartbeat_at"] = Value::Null;
            state["progress"] = Value::Null;
            tx.save_task(&state)
        })?;
        local::call(
            &app,
            "swarm_send",
            &json!({"task_id":FIRST,"message":"保存进展"}),
        )
        .await
    };
    let receipt = send().await?;
    let follow = pull(&app, &runner, session, "before_heartbeat", now())?;
    let op_id = text(&receipt, "op_id")?;
    args["summary"] = json!("已经恢复");
    let returned = model(&app, "report_progress", &args)?;
    assert_eq!(returned["pending_steers"][0]["op_id"], op_id);
    assert!(pull(&app, &runner, session, "before_heartbeat", now())?.is_null());
    assert_eq!(
        begin(&app, &runner, session, &follow, 1, op_id, now())?["permit_granted"],
        false
    );
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    report(
        &app,
        &runner,
        session,
        &follow,
        1,
        op_id,
        "dispatch_failed",
        now(),
    )?;
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    let receipt = send().await?;
    let follow = pull(&app, &runner, session, "after_heartbeat", now())?;
    let op_id = text(&receipt, "op_id")?;
    assert_eq!(
        begin(&app, &runner, session, &follow, 2, op_id, now())?["permit_granted"],
        true
    );
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn first_busy_after_expiry_only_redirects_its_own_message() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, args) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    let request = json!({"task_id":FIRST, "message":"请核对", "delivery_mode":"reopen_page"});
    local::call(&app, "swarm_send", &request).await?;
    let first = pull(&app, &runner, session, "old_page", now())?;
    let at = now() + 11_000;
    let mut entry = ledger_entry(&first, false, true);
    entry["message_seq"] = json!(1);
    beat(&app, &runner, session, 3, at, 0, json!([entry]))?;
    app.write(|tx| lease::tick(tx, &policy(), at))?;
    local::call(&app, "swarm_send", &request).await?;
    let second = pull(&app, &runner, session, "new_page", at + 1)?;
    assert_eq!(second["message_seq"], 2);
    busy(
        &app,
        &runner,
        session,
        &first,
        text(&first, "op_id")?,
        at + 2,
    )?;
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    let recovered = model(&app, "heartbeat_task", &args)?;
    assert_eq!(recovered["pending_steers"][0]["op_id"], first["op_id"]);
    assert_eq!(
        begin(
            &app,
            &runner,
            session,
            &second,
            2,
            text(&second, "op_id")?,
            at + 3
        )?["permit_granted"],
        true
    );
    Ok(())
}

#[test]
fn repeated_progress_can_add_observations_but_does_not_replace_them() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease) = started(&app)?;
    begin(&app, &runner, session, &lease, 0, "observed", START + 3)?;
    report(
        &app,
        &runner,
        session,
        &lease,
        0,
        "observed",
        "prompt_sent_unconfirmed",
        START + 4,
    )?;
    for model in ["4_neon", "4_hydrogen"] {
        app.write(|tx| lease::progress(tx,&runner,serde_json::from_value(json!({
            "session_gen":session,"lease_generation":lease["lease_generation"],"task_id":FIRST,
            "message_seq":0,"op_id":"observed","phase":"prompt_sent_unconfirmed",
            "observed_runtime":{"model":model,"mode":"task","unexpected":"rejected"}
        }))?,START+5))?;
    }
    let result = task(&app)?;
    assert_eq!(
        result["verified_runtime"],
        json!({"model":"4_neon","mode":"task"})
    );
    assert_eq!(result["verification_source"], "runner_dom_verified");
    Ok(())
}

#[test]
fn dispatch_failed_accepts_the_wire_alias_but_not_both_spellings() {
    let mut request = json!({
        "task_id":FIRST,"runner_id":"primary","session_gen":1,"lease_generation":1,
        "slot_id":SLOT,"op_id":"test_op","message_seq":1,"phase":"dispatch_failed",
        "reason_code":"page_generating_busy","retryable":true,"page_open":false
    });
    assert!(serde_json::from_value::<crate::runner::Progress>(request.clone()).is_ok());
    request["stage"] = json!("dispatch_failed");
    assert!(serde_json::from_value::<crate::runner::Progress>(request).is_err());
}

const PRIVATE_DISPATCH_SENTINEL: &str = "https://fixture.invalid/PRIVATE_DISPATCH_SENTINEL";

fn report_dispatch_failure(
    app: &App,
    runner: &Credentials,
    session: u64,
    assignment: &Value,
    op_id: &str,
    reason_code: Value,
    at: u64,
) -> Result<Value> {
    app.write(|tx| {
        lease::progress(
            tx,
            runner,
            serde_json::from_value(json!({
                "runner_id": runner.runner_id, "session_gen": session, "slot_id": assignment["slot_id"],
                "slot_fence_gen": assignment["slot_fence_gen"], "task_id": assignment["task_id"],
                "lease_generation": assignment["lease_generation"], "message_seq": assignment["message_seq"],
                "op_id": op_id, "phase": "dispatch_failed", "reason_code": reason_code,
                "detail": PRIVATE_DISPATCH_SENTINEL, "prompt": PRIVATE_DISPATCH_SENTINEL,
                "chat_url": PRIVATE_DISPATCH_SENTINEL, "retryable": true, "send_state": "not_sent"
            }))?,
            at,
        )
    })
}

async fn collect_dispatch_error(app: &App, view: &str) -> Result<Value> {
    let reply = local::call(
        app,
        "swarm_collect",
        &json!({"task_ids": [FIRST], "view": view}),
    )
    .await?;
    assert!(!reply.to_string().contains(PRIVATE_DISPATCH_SENTINEL));
    assert_eq!(reply["tasks"][0]["task_id"], FIRST);
    Ok(reply["tasks"][0]["error"].clone())
}

#[tokio::test]
async fn transient_slot_conflicts_requeue_only_unsent_initial_leases_with_bounded_backoff()
-> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, mut assignment) = started(&app)?;
    let mut at = START + 4;
    for (index, delay) in [5_000, 15_000].into_iter().enumerate() {
        let previous = assignment.clone();
        let op = format!("attempt_{index}");
        report_dispatch_failure(
            &app,
            &runner,
            session,
            &previous,
            &op,
            json!("SLOT_NOT_AVAILABLE"),
            at,
        )?;
        let pending = task(&app)?;
        assert_eq!(phase(&pending), "queued");
        assert_eq!(pending["slot_retry_count"], index + 1);
        assert_eq!(pending["lease_generation"], index + 2);
        assert!(pending["send_permitted_at"].is_null());
        assert!(pending["claim_token_hint"].is_null());
        assert!(app.read(|tx| tx.scan("usage:"))?.is_empty());
        let denied = begin(&app, &runner, session, &previous, 0, &op, at + 1)?;
        assert_eq!(
            denied,
            json!({"permit_granted":false,"reason":"stale_generation"})
        );
        assert!(
            report_dispatch_failure(
                &app,
                &runner,
                session,
                &previous,
                &op,
                json!("SLOT_NOT_AVAILABLE"),
                at + 1
            )
            .is_err()
        );
        beat(
            &app,
            &runner,
            session,
            index as u64 + 2,
            at + delay - 2,
            0,
            json!([]),
        )?;
        assert!(
            pull(
                &app,
                &runner,
                session,
                &format!("early_{index}"),
                at + delay - 1
            )?
            .is_null()
        );
        assignment = pull(
            &app,
            &runner,
            session,
            &format!("retry_{index}"),
            at + delay,
        )?;
        assert_eq!(assignment["task_id"], FIRST);
        assert_eq!(assignment["lease_generation"], index + 2);
        assert_ne!(assignment["claim_token_hint"], previous["claim_token_hint"]);
        at += delay + 1;
    }
    report_dispatch_failure(
        &app,
        &runner,
        session,
        &assignment,
        "final_attempt",
        json!("SLOT_NOT_AVAILABLE"),
        at,
    )?;
    assert_eq!(phase(&task(&app)?), "failed");
    let error = collect_dispatch_error(&app, "full").await?;
    assert_eq!(error["reason_code"], "SLOT_NOT_AVAILABLE");
    assert_eq!(error["send_state"], "not_sent");
    assert_eq!(app.read(|tx| tx.scan("usage:"))?.len(), 1);
    Ok(())
}

#[test]
fn an_open_page_prevents_a_missing_page_flag_from_freeing_the_slot() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, assignment) = started(&app)?;
    app.write(|tx| {
        let mut slot = presence::Slot::load(tx, SLOT)?;
        let hold = slot.holds.first_mut().unwrap();
        hold.page_open = true;
        hold.open_requested = false;
        slot.save(tx, SLOT)
    })?;
    report_dispatch_failure(
        &app,
        &runner,
        session,
        &assignment,
        "open",
        json!("SLOT_NOT_AVAILABLE"),
        START + 3,
    )?;
    let saved = task(&app)?;
    assert_eq!(phase(&saved), "failed");
    assert!(saved["slot_retry_count"].is_null());
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds[0].page_open))?);
    Ok(())
}

#[test]
fn non_retryable_slot_result_is_visible_and_not_requeued() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, assignment) = started(&app)?;
    app.write(|tx|lease::progress(tx,&runner,serde_json::from_value(json!({
        "runner_id":runner.runner_id,"session_gen":session,"task_id":FIRST,
        "lease_generation":assignment["lease_generation"],"message_seq":0,"op_id":"non_retryable",
        "phase":"dispatch_failed","reason_code":"SLOT_NOT_AVAILABLE","retryable":false
    }))?,START+3))?;
    let result = task(&app)?;
    assert_eq!(phase(&result), "failed");
    assert_eq!(
        result["runner_progress"]["reason_code"],
        "SLOT_NOT_AVAILABLE"
    );
    Ok(())
}

#[tokio::test]
async fn dispatch_failure_diagnostics_are_allowlisted_and_bound_to_send_permit() -> Result<()> {
    for (permitted, reason, public_reason) in [
        (
            false,
            json!("DOM_VERIFICATION_FAILED"),
            Some("DOM_VERIFICATION_FAILED"),
        ),
        (false, json!("DISPATCH_ERROR"), Some("DISPATCH_ERROR")),
        (false, json!(PRIVATE_DISPATCH_SENTINEL), None),
        (true, json!("DOM_VERIFICATION_FAILED"), None),
        (false, json!({"code": PRIVATE_DISPATCH_SENTINEL}), None),
        (true, json!("SLOT_NOT_AVAILABLE"), None),
        (false, json!("SLOT_NOT_AVAILABLE\n"), None),
    ] {
        let (_directory, app) = crate::test_app()?;
        let (runner, session, assignment) = started(&app)?;
        if permitted {
            let permit = begin(
                &app,
                &runner,
                session,
                &assignment,
                0,
                "op_first",
                START + 3,
            )?;
            assert_eq!(permit["permit_granted"], true);
        }
        let reply = report_dispatch_failure(
            &app,
            &runner,
            session,
            &assignment,
            "op_first",
            reason,
            START + 4,
        )?;
        assert_eq!(reply, json!({"ok": true}));
        let saved = task(&app)?;
        assert!(!saved.to_string().contains(PRIVATE_DISPATCH_SENTINEL));
        report_dispatch_failure(
            &app,
            &runner,
            session,
            &assignment,
            "op_first",
            json!("DISPATCH_ERROR"),
            START + 5,
        )?;
        assert_eq!(task(&app)?, saved);
        for view in ["summary", "tail", "full"] {
            let error = collect_dispatch_error(&app, view).await?;
            if permitted {
                assert_eq!(phase(&saved), "unknown_needs_reconcile");
                assert_eq!(error["code"], "UNKNOWN_NEEDS_RECONCILE");
                assert_eq!(error["send_state"], "unknown");
                assert!(text(&error, "message")?.contains("勿重发"));
                assert!(error.get("stage").is_none());
            } else {
                assert_eq!(phase(&saved), "failed");
                assert_eq!(error["code"], "TASK_FAILED");
                assert_eq!(error["stage"], "dispatch_failed");
                assert_eq!(error["send_state"], "not_sent");
                let message = text(&error, "message")?;
                assert!(message.contains("首条消息确认未发送到模型"));
                match public_reason {
                    Some("DOM_VERIFICATION_FAILED") => assert!(message.contains("模式或模型")),
                    Some("DISPATCH_ERROR") => assert!(message.contains("执行器")),
                    _ => {}
                }
            }
            assert_eq!(
                error.get("reason_code"),
                public_reason.map(Value::from).as_ref()
            );
            assert!(error.get("retryable").is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn dispatch_failure_cannot_turn_current_send_evidence_into_not_sent() -> Result<()> {
    for evidence in ["task_permit", "recorded_progress"] {
        let (_directory, app) = crate::test_app()?;
        let (runner, session, assignment) = started(&app)?;
        app.write(|tx| {
            let mut saved = tx.require(&format!("task:{FIRST}"))?;
            if evidence == "task_permit" {
                saved["send_permitted_at"] = json!(START + 3);
            } else {
                saved["runner_progress"] = json!({
                    "message_seq": 0, "stage": "prompt_sent_unconfirmed", "at": START + 3
                });
            }
            tx.save_task(&saved)
        })?;
        report_dispatch_failure(
            &app,
            &runner,
            session,
            &assignment,
            "op_first",
            json!("DISPATCH_ERROR"),
            START + 5,
        )?;
        let error = collect_dispatch_error(&app, "summary").await?;
        assert_eq!(error["code"], "UNKNOWN_NEEDS_RECONCILE", "{evidence}");
        assert_eq!(error["send_state"], "unknown", "{evidence}");
        assert!(error.get("reason_code").is_none(), "{evidence}");
        assert!(error.get("stage").is_none(), "{evidence}");
    }
    Ok(())
}

#[tokio::test]
async fn dispatch_failure_replay_does_not_regress_a_settled_send() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (runner, session, assignment) = started(&app)?;
    let permit = begin(
        &app,
        &runner,
        session,
        &assignment,
        0,
        "op_first",
        START + 3,
    )?;
    assert_eq!(permit["permit_granted"], true);
    report(
        &app,
        &runner,
        session,
        &assignment,
        0,
        "op_first",
        "prompt_sent_unconfirmed",
        START + 4,
    )?;
    let before = task(&app)?;
    report_dispatch_failure(
        &app,
        &runner,
        session,
        &assignment,
        "op_first",
        json!("DISPATCH_ERROR"),
        START + 5,
    )?;
    assert_eq!(task(&app)?, before);
    assert!(collect_dispatch_error(&app, "summary").await?.is_null());
    Ok(())
}

#[tokio::test]
async fn dispatch_failure_of_follow_up_does_not_become_a_first_send_failure() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (runner, session, assignment, _args) = claim(&app)?;
    closed(&app, &runner, session, &assignment)?;
    let request = json!({"task_id": FIRST, "message": "继续核对", "delivery_mode": "reopen_page"});
    local::call(&app, "swarm_send", &request).await?;
    let next = pull(&app, &runner, session, "follow_up", now())?;
    assert_eq!(next["message_seq"], 1);
    report_dispatch_failure(
        &app,
        &runner,
        session,
        &next,
        text(&next, "op_id")?,
        json!("DISPATCH_ERROR"),
        now(),
    )?;
    let saved = task(&app)?;
    assert_eq!(phase(&saved), "claimed_by_model");
    assert_eq!(saved["runner_progress"]["message_seq"], 1);
    assert!(
        saved["runner_progress"]
            .get("unsent_lease_generation")
            .is_none()
    );
    assert!(collect_dispatch_error(&app, "summary").await?.is_null());
    Ok(())
}

#[test]
fn dispatch_failure_from_a_stale_lease_generation_cannot_end_the_new_lease() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (runner, _old_session, old_assignment) = started(&app)?;
    let session = register(&app, &runner, "training", "boot_second", START + 4)?;
    beat(&app, &runner, session, 1, START + 5, 0, json!([]))?;
    let new_assignment = pull(&app, &runner, session, "second_pull", START + 6)?;
    assert_ne!(
        old_assignment["lease_generation"],
        new_assignment["lease_generation"]
    );
    let before = task(&app)?;
    let rejected = report_dispatch_failure(
        &app,
        &runner,
        session,
        &old_assignment,
        "op_first",
        json!("DISPATCH_ERROR"),
        START + 7,
    )
    .expect_err("旧租约的失败报告必须被拒绝");
    assert_eq!(rejected.to_string(), "STALE_GENERATION");
    assert_eq!(phase(&before), "lease_reserved");
    assert_eq!(task(&app)?, before);
    Ok(())
}

#[tokio::test]
async fn auto_reservation_timeout_does_not_lose_the_message_or_reopen_on_retry() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, args) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    app.write(|tx| {
        let mut initial = tx.require(&format!("task:{FIRST}"))?;
        initial["claimed_at"] = json!(START);
        tx.save_task(&initial)
    })?;
    let sent = local::call(
        &app,
        "swarm_send",
        &json!({"task_id":FIRST,"message":"别漏掉"}),
    )
    .await?;
    let follow = pull(&app, &runner, session, "timeout", now())?;
    assert_eq!(follow["action_kind"], "follow_up");
    let at = now() + 11_000;
    let mut entry = ledger_entry(&follow, false, true);
    entry["message_seq"] = json!(1);
    beat(&app, &runner, session, 3, at, 0, json!([entry]))?;
    app.write(|tx| lease::tick(tx, &policy(), at))?;
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"][0]["op_id"],
        sent["op_id"]
    );
    busy(
        &app,
        &runner,
        session,
        &follow,
        text(&sent, "op_id")?,
        at + 1,
    )?;
    assert_eq!(
        model(&app, "heartbeat_task", &args)?["pending_steers"],
        json!([])
    );
    assert!(pull(&app, &runner, session, "timeout_recheck", at + 2)?.is_null());
    Ok(())
}

#[tokio::test]
async fn expired_model_lease_blocks_new_sends_and_reserved_clicks_even_before_tick() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let (runner, session, lease, _) = claim(&app)?;
    closed(&app, &runner, session, &lease)?;
    let request = json!({
        "task_id":FIRST,"delivery_mode":"reopen_page","message":"原单","idempotency_key":"before"
    });
    let sent = local::call(&app, "swarm_send", &request).await?;
    let assignment = pull(&app, &runner, session, "before_expiry", now())?;
    let deadline = now();
    app.write(|tx| {
        let mut state = tx.require(&format!("task:{FIRST}"))?;
        state["lease_expires_at"] = json!(deadline);
        assert!(!lifecycle::lease_elapsed(&state, deadline - 1));
        assert!(lifecycle::lease_elapsed(&state, deadline));
        tx.save_task(&state)
    })?;
    assert_eq!(local::call(&app, "swarm_send", &request).await?, sent);
    for mode in ["auto", "steer_only", "reopen_page"] {
        let invalid = local::call(
            &app,
            "swarm_send",
            &json!({
                "task_id":FIRST,"delivery_mode":mode,"message":"已过期","attachments":["missing.md"]
            }),
        )
        .await
        .unwrap_err();
        assert!(invalid.to_string().starts_with("LEASE_EXPIRED"));
    }
    assert_eq!(task(&app)?["message_seq"], 1);
    assert!(pull(&app, &runner, session, "before_expiry", deadline)?.is_null());
    assert_eq!(
        begin(
            &app,
            &runner,
            session,
            &assignment,
            1,
            text(&sent, "op_id")?,
            deadline
        )?["permit_granted"],
        false
    );
    Ok(())
}
