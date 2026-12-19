use crate::{App, local::call, now, test_app};
use anyhow::{Context, Result};
use serde_json::{Value, json};

async fn add_dot(app: &App, slot: &str) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": slot, "provider": "dot",
            "queue": "test-queue", "scopes": ["work"],
        }),
    )
    .await?;
    Ok(())
}

async fn add_reroute_account(app: &App, provider: &str, slot: &str, hard_cap: u64) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": slot, "provider": provider,
            "queue": format!("{slot}-work"), "scopes": ["work", "subscribe"],
            "soft_cap": hard_cap, "hard_cap": hard_cap,
        }),
    )
    .await?;
    Ok(())
}

fn initial_reroute_task(id: &str, slot: &str, provider: &str) -> Value {
    let (model, mode) = if provider == "gemini_web" {
        ("4_carbon", Some("task"))
    } else {
        ("astra", None)
    };
    json!({
        "id": id, "slot_id": slot, "queue": format!("{slot}-work"),
        "provider": provider, "model": model, "mode": mode, "internal_phase": "queued",
        "lease_generation": 0, "message_seq": 0, "subagent_count": 1,
        "revision": 1, "created_at": now(),
    })
}

#[tokio::test]
async fn dot_cooldown_keeps_deadlines_and_enqueues_target_bell_with_weighted_capacity() -> Result<()>
{
    let (_directory, app) = test_app()?;
    add_reroute_account(&app, "dot", "source", 10).await?;
    add_reroute_account(&app, "dot", "target", 2).await?;
    let mut first = initial_reroute_task("first", "source", "dot");
    first["subagent_count"] = json!(2);
    first["inbox_manifest"] = json!([{"rel_path": "input.txt"}]);
    let claim_deadline = crate::lifecycle::claim_deadline(&app, &first);
    app.write(|tx| {
        tx.put("event_route:target:task.available:sub_target", &Value::Null)?;
        tx.put(
            "subscription:sub_target",
            &json!({
                "id": "sub_target", "tenant": "default", "principal_id": "target",
                "provider": "dot", "queue": "target-work", "kind": "task.available",
                "url": "https://gateway.example.com/events", "generation": "fixture",
                "active": true, "expires_at": u64::MAX, "verified_at": now(), "sealed_key": "",
                "previous_key": null,
            }),
        )?;
        tx.save_task(&first)?;
        let mut sample = initial_reroute_task("sample", "source", "dot");
        sample["purpose"] = json!("speed_sample");
        tx.save_task(&sample)?;
        let mut retry = initial_reroute_task("retry", "source", "dot");
        retry["lease_generation"] = json!(1);
        tx.save_task(&retry)?;
        let mut expired = initial_reroute_task("expired", "source", "dot");
        expired["created_at"] = json!(now() - 910_000);
        tx.save_task(&expired)?;
        tx.save_task(&initial_reroute_task("no_capacity", "source", "dot"))
    })?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_account_state", "principal_id":"source", "state":"cooldown",
            "cooldown_seconds":60,
        }),
    )
    .await?;
    app.read(|tx| {
        let moved = tx.require("task:first")?;
        assert_eq!(moved["slot_id"], "target");
        assert_eq!(moved["queue"], "target-work");
        assert_eq!(moved["cursor"], 1);
        assert_eq!(moved["revision"], 2);
        assert_eq!(moved["inbox_manifest"], first["inbox_manifest"]);
        assert_eq!(
            crate::lifecycle::claim_deadline(&app, &moved),
            claim_deadline
        );
        assert!(tx.get("queue:source:00000000000000000001")?.is_none());
        assert_eq!(tx.require("queue:target:00000000000000000001")?, "first");
        for id in ["sample", "retry", "expired", "no_capacity"] {
            assert_eq!(
                tx.require(&format!("task:{id}"))?["slot_id"],
                "source",
                "{id}"
            );
        }
        let event = tx.require("event_once:sub_target:fixture:first:2")?;
        let delivery = tx.require(&format!(
            "event_outbox:{}",
            event.as_str().context("event id")?
        ))?;
        let payload: Value =
            serde_json::from_str(delivery["body"].as_str().context("event body")?)?;
        assert_eq!(payload["name"], "task.available");
        assert_eq!(
            payload["data"],
            json!({
                "queue":"target-work", "revision":2, "status":"queued", "task_id":"first",
            })
        );
        Ok(())
    })
}

