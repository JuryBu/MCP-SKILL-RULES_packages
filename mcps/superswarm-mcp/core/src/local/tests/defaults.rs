use super::{MODEL, PROMPT, advance, call, code, dot, stored, task_id, test_app};
use crate::{App, now};
use anyhow::Result;
use serde_json::{Value, json};

const GEMINI_SLOT: &str = "test-gemini-defaults";
pub(super) const GEMINI_RUNNER: &str = "test-defaults-runner";

async fn ready_gemini_slot(app: &App) -> Result<()> {
    ready_gemini_slot_with_cap(app, 1).await
}

pub(super) async fn ready_gemini_slot_with_cap(app: &App, cap: u64) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": GEMINI_SLOT, "provider": "gemini_web",
            "queue": "test-web-queue", "scopes": ["work"], "soft_cap": cap, "hard_cap": cap,
            "models": ["neon", "carbon"],
        }),
    )
    .await?;
    call(
        app,
        "pool_manage",
        &json!({
            "action": "pair_runner", "runner_id": GEMINI_RUNNER,
            "machine_role": "training", "slots": [GEMINI_SLOT],
        }),
    )
    .await?;
    app.write(|transaction| {
        let key = format!("acct:{GEMINI_SLOT}");
        let mut account = transaction.require(&key)?;
        account["models"] = json!(["4_hydrogen", "4_neon", "4_carbon"]);
        transaction.put(&key, &account)?;
        transaction.put(
            &format!("runner:{GEMINI_RUNNER}"),
            &json!({
                "heartbeat_seq": 1, "online_until": now() + 60_000, "avail_ram_mb": 4096,
                "slots": [{"slot_id": GEMINI_SLOT, "state": "ready"}], "admit_new_dispatch": true,
            }),
        )
    })
}

fn assert_gemini_runtime(
    app: &App,
    receipt: &Value,
    expected_model: &str,
    expected_mode: &str,
) -> Result<()> {
    let id = task_id(receipt)?;
    let row = stored(app, id)?;
    assert_eq!(row["provider"], "gemini_web");
    assert_eq!(row["model"], expected_model);
    assert_eq!(row["mode"], expected_mode);
    assert_eq!(
        row["requested_runtime"],
        json!({
            "provider": "gemini_web", "model": expected_model,
            "mode": expected_mode, "effort": null, "subagent_count": 1,
        })
    );
    if expected_mode == "task" {
        assert_eq!(
            row["gemini_parallelism"],
            json!({"kind": "auto", "max": 10})
        );
    } else {
        assert!(row.get("gemini_parallelism").is_none());
    }
    advance(app, id, "failed")
}

#[tokio::test]
async fn image_warnings_follow_selected_provider_and_worker_replays() -> Result<()> {
    let (_directory, app) = test_app()?;
    ready_gemini_slot(&app).await?;
    dot(&app, "test-dot", 2, 2).await?;
    let source = tempfile::tempdir()?;
    let attachment = source.path().join("notes.txt");
    std::fs::write(&attachment, b"notes")?;
    let workspace = json!({"root_path":source.path(), "access":"ro", "read_globs":["**/*.JpEg"]});
    let mut batch = json!({
        "prompt":PROMPT, "workspace":workspace, "attachments":[attachment],
        "workers":[
            {"mode":"task", "attachments":[], "idempotency_key":"image-worker"},
            {"provider":"dot", "model":MODEL, "attachments":[]}
        ]
    });
    let first = call(&app, "swarm_spawn", &batch).await?;
    assert!(first.get("warnings").is_none());
    let gemini = &first["tasks"][0];
    assert_eq!(gemini["provider"], "gemini_web");
    assert!(
        gemini["warnings"][0]
            .as_str()
            .unwrap()
            .contains("attachments")
    );
    assert!(first["tasks"][1].get("warnings").is_none());
    let saved = stored(&app, task_id(gemini)?)?;
    assert_eq!(saved["workspace"], workspace);
    assert_eq!(saved["inbox_manifest"], json!([]));
    assert!(saved.get("warnings").is_none());
    batch["workers"].as_array_mut().unwrap().truncate(1);
    assert_eq!(
        call(&app, "swarm_spawn", &batch).await?["tasks"][0],
        *gemini
    );
    advance(&app, task_id(gemini)?, "failed")?;

    let request = json!({"provider":"gemini_web", "prompt":PROMPT, "workspace":workspace,
                         "attachments":[attachment], "idempotency_key":"one-attachment"});
    let single = call(&app, "swarm_spawn", &request).await?;
    assert!(single.get("warnings").is_none());
    assert!(single["tasks"][0].get("warnings").is_none());
    assert_eq!(single, call(&app, "swarm_spawn", &request).await?);
    Ok(())
}

