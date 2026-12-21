use crate::{App, ledger::ASSIGNMENT_COUNTER, local::call, test_app, text};
use anyhow::Result;
use serde_json::{Value, json};

const MODEL: &str = "dot-test-model";
const RESTRICTED: &str = "only-test-model";

mod budget;
mod weighted;

#[test]
fn image_receipts_warn_only_for_explicit_patterns_or_more_than_ten_files() {
    let mut task = json!({"provider":"gemini_web","id":"task_test","name":"test","status":"queued","inbox_manifest":[]});
    for pattern in [
        "*.PNG",
        "**/*.Jpg",
        "input.jpeg",
        "a.WeBP",
        "x.gif",
        "**/*.{png,jpg}",
        "*.[pP][nN][gG]",
    ] {
        for field in ["allowed_globs", "read_globs"] {
            task["workspace"] = json!({field:[pattern]});
            let receipt = super::receipt(&task);
            let warning = receipt["warnings"][0].as_str().unwrap();
            assert!(warning.contains("workspace_read_image") && warning.contains("dot"));
        }
    }
    for policy in [
        json!({}),
        json!({"write_globs":["*.jpg"]}),
        json!({"allowed_globs":["**/*", "fake.png.txt", "x.gif/*", "*.jpeg2000"]}),
        json!({"read_globs":["*.txt"], "allowed_globs":["*.png"]}),
    ] {
        task["workspace"] = policy;
        assert!(super::receipt(&task).get("warnings").is_none());
    }
    task["workspace"] = json!({"read_globs":["*.gif"]});
    task["inbox_manifest"] = json!(vec![json!({}); 10]);
    assert!(super::receipt(&task).get("warnings").is_none());
    task["inbox_manifest"]
        .as_array_mut()
        .unwrap()
        .push(json!({"source_task_id":"from-previous"}));
    let receipt = super::receipt(&task);
    assert!(receipt["warnings"][0].as_str().unwrap().contains("10"));
    task["provider"] = json!("dot");
    assert!(super::receipt(&task).get("warnings").is_none());
}

#[test]
fn warnings_and_ids_fit_inline_even_for_a_full_batch_of_escaped_names() {
    let task = json!({"id":crate::uid("task_"),"provider":"gemini_web","status":"queued",
        "name":"\\".repeat(40),"workspace":{"read_globs":["*.png"]},"inbox_manifest":[]});
    let receipt = super::receipt(&task);
    assert_eq!(receipt["task_id"], task["id"]);
    assert!(receipt["warnings"].is_array());
    let batch = json!({"ok":true,"tasks":vec![receipt; super::MAX_BATCH]});
    let envelope = crate::rpc::local_envelope(&json!("a".repeat(36)));
    assert!(crate::rpc::fits_local(&batch, envelope));
}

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

#[test]
fn workspace_glob_fields_validate_lists_and_members() -> Result<()> {
    let mounted = tempfile::tempdir()?;
    let mut args = json!({"workspace":{"root_path":mounted.path(),"access":"rw"}});
    for field in ["allowed_globs", "read_globs", "write_globs"] {
        for invalid in [
            json!("inputs/**"),
            json!([]),
            json!(vec!["*"; 65]),
            json!([""]),
            json!([42]),
            json!(["["]),
            json!(["a".repeat(257)]),
        ] {
            args["workspace"][field] = invalid;
            let error = super::workspace(&args).expect_err("无效的路径模式必须拒绝");
            assert!(error.to_string().contains(field));
        }
        args["workspace"].as_object_mut().unwrap().remove(field);
    }
    for field in ["read_globs", "write_globs"] {
        args["workspace"][field] = Value::Null;
        assert!(super::workspace(&args).is_err());
        args["workspace"].as_object_mut().unwrap().remove(field);
    }
    args["workspace"]["allowed_globs"] = Value::Null;
    assert!(super::workspace(&args)?.get("allowed_globs").is_none());
    Ok(())
}

#[tokio::test]
async fn batch_preserves_workspace_grants_without_merging_mount_overrides() -> Result<()> {
    let (_directory, app) = test_app()?;
    let source = tempfile::tempdir()?;
    let target = tempfile::tempdir()?;
    std::fs::create_dir(source.path().join("inputs"))?;
    std::fs::write(source.path().join("inputs/source.txt"), b"input")?;
    add_dot(&app, "workspace_slot", &[MODEL]).await?;
    let inherited = json!({
        "root_path":source.path(), "access":"rw", "read_globs":["inputs/**"],
    });
    let replaced = json!({
        "root_path":target.path(), "access":"rw", "write_globs":["output/**"],
    });
    let mut args = request();
    args["workspace"] = inherited.clone();
    args["attachments"] = json!(["inputs/source.txt"]);
    args["workers"] = json!([{}, {"workspace":replaced, "attachments":[]}]);
    let mut invalid = args.clone();
    invalid["workers"][1]["workspace"]["write_globs"] = json!(["["]);
    let error = call(&app, "swarm_spawn", &invalid)
        .await
        .expect_err("批次内无效授权必须使整批失败");
    assert!(error.to_string().contains("write_globs"));
    assert!(app.read(|tx| tx.active_tasks())?.is_empty());
    let receipt = call(&app, "swarm_spawn", &args).await?;
    for (index, expected, attachments) in [(0, inherited, 1), (1, replaced, 0)] {
        let task_id = text(&receipt["tasks"][index], "task_id")?;
        let stored = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
        assert_eq!(stored["workspace"], expected);
        assert_eq!(
            stored["inbox_manifest"].as_array().unwrap().len(),
            attachments
        );
    }
    Ok(())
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
