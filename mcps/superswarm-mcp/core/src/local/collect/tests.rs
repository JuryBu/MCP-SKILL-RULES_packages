use super::{
    browse_page, collect, detail::task_metadata, progress_preview, progress_summary, size,
};
use crate::{App, now, sha, test_app};
use anyhow::{Context, Result};
use serde_json::{Value, json};

mod result_read;

const GROUP: &str = "compact-regression";

fn fixture(index: usize, at: u64) -> Value {
    json!({
        "id": format!("task_{index:032x}"),
        "provider": if index < 6 { "dot" } else { "gemini_web" },
        "slot_id": "collect-fixture",
        "name": format!("甲{index:02}{}", "😀\"\\\u{0001}".repeat(7)),
        "internal_phase": "claimed_by_model",
        "revision": 312,
        "created_at": at.saturating_sub(800_000),
        "claimed_at": at.saturating_sub(600_000),
        "last_heartbeat_at": at.saturating_sub(27_000),
        "lease_expires_at": at.saturating_add(1_800_000),
        "progress": {"at": at.saturating_sub(39_000), "percent": 63, "summary": "进度：\"😀\"\n".repeat(48)},
        "iteration": {"group_id": GROUP, "round_index": 2},
        "manifest": [{"artifact_id": "fixture-proof"}],
    })
}

async fn rpc(app: &App, arguments: Value) -> Result<Value> {
    rpc_with_id(app, arguments, json!("request-".repeat(8))).await
}

async fn rpc_with_id(app: &App, arguments: Value, id: Value) -> Result<Value> {
    let request = json!({
        "jsonrpc": "2.0", "id": id, "method": "tools/call",
        "params": {"name": "swarm_collect", "arguments": arguments},
    });
    crate::rpc::process(app, None, &serde_json::to_vec(&request)?)
        .await
        .context("missing RPC reply")
}

fn cell<'reply>(reply: &'reply Value, row: usize, column: &str) -> &'reply Value {
    let index = reply["columns"]
        .as_array()
        .unwrap()
        .iter()
        .position(|value| value == column)
        .unwrap();
    let cell = &reply["rows"][row][index];
    if reply["enum_columns"]
        .as_array()
        .unwrap()
        .contains(&json!(index))
        && !cell.is_null()
    {
        &reply["dictionary"][cell.as_u64().unwrap() as usize]
    } else {
        cell
    }
}

#[test]
fn browse_page_keeps_the_original_task_id_and_seeks_after_the_last_emitted_row() -> Result<()> {
    let at = now();
    let tasks = (0..4)
        .map(|index| {
            let mut task = fixture(index, u64::MAX);
            task["internal_phase"] = json!("queued");
            task["name"] = Value::Null;
            task["progress"] = Value::Null;
            task["slot_alias"] = json!("dot_slot_42");
            (100 - index as u64, task)
        })
        .collect::<Vec<_>>();
    let single = browse_page(tasks.clone(), "recent", "r:", 1, at, 0)?;
    let body = serde_json::to_string(&single)?;
    let envelope = 9_600 - body.len() - serde_json::to_string(&body)?.len();
    let page = browse_page(tasks.clone(), "recent", "r:", 3, at, envelope)?;
    assert_eq!(page, single);
    assert_eq!(page["columns"].as_array().unwrap().len(), 13);
    assert_eq!(cell(&page, 0, "task_id"), &tasks[0].1["id"]);
    assert_eq!(cell(&page, 0, "slot_alias"), "dot_slot_42");
    assert_eq!(page["status_filter"], "recent");
    assert_eq!(page["next_cursor"], "r:00000000000000000100");
    let final_page = browse_page(tasks[3..].to_vec(), "active", "a:", 3, at, 0)?;
    assert_eq!(cell(&final_page, 0, "task_id"), &tasks[3].1["id"]);
    assert!(final_page["next_cursor"].is_null());
    let empty_page = browse_page(vec![], "active", "a:", 3, at, 0)?;
    assert_eq!(empty_page["columns"], page["columns"]);
    assert_eq!(empty_page["rows"], json!([]));
    assert_eq!(empty_page["status_filter"], "active");
    assert!(empty_page["next_cursor"].is_null());
    Ok(())
}

