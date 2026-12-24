use super::*;
use std::fs;

const STAMP: u64 = 1_797_495_123_456;

fn calibration_profile() -> Value {
    json!({
        "schema_version": "cal_v1",
        "generated_at": 1_797_495_600_000_i64,
        "date_range": { "from": "2026-11-26", "to": "2026-12-17" },
        "idle_gap_sec": 180,
        "sources": {
            "agy": { "sessions": 120, "segments": 240, "steps": 4800, "rejected_rows": 12,
                "median_streaming_tps": 115.0, "median_ttft_sec": 6.8 },
            "codex": { "sessions": 85, "segments": 190, "events": 6200, "deduped_replay_rows": 19,
                "median_streaming_tps": null, "median_ttft_sec": null }
        },
        "provider_defaults": {
            "dot": { "source": "codex", "stratum": "all_combined", "local_speed_baseline_tps": null },
            "gemini_web": { "source": "agy", "stratum": "all_combined", "local_speed_baseline_tps": 115.0 }
        },
        "strata": {
            "codex": { "all_combined": {
                "n_segments": 190, "active_sec_sum": 180000.0,
                "q_output_per_active_sec": 18.5, "r_input_per_output": 28.0,
                "cached_share_of_input": 0.82, "reasoning_share_of_output": 0.45,
                "effective_duty_alpha": 0.25,
                "holdout_n_segments": 55, "holdout_output_ratio": 1.08, "holdout_output_wape": 0.34,
                "holdout_input_ratio": 1.04, "holdout_input_wape": 0.38,
                "bootstrap_q_p10_p90": [14.2, 23.8], "bootstrap_r_p10_p90": [21.5, 36.2]
            }, "heavy_build": null, "pure_reasoning": null, "general_engineering": null },
            "agy": { "all_combined": {
                "n_segments": 240, "active_sec_sum": 210000.0,
                "q_output_per_active_sec": 22.0, "r_input_per_output": 35.0,
                "cached_share_of_input": 0.91, "reasoning_share_of_output": 0.52,
                "effective_duty_alpha": 0.22,
                "holdout_n_segments": 72, "holdout_output_ratio": 0.96, "holdout_output_wape": 0.29,
                "holdout_input_ratio": 1.02, "holdout_input_wape": 0.31,
                "bootstrap_q_p10_p90": [17.8, 27.4], "bootstrap_r_p10_p90": [27.0, 44.5]
            }, "heavy_build": null, "pure_reasoning": null, "general_engineering": null }
        },
        "disclaimer": "synthetic-private-value-not-for-output",
    })
}

fn save(app: &crate::App, profile: &Value) -> Result<()> {
    fs::write(
        app.root().join("telemetry/calibration-profile.json"),
        serde_json::to_vec(profile)?,
    )?;
    Ok(())
}

fn configured_app() -> Result<(tempfile::TempDir, crate::App)> {
    let (temp, mut app) = crate::test_app()?;
    let config = std::sync::Arc::make_mut(&mut app.config);
    config["dot_defaults"] = json!({"model":"GPT-6.3 Astra", "effort":"ultra"});
    config["gemini_defaults"] = json!({"model":"carbon"});
    Ok((temp, app))
}

fn row(provider: &str, kind: &str, model: &str, stamp: u64, speed: Option<f64>) -> Value {
    let n = u8::from(speed.is_some());
    let mut sample = json!({
        "provider": provider, "model": model, "sample_kind": kind, "n": n,
        "total": 1, "rejected": 1 - n, "median_tps": speed,
        "latest_quality": if speed.is_some() { "ok" } else { "bursty" },
        "latest_at": stamp, "last_observed_at": speed.map(|_| stamp),
        "email": "PRIVATE_OWNER_SENTINEL",
    });
    if provider == "dot" {
        sample["concurrent_tasks"] = json!(0);
        sample["effort"] = json!("ultra");
        sample["prompt_version"] = json!(3);
        sample["tokenizer_version"] = json!("tok_est_v2");
        sample["identity_status"] = json!("verified");
        sample["target_tokens"] = json!(6000);
        sample["calibration_eligible"] = json!(speed.is_some());
        sample["baseline_eligible"] = json!(speed.is_some());
        sample["baseline_n"] = json!(n);
        sample["baseline_median_tps"] = json!(speed);
        sample["last_baseline_at"] = json!(speed.map(|_| stamp));
        sample["last_valid_at"] = json!(speed.map(|_| stamp));
    }
    sample
}

fn samples() -> Value {
    json!({
        "records": [{"result":"do not render this", "slot_id":"private-slot"}],
        "summary": [
            row("dot", "dot_progress_diff", "GPT-6.3 Astra", STAMP - 1, Some(72.0)),
            row("dot", "dot_result_long", "gpt-6.3-astra", STAMP, Some(81.0)),
            row("dot", "dot_progress_diff", "gpt-6.3-astra", STAMP + 2, None),
            row("dot", "dot_result_long", "GPT-6.3 Sol", STAMP + 3, Some(900.0)),
            row("gemini_web", "gemini_cdp_stream", "4_carbon", STAMP, Some(44.8)),
            row("gemini_web", "gemini_cdp_stream", "4_neon", STAMP + 1, Some(900.0)),
            row("gemini_web", "dot_result_long", "4_carbon", STAMP + 2, Some(900.0)),
        ]
    })
}

