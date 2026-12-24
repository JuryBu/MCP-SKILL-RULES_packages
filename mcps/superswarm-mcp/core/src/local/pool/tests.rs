use super::{Pool, Runner};
use crate::{App, local::call, now, test_app, text};
use anyhow::{Result, ensure};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tower::ServiceExt;

const GEMINI_SLOT: &str = "gemini-primary";
const SMALL_SLOT: &str = "gemini-small";
const WINDOW_RUNNER: &str = "dispatch-window-test";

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

#[test]
fn gemini_queue_distinguishes_full_pages_from_runner_stops() {
    let full = json!({
        "avail_ram_mb": 3584, "admit_new_dispatch": false,
        "admit_reason": "max_browser_pages_reached", "max_browser_pages": 2,
        "counters": {"browser_active_pages": 2},
        "slots": [{"slot_id": GEMINI_SLOT, "state": "busy"}],
    });
    let mut runner = Runner {
        id: WINDOW_RUNNER.to_owned(),
        state: full.clone(),
        device: json!({"slots": [GEMINI_SLOT]}),
        online: true,
    };
    assert!(runner.ready(GEMINI_SLOT));
    for (field, value) in [
        ("admit_reason", json!("draining")),
        ("admit_reason", json!("avail_ram_below_threshold")),
        ("admit_reason", json!("future_reason")),
        ("admit_reason", json!("ok")),
        ("admit_new_dispatch", Value::Null),
        ("avail_ram_mb", json!(3583)),
        ("drain", json!(true)),
        (
            "slots",
            json!([{"slot_id": GEMINI_SLOT, "state": "reauth_paused"}]),
        ),
        (
            "slots",
            json!([{"slot_id": GEMINI_SLOT, "state": "cooldown"}]),
        ),
    ] {
        runner.state = full.clone();
        runner.state[field] = value;
        assert!(
            !runner.ready(GEMINI_SLOT),
            "{field}={}",
            runner.state[field]
        );
    }

    runner.state = full;
    runner.online = false;
    assert!(!runner.ready(GEMINI_SLOT));
    runner.online = true;
    runner.state["counters"]["browser_active_pages"] = json!(1);
    assert!(runner.ready(GEMINI_SLOT));
    runner.state.as_object_mut().unwrap().remove("admit_reason");
    assert!(!runner.ready(GEMINI_SLOT));
    runner.state["counters"]["browser_active_pages"] = json!(2);
    assert!(runner.ready(GEMINI_SLOT));
    runner.state["max_browser_pages"] = json!(0);
    assert!(!runner.ready(GEMINI_SLOT));
}

async fn window_runner_post(
    router: &Router,
    runner_token: &str,
    action: &str,
    arguments: Value,
) -> Result<Value> {
    let request = Request::post(format!("/runner/v1/{action}"))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {runner_token}"))
        .header("x-runner-id", WINDOW_RUNNER)
        .body(Body::from(serde_json::to_vec(&arguments)?))?;
    let response = router.clone().oneshot(request).await?;
    let status = response.status();
    let body = to_bytes(response.into_body(), 64 * 1024).await?;
    ensure!(
        status.is_success(),
        "执行器操作 {action} 返回 {status}: {}",
        String::from_utf8_lossy(&body)
    );
    Ok(serde_json::from_slice(&body)?)
}