#[tokio::test]
async fn compact_keeps_sixteen_tasks_inline_in_the_raw_local_rpc() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    app.write(|tx| {
        for index in 0..18 {
            let mut task = fixture(index, at);
            let slot = format!("opaque-collect-fixture-{index}");
            tx.ensure_slot_alias(task["provider"].as_str().unwrap(), &slot)?;
            task["slot_id"] = json!(slot);
            task["name"] = json!(format!("甲{index:02}{}", "审".repeat(20)));
            task["progress"]["summary"] = json!("认真核对".repeat(20));
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let reply = rpc(
        &app,
        json!({"iteration_group_id": GROUP, "view": "compact"}),
    )
    .await?;
    let page = &reply["result"]["structuredContent"];
    assert!(size(&reply) <= 9_600 && size(&reply) > 4 * 1024);
    assert_eq!(reply["result"]["isError"], false);
    assert_eq!(
        serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap())?,
        *page
    );
    assert_eq!(page["rows"].as_array().unwrap().len(), 16);
    assert_eq!(page["columns"].as_array().unwrap().len(), 13);
    assert_eq!(page["columns"][12], "slot_alias");
    assert_eq!(page["next_cursor"], 16);
    assert!(!reply.to_string().contains("opaque-collect-fixture-"));
    for index in 0..16 {
        let task = fixture(index, at);
        assert_eq!(cell(page, index, "task_id"), &task["id"]);
        assert_eq!(cell(page, index, "provider"), &task["provider"]);
        assert_eq!(cell(page, index, "status"), "running");
        assert_eq!(cell(page, index, "internal_phase"), "claimed_by_model");
        assert_eq!(cell(page, index, "percent"), 63);
        assert_eq!(cell(page, index, "artifact_count"), 1);
        assert!(cell(page, index, "idle_sec").is_u64());
        assert!(cell(page, index, "lease_remaining_sec").is_u64());
        assert!(cell(page, index, "error_code").is_null());
        let name = cell(page, index, "name").as_str().unwrap();
        assert!(name.chars().count() >= 8);
        assert!(format!("甲{index:02}{}", "审".repeat(20)).starts_with(name));
        let progress = cell(page, index, "progress_preview").as_str().unwrap();
        assert!(progress.chars().count() >= 24 && "认真核对".repeat(20).starts_with(progress));
        let alias = cell(page, index, "slot_alias").as_str().unwrap();
        assert_eq!(
            alias,
            if index < 6 {
                format!("dot_slot_{}", index + 1)
            } else {
                format!("gemini_slot_{}", index - 5)
            }
        );
    }
    let next = rpc(
        &app,
        json!({"iteration_group_id": GROUP, "view": "compact", "cursor": page["next_cursor"]}),
    )
    .await?;
    let next = &next["result"]["structuredContent"];
    assert_eq!(next["rows"].as_array().unwrap().len(), 2);
    assert_eq!(cell(next, 0, "task_id"), &fixture(16, at)["id"]);
    assert!(next["next_cursor"].is_null());
    let preview = cell(next, 0, "progress_preview").as_str().unwrap();
    assert!(preview.chars().count() >= 24 && "认真核对".repeat(20).starts_with(preview));
    Ok(())
}

#[tokio::test]
async fn compact_paginate_extreme_rows_without_rewriting_identity_or_numbers() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    let ids = (0..16)
        .map(|index| format!("task_{index:091x}"))
        .collect::<Vec<_>>();
    app.write(|tx| {
        for (index, id) in ids.iter().enumerate() {
            let mut task = fixture(index, at);
            task["id"] = json!(id);
            task["revision"] = json!(u64::MAX);
            task["message_seq"] = json!(1);
            task["lease_generation"] = json!(1);
            task["steers"] = json!([{"message_seq":1}]);
            task["lease_expires_at"] = json!(u64::MAX);
            task["last_heartbeat_at"] = json!(u64::MAX);
            task["progress"]["summary"] = json!("😀\"\\\u{0001}".repeat(48));
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let mut observed = 0;
    loop {
        let reply = rpc_with_id(
            &app,
            json!({"task_ids": ids, "view": "compact", "cursor": observed, "limit": 16}),
            json!("long-request-".repeat(96)),
        )
        .await?;
        assert!(size(&reply) <= 9_600);
        let page = &reply["result"]["structuredContent"];
        let count = page["rows"].as_array().unwrap().len();
        assert!((1..ids.len()).contains(&count));
        for row in 0..count {
            assert_eq!(cell(page, row, "task_id"), ids[observed + row].as_str());
            if observed + row < 6 {
                assert_eq!(page["steer_delivery"][row]["state"], "not_offered");
            } else if let Some(states) = page.get("steer_delivery") {
                assert!(states[row].is_null());
            }
            assert_eq!(cell(page, row, "revision").as_u64(), Some(u64::MAX));
            assert_eq!(cell(page, row, "idle_sec"), 0);
            assert!(cell(page, row, "lease_remaining_sec").as_u64().unwrap() > 1_800);
            let preview = cell(page, row, "progress_preview").as_str().unwrap();
            assert!(
                preview.chars().count() >= 24 && preview.contains('\"') && preview.contains('😀')
            );
        }
        observed += count;
        if page["next_cursor"].is_null() {
            break;
        }
        assert_eq!(page["next_cursor"], observed);
    }
    assert_eq!(observed, ids.len());
    Ok(())
}

#[tokio::test]
async fn long_failed_task_keeps_its_first_row_even_with_escaped_previews() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mut task = fixture(42, now());
    task["internal_phase"] = json!("failed");
    task["manifest"] = json!([]);
    task["progress"]["summary"] = json!("\u{0001}".repeat(320));
    task["partial_artifacts"] = json!(["p".repeat(368)]);
    task["iteration"]["stop_condition"] = json!("\u{0002}".repeat(128));
    task["iteration"]["mark_as_best_criteria"] = json!("\u{0003}".repeat(128));
    task["notify_caller"] = json!({"host":"codex","conversation_id":"synthetic"});
    task["verified_runtime"] = json!({"model":"4_carbon","mode":"task","subagent_count":1});
    task["verification_source"] = json!("worker_report");
    app.write(|tx| tx.save_task(&task))?;
    for view in ["summary", "tail", "full"] {
        let reply = rpc(&app, json!({"task_ids":[task["id"]],"view":view})).await?;
        let entry = &reply["result"]["structuredContent"]["tasks"][0];
        assert_eq!(entry["task_id"], task["id"], "{view}");
        assert_eq!(entry["error"]["code"], "TASK_FAILED");
        assert_eq!(entry["partial_artifact_count"], 1);
        assert_eq!(entry["status"], "failed");
    }
    Ok(())
}

#[tokio::test]
async fn worker_release_collect_redacts_untrusted_details_and_mentions_only_submitted_files()
-> Result<()> {
    let (_dir, app) = test_app()?;
    let mut empty = fixture(4, now());
    empty["internal_phase"] = json!("failed");
    empty["status"] = json!("failed");
    empty["progress"] = Value::Null;
    empty["manifest"] = json!([]);
    empty["partial_artifacts"] = json!([{"note":"执行方报告有草稿"}]);
    empty["error"] = json!({
        "code":"MODEL_NOT_SUPPORTED\u{200b}",
        "reason_code":"AUTH_FAILED https://private-error.invalid/",
        "message":"网址 https://private-error.invalid/ 和不可见符号\u{202e}"
    });
    let empty_id = empty["id"].as_str().unwrap();
    let mut submitted = empty.clone();
    let submitted_id = "task_00000000000000000000000000000005";
    submitted["id"] = json!(submitted_id);
    submitted["error"] = json!({
        "code":"WORKER_BLOCKED","reason_code":"SUBAGENT_START_FAILED",
        "message":"https://private-error.invalid/\u{200b}",
    });
    let outbox = app
        .root()
        .join("workspaces")
        .join(submitted_id)
        .join("outbox");
    std::fs::create_dir_all(&outbox)?;
    let file = outbox.join("proof.txt");
    let content = b"submitted proof";
    std::fs::write(&file, content)?;
    let mut permissions = std::fs::metadata(&file)?.permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&file, permissions)?;
    submitted["manifest"] = json!([{
        "artifact_id": "artifact_00000000000000000000000000000000", "rel_path": "proof.txt",
        "target_root": "outbox", "sha256": sha(content), "total_bytes": content.len(),
    }]);
    app.write(|tx| {
        tx.save_task(&empty)?;
        tx.save_task(&submitted)
    })?;
    for view in ["summary", "tail", "full"] {
        let reply = rpc(
            &app,
            json!({"task_ids":[empty_id,submitted_id],"view":view}),
        )
        .await?;
        let first_page = &reply["result"]["structuredContent"];
        let mut rows = first_page["tasks"].as_array().unwrap().clone();
        if let Some(cursor) = first_page["next_cursor"].as_u64() {
            assert_eq!(cursor, 1);
            let next = rpc(
                &app,
                json!({"task_ids":[empty_id,submitted_id],"view":view,"cursor":cursor}),
            )
            .await?;
            let second = &next["result"]["structuredContent"];
            assert!(second["next_cursor"].is_null());
            assert!(!next.to_string().contains("private-error"));
            rows.extend_from_slice(second["tasks"].as_array().unwrap());
        }
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["task_id"], empty_id);
        assert_eq!(rows[1]["task_id"], submitted_id);
        assert_eq!(rows[0]["artifact_count"], 0);
        assert_eq!(rows[0]["partial_artifact_count"], 1);
        assert_eq!(rows[0]["error"]["code"], "TASK_FAILED");
        assert_eq!(
            rows[0]["error"]["message"],
            "执行失败，原因不详。未提交文件。"
        );
        assert!(rows[0]["error"].get("reason_code").is_none());
        assert_eq!(rows[1]["error"]["code"], "WORKER_BLOCKED");
        assert_eq!(rows[1]["error"]["reason_code"], "SUBAGENT_START_FAILED");
        assert_eq!(rows[1]["error"]["stage"], "worker_release");
        assert_eq!(rows[1]["manifest"][0]["rel_path"], "proof.txt");
        assert_eq!(
            rows[1]["error"]["message"],
            "执行方退单：子代理未能启动。可查看已提交产物。"
        );
        let wire = json!([reply, rows]).to_string();
        assert!(!wire.contains("private-error"));
        assert!(!wire.contains('\u{200b}') && !wire.contains('\u{202e}'));
    }

    let recent = collect(&app, &json!({"status_filter":"recent"})).await?;
    let row = (0..recent["rows"].as_array().unwrap().len())
        .find(|row| cell(&recent, *row, "task_id") == submitted_id)
        .context("missing recent worker release row")?;
    assert_eq!(cell(&recent, row, "error_code"), "WORKER_BLOCKED");
    assert_eq!(
        cell(&recent, row, "progress_preview"),
        "执行方退单：子代理未能启动。可查看已提交产物。"
    );
    #[cfg(windows)]
    {
        let mut permissions = std::fs::metadata(&file)?.permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&file, permissions)?;
    }
    Ok(())
}

