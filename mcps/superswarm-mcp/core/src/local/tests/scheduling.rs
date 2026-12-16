use super::*;

#[tokio::test]
async fn spawn_time_limits_inherit_and_validate_the_whole_batch() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "time-limits", 3, 3).await?;
    for (key, invalid) in [
        ("lease_ttl_sec", json!(299)),
        ("lease_ttl_sec", json!(3601)),
        ("soft_deadline_minutes", json!(4)),
        ("soft_deadline_minutes", json!(121)),
        ("soft_deadline_minutes", json!(15.2)),
        ("lease_ttl_sec", json!("1200")),
    ] {
        let mut bad = spawn_request();
        bad[key] = invalid;
        code(call(&app, "swarm_spawn", &bad).await, "INVALID_ARGUMENT");
        let batch = json!({"workers":[spawn_request(),bad]});
        code(call(&app, "swarm_spawn", &batch).await, "INVALID_ARGUMENT");
    }
    assert!(app.read(|tx| tx.active_tasks())?.is_empty());
    let mut request = spawn_request();
    request["lease_ttl_sec"] = json!(300);
    request["soft_deadline_minutes"] = json!(120);
    request["workers"] = json!([{},{"lease_ttl_sec":3600,"soft_deadline_minutes":5}]);
    let result = call(&app, "swarm_spawn", &request).await?;
    for (index, ttl, minutes) in [(0, 300, 120), (1, 3600, 5)] {
        let id = task_id(&result["tasks"][index])?;
        let task = stored(&app, id)?;
        assert_eq!(task["lease_ttl_sec"], ttl);
        assert_eq!(task["soft_deadline_minutes"], minutes);
    }
    Ok(())
}

#[tokio::test]
async fn release_suppresses_only_local_cancellation_and_keeps_usage() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "cancel", 3, 3).await?;
    let mut request = spawn_request();
    request["notify_caller"] = json!({"host":"codex","conversation_id":"test-recipient"});
    for (suppress, expected) in [(None, false), (Some(true), false), (Some(false), true)] {
        let receipt = call(&app, "swarm_spawn", &request).await?;
        let id = task_id(&receipt)?;
        let mut args = json!({"task_ids":[id]});
        if let Some(flag) = suppress {
            args["suppress_notification"] = json!(flag);
        }
        let mut invalid = args.clone();
        invalid["suppress_notification"] = json!("false");
        code(
            call(&app, "swarm_release", &invalid).await,
            "INVALID_ARGUMENT",
        );
        call(&app, "swarm_release", &args).await?;
        args["suppress_notification"] = json!(expected);
        assert_eq!(
            call(&app, "swarm_release", &args).await?["tasks"][0]["released"],
            false
        );
        assert_eq!(stored(&app, id)?["suppress_terminal_notice"], !expected);
        assert_eq!(
            app.read(|tx| crate::notice::status(tx, id))?.is_some(),
            expected
        );
        assert!(app.read(|tx| tx.get(&format!("usage:{id}")))?.is_some());
    }
    for terminal in ["failed", "expired", "completed"] {
        let receipt = call(&app, "swarm_spawn", &request).await?;
        let id = task_id(&receipt)?;
        app.write(|tx| {
            let mut terminal_task = tx.require(&format!("task:{id}"))?;
            terminal_task["internal_phase"] = json!(terminal);
            terminal_task["suppress_terminal_notice"] = json!(true);
            terminal_task["revision"] = json!(2);
            tx.save_task(&terminal_task)
        })?;
        assert!(app.read(|tx| crate::notice::status(tx, id))?.is_some());
    }
    Ok(())
}
