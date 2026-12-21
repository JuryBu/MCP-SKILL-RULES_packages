use super::{control, estimate, flush, samples};
use crate::{App, gateway, lifecycle, local, now, test_app, text};
use anyhow::Result;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

mod experience;
mod lease;

const SLOT: &str = "isolated";
const MODEL: &str = "GPT-6.3 Astra";

async fn fixture() -> Result<(tempfile::TempDir, App)> {
    let (dir, app) = test_app()?;
    local::call(
        &app,
        "pool_manage",
        &json!({
            "action":"add_account","principal_id":SLOT,"provider":"dot","queue":"sample-queue",
            "models":[MODEL],"scopes":["read","work","subscribe"],"soft_cap":1,"hard_cap":1
        }),
    )
    .await?;
    app.write(|tx| {
        let mut account = tx.require("acct:isolated")?;
        account["consecutive_unclaimed"] = json!(1);
        account["last_assigned_seq"] = json!(9);
        account["stride_pass"] = json!(40_000);
        tx.put("acct:isolated", &account)?;
        tx.put("counter:assignment_seq", &json!(9))
    })?;
    Ok((dir, app))
}

fn trigger(app: &App, kind: &str) -> Result<Value> {
    let request = serde_json::from_value(json!({
        "provider":"dot","sample_kind":kind,"requested_model":MODEL,"order":"SL"
    }))?;
    app.sample_admission(|tx| control::trigger(app, tx, &request))
}

fn remote(app: &App, name: &str, arguments: Value) -> Result<Value> {
    lifecycle::call(app, &json!({"principal_id":SLOT}), name, &arguments, 111)
}

fn legacy_pair(app: &App) -> Result<Value> {
    let receipt = trigger(app, "dot_result_long")?;
    let first = format!("task:{}", text(&receipt, "task_id")?);
    let queued = format!("speed:next:{}", text(&receipt, "sample_group_id")?);
    app.write(|tx| {
        for key in [&first, &queued] {
            let mut task = tx.require(key)?;
            task["sample_prompt_version"] = json!(2);
            task.as_object_mut().unwrap().remove("tokenizer_version");
            tx.put(key, &task)?;
        }
        Ok(())
    })?;
    Ok(receipt)
}

fn passage(count: u32) -> String {
    (0..count)
        .map(|index| char::from_u32(0x4e00 + index * 127 % 19001).unwrap())
        .collect()
}

async fn measured(
    app: &App,
    clock: &std::sync::Arc<super::timing::Clock>,
    name: &str,
    args: Value,
) -> Result<Value> {
    let (trace, body) =
        super::timing::Exchange::start(clock, Body::from(serde_json::to_vec(&args)?));
    let size = to_bytes(body, 128 * 1024).await?.len();
    let trace = trace.received();
    let result = lifecycle::call_http(
        app,
        &json!({"principal_id":SLOT}),
        name,
        &args,
        size as u64,
        Some(&trace),
    )?;
    let reply = axum::response::Response::new(Body::from(serde_json::to_vec(&result)?));
    to_bytes(trace.observe_response(reply).into_body(), 128 * 1024).await?;
    Ok(result)
}

fn assert_clean(app: &App) -> Result<()> {
    app.read(|tx| {
        let account = tx.require("acct:isolated")?;
        assert_eq!(account["last_assigned_seq"], 9);
        if account["cooldown_until"].as_u64().unwrap_or_default() > now() {
            assert!(account.get("stride_pass").is_none());
        } else {
            assert_eq!(account["stride_pass"], 40_000);
        }
        assert_eq!(account["consecutive_unclaimed"], 1);
        assert_eq!(tx.require("counter:assignment_seq")?, 9);
        for prefix in ["usage:", "notice-log:", "notice-due:", "notice:"] {
            assert!(tx.scan(prefix)?.is_empty(), "{prefix}");
        }
        Ok(())
    })
}

