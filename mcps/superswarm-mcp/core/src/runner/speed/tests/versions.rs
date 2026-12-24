use super::*;

fn version_two_report() -> Value {
    let mut report = example();
    report["tokenizer_version"] = json!("tok_est_v2");
    report["est_tokens"] = json!(2810);
    report["steady_est_tps"] = json!(46.639);
    report["prompt_version"] = json!(2);
    report["dispatch_stage"] = json!("stopped_settled");
    report["stop_check_state"] = json!("stopped_confirmed");
    report["page_closed_confirmed"] = json!(true);
    report["nonce_matched"] = json!(true);
    report["short_answer_class"] = json!("none");
    report["net_anchor_mode"] = json!("preconnected_stream");
    report["steady_points"] = json!(50);
    report["text_regressed"] = json!(false);
    report["finish_basis"] = json!("toolbar");
    report
}

fn short_answer(session: u64) -> Value {
    let mut report = version_two_report();
    report["session_gen"] = json!(session);
    report["observed_effort"] = Value::Null;
    report["nonce_matched"] = json!(false);
    report["short_answer_class"] = json!("unclassified_short");
    report["sample_quality"] = json!("short_output");
    report["answer_chars"] = json!(24);
    report["chars_cjk"] = json!(24);
    report["chars_ascii"] = json!(0);
    report["utf8_bytes"] = json!(72);
    report["est_tokens"] = json!(20);
    report["first_chunk_chars"] = json!(12);
    report["chunk_count"] = json!(2);
    report["steady_points"] = json!(2);
    for key in ["ols_r2", "t_10_90_ms", "steady_cps", "steady_est_tps"] {
        report[key] = Value::Null;
    }
    report
}

#[test]
fn explicit_short_turn_evidence_is_required_recorded_and_applied_once() -> Result<()> {
    for proof in [None, Some(false), Some(true)] {
        let fixture = Fixture::new(START, 1)?;
        let capabilities =
            json!({"gemini_speed_v2":true,"gemini_short_turn_verify":proof.is_some()});
        let session = fixture.register_with("boot", START, Some(capabilities))?;
        let first = fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
        let probe = &first["speed_probes"][0];
        assert_eq!(probe["short_turn_verify_supported"], true);
        let runner = fixture
            .app
            .read(|tx| tx.require(&format!("runner:{RUNNER}")))?;
        assert_eq!(runner["gemini_short_turn_verify"], proof.is_some());
        let mut report = short_answer(session);
        if let Some(value) = proof {
            report["short_turn_verified"] = json!(value);
        }
        assert!(fixture.submit(&report, START + 62_100)?);
        assert!(!fixture.submit(&report, START + 62_101)?);
        let row = fixture
            .app
            .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
        assert_eq!(row["terminal_reason"], "unclassified_short");
        assert_eq!(row["short_turn_verified"].as_bool(), proof);
        assert_eq!(row["retry_eligible"], proof == Some(true));
        assert_eq!(row["experience_valid"], false);
        assert_eq!(row["baseline_eligible"], false);
        assert!(row["retry_suppressed_reason"].is_null());
    }
    Ok(())
}

#[test]
fn short_turn_proof_does_not_override_capture_faults_or_bad_timing() -> Result<()> {
    for (key, value) in [
        ("t_total_ms", json!(90_000)),
        ("finish_basis", json!("truncated")),
        ("sample_quality", json!("low_entropy")),
        ("sample_quality", json!("dom_throttled")),
        ("text_regressed", json!(true)),
        ("page_closed_confirmed", json!(false)),
        ("short_answer_class", json!("policy_refusal")),
    ] {
        let fixture = Fixture::new(START, 1)?;
        let session =
            fixture.register_with("boot", START, Some(json!({"gemini_speed_v2":true})))?;
        fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
        let mut report = short_answer(session);
        report["short_turn_verified"] = json!(true);
        report[key] = value;
        assert!(fixture.submit(&report, START + 62_100)?);
        let row = fixture
            .app
            .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
        assert_eq!(row["retry_eligible"], false, "{key}");
        assert_eq!(row["experience_valid"], false, "{key}");
    }
    Ok(())
}