fn add_usage(
    tx: &mut crate::Tx<'_>,
    name: &str,
    provider: &str,
    status: &str,
    duration: Option<f64>,
) -> Result<()> {
    tx.put(
        &format!("usage:{name}"),
        &json!({
            "task_id":"private-task-id",
            "provider":provider, "status":status, "active_agent_seconds":duration,
            "claimed_duration_ms":123,
            "gateway_visible_bytes_in":12, "gateway_visible_bytes_out":8,
            "estimated_cloud_tokens":{"value":5}
        }),
    )
}

fn near(actual: &Value, expected: f64) {
    let actual = actual.as_f64().expect("finite estimate");
    assert!((actual - expected).abs() < 1e-8, "{actual} != {expected}");
}

#[test]
fn estimates_use_success_time_without_scaling_gemini_from_chat() -> Result<()> {
    let (_temp, app) = configured_app()?;
    save(&app, &calibration_profile())?;
    app.write(|tx| {
        add_usage(tx, "dot-completed", "dot", "completed", Some(10.0))?;
        add_usage(tx, "gemini-completed", "gemini_web", "completed", Some(20.0))?;
        add_usage(tx, "dot-cancelled", "dot", "cancelled", Some(9000.0))?;
        add_usage(tx, "gemini-expired", "gemini_web", "expired", Some(9000.0))?;
        add_usage(tx, "gemini-failed", "gemini_web", "failed", Some(9000.0))?;
        tx.put("usage:sample", &json!({
            "provider":"dot","purpose":"speed_sample","status":"completed","active_agent_seconds":9000.0
        }))?;
        Ok(())
    })?;
    let data = app.read(|tx| view(&app, tx, &samples()))?;
    assert_eq!(data["available"], true);
    assert_eq!(data["date_range"]["from"], "2026-11-26");
    assert_eq!(data["gateway"]["bytes_in"], 60);
    assert_eq!(data["gateway"]["estimated_tokens"], 25);
    near(&data["providers"]["dot"]["active_agent_seconds"], 10.0);
    near(
        &data["providers"]["gemini_web"]["active_agent_seconds"],
        20.0,
    );
    assert_eq!(
        data["providers"]["dot"]["sample"]["sample_kind"],
        "dot_result_long"
    );
    near(&data["providers"]["dot"]["v_cloud"], 81.0);
    assert!(data["providers"]["dot"]["fixed_work"].is_null());
    assert_eq!(
        data["providers"]["dot"]["scenario_status"]["fixed_work"],
        "missing_local_baseline"
    );
    assert!(data["pool"]["fixed_work"].is_null());
    assert!(data["pool"]["proportional"].is_null());
    assert!(data["providers"]["dot"].get("chat_samples").is_none());
    let gemini = &data["providers"]["gemini_web"];
    assert_eq!(gemini["default_model"], "carbon");
    assert!(gemini["sample"].is_null());
    assert!(gemini["loaded_sample"].is_null());
    assert!(gemini["v_cloud"].is_null());
    assert!(gemini["speed_ratio"].is_null());
    let chat = gemini["chat_samples"].as_array().unwrap();
    assert_eq!(chat.len(), 2);
    assert_eq!(chat[0]["model"], "carbon");
    assert_eq!(chat[0]["mode"], "chat");
    assert_eq!(chat[0]["effort"], "unknown");
    near(&chat[0]["median_tps"], 44.8);
    assert_eq!(chat[1]["model"], "neon");
    near(&gemini["unscaled"]["output_est"], 440.0);
    for scenario in ["fixed_work", "proportional"] {
        assert!(gemini[scenario].is_null());
        assert_eq!(gemini["scenario_status"][scenario], "missing_cloud_sample");
    }
    near(&gemini["holdout"]["output_wape"], 0.29);
    near(&data["pool"]["unscaled"]["total_est"], 21205.0);
    near(
        &data["pool"]["unscaled"]["interval"]["low"]["total_est"],
        13163.0,
    );
    near(
        &data["pool"]["unscaled"]["interval"]["high"]["total_est"],
        33787.6,
    );
    let serialized = data.to_string();
    for secret in [
        "PRIVATE_OWNER_SENTINEL",
        "do not render this",
        "private-slot",
        "private-task-id",
        "synthetic-private-value-not-for-output",
    ] {
        assert!(!serialized.contains(secret));
    }
    Ok(())
}

#[test]
fn missing_alpha_does_not_disable_proportional_and_incomplete_time_is_not_extrapolated()
-> Result<()> {
    let (_temp, app) = configured_app()?;
    let mut profile = calibration_profile();
    profile["strata"]["codex"]["all_combined"]["effective_duty_alpha"] = Value::Null;
    profile["provider_defaults"]["dot"]["local_speed_baseline_tps"] = json!(162.0);
    save(&app, &profile)?;
    app.write(|tx| add_usage(tx, "dot-known", "dot", "completed", Some(20.0)))?;
    let data = app.read(|tx| view(&app, tx, &samples()))?;
    assert_eq!(
        data["providers"]["dot"]["scenario_status"]["fixed_work"],
        "missing_duty_alpha"
    );
    assert!(data["pool"]["fixed_work"].is_null());
    near(&data["pool"]["proportional"]["output_est"], 185.0);
    app.write(|tx| add_usage(tx, "dot-unknown", "dot", "completed", None))?;
    let data = app.read(|tx| view(&app, tx, &samples()))?;
    assert_eq!(data["providers"]["dot"]["timed_tasks"], 1);
    assert_eq!(data["providers"]["dot"]["successful_tasks"], 2);
    near(&data["providers"]["dot"]["active_agent_seconds"], 20.0);
    assert_eq!(
        data["providers"]["dot"]["scenario_status"]["unscaled"],
        "missing_timing"
    );
    assert!(data["pool"]["unscaled"].is_null());
    Ok(())
}

