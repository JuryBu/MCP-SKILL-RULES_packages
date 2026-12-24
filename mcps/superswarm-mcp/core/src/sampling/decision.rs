use crate::Tx;
use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum IdentityStatus {
    Verified,
    UnconfirmedReceipt,
    Mismatch,
}

fn identity(record: &Value) -> IdentityStatus {
    if record["provider"] == "dot" {
        if record["runtime_mismatch"] == true || record["sample_quality"] == "runtime_mismatch" {
            return IdentityStatus::Mismatch;
        }
        if record["runtime_verified"] == true && record["model_reported"] == true {
            return IdentityStatus::Verified;
        }
        return IdentityStatus::UnconfirmedReceipt;
    }
    let model_matches = record["model"]
        .as_str()
        .zip(record["observed_model"].as_str())
        .map(|(expected, observed)| super::gemini_models_match(expected, observed));
    if record["mode"] == "task" {
        return match model_matches {
            Some(false) => IdentityStatus::Mismatch,
            _ if !record["requested_effort"].is_null() || !record["observed_effort"].is_null() => {
                IdentityStatus::Mismatch
            }
            Some(true) => IdentityStatus::Verified,
            None => IdentityStatus::UnconfirmedReceipt,
        };
    }
    let effort = record["observed_effort"].as_str();
    if model_matches == Some(false)
        || record["requested_effort"]
            .as_str()
            .zip(effort)
            .is_some_and(|(expected, observed)| expected != observed)
    {
        IdentityStatus::Mismatch
    } else if model_matches == Some(true) && effort.is_some_and(crate::gemini::effort) {
        IdentityStatus::Verified
    } else {
        IdentityStatus::UnconfirmedReceipt
    }
}

fn classify(source: &Value, record: &mut Value) {
    let dot = record["provider"] == "dot";
    let status = identity(record);
    let rate = if dot {
        "marginal_tps"
    } else {
        "steady_est_tps"
    };
    let valid = record["group_final"] == true
        && record["released"] == true
        && record["outcome"] == "completed"
        && record["sample_quality"] == "ok"
        && record["terminal_reason"] == "ok"
        && status != IdentityStatus::Mismatch
        && record[rate]
            .as_f64()
            .is_some_and(|speed| speed.is_finite() && speed > 0.0);
    if !source["concurrent_tasks"].is_u64() {
        record["load_unknown"] = json!(true);
    }
    let idle = source["concurrent_tasks"] == 0
        && (source["sample_kind"] != "dot_result_long" || source["first_concurrent_tasks"] == 0)
        && record["load_unknown"] != true
        && record["load_changed"] != true;
    record["identity_status"] = json!(status);
    if status == IdentityStatus::Verified {
        record["identity_source"] = json!(if dot { "worker_report" } else { "runner_dom" });
    }
    record["experience_valid"] = json!(valid);
    record["baseline_eligible"] = json!(valid && idle && status == IdentityStatus::Verified);
}

pub(super) fn verified_capture(record: &Value) -> bool {
    record["dispatch_stage"] == "stopped_settled"
        && record["stop_check_state"] == "stopped_confirmed"
        && record["page_closed_confirmed"] == true
        && record["nonce_matched"] == true
        && record["short_answer_class"] == "none"
        && record["text_regressed"] == false
        && matches!(
            record["finish_basis"].as_str(),
            Some("toolbar" | "stop_and_stable" | "network_and_stable")
        )
}

fn gemini_retry(record: &Value) -> bool {
    let stage = record["dispatch_stage"].as_str();
    let reason = record["skip_or_error_reason"].as_str();
    let kind = record["short_answer_class"].as_str();
    if record["page_closed_confirmed"] != true
        || !matches!(kind, Some("none" | "platform_transient_error"))
        || !matches!(reason, None | Some("timeout" | "network_error"))
        || matches!(
            record["sample_quality"].as_str(),
            Some("low_entropy" | "truncated" | "model_mismatch" | "skipped")
        )
    {
        return false;
    }
    if stage == Some("before_send") {
        return matches!(
            record["stop_check_state"].as_str(),
            None | Some("stopped_confirmed")
        ) && matches!(reason, Some("network_error" | "timeout"))
            && matches!(record["outcome"].as_str(), Some("timeout" | "failed"));
    }
    if record["stop_check_state"] != "stopped_confirmed"
        || !matches!(
            stage,
            Some("stopped_settled" | "sent_no_response_dom" | "sent_no_answer_text")
        )
        || !record["observed_model"]
            .as_str()
            .zip(record["model"].as_str())
            .is_some_and(|(observed, model)| super::gemini_models_match(model, observed))
        || (record["requested_effort"].is_string()
            && record["requested_effort"] != record["observed_effort"])
    {
        return false;
    }
    match record["outcome"].as_str() {
        Some("timeout" | "failed") => {
            kind == Some("platform_transient_error")
                || (matches!(stage, Some("sent_no_response_dom" | "sent_no_answer_text"))
                    && matches!(reason, Some("timeout" | "network_error")))
        }
        Some("completed") => {
            verified_capture(record)
                && reason.is_none()
                && (record["tokenizer_version"] == "tok_est_v2"
                    || record["dup_ngram_ratio"]
                        .as_f64()
                        .is_some_and(|ratio| ratio <= 0.25))
                && matches!(
                    record["terminal_reason"].as_str(),
                    Some("short_output" | "bursty")
                )
        }
        _ => false,
    }
}

