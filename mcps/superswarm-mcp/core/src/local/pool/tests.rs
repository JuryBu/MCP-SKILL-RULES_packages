use super::Pool;
use crate::{App, local::call, now, test_app, text};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::Arc;

const GEMINI_SLOT: &str = "gemini-primary";
const SMALL_SLOT: &str = "gemini-small";

async fn add_account(app: &App, slot: &str, capacity: Option<u64>) -> Result<Value> {
    call(
        app,
        "pool_manage",
        &json!({"action":"add_account", "provider":"gemini_web", "principal_id":slot,
            "queue":"test-web", "scopes":["work"], "models":["4_carbon"],
            "soft_cap":capacity, "hard_cap":capacity}),
    )
    .await
}

fn runner_state(
    app: &App,
    runner_id: &str,
    role: &str,
    slots: &[&str],
    remaining_ram_mb: u64,
    browser_pages: u64,
) -> Result<()> {
    let slot_state = if browser_pages > 0 { "busy" } else { "ready" };
    let states: Vec<_> = slots
        .iter()
        .map(|slot| json!({"slot_id":slot, "state":slot_state}))
        .collect();
    app.write(|tx| {
        tx.put(
            &format!("device:{runner_id}"),
            &json!({"enabled":true,"machine_role":role,"slots":slots}),
        )?;
        tx.put(
            &format!("runner:{runner_id}"),
            &json!({"heartbeat_seq":1,"online_until":now()+60_000,
                "avail_ram_mb":remaining_ram_mb,"admit_new_dispatch":true,"slots":states,
                "max_browser_pages":1,"counters":{"browser_active_pages":browser_pages}}),
        )
    })
}

fn gemini_request() -> Value {
    json!({"provider":"gemini_web", "mode":"task", "model":"4_carbon", "prompt":"返回测试结果"})
}

fn batch_request(count: usize) -> Value {
    let mut request = gemini_request();
    request["workers"] = json!(vec![json!({}); count]);
    request
}

fn error_code(result: Result<Value>, expected: &str) {
    let error = result.expect_err("操作应返回业务错误");
    assert_eq!(error.to_string().split_whitespace().next(), Some(expected));
}

#[tokio::test]
async fn gemini_batch_spreads_uneven_accounts_and_rolls_back_over_capacity() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    add_account(&app, GEMINI_SLOT, Some(15)).await?;
    add_account(&app, SMALL_SLOT, Some(2)).await?;
    runner_state(
        &app,
        "training-test",
        "training",
        &[GEMINI_SLOT, SMALL_SLOT],
        4096,
        0,
    )?;

    let batch = call(&app, "swarm_spawn", &batch_request(16)).await?;
    let assigned_slots = app.read(|tx| {
        batch["tasks"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|receipt| {
                let task = tx.require(&format!("task:{}", text(receipt, "task_id")?))?;
                Ok(text(&task, "slot_id")?.to_owned())
            })
            .collect::<Result<Vec<_>>>()
    })?;
    assert_eq!(assigned_slots.len(), 16);
    assert!(assigned_slots.iter().take(4).map(String::as_str).eq([
        GEMINI_SLOT,
        SMALL_SLOT,
        GEMINI_SLOT,
        SMALL_SLOT
    ]));
    assert_eq!(
        assigned_slots
            .iter()
            .filter(|slot| slot.as_str() == GEMINI_SLOT)
            .count(),
        14
    );

    error_code(
        call(&app, "swarm_spawn", &batch_request(2)).await,
        "NO_FREE_SLOTS",
    );
    assert_eq!(app.read(|tx| Ok(tx.active_tasks()?.len()))?, 16);
    call(&app, "swarm_spawn", &gemini_request()).await?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );
    let status = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    assert_eq!(status["providers"]["gemini_web"]["waiting_queue"], 17);
    assert_eq!(status["slots"][0]["held_units"], 15);
    assert_eq!(status["slots"][1]["held_units"], 2);
    Ok(())
}