#[test]
fn missing_wrong_version_malformed_or_oversized_profiles_keep_metrics_available() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    let fresh = || app.read(|tx| view(&app, tx, &samples()));
    let assert_unavailable = |data: Value| {
        assert_eq!(data["available"], false);
        assert!(data["generated_at"].is_null());
        assert!(data["pool"]["unscaled"].is_null());
        let gemini = &data["providers"]["gemini_web"];
        assert!(gemini["v_cloud"].is_null());
        near(&gemini["chat_samples"][0]["median_tps"], 44.8);
    };
    assert_unavailable(fresh()?);
    let mut profile = calibration_profile();
    profile["schema_version"] = json!("cal_v2");
    save(&app, &profile)?;
    assert_unavailable(fresh()?);
    let path = app.root().join("telemetry/calibration-profile.json");
    fs::write(
        &path,
        br#"{"schema_version":"cal_v1","date_range":"broken"}"#,
    )?;
    assert_unavailable(fresh()?);
    fs::write(&path, vec![b' '; 64 * 1024 + 1])?;
    assert_unavailable(fresh()?);
    Ok(())
}

#[test]
fn chat_view_rejects_unusable_rates_and_does_not_copy_raw_sample_fields() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    save(&app, &calibration_profile())?;
    let mut rejected = row("gemini_web", "gemini_cdp_stream", "4_carbon", STAMP, None);
    rejected["median_tps"] = json!(900.0);
    rejected["latest_quality"] = json!("unsafe quality text");
    let mut task = row(
        "gemini_web",
        GEMINI_STREAM,
        "carbon",
        STAMP + 2,
        Some(800.0),
    );
    task["mode"] = json!("task");
    let unknown = row(
        "gemini_web",
        GEMINI_STREAM,
        "private-unknown-model",
        STAMP + 3,
        Some(700.0),
    );
    let response = app.read(|tx| {
        view(
            &app,
            tx,
            &json!({"summary": [
                rejected, row("gemini_web", "gemini_cdp_stream", "4_neon", STAMP + 1, Some(900.0)),
                task, unknown,
            ]}),
        )
    })?;
    let gemini = &response["providers"]["gemini_web"];
    let chat = gemini["chat_samples"].as_array().unwrap();
    assert_eq!(chat.len(), 2);
    assert_eq!(chat[0]["model"], "carbon");
    assert_eq!(chat[0]["n"], 0);
    assert_eq!(chat[0]["rejected"], 1);
    assert!(chat[0]["median_tps"].is_null());
    near(&chat[1]["median_tps"], 900.0);
    assert!(gemini["v_cloud"].is_null());
    assert!(gemini["fixed_work"].is_null());
    assert_eq!(
        gemini["scenario_status"]["fixed_work"],
        "missing_cloud_sample"
    );
    let serialized = response.to_string();
    for private in [
        "PRIVATE_OWNER_SENTINEL",
        "unsafe quality text",
        "private-unknown-model",
    ] {
        assert!(!serialized.contains(private));
    }
    Ok(())
}

#[test]
fn gemini_default_model_resolves_new_and_legacy_names_without_renaming_hydrogen() {
    for (requested, expected) in [
        ("4_carbon", Some("carbon")),
        ("4_neon", Some("neon")),
        ("Helium", Some("helium")),
        ("A Shared Alias", Some("neon")),
        ("4 Hydrogen", None),
    ] {
        let config = json!({
            "gemini_defaults": {"model": requested},
            "model_aliases": {"gemini_web": {"a_shared-alias": "4_neon", "4_hydrogen": "helium"}},
        });
        let selected = sample::select(&config, "gemini_web", &json!({}));
        assert_eq!(selected.model.as_deref(), expected);
        assert!(selected.group.is_none() && selected.loaded_group.is_none());
    }
}

