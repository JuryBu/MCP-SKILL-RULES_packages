use super::{MODEL, assert_clean, control, fixture, measured, passage, remote, trigger};
use crate::{App, text};
use anyhow::Result;
use serde_json::{Value, json};
use std::time::Duration;

fn admit(app: &App, body: Value) -> Result<Value> {
    let request = serde_json::from_value(body)?;
    app.sample_admission(|tx| control::trigger(app, tx, &request))
}

fn select_model(app: &App, id: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{id}")))
}

#[test]
fn calibrated_integer_weights_preserve_v1() {
    let v2 = super::super::estimate_v2;
    assert_eq!(v2("dot", 2100, 4120, 200), 3020);
    assert_eq!(v2("gemini_web", 2100, 4120, 200), 2810);
    assert_eq!(super::estimate(2100, 4120, 200), 2700);
    for provider in ["dot", "gemini_web"] {
        assert_eq!(v2(provider, 0, 0, 0), 0);
        assert_eq!(v2(provider, 0, 1, 1), 1);
        assert_eq!(v2(provider, 0, 4, 2), 2);
        assert_eq!(v2(provider, u64::MAX, u64::MAX, u64::MAX), u64::MAX);
    }
}

#[tokio::test]
async fn direct_targets_and_effort_have_distinct_bounds() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let body = json!({"provider":"dot","sample_kind":"dot_progress_diff","requested_model":MODEL});
    for extra in [
        json!({"target_bytes":1023}),
        json!({"target_bytes":20001}),
        json!({"target_bytes":2000,"target_tokens":2000}),
        json!({"requested_effort":"arbitrary"}),
        json!({"max_duration_sec":180}),
        json!({"sample_kind":"dot_result_long","target_bytes":5000}),
        json!({"sample_kind":"dot_result_long","target_tokens":3999}),
    ] {
        let mut request = body.clone();
        request
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(admit(&app, request).is_err());
        assert!(app.read(|tx| tx.active_tasks())?.is_empty());
    }
    for (extra, expected) in [
        (json!({}), 6000),
        (json!({"target_bytes":1024}), 1024),
        (json!({"target_bytes":20000}), 20000),
        (json!({"target_tokens":4100}), 4100),
    ] {
        let (_temp, current) = fixture().await?;
        let mut request = body.clone();
        request
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let receipt = admit(&current, request)?;
        let task = select_model(&current, text(&receipt, "task_id")?)?;
        assert_eq!(task["target_bytes"], expected);
        assert_eq!(task["target_tokens"], expected);
        assert_eq!(task["tokenizer_version"], "tok_est_v2");
        assert_eq!(receipt["target_bytes"], expected);
    }
    Ok(())
}

#[tokio::test]
async fn selected_effort_on_both_legs_and_no_cross_model_default() -> Result<()> {
    for (requested, effort, expected) in [
        ("gpt-6.2-sol", Some("low"), Some("low")),
        ("gpt-6.2-sol", None, None),
        ("gpt-6.2-astra", None, Some("ultra")),
        ("gpt-6.2-astra", Some("xhigh"), Some("xhigh")),
    ] {
        let (_directory, mut app) = fixture().await?;
        std::sync::Arc::make_mut(&mut app.config)["dot_defaults"] =
            json!({"model":"gpt-6.2-astra","effort":"ultra"});
        app.write(|tx| {
            let mut account = tx.require("acct:isolated")?;
            account["models"] = json!(["gpt-6.2-astra", "gpt-6.2-sol"]);
            tx.put("acct:isolated", &account)
        })?;
        let mut body = json!({"provider":"dot","sample_kind":"dot_result_long","requested_model":requested,"requested_effort":"persistent","order":"LS"});
        assert!(
            admit(&app, body.clone())
                .unwrap_err()
                .to_string()
                .contains("EFFORT_UNSUPPORTED_FOR_MODEL")
        );
        body["requested_effort"] = json!(effort);
        let receipt = admit(&app, body)?;
        let first = select_model(&app, text(&receipt, "task_id")?)?;
        let group = text(&receipt, "sample_group_id")?;
        let second = app.read(|tx| tx.require(&format!("speed:next:{group}")))?;
        for mut task in [first, second] {
            assert_eq!(task["model"], requested);
            assert_eq!(task["effort"], json!(expected));
            assert_eq!(task["requested_runtime"]["effort"], json!(expected));
            assert_eq!(task["requested_effort"], json!(expected));
            assert_eq!(task["sample_prompt_version"], 3);
            let reported = json!({"verified_runtime":{"model":requested,"effort":"max","subagent_count":1,"verification_source":"platform_receipt"}});
            super::super::dot::observe_runtime(&mut task, &reported, true);
            assert_eq!(task["sample_runtime_mismatch"], expected.is_some());
            assert_eq!(task["sample_runtime_verified"], expected.is_none());
        }
    }
    Ok(())
}