fn terminal_reason(record: &Value) -> &str {
    if record["pair_pending"] == true {
        return "pair_pending";
    }
    let reason = record["skip_or_error_reason"].as_str();
    if let Some(hard @ ("rate_limited" | "auth_required")) = reason {
        return hard;
    }
    if let Some(
        class @ ("rate_limited"
        | "auth_required"
        | "policy_refusal"
        | "platform_transient_error"
        | "unclassified_short"),
    ) = record["short_answer_class"].as_str()
    {
        return class;
    }
    if record["page_closed_confirmed"] == false {
        return "page_close_unconfirmed";
    }
    if record["dispatch_stage"] == "send_uncertain" {
        return "send_unconfirmed";
    }
    if let Some(reason) = reason {
        return reason;
    }
    match record["sample_quality"].as_str() {
        Some("ok") if legacy_dot(record) && record["load_changed"] == true => "load_changed",
        Some("ok") if legacy_dot(record) && record["load_unknown"] == true => "load_unknown",
        Some(quality) => quality,
        None => "failed",
    }
}

fn legacy_dot(record: &Value) -> bool {
    record["provider"] == "dot" && record["prompt_version"].as_u64().unwrap_or(1) < 3
}

fn unknown_short(record: &Value) -> bool {
    record["outcome"] == "completed"
        && record["sample_quality"] == "short_output"
        && record["short_answer_class"] == "unclassified_short"
        && record["nonce_matched"] == false
        && matches!(record["answer_chars"].as_u64(), Some(1..=160))
}

fn gemini_unknown_short_retry(source: &Value, record: &Value) -> bool {
    super::is_sample(source)
        && source["provider"] == "gemini_web"
        && source["sample_kind"] == "gemini_cdp_stream"
        && source["mode"] == "task"
        && ((source["prompt_profile"] == "high_entropy_zh_en_v1" && record["prompt_version"] == 2)
            || (source["prompt_profile"] == "natural_prose_zh_v1" && record["prompt_version"] == 3))
        && source["target_tokens"]
            .as_u64()
            .is_some_and(|target| target >= 1500)
        && source["short_turn_verify_supported"] == true
        && source["dispatched_at"].is_u64()
        && record["terminal_reason"] == "unclassified_short"
        && record["skip_or_error_reason"].is_null()
        && record["short_turn_verified"] == true
        && record["text_regressed"] == false
        && record["dispatch_stage"] == "stopped_settled"
        && record["stop_check_state"] == "stopped_confirmed"
        && record["page_closed_confirmed"] == true
        && matches!(
            record["finish_basis"].as_str(),
            Some("toolbar" | "stop_and_stable" | "network_and_stable")
        )
        && record["identity_status"] == "verified"
}

pub(super) fn conclude(tx: &mut Tx<'_>, source: &Value, record: &mut Value, at: u64) -> Result<()> {
    let dot = record["provider"] == "dot";
    let terminal = record["pair_pending"] != true;
    let released = terminal
        && if dot {
            !crate::active(source)
        } else {
            !source["dispatched_at"].is_u64() || record["page_closed_confirmed"] == true
        };
    record["group_final"] = json!(terminal);
    record["released"] = json!(released);
    record["terminal_reason"] = json!(terminal_reason(record));
    if !legacy_dot(record) {
        classify(source, record);
    }
    if terminal && !legacy_dot(record) {
        super::rotation::observe_outcome(tx, source, record, at)?;
    }
    if source["retry_of_group_id"].is_string() {
        record["retry_of_group_id"] = source["retry_of_group_id"].clone();
    }
    record["retry_eligible"] = json!(false);
    if record["provider"] != "gemini_web"
        || !terminal
        || source["mode"] != "task"
        || record["mode"] != "task"
        || !source["requested_effort"].is_null()
    {
        return Ok(());
    }
    if record["experience_valid"] == true {
        return super::retry::reset(tx);
    }
    if !record["retry_of_group_id"].is_null() {
        return Ok(());
    }
    let short = unknown_short(record);
    if short && super::retry::record_short(tx)? {
        record["retry_suppressed_reason"] = json!("consecutive_unclassified_short");
        return Ok(());
    }
    let retryable = if short {
        gemini_unknown_short_retry(source, record)
    } else {
        gemini_retry(record)
    };
    if released && record["identity_status"] != "mismatch" && retryable {
        record["retry_eligible"] = json!(super::retry::issue(tx, source, record, at, short)?);
    }
    Ok(())
}

#[test]
fn before_send_must_not_retry_while_generating_or_when_stop_check_timed_out() {
    let mut report = json!({
        "page_closed_confirmed":true,"dispatch_stage":"before_send",
        "outcome":"failed","sample_quality":"failed","skip_or_error_reason":"network_error",
        "short_answer_class":"none"
    });
    assert!(gemini_retry(&report));
    for state in ["still_generating", "probe_timeout_unknown"] {
        report["stop_check_state"] = json!(state);
        assert!(!gemini_retry(&report));
    }
    report["stop_check_state"] = json!("stopped_confirmed");
    assert!(gemini_retry(&report));
}