#[tokio::test]
async fn a_gemini_alias_does_not_fall_through_to_a_wildcard_dot_slot() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["model_aliases"] = json!({"gemini_web":{"quick":"4_carbon"}});
    add_account(&app, GEMINI_SLOT, Some(1)).await?;
    runner_state(&app, WINDOW_RUNNER, "training", &[GEMINI_SLOT], 5000, 0)?;
    app.write(|tx| {
        let key = format!("runner:{WINDOW_RUNNER}");
        let mut state = tx.require(&key)?;
        state["gemini_chat_effort"] = json!(true);
        tx.put(&key, &state)?;
        let slot_key = format!("acct:{GEMINI_SLOT}");
        let mut account = tx.require(&slot_key)?;
        account["models"] = json!(["4_carbon", "neon", "helium"]);
        tx.put(&slot_key, &account)?;
        tx.put(
            "acct:wildcard",
            &json!({
                "provider":"dot","principal_id":"wildcard","queue":"wildcard",
                "enabled":true,"scopes":["work"],"soft_cap":1,"hard_cap":1
            }),
        )
    })?;
    let state = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(
        state["providers"]["gemini_web"]["models"],
        json!(["carbon", "helium", "neon"])
    );
    let args = json!({"provider":"auto","model":"quick","effort":"high","prompt":"检查"});
    error_code(
        call(&app, "swarm_spawn", &args).await,
        "EFFORT_UNSUPPORTED_FOR_PROVIDER",
    );
    assert!(app.read(|tx| tx.scan("task:"))?.is_empty());
    Arc::make_mut(&mut app.config)["gemini_defaults"] = json!({"mode":"chat"});
    error_code(
        call(&app, "swarm_spawn", &json!({"provider":"auto","model":"quick","prompt":"检查","workers":[{}]})).await,
        "MODE_UNSUPPORTED_FOR_PROVIDER",
    );
    assert!(app.read(|tx| tx.scan("task:"))?.is_empty());
    Arc::make_mut(&mut app.config)["gemini_defaults"] = json!({"mode":"task"});
    let result = call(&app, "swarm_spawn", &json!({"provider":"auto","model":"quick","prompt":"检查","workers":[{}]})).await?;
    assert_eq!(result["tasks"][0]["provider"], "gemini_web");
    Ok(())
}