#[test]
fn changing_load_and_incomplete_pairs_do_not_count_as_steady() {
    use super::records::Load;
    assert!(
        Load::observed(
            &json!({"first_concurrent_tasks":1,"concurrent_tasks":1,"load_changed":true})
        )
        .changed()
    );
    assert!(Load::observed(&json!({"concurrent_tasks":0,"load_unknown":true})).unknown);
    let empty = Load::observed(&json!({}));
    assert!(!empty.changed() && empty.unknown);
}

#[test]
fn token_weighting_counts_each_scalar_once() {
    assert_eq!(estimate(0, 0, 0), 0);
    assert_eq!(estimate(1, 0, 0), 1);
    assert_eq!(estimate(2100, 4120, 200), 2700);
    assert_eq!(estimate(5, 1, 1), 5);
}

#[tokio::test]
async fn admission_requires_local_auth_and_replays_one_manual_request() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let path = "/api/sample/trigger";
    let body = json!({
        "provider":"dot","sample_kind":"dot_progress_diff","requested_model":MODEL
    })
    .to_string();
    let send = |secret: &str, host: &str, data: String| {
        let request = Request::post(path)
            .header("Host", host)
            .header("Authorization", format!("Bearer {secret}"))
            .header("Content-Type", "application/json")
            .header("Idempotency-Key", "manual-first")
            .body(Body::from(data))
            .unwrap();
        gateway::private(app.clone(), "key".into()).oneshot(request)
    };
    assert_eq!(
        send("invalid", "localhost", body.clone()).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        send("key", "wrong.invalid", body.clone()).await?.status(),
        StatusCode::FORBIDDEN
    );
    let mut responses = Vec::new();
    for _ in 0..2 {
        let reply = send("key", "127.0.0.1:18791", body.clone()).await?;
        assert_eq!(reply.status(), StatusCode::OK);
        responses.push(to_bytes(reply.into_body(), 4096).await?);
    }
    assert_eq!(responses[0], responses[1]);
    assert_eq!(app.read(|tx| tx.active_tasks())?.len(), 1);
    for route in [path, "/api/samples", "/api/calibration"] {
        for method in ["GET", "POST", "OPTIONS"] {
            let req = Request::builder()
                .method(method)
                .uri(route)
                .body(Body::empty())?;
            assert_eq!(
                gateway::public(app.clone()).oneshot(req).await?.status(),
                StatusCode::NOT_FOUND
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn sample_skips_both_queues_and_counters_even_on_expiry_and_rate_limits() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let first = trigger(&app, "dot_progress_diff")?;
    let id = text(&first, "task_id")?;
    assert!(trigger(&app, "dot_progress_diff").is_err());
    assert_eq!(
        local::pool_status(&app)?["providers"]["dot"]["hard_free"],
        0
    );
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["created_at"] = json!(now() - 1_800_000);
        tx.save_task(&task)
    })?;
    lifecycle::maintain(&app)?;
    assert_clean(&app)?;
    let second = trigger(&app, "dot_result_long")?;
    let id = text(&second, "task_id")?;
    let grant = remote(&app, "claim_task", json!({"task_id":id}))?;
    assert_eq!(grant["workspace_policy"]["outbox"]["writable"], false);
    let instructions = text(&grant["task"], "instructions")?;
    assert!(instructions.starts_with("【纯文本取样特例】"));
    assert!(instructions.contains("每单恰好启动 1 名子代理"));
    assert_eq!(grant["task"]["payload"]["prompt"], instructions);
    assert_clean(&app)?;
    let args = json!({"task_id":id,"lease_token":grant["lease_token"],"retry":true,
        "error":{"code":429,"detail":"UNTRUSTED_SENTINEL"},"partial_artifacts":[{"text":"UNTRUSTED_SENTINEL"}]});
    remote(&app, "release_task", args)?;
    assert_clean(&app)?;
    app.read(|tx| {
        assert!(
            tx.require("acct:isolated")?["cooldown_until"]
                .as_u64()
                .unwrap_or_default()
                > now()
        );
        assert!(tx.active_tasks()?.is_empty());
        assert!(tx.scan("speed:next:")?.is_empty());
        assert_eq!(samples(tx, 50)?["records"].as_array().unwrap().len(), 2);
        assert!(!serde_json::to_string(&tx.scan("task:")?)?.contains("UNTRUSTED_SENTINEL"));
        Ok(())
    })?;
    flush(&app)?;
    flush(&app)?;
    let logs = app.root().join("telemetry");
    let lines = std::fs::read_to_string(logs.join("speed-samples.jsonl"))?;
    assert_eq!(lines.lines().count(), 2);
    assert!(!lines.contains("UNTRUSTED_SENTINEL"));
    assert!(!logs.join("usage-records.jsonl").exists());
    Ok(())
}

