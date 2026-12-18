use super::*;

const FINISHED: &str = "finished_without_complete";

async fn summary(app: &App) -> Result<Value> {
    let response = crate::local::call(
        app,
        "swarm_collect",
        &json!({"task_ids":[FIRST],"view":"summary","verify_checksums":false}),
    )
    .await?;
    Ok(response["tasks"][0].clone())
}

async fn compact_preview(app: &App) -> Result<Value> {
    let response = crate::local::call(
        app,
        "swarm_collect",
        &json!({"task_ids":[FIRST],"view":"compact"}),
    )
    .await?;
    let column = response["columns"]
        .as_array()
        .unwrap()
        .iter()
        .position(|value| value == "progress_preview")
        .unwrap();
    Ok(response["rows"][0][column].clone())
}

async fn send(app: &App, mode: &str, key: &str) -> Result<Value> {
    crate::local::call(
        app,
        "swarm_send",
        &json!({
            "task_id":FIRST,"message":"请沿用原任务继续交卷",
            "delivery_mode":mode,"idempotency_key":key
        }),
    )
    .await
}

fn stopped(app: &App, count: u64) -> Result<(ApprovalClaim<'_>, u64)> {
    let mut claim = ApprovalClaim::single(app, 1800)?;
    let at = crate::now();
    let last_active = at - 320_000;
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{FIRST}"))?;
        task["claimed_at"] = json!(last_active);
        task["auto_nudge_count"] = json!(count);
        tx.save_task(&task)
    })?;
    claim.claimed_at = last_active;
    claim.expect_probe(at, last_active)?;
    assert_eq!(
        claim
            .runner
            .report(claim.request(FINISHED, Value::Null), at + 1)?["applied"],
        true
    );
    Ok((claim, at))
}

#[tokio::test]
async fn reopen_clear_keeps_the_manual_phase_until_real_activity() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (mut claim, at) = stopped(&app, 2)?;
    let original = summary(&app).await?;
    assert_eq!(original["approval_state"]["nudge_status"], "manual_review");
    let old_probe = format!("probe:{}", claim.runner.sequence);
    let receipt = send(&app, "reopen_page", "manual_replay").await?;
    assert_eq!(receipt["delivery_route"], "follow_up");
    assert_eq!(send(&app, "reopen_page", "manual_replay").await?, receipt);
    let queued = summary(&app).await?;
    let state = &queued["approval_state"];
    assert_eq!(state["nudge_status"], "manual_queued");
    assert_eq!(state["hint"], "手动催活已排队");
    assert_eq!(compact_preview(&app).await?, "手动催活已排队");
    assert_eq!(state["manual_message_seq"], receipt["message_seq"]);
    assert_eq!(state["auto_nudge_count"], 2);
    assert_eq!(queued["last_activity_at"], original["last_activity_at"]);

    let dispatch = claim.runner.pull("manual_pull", at + 2)?;
    let sequence = dispatch["message_seq"].as_u64().unwrap();
    let operation = dispatch["op_id"].as_str().unwrap();
    assert_eq!(dispatch["op_id"], receipt["op_id"]);
    assert_eq!(dispatch["action_kind"], "follow_up");
    let stale = claim.request(FINISHED, Value::Null);
    assert_eq!(
        claim
            .runner
            .report_with_ref(stale, Some(&old_probe), at + 3)?["applied"],
        false
    );
    claim.apply("clear", Value::Null, at + 4)?;
    let cleared = summary(&app).await?;
    assert_eq!(cleared["approval_state"]["outcome"], "clear");
    assert_eq!(cleared["approval_state"]["nudge_status"], "manual_queued");

    let runner = &claim.runner;
    let mut old_dispatch = dispatch.clone();
    old_dispatch["lease_generation"] = json!(0);
    assert_eq!(
        begin(
            &app,
            &runner.credentials,
            runner.session_gen,
            &old_dispatch,
            sequence,
            operation,
            at + 5
        )?["permit_granted"],
        false
    );
    for (op, allowed) in [
        ("wrong_operation", false),
        (operation, true),
        (operation, false),
    ] {
        assert_eq!(
            begin(
                &app,
                &runner.credentials,
                runner.session_gen,
                &dispatch,
                sequence,
                op,
                at + 6
            )?["permit_granted"],
            allowed
        );
    }
    assert_eq!(send(&app, "reopen_page", "manual_replay").await?, receipt);
    let permitted = summary(&app).await?;
    assert_eq!(
        permitted["approval_state"]["nudge_status"],
        "manual_send_permitted"
    );
    assert_eq!(
        permitted["revision"].as_u64().unwrap(),
        cleared["revision"].as_u64().unwrap() + 1
    );
    assert_eq!(permitted["last_activity_at"], original["last_activity_at"]);
    assert_eq!(
        compact_preview(&app).await?,
        "手动催活已获发送许可，尚未确认发出"
    );
    report(
        &app,
        &runner.credentials,
        runner.session_gen,
        &dispatch,
        sequence,
        operation,
        "sent",
        at + 7,
    )?;
    let sent = summary(&app).await?;
    assert_eq!(
        sent["approval_state"]["nudge_status"],
        "manual_sent_unconfirmed"
    );
    assert_eq!(sent["last_activity_at"], original["last_activity_at"]);

    claim.ledger["message_seq"] = json!(sequence);
    claim.ledger["op_id"] = json!(operation);
    let progress_at = at + 8;
    claim.heartbeat(progress_at)?;
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{FIRST}"))?;
        task["progress"] = json!({"at":progress_at,"summary":"继续交卷"});
        tx.save_task(&task)
    })?;
    let progressing = summary(&app).await?;
    assert!(progressing["approval_state"]["nudge_status"].is_null());
    assert_eq!(progressing["progress"], "继续交卷");
    assert_eq!(progressing["last_activity_at"], progress_at);

    let probe = at + 181_000;
    claim.expect_probe(probe, progress_at)?;
    assert_eq!(
        claim
            .runner
            .report(claim.request(FINISHED, Value::Null), probe + 1)?["applied"],
        true
    );
    let fresh = summary(&app).await?;
    assert_eq!(fresh["approval_state"]["nudge_status"], "manual_review");
    assert!(fresh["approval_state"]["manual_message_seq"].is_null());
    assert_eq!(fresh["approval_state"]["auto_nudge_count"], 2);
    Ok(())
}