#[tokio::test]
async fn gemini_admission_requires_allowlist_and_registered_capabilities() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_account(&app, GEMINI_SLOT, Some(1)).await?;
    runner_state(&app, WINDOW_RUNNER, "training", &[GEMINI_SLOT], 4096, 0)?;
    let account_key = format!("acct:{GEMINI_SLOT}");
    let runner_key = format!("runner:{WINDOW_RUNNER}");
    let set_capabilities = |models: bool, effort: bool| {
        app.write(|tx| {
            let mut runner = tx.require(&runner_key)?;
            runner["gemini_v2_models"] = json!(models);
            runner["gemini_chat_effort"] = json!(effort);
            tx.put(&runner_key, &runner)
        })
    };
    let helium = json!({"provider": "gemini_web", "model": "helium", "mode": "task",
        "prompt": "返回测试结果"});
    let explicit_chat = json!({"provider": "gemini_web", "model": "carbon", "mode": "chat",
        "effort": "medium", "prompt": "返回测试结果"});
    let helium_candidate = [("gemini_web", "helium".to_owned())];
    let carbon_candidate = [("gemini_web", "carbon".to_owned())];

    set_capabilities(true, true)?;
    let legacy_models = json!(["4_hydrogen", "4_neon", "4_carbon"]);
    for models in [Some(&legacy_models), None] {
        app.write(|tx| {
            let mut account = tx.require(&account_key)?;
            if let Some(models) = models {
                account["models"] = models.clone();
            } else {
                account.as_object_mut().unwrap().remove("models");
            }
            tx.put(&account_key, &account)
        })?;
        let status = call(&app, "pool_status", &json!({})).await?;
        assert_eq!(
            status["providers"]["gemini_web"]["models"],
            json!(["carbon", "neon"])
        );
        error_code(
            call(&app, "swarm_spawn", &helium).await,
            "MODEL_UNAVAILABLE",
        );
        let saved = app.read(|tx| tx.require(&account_key))?;
        assert_eq!(saved.get("models"), models);
    }

    call(
        &app,
        "pool_manage",
        &json!({"action": "set_account_models", "principal_id": GEMINI_SLOT,
            "models": ["helium", "neon", "carbon"]}),
    )
    .await?;
    set_capabilities(false, false)?;
    let legacy_runner = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(
        legacy_runner["runners"][0]["capabilities"],
        json!({
            "gemini_v2_models":false, "gemini_chat_effort":false,"gemini_speed_v2":false,
            "gemini_short_turn_verify":false,"gemini_natural_prompt_v3":false,
            "gemini_task_speed_v1":false
        })
    );
    app.read(|tx| {
        let pool = Pool::load(&app, tx)?;
        assert_eq!(pool.fitting_slots(&helium_candidate, 1, None), 0);
        assert_eq!(pool.fitting_slots(&carbon_candidate, 1, Some("medium")), 0);
        assert_eq!(pool.fitting_slots(&carbon_candidate, 1, None), 1);
        Ok(())
    })?;
    error_code(
        call(&app, "swarm_spawn", &helium).await,
        "RUNNER_CAPABILITY_MISSING",
    );
    error_code(
        call(&app, "swarm_spawn", &explicit_chat).await,
        "MODE_UNSUPPORTED_FOR_PROVIDER",
    );
    assert!(app.read(|tx| tx.scan("task:"))?.is_empty());

    set_capabilities(true, true)?;
    app.read(|tx| {
        let pool = Pool::load(&app, tx)?;
        assert_eq!(pool.fitting_slots(&helium_candidate, 1, None), 1);
        assert_eq!(pool.fitting_slots(&carbon_candidate, 1, Some("medium")), 1);
        Ok(())
    })?;
    let mut invalid_helium = helium.clone();
    invalid_helium["model"] = json!("4_helium");
    error_code(
        call(&app, "swarm_spawn", &invalid_helium).await,
        "MODEL_UNAVAILABLE",
    );
    let receipt = call(&app, "swarm_spawn", &helium).await?;
    let id = text(&receipt, "task_id")?;
    let saved = app.read(|tx| tx.require(&format!("task:{id}")))?;
    assert_eq!(saved["slot_id"], GEMINI_SLOT);
    assert_eq!(saved["model"], "helium");
    assert_eq!(saved["requested_runtime"]["model"], "helium");
    assert_eq!(saved["assigned_seq"], 1);
    let status = call(&app, "pool_status", &json!({})).await?;
    set_capabilities(false, false)?;
    error_code(
        call(&app, "swarm_spawn", &explicit_chat).await,
        "MODE_UNSUPPORTED_FOR_PROVIDER",
    );
    set_capabilities(true, true)?;
    assert_eq!(
        status["runners"][0]["capabilities"],
        json!({
            "gemini_v2_models":true, "gemini_chat_effort":true,"gemini_speed_v2":false,
            "gemini_short_turn_verify":false,"gemini_natural_prompt_v3":false,
            "gemini_task_speed_v1":false
        })
    );
    error_code(
        call(&app, "swarm_spawn", &helium).await,
        "NO_FREE_SLOTS",
    );
    let provider = &status["providers"]["gemini_web"];
    assert_eq!(provider["models"], json!(["carbon", "helium", "neon"]));
    assert_eq!(provider["modes"], json!(["task"]));
    assert_eq!(provider["efforts"], json!([]));
    assert_eq!(
        provider["mode_efforts"],
        json!({"task": []})
    );
    let account = app.read(|tx| tx.require(&account_key))?;
    assert_eq!(account["scopes"], json!(["work"]));
    assert_eq!(account["soft_cap"], 1);
    assert_eq!(account["hard_cap"], 1);
    Ok(())
}

