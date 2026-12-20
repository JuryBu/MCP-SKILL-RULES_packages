use super::*;

fn issue(app: &App, at: u64) -> Result<String> {
    app.write(|tx| {
        let mut task = tx.require(TASK_KEY)?;
        task["last_auto_nudge_seq"] = json!(2);
        task["message_seq"] = json!(2);
        task["runner_gates"] = json!({"2":{
            "op_id":"rescue","route":"follow_up","send_permitted_at":at,
            "stage":"prompt_sent_unconfirmed","session_gen":1,"expires_at":at+45_000
        }});
        tx.recovery.issue(&mut task, 2, "rescue", at)?;
        let mut prompt = String::new();
        tx.recovery
            .append_hint(&task, 2, "rescue", at, &mut prompt)?;
        tx.save_task(&task)?;
        let hint = prompt
            .split_once("claim_token_hint=")
            .unwrap()
            .1
            .split('。')
            .next()
            .unwrap();
        assert!(!task.to_string().contains(hint));
        Ok(hint.to_owned())
    })
}

fn setup(app: &App, start: u64) -> Result<(Value, String)> {
    let mut account = seed(app, "gemini_web", start, Value::Null)?;
    account["scopes"] = json!(["read", "work"]);
    app.write(|tx| tx.put("acct:slot", &account))?;
    let old = claim(app, &account, start, 1800)?;
    Ok((account, old))
}

fn recover(app: &App, account: &Value, hint: &str, at: u64) -> Result<Value> {
    call_with_clock(
        app,
        account,
        "claim_task",
        &json!({"task_id":TASK_ID,"claim_token_hint":hint,"lease_seconds":7200}),
        20,
        || at,
    )
}

#[test]
fn concurrent_claims_rotate_once_keeping_work_and_isolating_uploads() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let (account, old) = setup(&app, start)?;
    let write = |tool, lease: &str, args| send(&app, &account, tool, lease, args, || start + 10);
    let done = artifact("done", "done.txt", b"complete");
    write(
        "workspace_write_chunk",
        &old,
        chunk("done", "done.txt", 0, b"complete"),
    )?;
    let committed = write("workspace_commit_artifact", &old, done.clone())?;
    write(
        "workspace_write_chunk",
        &old,
        chunk("part", "more.txt", 0, b"first"),
    )?;
    app.write(|tx| {
        let mut record = tx.require(TASK_KEY)?;
        record["ws_io"]["left_ms"] = json!(42);
        record["approval_auto_extensions"] = json!(3);
        record["auto_nudge_count"] = json!(2);
        record["verified_runtime"] = json!({"model":"carbon","mode":"task"});
        tx.save_task(&record)
    })?;
    let hint = issue(&app, start + 20)?;
    let before = state(&app)?;
    let barrier = std::sync::Barrier::new(2);
    let attempt = || {
        barrier.wait();
        recover(&app, &account, &hint, start + 30)
    };
    let results = std::thread::scope(|scope| {
        let other = scope.spawn(attempt);
        [attempt(), other.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    let receipt = results.into_iter().find_map(Result::ok).unwrap();
    assert_eq!(receipt["recovered"], true);
    assert_eq!(receipt["artifact_count"], 1);
    assert_eq!(receipt["lease_generation"], 1);
    assert!(!receipt.to_string().contains(&hint));
    let token = text(&receipt, "lease_token")?;
    assert_ne!(token, old);
    let after = state(&app)?;
    assert_eq!(after["lease_hash"], sha(token));
    assert_eq!(after["upload_generation"], 2);
    assert_eq!(after["lease_recovered_at"], start + 30);
    assert_eq!(after["lease_recovery_count"], 1);
    assert_eq!(after["revision"], before["revision"].as_u64().unwrap() + 1);
    for field in [
        "claimed_at",
        "lease_generation",
        "lease_expires_at",
        "ws_io",
        "manifest",
        "auto_nudge_count",
        "approval_auto_extensions",
        "verified_runtime",
    ] {
        assert_eq!(after[field], before[field]);
    }
    assert!(after["recovery_claim_hash"].is_null() && after["recovery_ticket"].is_null());
    assert!(!after.to_string().contains(token));
    assert!(recover(&app, &account, &hint, start + 31).is_err());
    for tool in [
        "heartbeat_task",
        "complete_task",
        "report_progress",
        "release_task",
        "workspace_write_chunk",
        "workspace_commit_artifact",
        "workspace_list",
    ] {
        rejected(
            send(&app, &account, tool, &old, json!({}), || start + 32),
            "LEASE_INVALID",
        );
    }
    let current = |tool, args| send(&app, &account, tool, token, args, || start + 40);
    rejected(
        current(
            "workspace_write_chunk",
            chunk("part", "more.txt", 5, b"tail"),
        ),
        "CHUNK_CONFLICT",
    );
    rejected(
        current(
            "workspace_commit_artifact",
            artifact("part", "more.txt", b"first"),
        ),
        "CHUNK_CONFLICT",
    );
    assert_eq!(state(&app)?, after);
    assert_eq!(current("workspace_commit_artifact", done)?, committed);
    current("workspace_write_chunk", chunk("new", "more.txt", 0, b"all"))?;
    current(
        "workspace_commit_artifact",
        artifact("new", "more.txt", b"all"),
    )?;
    let completed = current("complete_task", json!({"result":"ok"}))?;
    assert_eq!(completed["manifest"].as_array().unwrap().len(), 2);
    assert_eq!(current("complete_task", json!({"result":"ok"}))?, completed);
    assert!(recover(&app, &account, &hint, start + 50).is_err());
    let usage = app.read(|tx| tx.scan("usage:"))?;
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0].1["claimed_at"], start);
    Ok(())
}