#[test]
fn task_calibration_uses_matching_model_without_chat_effort_or_history() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let insert = |id: &str, model: &str, mode: &str, rate: f64, offset: u64| {
        app.write(|tx| {
            let source = json!({"sample_id":id, "sample_group_id":id,
                "sample_kind":GEMINI_STREAM,"concurrent_tasks":0});
            let mut record = json!({
                "provider":"gemini_web","model":model,"observed_model":model,"mode":mode,
                "outcome":"completed","sample_quality":"ok","terminal_reason":"ok",
                "prompt_version":3,"tokenizer_version":"tok_est_v2","target_tokens":1500,
                "group_final":true,"released":true,"identity_status":"verified",
                "experience_valid":true,"baseline_eligible":true,"steady_est_tps":rate
            });
            if mode == "chat" {
                record["observed_effort"] = json!("high");
            }
            crate::sampling::records::insert(tx, &source, record, STAMP + offset)
        })
    };
    let read = || app.read(|tx| view(&app, tx, &crate::sampling::samples(tx, 50)?));
    insert("smp_prior", "4_carbon", "chat", 900.0, 5)?;
    insert("smp_other", "helium", "task", 200.0, 4)?;
    assert!(read()?["providers"]["gemini_web"]["v_cloud"].is_null());
    let old = app.read(|tx| tx.require("sample:smp_prior"))?;
    insert("smp_one", "carbon", "task", 30.0, 1)?;
    insert("smp_two", "carbon", "task", 60.0, 2)?;
    let data = read()?;
    let gemini = &data["providers"]["gemini_web"];
    near(&gemini["v_cloud"], 45.0);
    assert_eq!(gemini["sample"]["mode"], "task");
    assert_eq!(gemini["sample"]["n"], 2);
    assert!(gemini["sample"]["effort"].is_null());
    assert_eq!(gemini["task_samples"].as_array().unwrap().len(), 2);
    assert!(
        gemini["task_samples"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["mode"] == "task"
                && row["effort"].is_null()
                && row["requested_effort"].is_null())
    );
    let attempts = gemini["latest_attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 3);
    let task = attempts
        .iter()
        .find(|item| item["model"] == "carbon" && item["mode"] == "task")
        .unwrap();
    near(&task["last_valid_tps"], 60.0);
    assert!(task["last_valid_effort"].is_null());
    assert_eq!(gemini["chat_samples"].as_array().unwrap().len(), 1);
    assert_eq!(gemini["chat_samples"][0]["effort"], "high");
    near(&gemini["chat_samples"][0]["median_tps"], 900.0);
    assert_eq!(app.read(|tx| tx.require("sample:smp_prior"))?, old);
    Ok(())
}

#[test]
fn task_calibration_can_use_verified_cloud_concurrency_but_keeps_idle_first() -> Result<()> {
    let (_temp, app) = configured_app()?;
    save(&app, &calibration_profile())?;
    app.write(|tx| add_usage(tx, "g_task_cal", "gemini_web", "completed", Some(20.0)))?;
    let mut web = row("gemini_web", GEMINI_STREAM, "carbon", STAMP, Some(55.0));
    web["mode"] = json!("task");
    web["actual_model"] = json!("carbon");
    web["identity_status"] = json!("verified");
    web["prompt_version"] = json!(3);
    web["tokenizer_version"] = json!("tok_est_v2");
    web["failure_denominator"] = json!(1);
    web["last_valid_at"] = json!(STAMP);
    web["concurrent_tasks"] = json!(3);
    for (changed, expected) in [(false, "stable_loaded"), (true, "changed")] {
        web["load_changed"] = json!(changed);
        let data = app.read(|tx| view(&app, tx, &json!({"summary":[web]})))?;
        let detail = &data["providers"]["gemini_web"];
        near(&detail["v_cloud"], 55.0);
        assert_eq!(detail["v_cloud_load_status"], expected);
        assert_eq!(detail["loaded_sample"]["baseline_eligible"], false);
        assert!(detail["loaded_sample"]["baseline_median_tps"].is_null());
        assert_eq!(detail["scenario_status"]["fixed_work"], "ok");
        assert_eq!(detail["scenario_status"]["proportional"], "ok");
        assert!(detail["fixed_work"]["total_est"].as_f64().unwrap() > 0.0);
        assert!(detail["proportional"]["total_est"].as_f64().unwrap() > 0.0);
    }
    // 稳定并发应优先于较新的中途变载样本
    let mut stable_loaded = web.clone();
    stable_loaded["load_changed"] = json!(false);
    stable_loaded["latest_at"] = json!(STAMP - 10);
    stable_loaded["last_valid_at"] = json!(STAMP - 10);
    stable_loaded["median_tps"] = json!(61.0);
    let mut newer_changed = web.clone();
    newer_changed["load_changed"] = json!(true);
    newer_changed["latest_at"] = json!(STAMP + 10);
    newer_changed["last_valid_at"] = json!(STAMP + 10);
    newer_changed["median_tps"] = json!(55.0);
    let data = app.read(|tx| view(&app, tx, &json!({"summary":[newer_changed, stable_loaded]})))?;
    near(&data["providers"]["gemini_web"]["v_cloud"], 61.0);
    assert_eq!(
        data["providers"]["gemini_web"]["v_cloud_load_status"],
        "stable_loaded"
    );
    for (key, value) in [
        ("mode", json!("chat")),
        ("model", json!("helium")),
        ("actual_model", json!("helium")),
        ("identity_status", json!("unconfirmed_receipt")),
        ("effort", json!("low")),
        ("requested_effort", json!("low")),
        ("prompt_version", json!(2)),
        ("tokenizer_version", json!("tok_est_v1")),
        ("load_unknown", json!(true)),
        ("failure_denominator", json!(0)),
        ("last_valid_at", Value::Null),
        ("median_tps", Value::Null),
    ] {
        let mut invalid = web.clone();
        invalid[key] = value;
        let data = app.read(|tx| view(&app, tx, &json!({"summary":[invalid]})))?;
        assert!(
            data["providers"]["gemini_web"]["v_cloud"].is_null(),
            "{key}"
        );
    }
    let mut idle = web.clone();
    idle["concurrent_tasks"] = json!(0);
    idle["load_changed"] = json!(false);
    idle["baseline_n"] = json!(1);
    idle["last_baseline_at"] = json!(STAMP - 1);
    idle["baseline_eligible"] = json!(true);
    idle["baseline_median_tps"] = json!(42.0);
    idle["median_tps"] = json!(42.0);
    let data = app.read(|tx| view(&app, tx, &json!({"summary":[web, idle]})))?;
    near(&data["providers"]["gemini_web"]["v_cloud"], 42.0);
    assert_eq!(
        data["providers"]["gemini_web"]["v_cloud_load_status"],
        "stable_idle"
    );
    Ok(())
}