#[test]
fn sample_compares_effort_only_when_a_value_was_requested() -> Result<()> {
    for (effort, observed, mismatch) in [
        (Value::Null, json!("persistent"), false),
        (json!(""), json!("persistent"), false),
        (json!("  "), json!("persistent"), false),
        (json!("persistent"), Value::Null, false),
        (json!("persistent"), json!("persistent"), false),
        (json!("persistent"), json!("high"), true),
    ] {
        let mut task = json!({
            "sample_kind":"dot_progress_diff", "sample_role":"single",
            "sample_order":"SL", "target_tokens":6000, "model":MODEL,
            "requested_runtime":{"model":MODEL,"effort":effort,"provider":"dot","subagent_count":1}
        });
        super::observe(
            &mut task,
            "report_progress",
            &json!({"summary":"PROBE_READY","percent":5,
                "verified_runtime":{"model":MODEL,"effort":observed,"provider":"dot","subagent_count":0}}),
            None,
        )?;
        assert_eq!(task["sample_fault"] == "runtime_mismatch", mismatch);
        assert_eq!(task["sample_model_reported"], true);
    }
    Ok(())
}

#[tokio::test]
async fn manual_samples_share_one_lane_and_use_only_one_spare_seat() -> Result<()> {
    let (_dir, app) = fixture().await?;
    app.write(|tx| {
        let mut account = tx.require("acct:isolated")?;
        account["hard_cap"] = json!(3);
        tx.put("acct:isolated", &account)
    })?;
    let business = local::call(
        &app,
        "swarm_spawn",
        &json!({
            "provider":"dot","model":MODEL,"prompt":"foreground","subagent_count":2
        }),
    )
    .await?;
    let id = text(&business, "task_id")?;
    assert!(trigger(&app, "dot_result_long").is_err());
    remote(&app, "claim_task", json!({"task_id":id}))?;
    app.write(|tx| tx.put("speed:pending", &json!({"purpose":"speed_sample"})))?;
    assert_eq!(
        trigger(&app, "dot_result_long").unwrap_err().to_string(),
        "SAMPLE_BUSY"
    );
    app.write(|tx| tx.del("speed:pending"))?;
    let receipt = trigger(&app, "dot_result_long")?;
    let sample = text(&receipt, "task_id")?;
    let pool = local::pool_status(&app)?;
    assert_eq!(pool["providers"]["dot"]["hard_free"], 0);
    assert_eq!(pool["providers"]["dot"]["held_tasks"], 1);
    assert_eq!(pool["providers"]["dot"]["held_units"], 3);
    let gemini =
        serde_json::from_value(json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream"}))?;
    assert_eq!(
        app.sample_admission(|tx| control::trigger(&app, tx, &gemini))
            .unwrap_err()
            .to_string(),
        "SAMPLE_BUSY"
    );
    let token = remote(&app, "claim_task", json!({"task_id":sample}))?;
    let clock = Default::default();
    measured(
        &app,
        &clock,
        "report_progress",
        json!({"task_id":sample,"lease_token":token["lease_token"],"summary":"PROBE_READY","percent":5}),
    ).await?;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    measured(
        &app,
        &clock,
        "complete_task",
        json!({"task_id":sample,"lease_token":token["lease_token"],"result":format!("{}\nPROBE_END_SHORT",passage(340)),
            "verified_runtime":{"model":MODEL,"effort":"max","subagent_count":1}}),
    ).await?;
    assert_eq!(
        trigger(&app, "dot_progress_diff").unwrap_err().to_string(),
        "SAMPLE_BUSY"
    );
    app.read(|tx| {
        let tasks = tx.active_tasks()?;
        assert_eq!(tasks.len(), 2);
        let next = tasks.iter().find(|item| super::is_sample(item)).unwrap();
        assert_eq!(next["first_concurrent_tasks"], 1);
        assert_eq!(next["sample_role"], "long");
        assert_eq!(next["slot_id"], SLOT);
        Ok(())
    })
}

#[tokio::test]
async fn idle_account_beats_an_under_soft_cap_loaded_account() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let business = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":MODEL,"prompt":"test"}),
    )
    .await?;
    remote(&app, "claim_task", json!({"task_id":business["task_id"]}))?;
    app.write(|tx| {
        let mut record = tx.require("acct:isolated")?;
        record["hard_cap"] = json!(6);
        record["soft_cap"] = json!(4);
        tx.put("acct:isolated", &record)?;
        record["principal_id"] = json!("empty");
        record["queue"] = json!("empty");
        record["soft_cap"] = json!(0);
        tx.put("acct:empty", &record)
    })?;
    let manual = trigger(&app, "dot_progress_diff")?;
    app.read(|tx| {
        let task = tx.require(&format!("task:{}", text(&manual, "task_id")?))?;
        assert_eq!(task["slot_id"], "empty");
        assert_eq!(task["concurrent_tasks"], 0);
        Ok(())
    })
}

