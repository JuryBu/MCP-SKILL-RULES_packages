use super::{DEFAULT_BYTES, collect, size, task_view};
use crate::{App, now, test_app};
use anyhow::{Context, Result};
use serde_json::{Value, json};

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
    let request = json!({
        "jsonrpc": "2.0", "id": "request-".repeat(8), "method": "tools/call",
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

#[tokio::test]
async fn compact_keeps_sixteen_tasks_inline_in_the_raw_local_rpc() -> Result<()> {
    let (_dir, app) = test_app()?;
    let at = now();
    app.write(|tx| {
        for index in 0..18 {
            tx.save_task(&fixture(index, at))?;
        }
        Ok(())
    })?;
    let reply = rpc(
        &app,
        json!({"iteration_group_id": GROUP, "view": "compact"}),
    )
    .await?;
    let page = &reply["result"]["structuredContent"];
    assert!(size(&reply) < 4 * 1024);
    assert!(size(page) < DEFAULT_BYTES);
    assert_eq!(reply["result"]["isError"], false);
    assert_eq!(
        serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap())?,
        *page
    );
    assert_eq!(page["rows"].as_array().unwrap().len(), 16);
    assert_eq!(page["next_cursor"], 16);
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
        assert!(!name.is_empty() && task["name"].as_str().unwrap().starts_with(name));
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
    assert!(preview.contains('"') && preview.contains('😀'));
    assert!(
        fixture(16, at)["progress"]["summary"]
            .as_str()
            .unwrap()
            .starts_with(preview)
    );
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
            task["lease_expires_at"] = json!(u64::MAX);
            task["last_heartbeat_at"] = json!(u64::MAX);
            tx.save_task(&task)?;
        }
        Ok(())
    })?;
    let mut observed = 0;
    loop {
        let reply = rpc(
            &app,
            json!({"task_ids": ids, "view": "compact", "cursor": observed, "limit": 16}),
        )
        .await?;
        assert!(size(&reply) < 4 * 1024);
        let page = &reply["result"]["structuredContent"];
        let count = page["rows"].as_array().unwrap().len();
        assert!((1..ids.len()).contains(&count));
        for row in 0..count {
            assert_eq!(cell(page, row, "task_id"), ids[observed + row].as_str());
            assert_eq!(cell(page, row, "revision").as_u64(), Some(u64::MAX));
            assert_eq!(cell(page, row, "idle_sec"), 0);
            assert!(cell(page, row, "lease_remaining_sec").as_u64().unwrap() > 1_800);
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
        let row = task_view(&app, &task, &Value::Null, view, false, 0, at)?;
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
    let dom = task_view(&app, &task, &Value::Null, "summary", false, 0, at)?;
    assert_eq!(dom["verification_source"], "runner_dom_verified");
    assert_eq!(dom["verified_fields"], json!(["model", "mode"]));
    task["internal_phase"] = json!("expired");
    app.write(|tx| tx.save_task(&task))?;
    let expired = collect(&app, &json!({"task_ids": [id], "view": "compact"})).await?;
    assert_eq!(cell(&expired, 0, "error_code"), "LEASE_EXPIRED");
    assert!(cell(&expired, 0, "lease_remaining_sec").is_null());
    Ok(())
}
