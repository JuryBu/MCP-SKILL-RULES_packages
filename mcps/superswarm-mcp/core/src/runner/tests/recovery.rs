use super::*;

fn verified() -> Policy {
    Policy {
        early_close_verified: true,
        ..policy()
    }
}

fn heartbeat(
    app: &App,
    owner: &Credentials,
    session: u64,
    sequence: u64,
    at: u64,
    leases: Vec<Value>,
) -> Result<Value> {
    let pages = leases
        .iter()
        .filter(|entry| entry["page_open"] == true)
        .count();
    app.write(|tx| presence::heartbeat(tx, owner, serde_json::from_value(json!({
        "session_gen": session, "heartbeat_seq": sequence, "avail_ram_mb": 4096,
        "mem_load_pct": 65, "admit_new_dispatch": true, "counters": {"browser_active_pages":pages},
        "slots":[{"slot_id":SLOT,"state":"ready"}],"active_leases":leases
    }))?, &verified(), at))
}

fn next(app: &App, owner: &Credentials, session: u64, request: &str, at: u64) -> Result<Value> {
    let response = app.write(|tx| {
        lease::pull(
            tx,
            owner,
            &serde_json::from_value(json!({
                "session_gen":session,"request_id":request,"wait_seconds":0
            }))?,
            &verified(),
            at,
            true,
        )
    })?;
    Ok(response.expect("立即轮询必须返回")["lease"].clone())
}

#[test]
fn legacy_single_hold_reopens_and_obeys_five_second_fallback() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let config = app.config.as_ref().clone();
    let (owner, session, assignment) = started(&app)?;
    assert_eq!(
        begin(&app, &owner, session, &assignment, 0, "op_first", START + 3)?["permit_granted"],
        true
    );
    authoritative_phase(&app, "claimed_by_model")?;
    let key = format!("runner_slot:{SLOT}");
    app.write(|tx| {
        let mut saved = tx.require(&key)?;
        let holds = saved
            .as_object_mut()
            .expect("旧槽位对象")
            .remove("holds")
            .expect("应有在途列表");
        saved["hold"] = holds[0].clone();
        tx.put(&key, &saved)
    })?;
    drop(app);
    let app = App::open(directory.path(), config)?;
    let report = ledger_entry(&assignment, true, false);
    let early = heartbeat(
        &app,
        &owner,
        session,
        2,
        START + 5_003,
        vec![report.clone()],
    )?;
    assert_eq!(early["release_pages"], json!([]));
    let due = heartbeat(
        &app,
        &owner,
        session,
        3,
        START + 5_004,
        vec![report.clone()],
    )?;
    assert_eq!(due["release_pages"][0]["reason"], "early_close_after_claim");
    let saved = app.read(|tx| tx.require(&key))?;
    assert!(saved.get("hold").is_none());
    assert_eq!(saved["holds"][0]["lease"]["task_id"], FIRST);
    assert_eq!(saved["holds"][0]["page_open"], true);
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    let disabled = beat(&app, &owner, session, 4, START + 5_005, 1, json!([report]))?;
    assert_eq!(disabled["release_pages"], json!([]));
    app.write(|tx| {
        let mut current = tx.require(&format!("task:{FIRST}"))?;
        current["mode"] = json!("chat");
        current["revision"] = json!(current["revision"].as_u64().unwrap_or_default() + 1);
        tx.save_task(&current)
    })?;
    let chat = heartbeat(
        &app,
        &owner,
        session,
        5,
        START + 5_006,
        vec![ledger_entry(&assignment, true, true)],
    )?;
    assert_eq!(chat["release_pages"], json!([]));
    Ok(())
}

#[test]
fn a_terminal_omission_needs_page_accounting_and_never_releases_the_next_task() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (owner, session, first) = started(&app)?;
    begin(&app, &owner, session, &first, 0, "op_first", START + 3)?;
    authoritative_phase(&app, "claimed_by_model")?;
    heartbeat(
        &app,
        &owner,
        session,
        2,
        START + 5,
        vec![ledger_entry(&first, false, true)],
    )?;
    app.write(|tx| {
        spawn_task(tx, "second", START + 6)?;
        let key = format!("acct:{SLOT}");
        let mut account = tx.require(&key)?;
        account["hard_cap"] = json!(2);
        tx.put(&key, &account)
    })?;
    let second = next(&app, &owner, session, "second", START + 7)?;
    let second_live = ledger_entry(&second, true, false);
    authoritative_phase(&app, "completed")?;
    let response = heartbeat(
        &app,
        &owner,
        session,
        3,
        START + 8,
        vec![second_live.clone()],
    )?;
    assert_eq!(response["release_pages"].as_array().map(Vec::len), Some(1));
    assert_eq!(response["release_pages"][0]["task_id"], FIRST);
    beat(&app, &owner, session, 4, START + 9, 1, json!([]))?;
    assert_eq!(
        app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.len()))?,
        2
    );
    heartbeat(
        &app,
        &owner,
        session,
        5,
        START + 10,
        vec![second_live.clone()],
    )?;
    let stale = heartbeat(
        &app,
        &owner,
        session,
        6,
        START + 11,
        vec![ledger_entry(&first, false, true), second_live],
    )?;
    assert_eq!(stale["release_pages"][0]["task_id"], FIRST);
    let remaining = app.read(|tx| presence::Slot::load(tx, SLOT))?;
    assert_eq!(remaining.holds.len(), 1);
    assert_eq!(remaining.holds[0].lease.task_id, "second");
    assert!(remaining.holds[0].page_open);
    Ok(())
}

