use super::*;

fn queue_entry(tx: &mut Tx<'_>, cursor: u64, status: &str, fields: Value) -> Result<()> {
    let id = format!("task_{cursor}");
    let mut task = json!({
        "id": id, "cursor":cursor, "status":status,
        "slot_id":"reader", "queue":"inbox", "available_at": 0
    });
    for (key, value) in fields.as_object().unwrap() {
        task[key] = value.clone();
    }
    tx.put(&format!("queue:reader:{cursor:020}"), &json!(id))?;
    tx.put(&format!("task:{id}"), &task)
}

fn queued(tx: &Tx<'_>, args: Value) -> Result<Value> {
    let account = json!({"principal_id":"reader","queue":"inbox"});
    let mut request = json!({"queue":"inbox","status":"queued"});
    for (key, value) in args.as_object().unwrap() {
        request[key] = value.clone();
    }
    list(tx, &account, &request)
}

#[test]
fn queue_scan_reaches_pending_tasks_after_terminal_history() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let statuses = ["completed", "failed", "expired", "cancelled"];
    app.write(|tx| {
        for cursor in 1..=320 {
            queue_entry(
                tx,
                cursor,
                statuses[cursor as usize % statuses.len()],
                json!({}),
            )?;
        }
        queue_entry(tx, 321, "queued", json!({}))?;
        queue_entry(tx, 322, "queued", json!({}))
    })?;
    app.read(|tx| {
        let all = queued(tx, json!({}))?;
        assert_eq!(all["tasks"].as_array().unwrap().len(), 2);
        assert_eq!(all["tasks"][0]["id"], "task_321");
        assert_eq!(all["tasks"][1]["id"], "task_322");
        assert_eq!(all["next_cursor"], Value::Null);
        let first = queued(tx, json!({"limit":1}))?;
        assert_eq!(first["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(first["next_cursor"], 321);
        let last = queued(tx, json!({"after":first["next_cursor"],"limit":1}))?;
        assert_eq!(last["tasks"], json!([all["tasks"][1]]));
        assert_eq!(last["next_cursor"], Value::Null);
        assert!(queued(tx, json!({"queue":"other"})).is_err());
        Ok(())
    })
}

#[test]
fn queue_scan_obeys_filters_and_exact_page_boundaries() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    app.write(|tx| {
        for cursor in 1..=512 {
            let fields = match cursor {
                512 => json!({}),
                _ if cursor % 3 == 0 => json!({"slot_id":"other"}),
                _ if cursor % 3 == 1 => json!({"queue":"other"}),
                _ => json!({"available_at":u64::MAX}),
            };
            queue_entry(tx, cursor, "queued", fields)?;
        }
        tx.put("queue:reader2:00000000000000000513", &json!("absent"))
    })?;
    app.read(|tx| {
        let tail = queued(tx, json!({"limit":1}))?;
        assert_eq!(tail["tasks"][0]["cursor"], 512);
        assert_eq!(tail["next_cursor"], Value::Null);
        for args in [
            json!({"after":512}),
            json!({"after":u64::MAX}),
            json!({"status":"failed"}),
        ] {
            assert_eq!(queued(tx, args)?, json!({"tasks":[],"next_cursor":null}));
        }
        Ok(())
    })
}

#[test]
fn queue_scan_does_not_consume_the_first_task_over_budget() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    app.write(|tx| {
        for cursor in 1..=5 {
            queue_entry(tx, cursor, "queued", json!({"prompt":"文".repeat(14_000)}))?;
        }
        Ok(())
    })?;
    app.read(|tx| {
        let first = queued(tx, json!({}))?;
        assert!(serde_json::to_vec(&first)?.len() <= 384 * 1024);
        assert_eq!(first["tasks"].as_array().unwrap().len(), 4);
        assert_eq!(first["next_cursor"], 4);
        let last = queued(tx, json!({"after":first["next_cursor"]}))?;
        assert_eq!(last["tasks"][0]["cursor"], 5);
        assert_eq!(last["next_cursor"], Value::Null);
        Ok(())
    })
}

fn indexed_task(id: &str, phase: &str) -> Value {
    json!({
        "id": id, "internal_phase": phase, "slot_id": "reader", "queue": "inbox",
        "provider": "dot", "available_at": 0, "revision": 1,
    })
}

