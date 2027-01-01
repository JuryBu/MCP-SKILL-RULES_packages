use super::{DEFAULT_BYTES, call, size, tools};
use crate::{App, active, now, phase, sha, test_app, token};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

mod defaults;
mod effort;
mod scheduling;

const MODEL: &str = "dot-test-model";
const PROMPT: &str = "返回一行测试结果";

async fn dot(app: &App, id: &str, soft: u64, hard: u64) -> Result<Value> {
    call(app, "pool_manage", &json!({
        "action": "add_account", "principal_id": id, "provider": "dot", "queue": "test-queue",
        "models": [MODEL], "scopes": ["read", "work", "subscribe"], "soft_cap": soft, "hard_cap": hard,
    })).await
}

fn spawn_request() -> Value {
    json!({ "provider": "dot", "model": MODEL, "prompt": PROMPT })
}

fn task_id(response: &Value) -> Result<&str> {
    crate::text(response, "task_id")
}

fn stored(app: &App, id: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{id}")))
}

fn advance(app: &App, id: &str, next: &str) -> Result<()> {
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["internal_phase"] = json!(next);
        super::revise(&mut task)?;
        tx.save_task(&task)
    })
}

fn code(result: Result<Value>, expected: &str) {
    let error = result.expect_err("操作本应返回业务错误");
    assert_eq!(error.to_string().split_whitespace().next(), Some(expected));
}

#[tokio::test]
async fn dashboard_keeps_unresolved_work_out_of_history_until_terminal() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "hidden-account", 3, 6).await?;
    let receipt = call(&app, "swarm_spawn", &spawn_request()).await?;
    let id = task_id(&receipt)?;
    advance(&app, id, "unknown_needs_reconcile")?;
    let snapshot = || super::dashboard::snapshot(&app, "all", 0, "all", false);
    let before = snapshot()?;
    assert_eq!(before["providers"]["dot"]["unknown_needs_reconcile"], 1);
    assert_eq!(before["active"][0]["phase"], "unknown_needs_reconcile");
    assert_eq!(before["active"][0]["account"], before["accounts"][0]["id"]);
    assert_eq!(before["history"]["total"], 0);
    advance(&app, id, "failed")?;
    let after = snapshot()?;
    assert_eq!(after["active"], json!([]));
    assert_eq!(after["history"]["total"], 1);
    assert_eq!(after["history"]["rows"][0]["requested_model"], MODEL);
    assert!(after["history"]["rows"][0]["model"].is_null());
    assert_eq!(after["history"]["rows"][0]["id"], before["active"][0]["id"]);
    assert_eq!(
        after["history"]["rows"][0]["account"],
        before["active"][0]["account"]
    );
    for marker in [id, PROMPT, "hidden-account"] {
        assert!(!before.to_string().contains(marker) && !after.to_string().contains(marker));
    }
    Ok(())
}

#[tokio::test]
async fn explicit_scope_replacement_preserves_account_and_existing_static_limit() -> Result<()> {
    let (_directory, app) = test_app()?;
    let raw = token();
    call(
        &app,
        "pool_manage",
        &json!({
            "action":"add_account","provider":"gemini_web","principal_id":"fixture-web",
            "queue":"existing","scopes":["read","work"],"models":["4_neon"],"static_token":raw
        }),
    )
    .await?;
    let key = "acct:fixture-web";
    let mut previous = app.read(|tx| tx.require(key))?;
    let update = json!({"action":"set_account_scopes","principal_id":"fixture-web"});
    code(call(&app, "pool_manage", &update).await, "INVALID_ARGUMENT");
    for invalid in [
        json!(null),
        json!("read"),
        json!(["read", "read"]),
        json!(["other"]),
    ] {
        let mut args = update.clone();
        args["scopes"] = invalid;
        code(call(&app, "pool_manage", &args).await, "INVALID_ARGUMENT");
    }
    assert_eq!(app.read(|tx| tx.require(key))?, previous);
    let mut args = update;
    args["scopes"] = json!(["work", "read", "subscribe"]);
    let result = call(&app, "pool_manage", &args).await?;
    assert_eq!(result["previous_scopes"], previous["scopes"]);
    assert_eq!(result["scopes"], json!(["read", "subscribe", "work"]));
    assert!(!result.to_string().contains(&raw));
    previous["scopes"] = result["scopes"].clone();
    assert_eq!(app.read(|tx| tx.require(key))?, previous);
    assert_eq!(
        crate::auth::authenticate(&app, &raw)?["scopes"],
        json!(["read", "work"])
    );
    args["scopes"] = json!([]);
    call(&app, "pool_manage", &args).await?;
    assert!(crate::auth::authenticate(&app, &raw).is_err());
    Ok(())
}