#[test]
fn only_explicit_speed_v2_capability_changes_dispatch_wire_version() -> Result<()> {
    for (capability, enabled) in [
        (None, false),
        (Some(json!(false)), false),
        (Some(json!("true")), false),
        (Some(json!(true)), true),
    ] {
        let fixture = Fixture::new(START, 1)?;
        let session = fixture.register_with(
            "boot",
            START,
            capability.map(|value| json!({"gemini_speed_v2":value})),
        )?;
        let runner_key = format!("runner:{RUNNER}");
        let state = fixture.app.read(|tx| tx.require(&runner_key))?;
        assert_eq!(state["gemini_speed_v2"], enabled);
        let heartbeat = fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
        let probe = &heartbeat["speed_probes"][0];
        assert_eq!(probe["prompt_profile"], "high_entropy_zh_en_v1");
        assert_eq!(probe["diagnostics_v2"], true);
        let pending = fixture.app.read(|tx| tx.require(PENDING))?;
        if enabled {
            assert_eq!(probe["tokenizer_version"], "tok_est_v2");
            assert_eq!(pending["tokenizer_version"], "tok_est_v2");
            let mut report = version_two_report();
            report["session_gen"] = json!(session);
            assert!(fixture.submit(&report, START + 62_100)?);
            let record = fixture
                .app
                .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
            assert_eq!(record["sample_quality"], "ok");
            assert_eq!(record["tokenizer_version"], "tok_est_v2");
            assert_eq!(record["chars_other"], 200);
        } else {
            assert!(probe.get("tokenizer_version").is_none());
            assert_eq!(pending["tokenizer_version"], "tok_est_v1");
        }
    }
    Ok(())
}

#[test]
fn missing_observations_and_clock_drift_do_not_fake_conflicts() -> Result<()> {
    for (model, drift, identity, reason) in [
        (None, 36, "unconfirmed_receipt", "ok"),
        (Some("carbon"), 18, "verified", "ok"),
        (Some("neon"), 36, "mismatch", "model_mismatch"),
        (Some("carbon"), 5000, "verified", "ok"),
        (Some("carbon"), 5001, "verified", "timing_inconsistent"),
    ] {
        let fixture = Fixture::new(START, 1)?;
        fixture.prepare_model("4_carbon", json!(["carbon"]), None)?;
        let session = fixture.register_with(
            "boot",
            START,
            Some(json!({"gemini_speed_v2":true,"gemini_v2_models":true,"gemini_chat_effort":true})),
        )?;
        fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
        let mut report = version_two_report();
        report["session_gen"] = json!(session);
        report["observed_model"] = json!(model);
        assert!(fixture.submit(&report, START + 1 + 62_100 - drift)?);
        let row = fixture
            .app
            .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
        assert_eq!(row["identity_status"], identity);
        assert_eq!(row["terminal_reason"], reason);
        assert_eq!(row["experience_valid"], reason == "ok");
        assert_eq!(
            row["baseline_eligible"],
            reason == "ok" && identity == "verified" && row["concurrent_tasks"] == 0
        );
        assert_eq!(row["retry_eligible"], false);
    }
    Ok(())
}

#[test]
fn v2_impossible_elapsed_time_is_retained_but_ineligible() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    let session = fixture.register_with("boot", START, Some(json!({"gemini_speed_v2":true})))?;
    fixture.beat(session, 1, START + 1, 4608, 0, "ready")?;
    let mut report = version_two_report();
    report["session_gen"] = json!(session);
    assert!(fixture.submit(&report, START + 10_001)?);
    let record = fixture
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(record["t_total_ms"], 62100);
    assert_eq!(record["terminal_reason"], "timing_inconsistent");
    assert_eq!(record["group_final"], true);
    assert_eq!(record["experience_valid"], false);
    assert_eq!(record["baseline_eligible"], false);
    assert_eq!(record["retry_eligible"], false);
    Ok(())
}

