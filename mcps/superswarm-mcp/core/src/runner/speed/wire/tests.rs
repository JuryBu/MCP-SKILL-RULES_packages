use super::*;

const REGRESSION_FIELDS: [&str; 4] = ["t_10_90_ms", "ols_r2", "steady_cps", "steady_est_tps"];

fn legacy_report() -> Value {
    json!({
        "session_gen": 1, "probe_id": "smp_0123456789abcdef", "slot_id": "gemini-1",
        "requested_model": "carbon", "observed_model": "carbon", "mode": "chat",
        "prompt_profile": "high_entropy_zh_en_v1", "outcome": "completed", "sample_quality": "ok",
        "skip_or_error_reason": null, "t_req_to_think_ms": 400, "t_req_to_answer_ms": 2000,
        "t_10_90_ms": 1000, "t_total_ms": 3200, "render_lag_ms": 80, "first_chunk_chars": 40,
        "chunk_count": 10, "max_chunk_jump_ratio": 0.30, "ols_r2": 0.95, "answer_chars": 1200,
        "chars_cjk": 0, "chars_ascii": 1200, "utf8_bytes": 1200, "tokenizer_version": "tok_est_v1",
        "est_tokens": 300, "steady_cps": 960.0, "steady_est_tps": 240.0,
        "dup_ngram_ratio": 0.01, "observed_at": 160000
    })
}

fn diagnostic_report() -> Value {
    let mut report = legacy_report();
    report["prompt_version"] = json!(2);
    report["steady_points"] = json!(6);
    report
}

fn decode(report: &Value) -> Result<Report> {
    Report::decode(&serde_json::to_vec(report)?)
}

fn metrics(report: &Value) -> Result<Value> {
    Ok(decode(report)?.metrics(600, None))
}

#[test]
fn optional_short_proof_is_boolean_for_all_outcomes_without_permitting_extra_fields() -> Result<()>
{
    let mut report = diagnostic_report();
    assert!(metrics(&report)?.get("short_turn_verified").is_none());
    for outcome in ["completed", "failed", "timeout", "skipped"] {
        report["outcome"] = json!(outcome);
        report["short_turn_verified"] = json!(false);
        assert_eq!(metrics(&report)?["short_turn_verified"], false);
    }
    for bad in [json!(1), json!("true"), json!({})] {
        report["short_turn_verified"] = bad;
        assert!(decode(&report).is_err());
    }
    report["short_turn_verified"] = json!(true);
    report["unrecognized"] = json!(true);
    assert!(decode(&report).is_err());
    Ok(())
}

#[test]
fn diagnostics_round_trip_independently_without_widening_legacy_metrics() -> Result<()> {
    let legacy = legacy_report();
    assert_eq!(legacy.as_object().unwrap().len(), 29);
    let original = metrics(&legacy)?;
    let fields = [
        ("dispatch_stage", json!("stopped_settled")),
        ("stop_check_state", json!("probe_timeout_unknown")),
        ("page_closed_confirmed", json!(false)),
        ("nonce_matched", json!(false)),
        ("short_answer_class", json!("none")),
        ("net_anchor_mode", json!("fallback_stream")),
        ("steady_points", json!(0)),
        ("text_regressed", json!(false)),
        ("finish_basis", json!("toolbar")),
        ("prompt_version", json!(2)),
    ];
    let mut full = legacy.clone();
    let mut all_null = legacy.clone();
    for (key, value) in &fields {
        let mut one = legacy.clone();
        one[*key] = value.clone();
        assert_eq!(metrics(&one)?[*key], *value, "{key}");
        let duplicate = format!("{{{key:?}:{value},{}", &one.to_string()[1..]);
        assert!(Report::decode(duplicate.as_bytes()).is_err(), "{key}");
        full[*key] = value.clone();
        all_null[*key] = Value::Null;
    }
    let recorded = metrics(&full)?;
    assert_eq!(
        recorded.as_object().unwrap().len(),
        original.as_object().unwrap().len() + fields.len()
    );
    for (key, value) in fields {
        assert_eq!(recorded[key], value, "{key}");
        assert!(original.get(key).is_none(), "{key}");
    }
    assert_eq!(metrics(&all_null)?, original);
    assert_eq!(original["sample_quality"], "ok");
    assert_eq!(original["observed_effort"], Value::Null);
    assert_eq!(original["t_10_90_ms"], 1000);
    Ok(())
}

