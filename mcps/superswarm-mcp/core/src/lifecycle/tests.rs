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
