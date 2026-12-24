use super::*;

#[test]
fn only_the_original_stream_contract_can_infer_a_missing_chat_mode() {
    let mut record = json!({"provider":"gemini_web","sample_kind":"gemini_cdp_stream","tokenizer_version":"tok_est_v1"});
    assert_eq!(gemini_sample_mode(&record), "chat");
    record["tokenizer_version"] = json!("tok_est_v2");
    assert_eq!(gemini_sample_mode(&record), "unknown");
    record["tokenizer_version"] = json!("tok_est_v1");
    record["experience_valid"] = json!(true);
    assert_eq!(gemini_sample_mode(&record), "unknown");
    record["mode"] = json!("task");
    record["observed_effort"] = json!("high");
    assert_eq!(gemini_sample_mode(&record), "task");
    assert_eq!(sample_effort(&record), "unknown");
}

#[test]
fn negative_observations_are_not_discarded() {
    let mut group = Group::default();
    let load = Load::default();
    for elapsed in [100, -20, 220] {
        group.record(
            &json!({
                "provider":"dot","outcome":"completed","model_reported":true,
                "sample_quality":if elapsed>0 {"ok"}else{"non_positive_delta_ms"},
                "delta_ms":elapsed,"delta_tokens":100,"marginal_tps":if elapsed>0 {Some(100_000.0/elapsed as f64)} else {None}
            }),
            load,
        );
    }
    let cohort = Cohort::read(
        &json!({"provider":"dot","model":"m","sample_kind":"dot_progress_diff"}),
        load,
    )
    .unwrap();
    let summary = group.summary(&cohort);
    assert_eq!(summary["total"], 3);
    assert_eq!(summary["n"], 2);
    assert!(summary["median_tps"].is_null());
    assert_eq!(summary["interval_crosses_zero"], true);
}

#[test]
fn separates_unknown_load_and_groups_constant_load_without_using_mixed_pairs() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        for (index, (id, count, first, rate)) in [
            ("smp_old", None, None, 70.0),
            ("smp_idle", Some(0_u64), None, 90.0),
            ("smp_one", Some(1), None, 50.0),
            ("smp_two", Some(2), None, 20.0),
            ("smp_changed", Some(0), Some(2_u64), 999.0),
        ]
        .into_iter()
        .enumerate()
        {
            let mut source = json!({"sample_id":id,"sample_kind":"dot_result_long"});
            if let Some(count) = count {
                source["concurrent_tasks"] = json!(count);
            }
            if let Some(first) = first {
                source["first_concurrent_tasks"] = json!(first);
            }
            insert(
                tx,
                &source,
                json!({
                    "provider":"dot","model":"GPT-6.3 Astra","outcome":"completed",
                    "model_reported":true,"sample_quality":"ok","marginal_tps":rate,
                }),
                index as u64 + 1,
            )?;
        }
        Ok(())
    })?;
    let data = app.read(|tx| samples(tx, 100))?;
    let records = data["records"].as_array().unwrap();
    assert_eq!(records.len(), 5);
    assert_eq!(records[0]["sample_id"], "smp_changed");
    assert_eq!(records[0]["first_concurrent_tasks"], 2);
    assert_eq!(records[0]["concurrent_tasks"], 0);
    assert_eq!(records[0]["marginal_tps"], 999.0);
    assert_eq!(records[4]["sample_id"], "smp_old");
    assert!(records[4].get("concurrent_tasks").is_none());
    let groups = data["summary"].as_array().unwrap();
    assert_eq!(groups.len(), 5);
    for (load, rate) in [
        (None, 70.0),
        (Some(0), 90.0),
        (Some(1), 50.0),
        (Some(2), 20.0),
    ] {
        let group = groups
            .iter()
            .find(|group| {
                group["concurrent_tasks"].as_u64() == load
                    && group["quality_flag"] != "load_changed"
            })
            .unwrap();
        assert_eq!(group["median_tps"], rate);
        assert_eq!(group["effort"], "unknown");
        assert_eq!(group["calibration_eligible"], false);
        assert!(group["last_valid_at"].is_null());
    }
    let mixed = groups
        .iter()
        .find(|group| group["quality_flag"] == "load_changed")
        .unwrap();
    assert_eq!(mixed["n"], 0);
    assert!(mixed["median_tps"].is_null());
    Ok(())
}