#[test]
fn accepts_exact_diagnostic_enums_and_rejects_non_whitelisted_data() -> Result<()> {
    for (key, variants) in [
        (
            "dispatch_stage",
            &[
                "before_send",
                "send_uncertain",
                "sent_no_response_dom",
                "sent_no_answer_text",
                "partial_generating_at_exit",
                "stopped_settled",
            ][..],
        ),
        (
            "stop_check_state",
            &[
                "stopped_confirmed",
                "still_generating",
                "probe_timeout_unknown",
            ],
        ),
        (
            "short_answer_class",
            &[
                "none",
                "platform_transient_error",
                "policy_refusal",
                "rate_limited",
                "auth_required",
                "unclassified_short",
            ],
        ),
        (
            "net_anchor_mode",
            &["primary_stream", "fallback_stream", "none"],
        ),
        (
            "finish_basis",
            &[
                "toolbar",
                "stop_and_stable",
                "network_and_stable",
                "truncated",
                "no_response",
                "timeout",
                "error",
                "unknown",
            ],
        ),
    ] {
        for variant in variants {
            let mut report = diagnostic_report();
            report[key] = json!(variant);
            assert_eq!(metrics(&report)?[key], *variant);
        }
        let mut report = diagnostic_report();
        report[key] = json!("arbitrary note");
        assert!(decode(&report).is_err(), "{key}");
    }
    for (key, value) in [
        ("answer_text", json!("not a metric")),
        ("diagnostics_v2", json!(true)),
        ("diagnostics", json!({"dispatch_stage": "before_send"})),
        ("mode", json!("task ")),
        ("prompt_profile", json!("high_entropy_zh_en_v2")),
        ("prompt_version", json!(1)),
        ("prompt_version", json!("2")),
        ("page_closed_confirmed", json!("true")),
        ("nonce_matched", json!(0)),
        ("text_regressed", json!({"confirmed": true})),
        ("steady_points", json!(1.5)),
        ("steady_points", json!(-1)),
    ] {
        let mut report = diagnostic_report();
        report[key] = value;
        assert!(decode(&report).is_err(), "{key}");
    }
    Ok(())
}

#[test]
fn task_mode_accepts_only_absent_or_null_efforts() -> Result<()> {
    let mut report = diagnostic_report();
    report["mode"] = json!("task");
    assert!(decode(&report)?.mode == Mode::Task);
    report["requested_effort"] = Value::Null;
    report["observed_effort"] = Value::Null;
    assert!(decode(&report)?.mode == Mode::Task);
    for field in ["requested_effort", "observed_effort"] {
        report[field] = json!("low");
        assert!(decode(&report).is_err(), "{field}");
        report[field] = Value::Null;
    }
    Ok(())
}

#[test]
fn v2_recomputes_the_mixed_codepoint_estimate_and_keeps_reported_entropy() -> Result<()> {
    let mut report = diagnostic_report();
    report["tokenizer_version"] = json!("tok_est_v2");
    report["net_anchor_mode"] = json!("preconnected_stream");
    report["chars_cjk"] = json!(601);
    report["chars_ascii"] = json!(399);
    report["utf8_bytes"] = json!(3002);
    report["est_tokens"] = json!(681);
    report["steady_est_tps"] = json!(544.8);
    report["dup_ngram_ratio"] = json!(0.40);
    let measured = metrics(&report)?;
    assert_eq!(measured["sample_quality"], "ok");
    assert_eq!(measured["chars_other"], 200);
    assert_eq!(measured["net_anchor_mode"], "preconnected_stream");
    assert_eq!(measured["dup_ngram_ratio"], 0.40);
    for (field, value) in [
        ("est_tokens", json!(721)),
        ("chars_cjk", json!(900)),
        ("utf8_bytes", json!(3003)),
        ("steady_est_tps", json!(544.802)),
        ("steady_cps", json!(0)),
        ("prompt_version", Value::Null),
    ] {
        let mut invalid = report.clone();
        invalid[field] = value;
        assert_eq!(metrics(&invalid)?["sample_quality"], "failed", "{field}");
    }
    report["dup_ngram_ratio"] = json!(0.01);
    report["sample_quality"] = json!("low_entropy");
    assert_eq!(metrics(&report)?["sample_quality"], "low_entropy");
    report["tokenizer_version"] = json!("tok_est_v1");
    assert!(decode(&report).is_err());
    Ok(())
}

