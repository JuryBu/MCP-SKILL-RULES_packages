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

async fn ready_runner(app: &App, models: &[&str], v2: bool, task_speed: bool) -> Result<u64> {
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
            "capabilities":{"gemini_v2_models":v2,"gemini_task_speed_v1":task_speed}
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
async fn task_speed_only_rejects_effort_before_admission_and_replay() -> Result<()> {
    let (_directory, app) = test_app()?;
    let legacy = ready_runner(&app, &["4_neon"], true, false).await?;
    let mut body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":" 4 - NEON "
    });
    let (status, _) = trigger(&app, &body, "legacy").await?;
    assert!(!status.is_success());
    assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    assert!(heartbeat(&app, legacy, 2).await?["speed_probes"].is_null());

    let session = ready_runner(&app, &["4_neon"], true, true).await?;
    let pool = crate::local::pool_status(&app)?;
    assert_eq!(
        pool["runners"][0]["capabilities"]["gemini_task_speed_v1"],
        true
    );
    for effort in ["low", "medium", "high", "ultra", ""] {
        body["requested_effort"] = json!(effort);
        let (status, response) = trigger(&app, &body, "explicit").await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(response["error"]["code"], "INVALID_ARGUMENT");
        assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    }
    body["requested_effort"] = Value::Null;
    let (status, receipt) = trigger(&app, &body, "explicit").await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(
        trigger(&app, &body, "explicit").await?,
        (status, receipt.clone())
    );
    let pending = app.read(|tx| tx.require("speed:pending"))?;
    assert_eq!(pending["sample_id"], receipt["sample_id"]);
    assert_eq!(pending["requested_model"], "neon");
    assert_eq!(pending["mode"], "task");
    assert!(pending["requested_effort"].is_null());
    body["requested_effort"] = json!("high");
    assert_eq!(
        trigger(&app, &body, "explicit").await?.0,
        StatusCode::BAD_REQUEST
    );
    body["requested_effort"] = Value::Null;
    body["target_tokens"] = json!(2000);
    let (status, response) = trigger(&app, &body, "explicit").await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(response["error"]["code"], "IDEMPOTENCY_CONFLICT");
    let reply = heartbeat(&app, session, 2).await?;
    let probe = &reply["speed_probes"][0];
    assert_eq!(probe["probe_id"], receipt["sample_id"]);
    assert_eq!(probe["requested_model"], "neon");
    assert_eq!(probe["mode"], "task");
    assert_eq!(probe.get("requested_effort"), Some(&Value::Null));
    assert!(heartbeat(&app, session, 3).await?["speed_probes"].is_null());
    Ok(())
}

