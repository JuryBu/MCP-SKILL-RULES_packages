use super::*;

async fn add_budgeted_dot(
    app: &App,
    slot: &str,
    weight: u64,
    soft: u64,
    hard: u64,
    budget_hours: f64,
) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account",
            "principal_id": slot,
            "queue": slot,
            "provider": "dot",
            "scopes": ["work", "subscribe"],
            "models": [MODEL],
            "weight": weight,
            "soft_cap": soft,
            "hard_cap": hard,
            "daily_budget_hours": budget_hours,
        }),
    )
    .await?;
    Ok(())
}

fn seed_usage(app: &App, slot: &str, completed_at: u64, claimed_ms: u64) -> Result<()> {
    app.write(|tx| {
        let salt = match tx.get("notice-meta:usage-salt")? {
            Some(existing) => existing.as_str().unwrap_or_default().to_owned(),
            None => {
                let fresh = "budget-test-salt".to_owned();
                tx.put("notice-meta:usage-salt", &json!(fresh))?;
                fresh
            }
        };
        let digest = crate::sha(format!("superswarm-usage-v1:{salt}:dot:{slot}"));
        let id = crate::uid("u_");
        tx.put(
            &format!("usage:{id}"),
            &json!({
                "event_id": format!("ev:{id}"),
                "task_id": format!("task_{id}"),
                "provider": "dot",
                "slot_id": digest,
                "status": "completed",
                "completed_at": completed_at,
                "claimed_duration_ms": claimed_ms,
                "active_agent_seconds": claimed_ms as f64 / 1000.0,
            }),
        )
    })
}

#[tokio::test]
async fn budgeted_pool_feeds_pro200_before_small_accounts_and_brakes_near_cap() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_budgeted_dot(&app, "p200_a", 5, 3, 6, 28.0).await?;
    add_budgeted_dot(&app, "p200_b", 5, 3, 6, 28.0).await?;
    add_budgeted_dot(&app, "p100", 3, 2, 4, 13.5).await?;
    add_budgeted_dot(&app, "team_a", 1, 2, 6, 11.8).await?;
    add_budgeted_dot(&app, "team_b", 1, 2, 6, 10.0).await?;

    // 1. 全池满血并发派 8 单：前 6 单应全进两台 Pro200 吃满 soft=3+3，7~8 单进 Pro100，小号 0 扰动
    let mut batch = request();
    batch["workers"] = json!(vec![json!({}); 8]);
    let spawned = call(&app, "swarm_spawn", &batch).await?;
    let mut held = std::collections::BTreeMap::<String, usize>::new();
    for item in spawned["tasks"].as_array().unwrap() {
        let task_id = text(item, "task_id")?;
        let task = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
        *held.entry(text(&task, "slot_id")?.to_owned()).or_default() += 1;
    }
    assert_eq!(held.get("p200_a").copied().unwrap_or(0), 3);
    assert_eq!(held.get("p200_b").copied().unwrap_or(0), 3);
    assert_eq!(held.get("p100").copied().unwrap_or(0), 2);
    assert_eq!(held.get("team_a").copied().unwrap_or(0), 0);
    assert_eq!(held.get("team_b").copied().unwrap_or(0), 0);

    // 释放所有单，模拟真实消耗：p200_a 消耗 25h (剩 10.7% -> soft_brake), p200_b 消耗 27.5h (剩 1.8% -> critical),
    // team_a 消耗 11.5h (剩 2.5% -> critical), p100 消耗 12h (剩 11.1% -> soft_brake), team_b 满血 (0h -> healthy)
    for item in spawned["tasks"].as_array().unwrap() {
        release(&app, item).await?;
    }
    let stamp = crate::now();
    seed_usage(&app, "p200_a", stamp - 3_600_000, 25 * 3_600_000)?;
    seed_usage(
        &app,
        "p200_b",
        stamp - 3_600_000,
        27 * 3_600_000 + 1_800_000,
    )?;
    seed_usage(&app, "p100", stamp - 3_600_000, 12 * 3_600_000)?;
    seed_usage(
        &app,
        "team_a",
        stamp - 3_600_000,
        11 * 3_600_000 + 1_800_000,
    )?;
    // 超过 24h 的旧账单（25h 前）绝不应扣减 team_b 血条
    seed_usage(&app, "team_b", stamp - 25 * 3_600_000, 9 * 3_600_000)?;

    // 下一单必须自动反超分给唯一 Band 0 健康的 team_b
    let next = call(&app, "swarm_spawn", &request()).await?;
    let next_task = app.read(|tx| tx.require(&format!("task:{}", text(&next, "task_id")?)))?;
    assert_eq!(text(&next_task, "slot_id")?, "team_b");
    release(&app, &next).await?;

    // 验证 list_accounts 完整返回血条状态与档位
    let accounts = call(&app, "pool_manage", &json!({"action": "list_accounts"})).await?;
    let find = |id: &str| {
        accounts["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["principal_id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(find("p200_a")["budget"]["band"], "soft_brake");
    assert_eq!(find("p200_b")["budget"]["band"], "critical");
    assert_eq!(find("team_a")["budget"]["band"], "critical");
    assert_eq!(find("team_b")["budget"]["band"], "healthy");
    assert_eq!(find("team_b")["budget"]["used_h"], 0.0);
    Ok(())
}

#[tokio::test]
async fn healthy_overflow_beats_empty_critical_slot_preventing_p0_inversion() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_budgeted_dot(&app, "healthy_pro", 5, 1, 3, 28.0).await?;
    add_budgeted_dot(&app, "exhausted_team", 1, 2, 6, 10.0).await?;

    let stamp = crate::now();
    // exhausted_team 已耗尽 10h（0% 血，critical），但当前空闲（used=0 <= soft=2）
    seed_usage(&app, "exhausted_team", stamp - 3_600_000, 10 * 3_600_000)?;

    // 连续派 2 单：第 1 单进 healthy_pro 填满 soft=1；第 2 单虽超 healthy_pro 的 soft=1，
    // 但仍在其 hard=3 内，必须继续由 healthy_pro 接单，绝不反选 0% 血的 exhausted_team！
    let mut batch = request();
    batch["workers"] = json!(vec![json!({}); 2]);
    let spawned = call(&app, "swarm_spawn", &batch).await?;
    for item in spawned["tasks"].as_array().unwrap() {
        let task = app.read(|tx| tx.require(&format!("task:{}", text(item, "task_id")?)))?;
        assert_eq!(text(&task, "slot_id")?, "healthy_pro");
    }
    Ok(())
}