#[tokio::test]
async fn collect_and_recent_project_only_safe_release_reasons() -> Result<()> {
    for (cause, code, reason, preview) in [
        (
            json!({"code":"TASK_FAILED","reason_code":"PLATFORM_TRANSIENT","message":"private-error-detail"}),
            "TASK_FAILED",
            "PLATFORM_TRANSIENT",
            "执行方退单：平台暂时故障。未提交文件。",
        ),
        (
            json!({"code":"WORKER_REFUSED","reason_code":"EFFORT_UNSUPPORTED","message":"private-error-detail"}),
            "WORKER_REFUSED",
            "EFFORT_UNSUPPORTED",
            "执行方退单：执行端不支持所选推理强度。未提交文件。",
        ),
        (
            json!({"code":"WORKER_REFUSED","reason_code":"PLATFORM_TRANSIENT","message":"private-error-detail"}),
            "WORKER_REFUSED",
            "PLATFORM_TRANSIENT",
            "执行方退单：平台暂时故障。未提交文件。",
        ),
        (
            json!({"code":"WORKER_REFUSED","reason_code":"AUTH_FAILED private-error-detail"}),
            "WORKER_REFUSED",
            "WORKER_REFUSED",
            "执行方拒绝了任务，已退回，未提交文件。",
        ),
        (
            json!({"code":"PARTIAL_DELIVERY","message":"private-error-detail"}),
            "TASK_FAILED",
            "PARTIAL_DELIVERY",
            "执行方退单：只完成了部分交付。未提交文件。",
        ),
        (
            json!({"code":"TASK_FAILED","reason_code":"NEEDS_LOCAL_VERIFICATION","message":"private-error-detail"}),
            "TASK_FAILED",
            "NEEDS_LOCAL_VERIFICATION",
            "执行方退单：仍需在本机核验。未提交文件。",
        ),
    ] {
        let (_dir, app) = test_app()?;
        let mut task = fixture(4, now());
        task["internal_phase"] = json!("failed");
        task["progress"] = Value::Null;
        task["manifest"] = json!([]);
        task["error"] = cause;
        let id = task["id"].as_str().unwrap();
        app.write(|tx| tx.save_task(&task))?;
        for view in ["summary", "tail", "full"] {
            let page = rpc(&app, json!({"task_ids":[id],"view":view})).await?;
            let error = &page["result"]["structuredContent"]["tasks"][0]["error"];
            assert_eq!(
                error,
                &json!({"code":code,"reason_code":reason,"stage":"worker_release","message":preview})
            );
            assert!(!page.to_string().contains("private-error-detail"));
        }
        let recent = collect(&app, &json!({"status_filter":"recent"})).await?;
        assert_eq!(cell(&recent, 0, "task_id"), id);
        assert_eq!(cell(&recent, 0, "error_code"), code);
        assert_eq!(cell(&recent, 0, "progress_preview"), preview);
        assert!(!recent.to_string().contains("private-error-detail"));
    }
    Ok(())
}

