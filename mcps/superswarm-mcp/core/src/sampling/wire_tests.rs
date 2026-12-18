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