async fn leg(app: &App, id: &str, content: String, runtime: Value, delay: u64) -> Result<Value> {
    let task = select_model(app, id)?;
    let grant = remote(app, "claim_task", json!({"task_id":id}))?;
    let clock = Default::default();
    let ready = json!({"task_id":id,"lease_token":grant["lease_token"],"summary":"PROBE_READY","percent":5,
        "verified_runtime":{"model":MODEL,"effort":"max"}});
    measured(app, &clock, "report_progress", ready).await?;
    tokio::time::sleep(Duration::from_millis(delay)).await;
    let complete = json!({"task_id":id,"lease_token":grant["lease_token"],"result":content,"verified_runtime":runtime});
    let answer = measured(app, &clock, "complete_task", complete.clone()).await?;
    assert_eq!(remote(app, "complete_task", complete)?, answer);
    app.read(|tx| tx.require(&format!("sample:{}", text(&task, "sample_id")?)))
}

#[tokio::test]
async fn first_leg_conflict_and_bad_quality_end_without_successor() -> Result<()> {
    for (body, runtime, reason) in [
        (
            passage(350),
            json!({"model":"other","effort":"max","subagent_count":1}),
            "runtime_mismatch",
        ),
        (
            passage(350),
            json!({"model":MODEL,"effort":"max","subagent_count":2}),
            "runtime_mismatch",
        ),
        ("短".into(), json!({}), "short_output"),
        ("重复".repeat(400), json!({}), "low_entropy"),
    ] {
        let (_directory, app) = fixture().await?;
        let receipt = trigger(&app, "dot_result_long")?;
        let record = leg(
            &app,
            text(&receipt, "task_id")?,
            format!("{body}\nPROBE_END_SHORT"),
            runtime,
            4,
        )
        .await?;
        assert_eq!(record["group_final"], true);
        assert_eq!(record["terminal_reason"], reason);
        assert_eq!(record["retry_eligible"], false);
        assert_eq!(record["experience_valid"], false);
        if reason == "runtime_mismatch" {
            assert_eq!(record["identity_status"], "mismatch");
        }
        assert!(app.read(|tx| tx.active_tasks())?.is_empty());
        assert!(app.read(|tx| tx.scan("speed:next:"))?.is_empty());
        assert_clean(&app)?;
    }
    Ok(())
}

#[tokio::test]
async fn old_pair_completed_after_upgrade_does_not_acquire_a_new_verification() -> Result<()> {
    let (_directory, app) = fixture().await?;
    let ticket = super::legacy_pair(&app)?;
    let proof = json!({"model":MODEL,"effort":"max","subagent_count":1});
    let short = leg(
        &app,
        text(&ticket, "task_id")?,
        format!("{}\nPROBE_END_SHORT", passage(350)),
        proof.clone(),
        4,
    )
    .await?;
    assert_eq!(short["pair_pending"], true);
    let tasks = app.read(|tx| tx.active_tasks())?;
    let long = leg(
        &app,
        text(&tasks[0], "task_id")?,
        format!("{}\nPROBE_END_LONG", passage(3600)),
        proof,
        350,
    )
    .await?;
    assert_eq!(long["group_final"], true);
    assert_eq!(long["runtime_verified"], true);
    assert_eq!(long["long"]["est_tokens"], 2520);
    assert_eq!(long["terminal_reason"], "ok");
    for row in [short, long] {
        assert_eq!(row["tokenizer_version"], "tok_est_v1");
        for field in ["experience_valid", "baseline_eligible", "identity_status"] {
            assert!(row.get(field).is_none(), "{field}");
        }
    }
    assert_clean(&app)
}