#[tokio::test]
async fn cancellation_reason_is_exposed_only_for_local_cancelled_task_details() -> Result<()> {
    let (_dir, app) = test_app()?;
    let reason = "已核清原单，无需再保留名额";
    let mut cancelled = fixture(2, now());
    cancelled["manifest"] = json!([]);
    cancelled["queue"] = json!("release-fixture");
    cancelled["internal_phase"] = json!("queued");
    let cancelled_id = cancelled["id"].as_str().unwrap();
    let mut completed = fixture(3, now());
    completed["manifest"] = json!([]);
    completed["internal_phase"] = json!("completed");
    completed["release_reason"] = json!("stale-release-reason");
    let completed_id = completed["id"].as_str().unwrap();
    app.write(|tx| {
        tx.put(
            "acct:collect-fixture",
            &json!({
                "principal_id":"collect-fixture","queue":"release-fixture",
                "provider":"dot","enabled":true,"scopes":["read"],
            }),
        )?;
        tx.save_task(&cancelled)?;
        tx.save_task(&completed)
    })?;
    let released = crate::local::call(
        &app,
        "swarm_release",
        &json!({"task_ids":[cancelled_id],"reason":reason}),
    )
    .await?;
    assert_eq!(released["tasks"][0]["released"], true);
    for view in ["summary", "tail", "full"] {
        let mut args = json!({"task_ids":[cancelled_id, completed_id],"view":view});
        let first = collect(&app, &args).await?;
        let mut rows = first["tasks"].as_array().unwrap().clone();
        if let Some(cursor) = first["next_cursor"].as_u64() {
            assert_eq!(cursor, 1);
            args["cursor"] = json!(cursor);
            let second = collect(&app, &args).await?;
            assert!(second["next_cursor"].is_null());
            rows.extend_from_slice(second["tasks"].as_array().unwrap());
        }
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["task_id"], cancelled_id);
        assert_eq!(rows[1]["task_id"], completed_id);
        assert_eq!(rows[0]["status"], "cancelled");
        assert_eq!(rows[0]["error"]["code"], "TASK_CANCELLED");
        assert_eq!(rows[0]["release_reason"], reason);
        assert!(rows[0].get("release_reason_truncated").is_none());
        assert_eq!(rows[1]["status"], "completed");
        assert!(rows[1].get("release_reason").is_none());
    }
    let compact = collect(
        &app,
        &json!({"task_ids":[cancelled_id, completed_id],"view":"compact"}),
    )
    .await?;
    assert_eq!(compact["release_reason_preview"], json!([reason, null]));
    assert_eq!(compact["columns"].as_array().unwrap().len(), 13);
    let recent = collect(&app, &json!({"status_filter":"recent"})).await?;
    assert!(recent.get("release_reason_preview").is_none());
    let remote = crate::lifecycle::call(
        &app,
        &json!({"principal_id":"collect-fixture"}),
        "get_task",
        &json!({"task_id":cancelled_id}),
        128,
    )?;
    assert_eq!(remote["task"]["status"], "cancelled");
    assert!(remote["task"].get("release_reason").is_none());
    assert!(!remote.to_string().contains(reason));
    Ok(())
}

#[tokio::test]
async fn long_cancellation_reasons_keep_task_and_artifact_cursors_usable() -> Result<()> {
    let (_dir, app) = test_app()?;
    let reason = format!("已人工核对{}", "\u{0001}".repeat(970));
    let mut task = fixture(2, now());
    task["internal_phase"] = json!("cancelled");
    task["release_reason"] = json!(reason);
    task["manifest"] = json!(
        (0..18)
            .map(|index| json!({
                "artifact_id":format!("proof_{index}"),
                "rel_path":format!("proof_{index}.txt"), "total_bytes":1,
                "target_root":"outbox", "sha256":sha(b"p"),
            }))
            .collect::<Vec<_>>()
    );
    let mut next_task = fixture(3, now());
    next_task["manifest"] = json!([]);
    let task_id = task["id"].as_str().unwrap();
    let next_task_id = next_task["id"].as_str().unwrap();
    app.write(|tx| {
        tx.save_task(&task)?;
        tx.save_task(&next_task)
    })?;
    for view in ["summary", "tail", "full"] {
        let page = rpc(
            &app,
            json!({"task_ids":[task_id, next_task_id],"view":view,"limit":1,"verify_checksums":false}),
        )
        .await?;
        assert!(size(&page) <= 9_600);
        let body = &page["result"]["structuredContent"];
        let row = &body["tasks"][0];
        let shortened = row["release_reason"].as_str().unwrap();
        assert!(shortened.starts_with("已人工核对"));
        assert!(reason.starts_with(shortened));
        assert_eq!(row["release_reason_truncated"], true);
        let artifact_cursor = row["next_artifact_cursor"].as_u64().unwrap();
        assert!(artifact_cursor > 0 && artifact_cursor < 18);
        assert_eq!(body["next_cursor"], 1);
        let artifacts = collect(
            &app,
            &json!({"task_ids":[task_id],"view":view,"artifact_cursor":artifact_cursor,
                    "verify_checksums":false}),
        )
        .await?;
        let next = collect(
            &app,
            &json!({"task_ids":[task_id,next_task_id],"view":view,"limit":1,
                    "cursor":body["next_cursor"],"verify_checksums":false}),
        )
        .await?;
        assert_eq!(
            artifacts["tasks"][0]["manifest"][0]["artifact_id"],
            format!("proof_{artifact_cursor}")
        );
        assert_eq!(next["tasks"][0]["task_id"], next_task_id);
    }
    Ok(())
}