#[test]
fn sparse_active_list_keeps_cursor_order_and_does_not_open_history() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    app.write(|tx| {
        for seq in 1..=320 {
            tx.save_task(&indexed_task(&format!("history_{seq}"), "completed"))?;
        }
        tx.put("queue:reader:00000000000000000037", &json!("absent"))?;
        tx.put("active:history_12", &Value::Null)?;
        tx.put("active:missing", &Value::Null)?;
        tx.save_task(&indexed_task("z_first", "lease_reserved"))?;
        tx.save_task(&indexed_task("a_second", "queued"))
    })?;
    app.read(|tx| {
        let first = queued(tx, json!({"limit":1}))?;
        assert_eq!(first["tasks"][0]["id"], "z_first");
        assert_eq!(first["next_cursor"], 321);
        let second = queued(tx, json!({"limit":1, "after":321}))?;
        assert_eq!(second["tasks"][0]["id"], "a_second");
        assert_eq!(second["next_cursor"], Value::Null);
        Ok(())
    })?;
    app.write(|tx| {
        tx.save_task(&indexed_task("running", "claimed_by_model"))?;
        let mut later = indexed_task("deferred", "queued");
        later["available_at"] = json!(u64::MAX);
        tx.save_task(&later)
    })?;
    app.read(|tx| {
        let running = queued(tx, json!({"status":"running"}))?;
        assert_eq!(running["tasks"][0]["id"], "running");
        for args in [
            json!({"after": 322}),
            json!({"status": "running", "after": 323}),
        ] {
            assert_eq!(queued(tx, args)?, json!({"tasks": [], "next_cursor":null}));
        }
        Ok(())
    })?;
    app.write(|tx| {
        for id in ["z_first", "a_second", "running", "deferred"] {
            let mut task = tx.require(&format!("task:{id}"))?;
            task["internal_phase"] = json!("completed");
            tx.save_task(&task)?;
        }
        tx.del("active:history_12")?;
        tx.del("active:missing")
    })?;
    app.read(|tx| {
        assert_eq!(
            queued(tx, json!({}))?,
            json!({"tasks": [], "next_cursor":null})
        );
        Ok(())
    })
}

#[test]
fn active_list_keeps_oversize_first_item_and_next_cursor() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    app.write(|tx| {
        let mut first = indexed_task("z_large", "queued");
        first["prompt"] = json!("文".repeat(70_000));
        tx.save_task(&first)
    })?;
    app.read(|tx| {
        let one = queued(tx, json!({}))?;
        assert!(serde_json::to_vec(&one)?.len() > 384 * 1024);
        assert_eq!(one["tasks"][0]["id"], "z_large");
        assert_eq!(one["next_cursor"], Value::Null);
        Ok(())
    })?;
    app.write(|tx| tx.save_task(&indexed_task("a_next", "queued")))?;
    app.read(|tx| {
        let page = queued(tx, json!({}))?;
        assert_eq!(page["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(page["next_cursor"], 1);
        let next = queued(tx, json!({"after": page["next_cursor"]}))?;
        assert_eq!(next["tasks"][0]["id"], "a_next");
        assert_eq!(next["next_cursor"], Value::Null);
        Ok(())
    })
}

#[test]
fn active_list_falls_back_for_incomplete_legacy_indices() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    app.write(|tx| {
        tx.save_task(&indexed_task("modern", "queued"))?;
        queue_entry(tx, 2, "queued", json!({}))
    })?;
    app.read(|tx| {
        let result = queued(tx, json!({}))?;
        assert_eq!(result["tasks"][0]["id"], "modern");
        assert_eq!(result["tasks"][1]["id"], "task_2");
        Ok(())
    })?;
    app.write(|tx| {
        tx.put("system:cursor", &json!(2))?;
        tx.put("system:active_index_verified_v1", &json!(false))
    })?;
    app.read(|tx| {
        let result = queued(tx, json!({"after":1}))?;
        assert_eq!(result["tasks"][0]["id"], "task_2");
        Ok(())
    })
}

fn stalled_task(id: &str, at: u64) -> Value {
    json!({
        "id": id, "slot_id": "source", "queue": "source-work", "provider": "dot",
        "model": "astra", "internal_phase": "queued", "lease_generation": 0,
        "message_seq": 0, "subagent_count": 1, "revision": 1, "created_at": at,
    })
}

fn stalled_slot_accounts(tx: &mut Tx<'_>) -> Result<()> {
    for slot in ["source", "destination"] {
        tx.put(
            &format!("acct:{slot}"),
            &json!({
                "principal_id": slot, "provider": "dot", "queue": format!("{slot}-work"),
                "enabled": true, "scopes": ["work"], "hard_cap": 3, "soft_cap": 3,
                "cooldown_until": 0,
            }),
        )?;
    }
    Ok(())
}