#[test]
fn lost_steer_response_replays_only_until_send_permission() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (owner, session, first) = started(&app)?;
    begin(&app, &owner, session, &first, 0, "op_first", START + 3)?;
    authoritative_phase(&app, "claimed_by_model")?;
    let live = ledger_entry(&first, true, true);
    beat(&app, &owner, session, 2, START + 5, 1, json!([live]))?;
    steer(&app, 1, "op_follow", START + 6)?;
    let initial = heartbeat(&app, &owner, session, 3, START + 7, vec![live.clone()])?;
    let retry = heartbeat(&app, &owner, session, 4, START + 8, vec![live.clone()])?;
    assert_eq!(initial["steer_dispatches"][0]["op_id"], "op_follow");
    assert_eq!(retry["steer_dispatches"], initial["steer_dispatches"]);
    assert_eq!(
        begin(&app, &owner, session, &first, 1, "op_follow", START + 9)?["permit_granted"],
        true
    );
    let pending = heartbeat(&app, &owner, session, 5, START + 10, vec![live])?;
    assert_eq!(pending["release_pages"], json!([]));
    assert_eq!(pending["steer_dispatches"], json!([]));
    Ok(())
}

#[test]
fn lowering_capacity_before_first_send_revokes_only_unsent_assignment() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (owner, session, first) = started(&app)?;
    app.write(|tx| {
        let key = format!("acct:{SLOT}");
        let mut account = tx.require(&key)?;
        account["hard_cap"] = json!(0);
        tx.put(&key, &account)
    })?;
    assert_eq!(
        begin(&app, &owner, session, &first, 0, "op_first", START + 3)?["permit_granted"],
        false
    );
    assert_eq!(phase(&task(&app)?), "queued");
    assert!(next(&app, &owner, session, "fresh", START + 4)?.is_null());
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    Ok(())
}

#[test]
fn reopening_history_does_not_require_new_chat_model_support() -> Result<()> {
    for (model, mode, effort) in [
        ("4_hydrogen", "task", None),
        ("helium", "task", None),
        ("carbon", "chat", Some("high")),
    ] {
        let (_directory, app) = crate::test_app()?;
        let (owner, session, first) = started(&app)?;
        assert_eq!(
            begin(&app, &owner, session, &first, 0, "op_first", START + 3)?["permit_granted"],
            true
        );
        authoritative_phase(&app, "claimed_by_model")?;
        app.write(|tx| {
            let mut claimed = tx.require(&format!("task:{FIRST}"))?;
            claimed["model"] = json!(model);
            claimed["mode"] = json!(mode);
            claimed["effort"] = json!(effort);
            lease::save(tx, &mut claimed)
        })?;
        heartbeat(
            &app,
            &owner,
            session,
            2,
            START + 5,
            vec![ledger_entry(&first, false, true)],
        )?;
        steer(&app, 1, "reopen_history", START + 6)?;
        let follow = next(&app, &owner, session, "history", START + 7)?;
        assert_eq!(follow["action_kind"], "follow_up");
        assert_eq!(follow["task_id"], first["task_id"]);
        assert_eq!(follow["slot_id"], first["slot_id"]);
        assert_eq!(follow["slot_fence_gen"], first["slot_fence_gen"]);
        assert_eq!(follow["lease_generation"], first["lease_generation"]);
        assert_eq!(follow["model"], model);
        assert_eq!(follow["mode"], mode);
        assert_eq!(follow["effort"], json!(effort));
        assert_eq!(follow["claim_prompt"], "补充");
        assert_eq!(next(&app, &owner, session, "history", START + 8)?, follow);
        assert_eq!(
            begin(
                &app,
                &owner,
                session,
                &follow,
                1,
                "reopen_history",
                START + 9,
            )?["permit_granted"],
            true
        );
        assert!(next(&app, &owner, session, "history", START + 10)?.is_null());
    }
    Ok(())
}