#[test]
fn dot_stratifies_by_verified_effort_method_long_target_and_prompt_version() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        for (index, (kind, effort, version, long_target, leg_target, rate)) in [
            ("dot_result_long", "ultra", 2, 6000, 6000, 90.0),
            ("dot_result_long", "ultra", 2, 6000, 600, 110.0),
            ("dot_result_long", "ultra", 2, 7000, 600, 130.0),
            ("dot_result_long", "max", 2, 6000, 600, 150.0),
            ("dot_result_long", "ultra", 1, 6000, 600, 170.0),
            ("dot_progress_diff", "ultra", 2, 6000, 6000, 190.0),
        ]
        .into_iter()
        .enumerate()
        {
            insert(
                tx,
                &json!({
                    "sample_id":format!("smp_dot_{index}"),"sample_kind":kind,
                    "concurrent_tasks":0,"first_concurrent_tasks":0
                }),
                json!({
                    "provider":"dot","model":"gpt-6.2-sol","outcome":"completed",
                    "model_reported":true,"runtime_verified":true,"sample_quality":"ok",
                    "effort":"high","verified_effort":effort,"prompt_version":version,
                    "group_final":true,"marginal_tps":rate,"target_tokens":leg_target,
                    "long":{"target_tokens":long_target}
                }),
                (index + 1) as u64,
            )?;
        }
        Ok(())
    })?;
    let payload = app.read(|tx| samples(tx, 50))?;
    let groups = payload["summary"].as_array().unwrap();
    assert_eq!(groups.len(), 5);
    let merged = groups.iter().find(|group| group["n"] == 2).unwrap();
    assert_eq!(merged["target_tokens"], 6000);
    assert_eq!(merged["effort"], "ultra");
    assert_eq!(merged["median_tps"], 100.0);
    assert_eq!(merged["calibration_eligible"], false);
    assert_eq!(merged["last_valid_at"], 2);
    let old = groups
        .iter()
        .find(|group| group["prompt_version"] == 1)
        .unwrap();
    assert_eq!(old["median_tps"], 170.0);
    assert_eq!(old["calibration_eligible"], false);
    Ok(())
}

