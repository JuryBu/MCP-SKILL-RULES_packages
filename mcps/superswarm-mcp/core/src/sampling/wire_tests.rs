use std::sync::Arc;

use anyhow::Result;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{App, gateway, gemini, runner, sha, test_app};

const SLOT: &str = "sample-wire-slot";
const RUNNER: &str = "sample-wire-runner";
const TOKEN: &str = "sample-wire-fixture-token";

async fn trigger(app: &App, body: &Value, key: &str) -> Result<(StatusCode, Value)> {
    let request = Request::post("/api/sample/trigger")
        .header(header::HOST, "localhost")
        .header(header::AUTHORIZATION, "Bearer fixture-panel")
        .header(header::CONTENT_TYPE, "application/json")
        .header("idempotency-key", key)
        .body(Body::from(body.to_string()))?;
    let response = gateway::private(app.clone(), "fixture-panel".into())
        .oneshot(request)
        .await?;
    let status = response.status();
    let body = to_bytes(response.into_body(), 4096).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

async fn runner_post(app: &App, path: &str, body: &Value) -> Result<Value> {
    let request = Request::post(format!("/runner/v1/{path}"))
        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-runner-id", RUNNER)
        .body(Body::from(body.to_string()))?;
    let response = runner::router()
        .with_state(app.clone())
        .oneshot(request)
        .await?;
    let status = response.status();
    let body = to_bytes(response.into_body(), 4096).await?;
    assert_eq!(status, StatusCode::OK, "{path}: {body:?}");
    Ok(serde_json::from_slice(&body)?)
}

async fn heartbeat(app: &App, session: u64, seq: u64) -> Result<Value> {
    runner_post(
        app,
        "heartbeat",
        &json!({
            "session_gen":session, "heartbeat_seq":seq, "avail_ram_mb":4608, "mem_load_pct":30,
            "admit_new_dispatch":true, "counters":{"browser_active_pages":0},
            "slots":[{"slot_id":SLOT,"state":"ready"}], "active_leases":[]
        }),
    )
    .await
}

async fn ready_runner(app: &App, models: &[&str], v2: bool, chat_effort: bool) -> Result<u64> {
    app.write(|tx| {
        tx.put(
            &format!("acct:{SLOT}"),
            &json!({
                "principal_id":SLOT, "provider":"gemini_web", "enabled":true, "queue":"fixture",
                "scopes":["read","work"], "models":models, "soft_cap":1, "hard_cap":1
            }),
        )?;
        tx.put(
            &format!("device:{RUNNER}"),
            &json!({"hash":sha(TOKEN),"machine_role":"training","enabled":true,"slots":[SLOT]}),
        )
    })?;
    let registration = runner_post(
        app,
        "register",
        &json!({
            "runner_id":RUNNER, "machine_role":"training", "boot_instance_id":"sample-wire-boot",
            "protocol_version":"0.2", "max_browser_pages":1,
            "slots":[{"slot_id":SLOT,"provider":"gemini_web","cdp_port":19230,"state":"ready"}],
            "capabilities":{"gemini_v2_models":v2,"gemini_chat_effort":chat_effort}
        }),
    )
    .await?;
    let session = registration["session_gen"].as_u64().unwrap();
    assert!(heartbeat(app, session, 1).await?["speed_probes"].is_null());
    Ok(session)
}

#[tokio::test]
async fn retired_gemini_models_fail_before_admission_and_http_explains_replacement() -> Result<()> {
    let (_directory, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["model_aliases"] =
        json!({"gemini_web":{"previous-fast":"4_hydrogen"}});
    let old_pending = json!({"purpose":"speed_sample","requested_model":"4_hydrogen"});
    app.write(|tx| tx.put("speed:pending", &old_pending))?;
    for model in ["4_hydrogen", "HYDROGEN", " 4- Hydrogen  "] {
        let body = json!({
            "provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":model
        });
        let (status, response) = trigger(&app, &body, "retired").await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(response["error"]["code"], "MODEL_UNAVAILABLE");
        assert_eq!(response["error"]["message"], gemini::RETIRED_HINT);
        assert_eq!(app.read(|tx| tx.require("speed:pending"))?, old_pending);
    }
    app.write(|tx| tx.del("speed:pending"))?;
    let alias = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"previous-fast"
    });
    let (status, response) = trigger(&app, &alias, "retired").await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(response["error"]["code"], "MODEL_UNAVAILABLE");
    assert_eq!(response["error"]["message"], gemini::RETIRED_HINT);
    app.read(|tx| {
        assert!(tx.get("speed:pending")?.is_none());
        assert!(tx.scan("speed:request:")?.is_empty());
        Ok(())
    })
}