#[test]
fn publishes_six_object_schemas() -> Result<()> {
    let schema = tools();
    let tools = schema
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("工具目录不是数组"))?;
    assert_eq!(tools.len(), 6);
    for (tool, expected) in tools.iter().zip([
        "pool_status",
        "swarm_spawn",
        "swarm_send",
        "swarm_collect",
        "swarm_release",
        "pool_manage",
    ]) {
        assert_eq!(tool["name"], expected);
        assert_eq!(tool["inputSchema"]["type"], "object");
    }
    Ok(())
}

#[tokio::test]
async fn bad_second_input_retracts_only_new_copies() -> Result<()> {
    let (_directory, app) = test_app()?;
    dot(&app, "test-dot", 2, 3).await?;
    let files = tempfile::tempdir()?;
    let original = files.path().join("original.bin");
    let missing = files.path().join("missing.bin");
    std::fs::write(&original, b"source")?;
    let mut request = spawn_request();
    request["attachments"] = json!([{"path":original,"rel_path":"tmp/new.bin"},missing]);
    assert!(call(&app, "swarm_spawn", &request).await.is_err());
    assert!(app.read(|tx| tx.active_tasks())?.is_empty());
    assert_eq!(std::fs::read_dir(app.root().join("workspaces"))?.count(), 0);
    request["attachments"] = json!([original]);
    let receipt = call(&app, "swarm_spawn", &request).await?;
    let id = task_id(&receipt)?;
    let inbox = app.root().join("workspaces").join(id).join("inbox");
    let failed = call(
        &app,
        "swarm_send",
        &json!({"task_id":id,"message":"追加",
        "attachments":[{"path":original,"alias":"new.bin"},missing]}),
    )
    .await;
    assert!(failed.is_err());
    assert!(!inbox.join("new.bin").exists());
    assert_eq!(std::fs::read(inbox.join("original.bin"))?, b"source");
    assert_eq!(std::fs::read(original)?, b"source");
    Ok(())
}

#[tokio::test]
async fn local_tools_list_jsonrpc_envelope_is_below_9900_bytes() -> Result<()> {
    let (_dir, app) = test_app()?;
    let request = br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    let response = crate::rpc::process(&app, None, request)
        .await
        .ok_or_else(|| anyhow::anyhow!("本地工具列表没有 JSON-RPC 回包"))?;
    assert_eq!(response["jsonrpc"], "2.0");
    assert_eq!(
        response["result"]["tools"].as_array().map(Vec::len),
        Some(6)
    );
    let bytes = serde_json::to_vec(&response)?.len();
    assert!(bytes < 9_900, "含 JSON-RPC 头的本地工具列表为 {bytes} 字节");
    Ok(())
}

#[tokio::test]
async fn cap_is_reserved_by_queued_and_unknown_tasks_and_batch_rolls_back() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "test-dot", 2, 3).await?;
    let args = json!({ "provider": "dot", "model": MODEL, "prompt": PROMPT,
        "subagent_count": 2, "idempotency_key": "测试派单幂等键" });
    let first = call(&app, "swarm_spawn", &args).await?;
    let id = task_id(&first)?;
    assert_eq!(call(&app, "swarm_spawn", &args).await?, first);
    let mut different = args.clone();
    different["prompt"] = json!("不同的测试内容");
    code(
        call(&app, "swarm_spawn", &different).await,
        "IDEMPOTENCY_CONFLICT",
    );
    let pair = json!({ "workers": [spawn_request(), spawn_request()] });
    code(call(&app, "swarm_spawn", &pair).await, "NO_FREE_SLOTS");
    let held = app.read(|tx| tx.active_tasks())?;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0]["id"], id);
    advance(&app, id, "unknown_needs_reconcile")?;
    code(call(&app, "swarm_spawn", &pair).await, "NO_FREE_SLOTS");
    code(
        call(
            &app,
            "swarm_release",
            &json!({ "task_ids": [id], "cancel_running": true }),
        )
        .await,
        "UNKNOWN_NEEDS_RECONCILE",
    );
    let forced =
        json!({ "task_ids": [id], "force_reconcile": true, "reason": "确认测试任务未发送" });
    assert_eq!(
        call(&app, "swarm_release", &forced).await?["tasks"][0]["released"],
        true
    );
    assert_eq!(
        call(&app, "swarm_release", &forced).await?["tasks"][0]["released"],
        false
    );
    let closed = stored(&app, id)?;
    assert!(!active(&closed));
    assert!(closed["reconciled_at"].is_u64());
    assert_eq!(
        call(&app, "swarm_spawn", &pair).await?["tasks"]
            .as_array()
            .map(Vec::len),
        Some(2)
    );
    Ok(())
}

