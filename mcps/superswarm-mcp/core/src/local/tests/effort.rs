use super::{
    DEFAULT_BYTES, MODEL, PROMPT, call,
    defaults::{GEMINI_RUNNER, ready_gemini_slot_with_cap},
    size, stored, task_id,
};
use crate::{App, now};
use anyhow::Result;
use serde_json::{Value, json};

const ASTRA: &str = "gpt-6.2-astra";
const SOL: &str = "gpt-6.2-sol";
const EFFORTS: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "ultra"];

fn configured_app(effort: &str) -> Result<(tempfile::TempDir, App)> {
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "model_aliases": {"dot": {"fixture-sol": SOL}},
            "dot_defaults": {"model": "GPT-6.2-ASTRA", "effort": effort},
        }),
    )?;
    Ok((directory, app))
}

async fn add_dot_slot(app: &App, slot: &str) -> Result<()> {
    call(
        app,
        "pool_manage",
        &json!({
            "action": "add_account", "provider": "dot", "principal_id": slot,
            "queue": "test", "models": [ASTRA, SOL, MODEL], "scopes": ["work"],
            "soft_cap": 16, "hard_cap": 16,
        }),
    )
    .await?;
    Ok(())
}

async fn local_rpc(app: &App, name: &str, arguments: Value) -> Result<Value> {
    let request = serde_json::to_vec(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": name, "arguments": arguments},
    }))?;
    crate::rpc::process(app, None, &request)
        .await
        .ok_or_else(|| anyhow::anyhow!("本地工具没有 JSON-RPC 回包"))
}

#[tokio::test]
async fn dot_efforts_follow_resolved_model_and_preserve_legacy_defaults() -> Result<()> {
    let (_directory, app) = configured_app("xhigh")?;
    add_dot_slot(&app, "effort-slot").await?;
    let workers: Vec<_> = ["GPT-6.2-ASTRA", "FIXTURE-SOL"]
        .into_iter()
        .flat_map(|model| EFFORTS.map(|effort| json!({"model": model, "effort": effort})))
        .collect();
    let batch = call(
        &app,
        "swarm_spawn",
        &json!({"prompt": PROMPT, "workers": workers}),
    )
    .await?;
    let receipts = batch["tasks"].as_array().unwrap();
    assert_eq!(receipts.len(), 12);
    for (index, receipt) in receipts.iter().enumerate() {
        let task = stored(&app, task_id(receipt)?)?;
        assert_eq!(
            task["model"],
            if index < EFFORTS.len() { ASTRA } else { SOL }
        );
        assert_eq!(
            task["requested_runtime"]["effort"],
            EFFORTS[index % EFFORTS.len()]
        );
    }
    for (args, effort) in [
        (json!({"prompt": PROMPT}), json!("xhigh")),
        (json!({"prompt": PROMPT, "model": SOL}), Value::Null),
        (
            json!({"prompt": PROMPT, "model": MODEL, "effort": "persistent"}),
            json!("persistent"),
        ),
    ] {
        let reply = call(&app, "swarm_spawn", &args).await?;
        assert_eq!(stored(&app, task_id(&reply)?)?["effort"], effort);
    }
    Ok(())
}