#[tokio::test]
async fn chat_effort_admission_and_dispatch_share_capabilities_without_replaying() -> Result<()> {
    let (_directory, app) = test_app()?;
    let legacy_session = ready_runner(&app, &["4_neon", "helium"], false, false).await?;
    for body in [
        json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"helium"}),
        json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"neon","requested_effort":"high"}),
    ] {
        let (status, response) = trigger(&app, &body, "incompatible").await?;
        assert!(!status.is_success(), "{response}");
        assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    }
    let old_body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":" 4 - NEON "
    });
    let (status, receipt) = trigger(&app, &old_body, "legacy").await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    let reply = heartbeat(&app, legacy_session, 2).await?;
    assert_eq!(reply["speed_probes"][0]["requested_model"], "4_neon");
    assert!(reply["speed_probes"][0].get("requested_effort").is_none());

    let (_directory, app) = test_app()?;
    let current_session = ready_runner(&app, &["4_neon"], true, true).await?;
    let mut body = old_body;
    body["requested_effort"] = json!("ultra");
    let (status, response) = trigger(&app, &body, "explicit").await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(response["error"]["code"], "INVALID_ARGUMENT");
    body["requested_effort"] = json!("high");
    let (status, receipt) = trigger(&app, &body, "explicit").await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(
        trigger(&app, &body, "explicit").await?,
        (status, receipt.clone())
    );
    let pending = app.read(|tx| tx.require("speed:pending"))?;
    assert_eq!(pending["sample_id"], receipt["sample_id"]);
    assert_eq!(pending["requested_model"], "neon");
    assert_eq!(pending["requested_effort"], "high");
    body["requested_effort"] = json!("low");
    let (status, response) = trigger(&app, &body, "explicit").await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(response["error"]["code"], "IDEMPOTENCY_CONFLICT");
    let reply = heartbeat(&app, current_session, 2).await?;
    assert_eq!(reply["speed_probes"][0]["probe_id"], receipt["sample_id"]);
    assert_eq!(reply["speed_probes"][0]["requested_model"], "neon");
    assert_eq!(reply["speed_probes"][0]["requested_effort"], "high");
    assert!(heartbeat(&app, current_session, 3).await?["speed_probes"].is_null());
    Ok(())
}

#[tokio::test]
async fn another_runner_does_not_supply_capabilities_for_an_owned_slot() -> Result<()> {
    let (_directory, app) = test_app()?;
    let session = ready_runner(&app, &["4_neon", "helium"], true, true).await?;
    let slot_key = format!("runner_slot:{SLOT}");
    let legacy = "sample-wire-legacy";
    app.write(|tx| {
        let mut owner = tx.require(&format!("runner:{RUNNER}"))?;
        owner["runner_id"] = json!(legacy);
        owner["machine_role"] = json!("dev_fallback");
        owner.as_object_mut().unwrap().remove("gemini_v2_models");
        owner.as_object_mut().unwrap().remove("gemini_chat_effort");
        tx.put(&format!("runner:{legacy}"), &owner)?;
        tx.put(
            &format!("device:{legacy}"),
            &json!({"hash":sha("old-fixture"),"machine_role":"dev_fallback","enabled":true,"slots":[SLOT]}),
        )?;
        tx.put(
            &slot_key,
            &json!({"active_owner_runner_id":legacy,"slot_fence_gen":1,"holds":[]}),
        )
    })?;
    for body in [
        json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"helium"}),
        json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"neon","requested_effort":"high"}),
    ] {
        let (status, response) = trigger(&app, &body, "owned").await?;
        assert!(!status.is_success(), "{response}");
        assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    }
    app.write(|tx| tx.del(&slot_key))?;
    let body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"helium"
    });
    let (status, receipt) = trigger(&app, &body, "owned").await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    let reply = heartbeat(&app, session, 2).await?;
    assert_eq!(reply["speed_probes"][0]["probe_id"], receipt["sample_id"]);
    assert_eq!(reply["speed_probes"][0]["requested_model"], "helium");
    Ok(())
}

fn finish_before_cooldown(tx: &mut crate::Tx<'_>, metrics: &Value) -> Result<()> {
    let mut pending = tx.require("speed:pending")?;
    let finished = crate::now() - 60_001;
    pending["created_at"] = json!(finished - 1000);
    pending["dispatched_at"] = json!(finished - 900);
    super::finish_gemini(tx, &pending, metrics, finished)
}