#[tokio::test]
async fn implicit_probe_model_matches_task_default_and_calibration() -> Result<()> {
    for (configured, expected) in [(None, "carbon"), (Some("4_neon"), "neon")] {
        let (_directory, mut app) = test_app()?;
        Arc::make_mut(&mut app.config)["gemini_defaults"] = json!({"model":configured});
        let session = ready_runner(&app, &["neon", "carbon"], true, true).await?;
        let request = json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream"});
        let (status, _) = trigger(&app, &request, "implicit").await?;
        assert_eq!(status, StatusCode::OK);
        let reply = heartbeat(&app, session, 2).await?;
        assert_eq!(reply["speed_probes"][0]["requested_model"], expected);
        let profile = app.read(|tx| super::calibration::view(&app, tx, &json!({})))?;
        assert_eq!(
            profile["providers"]["gemini_web"]["default_model"],
            expected
        );
    }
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
        owner.as_object_mut().unwrap().remove("gemini_task_speed_v1");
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
        json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","requested_model":"neon"}),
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
        "observed_effort":null,"skip_or_error_reason":"network_error",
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
    assert!(first["observed_effort"].is_null());
    assert_eq!(first["mode"], "task");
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
    let mut body = json!({"provider":"gemini_web","requested_model":"carbon","requested_effort":null,"sample_kind":"gemini_cdp_stream","max_duration_sec":360});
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
        "requested_model":"neon","requested_effort":null,"max_duration_sec":360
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
    assert_eq!(pending["report_budget_ms"], 420_000);
    let dispatch = heartbeat(&app, session, 2).await?;
    let probe = &dispatch["speed_probes"][0];
    assert_eq!(probe["max_duration_sec"], 360);
    assert_eq!(probe["tokenizer_version"], "tok_est_v2");
    assert_eq!(probe["mode"], "task");
    assert!(probe["requested_effort"].is_null());
    app.write(|tx| {
        finish_before_cooldown(
            tx,
            &json!({
                "outcome":"failed","sample_quality":"failed","observed_model":"neon",
                "observed_effort":null,"skip_or_error_reason":"network_error",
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
    // 校验省略 max_duration_sec 时默认 240s 与 +60s 报告裕量 (300_000ms)
    app.write(|tx| tx.del("speed:pending"))?;
    let default_body = json!({"provider":"gemini_web","requested_model":"neon","requested_effort":null,"sample_kind":"gemini_cdp_stream"});
    let (st_def, res_def) = trigger(&app, &default_body, "default-dur-240").await?;
    assert_eq!(st_def, StatusCode::OK, "{res_def}");
    let pending_def = app.read(|tx| tx.require("speed:pending"))?;
    assert_eq!(pending_def["max_duration_sec"], 240);
    assert_eq!(pending_def["report_budget_ms"], 300_000);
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
            "observed_effort":null,"dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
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
    assert!(app.read(|tx| tx.get(super::retry::TICKETS))?.is_none());
    Ok(())
}

#[tokio::test]
async fn retry_during_cooldown_returns_http_409_with_retry_after_sec() -> Result<()> {
    let (_directory, app) = test_app()?;
    ready_runner(&app, &["neon"], true, true).await?;
    let at = crate::now();
    let group_id = "grp_11112222333344445555666677778888";
    app.write(|tx| {
        tx.put(
            super::retry::TICKETS,
            &json!({
                group_id: {
                    "provider":"gemini_web","model":"neon","mode":"task",
                    "kind":"gemini_cdp_stream","target":2000,"max_duration_sec":180,
                    "unknown_short":true,"not_before_at":at + 45_000,"expires_at":at + 600_000
                }
            }),
        )
    })?;
    let body = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"neon","requested_effort":null,
        "target_tokens":2000,"max_duration_sec":180,"retry_of_group_id":group_id
    });
    let (status, reply) = trigger(&app, &body, "cooldown-409-check").await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(reply["error"]["code"], "SAMPLE_RETRY_COOLDOWN");
    assert!(
        reply["retry_after_sec"]
            .as_u64()
            .is_some_and(|s| (1..=45).contains(&s))
    );
    assert!(app.read(|tx| tx.get("speed:pending"))?.is_none());
    assert!(
        app.read(|tx| tx.get(super::retry::TICKETS))?
            .unwrap()
            .get(group_id)
            .is_some()
    );
    Ok(())
}

#[tokio::test]
async fn gemini_sampling_rotates_lru_and_avoids_recently_failed_slot() -> Result<()> {
    let (_directory, app) = test_app()?;
    let slots = ["gem-1", "gem-2", "gem-3"];
    app.write(|tx| {
        for slot in slots {
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"gemini_web","enabled":true,"queue":"fixture",
                    "scopes":["read","work"],"models":["neon"],"soft_cap":1,"hard_cap":1
                }),
            )?;
        }
        tx.put(
            &format!("device:{RUNNER}"),
            &json!({"hash":sha(TOKEN),"machine_role":"training","enabled":true,"slots":slots}),
        )
    })?;
    let reg = runner_post(
        &app,
        "register",
        &json!({
            "runner_id":RUNNER,"machine_role":"training","boot_instance_id":"rot-boot",
            "protocol_version":"0.2","max_browser_pages":1,
            "slots":[
                {"slot_id":"gem-1","provider":"gemini_web","cdp_port":19230,"state":"ready"},
                {"slot_id":"gem-2","provider":"gemini_web","cdp_port":19231,"state":"ready"},
                {"slot_id":"gem-3","provider":"gemini_web","cdp_port":19232,"state":"ready"}
            ],
            "capabilities":{"gemini_v2_models":true,"gemini_task_speed_v1":true,"gemini_speed_v2":true,"gemini_short_turn_verify":true}
        }),
    )
    .await?;
    let session = reg["session_gen"].as_u64().unwrap();
    runner_post(
        &app,
        "heartbeat",
        &json!({
            "session_gen":session,"heartbeat_seq":1,"avail_ram_mb":8192,"mem_load_pct":25,
            "admit_new_dispatch":true,"counters":{"browser_active_pages":0},
            "slots":[
                {"slot_id":"gem-1","state":"ready"},
                {"slot_id":"gem-2","state":"ready"},
                {"slot_id":"gem-3","state":"ready"}
            ],
            "active_leases":[]
        }),
    )
    .await?;

    let req = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"neon","requested_effort":null,"target_tokens":2000
    });
    let mut picked = Vec::new();
    for (idx, expected_slot) in ["gem-1", "gem-2", "gem-3", "gem-1"].into_iter().enumerate() {
        let (status, receipt) = trigger(&app, &req, &format!("rot-{idx}")).await?;
        assert_eq!(status, StatusCode::OK);
        let pending = app.read(|tx| tx.require("speed:pending"))?;
        let slot = pending["slot_id"].as_str().unwrap().to_owned();
        assert_eq!(slot, expected_slot);
        picked.push(slot.clone());
        // SAMPLE_BUSY 时不推进轮转游标
        let (busy_status, _) = trigger(&app, &req, &format!("rot-busy-{idx}")).await?;
        assert_eq!(busy_status, StatusCode::CONFLICT);
        // 正常结案释放 pending
        let at = crate::now();
        app.write(|tx| {
            let mut p = tx.require("speed:pending")?;
            p["dispatched_at"] = json!(at.saturating_sub(15_000));
            p["concurrent_tasks"] = json!(0);
            crate::sampling::finish_gemini(
                tx,
                &p,
                &json!({
                    "observed_model":"neon","observed_effort":null,"outcome":"completed",
                    "sample_quality":"ok","skip_or_error_reason":null,"tokenizer_version":"tok_est_v2",
                    "dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
                    "short_answer_class":"none","page_closed_confirmed":true,"nonce_matched":true,
                    "text_regressed":false,"finish_basis":"toolbar","prompt_version":2,
                    "steady_est_tps":105.0,"steady_cps":130.0,"dup_ngram_ratio":0.05
                }),
                at,
            )
        })?;
        assert!(receipt["ok"] == true);
    }
    assert_eq!(picked, vec!["gem-1", "gem-2", "gem-3", "gem-1"]);

    // 下一个本该轮到 gem-2，让它出 unclassified_short 失效
    let (s, _) = trigger(&app, &req, "rot-fail-g2").await?;
    assert_eq!(s, StatusCode::OK);
    let at = crate::now();
    app.write(|tx| {
        let mut p = tx.require("speed:pending")?;
        assert_eq!(p["slot_id"], "gem-2");
        p["dispatched_at"] = json!(at.saturating_sub(5_000));
        p["concurrent_tasks"] = json!(0);
        crate::sampling::finish_gemini(
            tx,
            &p,
            &json!({
                "observed_model":"neon","observed_effort":null,"outcome":"completed",
                "sample_quality":"short_output","skip_or_error_reason":null,"tokenizer_version":"tok_est_v2",
                "dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
                "short_answer_class":"unclassified_short","short_turn_verified":true,
                "page_closed_confirmed":true,"nonce_matched":false,"answer_chars":20,
                "text_regressed":false,"finish_basis":"toolbar","prompt_version":2
            }),
            at,
        )
    })?;

    // 接下来两轮应自动避开 60m 失败冷却中的 gem-2，在 gem-3 与 gem-1 间轮转
    for (idx, expected) in ["gem-3", "gem-1"].into_iter().enumerate() {
        let (st, _) = trigger(&app, &req, &format!("rot-avoid-{idx}")).await?;
        assert_eq!(st, StatusCode::OK);
        let p = app.read(|tx| tx.require("speed:pending"))?;
        assert_eq!(p["slot_id"], expected);
        app.write(|tx| tx.del("speed:pending"))?;
    }

    // 显式指定 slot_id="gem-2" 仍严格尊重指定权
    let explicit = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"neon","requested_effort":null,"slot_id":"gem-2","target_tokens":2000
    });
    let (st, _) = trigger(&app, &explicit, "rot-explicit-g2").await?;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(app.read(|tx| tx.require("speed:pending"))?["slot_id"], "gem-2");
    Ok(())
}