#[test]
fn two_silent_dot_expiries_cool_account_and_move_its_unclaimed_task() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let tick = now();
    app.write(|tx| {
        stalled_slot_accounts(tx)?;
        for id in ["stall_first", "stall_second", "waiting"] {
            tx.save_task(&stalled_task(id, tick - 40_000))?;
        }
        Ok(())
    })?;
    let claim = |id: &str, epoch| {
        call_with_clock(
            &app,
            &json!({"principal_id":"source"}),
            "claim_task",
            &json!({"task_id": id, "lease_seconds": 30}),
            0,
            || epoch,
        )
    };
    claim("stall_first", tick - 31_000)?;
    maintain_with_clock(&app, || tick)?;
    app.read(|tx| {
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 1);
        assert_eq!(tx.require("acct:source")?["cooldown_until"], 0);
        Ok(())
    })?;
    claim("stall_second", tick + 1_000)?;
    let due = tick + 31_000;
    maintain_with_clock(&app, || due)?;
    maintain_with_clock(&app, || due + 1)?;
    app.read(|tx| {
        let source = tx.require("acct:source")?;
        assert_eq!(source["cooldown_reason"], "auto_stalled_cooldown");
        assert_eq!(source["cooldown_until"], due + 900_000);
        for id in ["stall_first", "stall_second"] {
            let task = tx.require(&format!("task:{id}"))?;
            assert_eq!(task["slot_id"], "source");
            assert_eq!(task["error"]["code"], "LEASE_EXPIRED");
        }
        let waiting = tx.require("task:waiting")?;
        assert_eq!(waiting["cursor"], 3);
        assert_eq!(waiting["slot_id"], "destination");
        assert_eq!(waiting["queue"], "destination-work");
        assert_eq!(waiting["created_at"], tick - 40_000);
        assert!(tx.get("queue:source:00000000000000000003")?.is_none());
        assert_eq!(
            tx.require("queue:destination:00000000000000000003")?,
            "waiting"
        );
        Ok(())
    })
}

#[test]
fn dot_stall_generation_ignores_previous_claims_and_productive_expiries() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let tick = now();
    app.write(|tx| {
        stalled_slot_accounts(tx)?;
        let mut prior = stalled_task("prior", tick - 40_000);
        prior["internal_phase"] = json!("claimed_by_model");
        prior["claimed_at"] = json!(tick - 31_000);
        prior["lease_generation"] = json!(1);
        prior["lease_expires_at"] = json!(tick);
        queued::stamp_stalled_claim(tx, &mut prior)?;
        queued::record_stalled(tx, &prior, tick)?;
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 1);
        let mut live = prior.clone();
        live["claimed_at"] = json!(tick - 1_000);
        live["lease_expires_at"] = json!(tick + 29_000);
        queued::reset_stalled_on_activity(tx, &live, tick + 1)?;
        queued::record_stalled(tx, &prior, tick + 2)?;
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 0);
        let mut current = prior;
        queued::stamp_stalled_claim(tx, &mut current)?;
        for (field, signal) in [
            ("last_heartbeat_at", json!(tick - 10)),
            ("progress", json!({"at":tick - 10, "text":"working"})),
            ("manifest", json!([{"rel_path":"report.txt"}])),
            ("purpose", json!("speed_sample")),
        ] {
            let mut productive = current.clone();
            productive[field] = signal;
            queued::record_stalled(tx, &productive, tick + 3)?;
        }
        io::grant(&mut current, tick - 31_000, tick);
        io::record_read(&mut current, tick - 10);
        assert_eq!(io::last_activity_at(&current), Some(tick - 10));
        queued::record_stalled(tx, &current, tick + 3)?;
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 0);
        let claimed_at = current["claimed_at"].as_u64().unwrap();
        current["last_heartbeat_at"] = json!(claimed_at - 1);
        current["progress"] = json!({"at":claimed_at - 1,"summary":"old lease"});
        current["ws_io"] = Value::Null;
        queued::record_stalled(tx, &current, tick + 4)?;
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 1);
        queued::reset_stalled(tx, "source", tick + 5)?;
        queued::record_stalled(tx, &current, tick + 6)?;
        assert_eq!(tx.require("stalled:dot:source")?["consecutive_stalled"], 0);
        Ok(())
    })
}