#[tokio::test]
async fn gemini_full_window_queues_batches_without_relaxing_pull_limit() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    add_account(&app, GEMINI_SLOT, Some(5)).await?;
    let pairing = call(
        &app,
        "pool_manage",
        &json!({"action": "pair_runner", "runner_id": WINDOW_RUNNER,
            "machine_role": "training", "slots": [GEMINI_SLOT]}),
    )
    .await?;
    let runner_token = text(&pairing, "runner_token")?;
    let router = crate::runner::router().with_state(app.clone());
    let registered = window_runner_post(
        &router,
        runner_token,
        "register",
        json!({"runner_id": WINDOW_RUNNER, "machine_role": "training",
            "boot_instance_id": "window-test-boot", "protocol_version": "0.2",
            "max_browser_pages": 2, "slots": [{"slot_id": GEMINI_SLOT, "provider": "gemini_web",
                "state": "ready", "cdp_port": 19230}]}),
    )
    .await?;
    let session_gen = registered["session_gen"].as_u64().expect("应有会话代次");
    let heartbeat = |sequence, admitting, pages| {
        json!({
            "session_gen": session_gen, "heartbeat_seq": sequence,
            "avail_ram_mb": 4096, "mem_load_pct": 55, "admit_new_dispatch": admitting,
            "counters": {"browser_active_pages": pages},
            "slots": [{"slot_id": GEMINI_SLOT, "state": "ready"}], "active_leases": [],
        })
    };
    let pull = |request_id: &str| json!({"session_gen": session_gen, "request_id": request_id, "wait_ms": 0});
    let runner_key = format!("runner:{WINDOW_RUNNER}");

    let mut ready = heartbeat(1, true, 0);
    ready["admit_reason"] = json!("ok");
    window_runner_post(&router, runner_token, "heartbeat", ready).await?;
    call(&app, "swarm_spawn", &batch_request(2)).await?;

    let mut full = heartbeat(2, false, 2);
    full["admit_reason"] = json!("max_browser_pages_reached");
    window_runner_post(&router, runner_token, "heartbeat", full).await?;
    let stored = app.read(|tx| tx.require(&runner_key))?;
    assert_eq!(stored["admit_reason"], "max_browser_pages_reached");
    call(&app, "swarm_spawn", &batch_request(2)).await?;
    let status = call(&app, "pool_status", &json!({})).await?;
    let gemini = &status["providers"]["gemini_web"];
    assert_eq!(gemini["waiting_queue"], 4);
    assert_eq!(gemini["soft_free"], 1);
    assert_eq!(gemini["hard_free"], 1);
    assert_eq!(
        window_runner_post(&router, runner_token, "pull_lease", pull("full-admission")).await?,
        json!({"lease": null})
    );

    let mut unknown = heartbeat(3, true, 1);
    unknown["admit_reason"] = json!("future_reason");
    window_runner_post(&router, runner_token, "heartbeat", unknown).await?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );
    assert_eq!(
        window_runner_post(&router, runner_token, "pull_lease", pull("unknown-reason")).await?,
        json!({"lease": null})
    );

    window_runner_post(&router, runner_token, "heartbeat", heartbeat(4, false, 2)).await?;
    let legacy = app.read(|tx| tx.require(&runner_key))?;
    assert!(legacy.get("admit_reason").is_none());
    call(&app, "swarm_spawn", &gemini_request()).await?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "NO_FREE_SLOTS",
    );

    window_runner_post(&router, runner_token, "heartbeat", heartbeat(5, true, 2)).await?;
    let admitted = app.read(|tx| tx.require(&runner_key))?;
    assert_eq!(admitted["admit_new_dispatch"], true);
    assert_eq!(
        window_runner_post(&router, runner_token, "pull_lease", pull("full-counter")).await?,
        json!({"lease": null})
    );
    window_runner_post(&router, runner_token, "heartbeat", heartbeat(6, true, 1)).await?;
    let response =
        window_runner_post(&router, runner_token, "pull_lease", pull("page-released")).await?;
    let task_id = text(&response["lease"], "task_id")?;
    let leased = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
    assert_eq!(leased["internal_phase"], "lease_reserved");
    assert_eq!(leased["model"], "carbon");
    assert_eq!(response["lease"]["model"], "4_carbon");
    assert!(response["lease"].get("effort").is_none());
    Ok(())
}

