use super::*;

async fn configure(app: &App, slot: &str, weight: u64, priority: i64) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action":"set_slot_caps", "principal_id":slot, "weight":weight,
            "priority":priority,
        }),
    )
    .await?;
    Ok(())
}

fn stored_account(app: &App, slot: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("acct:{slot}")))
}

async fn serial(app: &App) -> Result<String> {
    let receipt = call(app, "swarm_spawn", &request()).await?;
    let key = format!("task:{}", text(&receipt, "task_id")?);
    let task = app.read(|tx| tx.require(&key))?;
    let slot = text(&task, "slot_id")?.to_owned();
    release(app, &receipt).await?;
    Ok(slot)
}

#[tokio::test]
async fn legacy_accounts_start_together_and_keep_stride_across_reopen() -> Result<()> {
    let (dir, app) = test_app()?;
    for slot in ["first", "second"] {
        add_dot(&app, slot, &[MODEL]).await?;
    }
    app.write(|tx| {
        let mut account = tx.require("acct:first")?;
        let fields = account.as_object_mut().unwrap();
        for name in ["weight", "priority", "stride_pass"] {
            fields.remove(name);
        }
        tx.put("acct:first", &account)
    })?;
    configure(&app, "second", 2, 0).await?;
    assert_eq!(serial(&app).await?, "first");
    assert_eq!(stored_account(&app, "second")?["stride_pass"], 0);
    assert_eq!(serial(&app).await?, "second");
    let config = (*app.config).clone();
    drop(app);
    let app = App::open(dir.path(), config)?;
    assert_eq!(serial(&app).await?, "second");
    assert_eq!(stored_account(&app, "first")?["stride_pass"], 10_000);
    assert_eq!(stored_account(&app, "second")?["stride_pass"], 10_000);
    Ok(())
}

#[tokio::test]
async fn delivered_counts_match_weights_when_sequential_but_bursts_fill_soft_seats() -> Result<()> {
    let (_dir, app) = test_app()?;
    let slots = ["a1", "a2", "a3", "a4", "a5"];
    for (index, slot) in slots.iter().enumerate() {
        let heavy = index < 2;
        call(
            &app,
            "pool_manage",
            &json!({
                "action":"add_account","principal_id":slot,"queue":slot,"provider":"dot",
                "scopes":["work"],"models":[MODEL],"weight":if heavy {5} else {1},
                "soft_cap":if heavy {3} else {2},"hard_cap":6
            }),
        )
        .await?;
    }
    for _ in 0..2 {
        let mut counts = [0; 5];
        for _ in 0..13 {
            let selected = serial(&app).await?;
            counts[slots.iter().position(|slot| *slot == selected).unwrap()] += 1;
        }
        assert_eq!(counts, [5, 5, 1, 1, 1]);
    }
    let mut batch = request();
    batch["workers"] = json!(vec![json!({}); 12]);
    call(&app, "swarm_spawn", &batch).await?;
    let state = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let rows = state["slots"].as_array().unwrap();
    assert_eq!(
        rows.iter()
            .map(|slot| slot["held_units"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [3, 3, 2, 2, 2]
    );
    assert_eq!(rows[0]["weight"], 5);
    assert_eq!(rows[0]["priority"], 0);
    Ok(())
}

#[tokio::test]
async fn new_reweighted_and_thawed_members_do_not_catch_up_on_missed_turns() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_dot(&app, "base", &[MODEL]).await?;
    for _ in 0..5 {
        serial(&app).await?;
    }
    add_dot(&app, "join", &[MODEL]).await?;
    configure(&app, "join", 2, 0).await?;
    assert_eq!(serial(&app).await?, "join");
    assert_eq!(stored_account(&app, "join")?["stride_pass"], 55_000);
    assert_eq!(serial(&app).await?, "base");
    configure(&app, "join", 1, 0).await?;
    assert_eq!(serial(&app).await?, "join");
    assert_eq!(stored_account(&app, "join")?["stride_pass"], 70_000);
    app.write(|tx| {
        let mut entry = tx.require("acct:join")?;
        crate::lifecycle::record_rate_limit(&mut entry, crate::now() + 60_000);
        tx.put("acct:join", &entry)
    })?;
    for _ in 0..4 {
        assert_eq!(serial(&app).await?, "base");
    }
    app.write(|tx| {
        let mut entry = tx.require("acct:join")?;
        entry["cooldown_until"] = json!(crate::now() - 1);
        tx.put("acct:join", &entry)
    })?;
    assert_eq!(serial(&app).await?, "join");
    assert_eq!(stored_account(&app, "join")?["stride_pass"], 110_000);
    assert_eq!(serial(&app).await?, "base");
    Ok(())
}

#[tokio::test]
async fn a_long_task_cannot_trigger_an_unbounded_catch_up_burst() -> Result<()> {
    let (_dir, app) = test_app()?;
    for slot in ["alpha", "beta"] {
        add_dot(&app, slot, &[MODEL]).await?;
    }
    let held = call(&app, "swarm_spawn", &request()).await?;
    assignment(&app, &held, "alpha", 1)?;
    for _ in 0..10 {
        assert_eq!(serial(&app).await?, "beta");
    }
    release(&app, &held).await?;
    for slot in ["alpha", "beta", "alpha", "beta"] {
        assert_eq!(serial(&app).await?, slot);
    }
    Ok(())
}

#[tokio::test]
async fn full_member_supplies_a_floor_without_receiving_an_extra_assignment() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_dot(&app, "base", &[MODEL]).await?;
    call(
        &app,
        "pool_manage",
        &json!({"action":"set_slot_caps","principal_id":"base","soft_cap":1,"hard_cap":1}),
    )
    .await?;
    for _ in 0..5 {
        assert_eq!(serial(&app).await?, "base");
    }
    let occupied = call(&app, "swarm_spawn", &request()).await?;
    add_dot(&app, "join", &[MODEL]).await?;
    assert_eq!(serial(&app).await?, "join");
    assert_eq!(stored_account(&app, "base")?["stride_pass"], 60_000);
    assert_eq!(stored_account(&app, "join")?["stride_pass"], 70_000);
    release(&app, &occupied).await?;
    assert_eq!(serial(&app).await?, "base");
    assert_eq!(serial(&app).await?, "join");
    Ok(())
}