#[test]
fn automatic_cooldowns_do_not_replace_a_longer_existing_reason() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let tick = now();
    app.write(|tx| {
        stalled_slot_accounts(tx)?;
        let mut account = tx.require("acct:source")?;
        account["cooldown_until"] = json!(tick + 1_800_000);
        account["cooldown_reason"] = json!("longer-window");
        tx.put("acct:source", &account)?;
        for id in ["queued_first", "queued_second"] {
            queued::record_unclaimed(tx, &stalled_task(id, tick - 40_000), tick)?;
        }
        for id in ["claimed_first", "claimed_second"] {
            let mut task = stalled_task(id, tick - 40_000);
            task["internal_phase"] = json!("claimed_by_model");
            task["claimed_at"] = json!(tick - 30_000);
            task["lease_expires_at"] = json!(tick);
            queued::stamp_stalled_claim(tx, &mut task)?;
            queued::record_stalled(tx, &task, tick)?;
        }
        let account = tx.require("acct:source")?;
        assert_eq!(account["cooldown_until"], tick + 1_800_000);
        assert_eq!(account["cooldown_reason"], "longer-window");
        Ok(())
    })
}

#[test]
fn notification_preflight_agrees_with_delay_and_dot_reminder_boundaries() {
    let start = now();
    let mut task = stalled_task("waiting", start);
    task["defer_notify"] = json!(true);
    task["available_at"] = json!(start + 1_000);
    assert!(!queued::notification_due(&task, start + 999));
    assert!(queued::notification_due(&task, start + 1_000));
    task["defer_notify"] = json!(false);
    assert!(!queued::notification_due(&task, start + 90_999));
    assert!(queued::notification_due(&task, start + 91_000));
    task["claim_reminders"] = json!(1);
    assert!(!queued::notification_due(&task, start + 91_000));
    assert!(queued::notification_due(&task, start + 241_000));
}

#[test]
fn old_tasks_and_explicit_lease_lengths_keep_their_priorities() {
    let mut task = json!({"provider":"gemini_web","mode":"task"});
    assert_eq!(lease_deadline(50, &task, &json!({})), 1_800_050);
    task["mode"] = json!("chat");
    assert_eq!(lease_deadline(50, &task, &json!({})), 900_050);
    task["provider"] = json!("dot");
    assert_eq!(lease_deadline(50, &task, &json!({})), 900_050);
    task["lease_ttl_sec"] = json!(3600);
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":null})),
        3_600_050
    );
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":60})),
        60_050
    );
    task["lease_ttl_sec"] = json!(7200);
    assert_eq!(lease_deadline(50, &task, &json!({})), 7_200_050);
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":7201})),
        7_200_050
    );
}

