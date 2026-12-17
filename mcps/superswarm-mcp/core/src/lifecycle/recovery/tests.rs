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

#[tokio::test]
async fn refusal_in_detail_cannot_requeue_a_transient_outer_code() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let grant = worker(&app, "claim_task", json!({"task_id":id}))?;
    let released = worker(
        &app,
        "release_task",
        json!({
            "task_id":id,"lease_token":grant["lease_token"],"retry":true,
            "error":{"code":"MODEL_UNAVAILABLE","reason_code":"WORKER_REFUSED"}
        }),
    )?;
    assert_eq!(released["task"]["internal_phase"], "failed");
    assert_eq!(collect(&app, &id).await?["error"]["code"], "WORKER_REFUSED");
    Ok(())
}

#[tokio::test]
async fn worker_release_classifies_permanent_failures_without_requeue() -> Result<()> {
    for (mut cause, code, reason, detail) in [
        (
            json!({"code":"MODEL_NOT_SUPPORTED"}),
            "TASK_FAILED",
            "MODEL_NOT_SUPPORTED",
            "不支持所选模型",
        ),
        (
            json!({"code":"TASK_FAILED","reason_code":"RUNTIME_MISMATCH"}),
            "TASK_FAILED",
            "RUNTIME_MISMATCH",
            "运行设置与请求不一致",
        ),
        (
            json!({"code":"WORKER_BLOCKED","reason_code":"EFFORT_UNSUPPORTED"}),
            "WORKER_BLOCKED",
            "EFFORT_UNSUPPORTED",
            "不支持所选推理强度",
        ),
        (
            json!({"code":"MODEL_UNAVAILABLE","reason_code":"AUTH_FAILED"}),
            "TASK_FAILED",
            "AUTH_FAILED",
            "身份验证失败",
        ),
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        cause["message"] = json!("https://worker-private.invalid/error\u{200b}");
        let released = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"retry":true,"error":cause}),
        )?;
        assert_eq!(released["task"]["internal_phase"], "failed");
        assert_eq!(
            released["task"]["error"],
            json!({"code":code,"reason_code":reason,"stage":"worker_release"})
        );
        let result = collect(&app, &id).await?;
        assert_eq!(result["status"], "failed");
        assert_eq!(result["artifact_count"], 0);
        assert_eq!(result["error"]["code"], code);
        assert_eq!(result["error"]["reason_code"], reason);
        assert_eq!(result["error"]["stage"], "worker_release");
        let message = text(&result["error"], "message")?;
        assert!(message.contains(detail));
        assert!(message.ends_with("未提交文件。"));
        assert!(!result.to_string().contains("worker-private"));
        terminated_once(&app, &id)?;
        assert!(worker(&app, "claim_task", json!({"task_id":id})).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn worker_release_keeps_transient_retry_policy_and_fixed_reasons() -> Result<()> {
    for reason in [
        "MODEL_UNAVAILABLE",
        "SUBAGENT_START_FAILED",
        "LEASE_EXPIRED",
    ] {
        let (_root, app) = setup().await?;
        let id = post(&app).await?;
        let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
        let queued = worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":granted["lease_token"],"retry":true,"error":{"code":reason}}),
        )?;
        assert_eq!(queued["task"]["internal_phase"], "queued");
        let fresh = worker(&app, "claim_task", json!({"task_id":id}))?;
        worker(
            &app,
            "release_task",
            json!({"task_id":id,"lease_token":fresh["lease_token"],"error":{"reason_code":reason}}),
        )?;
        let result = collect(&app, &id).await?;
        assert_eq!(result["status"], "failed");
        assert_eq!(result["error"]["code"], "TASK_FAILED");
        assert_eq!(result["error"]["reason_code"], reason);
        assert_eq!(result["error"]["stage"], "worker_release");
    }
    Ok(())
}

#[tokio::test]
async fn worker_release_unknown_reason_is_not_inferred_from_free_text() -> Result<()> {
    let (_root, app) = setup().await?;
    let id = post(&app).await?;
    let granted = worker(&app, "claim_task", json!({"task_id":id}))?;
    let response = worker(
        &app,
        "release_task",
        json!({
            "task_id":id,"lease_token":granted["lease_token"],
            "error":{"code":"MODEL_NOT_SUPPORTED\u{200b}","message":"AUTH_FAILED https://private.invalid/"}
        }),
    )?;
    assert_eq!(
        response["task"]["error"],
        json!({"code":"TASK_FAILED","stage":"worker_release"})
    );
    let result = collect(&app, &id).await?;
    assert_eq!(
        result["error"],
        json!({"code":"TASK_FAILED","stage":"worker_release","message":"执行方已退单，原因不详。未提交文件。"})
    );
    Ok(())
}