#[tokio::test]
async fn other_models_neither_seed_nor_inherit_the_newcomer_floor() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_dot(&app, "base", &[MODEL]).await?;
    add_dot(&app, "other", &[RESTRICTED]).await?;
    for _ in 0..10 {
        assert_eq!(serial(&app).await?, "base");
    }
    assert!(stored_account(&app, "other")?["stride_pass"].is_null());
    add_dot(&app, "join", &[MODEL]).await?;
    let mut other = request();
    other["model"] = json!(RESTRICTED);
    let receipt = call(&app, "swarm_spawn", &other).await?;
    release(&app, &receipt).await?;
    assert_eq!(stored_account(&app, "other")?["stride_pass"], 10_000);
    assert!(stored_account(&app, "join")?["stride_pass"].is_null());
    assert_eq!(serial(&app).await?, "join");
    assert_eq!(stored_account(&app, "join")?["stride_pass"], 110_000);
    assert_eq!(serial(&app).await?, "base");
    Ok(())
}

#[tokio::test]
async fn priority_follows_soft_capacity_and_rollbacks_never_spend_passes() -> Result<()> {
    let (_dir, app) = test_app()?;
    for slot in ["normal", "preferred"] {
        add_dot(&app, slot, &[MODEL]).await?;
    }
    configure(&app, "normal", 100, 0).await?;
    configure(&app, "preferred", 1, -1).await?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_slot_caps","principal_id":"preferred","soft_cap":1
        }),
    )
    .await?;
    let mut invalid = request();
    invalid["workers"] = json!([{},{"attachments":[{}]}]);
    assert!(call(&app, "swarm_spawn", &invalid).await.is_err());
    for slot in ["normal", "preferred"] {
        assert!(stored_account(&app, slot)?["stride_pass"].is_null());
    }
    let mut args = request();
    args["workers"] = json!([{}, {}]);
    args["idempotency_key"] = json!("weighted-repeat");
    let batch = call(&app, "swarm_spawn", &args).await?;
    assignment(&app, &batch["tasks"][0], "preferred", 1)?;
    assignment(&app, &batch["tasks"][1], "normal", 2)?;
    assert_eq!(call(&app, "swarm_spawn", &args).await?, batch);
    assert_eq!(stored_account(&app, "normal")?["stride_pass"], 100);
    assert_eq!(stored_account(&app, "preferred")?["stride_pass"], 10000);
    Ok(())
}