#[tokio::test]
async fn healthy_overflow_keeps_priority_across_budget_cohorts() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_budgeted_dot(&app, "budget_first", 1, 1, 3, 10.0).await?;
    add_dot(&app, "legacy_later", &[MODEL]).await?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_slot_caps","principal_id":"legacy_later",
            "priority":1,"soft_cap":1,"hard_cap":3,
        }),
    )
    .await?;
    let mut batch = request();
    batch["workers"] = json!([{}, {}, {}]);
    let spawned = call(&app, "swarm_spawn", &batch).await?;
    let tasks = spawned["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 3);
    for (item, slot) in tasks
        .iter()
        .zip(["budget_first", "legacy_later", "budget_first"])
    {
        let task_id = text(item, "task_id")?;
        let task = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
        assert_eq!(text(&task, "slot_id")?, slot);
    }
    Ok(())
}

#[tokio::test]
async fn mixed_budget_priorities_rank_healthy_overflow_after_brake() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_dot(&app, "legacy_preferred", &[MODEL]).await?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action": "set_slot_caps",
            "principal_id": "legacy_preferred",
            "priority": -1,
            "soft_cap": 1,
            "hard_cap": 3,
        }),
    )
    .await?;
    add_budgeted_dot(&app, "budget_brake", 1, 1, 3, 10.0).await?;
    add_budgeted_dot(&app, "budget_critical", 1, 1, 3, 10.0).await?;

    let completed_at = crate::now() - 3_600_000;
    seed_usage(&app, "budget_brake", completed_at, 9 * 3_600_000)?;
    seed_usage(&app, "budget_critical", completed_at, 10 * 3_600_000)?;

    let mut batch = request();
    batch["workers"] = json!([{}, {}, {}]);
    let spawned = call(&app, "swarm_spawn", &batch).await?;
    let tasks = spawned["tasks"].as_array().unwrap();
    let expected_slots = ["legacy_preferred", "budget_brake", "legacy_preferred"];
    assert_eq!(tasks.len(), expected_slots.len());
    for (index, (item, expected_slot)) in tasks.iter().zip(expected_slots).enumerate() {
        let task_id = text(item, "task_id")?;
        let task = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
        assert_eq!(
            text(&task, "slot_id")?,
            expected_slot,
            "worker {}",
            index + 1
        );
    }
    Ok(())
}