#[test]
fn web_recovery_denies_stale_wrong_or_busy_without_consuming() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let (account, old) = setup(&app, start)?;
    let hint = issue(&app, start + 1)?;
    let before = state(&app)?;
    assert_eq!(before["recovery_ticket"]["expires_at"], start + 900_001);
    for wrong in ["hint", "", "wrong", &old] {
        assert!(recover(&app, &account, wrong, start + 2).is_err());
    }
    for (name, value) in [
        ("scopes", json!(["read"])),
        ("queue", json!("other")),
        ("provider", json!("dot")),
        ("principal_id", json!("other")),
    ] {
        let mut wrong = account.clone();
        wrong[name] = value;
        assert!(recover(&app, &wrong, &hint, start + 2).is_err());
    }
    for (name, value) in [
        ("enabled", json!(false)),
        ("scopes", json!(["read"])),
        ("queue", json!("other")),
    ] {
        let mut changed = account.clone();
        changed[name] = value;
        app.write(|tx| tx.put("acct:slot", &changed))?;
        assert!(recover(&app, &account, &hint, start + 2).is_err());
    }
    app.write(|tx| tx.put("acct:slot", &account))?;
    app.file_write(Some(TASK_ID), |_| {
        rejected(recover(&app, &account, &hint, start + 3), "TASK_IO_BUSY");
        Ok(())
    })?;
    rejected(
        recover(&app, &account, &hint, start + 900_001),
        "LEASE_EXPIRED",
    );
    rejected(
        recover(&app, &account, &hint, start + 1_800_000),
        "LEASE_EXPIRED",
    );
    for (field, value) in [
        ("id", json!("other")),
        ("slot_id", json!("other")),
        ("queue", json!("other")),
        ("claimed_at", Value::Null),
        ("lease_generation", json!(2)),
        ("lease_hash", json!(sha("other"))),
        ("lease_expires_at", json!(start + 2)),
        ("purpose", json!("speed_sample")),
        ("upload_generation", json!(u64::MAX)),
        ("internal_phase", json!("unknown_needs_reconcile")),
        ("internal_phase", json!("failed")),
        ("internal_phase", json!("cancelled")),
        ("internal_phase", json!("expired")),
        ("internal_phase", json!("completed")),
    ] {
        let mut changed = before.clone();
        changed[field] = value;
        assert!(
            grant(
                &app,
                &mut changed,
                &json!({"claim_token_hint":hint}),
                start + 2
            )
            .is_err(),
            "{field}"
        );
    }
    let mut invalid = before.clone();
    invalid["recovery_ticket"]["nonce"] = json!("stale");
    assert!(
        app.recovery
            .consume(&mut invalid, &json!({"claim_token_hint":hint}), start + 2)
            .is_err()
    );
    invalid = before.clone();
    invalid["runner_gates"]["2"]["send_permitted_at"] = Value::Null;
    assert!(
        app.recovery
            .consume(&mut invalid, &json!({"claim_token_hint":hint}), start + 2)
            .is_err()
    );
    assert_eq!(state(&app)?, before);
    let latest = issue(&app, start + 1_799_000)?;
    assert_eq!(
        state(&app)?["recovery_ticket"]["expires_at"],
        start + 1_800_000
    );
    rejected(
        recover(&app, &account, &hint, start + 1_799_001),
        "LEASE_INVALID",
    );
    assert!(recover(&app, &account, &latest, start + 1_799_002).is_ok());
    Ok(())
}

#[test]
fn first_recovered_heartbeat_replays_from_ack_not_last_delivery() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let (account, _) = setup(&app, start)?;
    let hint = issue(&app, start + 10)?;
    app.write(|tx| {
        let mut saved = tx.require(TASK_KEY)?;
        saved["message_seq"] = json!(6);
        saved["steer_lease_generation"] = json!(1);
        saved["acknowledged_steer_seq"] = json!(1);
        saved["delivered_steer_seq"] = json!(4);
        saved["steers"] = json!([
            {"message_seq":1,"op_id":"acked","delivery_route":"pending_steers"},
            {"message_seq":2,"op_id":"rescue","delivery_route":"follow_up"},
            {"message_seq":3,"op_id":"pending","delivery_route":"pending_steers","prompt":"one"},
            {"message_seq":4,"op_id":"web","delivery_route":"follow_up"},
            {"message_seq":1,"heartbeat_seq":5,"op_id":"late","delivery_route":"pending_steers","prompt":"two"},
            {"message_seq":6,"op_id":"pending","delivery_route":"pending_steers","prompt":"one"}
        ]);
        tx.save_task(&saved)
    })?;
    let receipt = recover(&app, &account, &hint, start + 11)?;
    let token = text(&receipt, "lease_token")?;
    send(
        &app,
        &account,
        "report_progress",
        token,
        json!({"summary":"checking"}),
        || start + 12,
    )?;
    let beat = |args| send(&app, &account, "heartbeat_task", token, args, || start + 13);
    let messages = beat(json!({}))?["pending_steers"].clone();
    assert_eq!(messages.as_array().unwrap().len(), 2);
    assert_eq!(messages[0]["op_id"], "pending");
    assert_eq!(messages[1]["op_id"], "late");
    assert_eq!(messages[1]["message_seq"], 5);
    assert_eq!(messages[1]["original_message_seq"], 1);
    assert_eq!(beat(json!({}))?["pending_steers"], messages);
    let partial = beat(json!({"ack_steer_seq":3}))?;
    assert_eq!(partial["pending_steers"].as_array().unwrap().len(), 1);
    assert_eq!(partial["pending_steers"][0]["op_id"], "late");
    assert_eq!(
        beat(json!({"ack_steer_seq":6}))?["pending_steers"],
        json!([])
    );
    Ok(())
}