#[tokio::test]
async fn legacy_views_keep_object_rows_and_share_field_verification_and_activity() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    let mut task = fixture(7, at);
    task["manifest"] = json!([]);
    task["requested_runtime"] = json!({"model":"4_carbon", "mode":"task"});
    task["verified_runtime"] = json!({"model":"4_neon", "mode":"task", "effort":"max"});
    task["verification_source"] = json!("mixed");
    let sources = json!({
        "model": "worker_report", "mode": "runner_dom_verified", "effort": "runner_dom_verified"
    });
    task["verification_field_sources"] = sources;
    task["lease_expires_at"] = json!(at.saturating_sub(1));
    let id = task["id"].as_str().unwrap().to_owned();
    app.write(|tx| tx.save_task(&task))?;
    let default_view = collect(&app, &json!({"task_ids": [id]})).await?;
    assert!(default_view["tasks"][0].is_object());
    assert!(!default_view.as_object().unwrap().contains_key("rows"));
    for view in ["summary", "tail", "full"] {
        let row = task_metadata(&app, &task, &Value::Null, view == "summary", at);
        assert_eq!(row["last_activity_at"], at - 27_000);
        assert_eq!(row["idle_sec"], 27);
        assert_eq!(row["lease_remaining_sec"], 0);
        let preview = row["progress"].as_str().unwrap();
        assert!((317..=320).contains(&preview.len()));
        assert!(
            task["progress"]["summary"]
                .as_str()
                .unwrap()
                .starts_with(preview)
        );
        assert_eq!(row["verification_source"], "mixed");
        assert_eq!(row["verified_fields"], json!(["model", "mode"]));
        assert_eq!(
            row["verification_field_sources"],
            json!({
                "model": "worker_report", "mode": "runner_dom_verified"
            })
        );
        assert_eq!(
            row["verified_runtime"],
            json!({"model": "4_neon", "mode": "task"})
        );
        assert_eq!(row["runtime_mismatch"], true);
    }
    task["verified_runtime"] = Value::Null;
    task["requested_runtime"] = json!({"model":"4_neon", "mode":"task"});
    assert!(crate::lifecycle::record_observed(
        &mut task,
        &json!({"model": "4_neon", "mode": "task"}),
    ));
    let dom = task_metadata(&app, &task, &Value::Null, true, at);
    assert_eq!(dom["verification_source"], "runner_dom_verified");
    assert_eq!(dom["verified_fields"], json!(["model", "mode"]));
    task["internal_phase"] = json!("expired");
    task["manifest"] = json!([]);
    app.write(|tx| tx.save_task(&task))?;
    let expired = collect(&app, &json!({"task_ids": [id], "view": "compact"})).await?;
    assert_eq!(cell(&expired, 0, "error_code"), "LEASE_EXPIRED");
    assert!(cell(&expired, 0, "lease_remaining_sec").is_null());
    Ok(())
}

fn approval_fixture(at: u64) -> Value {
    let mut task = fixture(7, at);
    let observed = at.saturating_sub(1_000);
    task["mode"] = json!("task");
    task["manifest"] = json!([]);
    task["lease_generation"] = json!(12);
    task["progress"] = json!({"at":observed - 1,"summary":"已有进度","percent":63});
    task["runner_approval"] = json!({
        "outcome":"waiting_approval","approval_kind":"sandbox_run_command",
        "at":observed,"lease_generation":12,"detail":"approval-private-tripwire",
    });
    task
}

#[tokio::test]
async fn approval_state_and_previews_follow_the_latest_local_observation() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mut task = approval_fixture(now());
    let observed = task["runner_approval"]["at"].as_u64().unwrap();
    let id = task["id"].as_str().unwrap().to_owned();
    app.write(|tx| tx.save_task(&task))?;
    for view in ["summary", "tail", "full"] {
        let page = collect(&app, &json!({"task_ids":[id],"view":view})).await?;
        let row = &page["tasks"][0];
        assert_eq!(
            row["approval_state"],
            json!({"outcome":"waiting_approval","approval_kind":"sandbox_run_command",
                "at":observed,"auto_count":0})
        );
        assert_eq!(row["progress"], "已有进度");
        assert!(!page.to_string().contains("approval-private-tripwire"));
    }
    let compact = json!({"task_ids":[id],"view":"compact"});
    let waiting = collect(&app, &compact).await?;
    assert_eq!(
        cell(&waiting, 0, "progress_preview"),
        "等待网页确认（运行命令）"
    );

    task["runner_approval"]["outcome"] = json!("auto_approved");
    task["approval_auto_count"] = json!(1);
    app.write(|tx| tx.save_task(&task))?;
    let handled = collect(&app, &compact).await?;
    assert_eq!(
        cell(&handled, 0, "progress_preview"),
        "已自动放行云端沙箱运行命令确认"
    );

    task["progress"] = json!({"at":observed + 1,"summary":"继续核对结果","percent":70});
    app.write(|tx| tx.save_task(&task))?;
    let progressed = collect(&app, &compact).await?;
    assert_eq!(cell(&progressed, 0, "progress_preview"), "继续核对结果");
    assert_eq!(cell(&progressed, 0, "percent"), 70);
    let summary = json!({"task_ids":[id],"view":"summary"});
    let auto = collect(&app, &summary).await?;
    assert_eq!(
        auto["tasks"][0]["approval_state"],
        json!({"outcome":"auto_approved","approval_kind":"sandbox_run_command",
            "at":observed,"auto_count":1})
    );

    task["runner_approval"] = json!({
        "outcome":"waiting_approval","approval_kind":"other_confirmation",
        "at":observed + 2,"lease_generation":12
    });
    app.write(|tx| tx.save_task(&task))?;
    let waiting_again = collect(&app, &compact).await?;
    assert_eq!(
        cell(&waiting_again, 0, "progress_preview"),
        "等待网页人工确认"
    );
    task["progress"]["at"] = json!(observed + 3);
    app.write(|tx| tx.save_task(&task))?;
    let continued = collect(&app, &compact).await?;
    assert_eq!(cell(&continued, 0, "progress_preview"), "继续核对结果");
    let active = collect(&app, &summary).await?;
    assert!(active["tasks"][0].get("approval_state").is_none());
    task["runner_approval"] =
        json!({"outcome":"clear","approval_kind":null,"at":observed + 3,"lease_generation":12});
    app.write(|tx| tx.save_task(&task))?;
    let cleared = collect(&app, &compact).await?;
    assert_eq!(cell(&cleared, 0, "progress_preview"), "继续核对结果");
    let clear = collect(&app, &summary).await?;
    assert_eq!(
        clear["tasks"][0]["approval_state"],
        json!({"outcome":"clear","approval_kind":null,"at":observed + 3,"auto_count":1})
    );
    assert_eq!(
        app.read(|tx| tx.require(&format!("task:{id}")))?["runner_approval"],
        task["runner_approval"]
    );
    Ok(())
}