#[tokio::test]
async fn gemini_without_private_defaults_uses_carbon_and_task() -> Result<()> {
    let (_directory, app) = test_app()?;
    ready_gemini_slot(&app).await?;
    for (mut args, expected_model, expected_mode) in [
        (json!({"provider": "gemini_web"}), "carbon", "task"),
        (json!({"mode": "task"}), "carbon", "task"),
        (json!({"model": "4_neon"}), "neon", "task"),
        (
            json!({"model": " 4-CaRbOn ", "mode": "task"}),
            "carbon",
            "task",
        ),
    ] {
        args["prompt"] = json!(PROMPT);
        let receipt = call(&app, "swarm_spawn", &args).await?;
        assert_gemini_runtime(&app, &receipt, expected_model, expected_mode)?;
    }
    for mut rejected in [
        json!({"provider": "dot", "mode": "task"}),
        json!({"provider": "dot", "mode": "chat"}),
        json!({"mode": "chat"}),
        json!({"mode": "CHAT"}),
        json!({"mode": " Chat "}),
        json!({"provider": "gemini_web", "mode": "chat"}),
        json!({"model": " 4-CaRbOn ", "mode": "chat"}),
    ] {
        rejected["prompt"] = json!(PROMPT);
        code(
            call(&app, "swarm_spawn", &rejected).await,
            "MODE_UNSUPPORTED_FOR_PROVIDER",
        );
    }
    Ok(())
}

#[tokio::test]
async fn gemini_private_toml_defaults_fill_only_omissions_and_leave_auto_dot() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let config = toml::from_str::<toml::Value>(
        r#"
        logical_ingress_urls = ["https://gateway.example.com"]
        [gemini_defaults]
        model = "4_neon"
        mode = "task"
        [dot_defaults]
        model = "dot-test-model"
        effort = "persistent"
        "#,
    )?;
    let app = App::open(directory.path(), serde_json::to_value(config)?)?;
    ready_gemini_slot(&app).await?;
    dot(&app, "test-dot-defaults", 1, 1).await?;

    for (mut args, expected_model, expected_mode) in [
        (json!({"provider": "gemini_web"}), "neon", "task"),
        (json!({"model": "carbon"}), "carbon", "task"),
        (
            json!({"provider": "gemini_web", "model": "4_carbon", "mode": "task"}),
            "carbon",
            "task",
        ),
    ] {
        args["prompt"] = json!(PROMPT);
        let receipt = call(&app, "swarm_spawn", &args).await?;
        assert_gemini_runtime(&app, &receipt, expected_model, expected_mode)?;
    }

    let batch = call(
        &app,
        "swarm_spawn",
        &json!({"provider": "auto", "prompt": PROMPT, "workers": [{"mode": "task"}, {}]}),
    )
    .await?;
    assert_gemini_runtime(&app, &batch["tasks"][0], "neon", "task")?;
    let dot_row = stored(&app, task_id(&batch["tasks"][1])?)?;
    assert_eq!(
        dot_row["requested_runtime"],
        json!({
            "provider": "dot", "model": MODEL, "mode": null,
            "effort": "persistent", "subagent_count": 1,
        })
    );
    Ok(())
}

#[tokio::test]
async fn gemini_partial_private_defaults_fall_back_per_field() -> Result<()> {
    for (defaults, expected_model, expected_mode) in [
        (json!({"model": "4_neon"}), "neon", "task"),
        (json!({"model": "neon"}), "neon", "task"),
        (json!({"mode": "task"}), "carbon", "task"),
    ] {
        let directory = tempfile::tempdir()?;
        let app = App::open(
            directory.path(),
            json!({
                "logical_ingress_urls": ["https://gateway.example.com"],
                "gemini_defaults": defaults,
            }),
        )?;
        ready_gemini_slot(&app).await?;
        let receipt = call(
            &app,
            "swarm_spawn",
            &json!({"provider": "gemini_web", "prompt": PROMPT}),
        )
        .await?;
        assert_gemini_runtime(&app, &receipt, expected_model, expected_mode)?;
    }
    let directory = tempfile::tempdir()?;
    let chat_default_app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "gemini_defaults": {"mode": "chat"},
        }),
    )?;
    ready_gemini_slot(&chat_default_app).await?;
    code(
        call(
            &chat_default_app,
            "swarm_spawn",
            &json!({"provider": "gemini_web", "prompt": PROMPT}),
        )
        .await,
        "MODE_UNSUPPORTED_FOR_PROVIDER",
    );
    Ok(())
}