#[test]
fn long_probe_waits_for_capability_and_late_cooldown_uses_dispatch_version() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.app.write(|tx| {
        let mut pending = tx.require(PENDING)?;
        pending["max_duration_sec"] = json!(360);
        pending["expires_at"] = json!(START + 35_000);
        pending["report_budget_ms"] = json!(390_000);
        tx.put(PENDING, &pending)
    })?;
    let legacy = fixture.beat(1, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    assert!(legacy.get("speed_probes").is_none());
    assert!(fixture.app.read(|tx| tx.require(PENDING))?["tokenizer_version"].is_null());

    let session =
        fixture.register_with("boot", START + 2, Some(json!({"gemini_speed_v2":true})))?;
    let sent_at = START + 3;
    let heartbeat = fixture.beat(session, 1, sent_at, SAMPLE_RAM_MB, 0, "ready")?;
    let probe = &heartbeat["speed_probes"][0];
    let expires_at = sent_at + 390_000;
    assert_eq!(probe["max_duration_sec"], 360);
    assert_eq!(probe["expires_at"], expires_at);
    fixture.expire(sent_at + 210_000)?;
    assert!(fixture.app.read(|tx| tx.require(PENDING))?["timed_out"].is_null());
    fixture.expire(expires_at)?;

    let current_session = fixture.register(expires_at + 1)?;
    let mut late = version_two_report();
    late["outcome"] = json!("failed");
    late["sample_quality"] = json!("failed");
    late["skip_or_error_reason"] = json!("rate_limited");
    late["session_gen"] = json!(session);
    assert!(!fixture.submit(&late, expires_at + 2)?);
    late["session_gen"] = json!(current_session);
    let mut wrong = late.clone();
    wrong["tokenizer_version"] = json!("tok_est_v1");
    wrong["net_anchor_mode"] = json!("none");
    assert!(!fixture.submit(&wrong, expires_at + 3)?);
    let late_key = format!("speed:late:{PROBE}");
    let account_key = format!("acct:{SLOT}");
    fixture.app.read(|tx| {
        assert_eq!(tx.require(&late_key)?["tokenizer_version"], "tok_est_v2");
        assert_eq!(tx.require(&late_key)?["expires_at"], expires_at);
        assert!(tx.require(&account_key)?["cooldown_until"].is_null());
        Ok(())
    })?;
    assert!(!fixture.submit(&late, expires_at + 4)?);
    assert!(!fixture.submit(&late, expires_at + 5)?);
    fixture.app.read(|tx| {
        assert!(tx.get(&late_key)?.is_none());
        let cooldown_until = tx.require(&account_key)?["cooldown_until"].as_u64();
        assert_eq!(cooldown_until, Some(expires_at + 300_004));
        let rows = tx.scan("sample:")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].1["outcome"], "timeout");
        assert_eq!(rows[0].1["tokenizer_version"], "tok_est_v2");
        Ok(())
    })
}

#[test]
fn legacy_pending_without_tokenizer_version_does_not_upgrade_on_reconnect() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    fixture.beat(1, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    fixture.app.write(|tx| {
        let mut pending = tx.require(PENDING)?;
        pending.as_object_mut().unwrap().remove("tokenizer_version");
        tx.put(PENDING, &pending)
    })?;
    let session =
        fixture.register_with("boot", START + 2, Some(json!({"gemini_speed_v2":true})))?;
    let mut report = version_two_report();
    report["session_gen"] = json!(session);
    assert!(!fixture.submit(&report, START + 62_100)?);
    let mut legacy = example();
    legacy["session_gen"] = json!(session);
    assert!(fixture.submit(&legacy, START + 62_101)?);
    let record = fixture
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(record["tokenizer_version"], "tok_est_v1");
    assert_eq!(record["est_tokens"], 2700);
    Ok(())
}

#[test]
fn wrong_version_cannot_apply_or_confirm_close_after_same_boot_reconnect() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    let session = fixture.register_with("boot", START, Some(json!({"gemini_speed_v2":true})))?;
    fixture.beat(session, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    let current_session = fixture.register(START + 62_101)?;
    fixture.beat(current_session, 1, START + 62_102, SAMPLE_RAM_MB, 1, "busy")?;
    let mut incompatible = example();
    incompatible["session_gen"] = json!(current_session);
    incompatible["page_closed_confirmed"] = json!(true);
    assert!(!fixture.submit(&incompatible, START + 62_103)?);
    assert!(fixture.app.read(|tx| tx.scan("sample:"))?.is_empty());

    let mut report = version_two_report();
    report["session_gen"] = json!(current_session);
    report["page_closed_confirmed"] = json!(false);
    assert!(fixture.submit(&report, START + 62_104)?);
    assert!(!fixture.submit(&incompatible, START + 62_105)?);
    assert!(fixture.app.read(|tx| tx.require(PENDING))?["awaiting_close"] == true);
    report["page_closed_confirmed"] = json!(true);
    assert!(!fixture.submit(&report, START + 62_106)?);
    fixture.app.read(|tx| {
        assert!(tx.get(PENDING)?.is_none());
        let rows = tx.scan("sample:")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].1["tokenizer_version"], "tok_est_v2");
        assert_eq!(rows[0].1["page_closed_confirmed"], false);
        Ok(())
    })
}

