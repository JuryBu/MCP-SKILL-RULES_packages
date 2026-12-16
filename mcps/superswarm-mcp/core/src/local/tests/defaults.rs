use super::{MODEL, PROMPT, advance, call, code, dot, stored, task_id, test_app};
use crate::{App, now};
use anyhow::Result;
use serde_json::{Value, json};

const GEMINI_SLOT: &str = "test-gemini-defaults";
const GEMINI_RUNNER: &str = "test-defaults-runner";

async fn ready_gemini_slot(app: &App) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": GEMINI_SLOT, "provider": "gemini_web",
            "queue": "test-web-queue", "scopes": ["work"],
            "models": ["4_hydrogen", "4_neon", "4_carbon"],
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
    advance(app, id, "failed")
}

#[tokio::test]
async fn gemini_without_private_defaults_uses_carbon_and_task() -> Result<()> {
    let (_directory, app) = test_app()?;
    ready_gemini_slot(&app).await?;
    for (mut args, expected_model, expected_mode) in [
        (json!({"provider": "gemini_web"}), "4_carbon", "task"),
        (json!({"mode": "chat"}), "4_carbon", "chat"),
        (json!({"model": "4_neon"}), "4_neon", "task"),
        (
            json!({"model": "4_hydrogen", "mode": "chat"}),
            "4_hydrogen",
            "chat",
        ),
    ] {
        args["prompt"] = json!(PROMPT);
        let receipt = call(&app, "swarm_spawn", &args).await?;
        assert_gemini_runtime(&app, &receipt, expected_model, expected_mode)?;
    }
    code(
        call(
            &app,
            "swarm_spawn",
            &json!({"provider": "dot", "mode": "chat", "prompt": PROMPT}),
        )
        .await,
        "MODE_UNSUPPORTED_FOR_PROVIDER",
    );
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
        mode = "chat"
        [dot_defaults]
        model = "dot-test-model"
        effort = "persistent"
        "#,
    )?;
    let app = App::open(directory.path(), serde_json::to_value(config)?)?;
    ready_gemini_slot(&app).await?;
    dot(&app, "test-dot-defaults", 1, 1).await?;

    for (mut args, expected_model, expected_mode) in [
        (json!({"provider": "gemini_web"}), "4_neon", "chat"),
        (json!({"model": "4_hydrogen"}), "4_hydrogen", "chat"),
        (
            json!({"provider": "gemini_web", "model": "4_carbon", "mode": "task"}),
            "4_carbon",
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
    assert_gemini_runtime(&app, &batch["tasks"][0], "4_neon", "task")?;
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
        (json!({"model": "4_hydrogen"}), "4_hydrogen", "task"),
        (json!({"mode": "chat"}), "4_carbon", "chat"),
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
    Ok(())
}