#[tokio::test]
async fn gemini_send_pending_blocks_only_its_slot_until_reconciled() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    add_account(&app, GEMINI_SLOT, Some(5)).await?;
    add_account(&app, SMALL_SLOT, Some(3)).await?;
    runner_state(
        &app,
        WINDOW_RUNNER,
        "training",
        &[GEMINI_SLOT, SMALL_SLOT],
        4096,
        0,
    )?;
    let original = call(&app, "swarm_spawn", &batch_request(4)).await?;
    let pending_id = text(&original["tasks"][0], "task_id")?;
    let queued_id = text(&original["tasks"][2], "task_id")?;
    let pending_key = format!("task:{pending_id}");
    let queued_key = format!("task:{queued_id}");
    runner_state(
        &app,
        WINDOW_RUNNER,
        "training",
        &[GEMINI_SLOT, SMALL_SLOT],
        4096,
        1,
    )?;
    app.write(|tx| {
        let mut pending = tx.require(&pending_key)?;
        assert_eq!(pending["slot_id"], GEMINI_SLOT);
        pending["internal_phase"] = json!("unknown_needs_reconcile");
        tx.save_task(&pending)?;
        let runner_key = format!("runner:{WINDOW_RUNNER}");
        let mut runner = tx.require(&runner_key)?;
        runner["admit_new_dispatch"] = json!(false);
        runner["admit_reason"] = json!("max_browser_pages_reached");
        tx.put(&runner_key, &runner)
    })?;
    let queued = app.read(|tx| tx.require(&queued_key))?;
    assert_eq!(queued["slot_id"], GEMINI_SLOT);
    assert_eq!(queued["internal_phase"], "queued");

    let candidates = [("gemini_web", "carbon".to_owned())];
    app.read(|tx| {
        assert_eq!(Pool::load(&app, tx)?.fitting_slots(&candidates, 1, None), 1);
        Ok(())
    })?;
    let status = call(&app, "pool_status", &json!({"include_slots": true})).await?;
    let provider = &status["providers"]["gemini_web"];
    assert_eq!(provider["unknown_needs_reconcile"], 1);
    assert_eq!(provider["waiting_queue"], 3);
    assert_eq!(provider["soft_free"], 1);
    assert_eq!(provider["hard_free"], 1);
    let slots = status["slots"].as_array().expect("应有槽位明细");
    let blocked = slots
        .iter()
        .find(|slot| slot["principal_id"] == GEMINI_SLOT)
        .expect("应有待核槽位");
    assert_eq!(blocked["held_units"], 2);
    assert_eq!(blocked["soft_free"], 0);
    assert_eq!(blocked["hard_free"], 0);

    let next = call(&app, "swarm_spawn", &gemini_request()).await?;
    let next_key = format!("task:{}", text(&next, "task_id")?);
    let next_task = app.read(|tx| tx.require(&next_key))?;
    assert_eq!(next_task["slot_id"], SMALL_SLOT);
    assert_eq!(next_task["internal_phase"], "queued");

    let before_rejected = app.read(|tx| tx.active_tasks())?;
    error_code(
        call(&app, "swarm_spawn", &gemini_request()).await,
        "UNKNOWN_NEEDS_RECONCILE",
    );
    assert_eq!(app.read(|tx| tx.active_tasks())?, before_rejected);
    app.read(|tx| {
        assert_eq!(Pool::load(&app, tx)?.fitting_slots(&candidates, 1, None), 0);
        Ok(())
    })?;
    let full = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(full["providers"]["gemini_web"]["soft_free"], 0);
    assert_eq!(full["providers"]["gemini_web"]["hard_free"], 0);
    let closed = call(
        &app,
        "swarm_release",
        &json!({"task_ids": [pending_id], "force_reconcile": true}),
    )
    .await?;
    assert_eq!(closed["tasks"][0]["released"], true);
    let open = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(
        open["providers"]["gemini_web"]["unknown_needs_reconcile"],
        0
    );
    assert_eq!(open["providers"]["gemini_web"]["hard_free"], 4);
    let resumed = call(&app, "swarm_spawn", &gemini_request()).await?;
    let resumed_key = format!("task:{}", text(&resumed, "task_id")?);
    assert_eq!(
        app.read(|tx| tx.require(&resumed_key))?["slot_id"],
        GEMINI_SLOT
    );
    assert_eq!(app.read(|tx| tx.require(&queued_key))?, queued);
    Ok(())
}