#[tokio::test]
async fn three_counts_and_runner_memory_are_not_inferred_from_slot_holders() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "test-dot", 4, 6).await?;
    let fixture = call(
        &app,
        "swarm_spawn",
        &json!({ "workers": vec![spawn_request(); 4] }),
    )
    .await?;
    let tasks = fixture["tasks"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("缺少任务列表"))?;
    for (task, next) in tasks[1..].iter().zip([
        "lease_reserved",
        "claimed_by_model",
        "unknown_needs_reconcile",
    ]) {
        advance(&app, task_id(task)?, next)?;
    }
    call(&app, "pool_manage", &json!({ "action": "add_account", "provider": "gemini_web",
        "principal_id": "test-gemini", "queue": "web-test", "scopes": ["work"], "models": ["4_neon"] })).await?;
    call(
        &app,
        "pool_manage",
        &json!({ "action": "pair_runner",
        "runner_id": "test-runner", "machine_role": "training", "slots": ["test-gemini"] }),
    )
    .await?;
    app.write(|tx| {
        tx.put(
            "runner:test-runner",
            &json!({
                "heartbeat_seq": 1, "online_until": now() + 60000, "avail_ram_mb": 4096,
                "slots": [{"slot_id": "test-gemini", "state": "ready"}], "admit_new_dispatch": true,
                "counters": {"browser_active_pages": 2},
            }),
        )
    })?;
    let result = call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let dot = &result["providers"]["dot"];
    assert_eq!(dot["queued"], 2);
    assert_eq!(dot["waiting_queue"], 1);
    assert_eq!(dot["lease_reserved"], 1);
    assert_eq!(dot["cloud_in_flight"], 1);
    assert_eq!(dot["unknown_needs_reconcile"], 1);
    assert_eq!(dot["held_units"], 4);
    assert_eq!(dot["hard_free"], 2);
    assert_eq!(dot["browser_active_pages"], 0);
    assert_eq!(result["providers"]["gemini_web"]["browser_active_pages"], 2);
    assert_eq!(result["providers"]["gemini_web"]["cloud_in_flight"], 0);
    assert_eq!(result["runners"][0]["avail_ram_mb"], 4096);
    assert!(size(&result) < DEFAULT_BYTES);
    Ok(())
}

#[tokio::test]
async fn repeated_send_does_not_append_or_advance_revision() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "test-dot", 2, 3).await?;
    let first = call(&app, "swarm_spawn", &spawn_request()).await?;
    let id = task_id(&first)?;
    let original = stored(&app, id)?;
    let args =
        json!({ "task_id": id, "message": "追加第一条", "idempotency_key": "测试续聊幂等键" });
    let receipt = call(&app, "swarm_send", &args).await?;
    assert_eq!(receipt["message_seq"], 1);
    assert_eq!(receipt["queued_at_acceptance"], true);
    assert!(crate::text(&receipt, "delivery_note")?.contains("已排队，尚未交付"));
    assert_eq!(call(&app, "swarm_send", &args).await?, receipt);
    let saved = stored(&app, id)?;
    assert_eq!(
        saved["revision"].as_u64(),
        original["revision"].as_u64().map(|revision| revision + 1)
    );
    assert_eq!(saved["steers"].as_array().map(Vec::len), Some(1));
    assert_eq!(phase(&saved), phase(&original));
    code(
        call(
            &app,
            "swarm_send",
            &json!({ "task_id": id, "message": "改了原消息",
        "idempotency_key": "测试续聊幂等键" }),
        )
        .await,
        "IDEMPOTENCY_CONFLICT",
    );
    let next = call(
        &app,
        "swarm_send",
        &json!({ "task_id": id, "message": "追加第二条" }),
    )
    .await?;
    assert_eq!(next["message_seq"], 2);
    advance(&app, id, "send_permitted_unclaimed")?;
    code(
        call(&app, "swarm_release", &json!({ "task_ids": [id] })).await,
        "TASK_RUNNING",
    );
    assert_eq!(
        call(
            &app,
            "swarm_release",
            &json!({ "task_ids": [id], "cancel_running": true })
        )
        .await?["tasks"][0]["status"],
        "cancelled"
    );
    assert_eq!(call(&app, "swarm_send", &args).await?, receipt);
    Ok(())
}