#[tokio::test]
async fn gemini_closed_pages_keep_cloud_seats_and_lowering_hard_cap_keeps_tasks() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    let created = add_account(&app, GEMINI_SLOT, None).await?;
    assert_eq!(created["account"]["soft_cap"], 1);
    assert_eq!(created["account"]["hard_cap"], 1);
    let mut caps = json!({"action":"set_slot_caps", "principal_id":GEMINI_SLOT, "hard_cap":16});
    error_code(call(&app, "pool_manage", &caps).await, "INVALID_ARGUMENT");
    caps["hard_cap"] = json!(4);
    caps["soft_cap"] = json!(4);
    call(&app, "pool_manage", &caps).await?;
    runner_state(&app, "training-test", "training", &[GEMINI_SLOT], 4096, 1)?;
    let batch = call(&app, "swarm_spawn", &batch_request(4)).await?;
    app.write(|tx| {
        for (receipt, phase) in batch["tasks"].as_array().into_iter().flatten().zip([
            "queued",
            "lease_reserved",
            "send_permitted_unclaimed",
            "claimed_by_model",
        ]) {
            let mut task = tx.require(&format!("task:{}", text(receipt, "task_id")?))?;
            task["internal_phase"] = json!(phase);
            if phase == "claimed_by_model" {
                task["message_seq"] = json!(1);
                task["steers"] = json!([{"message_seq":1,"op_id":"existing-follow-up",
                    "prompt":"保留已有续聊"}]);
            }
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let before = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let before = &before["providers"]["gemini_web"];
    assert_eq!(before["waiting_queue"], 1);
    assert_eq!(before["lease_reserved"], 1);
    assert_eq!(before["send_permitted_unclaimed"], 1);
    assert_eq!(before["claimed_by_model"], 1);
    assert_eq!(before["cloud_in_flight"], 2);
    assert_eq!(before["browser_active_pages"], 1);
    assert_eq!(before["held_units"], 4);

    runner_state(&app, "training-test", "training", &[GEMINI_SLOT], 4096, 0)?;
    let active_tasks = app.read(|tx| tx.active_tasks())?;
    caps["hard_cap"] = json!(2);
    caps["soft_cap"] = Value::Null;
    let lowered = call(&app, "pool_manage", &caps).await?;
    assert_eq!(lowered["hard_cap"], 2);
    assert_eq!(lowered["soft_cap"], 2);
    assert_eq!(app.read(|tx| tx.active_tasks())?, active_tasks);
    let after = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let mut expected = before.clone();
    expected["browser_active_pages"] = json!(0);
    assert_eq!(after["providers"]["gemini_web"], expected);
    assert_eq!(after["slots"][0]["hard_cap"], 2);
    assert_eq!(after["slots"][0]["hard_free"], 0);
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );

    caps["hard_cap"] = json!(0);
    let paused = call(&app, "pool_manage", &caps).await?;
    assert_eq!(paused["hard_cap"], 0);
    assert_eq!(app.read(|tx| tx.active_tasks())?, active_tasks);
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );
    caps["hard_cap"] = json!(2);
    caps["soft_cap"] = json!(2);
    call(&app, "pool_manage", &caps).await?;

    app.write(|tx| {
        for receipt in batch["tasks"].as_array().into_iter().flatten().take(3) {
            let mut task = tx.require(&format!("task:{}", text(receipt, "task_id")?))?;
            task["internal_phase"] = json!("failed");
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let released = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(released["providers"]["gemini_web"]["claimed_by_model"], 1);
    assert_eq!(released["providers"]["gemini_web"]["held_units"], 1);
    assert_eq!(released["providers"]["gemini_web"]["hard_free"], 1);
    call(&app, "swarm_spawn", &gemini_request()).await?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );
    Ok(())
}

#[tokio::test]
async fn gemini_without_verified_early_close_keeps_single_seat_and_safe_runner_fallback()
-> Result<()> {
    let (_directory, mut app) = test_app()?;
    error_code(
        add_account(&app, GEMINI_SLOT, Some(2)).await,
        "INVALID_ARGUMENT",
    );
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    add_account(&app, GEMINI_SLOT, Some(15)).await?;
    Arc::make_mut(&mut app.config)["runner"] = json!({"early_close_verified":false});

    let status = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    assert_eq!(status["slots"][0]["soft_cap"], 1);
    assert_eq!(status["slots"][0]["hard_cap"], 1);
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "RUNNER_OFFLINE",
    );
    runner_state(&app, "training-test", "training", &[GEMINI_SLOT], 2048, 0)?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );
    runner_state(
        &app,
        "fallback-test",
        "dev_fallback",
        &[GEMINI_SLOT],
        4096,
        0,
    )?;
    call(&app, "swarm_spawn", &gemini_request()).await?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );

    call(
        &app,
        "pool_manage",
        &json!({"action":"add_account", "provider":"dot", "principal_id":"dot-fallback",
            "queue":"test-dot", "scopes":["work"], "models":["fixture-dot"]}),
    )
    .await?;
    let fallback = app.read(|tx| {
        Pool::load(&app, tx)?.choose(
            &[
                ("gemini_web", "4_carbon".to_owned()),
                ("dot", "fixture-dot".to_owned()),
            ],
            1,
        )
    })?;
    assert_eq!(fallback["principal_id"], "dot-fallback");

    let soft_only = json!({"action":"set_slot_caps", "principal_id":GEMINI_SLOT, "soft_cap":1});
    call(&app, "pool_manage", &soft_only).await?;
    let account = app.read(|tx| tx.require(&format!("acct:{GEMINI_SLOT}")))?;
    assert_eq!(account["hard_cap"], 15);
    assert_eq!(account["soft_cap"], 1);
    Ok(())
}