#[tokio::test]
async fn disabled_gemini_slot_moves_after_assignment_lane_frees() -> Result<()> {
    let (_directory, app) = test_app()?;
    for slot in ["source", "target"] {
        add_reroute_account(&app, "gemini_web", slot, 1).await?;
    }
    app.write(|tx| {
        tx.put(
            "device:test",
            &json!({
                "enabled": true, "machine_role": "training", "slots": ["source", "target"],
            }),
        )?;
        tx.put("runner:test", &json!({
            "online_until": now() + 60_000, "heartbeat_seq": 1, "avail_ram_mb": 4096,
            "admit_new_dispatch": true, "max_browser_pages": 1, "admit_reason": "ok",
            "slots": [{"slot_id":"source","state":"ready"},{"slot_id":"target","state":"ready"}],
        }))?;
        tx.save_task(&initial_reroute_task("awaiting", "source", "gemini_web"))
    })?;
    let lane = app.try_assignment_lane().context("test assignment lane")?;
    let disabled = call(
        &app,
        "pool_manage",
        &json!({"action":"set_account_state","principal_id":"source","state":"disabled"}),
    )
    .await?;
    assert_eq!(disabled["enabled"], false);
    assert_eq!(
        app.read(|tx| tx.require("task:awaiting"))?["slot_id"],
        "source"
    );
    drop(lane);
    crate::lifecycle::maintain(&app)?;
    let moved = app.read(|tx| tx.require("task:awaiting"))?;
    assert_eq!(moved["slot_id"], "target");
    assert_eq!(moved["queue"], "target-work");
    assert_eq!(moved["lease_generation"], 0);
    Ok(())
}

#[tokio::test]
async fn explicit_enable_thaws_and_resets_only_the_current_streaks() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "source").await?;
    let until = now() + 120_000;
    app.write(|tx| {
        let mut account = tx.require("acct:source")?;
        account["enabled"] = json!(false);
        account["cooldown_until"] = json!(until);
        account["cooldown_reason"] = json!("auto_stalled_cooldown");
        account["consecutive_unclaimed"] = json!(1);
        account["stride_pass"] = json!(1234);
        tx.put("acct:source", &account)?;
        tx.put(
            "stalled:dot:source",
            &json!({"reset_generation":4,"consecutive_stalled":2}),
        )
    })?;
    let still_cooling = call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_account_state","principal_id":"source","enabled":true,
        }),
    )
    .await?;
    assert_eq!(still_cooling["cooldown_cleared"], false);
    assert_eq!(still_cooling["cooldown_until"], until);
    let cleared = call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_account_state","principal_id":"source","state":"enabled",
        }),
    )
    .await?;
    assert_eq!(cleared["cooldown_cleared"], true);
    assert_eq!(cleared["cooldown_until"], 0);
    app.read(|tx| {
        let account = tx.require("acct:source")?;
        assert_eq!(account["consecutive_unclaimed"], 0);
        assert!(account.get("cooldown_reason").is_none());
        assert!(account.get("stride_pass").is_none());
        let stalled = tx.require("stalled:dot:source")?;
        assert_eq!(stalled["consecutive_stalled"], 0);
        assert_eq!(stalled["manual_reset_generation"], 5);
        Ok(())
    })
}

#[tokio::test]
async fn issue_oauth_otp_honors_default_and_inclusive_ttl_boundaries() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "approval").await?;
    for (requested, seconds) in [(None, 1_800), (Some(60), 60), (Some(3_600), 3_600)] {
        let mut args = json!({"action": "issue_oauth_otp", "principal_id": "approval"});
        if let Some(requested) = requested {
            args["ttl_seconds"] = json!(requested);
        }
        let before = now();
        let reply = call(&app, "pool_manage", &args).await?;
        let expires_at = reply["expires_at"].as_u64().context("missing OTP expiry")?;
        let lifetime_ms = seconds * 1_000;
        assert!((before + lifetime_ms..=now() + lifetime_ms).contains(&expires_at));
        assert!(reply["otp"].as_str().is_some_and(|otp| !otp.is_empty()));
    }
    Ok(())
}

