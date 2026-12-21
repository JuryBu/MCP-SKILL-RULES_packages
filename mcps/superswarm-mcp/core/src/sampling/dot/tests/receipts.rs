use super::*;

#[test]
fn v2_direct_identity_requires_both_measured_receipts_not_missing_or_ready() {
    let mut task = with_v2(runtime_probe("dot_progress_diff", "single"));
    let receipt = json!({
        "model":"GPT-6.2 Astra", "effort":"Ultra", "subagent_count":0,
        "verification_source":"platform_receipt"
    });
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":receipt}),
        false,
    );
    observe_runtime(
        &mut task,
        &json!({"percent":35,"verified_runtime":receipt}),
        false,
    );
    observe_runtime(
        &mut task,
        &json!({"percent":85,"verified_runtime":{
            "model":"gpt-6.2-astra","effort":"ultra","subagent_count":0
        }}),
        false,
    );
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], Value::Null);
    assert_eq!(
        task["sample_runtime_evidence"]["progress_85"]["verification_field_sources"]["model"],
        "worker_report"
    );
    observe_runtime(
        &mut task,
        &json!({"percent":85,"verified_runtime":receipt}),
        false,
    );
    observe_runtime(&mut task, &json!({"result":DONE}), true);
    assert_eq!(task["sample_runtime_verified"], true);
    assert_eq!(task["sample_runtime_mismatch"], false);
    for stage in ["progress_35", "progress_85"] {
        assert_eq!(
            task["sample_runtime_evidence"][stage]["verification_field_sources"]["effort"],
            "platform_receipt"
        );
    }
}

#[test]
fn v2_omitted_effort_uses_consistent_legal_receipts_not_the_default() {
    let mut task = with_v2(runtime_probe("dot_progress_diff", "single"));
    task["requested_runtime"]["requested_effort"] = Value::Null;
    task["requested_runtime"]["effort"] = json!("max");
    task["effort"] = json!("max");
    let reported = |effort: &str| {
        json!({
            "model":"gpt-6.2-astra","effort":effort,"subagent_count":0,
            "verification_source":"platform_receipt"
        })
    };
    for percent in [35, 85] {
        observe_runtime(
            &mut task,
            &json!({"percent":percent,"verified_runtime":reported("ultra")}),
            false,
        );
    }
    assert_eq!(task["sample_runtime_verified"], true);
    assert_eq!(task["sample_verified_effort"], "ultra");
    assert_eq!(
        task["sample_runtime_evidence"]["progress_85"]["matched_fields"],
        json!(["model", "subagent_count"])
    );

    let mut explicit = task.clone();
    explicit["requested_effort"] = json!("max");
    observe_runtime(
        &mut explicit,
        &json!({"percent":85,"verified_runtime":reported("ultra")}),
        false,
    );
    assert_eq!(explicit["sample_runtime_mismatch"], true);
    assert_eq!(explicit["sample_runtime_verified"], false);

    observe_runtime(
        &mut task,
        &json!({"percent":85,"verified_runtime":reported("max")}),
        false,
    );
    observe_runtime(
        &mut task,
        &json!({"percent":85,"verified_runtime":reported("ultra")}),
        false,
    );
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_runtime_mismatch"], true);
}

#[test]
fn v2_parent_ready_neither_proves_nor_contradicts_the_child_identity() {
    let mut task = with_v2(runtime_probe("dot_result_long", "short"));
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":{"model":"gpt-6.2-sol","effort":"low"}}),
        false,
    );
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_runtime_mismatch"], false);
    assert!(task["sample_fault"].is_null());
    observe_runtime(
        &mut task,
        &json!({"verified_runtime":{"model":"gpt-6.2-astra","effort":"ultra","subagent_count":1,"verification_source":"platform_receipt"}}),
        true,
    );
    assert_eq!(task["sample_runtime_verified"], true);
    assert_eq!(task["sample_runtime_mismatch"], false);
    assert!(task["sample_fault"].is_null());
}

#[test]
fn v2_long_path_and_explicit_conflicts_are_not_missing_receipts() {
    let mut task = with_v2(runtime_probe("dot_result_long", "short"));
    let receipt = json!({
        "model":"gpt-6.2-astra","effort":"ultra","verification_source":"platform_receipt"
    });
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":receipt}),
        false,
    );
    observe_runtime(&mut task, &json!({"result":"text"}), true);
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_model_reported"], false);
    assert_eq!(task["sample_runtime_mismatch"], false);
    assert!(task["sample_fault"].is_null());

    let mut no_request = task.clone();
    no_request["requested_runtime"]["requested_effort"] = Value::Null;
    observe_runtime(&mut no_request, &json!({"verified_runtime":receipt}), true);
    assert_eq!(no_request["sample_verified_effort"], "ultra");
    assert_eq!(no_request["sample_runtime_verified"], true);
    assert_eq!(no_request["sample_runtime_mismatch"], false);

    let mut bad_path = task.clone();
    bad_path["sample_fault"] = json!("unexpected_heartbeat");
    observe_runtime(
        &mut bad_path,
        &json!({"verified_runtime":{"model":"gpt-6.2-astra","subagent_count":"0"}}),
        true,
    );
    assert_eq!(bad_path["sample_fault"], "unexpected_heartbeat");
    assert_eq!(bad_path["sample_runtime_mismatch"], true);
    observe_runtime(&mut bad_path, &json!({"verified_runtime":receipt}), true);
    assert_eq!(bad_path["sample_runtime_verified"], false);
    assert_eq!(
        bad_path["sample_runtime_evidence"]["terminal"]["conflict_fields"],
        json!(["subagent_count"])
    );

    observe_runtime(&mut task, &json!({"verified_runtime":receipt}), true);
    assert_eq!(task["sample_runtime_verified"], true);
    observe_runtime(
        &mut task,
        &json!({"verified_runtime":{"model":"gpt-6.2-sol","effort":"ultra"}}),
        true,
    );
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], "runtime_mismatch");
}