#[test]
fn non_completed_reports_keep_only_the_observations_they_have() -> Result<()> {
    for (outcome, reason, stage, short_class) in [
        ("failed", "network_error", "sent_no_response_dom", "none"),
        ("failed", "unknown", "sent_no_answer_text", "policy_refusal"),
        (
            "failed",
            "network_error",
            "sent_no_answer_text",
            "platform_transient_error",
        ),
        ("timeout", "timeout", "sent_no_response_dom", "none"),
    ] {
        let mut report = legacy_report();
        report["requested_effort"] = json!("high");
        report["observed_model"] = json!("neon");
        report["observed_effort"] = json!("medium");
        report["outcome"] = json!(outcome);
        report["skip_or_error_reason"] = json!(reason);
        report["sample_quality"] = json!("failed");
        assert_eq!(metrics(&report)?["observed_effort"], "medium");
        report["dispatch_stage"] = json!(stage);
        report["short_answer_class"] = json!(short_class);
        let observed = metrics(&report)?;
        assert_eq!(observed["outcome"], outcome);
        assert_eq!(observed["skip_or_error_reason"], reason);
        assert_eq!(observed["sample_quality"], "failed");
        assert_eq!(observed["dispatch_stage"], stage);
        assert_eq!(observed["short_answer_class"], short_class);
        assert_eq!(observed["observed_model"], "neon");
        assert_eq!(observed["observed_effort"], "medium");
        report["observed_model"] = Value::Null;
        report["observed_effort"] = Value::Null;
        let unknown = metrics(&report)?;
        assert_eq!(unknown["observed_model"], Value::Null);
        assert_eq!(unknown["observed_effort"], Value::Null);
    }
    Ok(())
}

#[test]
fn completed_without_a_regression_keeps_explicit_invalid_quality() -> Result<()> {
    for (reported_quality, expected_quality, short_answer) in [
        ("truncated", "truncated", true),
        ("short_output", "short_output", true),
        ("bursty", "bursty", false),
        ("low_entropy", "low_entropy", false),
        ("dom_throttled", "dom_throttled", false),
        ("render_lagged", "render_lagged", false),
        ("ok", "bursty", false),
    ] {
        let mut report = diagnostic_report();
        report["sample_quality"] = json!(reported_quality);
        for key in REGRESSION_FIELDS {
            report[key] = Value::Null;
        }
        report["steady_points"] = json!(1);
        if short_answer {
            report["answer_chars"] = json!(64);
            report["chars_ascii"] = json!(64);
            report["utf8_bytes"] = json!(64);
            report["est_tokens"] = json!(16);
        }
        if reported_quality == "low_entropy" {
            report["dup_ngram_ratio"] = json!(0.251);
        }
        if reported_quality == "render_lagged" {
            report["render_lag_ms"] = json!(1501);
        }
        let recorded = metrics(&report)?;
        assert_eq!(recorded["sample_quality"], expected_quality);
        for key in REGRESSION_FIELDS {
            assert_eq!(recorded[key], Value::Null, "{key}");
        }
        if reported_quality == "short_output" {
            report["finish_basis"] = json!("truncated");
            assert_eq!(metrics(&report)?["sample_quality"], "truncated");
        }
        report["ols_r2"] = json!(0.95);
        assert!(
            decode(&report).is_err(),
            "partial regression for {reported_quality}"
        );
    }
    Ok(())
}