#[tokio::test]
async fn dot_sampling_skips_resubscribe_recommended_slot_when_healthy_exists() -> Result<()> {
    let (_directory, app) = test_app()?;
    let suspect_at = crate::now().saturating_sub(20 * 60_000);
    app.write(|tx| {
        tx.put(
            "acct:dot-suspect",
            &json!({
                "principal_id":"dot-suspect","provider":"dot","enabled":true,"queue":"q1",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":3,"hard_cap":6,"weight":5,"priority":-1,
                "dot_suspect_at":suspect_at
            }),
        )?;
        tx.put(
            "acct:dot-healthy",
            &json!({
                "principal_id":"dot-healthy","provider":"dot","enabled":true,"queue":"q2",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":2,"hard_cap":4,"weight":1,"priority":0
            }),
        )
    })?;
    let body = json!({
        "provider":"dot","sample_kind":"dot_result_long",
        "requested_model":"gpt-6.2-astra","requested_effort":"ultra","target_tokens":4000
    });
    let (status, reply) = trigger(&app, &body, "dot-skip-suspect").await?;
    assert_eq!(status, StatusCode::OK);
    let task_id = reply["task_id"].as_str().unwrap();
    let task = app.read(|tx| tx.require(&format!("task:{task_id}")))?;
    assert_eq!(task["slot_id"], "dot-healthy");
    Ok(())
}