#[test]
fn restarting_requeues_only_unsent_sibling_and_pins_follow_up() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let config = app.config.as_ref().clone();
    let (owner, session, first) = started(&app)?;
    begin(&app, &owner, session, &first, 0, "op_first", START + 3)?;
    authoritative_phase(&app, "claimed_by_model")?;
    let mut closed = ledger_entry(&first, false, true);
    heartbeat(&app, &owner, session, 2, START + 5, vec![closed.clone()])?;
    app.write(|tx| {
        spawn_task(tx, "second", START + 6)?;
        let key = format!("acct:{SLOT}");
        let mut account = tx.require(&key)?;
        account["hard_cap"] = json!(2);
        tx.put(&key, &account)
    })?;
    assert!(pull(&app, &owner, session, "single", START + 7)?.is_null());
    let second = next(&app, &owner, session, "new_chat", START + 8)?;
    assert_eq!(second["task_id"], "second");
    report(
        &app,
        &owner,
        session,
        &second,
        0,
        "second_initial",
        "dispatching",
        START + 8,
    )?;
    let dispatching = app.read(|tx| tx.require("task:second"))?;
    assert_eq!(dispatching["runner_progress"]["stage"], "dispatching");
    steer(&app, 1, "op_follow", START + 9)?;
    assert!(next(&app, &owner, session, "busy_slot", START + 10)?.is_null());
    drop(app);
    let app = App::open(directory.path(), config)?;
    assert_eq!(
        app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.len()))?,
        2
    );
    let generation = register(&app, &owner, "training", "another_boot", START + 11)?;
    let recovered = app.read(|tx| tx.require("task:second"))?;
    assert_eq!(phase(&recovered), "queued");
    assert!(recovered.get("runner_progress").is_none());
    assert_eq!(
        recovered["lease_generation"].as_u64(),
        dispatching["lease_generation"]
            .as_u64()
            .map(|generation| generation + 1)
    );
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    assert_eq!(
        reconcile(&app, &owner, generation, closed.clone(), START + 12)?["actions"][0]["action"],
        "wait_or_hold_page"
    );
    heartbeat(
        &app,
        &owner,
        generation,
        1,
        START + 13,
        vec![closed.clone()],
    )?;
    app.write(|tx| {
        let key = format!("acct:{SLOT}");
        let mut account = tx.require(&key)?;
        account["hard_cap"] = json!(0);
        tx.put(&key, &account)
    })?;
    let follow = next(&app, &owner, generation, "reopen", START + 14)?;
    assert_eq!(follow["task_id"], FIRST);
    assert_eq!(follow["action_kind"], "follow_up");
    assert_eq!(follow["slot_fence_gen"], first["slot_fence_gen"]);
    let mut live = ledger_entry(&first, true, true);
    live["message_seq"] = json!(1);
    let busy = heartbeat(&app, &owner, generation, 2, START + 15, vec![live.clone()])?;
    assert_eq!(busy["release_pages"], json!([]));
    assert_eq!(busy["steer_dispatches"], json!([]));
    assert_eq!(
        begin(
            &app,
            &owner,
            generation,
            &follow,
            1,
            "op_follow",
            START + 16
        )?["permit_granted"],
        true
    );
    assert_eq!(
        begin(
            &app,
            &owner,
            generation,
            &follow,
            1,
            "op_follow",
            START + 17
        )?["permit_granted"],
        false
    );
    report(
        &app,
        &owner,
        generation,
        &follow,
        1,
        "op_follow",
        "prompt_sent_unconfirmed",
        START + 18,
    )?;
    let finished = heartbeat(&app, &owner, generation, 3, START + 19, vec![live])?;
    assert_eq!(finished["release_pages"][0]["task_id"], FIRST);
    assert_eq!(
        finished["release_pages"][0]["reason"],
        "early_close_after_claim"
    );
    let old = ledger_entry(&second, false, true);
    assert_eq!(finished["release_pages"][0]["message_seq"], 1);
    let late = heartbeat(
        &app,
        &owner,
        generation,
        4,
        START + 20,
        vec![closed.clone()],
    )?;
    assert_eq!(late["release_pages"], json!([]));
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.page_busy()))?);
    closed["message_seq"] = json!(1);
    let retry = heartbeat(&app, &owner, generation, 5, START + 20, vec![closed, old])?;
    assert_eq!(retry["release_pages"][0]["reason"], "stale_generation");
    assert!(next(&app, &owner, generation, "paused", START + 21)?.is_null());
    app.write(|tx| {
        let key = format!("acct:{SLOT}");
        let mut account = tx.require(&key)?;
        account["hard_cap"] = json!(2);
        tx.put(&key, &account)
    })?;
    let recovered = next(&app, &owner, generation, "restored", START + 21)?;
    assert_eq!(recovered["task_id"], "second");
    assert_ne!(recovered["lease_generation"], second["lease_generation"]);
    authoritative_phase(&app, "completed")?;
    app.write(|tx| presence::reap_offline(tx, START + 10_021))?;
    let still_held = app.read(|tx| presence::Slot::load(tx, SLOT))?;
    assert_eq!(still_held.holds.len(), 1);
    assert_eq!(still_held.holds[0].lease.task_id, "second");
    Ok(())
}
