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

fn row(provider: &str, kind: &str, model: &str, stamp: u64, speed: Option<f64>) -> Value {
    let n = u8::from(speed.is_some());
    json!({
        "provider": provider, "model": model, "sample_kind": kind, "n": n,
        "total": 1, "rejected": 1 - n, "median_tps": speed,
        "latest_quality": if speed.is_some() { "ok" } else { "bursty" },
        "latest_at": stamp, "email": "PRIVATE_OWNER_SENTINEL",
    })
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
fn all_three_scenarios_use_success_time_and_the_default_model() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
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
    let gemini = &data["providers"]["gemini_web"];
    near(&gemini["v_cloud"], 44.8);
    near(&gemini["unscaled"]["output_est"], 440.0);
    near(&gemini["fixed_work"]["output_est"], 327.2027089834672);
    near(&gemini["proportional"]["output_est"], 171.4086956521739);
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
    let (_temp, app) = crate::test_app()?;
    let mut profile = calibration_profile();
    profile["strata"]["agy"]["all_combined"]["effective_duty_alpha"] = Value::Null;
    save(&app, &profile)?;
    app.write(|tx| add_usage(tx, "gemini-known", "gemini_web", "completed", Some(20.0)))?;
    let data = app.read(|tx| view(&app, tx, &samples()))?;
    assert_eq!(
        data["providers"]["gemini_web"]["scenario_status"]["fixed_work"],
        "missing_duty_alpha"
    );
    assert!(data["pool"]["fixed_work"].is_null());
    near(
        &data["pool"]["proportional"]["output_est"],
        171.4086956521739,
    );
    app.write(|tx| add_usage(tx, "gemini-unknown", "gemini_web", "completed", None))?;
    let data = app.read(|tx| view(&app, tx, &samples()))?;
    assert_eq!(data["providers"]["gemini_web"]["timed_tasks"], 1);
    assert_eq!(data["providers"]["gemini_web"]["successful_tasks"], 2);
    near(
        &data["providers"]["gemini_web"]["active_agent_seconds"],
        20.0,
    );
    assert_eq!(
        data["providers"]["gemini_web"]["scenario_status"]["unscaled"],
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
        near(&data["providers"]["gemini_web"]["v_cloud"], 44.8);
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
fn rejects_sample_body_and_non_default_models_and_displays_rejected_attempt() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    save(&app, &calibration_profile())?;
    let mut rejected = row("gemini_web", "gemini_cdp_stream", "4_carbon", STAMP, None);
    rejected["median_tps"] = json!(900.0);
    rejected["latest_quality"] = json!("unsafe quality text");
    let response = app.read(|tx| {
        view(
            &app,
            tx,
            &json!({"summary": [
                rejected, row("gemini_web", "gemini_cdp_stream", "4_neon", STAMP + 1, Some(900.0))
            ]}),
        )
    })?;
    let sample = &response["providers"]["gemini_web"]["sample"];
    assert_eq!(sample["n"], 0);
    assert_eq!(sample["rejected"], 1);
    assert!(sample["latest_quality"].is_null());
    assert!(response["providers"]["gemini_web"]["v_cloud"].is_null());
    assert!(response["providers"]["gemini_web"]["fixed_work"].is_null());
    assert_eq!(
        response["providers"]["gemini_web"]["scenario_status"]["fixed_work"],
        "missing_cloud_sample"
    );
    Ok(())
}

#[test]
fn updated_unicode_example_uses_2700_tokens() {
    assert_eq!(crate::sampling::estimate(2100, 4120, 200), 2700);
}

#[test]
fn dot_displays_the_current_quality_codes_and_does_not_use_a_crossing_interval() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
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
    assert_eq!(selection.model, Some("GPT-6.3 SOL"));
    assert_eq!(
        selection.group.and_then(|group| group.median_tps),
        Some(900.0)
    );
    Ok(())
}

#[test]
fn loaded_speed_is_visible_without_replacing_idle_calibration() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    save(&app, &calibration_profile())?;
    app.write(|tx| add_usage(tx, "gemini-work", "gemini_web", "completed", Some(20.0)))?;
    let mut loaded = row(
        "gemini_web",
        "gemini_cdp_stream",
        "4_carbon",
        STAMP + 1,
        Some(46.0),
    );
    loaded["concurrent_tasks"] = json!(2);
    let mut rejected_idle = row(
        "gemini_web",
        "gemini_cdp_stream",
        "4_carbon",
        STAMP + 2,
        None,
    );
    rejected_idle["concurrent_tasks"] = json!(0);
    let with = |summary: Value| app.read(|tx| view(&app, tx, &json!({"summary":summary})));
    let loaded_only = with(json!([loaded, rejected_idle]))?;
    let service = &loaded_only["providers"]["gemini_web"];
    near(&service["loaded_sample"]["median_tps"], 46.0);
    assert_eq!(service["loaded_sample"]["concurrent_tasks"], 2);
    assert_eq!(service["sample"]["latest_quality"], "bursty");
    assert!(service["v_cloud"].is_null());
    assert!(service["speed_ratio"].is_null());
    near(&service["unscaled"]["output_est"], 440.0);
    for scenario in ["fixed_work", "proportional"] {
        assert_eq!(service["scenario_status"][scenario], "loaded_only");
        assert!(service[scenario].is_null());
        assert!(loaded_only["pool"][scenario].is_null());
    }

    let idle = row(
        "gemini_web",
        "gemini_cdp_stream",
        "4_carbon",
        STAMP,
        Some(115.0),
    );
    let both = with(json!([loaded, rejected_idle, idle]))?;
    let service = &both["providers"]["gemini_web"];
    assert!(service["sample"].get("concurrent_tasks").is_none());
    near(&service["v_cloud"], 115.0);
    near(&service["speed_ratio"], 1.0);
    near(&service["loaded_sample"]["median_tps"], 46.0);
    for scenario in ["fixed_work", "proportional"] {
        assert_eq!(service["scenario_status"][scenario], "ok");
        near(&service[scenario]["output_est"], 440.0);
    }
    Ok(())
}

#[test]
fn a_dot_pair_with_different_load_in_either_direction_is_observation_only() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    let mut idle_then_loaded = row(
        "dot",
        "dot_result_long",
        "GPT-6.3 Astra",
        STAMP,
        Some(100.0),
    );
    idle_then_loaded["concurrent_tasks"] = json!(1);
    idle_then_loaded["first_concurrent_tasks"] = json!(0);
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
    Ok(())
}

#[test]
fn full_board_includes_unfiltered_calibration_even_when_the_profile_is_missing() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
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
        )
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
    let live = crate::local::dashboard::snapshot(&app, "day", 0, "gemini_web", true)?;
    assert!(live.get("calibration").is_none());
    Ok(())
}