#[tokio::test]
async fn issue_oauth_otp_rejects_non_integer_and_out_of_range_ttl() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "approval").await?;
    for rejected in [
        Value::Null,
        json!("60"),
        json!(true),
        json!([]),
        json!({}),
        json!(-1),
        json!(59),
        json!(3_601),
        json!(60.0),
        serde_json::from_str("6e1")?,
        serde_json::from_str("18446744073709551616")?,
    ] {
        let args = json!({"action": "issue_oauth_otp", "principal_id": "approval", "ttl_seconds": rejected});
        let outcome = call(&app, "pool_manage", &args).await;
        let error = outcome
            .err()
            .context("invalid ttl_seconds unexpectedly accepted")?;
        assert_eq!(crate::rpc::error_code(&error), "INVALID_ARGUMENT");
        assert!(error.to_string().contains("ttl_seconds 须为 60 至 3600"));
        let rendered = crate::rpc::tool_error(&error, false);
        assert_eq!(rendered["isError"], false);
        assert_eq!(
            rendered["structuredContent"]["error"]["code"],
            "INVALID_ARGUMENT"
        );
        assert!(
            rendered["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("ttl_seconds 须为 60 至 3600")
        );
    }
    Ok(())
}

fn stored(app: &App, slot: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("acct:{slot}")))
}

fn set_stride(app: &App, slot: &str) -> Result<()> {
    app.write(|tx| {
        let key = format!("acct:{slot}");
        let mut account = tx.require(&key)?;
        account["stride_pass"] = json!(1234);
        tx.put(&key, &account)
    })
}

#[tokio::test]
async fn account_creation_persists_scheduling_defaults_and_validates_overrides() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "defaults").await?;
    let defaults = stored(&app, "defaults")?;
    assert_eq!(defaults["weight"], 1);
    assert_eq!(defaults["priority"], 0);
    assert!(defaults.get("stride_pass").is_none());

    let base = json!({
        "action": "add_account", "principal_id": "custom", "provider": "dot",
        "queue": "test-queue", "scopes": ["work"],
    });
    for (field, rejected) in [
        ("weight", json!(0)),
        ("weight", json!(101)),
        ("weight", json!(-1)),
        ("weight", json!(1.0)),
        ("priority", json!(i64::MAX as u64 + 1)),
        ("priority", json!("-1")),
        ("priority", json!(1.0)),
    ] {
        let mut args = base.clone();
        args[field] = rejected;
        let error = call(&app, "pool_manage", &args).await.unwrap_err();
        let payload = super::caps_error(&error).unwrap();
        assert_eq!(payload["code"], "INVALID_ARGUMENT");
        assert_eq!(payload["field"], field);
        assert!(app.read(|tx| tx.get("acct:custom"))?.is_none());
    }
    let mut args = base;
    args["weight"] = json!(100);
    args["priority"] = json!(i64::MIN);
    let reply = call(&app, "pool_manage", &args).await?;
    let custom = stored(&app, "custom")?;
    assert_eq!(reply["account"]["principal_id"], "custom");
    assert_eq!(reply["account"]["weight"], custom["weight"]);
    assert_eq!(reply["account"]["priority"], custom["priority"]);
    assert_eq!(custom["weight"], 100);
    assert_eq!(custom["priority"], i64::MIN);
    assert!(custom.get("stride_pass").is_none());
    Ok(())
}