#[test]
fn updated_unicode_example_uses_2700_tokens() {
    assert_eq!(crate::sampling::estimate(2100, 4120, 200), 2700);
}

#[test]
fn dot_displays_the_current_quality_codes_and_does_not_use_a_crossing_interval() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let mut crossing = row("dot", "dot_result_long", "gpt-6.3-astra", STAMP, Some(81.0));
    crossing["quality_flag"] = json!("interval_crosses_zero");
    crossing["latest_quality"] = json!("non_positive_delta_ms");
    let response = app.read(|tx| view(&app, tx, &json!({"summary": [crossing]})))?;
    let dot = &response["providers"]["dot"];
    assert_eq!(dot["default_model"], "GPT-6.3 Astra");
    assert_eq!(dot["sample"]["latest_quality"], "non_positive_delta_ms");
    assert_eq!(dot["sample"]["quality_flag"], "interval_crosses_zero");
    assert!(dot["v_cloud"].is_null());
    let mut unverified = row("dot", "dot_result_long", "gpt-6.3-astra", STAMP, None);
    unverified["latest_quality"] = json!("model_unverified");
    let result = app.read(|tx| view(&app, tx, &json!({"summary": [unverified]})))?;
    let summary = &result["providers"]["dot"];
    assert_eq!(summary["sample"]["latest_quality"], "model_unverified");
    assert!(summary["v_cloud"].is_null());
    let config = json!({"dot_defaults": {"model": "GPT-6.3 SOL"}});
    let selection = sample::select(&config, "dot", &samples());
    assert_eq!(selection.model.as_deref(), Some("GPT-6.3 SOL"));
    assert_eq!(
        selection.group.and_then(|group| group.median_tps),
        Some(900.0)
    );
    Ok(())
}

#[test]
fn calibration_uses_task_default_and_requires_a_verified_dot_idle_cohort() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let unconfigured = json!({});
    assert_eq!(sample::select(&unconfigured, "dot", &samples()).model, None);
    assert_eq!(
        sample::select(&unconfigured, "gemini_web", &samples())
            .model
            .as_deref(),
        Some("carbon")
    );
    let mut known = row("dot", "dot_result_long", "GPT-6.3 Astra", STAMP, Some(90.0));
    known["latest_at"] = json!(STAMP + 10);
    known["latest_quality"] = json!("short_output");
    let mut legacy = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP + 20,
        Some(70.0),
    );
    legacy.as_object_mut().unwrap().remove("concurrent_tasks");
    legacy["calibration_eligible"] = json!(false);
    legacy["last_valid_at"] = Value::Null;
    let mut other_effort = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP + 30,
        Some(900.0),
    );
    other_effort["effort"] = json!("max");
    let result =
        app.read(|tx| view(&app, tx, &json!({"summary":[known, legacy, other_effort]})))?;
    let dot = &result["providers"]["dot"];
    near(&dot["v_cloud"], 90.0);
    assert_eq!(dot["sample"]["latest_at"], STAMP + 10);
    assert_eq!(dot["sample"]["last_valid_at"], STAMP);
    assert_eq!(dot["sample"]["effort"], "ultra");
    let different_effort = app.read(|tx| view(&app, tx, &json!({"summary":[other_effort]})))?;
    let dot = &different_effort["providers"]["dot"];
    near(&dot["sample"]["median_tps"], 900.0);
    assert_eq!(dot["sample"]["calibration_eligible"], false);
    assert!(dot["v_cloud"].is_null());
    Ok(())
}

