use crate::{App, ledger::ASSIGNMENT_COUNTER, local::call, test_app, text};
use anyhow::Result;
use serde_json::{Value, json};

const MODEL: &str = "dot-test-model";
const RESTRICTED: &str = "only-test-model";

async fn add_dot(app: &App, slot: &str, models: &[&str]) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": slot, "provider": "dot",
            "queue": "test-queue", "scopes": ["work"], "models": models,
            "soft_cap": 4, "hard_cap": 4,
        }),
    )
    .await?;
    Ok(())
}

fn request() -> Value {
    json!({"provider": "dot", "model": MODEL, "prompt": "返回一行测试结果"})
}

fn assignment(app: &App, receipt: &Value, slot: &str, sequence: u64) -> Result<Value> {
    let id = text(receipt, "task_id")?;
    let task = app.read(|tx| tx.require(&format!("task:{id}")))?;
    assert_eq!(task["slot_id"], slot);
    assert_eq!(task["assigned_seq"], sequence);
    Ok(task)
}

fn counter(app: &App) -> Result<u64> {
    app.read(|tx| {
        Ok(tx
            .get(ASSIGNMENT_COUNTER)?
            .and_then(|value| value.as_u64())
            .unwrap_or_default())
    })
}

fn account_sequence(app: &App, slot: &str) -> Result<u64> {
    app.read(|tx| {
        Ok(tx.require(&format!("acct:{slot}"))?["last_assigned_seq"]
            .as_u64()
            .unwrap_or_default())
    })
}

async fn release(app: &App, receipt: &Value) -> Result<()> {
    let reply = call(
        app,
        "swarm_release",
        &json!({"task_ids": [text(receipt, "task_id")?]}),
    )
    .await?;
    assert_eq!(reply["tasks"][0]["released"], true);
    Ok(())
}

#[tokio::test]
async fn idle_rotation_survives_reopen_and_keeps_the_browse_cursor_separate() -> Result<()> {
    let (directory, app) = test_app()?;
    for slot in ["dot_1", "dot_2", "dot_3"] {
        add_dot(&app, slot, &[MODEL]).await?;
        assert_eq!(account_sequence(&app, slot)?, 0);
    }
    app.write(|tx| tx.put("system:cursor", &json!(40)))?;

    let first = call(&app, "swarm_spawn", &request()).await?;
    assert_eq!(assignment(&app, &first, "dot_1", 1)?["cursor"], 41);
    release(&app, &first).await?;
    let config = (*app.config).clone();
    drop(app);

    let app = App::open(directory.path(), config)?;
    for (slot, sequence) in [("dot_2", 2), ("dot_3", 3), ("dot_1", 4)] {
        let receipt = call(&app, "swarm_spawn", &request()).await?;
        assignment(&app, &receipt, slot, sequence)?;
        release(&app, &receipt).await?;
        assert_eq!(account_sequence(&app, slot)?, sequence);
    }
    assert_eq!(counter(&app)?, 4);
    Ok(())
}

#[tokio::test]
async fn batch_updates_rotation_between_choices_that_reach_equal_load() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1", &[MODEL]).await?;
    add_dot(&app, "dot_2", &[MODEL]).await?;
    let first = call(&app, "swarm_spawn", &request()).await?;
    let second = call(&app, "swarm_spawn", &request()).await?;
    assignment(&app, &first, "dot_1", 1)?;
    assignment(&app, &second, "dot_2", 2)?;
    release(&app, &first).await?;

    let mut batch = request();
    batch["workers"] = json!([{}, {}]);
    let reply = call(&app, "swarm_spawn", &batch).await?;
    assignment(&app, &reply["tasks"][0], "dot_1", 3)?;
    assignment(&app, &reply["tasks"][1], "dot_2", 4)?;
    assert_eq!(account_sequence(&app, "dot_1")?, 3);
    assert_eq!(account_sequence(&app, "dot_2")?, 4);

    release(&app, &second).await?;
    release(&app, &reply["tasks"][1]).await?;
    let lighter = call(&app, "swarm_spawn", &request()).await?;
    assignment(&app, &lighter, "dot_2", 5)?;
    Ok(())
}

#[tokio::test]
async fn assignment_order_differs_from_receipt_order_and_keeps_latest_sequence() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1", &[MODEL, RESTRICTED]).await?;
    add_dot(&app, "dot_2", &[MODEL]).await?;
    let mut batch = request();
    batch["workers"] = json!([
        {"model": RESTRICTED},
        {"model": RESTRICTED, "subagent_count": 2},
        {},
    ]);
    let reply = call(&app, "swarm_spawn", &batch).await?;

    let first = assignment(&app, &reply["tasks"][0], "dot_1", 2)?;
    let second = assignment(&app, &reply["tasks"][1], "dot_1", 1)?;
    let third = assignment(&app, &reply["tasks"][2], "dot_2", 3)?;
    assert_eq!(first["cursor"], 1);
    assert_eq!(second["cursor"], 2);
    assert_eq!(third["cursor"], 3);
    assert_eq!(account_sequence(&app, "dot_1")?, 2);
    assert_eq!(account_sequence(&app, "dot_2")?, 3);
    assert_eq!(counter(&app)?, 3);
    Ok(())
}

#[tokio::test]
async fn failed_ingestion_and_idempotent_replay_do_not_spend_assignment_sequences() -> Result<()> {
    let (_directory, app) = test_app()?;
    add_dot(&app, "dot_1", &[MODEL]).await?;
    add_dot(&app, "dot_2", &[MODEL]).await?;
    let mut failed = request();
    failed["workers"] = json!([{}, {"attachments": [{}]}]);
    let error = call(&app, "swarm_spawn", &failed)
        .await
        .expect_err("第二项附件无效，整批应撤回");
    assert_eq!(error.to_string(), "INVALID_ARGUMENT attachments.path");
    assert!(app.read(|tx| tx.active_tasks())?.is_empty());
    assert_eq!(account_sequence(&app, "dot_1")?, 0);
    assert_eq!(account_sequence(&app, "dot_2")?, 0);
    assert_eq!(counter(&app)?, 0);

    let mut batch = request();
    batch["idempotency_key"] = json!("original-batch");
    batch["workers"] = json!([
        {"idempotency_key": "original-first"},
        {"idempotency_key": "original-second"},
    ]);
    let original = call(&app, "swarm_spawn", &batch).await?;
    assert_eq!(call(&app, "swarm_spawn", &batch).await?, original);
    assert_eq!(counter(&app)?, 2);
    assignment(&app, &original["tasks"][0], "dot_1", 1)?;
    assignment(&app, &original["tasks"][1], "dot_2", 2)?;

    batch["idempotency_key"] = json!("next-batch");
    batch["workers"][1]["idempotency_key"] = json!("new-second");
    let mixed = call(&app, "swarm_spawn", &batch).await?;
    assert_eq!(mixed["tasks"][0], original["tasks"][0]);
    assignment(&app, &mixed["tasks"][1], "dot_1", 3)?;
    assert_eq!(account_sequence(&app, "dot_1")?, 3);
    assert_eq!(account_sequence(&app, "dot_2")?, 2);
    assert_eq!(counter(&app)?, 3);
    Ok(())
}