#[tokio::test]
async fn inflight_claimed_duration_brakes_active_account_and_reopen_rebuilds_quarters() -> Result<()>
{
    let (dir, app) = test_app()?;
    add_budgeted_dot(&app, "busy_team", 1, 2, 6, 10.0).await?;
    add_budgeted_dot(&app, "fresh_team", 1, 2, 6, 10.0).await?;

    let stamp = crate::now();
    // 放入 1 笔正在运行且已跑 9.6 小时（剩 4% -> critical）的在飞任务
    app.write(|tx| {
        tx.put("active:task_inflight_1", &json!(1))?;
        tx.put(
            "task:task_inflight_1",
            &json!({
                "id": "task_inflight_1",
                "task_id": "task_inflight_1",
                "provider": "dot",
                "slot_id": "busy_team",
                "queue": "busy_team",
                "internal_phase": "claimed_by_model",
                "status": "running",
                "subagent_count": 1,
                "claimed_at": stamp - (9 * 3_600_000 + 36 * 60_000),
            }),
        )
    })?;
    let next = call(&app, "swarm_spawn", &request()).await?;
    let next_task = app.read(|tx| tx.require(&format!("task:{}", text(&next, "task_id")?)))?;
    assert_eq!(text(&next_task, "slot_id")?, "fresh_team");
    release(&app, &next).await?;

    // 验证重启重建 15 分钟账号桶无损一致
    seed_usage(&app, "fresh_team", stamp - 1_800_000, 9 * 3_600_000)?;
    let config = (*app.config).clone();
    drop(app);
    let reopened = App::open(dir.path(), config)?;
    let accounts = call(
        &reopened,
        "pool_manage",
        &json!({"action": "list_accounts"}),
    )
    .await?;
    let fresh = accounts["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["principal_id"] == "fresh_team")
        .unwrap();
    assert_eq!(fresh["budget"]["band"], "soft_brake");
    assert_eq!(fresh["budget"]["used_h"], 9.0);
    Ok(())
}

#[tokio::test]
async fn set_slot_caps_validates_and_clears_daily_budget_hours() -> Result<()> {
    let (_dir, app) = test_app()?;
    add_dot(&app, "dot_x", &[MODEL]).await?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action": "add_account",
            "principal_id": "gem_x",
            "queue": "gem_x",
            "provider": "gemini_web",
            "scopes": ["work"],
            "models": ["carbon"],
        }),
    )
    .await?;

    // 正常设置与清除
    let set_res = call(
        &app,
        "pool_manage",
        &json!({"action": "set_slot_caps", "principal_id": "dot_x", "daily_budget_hours": 28.5}),
    )
    .await?;
    assert_eq!(set_res["daily_budget_hours"], 28.5);
    let clr_res = call(
        &app,
        "pool_manage",
        &json!({"action": "set_slot_caps", "principal_id": "dot_x", "daily_budget_hours": 0}),
    )
    .await?;
    assert!(clr_res["daily_budget_hours"].is_null());

    // 非法值与非 dot 账号拒收
    for bad in [json!(-1), json!(0.5), json!(169), json!("28")] {
        assert!(
            call(
                &app,
                "pool_manage",
                &json!({"action": "set_slot_caps", "principal_id": "dot_x", "daily_budget_hours": bad}),
            )
            .await
            .is_err()
        );
    }
    assert!(
        call(
            &app,
            "pool_manage",
            &json!({"action": "set_slot_caps", "principal_id": "gem_x", "daily_budget_hours": 28}),
        )
        .await
        .is_err()
    );
    Ok(())
}