#[test]
fn each_duration_reserves_its_own_closed_business_lease_window() -> Result<()> {
    let fixture = Fixture::new(START, 1)?;
    let session = fixture.register_with("boot", START, Some(json!({"gemini_speed_v2":true})))?;
    fixture.work("running", SLOT, "claimed_by_model", START)?;
    fixture.app.write(|tx| {
        let account_key = format!("acct:{SLOT}");
        let mut account = tx.require(&account_key)?;
        account["hard_cap"] = json!(2);
        tx.put(&account_key, &account)?;
        let mut pending = tx.require(PENDING)?;
        pending["max_duration_sec"] = json!(360);
        pending["report_budget_ms"] = json!(420_000);
        tx.put(PENDING, &pending)
    })?;
    let set_lease_end = |end| {
        fixture.app.write(|tx| {
            let mut task = tx.require("task:running")?;
            task["claimed_at"] = json!(START);
            task["lease_expires_at"] = json!(end);
            tx.save_task(&task)
        })
    };
    let beat = |seq: u64| {
        fixture.app.write(|tx| {
            presence::heartbeat(tx, &fixture.credentials, serde_json::from_value(json!({
                "session_gen":session,"heartbeat_seq":seq,"avail_ram_mb":SAMPLE_RAM_MB,"mem_load_pct":30,
                "admit_new_dispatch":true,"counters":{"browser_active_pages":0},
                "slots":[{"slot_id":SLOT,"state":"ready"},{"slot_id":OTHER,"state":"ready"}],
                "active_leases":[{"task_id":"running","slot_id":SLOT,"lease_generation":5,
                    "slot_fence_gen":3,"message_seq":0,"page_open":false,"has_chat_url":true}]
            }))?, &fixture.policy, START + seq)
        })
    };
    set_lease_end(START + 300_002)?;
    assert!(beat(1)?.get("speed_probes").is_none());
    fixture.app.read(|tx| {
        let at = START + 1;
        assert!(crate::runner::sample_slot_available(
            tx, SLOT, 1, at, "carbon", None
        )?);
        for (duration, expected) in [(59, false), (60, true), (360, false), (361, false)] {
            assert_eq!(
                sample_slot_available_for(tx, SLOT, 1, at, "carbon", None, duration)?,
                expected
            );
        }
        Ok(())
    })?;
    set_lease_end(START + 420_002)?;
    assert!(beat(2)?.get("speed_probes").is_none());
    set_lease_end(START + 420_004)?;
    let dispatched = beat(3)?;
    assert_eq!(dispatched["speed_probes"][0]["expires_at"], START + 420_003);
    Ok(())
}