#[tokio::test]
async fn retired_gemini_hydrogen_is_rejected_before_alias_or_batch_assignment() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "gemini_defaults": {"model": "4_hydrogen"},
            "model_aliases": {
                "dot": {"Hydrogen": MODEL},
                "gemini_web": {"4-Hydrogen": "carbon", "retired-review": "4_hydrogen"}
            },
        }),
    )?;
    ready_gemini_slot(&app).await?;
    dot(&app, "test-dot-defaults", 1, 1).await?;
    for mut request in [
        json!({"provider": "gemini_web"}),
        json!({"provider": "gemini_web", "mode": "chat", "model": "4_hydrogen"}),
        json!({"provider": "auto", "model": "Hydrogen"}),
        json!({"provider": "auto", "model": "4-Hydrogen"}),
        json!({"mode": "task", "model": " 4 HyDrOgEn "}),
        json!({"provider": "gemini_web", "model": "retired-review"}),
        json!({"provider": "auto", "workers": [{"model": "neon"}, {"model": "4-Hydrogen"}]}),
    ] {
        request["prompt"] = json!(PROMPT);
        let error = call(&app, "swarm_spawn", &request)
            .await
            .expect_err("Hydrogen 不能用于新任务");
        assert_eq!(
            error.to_string().split_whitespace().next(),
            Some("MODEL_UNAVAILABLE"),
            "{request}: {error}"
        );
        assert!(error.to_string().contains("helium"), "{request}: {error}");
        assert!(app.read(|tx| tx.scan("task:"))?.is_empty());
    }
    let request = serde_json::to_vec(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "swarm_spawn",
            "arguments": {"provider": "auto", "model": "4-Hydrogen", "prompt": PROMPT}},
    }))?;
    let response = crate::rpc::process(&app, None, &request)
        .await
        .expect("应返回本机派单错误");
    let error = &response["result"]["structuredContent"]["error"];
    assert_eq!(error["code"], "MODEL_UNAVAILABLE");
    assert_eq!(error["retryable"], false);
    assert!(
        error["suggested_action"]
            .as_str()
            .unwrap()
            .contains("helium")
    );
    let receipt = call(
        &app,
        "swarm_spawn",
        &json!({"provider": "gemini_web", "model": "carbon", "prompt": PROMPT}),
    )
    .await?;
    assert_eq!(stored(&app, task_id(&receipt)?)?["assigned_seq"], 1);
    assert_gemini_runtime(&app, &receipt, "carbon", "task")?;
    let account = app.read(|tx| tx.require(&format!("acct:{GEMINI_SLOT}")))?;
    assert_eq!(
        account["models"],
        json!(["4_hydrogen", "4_neon", "4_carbon"])
    );
    Ok(())
}

#[tokio::test]
async fn gemini_parallelism_validates_the_effective_mode_and_alias_before_admission() -> Result<()>
{
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "gemini_defaults": {"mode": "task"},
            "dot_defaults": {"model": MODEL, "effort": "persistent"},
            "model_aliases": {
                "dot": {"shared": MODEL},
                "gemini_web": {"shared": "4_carbon", "web-review": "4_neon"}
            },
        }),
    )?;
    ready_gemini_slot(&app).await?;
    dot(&app, "test-dot-defaults", 4, 4).await?;

    for (mut args, expected_model, count) in [
        (
            json!({"provider": "gemini_web", "mode": "task"}),
            "carbon",
            2,
        ),
        (
            json!({"provider": "auto", "model": "Carbon", "mode": "task"}),
            "carbon",
            10,
        ),
        (json!({"model": "web-review", "mode": "task"}), "neon", 1),
        (json!({"model": "shared", "mode": "task"}), "carbon", 2),
    ] {
        args["prompt"] = json!(PROMPT);
        args["subagent_count"] = json!(count);
        let response = call(&app, "swarm_spawn", &args).await?;
        let id = task_id(&response)?;
        let row = stored(&app, id)?;
        assert_eq!(row["provider"], "gemini_web");
        assert_eq!(row["mode"], "task");
        assert_eq!(row["model"], expected_model);
        assert_eq!(
            row["gemini_parallelism"],
            json!({"kind": "hint", "max": count})
        );
        assert_eq!(row["subagent_count"], count);
        assert_eq!(row["requested_runtime"]["subagent_count"], count);
        assert!(row["verified_runtime"].is_null());
        advance(&app, id, "failed")?;
    }

    let dot_response = call(
        &app,
        "swarm_spawn",
        &json!({"model": "shared", "subagent_count": 2, "prompt": PROMPT}),
    )
    .await?;
    let dot_row = stored(&app, task_id(&dot_response)?)?;
    assert_eq!(dot_row["provider"], "dot");
    assert_eq!(dot_row["subagent_count"], 2);
    assert!(dot_row.get("gemini_parallelism").is_none());

    let before = app.read(|tx| Ok(tx.scan("task:")?.len()))?;
    let valid = json!({"model": "web-review", "mode": "task", "subagent_count": 2});
    for (mut args, expected_code) in [
        (
            json!({"model": "shared", "mode": "chat", "subagent_count": 2}),
            "MODE_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"model": "web-review", "mode": "task", "subagent_count": 11}),
            "SUBAGENT_COUNT_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"model": "4_carbon", "mode": "task", "subagent_count": 0}),
            "INVALID_ARGUMENT",
        ),
        (
            json!({"model": "4_carbon", "mode": "task", "subagent_count": -1}),
            "INVALID_ARGUMENT",
        ),
        (
            json!({"model": "4_carbon", "mode": "task", "subagent_count": 2.5}),
            "INVALID_ARGUMENT",
        ),
        (
            json!({"model": "4_carbon", "mode": "task", "subagent_count": "2"}),
            "INVALID_ARGUMENT",
        ),
    ] {
        args["prompt"] = json!(PROMPT);
        let error = call(&app, "swarm_spawn", &args)
            .await
            .expect_err("非法模式和建议数不可派出");
        assert_eq!(
            error.to_string().split_whitespace().next(),
            Some(expected_code)
        );
    }
    code(
        call(
            &app,
            "swarm_spawn",
            &json!({
                "prompt": PROMPT,
                "workers": [valid, {"model": "web-review", "mode": "task", "subagent_count": 11}]
            }),
        )
        .await,
        "SUBAGENT_COUNT_UNSUPPORTED_FOR_PROVIDER",
    );
    assert_eq!(app.read(|tx| Ok(tx.scan("task:")?.len()))?, before);
    Ok(())
}