#[tokio::test]
async fn local_effort_errors_reach_rpc_and_leave_the_batch_unassigned() -> Result<()> {
    let (_directory, app) = configured_app("persistent")?;
    add_dot_slot(&app, "effort-slot").await?;
    for (args, code) in [
        (json!({"prompt": PROMPT}), "EFFORT_UNSUPPORTED_FOR_MODEL"),
        (
            json!({"prompt": PROMPT, "model": "GpT-6.2-AsTrA", "effort": "persistent"}),
            "EFFORT_UNSUPPORTED_FOR_MODEL",
        ),
        (
            json!({"prompt": PROMPT, "model": "FIXTURE-SOL", "effort": "persistent"}),
            "EFFORT_UNSUPPORTED_FOR_MODEL",
        ),
        (
            json!({"prompt": PROMPT, "effort": "persistent", "workers": [
                {"model": MODEL}, {"model": SOL},
            ]}),
            "EFFORT_UNSUPPORTED_FOR_MODEL",
        ),
        (
            json!({"prompt": PROMPT, "workers": [{"model": MODEL}, {}]}),
            "EFFORT_UNSUPPORTED_FOR_MODEL",
        ),
        (
            json!({"prompt": PROMPT, "model": MODEL, "effort": "xhigh"}),
            "EFFORT_UNSUPPORTED_FOR_MODEL",
        ),
        (
            json!({"prompt": PROMPT, "model": ASTRA, "effort": "XHIGH"}),
            "INVALID_ARGUMENT",
        ),
        (
            json!({"prompt": PROMPT, "provider": "gemini_web", "effort": "xhigh"}),
            "EFFORT_UNSUPPORTED_FOR_PROVIDER",
        ),
    ] {
        let reply = local_rpc(&app, "swarm_spawn", args).await?;
        let result = &reply["result"];
        assert_eq!(result["isError"], false, "{reply}");
        assert_eq!(result["structuredContent"]["ok"], false, "{reply}");
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], code, "{reply}");
        assert_eq!(error["retryable"], false, "{reply}");
        let hint = error["suggested_action"].as_str().unwrap();
        if code == "EFFORT_UNSUPPORTED_FOR_PROVIDER" {
            assert!(hint.contains("去掉 effort"), "{hint}");
            assert!(hint.contains("task"), "{hint}");
            assert!(!hint.contains("仅 chat"), "{hint}");
        } else {
            assert!(hint.contains("pool_status"));
        }
    }
    assert!(app.read(|tx| tx.scan("task:"))?.is_empty());
    let reply = call(
        &app,
        "swarm_spawn",
        &json!({"prompt": PROMPT, "effort": "xhigh"}),
    )
    .await?;
    let task = stored(&app, task_id(&reply)?)?;
    assert_eq!(task["name"], "swarm-1");
    assert_eq!(task["assigned_seq"], 1);
    assert_eq!(task["effort"], "xhigh");
    Ok(())
}

#[tokio::test]
async fn gemini_chat_mode_is_blocked_in_single_batch_and_defaults() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": ["https://gateway.example.com"],
            "early_close_verified": true,
            "gemini_defaults": {"model": "4_neon", "mode": "chat"},
        }),
    )?;
    ready_gemini_slot_with_cap(&app, 3).await?;
    app.write(|tx| {
        let key = format!("runner:{GEMINI_RUNNER}");
        let mut runner = tx.require(&key)?;
        runner["gemini_chat_effort"] = json!(true);
        tx.put(&key, &runner)
    })?;

    for mut request in [
        json!({"provider": "gemini_web", "mode": "chat", "effort": "low"}),
        json!({"provider": "gemini_web", "mode": "chat"}),
        json!({"provider": "gemini_web", "mode": "CHAT"}),
        json!({"provider": "auto", "model": "4-CaRbOn", "effort": "medium"}),
        json!({"provider": "gemini_web"}),
        json!({"mode": " Chat ", "effort": "high"}),
        json!({
            "provider": "auto", "model": "4-NeOn",
            "workers": [{"mode": "task", "model": "carbon"}, {"mode": "chat"}],
        }),
    ] {
        request["prompt"] = json!(PROMPT);
        let reply = local_rpc(&app, "swarm_spawn", request.clone()).await?;
        let error = &reply["result"]["structuredContent"]["error"];
        assert_eq!(error["code"], "MODE_UNSUPPORTED_FOR_PROVIDER", "{request}: {reply}");
        assert_eq!(error["retryable"], false, "{request}: {reply}");
        let hint = error["suggested_action"].as_str().unwrap();
        assert!(hint.contains("task"), "{hint}");
        if request.get("mode").is_none() && request.get("workers").is_none() {
            assert!(hint.contains("gemini_defaults"), "{hint}");
            assert!(!hint.contains("省略 mode"), "{hint}");
        }
        assert!(app.read(|tx| tx.scan("task:"))?.is_empty(), "{request}");
    }

    let receipt = call(
        &app,
        "swarm_spawn",
        &json!({
            "provider": "auto", "model": "4-NeOn", "prompt": PROMPT,
            "workers": [{"mode": "task"}, {"mode": "task", "model": "carbon"}],
        }),
    )
    .await?;
    assert_eq!(receipt["tasks"].as_array().map(Vec::len), Some(2));
    for (worker, model) in receipt["tasks"].as_array().unwrap().iter().zip(["neon", "carbon"]) {
        let row = stored(&app, task_id(worker)?)?;
        assert_eq!(row["provider"], "gemini_web");
        assert_eq!(row["model"], model);
        assert_eq!(row["mode"], "task");
        assert!(row["effort"].is_null());
    }
    Ok(())
}

