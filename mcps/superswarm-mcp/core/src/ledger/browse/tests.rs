use super::*;

fn sample(id: &str, slot: &str, provider: &str, phase: &str) -> Value {
    json!({
        "id": id, "task_id": id, "slot_id": slot, "provider": provider,
        "internal_phase": phase, "revision": 3, "manifest": [],
    })
}

#[test]
fn aliases_survive_reopen_removal_and_repeated_registration() -> Result<()> {
    let (temp, app) = crate::test_app()?;
    app.write(|tx| {
        tx.ensure_slot_alias("dot", "private_first")?;
        tx.ensure_slot_alias("gemini_web", "private_first")?;
        tx.ensure_slot_alias("dot", "private_first")?;
        tx.put("acct:private_first", &json!({"provider":"dot"}))?;
        tx.del("acct:private_first")
    })?;
    let first = sample("task_first", "private_first", "dot", "completed");
    let gemini = sample("task_second", "private_first", "gemini_web", "queued");
    drop(app);
    let app = App::open(temp.path(), json!({}))?;
    app.write(|tx| {
        tx.ensure_slot_alias("dot", "private_next")?;
        tx.ensure_slot_alias("dot", "private_first")?;
        tx.ensure_slot_alias("dot", "private_last")
    })?;
    app.read(|tx| {
        assert_eq!(tx.slot_alias(&first)?.as_deref(), Some("dot_slot_1"));
        assert_eq!(tx.slot_alias(&gemini)?.as_deref(), Some("gemini_slot_1"));
        for (slot, expected) in [
            ("private_next", "dot_slot_2"),
            ("private_last", "dot_slot_3"),
        ] {
            let task = sample("task_other", slot, "dot", "claimed_by_model");
            assert_eq!(tx.slot_alias(&task)?.as_deref(), Some(expected));
        }
        let unknown = sample("task_missing", "private_first", "unrecognized", "queued");
        assert_eq!(tx.slot_alias(&unknown)?, None);
        Ok(())
    })
}

#[test]
fn old_rows_are_visible_during_bounded_backfill_and_keep_their_sequence() -> Result<()> {
    let (temp, app) = crate::test_app()?;
    let total = BACKFILL_BATCH as u64 + 5;
    app.write_transaction(|tx| {
        tx.put("system:cursor", &json!(total))?;
        tx.put(
            "acct:legacy_slot",
            &json!({"principal_id":"legacy_slot","provider":"dot","enabled":false}),
        )?;
        for seq in 1..=total {
            let id = format!("task_legacy_{seq:04}");
            let phase = if seq % 2 == 0 { "queued" } else { "failed" };
            let mut task = sample(&id, "legacy_slot", "dot", phase);
            task["cursor"] = json!(seq);
            tx.put(&format!("task:{id}"), &task)?;
            if seq % 2 == 0 {
                tx.put(&format!("active:{id}"), &Value::Null)?;
            }
        }
        Ok(())
    })?;
    drop(app);
    let app = App::open(temp.path(), json!({}))?;
    let saved_progress = app.read(|tx| {
        assert_eq!(
            tx.page(RECENT_INDEX, RECENT_INDEX, 100)?.len(),
            BACKFILL_BATCH
        );
        assert!(!tx.browse_progress()?.expect("backfill checkpoint").done());
        let rows = tx.browse_tasks(false, None, 3)?;
        assert_eq!(
            rows.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(),
            [total, total - 1, total - 2]
        );
        assert_eq!(tx.slot_alias(&rows[0].1)?.as_deref(), Some("dot_slot_1"));
        let active = tx.browse_tasks(true, None, 2)?;
        assert_eq!([active[0].0, active[1].0], [total - 1, total - 3]);
        tx.get(INDEX_STATE)
    })?;
    assert_eq!(app.read(|tx| tx.get(INDEX_STATE))?, saved_progress);

    app.write(|tx| tx.save_task(&sample("task_fresh", "other_slot", "gemini_web", "queued")))?;
    app.read(|tx| {
        assert!(tx.browse_progress()?.expect("backfill checkpoint").done());
        assert_eq!(
            tx.page(RECENT_INDEX, RECENT_INDEX, 100)?.len() as u64,
            total + 1
        );
        let rows = tx.browse_tasks(false, Some(total + 1), 3)?;
        assert_eq!(rows[0].0, total);
        assert_eq!(rows[0].1["revision"], 3);
        assert!(rows[0].1["completed_at"].is_null());
        assert!(tx.page("usage:", "usage:", 1)?.is_empty());
        assert!(tx.page("notice-log:", "notice-log:", 1)?.is_empty());
        Ok(())
    })?;

    drop(app);
    let app = App::open(temp.path(), json!({}))?;
    app.read(|tx| {
        let rows = tx.browse_tasks(false, None, 2)?;
        assert_eq!([rows[0].0, rows[1].0], [total + 1, total]);
        assert_eq!(tx.slot_alias(&rows[1].1)?.as_deref(), Some("dot_slot_1"));
        Ok(())
    })
}