#[tokio::test]
async fn dot_sampling_falls_back_when_healthy_is_cooling_and_protects_critical_budget() -> Result<()>
{
    let (_directory, app) = test_app()?;
    let now_ms = crate::now();
    let suspect_at = now_ms.saturating_sub(20 * 60_000);
    // 1. 健康槽冷却中，已过 15m 避让期的疑似哑槽应能兜底而不被误饿死
    app.write(|tx| {
        tx.put(
            "acct:dot-cooling",
            &json!({
                "principal_id":"dot-cooling","provider":"dot","enabled":true,"queue":"q1",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":2,"hard_cap":4,"weight":1,"cooldown_until":now_ms + 3_600_000
            }),
        )?;
        tx.put(
            "acct:dot-suspect-fb",
            &json!({
                "principal_id":"dot-suspect-fb","provider":"dot","enabled":true,"queue":"q2",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":3,"hard_cap":6,"weight":5,"dot_suspect_at":suspect_at
            }),
        )
    })?;
    let body = json!({
        "provider":"dot","sample_kind":"dot_result_long",
        "requested_model":"gpt-6.2-astra","requested_effort":"ultra","target_tokens":4000
    });
    let (status, reply) = trigger(&app, &body, "dot-fallback-when-cooling").await?;
    assert_eq!(status, StatusCode::OK);
    let task_id = reply["task_id"].as_str().unwrap();
    assert_eq!(
        app.read(|tx| tx.require(&format!("task:{task_id}")))?["slot_id"],
        "dot-suspect-fb"
    );

    // 2. 极危血条旧槽 (<5%) vs 健康血条刚抽过的新槽：Dot 测速绝不踹极危槽
    let (_dir2, app2) = test_app()?;
    let now2 = crate::now();
    app2.write(|tx| {
        tx.put(
            "acct:dot-crit",
            &json!({
                "principal_id":"dot-crit","provider":"dot","enabled":true,"queue":"q1",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":2,"hard_cap":4,"weight":1,"daily_budget_seconds":36_000
            }),
        )?;
        tx.put(
            "acct:dot-ok",
            &json!({
                "principal_id":"dot-ok","provider":"dot","enabled":true,"queue":"q2",
                "scopes":["read","work","subscribe"],"models":["gpt-6.2-astra"],
                "soft_cap":2,"hard_cap":4,"weight":1,"daily_budget_seconds":36_000
            }),
        )?;
        // 让 dot-crit 过去 24h 已烧掉 9.8h（剩 2% -> critical band=2）
        tx.put("notice-meta:usage-salt", &json!("wire-budget-salt"))?;
        let digest = sha("superswarm-usage-v1:wire-budget-salt:dot:dot-crit");
        tx.put(
            "usage:u_crit_1",
            &json!({
                "event_id":"ev:u_crit_1","task_id":"task_crit_1","provider":"dot",
                "slot_id":digest,"status":"completed","completed_at":now2.saturating_sub(60_000),
                "claimed_duration_ms":35_280_000_u64,"active_agent_seconds":35_280.0
            }),
        )?;
        // 即便 dot-ok 刚刚才被抽过（pick_seq 更大），仍必须选健康血条的 dot-ok 而非极危 dot-crit
        super::rotation::record_picked(tx, "dot", "gpt-6.2-astra", "dot-ok", now2)
    })?;
    let (st2, rep2) = trigger(&app2, &body, "dot-protect-critical").await?;
    assert_eq!(st2, StatusCode::OK);
    let tid2 = rep2["task_id"].as_str().unwrap();
    assert_eq!(
        app2.read(|tx| tx.require(&format!("task:{tid2}")))?["slot_id"],
        "dot-ok"
    );
    Ok(())
}