#[test]
fn release_task_refreshes_runtime_mismatch_and_preserves_existing_when_omitted() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let tick = now();
    let runtime_task = |id: &str| {
        json!({
            "id": id,
            "slot_id": "source",
            "queue": "source-work",
            "provider": "dot",
            "model": "astra",
            "effort": "high",
            "requested_runtime": {"model": "astra", "effort": "high"},
            "internal_phase": "queued",
            "lease_generation": 0,
            "message_seq": 0,
            "subagent_count": 1,
            "revision": 1,
            "created_at": tick,
        })
    };
    app.write(|tx| {
        stalled_slot_accounts(tx)?;
        for id in [
            "mismatch_model",
            "mismatch_effort",
            "keep_existing",
            "retry_clears",
        ] {
            tx.save_task(&runtime_task(id))?;
        }
        let mut sample = runtime_task("smp_release_runtime");
        sample["purpose"] = json!("speed_sample");
        sample["sample_id"] = json!("smp_release_runtime");
        sample["sample_group_id"] = json!("release-runtime-test");
        sample["sample_kind"] = json!("dot_progress_diff");
        sample["sample_role"] = json!("single");
        sample["sample_order"] = json!("SL");
        sample["target_tokens"] = json!(6000);
        tx.save_task(&sample)
    })?;
    let principal = json!({"principal_id": "source"});

    let claimed = call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id": "mismatch_model"}),
        0,
    )?;
    let lease = claimed["lease_token"].as_str().unwrap().to_owned();
    call(
        &app,
        &principal,
        "report_progress",
        &json!({
            "task_id": "mismatch_model",
            "lease_token": lease,
            "summary": "claimed with matching runtime",
            "verified_runtime": {"model": "astra", "effort": "high"},
        }),
        0,
    )?;
    app.read(|tx| {
        let before = tx.require("task:mismatch_model")?;
        assert_eq!(before["runtime_mismatch"], false);
        assert_eq!(
            before["verified_runtime"],
            json!({"model": "astra", "effort": "high"})
        );
        Ok(())
    })?;
    let released = call(
        &app,
        &principal,
        "release_task",
        &json!({
            "task_id": "mismatch_model",
            "lease_token": lease,
            "verified_runtime": {"model": "sol"},
            "error": {"code": "TASK_FAILED", "reason_code": "RUNTIME_MISMATCH"},
        }),
        0,
    )?;
    assert_eq!(released["task"]["internal_phase"], "failed");
    assert_eq!(released["task"]["error"]["reason_code"], "RUNTIME_MISMATCH");
    assert_eq!(
        released["task"]["verified_runtime"],
        json!({"model": "sol", "effort": "high"})
    );
    app.read(|tx| {
        let stored = tx.require("task:mismatch_model")?;
        assert_eq!(stored["runtime_mismatch"], true);
        assert_eq!(
            stored["verified_runtime"],
            json!({"model": "sol", "effort": "high"})
        );
        assert_eq!(stored["verification_source"], "worker_report");
        assert_eq!(stored["error"]["reason_code"], "RUNTIME_MISMATCH");
        Ok(())
    })?;

    let claimed = call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id": "mismatch_effort"}),
        0,
    )?;
    let lease = claimed["lease_token"].as_str().unwrap().to_owned();
    call(
        &app,
        &principal,
        "report_progress",
        &json!({
            "task_id": "mismatch_effort",
            "lease_token": lease,
            "summary": "initial match",
            "verified_runtime": {"model": "astra", "effort": "high"},
        }),
        0,
    )?;
    call(
        &app,
        &principal,
        "release_task",
        &json!({
            "task_id": "mismatch_effort",
            "lease_token": lease,
            "verified_runtime": {"effort": "low"},
            "error": {"code": "TASK_FAILED", "reason_code": "RUNTIME_MISMATCH"},
        }),
        0,
    )?;
    app.read(|tx| {
        let stored = tx.require("task:mismatch_effort")?;
        assert_eq!(stored["runtime_mismatch"], true);
        assert_eq!(
            stored["verified_runtime"],
            json!({"model": "astra", "effort": "low"})
        );
        Ok(())
    })?;

    let claimed = call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id": "keep_existing"}),
        0,
    )?;
    let lease = claimed["lease_token"].as_str().unwrap().to_owned();
    call(
        &app,
        &principal,
        "report_progress",
        &json!({
            "task_id": "keep_existing",
            "lease_token": lease,
            "summary": "verified before blocked release",
            "verified_runtime": {"model": "astra", "effort": "high"},
        }),
        0,
    )?;
    let released = call(
        &app,
        &principal,
        "release_task",
        &json!({
            "task_id": "keep_existing",
            "lease_token": lease,
            "error": {"code": "WORKER_BLOCKED"},
        }),
        0,
    )?;
    assert_eq!(
        released["task"]["verified_runtime"],
        json!({"model": "astra", "effort": "high"})
    );
    app.read(|tx| {
        let stored = tx.require("task:keep_existing")?;
        assert_eq!(stored["internal_phase"], "failed");
        assert_eq!(stored["runtime_mismatch"], false);
        assert_eq!(
            stored["verified_runtime"],
            json!({"model": "astra", "effort": "high"})
        );
        assert_eq!(stored["verification_source"], "worker_report");
        Ok(())
    })?;

    let claimed = call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id": "retry_clears"}),
        0,
    )?;
    let lease = claimed["lease_token"].as_str().unwrap().to_owned();
    call(
        &app,
        &principal,
        "release_task",
        &json!({
            "task_id": "retry_clears",
            "lease_token": lease,
            "retry": true,
            "verified_runtime": {"model": "sol"},
            "error": {"code": "MODEL_UNAVAILABLE"},
        }),
        0,
    )?;
    app.read(|tx| {
        let stored = tx.require("task:retry_clears")?;
        assert_eq!(stored["internal_phase"], "queued");
        assert!(stored["verified_runtime"].is_null());
        assert!(stored["runtime_mismatch"].is_null());
        assert_eq!(stored["verification_source"], "unverified");
        Ok(())
    })?;

    let claimed = call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id": "smp_release_runtime"}),
        0,
    )?;
    let lease = claimed["lease_token"].as_str().unwrap().to_owned();
    call(
        &app,
        &principal,
        "release_task",
        &json!({
            "task_id": "smp_release_runtime",
            "lease_token": lease,
            "verified_runtime": {"model": "sol"},
            "error": {"code": "TASK_FAILED"},
        }),
        0,
    )?;
    app.read(|tx| {
        let stored = tx.require("task:smp_release_runtime")?;
        assert_eq!(stored["internal_phase"], "failed");
        assert!(stored["verified_runtime"].is_null());
        assert!(stored["runtime_mismatch"].is_null());
        Ok(())
    })
}