#[tokio::test]
async fn conflicting_receipts_across_legs_do_not_become_an_unknown_identity() -> Result<()> {
    for earlier in [None, Some("unexpected_heartbeat")] {
        let (_directory, app) = fixture().await?;
        let receipt = trigger(&app, "dot_result_long")?;
        let proof = |effort: &str| json!({"model":MODEL,"effort":effort,"subagent_count":1,"verification_source":"platform_receipt"});
        let first = leg(
            &app,
            text(&receipt, "task_id")?,
            format!("{}\nPROBE_END_SHORT", passage(350)),
            proof("max"),
            4,
        )
        .await?;
        assert_eq!(first["pair_pending"], true);
        let tasks = app.read(|tx| tx.active_tasks())?;
        if let Some(issue) = earlier {
            app.write(|tx| {
                let mut task = tx.require(&format!("task:{}", text(&tasks[0], "task_id")?))?;
                task["sample_fault"] = json!(issue);
                tx.save_task(&task)
            })?;
        }
        let last = leg(
            &app,
            text(&tasks[0], "task_id")?,
            format!("{}\nPROBE_END_LONG", passage(3320)),
            proof("ultra"),
            350,
        )
        .await?;
        assert_eq!(last["identity_status"], "mismatch");
        assert_eq!(
            last["terminal_reason"],
            earlier.unwrap_or("runtime_mismatch")
        );
        assert_eq!(last["conflict_fields"], json!(["effort"]));
        assert_eq!(last["experience_valid"], false);
        assert_eq!(last["baseline_eligible"], false);
        assert_eq!(last["retry_eligible"], false);
        assert!(last["marginal_tps"].is_null() && last["marginal_cps"].is_null());
        assert_clean(&app)?;
    }
    Ok(())
}

#[tokio::test]
async fn missing_receipt_or_varying_load_preserves_delivery_not_calibration() -> Result<()> {
    for (missing, changed) in [(true, false), (false, true), (false, false)] {
        let (_directory, app) = fixture().await?;
        let receipt = trigger(&app, "dot_result_long")?;
        let first = text(&receipt, "task_id")?;
        if changed {
            app.write(|tx| {
                let mut task = tx.require(&format!("task:{first}"))?;
                task["load_changed"] = json!(true);
                tx.save_task(&task)
            })?;
        }
        let reported = json!({"model":MODEL,"effort":"max","subagent_count":1,"verification_source":"platform_receipt"});
        let proof = if missing {
            json!({"subagent_count":1})
        } else {
            reported.clone()
        };
        let initial = leg(
            &app,
            first,
            format!("{}\nPROBE_END_SHORT", passage(350)),
            proof,
            4,
        )
        .await?;
        assert_eq!(initial["group_final"], false);
        assert_eq!(initial["experience_valid"], false);
        assert_eq!(initial["retry_eligible"], false);
        let tasks = app.read(|tx| tx.active_tasks())?;
        assert_eq!(tasks.len(), 1);
        let record = leg(
            &app,
            text(&tasks[0], "task_id")?,
            format!("{}\nPROBE_END_LONG", passage(3320)),
            reported,
            350,
        )
        .await?;
        assert_eq!(record["terminal_reason"], "ok");
        assert_eq!(record["experience_valid"], true);
        assert_eq!(record["baseline_eligible"], !missing && !changed);
        assert_eq!(
            record["identity_status"],
            if missing {
                "unconfirmed_receipt"
            } else {
                "verified"
            }
        );
        assert_eq!(record["load_changed"] == true, changed);
        assert_eq!(record["runtime_verified"], !missing);
        assert_eq!(record["retry_eligible"], false);
        assert_eq!(record["tokenizer_version"], "tok_est_v2");
        assert!(record["marginal_tps"].as_f64().unwrap() > 0.0);
        assert!(record["marginal_cps"].as_f64().unwrap() > 0.0);
        assert_eq!(app.read(|tx| tx.scan("sample:"))?.len(), 2);
        assert_clean(&app)?;
    }
    Ok(())
}