#[tokio::test]
async fn scheduling_updates_preserve_omitted_caps_and_align_only_changed_accounts() -> Result<()> {
    let (_directory, app) = test_app()?;
    for slot in ["first", "second"] {
        add_dot(&app, slot).await?;
        set_stride(&app, slot)?;
    }
    app.write(|tx| {
        let mut account = tx.require("acct:first")?;
        let fields = account.as_object_mut().unwrap();
        fields.remove("weight");
        fields.remove("priority");
        tx.put("acct:first", &account)
    })?;

    let noop = json!({"action": "set_slot_caps", "slot_id": "first", "weight": 1, "priority": 0});
    call(&app, "pool_manage", &noop).await?;
    assert_eq!(stored(&app, "first")?["stride_pass"], 1234);

    let single = json!({"action": "set_slot_caps", "principal_id": "first", "weight": 7});
    let reply = call(&app, "pool_manage", &single).await?;
    assert_eq!(
        reply,
        json!({"ok": true, "principal_id": "first", "soft_cap": 3, "hard_cap": 6, "weight": 7})
    );
    let first = stored(&app, "first")?;
    assert_eq!(first["weight"], 7);
    assert_eq!(first["priority"], 0);
    assert!(first.get("stride_pass").is_none());
    set_stride(&app, "first")?;

    let batch = json!({
        "action": "set_slot_caps", "slots": ["second", "first"],
        "weight": 7, "priority": 0, "soft_cap": null, "hard_cap": null,
    });
    let reply = call(&app, "pool_manage", &batch).await?;
    assert_eq!(reply["updated"][0]["principal_id"], "second");
    assert_eq!(reply["updated"][1]["principal_id"], "first");
    assert_eq!(stored(&app, "first")?["stride_pass"], 1234);
    assert!(stored(&app, "second")?.get("stride_pass").is_none());

    let priority = json!({
        "action": "set_slot_caps", "principal_ids": ["first", "second"], "priority": i64::MAX,
    });
    let reply = call(&app, "pool_manage", &priority).await?;
    for (index, slot) in ["first", "second"].into_iter().enumerate() {
        assert_eq!(reply["updated"][index]["priority"], i64::MAX);
        let record = stored(&app, slot)?;
        assert_eq!(record["priority"], i64::MAX);
        assert_eq!(record["weight"], 7);
        assert_eq!(record["soft_cap"], 3);
        assert_eq!(record["hard_cap"], 6);
        assert!(record.get("stride_pass").is_none());
    }
    let mixed = json!({
        "action": "set_slot_caps", "principal_ids": ["first", "second"],
        "hard_cap": 2, "weight": 5, "priority": -3,
    });
    let reply = call(&app, "pool_manage", &mixed).await?;
    for (index, slot) in ["first", "second"].into_iter().enumerate() {
        assert_eq!(
            reply["updated"][index],
            json!({"principal_id": slot, "soft_cap": 2, "hard_cap": 2, "weight": 5, "priority": -3})
        );
        let record = stored(&app, slot)?;
        for field in ["soft_cap", "hard_cap", "weight", "priority"] {
            assert_eq!(record[field], reply["updated"][index][field]);
        }
    }
    Ok(())
}

#[tokio::test]
async fn scheduling_batches_reject_bad_values_and_missing_stored_caps_without_writes() -> Result<()>
{
    let (_directory, app) = test_app()?;
    for slot in ["first", "second"] {
        add_dot(&app, slot).await?;
        set_stride(&app, slot)?;
    }
    let first = stored(&app, "first")?;
    let second = stored(&app, "second")?;
    let base = json!({"action": "set_slot_caps", "principal_ids": ["first", "second"]});
    for (field, rejected) in [("weight", json!(101)), ("priority", json!("0"))] {
        let mut args = base.clone();
        args[field] = rejected;
        let error = call(&app, "pool_manage", &args).await.unwrap_err();
        assert_eq!(super::caps_error(&error).unwrap()["field"], field);
        assert_eq!(stored(&app, "first")?, first);
        assert_eq!(stored(&app, "second")?, second);
    }
    for field in ["soft_cap", "hard_cap"] {
        let mut incomplete = second.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        app.write(|tx| tx.put("acct:second", &incomplete))?;
        let mut args = base.clone();
        args["weight"] = json!(5);
        let error = call(&app, "pool_manage", &args).await.unwrap_err();
        let payload = super::caps_error(&error).unwrap();
        assert_eq!(payload["code"], "INVALID_ARGUMENT");
        assert_eq!(payload["field"], field);
        assert_eq!(payload["index"], 1);
        assert_eq!(stored(&app, "first")?, first);
        assert_eq!(stored(&app, "second")?, incomplete);
    }
    Ok(())
}

