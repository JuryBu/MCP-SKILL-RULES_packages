use crate::{App, lifecycle, local, now, sha, text};
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

async fn setup() -> Result<(tempfile::TempDir, App)> {
    let root = tempfile::tempdir()?;
    let app = App::open(
        root.path(),
        json!({"logical_ingress_urls":["https://gateway.example.com"],"notify_enabled":false,"dot_unclaimed_timeout_sec":45}),
    )?;
    local::call(&app,"pool_manage",&json!({"action":"add_account","provider":"dot","principal_id":"worker","queue":"sample","models":["test-model"],"scopes":["work","read","subscribe"],"hard_cap":1,"soft_cap":1})).await?;
    Ok((root, app))
}

async fn post(app: &App) -> Result<String> {
    let receipt=local::call(app,"swarm_spawn",&json!({"provider":"dot","model":"test-model","prompt":"核对附件","notify_caller":{"host":"codex","conversation_id":"test-caller"}})).await?;
    Ok(text(&receipt, "task_id")?.to_owned())
}

fn worker(app: &App, method: &str, args: Value) -> Result<Value> {
    lifecycle::call(app, &json!({"principal_id":"worker"}), method, &args, 128)
}

fn change(app: &App, id: &str, mutate: impl FnOnce(&mut Value)) -> Result<()> {
    app.write(|tx| {
        let mut row = tx.require(&format!("task:{id}"))?;
        mutate(&mut row);
        tx.save_task(&row)
    })
}

async fn collect(app: &App, id: &str) -> Result<Value> {
    let reply = local::call(app, "swarm_collect", &json!({"task_ids":[id]})).await?;
    Ok(reply["tasks"][0].clone())
}

fn terminated_once(app: &App, id: &str) -> Result<()> {
    lifecycle::maintain(app)?;
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert_eq!(tx.scan("notice-due:")?.len(), 1);
        assert_eq!(tx.scan("usage:")?.len(), 1);
        let message = tx.require(&format!("notice:{id}"))?;
        assert_eq!(message["state"], "pending");
        assert_eq!(message["request"]["conversation_id"], "test-caller");
        Ok(())
    })
}

#[tokio::test]
async fn never_claimed_releases_capacity_without_redelivery() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let delayed = now() + 60_000;
    change(&app, &id, |task| {
        task["created_at"] = json!(now() - 120_000);
        task["available_at"] = json!(delayed);
        task["defer_notify"] = json!(true);
    })?;
    lifecycle::maintain(&app)?;
    assert_eq!(
        collect(&app, &id).await?["claim_deadline"],
        delayed + 45_000
    );
    change(&app, &id, |task| {
        task["available_at"] = json!(now() - 46_000)
    })?;
    assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    lifecycle::maintain(&app)?;
    let result = collect(&app, &id).await?;
    assert_eq!(result["error"]["code"], "DOT_UNCLAIMED");
    assert_eq!(result["status"], "expired");
    terminated_once(&app, &id)?;
    assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    assert_ne!(post(&app).await?, id);
    Ok(())
}

#[tokio::test]
async fn active_claim_survives_queue_limit_then_silence_preserves_file() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
    let lease = &granted["lease_token"];
    let content = b"first draft";
    let common = json!({"task_id":id,"lease_token":lease,"rel_path":"draft.txt","file_id":"draft"});
    let mut part = common.clone();
    part["offset"] = json!(0);
    part["data_base64"] = json!(STANDARD.encode(content));
    part["chunk_sha256"] = json!(sha(content));
    worker(&app, "workspace_write_chunk", part)?;
    let mut complete = common;
    complete["total_bytes"] = json!(content.len());
    complete["file_sha256"] = json!(sha(content));
    worker(&app, "workspace_commit_artifact", complete)?;
    change(&app, &id, |task| {
        task["created_at"] = json!(now() - 3_600_000);
        task["lease_expires_at"] = json!(now() + 35_000);
    })?;
    lifecycle::maintain(&app)?;
    assert_eq!(collect(&app, &id).await?["status"], "running");
    for _ in 0..3 {
        change(&app, &id, |task| {
            task["last_reminder_at"] = json!(now() - 31_000)
        })?;
        lifecycle::maintain(&app)?;
    }
    let active = app.read(|tx| tx.require(&format!("task:{id}")))?;
    assert_eq!(active["reminders"], 2);
    assert_eq!(active["partial_present"], true);
    change(&app, &id, |task| {
        task["lease_expires_at"] = json!(now() - 1)
    })?;
    lifecycle::maintain(&app)?;
    let result = collect(&app, &id).await?;
    assert_eq!(result["status"], "expired");
    assert_eq!(result["error"]["code"], "LEASE_EXPIRED_WITH_ARTIFACTS");
    assert_eq!(result["manifest"][0]["sha256"], sha(content));
    assert_eq!(result["manifest"][0]["checksum_verified"], true);
    assert!(
        worker(
            &app,
            "complete_task",
            json!({"task_id":id,"lease_token":lease,"result":"未确认"})
        )
        .is_err()
    );
    terminated_once(&app, &id)?;
    assert_ne!(post(&app).await?, id);
    Ok(())
}

#[tokio::test]
async fn refused_or_blocked_reports_safe_handoff_and_does_not_requeue() -> Result<()> {
    for code in ["WORKER_REFUSED", "WORKER_BLOCKED"] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let lease = &granted["lease_token"];
        worker(
            &app,
            "report_progress",
            json!({"task_id":id,"lease_token":lease,"summary":"缺少输入文件，补充后可以继续"}),
        )?;
        worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":lease,"error":{"code":code,"message":"private-error-detail"},"retry":true,"partial_artifacts":[{"note":"原文件已留存"}]}),
        )?;
        let result = collect(&app, &id).await?;
        assert_eq!(result["error"]["code"], code);
        assert_eq!(result["progress"], "缺少输入文件，补充后可以继续");
        assert_eq!(
            result["reported_partial_artifacts"][0]["note"],
            "原文件已留存"
        );
        assert!(!result.to_string().contains("private-error-detail"));
        terminated_once(&app, &id)?;
        assert_ne!(post(&app).await?, id);
    }
    Ok(())
}