#[test]
fn latest_attempts_reads_past_two_display_windows_and_counts_terminal_groups() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let measured = json!({
        "provider":"gemini_web","model":"carbon","observed_model":"4_carbon","mode":"chat",
        "observed_effort":"high","sample_quality":"ok","outcome":"completed",
        "steady_est_tps":90.0,"prompt_version":2,"group_final":true,"target_tokens":3500,
    });
    let with_sample = |id: &str, group: &str, load: Option<u64>| {
        json!({
            "sample_id":id,"sample_group_id":group,"sample_kind":GEMINI_STREAM,
            "concurrent_tasks":load
        })
    };
    use crate::sampling::records::insert;
    app.write(|tx| {
        let mut historical = measured.clone();
        historical["prompt_version"] = Value::Null;
        insert(
            tx,
            &with_sample("smp_history", "grp_history", None),
            historical,
            STAMP - 1,
        )?;
        insert(
            tx,
            &with_sample("smp_last_valid", "grp_valid", Some(0)),
            measured.clone(),
            STAMP,
        )?;
        let mut filler = measured.clone();
        filler["model"] = json!("neon");
        filler["observed_model"] = json!("neon");
        for index in 1..=130 {
            insert(
                tx,
                &with_sample(
                    &format!("smp_filler_{index}"),
                    &format!("grp_filler_{index}"),
                    Some(2),
                ),
                filler.clone(),
                STAMP + index,
            )?;
        }
        let mut short = measured.clone();
        short["model"] = json!("4_carbon");
        short["observed_effort"] = Value::Null;
        short["requested_effort"] = json!("high");
        short["sample_quality"] = json!("short_output");
        short["terminal_reason"] = json!("short_output");
        short["steady_est_tps"] = Value::Null;
        insert(
            tx,
            &with_sample("smp_short", "grp_short", Some(1)),
            short,
            STAMP + 131,
        )?;
        let mut timeout = measured.clone();
        timeout["outcome"] = json!("timeout");
        timeout["sample_quality"] = json!("failed");
        timeout["terminal_reason"] = json!("timeout");
        timeout["steady_est_tps"] = Value::Null;
        timeout["retry_of_group_id"] = json!("grp_short");
        insert(
            tx,
            &with_sample("smp_timeout", "grp_timeout", None),
            timeout,
            STAMP + 133,
        )?;
        insert(
            tx,
            &with_sample("smp_duplicate", "grp_timeout", Some(0)),
            measured.clone(),
            STAMP + 132,
        )?;
        let mut pending = measured.clone();
        pending["group_final"] = json!(false);
        insert(
            tx,
            &with_sample("smp_pending", "grp_pending", Some(0)),
            pending,
            STAMP + 134,
        )?;
        Ok(())
    })?;
    let result = app.read(|tx| {
        let recent = crate::sampling::samples(tx, 50)?;
        assert_eq!(recent["records"].as_array().unwrap().len(), 50);
        view(&app, tx, &recent)
    })?;
    let gemini = &result["providers"]["gemini_web"];
    let attempts = gemini["latest_attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0]["model"], "carbon");
    assert_eq!(attempts[0]["mode"], "chat");
    assert_eq!(attempts[0]["sample_kind"], GEMINI_STREAM);
    assert_eq!(attempts[0]["terminal_reason"], "timeout");
    assert_eq!(attempts[0]["latest_quality"], "failed");
    assert_eq!(attempts[0]["latest_at"], STAMP + 133);
    assert_eq!(attempts[0]["last_valid_at"], STAMP);
    assert_eq!(attempts[0]["last_valid_tps"], 90.0);
    assert_eq!(attempts[0]["last_valid_concurrent_tasks"], 0);
    assert_eq!(attempts[0]["last_valid_effort"], "high");
    assert_eq!(attempts[0]["invalid_streak"], 2);
    assert_eq!(attempts[0]["n"], 2);
    assert_eq!(attempts[0]["total"], 4);
    assert!(gemini["v_cloud"].is_null());
    Ok(())
}

#[test]
fn loaded_speed_is_visible_without_replacing_idle_calibration() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let mut profile = calibration_profile();
    profile["provider_defaults"]["dot"]["local_speed_baseline_tps"] = json!(115.0);
    save(&app, &profile)?;
    app.write(|tx| add_usage(tx, "dot-work", "dot", "completed", Some(20.0)))?;
    let mut loaded = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP + 1,
        Some(46.0),
    );
    loaded["concurrent_tasks"] = json!(2);
    let mut rejected_idle = row("dot", "dot_result_long", "GPT-6.3 Astra", STAMP + 2, None);
    rejected_idle["concurrent_tasks"] = json!(0);
    let with = |summary: Value| app.read(|tx| view(&app, tx, &json!({"summary":summary})));
    let loaded_only = with(json!([loaded, rejected_idle]))?;
    let service = &loaded_only["providers"]["dot"];
    near(&service["loaded_sample"]["median_tps"], 46.0);
    assert_eq!(service["loaded_sample"]["concurrent_tasks"], 2);
    assert_eq!(service["sample"]["latest_quality"], "bursty");
    assert!(service["v_cloud"].is_null());
    assert!(service["speed_ratio"].is_null());
    near(&service["unscaled"]["output_est"], 370.0);
    for scenario in ["fixed_work", "proportional"] {
        assert_eq!(service["scenario_status"][scenario], "loaded_only");
        assert!(service[scenario].is_null());
        assert!(loaded_only["pool"][scenario].is_null());
    }

    let idle = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP,
        Some(115.0),
    );
    let mut different = idle.clone();
    different["effort"] = json!("low");
    let mismatch = with(json!([loaded, different]))?;
    let unmatched = &mismatch["providers"]["dot"];
    assert!(unmatched["v_cloud"].is_null());
    assert_eq!(
        unmatched["scenario_status"]["proportional"],
        "missing_cloud_sample"
    );
    let both = with(json!([loaded, rejected_idle, idle]))?;
    let service = &both["providers"]["dot"];
    assert_eq!(service["sample"]["concurrent_tasks"], 0);
    near(&service["v_cloud"], 115.0);
    near(&service["speed_ratio"], 1.0);
    near(&service["loaded_sample"]["median_tps"], 46.0);
    for scenario in ["fixed_work", "proportional"] {
        assert_eq!(service["scenario_status"][scenario], "ok");
        near(&service[scenario]["output_est"], 370.0);
    }
    Ok(())
}

