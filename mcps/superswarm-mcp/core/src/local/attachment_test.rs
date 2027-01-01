use super::{call, revise};
use crate::{sha, test_app, text};
use anyhow::{Result, ensure};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

const RUNNER: &str = "test-attachment-runner";
const SLOT: &str = "test-attachment-slot";

async fn runner_post(router: &Router, credential: &str, name: &str, args: &Value) -> Result<Value> {
    let request = Request::post(format!("/runner/v1/{name}"))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {credential}"))
        .header("x-runner-id", RUNNER)
        .body(Body::from(serde_json::to_vec(args)?))?;
    let response = router.clone().oneshot(request).await?;
    ensure!(
        response.status().is_success(),
        "执行器测试操作 {name} 返回 {}",
        response.status()
    );
    Ok(serde_json::from_slice(
        &to_bytes(response.into_body(), 16_384).await?,
    )?)
}

#[tokio::test]
async fn runner_downloads_appended_attachment_with_matching_manifest_size() -> Result<()> {
    let (_directory, app) = test_app()?;
    let input_directory = tempfile::tempdir()?;
    let input = input_directory.path().join("followup.txt");
    let sent = "续聊文件测试".as_bytes();
    std::fs::write(&input, sent)?;
    call(
        &app,
        "pool_manage",
        &json!({
            "action": "add_account", "principal_id": SLOT, "provider": "gemini_web",
            "queue": "test-attachment-queue", "scopes": ["read", "work"], "models": ["4_neon"],
        }),
    )
    .await?;
    let pairing = call(&app, "pool_manage", &json!({
        "action": "pair_runner", "runner_id": RUNNER, "machine_role": "training", "slots": [SLOT],
    })).await?;
    let credential = text(&pairing, "runner_token")?;
    let router = crate::runner::router().with_state(app.clone());
    let session = runner_post(&router, credential, "register", &json!({
        "runner_id": RUNNER, "machine_role": "training", "protocol_version": "0.2",
        "boot_instance_id": "test-boot", "max_browser_pages": 2, "capabilities": {},
        "slots": [{"slot_id": SLOT, "provider": "gemini_web", "cdp_port": 19230, "state": "ready"}],
    })).await?;
    runner_post(
        &router,
        credential,
        "heartbeat",
        &json!({
            "session_gen": session["session_gen"], "heartbeat_seq": 1, "avail_ram_mb": 4096,
            "mem_load_pct": 55, "admit_new_dispatch": true, "counters": {"browser_active_pages": 0},
            "slots": [{"slot_id": SLOT, "state": "ready"}], "active_leases": [],
        }),
    )
    .await?;
    let spawned = call(
        &app,
        "swarm_spawn",
        &json!({
            "provider": "gemini_web", "model": "4_neon", "prompt": "测试追加附件",
        }),
    )
    .await?;
    let task_id = text(&spawned, "task_id")?;
    let assigned = runner_post(
        &router,
        credential,
        "pull_lease",
        &json!({
            "runner_id": RUNNER, "session_gen": session["session_gen"], "request_id": "test-pull",
            "wait_seconds": 0,
        }),
    )
    .await?;
    let lease = &assigned["lease"];
    assert_eq!(lease["task_id"], task_id);
    app.write(|tx| {
        let slot_key = format!("runner_slot:{SLOT}");
        let mut slot = tx.require(&slot_key)?;
        slot["holds"][0]["page_open"] = json!(true);
        slot["holds"][0]["has_chat_url"] = json!(true);
        tx.put(&slot_key, &slot)?;
        let mut task = tx.require(&format!("task:{task_id}"))?;
        task["internal_phase"] = json!("claimed_by_model");
        revise(&mut task)?;
        tx.save_task(&task)
    })?;
    let steer = call(
        &app,
        "swarm_send",
        &json!({
            "task_id": task_id, "message": "读取追加的测试文件",
            "attachments": [{"path": input, "rel_path": "followup.txt"}],
        }),
    )
    .await?;
    assert_eq!(steer["message_seq"], 1);
    assert!(steer.get("queued_at_acceptance").is_none());
    let saved = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
    let entry = &saved["steers"][0]["fallback_attachments"][0];
    assert_eq!(entry["mime_type"], "text/plain");
    assert_eq!(
        entry["total_bytes"],
        saved["inbox_manifest"][0]["total_bytes"]
    );
    assert_eq!(entry["total_bytes"].as_u64(), Some(sent.len() as u64));
    assert_eq!(entry["sha256"], sha(sent));
    let request = Request::get(text(entry, "download_path")?)
        .header("authorization", format!("Bearer {credential}"))
        .header("x-runner-id", RUNNER)
        .header(
            "x-lease-generation",
            lease["lease_generation"]
                .as_u64()
                .ok_or_else(|| anyhow::anyhow!("测试租约缺少代次"))?
                .to_string(),
        )
        .body(Body::empty())?;
    let response = router.oneshot(request).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(to_bytes(response.into_body(), 4_096).await?.as_ref(), sent);
    #[cfg(windows)]
    {
        let attachment = app
            .root()
            .join("workspaces")
            .join(task_id)
            .join("inbox")
            .join("followup.txt");
        let mut permissions = std::fs::metadata(&attachment)?.permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&attachment, permissions)?;
    }
    Ok(())
}