#[test]
fn approval_state_rejects_stale_legacy_and_invalid_observations() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = 200_000;
    let task = approval_fixture(at);
    for (pointer, value) in [
        ("/lease_generation", json!(13)),
        ("/lease_expires_at", json!(at)),
        ("/lease_expires_at", Value::Null),
        ("/internal_phase", json!("completed")),
        ("/internal_phase", json!("expired")),
        ("/internal_phase", json!("unknown_needs_reconcile")),
        ("/mode", json!("chat")),
        ("/provider", json!("dot")),
        ("/runner_approval/outcome", json!("clear")),
        ("/runner_approval/outcome", json!("unknown")),
        (
            "/runner_approval/approval_kind",
            json!("approval-private-tripwire"),
        ),
        ("/runner_approval/approval_kind", Value::Null),
        ("/runner_approval/at", json!("unexpected")),
        ("/runner_approval", Value::Null),
    ] {
        let mut invalid = task.clone();
        *invalid.pointer_mut(pointer).unwrap() = value;
        assert!(
            task_metadata(&app, &invalid, &Value::Null, true, at)
                .get("approval_state")
                .is_none(),
            "{pointer}"
        );
        assert_eq!(
            progress_preview(&invalid, at),
            progress_summary(&invalid),
            "{pointer}"
        );
    }
    let mut auto = task;
    auto["runner_approval"]["outcome"] = json!("auto_approved");
    auto["runner_approval"]["approval_kind"] = json!("other_confirmation");
    assert!(
        task_metadata(&app, &auto, &Value::Null, true, at)
            .get("approval_state")
            .is_none()
    );
    auto["runner_approval"]["approval_kind"] = json!("sandbox_run_command");
    auto["progress"]["at"] = auto["runner_approval"]["at"].clone();
    assert_eq!(progress_preview(&auto, at), Some("已有进度"));
    auto["progress"] = Value::Null;
    assert_eq!(
        progress_preview(&auto, at),
        Some("已自动放行云端沙箱运行命令确认")
    );
    auto["progress_summary"] = json!("旧版未标时的进度");
    assert_eq!(progress_preview(&auto, at), Some("旧版未标时的进度"));
    Ok(())
}

#[tokio::test]
async fn task_ids_consume_original_positions_in_every_view() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    let first = fixture(0, at);
    let second = fixture(1, at);
    let third = fixture(2, at);
    app.write(|tx| {
        for task in [&first, &second, &third] {
            tx.save_task(task)?;
        }
        Ok(())
    })?;
    let unknown = format!("task_{:032x}", 99);
    let batch = json!([
        first["id"],
        unknown,
        second["id"],
        first["id"],
        "bad/id",
        third["id"]
    ]);
    for view in ["compact", "summary", "tail", "full"] {
        for (cursor, expected_task, diagnostics, next) in [
            (
                0,
                &first["id"],
                json!({"not_found_ids": [unknown]}),
                json!(2),
            ),
            (
                2,
                &second["id"],
                json!({"duplicate_indices": [3]}),
                json!(4),
            ),
            (
                4,
                &third["id"],
                json!({"invalid_indices": [4]}),
                Value::Null,
            ),
        ] {
            let page = collect(
                &app,
                &json!({
                    "task_ids": batch, "view": view, "cursor": cursor, "limit": 2,
                    "verify_checksums": false,
                }),
            )
            .await?;
            let task_id = if view == "compact" {
                assert_eq!(page["rows"].as_array().unwrap().len(), 1);
                cell(&page, 0, "task_id")
            } else {
                assert_eq!(page["tasks"].as_array().unwrap().len(), 1);
                &page["tasks"][0]["task_id"]
            };
            assert_eq!(task_id, expected_task);
            assert_eq!(page["next_cursor"], next);
            for (key, value) in diagnostics.as_object().unwrap() {
                assert_eq!(&page[key], value);
            }
        }
    }
    let private = "fixture-private-token-like-identifier";
    let misses = collect(
        &app,
        &json!({
            "task_ids": [{}, unknown, private, first["id"]], "limit": 3, "wait_seconds": 30
        }),
    )
    .await?;
    assert_eq!(misses["tasks"], json!([]));
    assert_eq!(misses["not_found_ids"], json!([unknown]));
    assert_eq!(misses["not_found_indices"], json!([2]));
    assert_eq!(misses["invalid_indices"], json!([0]));
    assert_eq!(misses["next_cursor"], 3);
    assert!(!misses.to_string().contains(private));
    let corrupt_id = format!("task_{:032x}", 96);
    app.write(|tx| tx.put(&format!("task:{corrupt_id}"), &json!("corrupt task record")))?;
    let error = collect(&app, &json!({"task_ids": [first["id"], corrupt_id]}))
        .await
        .expect_err("a malformed ledger record is not a missing task");
    assert!(error.to_string().starts_with("CORRUPT_TASK_RECORD"));
    for args in [
        json!({"task_ids": []}),
        json!({"task_ids": {}}),
        json!({"task_ids": vec![Value::Null; 17]}),
        json!({"task_ids": [first["id"]], "iteration_group_id": GROUP}),
        json!({"task_ids": [first["id"]], "status_filter": "recent"}),
        json!({"iteration_group_id": GROUP, "status_filter": "active"}),
        json!({"iteration_group_id": GROUP, "cursor": "collect:r:00000000000000000000"}),
    ] {
        assert!(
            collect(&app, &args)
                .await
                .unwrap_err()
                .to_string()
                .starts_with("INVALID_ARGUMENT")
        );
    }
    Ok(())
}

#[tokio::test]
async fn explicit_collect_hides_speed_samples_as_missing_in_every_view() -> Result<()> {
    let (_directory, app) = test_app()?;
    let at = now();
    let mut task = fixture(0, at);
    task["manifest"] = json!([]);
    let mut sample = fixture(1, at);
    let public_shaped_id = sample["id"].clone();
    let sample_id = format!("smp_{:032x}", 1);
    sample["id"] = json!(sample_id);
    sample["purpose"] = json!("speed_sample");
    sample["iteration"] = Value::Null;
    sample["result"] = json!("hidden speed sample result");
    let mut public_shaped_sample = sample.clone();
    public_shaped_sample["id"] = public_shaped_id.clone();
    app.write(|tx| {
        for record in [&task, &sample, &public_shaped_sample] {
            tx.save_task(record)?;
        }
        Ok(())
    })?;

    let batch = json!([sample_id, task["id"], public_shaped_id, sample_id, "bad/id"]);
    for view in ["compact", "summary", "tail", "full"] {
        let single = collect(
            &app,
            &json!({"task_ids": [sample_id], "view": view, "verify_checksums": true}),
        )
        .await?;
        let missing = collect(
            &app,
            &json!({"task_ids": ["smp_missing"], "view": view, "verify_checksums": true}),
        )
        .await?;
        assert_eq!(single, missing);
        assert_eq!(single["not_found_indices"], json!([0]));
        assert!(single["next_cursor"].is_null());
        assert!(!single.to_string().contains(&sample_id));

        let page = collect(
            &app,
            &json!({"task_ids": batch, "view": view, "limit": 3, "verify_checksums": true}),
        )
        .await?;
        if view == "compact" {
            assert_eq!(page["rows"].as_array().map(Vec::len), Some(1));
            assert_eq!(cell(&page, 0, "task_id"), &task["id"]);
        } else {
            assert_eq!(page["tasks"].as_array().map(Vec::len), Some(1));
            assert_eq!(page["tasks"][0]["task_id"], task["id"]);
        }
        assert_eq!(page["not_found_indices"], json!([0]));
        assert_eq!(page["not_found_ids"], json!([public_shaped_id]));
        assert_eq!(page["next_cursor"], 3);

        let rest = collect(
            &app,
            &json!({"task_ids": batch, "view": view, "cursor": page["next_cursor"]}),
        )
        .await?;
        let items = if view == "compact" { "rows" } else { "tasks" };
        assert_eq!(rest[items], json!([]));
        assert_eq!(rest["duplicate_indices"], json!([3]));
        assert_eq!(rest["invalid_indices"], json!([4]));
        assert!(rest["next_cursor"].is_null());
    }
    Ok(())
}