#[test]
fn a_dot_pair_with_different_load_in_either_direction_is_observation_only() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let mut idle_then_loaded = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP,
        Some(100.0),
    );
    idle_then_loaded["concurrent_tasks"] = json!(1);
    idle_then_loaded["first_concurrent_tasks"] = json!(0);
    idle_then_loaded["failure_denominator"] = json!(1);
    let mut loaded_then_idle = idle_then_loaded.clone();
    loaded_then_idle["concurrent_tasks"] = json!(0);
    loaded_then_idle["first_concurrent_tasks"] = json!(1);
    let snapshot = app.read(|tx| {
        view(
            &app,
            tx,
            &json!({"summary":[idle_then_loaded, loaded_then_idle]}),
        )
    })?;
    let dot = &snapshot["providers"]["dot"];
    assert!(dot["sample"].is_null());
    assert!(dot["v_cloud"].is_null());
    assert!(dot["loaded_sample"].is_null());
    assert_eq!(dot["load_changed"], true);
    let layers = dot["sample_layers"].as_array().unwrap();
    assert_eq!(layers.len(), 2);
    for layer in layers {
        assert_eq!(layer["load_status"], "changed");
        assert_eq!(layer["median_tps"], 100.0);
        assert_eq!(layer["baseline_eligible"], false);
    }
    Ok(())
}

#[test]
fn full_board_includes_unfiltered_calibration_even_when_the_profile_is_missing() -> Result<()> {
    let (_temp, app) = configured_app()?;
    app.write(|tx| {
        add_usage(tx, "dot-old", "dot", "completed", Some(10.0))?;
        crate::sampling::records::insert(
            tx,
            &json!({
                "sample_id":"smp_board", "sample_kind":"dot_result_long", "concurrent_tasks":1,
            }),
            json!({
                "provider":"dot","model":"GPT-6.3 Astra","outcome":"completed",
                "model_reported":true,"sample_quality":"ok","marginal_tps":65.0,
            }),
            STAMP,
        )?;
        for (id, model, load, observed, rate) in [
            ("smp_chat_known", "carbon", Some(2), Some("high"), 65.0),
            ("smp_chat_unknown", "4_carbon", Some(2), None, 25.0),
            ("smp_chat_legacy", "4_hydrogen", None, None, 10.0),
        ] {
            let mut source = json!({"sample_id":id,"sample_kind":GEMINI_STREAM});
            if let Some(load) = load {
                source["concurrent_tasks"] = json!(load);
            }
            let mut record = json!({
                "provider":"gemini_web","model":model,"outcome":"completed",
                "sample_quality":"ok","steady_est_tps":rate,
            });
            if let Some(observed) = observed {
                record["observed_effort"] = json!(observed);
            }
            crate::sampling::records::insert(tx, &source, record, STAMP)?;
        }
        Ok(())
    })?;
    let full = crate::local::dashboard::snapshot(&app, "day", 0, "gemini_web", false)?;
    assert_eq!(full["history"]["total"], 0);
    assert_eq!(full["calibration"]["available"], false);
    assert_eq!(full["calibration"]["scope"], "all_time");
    let dot = &full["calibration"]["providers"]["dot"];
    near(&dot["active_agent_seconds"], 10.0);
    near(&dot["loaded_sample"]["median_tps"], 65.0);
    assert_eq!(dot["loaded_sample"]["concurrent_tasks"], 1);
    assert_eq!(dot["scenario_status"]["proportional"], "loaded_only");
    assert!(dot["v_cloud"].is_null());
    let gemini = &full["calibration"]["providers"]["gemini_web"];
    let attempts = gemini["latest_attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 2);
    let legacy = attempts
        .iter()
        .find(|attempt| attempt["model"] == "4_hydrogen")
        .unwrap();
    assert_eq!(legacy["last_valid_tps"], 10.0);
    assert_eq!(legacy["terminal_reason"], "ok");
    assert_eq!(legacy["invalid_streak"], 0);
    assert_eq!(legacy["n"], 1);
    assert!(legacy["last_valid_effort"].is_null());
    assert!(legacy["last_valid_concurrent_tasks"].is_null());
    let chat = gemini["chat_samples"].as_array().unwrap();
    assert_eq!(chat.len(), 3);
    for (model, effort, load, speed) in [
        ("carbon", "high", Some(2), 65.0),
        ("carbon", "unknown", Some(2), 25.0),
        ("4_hydrogen", "unknown", None, 10.0),
    ] {
        let row = chat
            .iter()
            .find(|row| row["model"] == model && row["effort"] == effort)
            .unwrap();
        assert_eq!(row["mode"], "chat");
        assert_eq!(row["concurrent_tasks"].as_u64(), load);
        near(&row["median_tps"], speed);
    }
    assert!(gemini["v_cloud"].is_null());
    assert!(gemini["speed_ratio"].is_null());
    let live = crate::local::dashboard::snapshot(&app, "day", 0, "gemini_web", true)?;
    assert!(live.get("calibration").is_none());
    Ok(())
}

#[test]
fn current_attempt_streak_spans_efforts_without_reclassifying_history() -> Result<()> {
    let (_temp, app) = configured_app()?;
    let sample = json!({
        "provider":"dot","model":"gpt-6.4-sol","prompt_version":3,"group_final":true,
        "outcome":"completed","sample_quality":"ok","terminal_reason":"ok",
        "identity_status":"unconfirmed_receipt","experience_valid":true,"baseline_eligible":false,
        "load_changed":true,"requested_effort":"low","verified_effort":"low",
        "marginal_tps":72.0,"marginal_cps":96.0,"target_tokens":6000,
    });
    app.write(|tx| {
        use crate::sampling::records::insert;
        let source = |name: &str, group: &str| {
            json!({
                "sample_id":format!("smp_{name}"),"sample_group_id":group,
                "sample_kind":"dot_progress_diff","concurrent_tasks":1
            })
        };
        insert(tx, &source("valid", "group_valid"), sample.clone(), STAMP)?;
        let mut first_failure = sample.clone();
        first_failure["outcome"] = json!("timeout");
        first_failure["sample_quality"] = json!("failed");
        first_failure["terminal_reason"] = json!("timeout");
        first_failure["experience_valid"] = json!(false);
        first_failure["verified_effort"] = Value::Null;
        first_failure["marginal_tps"] = Value::Null;
        insert(
            tx,
            &source("first", "group_first"),
            first_failure.clone(),
            STAMP + 1,
        )?;
        let mut legacy_failure = first_failure.clone();
        legacy_failure
            .as_object_mut()
            .unwrap()
            .remove("experience_valid");
        legacy_failure
            .as_object_mut()
            .unwrap()
            .remove("identity_status");
        legacy_failure["prompt_version"] = json!(2);
        insert(
            tx,
            &source("legacy", "group_legacy"),
            legacy_failure,
            STAMP + 2,
        )?;
        let mut retry = first_failure;
        retry["retry_of_group_id"] = json!("group_first");
        retry["requested_effort"] = json!("ultra");
        retry["identity_status"] = json!("verified");
        retry["verified_effort"] = json!("ultra");
        insert(
            tx,
            &source("retry", "group_retry"),
            retry.clone(),
            STAMP + 4,
        )?;
        insert(tx, &source("duplicate", "group_retry"), sample, STAMP + 3)?;
        retry["group_final"] = json!(false);
        insert(tx, &source("pending", "group_pending"), retry, STAMP + 5)?;
        Ok(())
    })?;
    let result = app.read(|tx| view(&app, tx, &crate::sampling::samples(tx, 20)?))?;
    let attempts = result["providers"]["dot"]["latest_attempts"]
        .as_array()
        .unwrap();
    let attempt = &attempts[0];
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempt["model"], "gpt-6.4-sol");
    assert_eq!(attempt["invalid_streak"], 2);
    assert_eq!(attempt["current_invalid_streak"], 2);
    assert_eq!(attempt["legacy_attempts"], 1);
    assert_eq!(attempt["failure_denominator"], 3);
    assert_eq!(attempt["failed_attempts"], 2);
    assert_eq!(attempt["first_attempts"], 2);
    assert_eq!(attempt["retry_attempts"], 1);
    assert_eq!(attempt["latest"]["at"], STAMP + 4);
    assert_eq!(attempt["latest"]["attempt_role"], "retry");
    assert_eq!(attempt["latest"]["actual_effort"], "ultra");
    assert_eq!(attempt["last_valid"]["at"], STAMP);
    assert_eq!(attempt["last_valid"]["tps"], 72.0);
    assert_eq!(attempt["last_valid"]["cps"], 96.0);
    assert_eq!(attempt["last_valid"]["load_status"], "changed");
    assert_eq!(attempt["last_valid"]["tokenizer_version"], "tok_est_v2");
    assert_eq!(
        attempt["last_valid"]["identity_status"],
        "unconfirmed_receipt"
    );
    assert!(attempt["last_valid"]["actual_effort"].is_null());
    assert_eq!(attempt["last_valid"]["requested_effort"], "low");
    assert_eq!(attempt["last_valid"]["terminal_reason"], "ok");
    Ok(())
}