#[test]
fn gemini_groups_by_observed_effort_and_keeps_raw_history() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        for (index, (id, model, mode, requested, observed, rate)) in [
            ("smp_legacy", "4_carbon", None, None, None, 10.0),
            (
                "smp_requested",
                "carbon",
                Some("chat"),
                Some("low"),
                None,
                30.0,
            ),
            (
                "smp_invalid",
                "carbon",
                Some("chat"),
                None,
                Some("HIGH"),
                50.0,
            ),
            ("smp_low", "carbon", Some("chat"), None, Some("low"), 60.0),
            (
                "smp_medium",
                "carbon",
                Some("chat"),
                Some("low"),
                Some("medium"),
                70.0,
            ),
            (
                "smp_high_old",
                "4_carbon",
                Some("chat"),
                Some("high"),
                Some("high"),
                80.0,
            ),
            (
                "smp_high_new",
                "carbon",
                Some("chat"),
                None,
                Some("high"),
                100.0,
            ),
            ("smp_neon_old", "4_neon", None, None, None, 30.0),
            ("smp_neon_new", "neon", Some("chat"), None, None, 50.0),
            ("smp_hydrogen", "4_hydrogen", None, None, None, 7.0),
            ("smp_helium", "helium", Some("chat"), None, None, 17.0),
            (
                "smp_task",
                "carbon",
                Some("task"),
                None,
                Some("high"),
                200.0,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let mut record = json!({
                "provider":"gemini_web", "model":model, "outcome":"completed",
                "sample_quality":"ok", "steady_est_tps":rate,
            });
            for (field, value) in [
                ("mode", mode),
                ("requested_effort", requested),
                ("observed_effort", observed),
            ] {
                if let Some(value) = value {
                    record[field] = json!(value);
                }
            }
            insert(
                tx,
                &json!({"sample_id":id,"sample_kind":GEMINI_STREAM}),
                record,
                index as u64 + 1,
            )?;
        }
        Ok(())
    })?;
    let data = app.read(|tx| samples(tx, 100))?;
    let records = data["records"].as_array().unwrap();
    let raw = |id: &str| records.iter().find(|row| row["sample_id"] == id).unwrap();
    assert_eq!(raw("smp_legacy")["model"], "4_carbon");
    assert!(raw("smp_legacy").get("mode").is_none());
    assert!(raw("smp_legacy").get("observed_effort").is_none());
    assert_eq!(raw("smp_neon_old")["model"], "4_neon");
    assert_eq!(raw("smp_hydrogen")["model"], "4_hydrogen");
    assert_eq!(raw("smp_medium")["requested_effort"], "low");
    assert_eq!(raw("smp_medium")["observed_effort"], "medium");
    assert_eq!(raw("smp_invalid")["observed_effort"], "HIGH");

    let groups = data["summary"].as_array().unwrap();
    assert_eq!(groups.len(), 8);
    let task = groups.iter().find(|row| row["mode"] == "task").unwrap();
    assert_eq!(task["model"], "carbon");
    assert!(task["effort"].is_null());
    assert_eq!(task["n"], 1);
    assert_eq!(task["median_tps"], 200.0);
    for (model, mode, effort, count, median) in [
        ("carbon", "chat", "unknown", 3, 30.0),
        ("carbon", "chat", "low", 1, 60.0),
        ("carbon", "chat", "medium", 1, 70.0),
        ("carbon", "chat", "high", 2, 90.0),
        ("neon", "chat", "unknown", 2, 40.0),
        ("4_hydrogen", "chat", "unknown", 1, 7.0),
        ("helium", "chat", "unknown", 1, 17.0),
    ] {
        let group = groups
            .iter()
            .find(|row| row["model"] == model && row["mode"] == mode && row["effort"] == effort)
            .unwrap();
        assert_eq!(group["n"], count);
        assert_eq!(group["median_tps"], median);
    }
    Ok(())
}

#[test]
fn negotiated_versions_keep_distinct_medians_and_do_not_recount_legacy_failures() -> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        let measured = json!({
            "provider":"gemini_web","model":"carbon","mode":"chat","observed_model":"4_carbon",
            "observed_effort":"high","prompt_version":2,"target_tokens":3500,"group_final":true,
            "sample_quality":"ok","outcome":"completed","steady_est_tps":40.0
        });
        for (index, (version, latest, success, rate)) in [
            (None, false, true, 40.0),
            (None, false, false, 99.0),
            (Some(TOKENIZER_V1), true, true, 50.0),
            (Some(TOKENIZER_V2), true, true, 70.0),
        ]
        .into_iter()
        .enumerate()
        {
            let source = json!({
                "sample_id":format!("smp_version_{index}"),"sample_kind":GEMINI_STREAM,
                "concurrent_tasks":0,"tokenizer_version":version
            });
            let mut record = measured.clone();
            record["steady_est_tps"] = json!(rate);
            if !success {
                record["outcome"] = json!("timeout");
                record["sample_quality"] = json!("failed");
            }
            if latest {
                record["identity_status"] = json!("verified");
                record["experience_valid"] = json!(true);
                record["baseline_eligible"] = json!(true);
            }
            insert(tx, &source, record, (index + 1) as u64)?;
        }
        Ok(())
    })?;
    let data = app.read(|tx| samples(tx, 10))?;
    let groups = data["summary"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
    let old = groups
        .iter()
        .find(|group| group["legacy_attempts"] == 2)
        .unwrap();
    assert_eq!(old["median_tps"], 40.0);
    assert_eq!(old["failed"], 1);
    assert_eq!(old["failure_denominator"], 0);
    assert_eq!(old["failed_attempts"], 0);
    assert_eq!(old["baseline_eligible"], false);
    for (version, rate) in [(TOKENIZER_V1, 50.0), (TOKENIZER_V2, 70.0)] {
        let current = groups
            .iter()
            .find(|group| {
                group["tokenizer_version"] == version && group["failure_denominator"] == 1
            })
            .unwrap();
        assert_eq!(current["median_tps"], rate);
        assert_eq!(current["baseline_median_tps"], rate);
        assert_eq!(current["baseline_n"], 1);
    }
    assert_eq!(data["records"][0]["tokenizer_version"], TOKENIZER_V2);
    assert_eq!(data["records"][0]["prompt_version"], 2);
    Ok(())
}