#[tokio::test]
async fn expired_collect_returns_verified_files_for_old_and_new_error_codes() -> Result<()> {
    let (_directory, app) = test_app()?;
    let mut expired = fixture(0, now());
    let id = expired["id"]
        .as_str()
        .context("fixture task id")?
        .to_owned();
    let outbox = app.root().join("workspaces").join(&id).join("outbox");
    std::fs::create_dir_all(&outbox)?;
    let path = outbox.join("proof.txt");
    let contents = b"committed proof";
    std::fs::write(&path, contents)?;
    let mut permissions = std::fs::metadata(&path)?.permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&path, permissions)?;

    let digest = sha(contents);
    let label = "租约到期（已有成品可取回）";
    expired["internal_phase"] = json!("expired");
    expired["manifest"] = json!([{
        "artifact_id": "artifact_00000000000000000000000000000000", "rel_path": "proof.txt",
        "target_root": "outbox", "sha256": digest, "total_bytes": contents.len(),
    }]);
    for saved_code in ["LEASE_EXPIRED", "LEASE_EXPIRED_WITH_ARTIFACTS"] {
        expired["error"] = json!({"code": saved_code});
        app.write(|tx| tx.save_task(&expired))?;
        for view in ["summary", "tail", "full"] {
            let reply = collect(&app, &json!({"task_ids": [id], "view": view})).await?;
            let row = &reply["tasks"][0];
            assert_eq!(row["status"], "expired");
            assert_eq!(row["internal_phase"], "expired");
            assert_eq!(row["error"]["code"], "LEASE_EXPIRED_WITH_ARTIFACTS");
            assert_eq!(row["error"]["message"], label);
            assert_eq!(row["manifest"][0]["rel_path"], "proof.txt");
            assert_eq!(row["manifest"][0]["sha256"], digest);
            assert_eq!(row["manifest"][0]["checksum_verified"], true);
        }
        let compact = collect(&app, &json!({"task_ids": [id], "view": "compact"})).await?;
        assert_eq!(
            cell(&compact, 0, "error_code"),
            "LEASE_EXPIRED_WITH_ARTIFACTS"
        );
        assert_eq!(cell(&compact, 0, "progress_preview"), label);
    }
    let recent = collect(&app, &json!({"status_filter": "recent"})).await?;
    assert_eq!(cell(&recent, 0, "progress_preview"), label);

    #[cfg(windows)]
    {
        let mut permissions = std::fs::metadata(&path)?.permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&path, permissions)?;
    }
    std::fs::remove_file(path)?;
    assert!(collect(&app, &json!({"task_ids": [id]})).await.is_err());
    Ok(())
}