#[test]
fn diagnostic_quality_checks_growth_duration_and_rates_without_changing_legacy_quality()
-> Result<()> {
    assert_eq!(metrics(&diagnostic_report())?["sample_quality"], "ok");
    for (key, value, expected) in [
        ("steady_points", json!(5), "bursty"),
        ("steady_points", Value::Null, "bursty"),
        ("steady_points", json!(11), "failed"),
        ("t_10_90_ms", json!(999), "bursty"),
        ("t_total_ms", json!(2999), "ok"),
        ("t_total_ms", json!(2998), "failed"),
        ("t_req_to_think_ms", json!(2001), "failed"),
        ("render_lag_ms", json!(3202), "failed"),
        ("text_regressed", json!(true), "bursty"),
        ("ols_r2", json!(0.949), "bursty"),
        ("chunk_count", json!(9), "bursty"),
        ("max_chunk_jump_ratio", json!(0.301), "bursty"),
        ("steady_cps", json!(0), "failed"),
        ("steady_est_tps", json!(240.001), "failed"),
        ("observed_model", Value::Null, "ok"),
    ] {
        let mut report = diagnostic_report();
        report[key] = value;
        assert_eq!(metrics(&report)?["sample_quality"], expected, "{key}");
    }
    let mut regression = diagnostic_report();
    regression["first_chunk_chars"] = json!(1201);
    assert_eq!(metrics(&regression)?["sample_quality"], "failed");
    regression["text_regressed"] = json!(true);
    assert_eq!(metrics(&regression)?["sample_quality"], "bursty");

    let mut legacy = legacy_report();
    legacy["requested_effort"] = json!("high");
    legacy["observed_effort"] = json!("high");
    legacy["t_10_90_ms"] = json!(999);
    assert_eq!(legacy.as_object().unwrap().len(), 31);
    assert_eq!(
        decode(&legacy)?.metrics(600, Some("high"))["sample_quality"],
        "ok"
    );
    Ok(())
}

#[test]
fn rejects_signed_durations_negative_rates_and_non_finite_input() {
    for (key, value) in [
        ("t_10_90_ms", json!(-1)),
        ("t_total_ms", json!(-1)),
        ("steady_cps", json!(-0.01)),
        ("steady_est_tps", json!(-0.01)),
        ("ols_r2", json!(-0.01)),
    ] {
        let mut report = diagnostic_report();
        report[key] = value;
        assert!(decode(&report).is_err(), "{key}");
    }
    let mut report = diagnostic_report();
    report["steady_cps"] = Value::Null;
    let encoded = report.to_string();
    for number in ["NaN", "Infinity", "1e309", "-1e309"] {
        let changed = encoded.replacen(
            "\"steady_cps\":null",
            &format!("\"steady_cps\":{number}"),
            1,
        );
        assert_ne!(changed, encoded);
        assert!(Report::decode(changed.as_bytes()).is_err(), "{number}");
    }
}

#[test]
fn natural_prose_v3_profile_requires_paired_prompt_version_and_v2_tokenizer() -> Result<()> {
    let mut report = diagnostic_report();
    report["prompt_profile"] = json!("natural_prose_zh_v1");
    report["tokenizer_version"] = json!("tok_est_v2");
    report["prompt_version"] = json!(3);
    report["net_anchor_mode"] = json!("preconnected_stream");
    report["chars_cjk"] = json!(601);
    report["chars_ascii"] = json!(399);
    report["utf8_bytes"] = json!(3002);
    report["est_tokens"] = json!(681);
    report["steady_est_tps"] = json!(544.8);
    let measured = metrics(&report)?;
    assert_eq!(measured["sample_quality"], "ok");
    assert_eq!(measured["prompt_version"], 3);

    // 必红反例：v3 错配 v2/null/v4/legacy tokenizer，以及 v2 错配 prompt_version=3 全部拒收
    for (profile, tok, version) in [
        ("natural_prose_zh_v1", "tok_est_v2", json!(2)),
        ("natural_prose_zh_v1", "tok_est_v2", Value::Null),
        ("natural_prose_zh_v1", "tok_est_v2", json!(4)),
        ("natural_prose_zh_v1", "tok_est_v1", json!(3)),
        ("high_entropy_zh_en_v1", "tok_est_v2", json!(3)),
    ] {
        let mut bad = report.clone();
        bad["prompt_profile"] = json!(profile);
        bad["tokenizer_version"] = json!(tok);
        bad["prompt_version"] = version;
        if tok == "tok_est_v1" {
            bad["net_anchor_mode"] = json!("none");
        }
        assert!(
            decode(&bad).is_err(),
            "expected decode err for ({profile}, {tok})"
        );
    }
    Ok(())
}