#[test]
fn dot_progress_preserves_byte_alias_and_counts_only_stable_idle_verified_for_baseline()
-> Result<()> {
    let (_temp, app) = crate::test_app()?;
    app.write(|tx| {
        for (name, status, changed, unknown, load, effort, rate, valid) in [
            ("idle", "verified", false, false, 0, Some("low"), 70.0, true),
            ("loaded", "verified", false, false, 1, Some("low"), 80.0, true),
            ("unknown_load", "verified", false, true, 0, Some("low"), 90.0, true),
            ("variable", "unconfirmed_receipt", true, false, 0, None, 100.0, true),
            ("conflict", "mismatch", false, false, 0, Some("ultra"), 1000.0, false),
        ] {
            insert(tx, &json!({
                "sample_id":format!("smp_{name}"),"sample_kind":"dot_progress_diff",
                "sample_prompt_version":3,"concurrent_tasks":load,"target_bytes":6000
            }), json!({
                "provider":"dot","model":"gpt-6.4-sol","outcome":"completed",
                "sample_quality":"ok","group_final":true,"verified_effort":effort,"effort":"low",
                "identity_status":status,"experience_valid":valid,"baseline_eligible":true,
                "load_changed":changed,"load_unknown":unknown,"marginal_tps":rate,
            }), 1)?;
        }
        Ok(())
    })?;
    let data = app.read(|tx| samples(tx, 10))?;
    for row in data["records"].as_array().unwrap() {
        assert_eq!(row["target_tokens"], 6000);
        assert_eq!(row["target_bytes"], 6000);
        assert_eq!(row["tokenizer_version"], TOKENIZER_V2);
    }
    let groups = data["summary"].as_array().unwrap();
    let idle = groups
        .iter()
        .find(|group| group["baseline_n"] == 1)
        .unwrap();
    assert_eq!(idle["baseline_median_tps"], 70.0);
    assert_eq!(
        groups
            .iter()
            .filter(|group| group["baseline_eligible"] == true)
            .count(),
        1
    );
    let changed = groups
        .iter()
        .find(|group| group["load_status"] == "changed")
        .unwrap();
    assert_eq!(changed["median_tps"], 100.0);
    assert_eq!(changed["identity_status"], "unconfirmed_receipt");
    assert_eq!(changed["effort"], "unknown");
    let unknown = groups
        .iter()
        .find(|group| group["load_status"] == "unknown")
        .unwrap();
    assert_eq!(unknown["median_tps"], 90.0);
    let conflict = groups
        .iter()
        .find(|group| group["identity_status"] == "mismatch")
        .unwrap();
    assert!(conflict["median_tps"].is_null());
    assert_eq!(conflict["failed_attempts"], 1);
    Ok(())
}