#[tokio::test]
async fn cooldown_does_not_block_another_compatible_account() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "test-first", 1, 3).await?;
    dot(&app, "test-other", 2, 4).await?;
    let cooldown = now() + 120000;
    call(
        &app,
        "pool_manage",
        &json!({ "action": "set_account_state",
        "principal_id": "test-first", "state": "cooldown", "cooldown_until": cooldown }),
    )
    .await?;
    let first = call(&app, "swarm_spawn", &spawn_request()).await?;
    assert_eq!(stored(&app, task_id(&first)?)?["slot_id"], "test-other");
    call(
        &app,
        "pool_manage",
        &json!({ "action": "set_account_state",
        "principal_id": "test-other", "cooldown_until": cooldown + 20000 }),
    )
    .await?;
    code(
        call(&app, "swarm_spawn", &spawn_request()).await,
        "ACCOUNT_COOLDOWN",
    );
    let state = call(&app, "pool_status", &json!({ "include_usage": false })).await?;
    assert_eq!(
        state["providers"]["dot"]["earliest_cooldown_until"],
        cooldown
    );
    Ok(())
}

#[tokio::test]
async fn model_aliases_and_gemini_effort_and_offline_checks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = App::open(
        dir.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.test"], "model_aliases": { "dot": { "试用": MODEL, "Test Alias": MODEL } }
        }),
    )?;
    dot(&app, "test-dot", 2, 3).await?;
    let task = call(
        &app,
        "swarm_spawn",
        &json!({ "model": "TEST-ALIAS", "prompt": PROMPT, "effort": "max" }),
    )
    .await?;
    let saved = stored(&app, task_id(&task)?)?;
    assert_eq!(saved["requested_runtime"]["model"], MODEL);
    assert_eq!(saved["requested_runtime"]["effort"], "max");
    assert!(saved["verified_runtime"].is_null());
    let request = json!({ "model": "试用", "prompt": PROMPT });
    let translated = call(&app, "swarm_spawn", &request).await?;
    assert_eq!(stored(&app, task_id(&translated)?)?["model"], MODEL);
    code(
        call(
            &app,
            "swarm_spawn",
            &json!({ "model": "4 Neon", "prompt": PROMPT, "effort": "max" }),
        )
        .await,
        "EFFORT_UNSUPPORTED_FOR_PROVIDER",
    );
    call(&app, "pool_manage", &json!({ "action": "add_account", "provider": "gemini_web",
        "principal_id": "test-gemini", "queue": "web-test", "scopes": ["work"], "models": ["4_neon"] })).await?;
    code(
        call(
            &app,
            "swarm_spawn",
            &json!({ "model": "Neon", "prompt": PROMPT }),
        )
        .await,
        "RUNNER_OFFLINE",
    );
    Ok(())
}