#[tokio::test]
async fn one_retry_only_for_confirmed_terminal_group_and_same_spec() -> Result<()> {
    let (_dir, app) = test_app()?;
    let session = ready_runner(&app, &["carbon"], true, true).await?;
    let mut body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"carbon","target_tokens":1500
    });
    let (status, receipt) = trigger(&app, &body, "initial").await?;
    assert_eq!(status, StatusCode::OK);
    let dispatch = heartbeat(&app, session, 2).await?;
    let probe = &dispatch["speed_probes"][0];
    assert_eq!(probe["diagnostics_v2"], true);
    assert_eq!(probe["probe_id"], receipt["sample_id"]);
    let transient = json!({
        "outcome":"failed","sample_quality":"failed","observed_model":"carbon",
        "observed_effort":"low","skip_or_error_reason":"network_error",
        "dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
        "short_answer_class":"platform_transient_error","page_closed_confirmed":true
    });
    app.write(|tx| finish_before_cooldown(tx, &transient))?;
    let first = app.read(|tx| {
        tx.require(&format!(
            "sample:{}",
            receipt["sample_id"].as_str().unwrap()
        ))
    })?;
    assert_eq!(first["group_final"], true);
    assert_eq!(first["retry_eligible"], true);
    assert_eq!(first["observed_effort"], "low");
    body["retry_of_group_id"] = receipt["sample_group_id"].clone();
    body["target_tokens"] = json!(600);
    assert_eq!(
        trigger(&app, &body, "wrong-spec").await?.0,
        StatusCode::CONFLICT
    );
    body["target_tokens"] = json!(1500);
    let (status, retry) = trigger(&app, &body, "one").await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(trigger(&app, &body, "one").await?.1, retry);
    assert_ne!(retry["sample_group_id"], receipt["sample_group_id"]);
    heartbeat(&app, session, 3).await?;
    app.write(|tx| {
        let pending = tx.require("speed:pending")?;
        super::finish_gemini(tx, &pending, &transient, crate::now())
    })?;
    let second =
        app.read(|tx| tx.require(&format!("sample:{}", retry["sample_id"].as_str().unwrap())))?;
    assert_eq!(second["retry_of_group_id"], receipt["sample_group_id"]);
    assert_eq!(second["retry_eligible"], false);
    assert_eq!(trigger(&app, &body, "two").await?.0, StatusCode::CONFLICT);
    body["retry_of_group_id"] = retry["sample_group_id"].clone();
    assert_eq!(trigger(&app, &body, "chain").await?.0, StatusCode::CONFLICT);
    Ok(())
}

#[tokio::test]
async fn no_dispatch_expires_at_the_admission_deadline() -> Result<()> {
    let (_dir, app) = test_app()?;
    ready_runner(&app, &["helium"], true, true).await?;
    let mut request = json!({
        "provider":"gemini_web", "sample_kind":"gemini_cdp_stream", "requested_model":"helium"
    });
    for size in [599, 7001] {
        request["target_tokens"] = json!(size);
        assert_eq!(
            trigger(&app, &request, "bad-size").await?.0,
            StatusCode::BAD_REQUEST
        );
    }
    request["target_tokens"] = json!(7000);
    let (status, _) = trigger(&app, &request, "good-size").await?;
    assert_eq!(status, StatusCode::OK);
    app.write(|tx| {
        let pending = tx.require("speed:pending")?;
        let created = pending["created_at"].as_u64().unwrap();
        super::expire(tx, created + 30_000)?;
        assert!(tx.get("speed:pending")?.is_some());
        super::expire(tx, created + 35_000)?;
        assert!(tx.get("speed:pending")?.is_none());
        let sample = tx.require(&format!(
            "sample:{}",
            pending["sample_id"].as_str().unwrap()
        ))?;
        assert_eq!(sample["terminal_reason"], "dispatch_expired");
        assert_eq!(sample["released"], true);
        assert_eq!(sample["retry_eligible"], false);
        Ok(())
    })
}