#[tokio::test]
async fn manual_auto_takes_over_an_unsent_nudge_without_spending_its_count() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (claim, at) = stopped(&app, 0)?;
    let old = task(&app)?;
    assert_eq!(old["runner_approval"]["nudge_status"], "queued");
    assert_eq!(old["auto_nudge_count"], 1);
    assert_eq!(old["last_auto_nudge_seq"], 1);

    let receipt = send(&app, "auto", "manual_auto").await?;
    assert_eq!(receipt["delivery_route"], "follow_up");
    assert_eq!(receipt["message_seq"], 2);
    let dispatch = claim.runner.pull("manual_auto_pull", at + 2)?;
    assert_eq!(dispatch["op_id"], receipt["op_id"]);
    let operation = dispatch["op_id"].as_str().unwrap();
    let runner = &claim.runner;
    report(
        &app,
        &runner.credentials,
        runner.session_gen,
        &dispatch,
        2,
        operation,
        "dispatch_failed",
        at + 3,
    )?;
    let redirected = summary(&app).await?;
    assert_eq!(
        redirected["approval_state"]["nudge_status"],
        "manual_pending_steer"
    );
    let current = task(&app)?;
    assert_eq!(phase(&current), "claimed_by_model");
    assert_eq!(current["steers"][0]["delivery_route"], "nudge_withdrawn");
    assert_eq!(current["steers"][1]["delivery_route"], "pending_steers");
    assert_eq!(current["auto_nudge_count"], 1);
    assert_eq!(current["last_auto_nudge_at"], old["last_auto_nudge_at"]);
    assert!(current["auto_nudge_retry"].is_null());
    assert_eq!(
        begin(
            &app,
            &runner.credentials,
            runner.session_gen,
            &dispatch,
            2,
            operation,
            at + 4
        )?["permit_granted"],
        false
    );
    Ok(())
}

#[tokio::test]
async fn old_manual_failures_do_not_end_the_task_or_replace_new_attempts() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (claim, at) = stopped(&app, 2)?;
    send(&app, "reopen_page", "old_manual").await?;
    let old = claim.runner.pull("old_manual_pull", at + 2)?;
    let old_op = old["op_id"].as_str().unwrap();
    let runner = &claim.runner;
    report(
        &app,
        &runner.credentials,
        runner.session_gen,
        &old,
        1,
        old_op,
        "dispatch_failed",
        at + 3,
    )?;
    let unsent = summary(&app).await?;
    assert_eq!(unsent["internal_phase"], "claimed_by_model");
    assert_eq!(unsent["approval_state"]["nudge_status"], "manual_not_sent");
    assert!(unsent["error"].is_null());

    let receipt = send(&app, "reopen_page", "new_manual").await?;
    let new = claim.runner.pull("new_manual_pull", at + 4)?;
    assert_eq!(new["op_id"], receipt["op_id"]);
    let before = task(&app)?;
    report(
        &app,
        &runner.credentials,
        runner.session_gen,
        &old,
        1,
        old_op,
        "slot_paused",
        at + 5,
    )?;
    assert_eq!(task(&app)?, before);
    assert_eq!(
        begin(
            &app,
            &runner.credentials,
            runner.session_gen,
            &new,
            2,
            new["op_id"].as_str().unwrap(),
            at + 6
        )?["permit_granted"],
        true
    );
    report(
        &app,
        &runner.credentials,
        runner.session_gen,
        &new,
        2,
        new["op_id"].as_str().unwrap(),
        "dispatch_failed",
        at + 7,
    )?;
    let unknown = summary(&app).await?;
    assert_eq!(unknown["internal_phase"], "unknown_needs_reconcile");
    assert!(unknown["approval_state"].is_null());
    assert_eq!(unknown["error"]["code"], "UNKNOWN_NEEDS_RECONCILE");
    assert!(send(&app, "reopen_page", "must_not_resend").await.is_err());
    Ok(())
}