#[tokio::test]
async fn private_dot_defaults_only_fill_omissions_for_the_selected_model() -> Result<()> {
    let root = tempfile::tempdir()?;
    let app = App::open(
        root.path(),
        json!({
            "logical_ingress_urls":["https://gateway.example.com"],
            "model_aliases":{"dot":{"alternate":MODEL}},
            "dot_defaults":{"model":MODEL,"effort":"persistent"}
        }),
    )?;
    call(&app,"pool_manage",&json!({"action":"add_account","provider":"dot","queue":"test-queue",
        "principal_id":"test-dot","scopes":["read","work","subscribe"],"models":[MODEL,"other-model"],"soft_cap":6,"hard_cap":6})).await?;
    let automatic = json!({"prompt":PROMPT,"idempotency_key":"default-test"});
    let first = call(&app, "swarm_spawn", &automatic).await?;
    assert_eq!(first, call(&app, "swarm_spawn", &automatic).await?);
    let row = stored(&app, task_id(&first)?)?;
    assert_eq!(row["provider"], "dot");
    assert_eq!(row["requested_runtime"]["model"], MODEL);
    assert_eq!(row["requested_runtime"]["effort"], "persistent");
    assert!(row["verified_runtime"].is_null());
    for (args, effort) in [
        (
            json!({"prompt":PROMPT,"model":"alternate"}),
            json!("persistent"),
        ),
        (
            json!({"prompt":PROMPT,"provider":"dot","effort":"high"}),
            json!("high"),
        ),
        (json!({"prompt":PROMPT,"model":"other-model"}), Value::Null),
    ] {
        let receipt = call(&app, "swarm_spawn", &args).await?;
        assert_eq!(stored(&app, task_id(&receipt)?)?["effort"], effort);
    }
    code(
        call(
            &app,
            "swarm_spawn",
            &json!({"prompt":PROMPT,"model":"unsupported-model"}),
        )
        .await,
        "MODEL_UNAVAILABLE",
    );
    let (_plain, other) = test_app()?;
    code(
        call(&other, "swarm_spawn", &json!({"prompt":PROMPT})).await,
        "INVALID_ARGUMENT",
    );
    Ok(())
}

#[tokio::test]
async fn batch_reserves_constrained_model_first_but_preserves_worker_order() -> Result<()> {
    let (_dir, app) = test_app()?;
    for (id, models) in [
        ("test-first", vec!["shared-test-model", "only-test-model"]),
        ("test-second", vec!["shared-test-model"]),
    ] {
        call(
            &app,
            "pool_manage",
            &json!({ "action": "add_account",
                "principal_id": id, "provider": "dot", "queue": "test-queue",
                "scopes": ["work"], "soft_cap": 1, "hard_cap": 1, "models": models,
            }),
        )
        .await?;
    }
    let response = call(
        &app,
        "swarm_spawn",
        &json!({ "provider": "dot", "prompt": PROMPT,
            "workers": [{"model": "shared-test-model"}, {"model": "only-test-model"}],
        }),
    )
    .await?;
    let first = stored(&app, task_id(&response["tasks"][0])?)?;
    let second = stored(&app, task_id(&response["tasks"][1])?)?;
    assert_eq!(first["slot_id"], "test-second");
    assert_eq!(second["slot_id"], "test-first");
    assert_eq!(first["name"], "swarm-1");
    assert_eq!(second["name"], "swarm-2");
    assert!(first["cursor"].as_u64() < second["cursor"].as_u64());
    Ok(())
}

#[tokio::test]
async fn account_uses_explicit_scopes_and_only_persists_the_static_token_hash() -> Result<()> {
    let (_dir, app) = test_app()?;
    let raw = token();
    let mut args = json!({ "action": "add_account", "principal_id": "test-dot", "provider": "dot",
        "queue": "test-queue", "static_token": raw, "models": [MODEL] });
    code(call(&app, "pool_manage", &args).await, "SCOPE_REQUIRED");
    args["scopes"] = json!(["read", "work", "subscribe"]);
    let result = call(&app, "pool_manage", &args).await?;
    assert!(!result.to_string().contains(&raw));
    let hash_record = app.read(|tx| tx.require(&format!("static:{}", sha(&raw))))?;
    assert_eq!(hash_record, json!({ "principal_id": "test-dot" }));
    let issuance = call(
        &app,
        "pool_manage",
        &json!({ "action": "issue_oauth_otp", "principal_id": "test-dot" }),
    )
    .await?;
    ensure!(
        issuance["otp"]
            .as_str()
            .is_some_and(|value| !value.is_empty()),
        "未返回一次性审批码"
    );
    assert!(
        issuance["expires_at"]
            .as_u64()
            .is_some_and(|expiry| expiry > now())
    );
    Ok(())
}