#[test]
fn opaque_dot_catalog_ids_are_grouped_without_exposing_labels() -> Result<()> {
    let (_temp, mut app) = configured_app()?;
    let config = std::sync::Arc::make_mut(&mut app.config);
    let private_label = "Unpublished fixture runtime unit";
    config["dot_defaults"] = json!({"model":"runtime buddy","effort":"low"});
    config["model_catalog"] = json!({"dot":[{"id":private_label,"aliases":["runtime buddy"]}]});
    app.write(|tx| {
        crate::sampling::records::insert(
            tx,
            &json!({
                "sample_id":"smp_opaque","sample_kind":"dot_progress_diff","target_bytes":6000,
                "concurrent_tasks":0,
            }),
            json!({
                "provider":"dot","model":private_label,"verified_effort":"low","prompt_version":3,
                "group_final":true,"experience_valid":true,"baseline_eligible":true,
                "identity_status":"verified","sample_quality":"ok","outcome":"completed",
                "marginal_tps":90.0,"untrusted":"fixture-free-text-sentinel",
            }),
            STAMP,
        )
    })?;
    let data = app.read(|tx| view(&app, tx, &crate::sampling::samples(tx, 0)?))?;
    let dot = &data["providers"]["dot"];
    let label = dot["default_model"].as_str().unwrap();
    assert!(label.starts_with("dot_model_"));
    assert_eq!(dot["latest_attempts"][0]["model"], label);
    assert_eq!(
        dot["latest_attempts"][0]["last_valid"]["actual_model"],
        label
    );
    assert_eq!(dot["sample"]["actual_model"], label);
    assert_eq!(dot["v_cloud"], 90.0);
    assert_eq!(dot["v_cloud_tokenizer_version"], "tok_est_v2");
    let serialized = data.to_string();
    for forbidden in [private_label, "runtime buddy", "fixture-free-text-sentinel"] {
        assert!(!serialized.contains(forbidden));
    }
    Ok(())
}