#[tokio::test]
async fn one_seat_one_successor_and_no_payload_in_ledger() -> Result<()> {
    let (directory, app) = fixture().await?;
    let manual = trigger(&app, "dot_result_long")?;
    let first = text(&manual, "task_id")?;
    let grant = remote(&app, "claim_task", json!({"task_id":first}))?;
    let ready = json!({"task_id":first,"lease_token":grant["lease_token"],"summary":"PROBE_READY","percent":5});
    let clock = Default::default();
    measured(&app, &clock, "report_progress", ready).await?;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let complete = json!({"task_id":first,"lease_token":grant["lease_token"],
        "result":format!("SECRET_INLINE_PAYLOAD_229{}\nPROBE_END_SHORT",passage(340)),
        "verified_runtime":{"model":MODEL,"effort":"max","subagent_count":1}});
    let result = measured(&app, &clock, "complete_task", complete.clone()).await?;
    assert_eq!(result, remote(&app, "complete_task", complete.clone())?);
    let tasks = app.read(|tx| tx.active_tasks())?;
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["sample_role"], "long");
    assert_eq!(tasks[0]["slot_id"], SLOT);
    assert_eq!(tasks[0]["sample_group_id"], manual["sample_group_id"]);
    assert_clean(&app)?;
    let cfg = (*app.config).clone();
    drop(app);
    let reopened = App::open(directory.path(), cfg)?;
    assert_eq!(result, remote(&reopened, "complete_task", complete)?);
    assert_eq!(reopened.read(|tx| tx.active_tasks())?.len(), 1);
    reopened.read(|tx| {
        for prefix in ["task:", "sample:", "speed:", "speed-log:"] {
            assert!(
                !serde_json::to_string(&tx.scan(prefix)?)?.contains("SECRET_INLINE_PAYLOAD_229")
            );
        }
        Ok(())
    })?;
    Ok(())
}