#[tokio::test]
async fn logical_ingress_setter_rejects_unapproved_target_shapes_without_connecting() -> Result<()>
{
    let (_dir, app) = test_app()?;
    for endpoint in [
        "http://test.example.com",
        "https://test.example.com/private",
        "https://localhost",
    ] {
        code(
            call(
                &app,
                "pool_manage",
                &json!({ "action": "set_ingress",
            "logical_ingress_urls": [endpoint] }),
            )
            .await,
            "INVALID_INGRESS",
        );
    }
    let configured = call(
        &app,
        "pool_manage",
        &json!({ "action": "set_ingress",
        "logical_ingress_urls": ["https://test.example.com/"] }),
    )
    .await?;
    assert_eq!(configured["ingress_count"], 1);
    let saved = app.read(|tx| tx.require("config:ingress"))?;
    assert_eq!(saved, json!(["https://test.example.com"]));
    assert!(!configured.to_string().contains("example.com"));
    let empty = call(
        &app,
        "pool_manage",
        &json!({ "action": "set_ingress", "logical_ingress_urls": [] }),
    )
    .await?;
    assert_eq!(empty["ingress_count"], 0);
    dot(&app, "test-dot", 1, 2).await?;
    code(
        call(&app, "swarm_spawn", &spawn_request()).await,
        "INGRESS_UNHEALTHY",
    );
    Ok(())
}

#[tokio::test]
async fn usage_cursor_excludes_preceding_record() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        for id in ["test-usage-first", "test-usage-second", "test-usage-third"] {
            tx.put(
                &format!("usage:{id}"),
                &json!({ "task_id": id, "provider": "dot" }),
            )?;
        }
        Ok(())
    })?;
    let first = call(
        &app,
        "pool_manage",
        &json!({"action":"export_usage","limit":1}),
    )
    .await?;
    assert_eq!(first["records"][0]["task_id"], "test-usage-first");
    assert_eq!(first["next_cursor"], "test-usage-first");
    let second = call(
        &app,
        "pool_manage",
        &json!({ "action": "export_usage",
        "after": first["next_cursor"], "limit": 2 }),
    )
    .await?;
    assert_eq!(second["records"][0]["task_id"], "test-usage-second");
    assert_eq!(second["records"][1]["task_id"], "test-usage-third");
    assert!(second["next_cursor"].is_null());
    Ok(())
}

#[tokio::test]
async fn collect_separates_unverified_from_runtime_mismatch_and_hides_failure_details() -> Result<()>
{
    let (_dir, app) = test_app()?;
    dot(&app, "test-dot", 1, 2).await?;
    let dispatch = call(
        &app,
        "swarm_spawn",
        &json!({
            "provider": "dot", "model": MODEL, "prompt": PROMPT, "effort": "max",
        }),
    )
    .await?;
    let id = task_id(&dispatch)?;
    let select = json!({ "task_ids": [id] });
    let first = call(&app, "swarm_collect", &select).await?;
    assert!(first["tasks"][0]["runtime_mismatch"].is_null());
    assert_eq!(first["tasks"][0]["verification_source"], "unverified");
    for (actual, expected, fields) in [
        (
            json!({"model":"unknown","effort":" UNKNOWN ","subagent_count":null}),
            Value::Null,
            json!([]),
        ),
        (
            json!({"model":MODEL,"effort":"unknown"}),
            json!(false),
            json!(["model"]),
        ),
        (
            json!({"model":"unknown","effort":"medium"}),
            json!(true),
            json!(["effort"]),
        ),
        (
            json!({"model":"unknown","effort":"unknown","subagent_count":0}),
            json!(true),
            json!(["subagent_count"]),
        ),
    ] {
        app.write(|tx| {
            let mut task = tx.require(&format!("task:{id}"))?;
            task["verified_runtime"] = actual.clone();
            task["verification_source"] = json!("worker_report");
            task["runtime_mismatch"] = json!(true);
            tx.save_task(&task)
        })?;
        let reply = call(&app, "swarm_collect", &select).await?;
        assert_eq!(reply["tasks"][0]["verified_fields"], fields);
        assert_eq!(reply["tasks"][0]["runtime_mismatch"], expected);
    }
    let private_detail = "仅供账本记录的测试失败细节";
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["internal_phase"] = json!("failed");
        task["verified_runtime"] = json!({ "model": MODEL, "effort": "medium" });
        task["verification_source"] = json!("worker_report");
        task["error"] = json!({ "code": "UPSTREAM_DETAIL", "message": private_detail });
        super::revise(&mut task)?;
        tx.save_task(&task)
    })?;
    let last = call(&app, "swarm_collect", &select).await?;
    let task = &last["tasks"][0];
    assert_eq!(task["runtime_mismatch"], true);
    assert_eq!(task["verification_source"], "worker_report");
    assert_eq!(task["verified_runtime"]["effort"], "medium");
    assert_eq!(task["error"]["code"], "TASK_FAILED");
    assert!(!last.to_string().contains(private_detail));
    Ok(())
}