#[tokio::test]
async fn gemini_only_alias_uses_task_default_and_batch_workers_override_parent_count() -> Result<()>
{
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "early_close_verified": true,
            "model_aliases": {"gemini_web": {"web-review": "4_neon"}},
        }),
    )?;
    ready_gemini_slot_with_cap(&app, 2).await?;
    let batch = call(
        &app,
        "swarm_spawn",
        &json!({
            "provider": "auto", "model": "web-review", "prompt": PROMPT, "subagent_count": 7,
            "workers": [{}, {"subagent_count": 3}]
        }),
    )
    .await?;
    for (index, count) in [7, 3].into_iter().enumerate() {
        let row = stored(&app, task_id(&batch["tasks"][index])?)?;
        assert_eq!(row["mode"], "task");
        assert_eq!(row["model"], "neon");
        assert_eq!(
            row["gemini_parallelism"],
            json!({"kind": "hint", "max": count})
        );
        assert_eq!(row["subagent_count"], count);
        assert_eq!(row["requested_runtime"]["subagent_count"], count);
        assert!(row["verified_runtime"].is_null());
    }
    let state = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(state["providers"]["gemini_web"]["held_units"], 2);
    assert_eq!(state["providers"]["gemini_web"]["held_tasks"], 2);
    Ok(())
}

#[tokio::test]
async fn gemini_ten_suggested_uses_one_seat_through_replay_and_reopen() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let config = json!({"logical_ingress_urls": ["https://gateway.example.com"]});
    let app = App::open(directory.path(), config.clone())?;
    ready_gemini_slot_with_cap(&app, 1).await?;
    let args = json!({
        "provider": "gemini_web", "mode": "task", "subagent_count": 10, "prompt": PROMPT,
        "idempotency_key": "gemini-single-seat-fixture"
    });
    let first = call(&app, "swarm_spawn", &args).await?;
    assert_eq!(call(&app, "swarm_spawn", &args).await?, first);
    drop(app);

    let app = App::open(directory.path(), config)?;
    assert_eq!(call(&app, "swarm_spawn", &args).await?, first);
    let state = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(state["providers"]["gemini_web"]["held_units"], 1);
    assert_eq!(state["providers"]["gemini_web"]["held_tasks"], 1);
    assert_eq!(state["providers"]["gemini_web"]["hard_free"], 0);
    let mut second = args;
    second["idempotency_key"] = json!("gemini-second-seat-fixture");
    code(call(&app, "swarm_spawn", &second).await, "NO_FREE_SLOTS");
    assert_eq!(app.read(|tx| Ok(tx.scan("task:")?.len()))?, 1);
    advance(&app, task_id(&first)?, "failed")?;
    let state = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(state["providers"]["gemini_web"]["held_units"], 0);
    Ok(())
}