#[tokio::test]
async fn samples_are_hidden_during_browse_rebuild_without_hiding_named_business_tasks() -> Result<()>
{
    let (_directory, app) = fixture().await?;
    let args = json!({"provider":"dot","model":MODEL,"name":"speed_sample","prompt":"PROBE_READY"});
    let mut spoof = args.clone();
    spoof["purpose"] = json!("speed_sample");
    assert!(local::call(&app, "swarm_spawn", &spoof).await.is_err());
    let ordinary = local::call(&app, "swarm_spawn", &args).await?;
    let id = text(&ordinary, "task_id")?;
    let token = remote(&app, "claim_task", json!({"task_id":id}))?;
    remote(
        &app,
        "complete_task",
        json!({"task_id":id,"lease_token":token["lease_token"],"result":"business"}),
    )?;
    let sample = trigger(&app, "dot_progress_diff")?;
    let probe = text(&sample, "task_id")?;
    assert!(
        local::call(
            &app,
            "swarm_send",
            &json!({"task_id":probe,"prompt":"rejected"})
        )
        .await
        .is_err()
    );
    for pass in 0..2 {
        if pass == 1 {
            app.write(|tx| tx.del("collect:backfill:v1"))?;
        }
        let rows = local::call(
            &app,
            "swarm_collect",
            &json!({"status_filter":"recent","limit":1}),
        )
        .await?;
        assert_eq!(rows["rows"][0][0], id);
        let active = local::call(&app, "swarm_collect", &json!({})).await?;
        assert_eq!(active["rows"], json!([]));
    }
    Ok(())
}

#[tokio::test]
async fn no_implicit_legacy_default_or_unverifiable_second_leg() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let request = serde_json::from_value(json!({
        "provider":"dot","sample_kind":"dot_result_long"
    }))?;
    let error = app
        .sample_admission(|tx| control::trigger(&app, tx, &request))
        .unwrap_err();
    assert_eq!(error.to_string(), "MODEL_UNAVAILABLE");
    let receipt = legacy_pair(&app)?;
    let first = text(&receipt, "task_id")?;
    let token = remote(&app, "claim_task", json!({"task_id":first}))?;
    remote(
        &app,
        "report_progress",
        json!({"task_id":first,"lease_token":token["lease_token"],"summary":"PROBE_READY",
            "percent":5,"verified_runtime":{"model":MODEL}}),
    )?;
    remote(
        &app,
        "complete_task",
        json!({"task_id":first,"lease_token":token["lease_token"],
            "result":"first\nPROBE_END_SHORT","verified_runtime":{"model":"unknown"}}),
    )?;
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert!(tx.scan("speed:next:")?.is_empty());
        let record = tx.require(&format!("sample:{}", text(&receipt, "sample_id")?))?;
        assert_eq!(record["group_final"], true);
        assert_eq!(record["released"], true);
        assert_eq!(record["retry_eligible"], false);
        assert_eq!(record["terminal_reason"], "model_unverified");
        assert!(record["marginal_tps"].is_null());
        Ok(())
    })
}

#[tokio::test]
async fn v2_stops_after_first_leg_when_only_ready_reports_effort() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let receipt = legacy_pair(&app)?;
    let first = text(&receipt, "task_id")?;
    let group = text(&receipt, "sample_group_id")?;
    let successor = app.read(|tx| tx.require(&format!("speed:next:{group}")))?;
    let successor_id = text(&successor, "task_id")?;
    let grant = remote(&app, "claim_task", json!({"task_id":first}))?;
    remote(
        &app,
        "report_progress",
        json!({"task_id":first,"lease_token":grant["lease_token"],"summary":"PROBE_READY",
            "percent":5,"verified_runtime":{"model":MODEL,"effort":"max"}}),
    )?;
    remote(
        &app,
        "complete_task",
        json!({"task_id":first,"lease_token":grant["lease_token"],"result":"first\nPROBE_END_SHORT",
            "verified_runtime":{"model":MODEL,"subagent_count":1}}),
    )?;
    assert_clean(&app)?;
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert!(tx.get(&format!("task:{successor_id}"))?.is_none());
        assert!(tx.get(&format!("speed:next:{group}"))?.is_none());
        assert!(tx.get(&format!("speed:first:{group}"))?.is_none());
        let record = tx.require(&format!("sample:{}", text(&receipt, "sample_id")?))?;
        assert_eq!(record["prompt_version"], 2);
        assert_eq!(record["model_reported"], true);
        assert_eq!(record["runtime_verified"], false);
        assert_eq!(record["group_final"], true);
        assert_eq!(record["released"], true);
        assert_eq!(record["retry_eligible"], false);
        assert_eq!(record["terminal_reason"], "runtime_unverified");
        assert!(record["marginal_tps"].is_null());
        Ok(())
    })
}