#[tokio::test]
async fn completed_full_view_uses_remaining_wire_budget_instead_of_stale_progress() -> Result<()> {
    let (_directory, app) = test_app()?;
    dot(&app, "test-dot", 1, 2).await?;
    let receipt = call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":MODEL,"prompt":PROMPT}),
    )
    .await?;
    let id = task_id(&receipt)?;
    let content = "并发审查".repeat(144);
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["internal_phase"] = json!("completed");
        task["progress"] = json!({"percent":25,"summary":"正在审查"});
        task["result"] = json!(content);
        task["result_id"] = json!("complete-test");
        super::revise(&mut task)?;
        tx.save_task(&task)
    })?;
    let result = call(
        &app,
        "swarm_collect",
        &json!({"task_ids":[id],"view":"full"}),
    )
    .await?;
    let item = &result["tasks"][0];
    assert_eq!(item["percent"], 100);
    assert!(item["progress"].is_null());
    assert_eq!(item["result"], content);
    assert!(item.get("result_ref").is_none());
    assert!(size(&result) + size(&Value::String(result.to_string())) + 128 <= 9_600);
    Ok(())
}

#[tokio::test]
async fn collect_is_bounded_and_iteration_best_and_usage_survive_repeated_reads() -> Result<()> {
    let (_dir, app) = test_app()?;
    dot(&app, "test-dot", 1, 2).await?;
    let args = json!({ "provider": "dot", "model": MODEL, "prompt": PROMPT,
        "iteration": { "group_id": "test-iteration", "round_index": 2, "stop_condition": "找到可验证的测试产物" } });
    let receipt = call(&app, "swarm_spawn", &args).await?;
    let id = task_id(&receipt)?;
    let content = "哈希测试".repeat(2_000);
    let body = b"fixture";
    let directory = app.root().join("workspaces").join(id).join("outbox");
    std::fs::create_dir_all(&directory)?;
    let file = directory.join("proof.txt");
    std::fs::write(&file, body)?;
    let mut permissions = std::fs::metadata(&file)?.permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&file, permissions)?;
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["internal_phase"] = json!("completed");
        task["result"] = json!(content);
        task["result_id"] = json!("test-result");
        task["manifest"] = json!([{ "artifact_id": "test-proof", "rel_path": "proof.txt",
            "target_root": "outbox", "sha256": sha(body), "total_bytes": body.len() }]);
        task["gateway_visible_bytes_in"] = json!(64);
        task["gateway_visible_bytes_out"] = json!(32);
        super::revise(&mut task)?;
        tx.save_task(&task)
    })?;
    let select = json!({ "iteration_group_id": "test-iteration", "view": "tail" });
    let marked = call(
        &app,
        "pool_manage",
        &json!({ "action": "mark_iteration_best",
        "iteration_group_id": "test-iteration", "artifact_id": "test-proof",
        "task_id": id, "reason": "证明可复核" }),
    )
    .await?;
    assert_eq!(marked["best"]["best_artifact_id"], "test-proof");
    let read = call(&app, "swarm_collect", &select).await?;
    assert!(size(&read) < DEFAULT_BYTES);
    assert_eq!(read["best_artifact_id"], "test-proof");
    assert_eq!(read["tasks"][0]["manifest"][0]["checksum_verified"], true);
    assert_eq!(read["tasks"][0]["result_ref"]["sha256"], sha(&content));
    assert_eq!(
        read["tasks"][0]["usage"]["provider_quota_observation"],
        "unknown"
    );
    assert_eq!(
        read["tasks"][0]["usage"]["estimated_cloud_tokens"]["method"],
        "estimated_v1"
    );
    assert_eq!(call(&app, "swarm_collect", &select).await?, read);
    let usage = call(
        &app,
        "pool_manage",
        &json!({ "action": "export_usage", "provider": "dot" }),
    )
    .await?;
    assert_eq!(usage["records"][0]["task_id"], id);
    assert_eq!(usage["records"].as_array().map(Vec::len), Some(1));
    #[cfg(windows)]
    {
        let mut permissions = std::fs::metadata(&file)?.permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&file, permissions)?;
    }
    std::fs::remove_file(&file)?;
    assert!(call(&app, "swarm_collect", &select).await.is_err());
    Ok(())
}