#[tokio::test]
async fn stride_is_cleared_on_admin_resume_but_not_when_remaining_available_or_blocked()
-> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1").await?;
    set_stride(&app, "dot_1")?;
    let mut caps = json!({"action": "set_slot_caps", "principal_id": "dot_1", "hard_cap": 0});
    let mut state =
        json!({"action": "set_account_state", "principal_id": "dot_1", "state": "disabled"});
    call(&app, "pool_manage", &caps).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    caps["hard_cap"] = json!(6);
    call(&app, "pool_manage", &caps).await?;
    assert!(stored(&app, "dot_1")?.get("stride_pass").is_none());

    set_stride(&app, "dot_1")?;
    call(&app, "pool_manage", &state).await?;
    caps["hard_cap"] = json!(0);
    call(&app, "pool_manage", &caps).await?;
    caps["hard_cap"] = json!(6);
    call(&app, "pool_manage", &caps).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    state["state"] = json!("enabled");
    call(&app, "pool_manage", &state).await?;
    assert!(stored(&app, "dot_1")?.get("stride_pass").is_none());

    set_stride(&app, "dot_1")?;
    call(&app, "pool_manage", &state).await?;
    caps["hard_cap"] = json!(5);
    call(&app, "pool_manage", &caps).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    Ok(())
}

#[tokio::test]
async fn only_changes_to_work_permission_clear_stride() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1").await?;
    set_stride(&app, "dot_1")?;
    let mut args = json!({
        "action": "set_account_scopes", "principal_id": "dot_1", "scopes": ["read", "work"],
    });
    call(&app, "pool_manage", &args).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    args["scopes"] = json!(["read"]);
    call(&app, "pool_manage", &args).await?;
    assert!(stored(&app, "dot_1")?.get("stride_pass").is_none());
    set_stride(&app, "dot_1")?;
    args["scopes"] = json!(["subscribe"]);
    call(&app, "pool_manage", &args).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    for enabled in [false, true] {
        call(
            &app,
            "pool_manage",
            &json!({"action": "set_account_state", "principal_id": "dot_1", "enabled": enabled}),
        )
        .await?;
        assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    }
    args["scopes"] = json!(["subscribe", "work"]);
    call(&app, "pool_manage", &args).await?;
    assert!(stored(&app, "dot_1")?.get("stride_pass").is_none());
    set_stride(&app, "dot_1")?;
    call(&app, "pool_manage", &args).await?;
    assert_eq!(stored(&app, "dot_1")?["stride_pass"], 1234);
    Ok(())
}

#[tokio::test]
async fn dot_account_creation_rejects_case_insensitive_model_duplicates() -> Result<()> {
    let (_directory, app) = test_app()?;
    let mut args = json!({
        "action": "add_account", "provider": "dot", "principal_id": "fixture-dot",
        "queue": "test-queue", "scopes": ["work"],
        "models": ["gpt-6.2-astra", "GPT-6.2-ASTRA "],
    });
    let error = call(&app, "pool_manage", &args).await.unwrap_err();
    assert!(
        error
            .to_string()
            .starts_with("INVALID_ARGUMENT models 含重复模型")
    );
    assert!(app.read(|tx| tx.get("acct:fixture-dot"))?.is_none());

    args["models"] = json!(["gpt-6.2-sol", "GPT-6.2-ASTRA"]);
    call(&app, "pool_manage", &args).await?;
    assert_eq!(
        stored(&app, "fixture-dot")?["models"],
        json!(["GPT-6.2-ASTRA", "gpt-6.2-sol"])
    );
    Ok(())
}