#[tokio::test]
async fn extended_duration_distinguishes_a_busy_new_runner_from_a_legacy_slot() -> Result<()> {
    let (_dir, app) = test_app()?;
    ready_runner(&app, &["carbon"], true, true).await?;
    app.write(|tx| {
        let mut account = tx.require(&format!("acct:{SLOT}"))?;
        account["principal_id"] = json!("busy-web");
        account["queue"] = json!("busy-queue");
        tx.put("acct:busy-web", &account)?;
        let mut device = tx.require(&format!("device:{RUNNER}"))?;
        device["slots"] = json!(["busy-web"]);
        tx.put("device:busy-owner", &device)?;
        let mut owner = tx.require(&format!("runner:{RUNNER}"))?;
        owner["runner_id"] = json!("busy-owner");
        owner["slots"][0]["slot_id"] = json!("busy-web");
        owner["slots"][0]["state"] = json!("busy");
        owner["counters"]["browser_active_pages"] = json!(1);
        owner["gemini_speed_v2"] = json!(true);
        tx.put("runner:busy-owner", &owner)
    })?;
    let mut body = json!({"provider":"gemini_web","requested_model":"carbon","requested_effort":"low","sample_kind":"gemini_cdp_stream","max_duration_sec":360});
    let (status, error) = trigger(&app, &body, "any-busy").await?;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["error"]["code"], "SAMPLE_BUSY");
    body["slot_id"] = json!(SLOT);
    let (status, error) = trigger(&app, &body, "only-old").await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{error}");
    assert_eq!(error["error"]["code"], "SAMPLE_DURATION_UNSUPPORTED");
    assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    body["max_duration_sec"] = json!(300);
    assert_eq!(trigger(&app, &body, "old-ready").await?.0, StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn extended_duration_requires_owner_capability_and_binds_retry() -> Result<()> {
    let (_dir, app) = test_app()?;
    let session = ready_runner(&app, &["neon"], true, true).await?;
    let mut body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"neon","requested_effort":"high","max_duration_sec":360
    });
    for duration in [0, 59, 361, u64::MAX] {
        body["max_duration_sec"] = json!(duration);
        assert_eq!(
            trigger(&app, &body, "bad-duration").await?.0,
            StatusCode::BAD_REQUEST
        );
    }
    body["max_duration_sec"] = json!(360);
    let (status, failure) = trigger(&app, &body, "old-owner").await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(failure["error"]["code"], "SAMPLE_DURATION_UNSUPPORTED");
    assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    app.write(|tx| {
        let key = format!("runner:{RUNNER}");
        let mut runner = tx.require(&key)?;
        runner["gemini_speed_v2"] = json!(true);
        tx.put(&key, &runner)
    })?;
    let (status, original) = trigger(&app, &body, "long-first").await?;
    assert_eq!(status, StatusCode::OK, "{original}");
    let pending = app.read(|tx| tx.require("speed:pending"))?;
    assert_eq!(pending["report_budget_ms"], 390_000);
    let dispatch = heartbeat(&app, session, 2).await?;
    let probe = &dispatch["speed_probes"][0];
    assert_eq!(probe["max_duration_sec"], 360);
    assert_eq!(probe["tokenizer_version"], "tok_est_v2");
    assert_eq!(probe["requested_effort"], "high");
    app.write(|tx| {
        finish_before_cooldown(
            tx,
            &json!({
                "outcome":"failed","sample_quality":"failed","observed_model":"neon",
                "observed_effort":"high","skip_or_error_reason":"network_error",
                "dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
                "short_answer_class":"platform_transient_error","page_closed_confirmed":true
            }),
        )
    })?;
    body["retry_of_group_id"] = original["sample_group_id"].clone();
    body["max_duration_sec"] = json!(300);
    assert_eq!(
        trigger(&app, &body, "bad-retry").await?.0,
        StatusCode::CONFLICT
    );
    body["max_duration_sec"] = json!(360);
    assert_eq!(trigger(&app, &body, "good-retry").await?.0, StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn variable_load_is_not_a_retry_reason_or_an_idle_baseline() -> Result<()> {
    let (_dir, app) = test_app()?;
    let session = ready_runner(&app, &["carbon"], true, true).await?;
    let body = json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"carbon"});
    let (status, receipt) = trigger(&app, &body, "variable-load").await?;
    assert_eq!(status, StatusCode::OK);
    heartbeat(&app, session, 2).await?;
    app.write(|tx| {
        let mut pending=tx.require("speed:pending")?;
        pending["load_changed"]=json!(true);
        super::finish_gemini(tx,&pending,&json!({
            "outcome":"completed","sample_quality":"ok","observed_model":"carbon",
            "observed_effort":"low","dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
            "short_answer_class":"none","page_closed_confirmed":true,"nonce_matched":true,"text_regressed":false,
            "finish_basis":"toolbar","prompt_version":2,"steady_est_tps":48.75,"dup_ngram_ratio":0.08
        }),crate::now())
    })?;
    let result = app.read(|tx| {
        tx.require(&format!(
            "sample:{}",
            receipt["sample_id"].as_str().unwrap()
        ))
    })?;
    assert_eq!(result["experience_valid"], true);
    assert_eq!(result["baseline_eligible"], false);
    assert_eq!(result["load_changed"], true);
    assert_eq!(result["retry_eligible"], false);
    assert_eq!(result["terminal_reason"], "ok");
    assert_eq!(result["identity_status"], "verified");
    assert!(app.read(|tx| tx.get("speed:retryable"))?.is_none());
    Ok(())
}
