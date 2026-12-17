use super::*;

fn rotate(app: &App, account: &Value, at: u64) -> Result<Value> {
    send(app, account, "claim_task", "", json!({}), || at)
}

#[test]
fn rotate_live_dot_keeps_original_claim_commits_and_unacknowledged_messages() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let first = claim(&app, &account, start, 7200)?;
    let content = b"committed";
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &first,
        chunk("file", "a.bin", 0, content),
        || start + 1,
    )?;
    send(
        &app,
        &account,
        "workspace_commit_artifact",
        &first,
        artifact("file", "a.bin", content),
        || start + 2,
    )?;
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &first,
        chunk("partial", "b.bin", 0, b"first"),
        || start + 3,
    )?;
    app.write(|tx| {
        let mut task = tx.require(TASK_KEY)?;
        task["steers"] = json!([
            {"message_seq":1,"op_id":"first","prompt":"one"},
            {"message_seq":2,"op_id":"second","prompt":"two"},
            {"message_seq":3,"op_id":"third","prompt":"three"}
        ]);
        task["steer_lease_generation"] = json!(1);
        task["acknowledged_steer_seq"] = json!(1);
        task["delivered_steer_seq"] = json!(2);
        tx.save_task(&task)
    })?;
    let before = state(&app)?;
    let receipt = rotate(&app, &account, start + 1000)?;
    assert_eq!(receipt["recovered"], true);
    assert_eq!(receipt["artifact_count"], 1);
    assert_eq!(receipt["lease_generation"], 2);
    assert_eq!(receipt["lease_expires_at"], before["lease_expires_at"]);
    let second = text(&receipt, "lease_token")?;
    assert_ne!(first, second);
    let recovered = state(&app)?;
    assert_eq!(recovered["manifest"], before["manifest"]);
    assert_eq!(recovered["claimed_at"], start);
    assert_eq!(recovered["ws_io"]["gen"], 2);
    assert_eq!(recovered["lease_hash"], sha(second));
    assert!(!recovered.to_string().contains(second));
    for operation in [
        "heartbeat_task",
        "complete_task",
        "report_progress",
        "workspace_write_chunk",
        "release_task",
    ] {
        rejected(
            send(
                &app,
                &account,
                operation,
                &first,
                json!({"ack_steer_seq":2,"result":"stale"}),
                || start + 1001,
            ),
            "LEASE_INVALID",
        );
    }
    rejected(
        send(
            &app,
            &account,
            "workspace_write_chunk",
            second,
            chunk("partial", "b.bin", 5, b"tail"),
            || start + 1002,
        ),
        "CHUNK_CONFLICT",
    );
    assert_eq!(state(&app)?, recovered);
    let beat = send(&app, &account, "heartbeat_task", second, json!({}), || {
        start + 1003
    })?;
    let notes = beat["pending_steers"].as_array().unwrap();
    assert_eq!(notes.len(), 2);
    assert_eq!(notes[0]["op_id"], "second");
    assert_eq!(notes[1]["op_id"], "third");
    let complete = || {
        send(
            &app,
            &account,
            "complete_task",
            second,
            json!({"result":"done"}),
            || start + 1004,
        )
    };
    let end = complete()?;
    assert_eq!(end["manifest"][0]["sha256"], sha(content));
    assert_eq!(complete()?, end);
    rejected(rotate(&app, &account, start + 1005), "ALREADY_CLAIMED");
    assert_eq!(app.read(|tx| tx.scan("usage:"))?.len(), 1);
    Ok(())
}

#[test]
fn neither_another_account_nor_an_open_file_lane_can_rotate_a_lease() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    claim(&app, &account, start, 60)?;
    let before = state(&app)?;
    let other = json!({"principal_id":"different","queue":"queue","enabled":true,"provider":"dot"});
    app.write(|tx| tx.put("acct:different", &other))?;
    rejected(rotate(&app, &other, start + 10), "TASK_NOT_FOUND");
    let mut wrong = account.clone();
    wrong["queue"] = json!("another");
    rejected(rotate(&app, &wrong, start + 11), "TASK_NOT_FOUND");
    app.write(|tx| tx.put("acct:slot", &wrong))?;
    rejected(rotate(&app, &account, start + 12), "TASK_NOT_FOUND");
    app.write(|tx| tx.put("acct:slot", &account))?;
    app.file_write(Some(TASK_ID), |_| {
        rejected(rotate(&app, &account, start + 13), "TASK_IO_BUSY");
        Ok(())
    })?;
    rejected(rotate(&app, &account, start + 60_000), "LEASE_EXPIRED");
    assert_eq!(state(&app)?, before);
    Ok(())
}

#[test]
fn cannot_reissue_a_probe_or_a_browser_claim() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "gemini_web", start, Value::Null)?;
    claim(&app, &account, start, 60)?;
    rejected(rotate(&app, &account, start + 1), "NOT_PERMITTED");
    let mut task = state(&app)?;
    task["provider"] = json!("dot");
    task["purpose"] = json!("speed_sample");
    let before = task.clone();
    rejected(
        grant(&app, &mut task, &json!({}), start + 2),
        "ALREADY_CLAIMED",
    );
    assert_eq!(task, before);
    Ok(())
}

#[test]
fn timeout_distinguishes_committed_artifacts_from_partial_writes() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let first = claim(&app, &account, start, 60)?;
    let content = b"finished";
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &first,
        chunk("done", "done.bin", 0, content),
        || start + 1,
    )?;
    send(
        &app,
        &account,
        "workspace_commit_artifact",
        &first,
        artifact("done", "done.bin", content),
        || start + 2,
    )?;
    maintain_with_clock(&app, || start + 60_000)?;
    let after = state(&app)?;
    assert_eq!(after["status"], "expired");
    assert_eq!(after["error"]["code"], "LEASE_EXPIRED_WITH_ARTIFACTS");
    assert_eq!(after["manifest"][0]["sha256"], sha(content));
    rejected(rotate(&app, &account, start + 60_001), "ALREADY_CLAIMED");
    Ok(())
}
