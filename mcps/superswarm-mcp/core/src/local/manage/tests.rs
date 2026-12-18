use crate::{App, local::call, now, test_app};
use anyhow::Result;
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

fn stored(app: &App, slot: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("acct:{slot}")))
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
    assert!(state.get("cooldown_reason").is_none());
    assert!((before..=now()).contains(&state["unclaimed_reset_at"].as_u64().unwrap()));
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
    assert!((before..=now()).contains(&state["unclaimed_reset_at"].as_u64().unwrap()));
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