#[tokio::test]
async fn model_updates_use_stored_provider_and_are_atomic() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "first").await?;
    add_dot(&app, "second").await?;
    call(
        &app,
        "pool_manage",
        &json!({"action":"add_account","principal_id":"web","provider":"gemini_web",
            "queue":"web","scopes":["work"],"models":["4_carbon"]}),
    )
    .await?;
    let action = "set_account_models";
    let allowed = json!(["gpt-6.2-astra", "gpt-6.2-sol", "GPT-6.3 Astra", "SOL"]);
    let mut expected = stored(&app, "first")?;
    let web = stored(&app, "web")?;
    let mut batch = json!({"action":action,"principal_ids":["first","second"],"models":allowed});
    assert_eq!(call(&app, "pool_manage", &batch).await?["updated"], 2);
    expected["models"] = json!(["GPT-6.3 Astra", "SOL", "gpt-6.2-astra", "gpt-6.2-sol"]);
    assert_eq!(stored(&app, "first")?, expected);
    assert_eq!(stored(&app, "second")?["models"], expected["models"]);
    batch["models"] = json!(["gpt-6.2-astra"]);
    for ids in [
        json!(["first", "web"]),
        json!(["first", "missing"]),
        json!(["first", "first"]),
    ] {
        batch["principal_ids"] = ids;
        assert!(call(&app, "pool_manage", &batch).await.is_err());
        assert_eq!(stored(&app, "first")?, expected);
        assert_eq!(stored(&app, "web")?, web);
    }
    for bad in [Value::Null, json!([]), json!(["bad", "bad"]), json!([42])] {
        let args = json!({"action":action,"principal_id":"first","models":bad});
        assert!(call(&app, "pool_manage", &args).await.is_err());
    }
    let mut args = json!({"action":action,"slots":["web"],"models":["4-neon"]});
    for models in [json!(["neon", "4_neon"]), json!(["4_hydrogen"])] {
        let mut rejected = args.clone();
        rejected["models"] = models;
        assert!(call(&app, "pool_manage", &rejected).await.is_err());
        assert_eq!(stored(&app, "web")?, web);
    }
    for targets in [json!(["web", "first"]), json!(["first", "web"])] {
        let mixed = json!({"action":action,"slots":targets,"models":["4_neon"]});
        assert!(call(&app, "pool_manage", &mixed).await.is_err());
        assert_eq!(stored(&app, "web")?, web);
        assert_eq!(stored(&app, "first")?, expected);
    }
    let duplicate = json!({"action":action,"principal_ids":["first","second"],
        "models":["gpt-6.2-astra","GPT-6.2-Astra "]});
    assert!(call(&app, "pool_manage", &duplicate).await.is_err());
    args["principal_id"] = json!("first");
    assert!(call(&app, "pool_manage", &args).await.is_err());
    assert_eq!(stored(&app, "first")?, expected);
    args.as_object_mut().unwrap().remove("principal_id");
    call(&app, "pool_manage", &args).await?;
    assert_eq!(stored(&app, "web")?["models"], json!(["neon"]));
    let single = json!({"action":action,"principal_id":"first","models":["SOL"]});
    call(&app, "pool_manage", &single).await?;
    assert_eq!(stored(&app, "first")?["models"], json!(["SOL"]));
    Ok(())
}

#[tokio::test]
async fn only_explicit_cooldown_changes_reset_unclaimed_and_retry_generation() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1").await?;
    let until = now() + 120_000;
    app.write(|tx| {
        let mut account = tx.require("acct:dot_1")?;
        account["last_assigned_seq"] = json!(57);
        account["consecutive_unclaimed"] = json!(1);
        account["unclaimed_reset_seq"] = json!(31);
        account["unclaimed_reset_at"] = json!(7);
        account["unclaimed_reset_generation"] = json!(4);
        account["cooldown_until"] = json!(until);
        account["cooldown_reason"] = json!("auto_unclaimed_cooldown");
        account["stride_pass"] = json!(1234);
        tx.put("acct:dot_1", &account)
    })?;
    let mut expected = stored(&app, "dot_1")?;
    call(
        &app,
        "pool_manage",
        &json!({"action": "set_account_state", "principal_id": "dot_1", "state": "disabled"}),
    )
    .await?;
    expected["enabled"] = json!(false);
    assert_eq!(stored(&app, "dot_1")?, expected);
    let invalid = call(
        &app,
        "pool_manage",
        &json!({
            "action": "set_account_state", "principal_id": "dot_1",
            "state": "cooldown", "cooldown_until": 0,
        }),
    )
    .await;
    assert!(invalid.is_err());
    assert_eq!(stored(&app, "dot_1")?, expected);

    let before = now();
    let updated = call(
        &app,
        "pool_manage",
        &json!({
            "action": "set_account_state", "principal_id": "dot_1",
            "state": "cooldown", "cooldown_until": until + 60_000,
        }),
    )
    .await?;
    let state = stored(&app, "dot_1")?;
    assert_eq!(updated["cooldown_until"], until + 60_000);
    assert_eq!(state["last_assigned_seq"], 57);
    assert_eq!(state["consecutive_unclaimed"], 0);
    assert_eq!(state["unclaimed_reset_seq"], 57);
    assert_eq!(state["unclaimed_reset_generation"], 5);
    assert_eq!(state["stride_pass"], 1234);
    assert!(state.get("cooldown_reason").is_none());
    assert!((before..=now()).contains(&state["unclaimed_reset_at"].as_u64().unwrap()));
    Ok(())
}