#[tokio::test]
async fn gemini_task_rejects_effort_and_invalid_batch_does_not_reserve_a_slot() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    ready_gemini_slot_with_cap(&app, 1).await?;
    for (mut request, code) in [
        (
            json!({"provider": "gemini_web", "mode": "task", "effort": "low"}),
            "EFFORT_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"provider": "auto", "model": "4_neon", "effort": "high"}),
            "EFFORT_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"mode": "task", "effort": "unknown"}),
            "EFFORT_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"provider": "auto", "model": "neon", "workers": [
                {"mode": "task"}, {"mode": "task", "effort": "medium"}
            ]}),
            "EFFORT_UNSUPPORTED_FOR_PROVIDER",
        ),
        (
            json!({"mode": "chat", "effort": "ultra"}),
            "MODE_UNSUPPORTED_FOR_PROVIDER",
        ),
    ] {
        request["prompt"] = json!(PROMPT);
        let error = call(&app, "swarm_spawn", &request)
            .await
            .expect_err("非法模式和思考档不能入单");
        assert_eq!(
            error.to_string().split_whitespace().next(),
            Some(code),
            "{request}"
        );
        assert!(app.read(|tx| tx.scan("task:"))?.is_empty(), "{request}");
    }
    let receipt = call(
        &app,
        "swarm_spawn",
        &json!({"provider": "gemini_web", "mode": "task", "prompt": PROMPT}),
    )
    .await?;
    let row = stored(&app, task_id(&receipt)?)?;
    assert_eq!(row["assigned_seq"], 1);
    assert!(row["effort"].is_null());
    Ok(())
}

#[tokio::test]
async fn three_slot_pool_status_keeps_effort_overrides_inline() -> Result<()> {
    let (_directory, app) = configured_app("max")?;
    add_dot_slot(&app, "effort-dot-1").await?;
    add_dot_slot(&app, "effort-dot-2").await?;
    call(
        &app,
        "pool_manage",
        &json!({"action": "add_account", "provider": "gemini_web", "principal_id": "effort-web",
            "queue": "test-web", "models": ["4_carbon"], "scopes": ["work"]}),
    )
    .await?;
    call(
        &app,
        "pool_manage",
        &json!({"action": "pair_runner", "runner_id": "test-runner",
            "machine_role": "training", "slots": ["effort-web"]}),
    )
    .await?;
    app.write(|tx| {
        tx.put(
            "runner:test-runner",
            &json!({
                "heartbeat_seq": 1, "online_until": now() + 60_000, "avail_ram_mb": 4096,
                "slots": [{"slot_id": "effort-web", "state": "ready"}], "admit_new_dispatch": true,
            }),
        )
    })?;
    let reply = local_rpc(&app, "pool_status", json!({"include_slots": true})).await?;
    let status = &reply["result"]["structuredContent"];
    let dot = &status["providers"]["dot"];
    assert_eq!(
        dot["efforts"],
        json!(["low", "medium", "high", "max", "persistent", "ultra"])
    );
    assert_eq!(
        dot["model_efforts"],
        json!({"gpt-6.2-astra": EFFORTS, "gpt-6.2-sol": EFFORTS})
    );
    assert_eq!(status["providers"]["gemini_web"]["efforts"], json!([]));
    assert_eq!(status["slots"].as_array().map(Vec::len), Some(3));
    assert_eq!(status["slots_truncated"], false);
    assert!(size(status) < DEFAULT_BYTES, "{status}");
    assert!(size(&reply) <= 9_600, "{reply}");
    Ok(())
}