#[test]
fn natural_prompt_v3_negotiates_with_capability_and_rejects_mismatched_v2_reports() -> Result<()> {
    // 1. 未宣称 gemini_natural_prompt_v3 或未宣称 gemini_speed_v2 时，绝不升级，严格保持 high_entropy_zh_en_v1
    for caps in [
        json!({"gemini_speed_v2": true}),
        json!({"gemini_speed_v2": false, "gemini_natural_prompt_v3": true}),
    ] {
        let fixture = Fixture::new(START, 1)?;
        let session = fixture.register_with("boot", START, Some(caps))?;
        let beat = fixture.beat(session, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
        assert_eq!(
            beat["speed_probes"][0]["prompt_profile"],
            "high_entropy_zh_en_v1"
        );
    }

    // 2. 同时宣称 gemini_speed_v2 + gemini_natural_prompt_v3 + gemini_short_turn_verify：升级 natural_prose_zh_v1，拒收错配 v2，验收 v3 成功
    let fixture = Fixture::new(START, 1)?;
    let session = fixture.register_with(
        "boot",
        START,
        Some(json!({
            "gemini_speed_v2": true,
            "gemini_short_turn_verify": true,
            "gemini_natural_prompt_v3": true
        })),
    )?;
    let runner_state = fixture
        .app
        .read(|tx| tx.require(&format!("runner:{RUNNER}")))?;
    assert_eq!(runner_state["gemini_natural_prompt_v3"], true);
    let beat = fixture.beat(session, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    let probe = &beat["speed_probes"][0];
    assert_eq!(probe["mode"], "task");
    assert_eq!(probe.get("requested_effort"), Some(&Value::Null));
    assert_eq!(probe["prompt_profile"], "natural_prose_zh_v1");
    assert_eq!(probe["tokenizer_version"], "tok_est_v2");
    assert_eq!(probe["short_turn_verify_supported"], true);

    // 必红反例：在途 v3 票收到 v2 回执必拒收(applied=false)
    let mut wrong_v2 = version_two_report();
    wrong_v2["session_gen"] = json!(session);
    assert!(!fixture.submit(&wrong_v2, START + 62_100)?);

    // 正例：成对 natural_prose_zh_v1 + prompt_version=3 验收成功
    let mut v3_ok = version_two_report();
    v3_ok["session_gen"] = json!(session);
    v3_ok["prompt_profile"] = json!("natural_prose_zh_v1");
    v3_ok["prompt_version"] = json!(3);
    assert!(fixture.submit(&v3_ok, START + 62_101)?);
    let saved = fixture
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(saved["sample_quality"], "ok");
    assert_eq!(saved["prompt_version"], 3);
    assert_eq!(saved["identity_status"], "verified");
    assert_eq!(saved["mode"], "task");
    assert!(saved["requested_effort"].is_null());
    assert!(saved["observed_effort"].is_null());
    assert_eq!(saved["experience_valid"], true);

    // 3. v3 短答 + short_turn_verified=true 仍受 V2.2.14 窄分支单次补测保护
    let fixture_short = Fixture::new(START, 1)?;
    let s2 = fixture_short.register_with(
        "boot",
        START,
        Some(json!({
            "gemini_speed_v2": true,
            "gemini_short_turn_verify": true,
            "gemini_natural_prompt_v3": true
        })),
    )?;
    fixture_short.beat(s2, 1, START + 1, SAMPLE_RAM_MB, 0, "ready")?;
    let mut v3_short = short_answer(s2);
    v3_short["prompt_profile"] = json!("natural_prose_zh_v1");
    v3_short["prompt_version"] = json!(3);
    v3_short["short_turn_verified"] = json!(true);
    assert!(fixture_short.submit(&v3_short, START + 62_100)?);
    let short_row = fixture_short
        .app
        .read(|tx| tx.require(&format!("sample:{PROBE}")))?;
    assert_eq!(short_row["terminal_reason"], "unclassified_short");
    assert_eq!(short_row["prompt_version"], 3);
    assert_eq!(short_row["retry_eligible"], true);
    assert_eq!(short_row["experience_valid"], false);
    Ok(())
}

#[test]
fn legacy_chat_rate_limited_still_cools_slot_and_clears_late_entry() -> Result<()> {
    for late_case in [false, true] {
        let fixture = Fixture::new(START, 1)?;
        let session = fixture.register_with(
            "boot",
            START,
            Some(json!({"gemini_speed_v2": true, "gemini_task_speed_v1": true})),
        )?;
        fixture.app.write(|tx| {
            let mut pending = tx.require(PENDING)?;
            pending["mode"] = json!("chat");
            pending["requested_effort"] = json!("low");
            pending["runner_id"] = json!(RUNNER);
            pending["session_gen"] = json!(session);
            pending["dispatched_at"] = json!(START + 1);
            pending["expires_at"] = json!(EXPIRES);
            if late_case {
                pending["timed_out"] = json!(true);
                tx.put(&format!("speed:late:{PROBE}"), &pending)?;
                tx.del(PENDING)?;
            } else {
                tx.put(PENDING, &pending)?;
            }
            Ok(())
        })?;
        let mut report = example();
        report["session_gen"] = json!(session);
        report["mode"] = json!("chat");
        report["requested_effort"] = json!("low");
        report["observed_effort"] = json!("low");
        report["outcome"] = json!("failed");
        report["sample_quality"] = json!("failed");
        report["skip_or_error_reason"] = json!("rate_limited");
        report["page_closed_confirmed"] = json!(true);
        let at = if late_case { EXPIRES + 10 } else { START + 5_000 };
        assert!(!fixture.submit(&report, at)?);
        fixture.app.read(|tx| {
            assert!(tx.get(PENDING)?.is_none());
            assert!(tx.get(&format!("speed:late:{PROBE}"))?.is_none());
            assert!(tx.scan("sample:")?.is_empty());
            assert_eq!(
                tx.require(&format!("acct:{SLOT}"))?["cooldown_until"],
                at + 300_000
            );
            Ok(())
        })?;
    }
    Ok(())
}