#[tokio::test]
async fn entering_cooldown_clears_stride_once_at_the_management_write() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1").await?;
    set_stride(&app, "dot_1")?;
    let until = now() + 120_000;
    let args = json!({
        "action": "set_account_state", "principal_id": "dot_1",
        "state": "cooldown", "cooldown_until": until,
    });
    call(&app, "pool_manage", &args).await?;
    let state = stored(&app, "dot_1")?;
    assert_eq!(state["cooldown_until"], until);
    assert_eq!(state["unclaimed_reset_generation"], 1);
    assert!(state.get("stride_pass").is_none());

    set_stride(&app, "dot_1")?;
    let previous = stored(&app, "dot_1")?;
    call(&app, "pool_manage", &args).await?;
    assert_eq!(stored(&app, "dot_1")?, previous);
    Ok(())
}

#[tokio::test]
async fn clearing_cooldown_resets_a_legacy_account_without_assignment_sequence() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1").await?;
    app.write(|tx| {
        let mut account = tx.require("acct:dot_1")?;
        account["cooldown_until"] = json!(now() + 120_000);
        account["consecutive_unclaimed"] = json!(1);
        account["cooldown_reason"] = json!("auto_unclaimed_cooldown");
        account["stride_pass"] = json!(1234);
        tx.put("acct:dot_1", &account)
    })?;
    let before = now();
    let cleared = call(
        &app,
        "pool_manage",
        &json!({
            "action": "set_account_state", "principal_id": "dot_1", "cooldown_seconds": 0,
        }),
    )
    .await?;
    let state = stored(&app, "dot_1")?;
    assert_eq!(cleared["cooldown_until"], 0);
    assert_eq!(state["consecutive_unclaimed"], 0);
    assert_eq!(state["unclaimed_reset_seq"], 0);
    assert_eq!(state["unclaimed_reset_generation"], 1);
    assert!(state.get("cooldown_reason").is_none());
    assert!(state.get("stride_pass").is_none());
    assert!((before..=now()).contains(&state["unclaimed_reset_at"].as_u64().unwrap()));
    set_stride(&app, "dot_1")?;
    let previous = stored(&app, "dot_1")?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action": "set_account_state", "principal_id": "dot_1", "cooldown_until": 0,
        }),
    )
    .await?;
    assert_eq!(stored(&app, "dot_1")?, previous);
    Ok(())
}

#[tokio::test]
async fn account_views_expose_only_the_active_allowlisted_cooldown_reason() -> Result<()> {
    let (_directory, app) = test_app()?;
    let time = now();
    for (slot, until, reason) in [
        ("dot_1", time + 120_000, "auto_unclaimed_cooldown"),
        ("dot_2", time + 120_000, "private-free-text"),
        ("dot_3", time - 1_000, "auto_unclaimed_cooldown"),
    ] {
        add_dot(&app, slot).await?;
        app.write(|tx| {
            let key = format!("acct:{slot}");
            let mut account = tx.require(&key)?;
            account["cooldown_until"] = json!(until);
            account["consecutive_unclaimed"] = json!(1);
            account["cooldown_reason"] = json!(reason);
            tx.put(&key, &account)
        })?;
    }

    let accounts = call(&app, "pool_manage", &json!({"action": "list_accounts"})).await?;
    let status = call(
        &app,
        "pool_status",
        &json!({"include_slots": true, "include_usage": false}),
    )
    .await?;
    for view in [&accounts["accounts"], &status["slots"]] {
        assert_eq!(view[0]["principal_id"], "dot_1");
        assert_eq!(view[0]["cooldown_reason"], "auto_unclaimed_cooldown");
        assert_eq!(view[0]["consecutive_unclaimed"], 1);
        assert_eq!(view[1]["principal_id"], "dot_2");
        assert!(view[1].get("cooldown_reason").is_none());
        assert_eq!(view[2]["principal_id"], "dot_3");
        assert!(view[2].get("cooldown_reason").is_none());
        assert!(!view.to_string().contains("private-free-text"));
    }
    Ok(())
}