#[test]
fn legacy_browse_in_a_file_stage_keeps_original_membership_and_task_details() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    let mut old = sample("task_old", "slot", "gemini_web", "queued");
    old["cursor"] = json!(1);
    app.write_transaction(|tx| {
        tx.del(INDEX_STATE)?;
        tx.put("system:cursor", &json!(1))?;
        tx.put("task:task_old", &old)?;
        tx.put("active:task_old", &Value::Null)
    })?;
    app.file_write(None, |staged| {
        let mut terminal = old.clone();
        terminal["internal_phase"] = json!("completed");
        let mut added = sample("task_new", "slot", "gemini_web", "queued");
        added["cursor"] = json!(2);
        app.write_transaction(|tx| {
            tx.put("system:cursor", &json!(2))?;
            tx.put("task:task_old", &terminal)?;
            tx.del("active:task_old")?;
            tx.put("task:task_new", &added)?;
            tx.put("active:task_new", &Value::Null)
        })?;
        for active_only in [false, true] {
            assert_eq!(
                staged.browse_tasks(active_only, None, 1)?,
                [(1, old.clone())]
            );
        }
        Ok(())
    })
}

#[test]
fn indexed_active_skips_older_binary_terminal_updates() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        tx.save_task(&sample("task_old", "slot", "gemini_web", "queued"))?;
        tx.save_task(&sample("task_new", "slot", "gemini_web", "queued"))
    })?;
    app.write_transaction(|tx| {
        let mut done = tx.require("task:task_new")?;
        done["internal_phase"] = json!("completed");
        done["status"] = json!("completed");
        tx.put("task:task_new", &done)?;
        tx.del("active:task_new")
    })?;
    app.read(|tx| {
        let active = tx.browse_tasks(true, None, 1)?;
        assert_eq!(active[0].1["id"], "task_old");
        let recent = tx.browse_tasks(false, None, 1)?;
        assert_eq!(recent[0].1["id"], "task_new");
        assert_eq!(recent[0].1["status"], "completed");
        Ok(())
    })
}

#[test]
fn a_slot_registered_by_an_older_binary_gets_an_alias_on_its_first_new_task() -> Result<()> {
    let (temp, app) = crate::test_app()?;
    app.write_transaction(|tx| {
        tx.put(
            "acct:old_slot",
            &json!({"principal_id":"old_slot","provider":"gemini_web"}),
        )
    })?;
    drop(app);
    let app = App::open(temp.path(), json!({}))?;
    let task = sample("task_new", "old_slot", "gemini_web", "queued");
    assert!(app.read(|tx| tx.slot_alias(&task))?.is_none());
    app.write(|tx| tx.save_task(&task))?;
    assert_eq!(
        app.read(|tx| tx.slot_alias(&task))?.as_deref(),
        Some("gemini_slot_1")
    );
    Ok(())
}