#[tokio::test]
async fn dot_send_pending_keeps_unit_accounting_without_blocking_the_slot() -> Result<()> {
    let (_directory, app) = test_app()?;
    call(
        &app,
        "pool_manage",
        &json!({"action":"add_account", "provider":"dot", "principal_id":"dot-pending",
            "queue":"test-dot", "scopes":["work"], "models":["fixture-dot"],
            "soft_cap":3, "hard_cap":3}),
    )
    .await?;
    let request =
        json!({"provider":"dot","model":"fixture-dot","prompt":"测试", "subagent_count":2});
    let original = call(&app, "swarm_spawn", &request).await?;
    let key = format!("task:{}", text(&original, "task_id")?);
    app.write(|tx| {
        let mut task = tx.require(&key)?;
        task["internal_phase"] = json!("unknown_needs_reconcile");
        tx.save_task(&task)
    })?;
    let status = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(status["providers"]["dot"]["unknown_needs_reconcile"], 1);
    assert_eq!(status["providers"]["dot"]["held_units"], 2);
    assert_eq!(status["providers"]["dot"]["hard_free"], 1);
    let candidates = [("dot", "fixture-dot".to_owned())];
    app.read(|tx| {
        assert_eq!(Pool::load(&app, tx)?.fitting_slots(&candidates, 1, None), 1);
        Ok(())
    })?;
    error_code(call(&app, "swarm_spawn", &request).await, "NO_FREE_SLOTS");
    let mut one_unit = request;
    one_unit["subagent_count"] = json!(1);
    let admitted = call(&app, "swarm_spawn", &one_unit).await?;
    assert!(admitted["task_id"].is_string());
    Ok(())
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
async fn probes_consume_seats_without_inflating_the_business_queue() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_account(&app, GEMINI_SLOT, None).await?;
    runner_state(&app, "training-test", "training", &[GEMINI_SLOT], 6144, 0)?;
    call(&app,"pool_manage",&json!({"action":"add_account","principal_id":"sample-dot","provider":"dot",
        "queue":"dot-queue","models":["GPT-6.3 Astra"],"scopes":["read","work"],"soft_cap":1,"hard_cap":1})).await?;
    app.write(|tx| {
        tx.put(
            "speed:pending",
            &json!({"purpose":"speed_sample","slot_id":GEMINI_SLOT}),
        )?;
        tx.save_task(
            &json!({"purpose":"speed_sample","id":"sample-dot-job","slot_id":"sample-dot",
            "queue":"dot-queue","provider":"dot","internal_phase":"claimed_by_model",
            "created_at":now(),"revision":1,"lease_generation":1}),
        )
    })?;
    app.read(|tx| {
        let mut listed = 0;
        let pool = Pool::load_observing(&app, tx, |_| listed += 1)?;
        assert_eq!(listed, 0);
        let totals = super::counters(&pool);
        for name in ["dot", "gemini_web"] {
            let stats = &totals[name];
            assert_eq!(stats["held_units"], 1);
            for field in [
                "held_tasks",
                "queued",
                "waiting_queue",
                "lease_reserved",
                "claimed_by_model",
                "cloud_in_flight",
                "soft_free",
                "hard_free",
            ] {
                assert_eq!(stats[field], 0, "{name}.{field}");
            }
        }
        Ok(())
    })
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
                ("gemini_web", "carbon".to_owned()),
                ("dot", "fixture-dot".to_owned()),
            ],
            1,
            None,
        )
    })?;
    assert_eq!(fallback.0["principal_id"], "dot-fallback");

    let soft_only = json!({"action":"set_slot_caps", "principal_id":GEMINI_SLOT, "soft_cap":1});
    call(&app, "pool_manage", &soft_only).await?;
    let account = app.read(|tx| tx.require(&format!("acct:{GEMINI_SLOT}")))?;
    assert_eq!(account["hard_cap"], 15);
    assert_eq!(account["soft_cap"], 1);
    Ok(())
}