#[tokio::test]
async fn gemini_cross_model_slot_failure_avoids_poisoned_slot_and_rotates_across_models()
-> Result<()> {
    let (_directory, app) = test_app()?;
    let slots = ["gem-1", "gem-2", "gem-3"];
    app.write(|tx| {
        for slot in slots {
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"gemini_web","enabled":true,"queue":"fixture",
                    "scopes":["read","work"],"models":["neon","carbon"],"soft_cap":1,"hard_cap":1
                }),
            )?;
        }
        tx.put(
            &format!("device:{RUNNER}"),
            &json!({"hash":sha(TOKEN),"machine_role":"training","enabled":true,"slots":slots}),
        )
    })?;
    let reg = runner_post(
        &app,
        "register",
        &json!({
            "runner_id":RUNNER,"machine_role":"training","boot_instance_id":"xmodel-boot",
            "protocol_version":"0.2","max_browser_pages":1,
            "slots":[
                {"slot_id":"gem-1","provider":"gemini_web","cdp_port":19230,"state":"ready"},
                {"slot_id":"gem-2","provider":"gemini_web","cdp_port":19231,"state":"ready"},
                {"slot_id":"gem-3","provider":"gemini_web","cdp_port":19232,"state":"ready"}
            ],
            "capabilities":{"gemini_v2_models":true,"gemini_task_speed_v1":true,"gemini_speed_v2":true,"gemini_short_turn_verify":true}
        }),
    )
    .await?;
    let session = reg["session_gen"].as_u64().unwrap();
    runner_post(
        &app,
        "heartbeat",
        &json!({
            "session_gen":session,"heartbeat_seq":1,"avail_ram_mb":12000,"mem_load_pct":30,
            "admit_new_dispatch":true,"counters":{"browser_active_pages":0},
            "slots":[
                {"slot_id":"gem-1","state":"ready"},
                {"slot_id":"gem-2","state":"ready"},
                {"slot_id":"gem-3","state":"ready"}
            ],
            "active_leases":[]
        }),
    )
    .await?;

    // 1. neon 在 gem-1 遇 unclassified_short 失败，记录通道级 + 模型级避错
    let neon_req = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"neon","requested_effort":null,"target_tokens":2000
    });
    let (st, _) = trigger(&app, &neon_req, "xm-neon-1").await?;
    assert_eq!(st, StatusCode::OK);
    let first_slot = app.read(|tx| tx.require("speed:pending"))?["slot_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(first_slot, "gem-1");
    app.write(|tx| {
        let mut pending = tx.require("speed:pending")?;
        let at = crate::now();
        pending["dispatched_at"] = json!(at);
        pending["concurrent_tasks"] = json!(0);
        pending["short_turn_verify_supported"] = json!(true);
        super::finish_gemini(
            tx,
            &pending,
            &json!({
                "observed_model":"neon","observed_effort":null,"outcome":"completed",
                "sample_quality":"short_output","skip_or_error_reason":null,"tokenizer_version":"tok_est_v2",
                "dispatch_stage":"stopped_settled","stop_check_state":"stopped_confirmed",
                "short_answer_class":"unclassified_short","short_turn_verified":true,
                "page_closed_confirmed":true,"nonce_matched":false,"answer_chars":20,
                "text_regressed":false,"finish_basis":"toolbar","prompt_version":2
            }),
            at,
        )
    })?;

    // 2. 紧接着换模型测 carbon：即使 carbon 从未在 gem-1 跑过，也必须避开刚毒化的 gem-1，并在 gem-2 / gem-3 间按通道单调序号轮转！
    let carbon_req = json!({
        "provider":"gemini_web","sample_kind":"gemini_cdp_stream",
        "requested_model":"carbon","requested_effort":null,"target_tokens":1500
    });
    for (idx, expected) in ["gem-2", "gem-3"].into_iter().enumerate() {
        let (st, _) = trigger(&app, &carbon_req, &format!("xm-carbon-{idx}")).await?;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            app.read(|tx| tx.require("speed:pending"))?["slot_id"],
            expected
        );
        app.write(|tx| tx.del("speed:pending"))?;
    }
    Ok(())
}