#[tokio::test]
async fn summary_keeps_cjk_text_and_many_hashed_files_with_independent_cursors() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    let mut first = fixture(0, at);
    let mut second = fixture(1, at);
    let id = first["id"].as_str().unwrap().to_owned();
    let content = "核对交卷文件并记录校验结果".repeat(120);
    first["name"] = json!("跨页中文验收");
    first["iteration"] = Value::Null;
    first["internal_phase"] = json!("completed");
    first["result"] = json!(content);
    first["result_id"] = json!("fixture-result-id");
    first["gateway_visible_bytes_in"] = json!(88);
    first["gateway_visible_bytes_out"] = json!(44);
    second["manifest"] = json!([]);
    let outbox = app.root().join("workspaces").join(&id).join("outbox");
    std::fs::create_dir_all(&outbox)?;
    let mut manifest = Vec::new();
    for index in 0..18 {
        let path = format!("part-{index:02}.txt");
        let body = format!("proof {index}");
        let file = outbox.join(&path);
        std::fs::write(&file, &body)?;
        let mut permissions = std::fs::metadata(&file)?.permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&file, permissions)?;
        manifest.push(json!({
            "artifact_id": format!("artifact_{index:032x}"), "rel_path": path,
            "target_root": "outbox", "mime_type": "text/plain",
            "sha256": sha(&body), "total_bytes": body.len(),
        }));
    }
    first["manifest"] = json!(manifest);
    app.write(|tx| {
        tx.save_task(&first)?;
        tx.save_task(&second)
    })?;
    let oversized = rpc_with_id(
        &app,
        json!({"task_ids": [id, second["id"]], "limit": 1}),
        json!("较长请求号🧪".repeat(32)),
    )
    .await?;
    let long_page = &oversized["result"]["structuredContent"];
    assert_eq!(long_page["tasks"][0]["task_id"], id);
    assert_eq!(long_page["next_cursor"], 1);
    let count = long_page["tasks"][0]["manifest"].as_array().unwrap().len();
    assert!(count > 0 && long_page["tasks"][0]["next_artifact_cursor"] == count);
    assert!(size(&oversized) <= 9_600);
    let reply = rpc(&app, json!({"task_ids": [id, second["id"]], "limit": 1})).await?;
    assert!(size(&reply) <= 9_600);
    let page = &reply["result"]["structuredContent"];
    assert_eq!(
        serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap())?,
        *page
    );
    assert_eq!(page["next_cursor"], 1);
    let row = &page["tasks"][0];
    assert_eq!(row["task_id"], id);
    assert_eq!(row["artifact_count"], 18);
    assert_eq!(row["usage_compact"], true);
    assert_eq!(row["usage"]["gateway_visible_bytes_in"], 88);
    assert!(row["usage"].get("usage_basis").is_none());
    let preview = row["result"].as_str().unwrap();
    assert!((320..=360).contains(&preview.chars().count()) && content.starts_with(preview));
    assert_eq!(row["result_truncated"], true);
    assert_eq!(row["result_ref"]["sha256"], sha(&content));
    assert_eq!(row["result_ref"]["bytes"], content.len());
    let cached = app.root().join(row["result_ref"]["path"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(cached)?, content);
    let mut observed = row["manifest"].as_array().unwrap().len();
    assert!(
        (8..18).contains(&observed),
        "{observed} artifacts, {} wire bytes, {} metadata bytes",
        size(&reply),
        size(row) - size(&row["manifest"]) - size(&row["result"])
    );
    assert_eq!(row["next_artifact_cursor"], observed);
    for (index, artifact) in row["manifest"].as_array().unwrap().iter().enumerate() {
        assert_eq!(artifact["sha256"], manifest[index]["sha256"]);
        assert_eq!(artifact["checksum_verified"], true);
    }
    let next = collect(
        &app,
        &json!({
            "task_ids": [id, second["id"]], "cursor": page["next_cursor"], "limit": 1,
        }),
    )
    .await?;
    assert_eq!(next["tasks"][0]["task_id"], second["id"]);
    assert!(next["next_cursor"].is_null());
    while observed < manifest.len() {
        let next = collect(
            &app,
            &json!({
                "task_ids": [id], "artifact_cursor": observed, "verify_checksums": false,
            }),
        )
        .await?;
        let row = &next["tasks"][0];
        assert!(next["next_cursor"].is_null());
        let artifacts = row["manifest"].as_array().unwrap();
        assert!(!artifacts.is_empty());
        for artifact in artifacts {
            assert_eq!(artifact["sha256"], manifest[observed]["sha256"]);
            assert_eq!(artifact["rel_path"], manifest[observed]["rel_path"]);
            assert!(artifact["checksum_verified"].is_null());
            observed += 1;
        }
        let cursor = row["next_artifact_cursor"].as_u64();
        assert_eq!(
            cursor,
            (observed < manifest.len()).then_some(observed as u64)
        );
    }
    #[cfg(windows)]
    for entry in &manifest {
        let file = outbox.join(entry["rel_path"].as_str().unwrap());
        let mut permissions = std::fs::metadata(&file)?.permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&file, permissions)?;
    }
    std::fs::remove_file(outbox.join("part-17.txt"))?;
    assert!(collect(&app, &json!({"task_ids": [id]})).await.is_err());
    Ok(())
}

#[tokio::test]
async fn anonymous_slot_is_read_only_and_gemini_hint_is_not_runtime_evidence() -> Result<()> {
    let (directory, app) = test_app()?;
    let mut task = fixture(10, now());
    task["slot_id"] = json!("private-account-id");
    task["lease_hash"] = json!("private-lease-hash");
    task["manifest"] = json!([]);
    task["mode"] = json!("task");
    task["requested_runtime"] = json!({"model": "4_carbon", "mode": "task", "subagent_count": 1});
    task["verified_runtime"] = json!({"model": "4_carbon", "mode": "task", "subagent_count": 3});
    task["verification_source"] = json!("worker_report");
    let auto = json!({"kind": "auto", "max": 10});
    task["gemini_parallelism"] = auto.clone();
    let id = task["id"].as_str().unwrap();
    let expected_alias = app.write(|tx| {
        tx.ensure_slot_alias("gemini_web", "private-account-id")?;
        tx.save_task(&task)?;
        tx.put(
            &format!("usage:{id}"),
            &json!({
                "slot_id": "private-account-id", "requested_runtime": {"subagent_count": 1},
            }),
        )?;
        tx.slot_alias(&task)?
            .context("fixture failed to assign an anonymous slot")
    })?;
    for view in ["summary", "tail", "full", "compact"] {
        let reply = rpc(&app, json!({"task_ids": [id], "view": view})).await?;
        let page = &reply["result"]["structuredContent"];
        assert!(!reply.to_string().contains("private-account-id"));
        assert!(!reply.to_string().contains("private-lease-hash"));
        if view == "compact" {
            assert_eq!(cell(page, 0, "slot_alias"), expected_alias.as_str());
            assert_eq!(page["gemini_parallelism"], json!([auto]));
        } else {
            let row = &page["tasks"][0];
            assert_eq!(row["slot_alias"], expected_alias.as_str());
            assert_eq!(row["gemini_parallelism"], auto);
            assert!(row["requested_runtime"]["subagent_count"].is_null());
            assert!(row["usage"]["requested_runtime"]["subagent_count"].is_null());
            assert!(row["usage"]["slot_id"].is_null());
            assert_eq!(row["verified_runtime"]["subagent_count"], 3);
            assert_eq!(row["runtime_mismatch"], false);
        }
    }
    assert!(app.read(|tx| tx.require(&format!("task:{id}")))?["slot_alias"].is_null());
    drop(app);
    let restarted = App::open(
        directory.path(),
        json!({"logical_ingress_urls":["https://gateway.example.com"]}),
    )?;
    restarted.write(|tx| tx.ensure_slot_alias("gemini_web", "another-private-account"))?;
    let hint = json!({"kind": "hint", "max": 8});
    restarted.write(|tx| {
        let mut stored = tx.require(&format!("task:{id}"))?;
        stored["gemini_parallelism"] = hint.clone();
        stored["requested_runtime"]["subagent_count"] = json!(8);
        tx.save_task(&stored)
    })?;
    let page = collect(&restarted, &json!({"task_ids": [id]})).await?;
    let row = &page["tasks"][0];
    assert_eq!(row["slot_alias"], expected_alias);
    assert_eq!(row["gemini_parallelism"], hint);
    assert_eq!(row["requested_runtime"]["subagent_count"], 8);
    assert_eq!(row["verified_runtime"]["subagent_count"], 3);
    assert_eq!(row["runtime_mismatch"], false);
    Ok(())
}
