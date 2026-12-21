use crate::{Tx, text};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};

const RETRIES: &str = "speed:retryable";
const RETRY_WINDOW_MS: u64 = 15 * 60_000;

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
    if source["retry_of_group_id"].is_string() {
        record["retry_of_group_id"] = source["retry_of_group_id"].clone();
    }
    let eligible = !dot
        && released
        && record["retry_of_group_id"].is_null()
        && record["identity_status"] != "mismatch"
        && gemini_retry(record);
    record["retry_eligible"] = json!(eligible);
    if eligible {
        let group = text(source, "sample_group_id")?;
        let mut tickets = tx.get(RETRIES)?.unwrap_or_else(|| json!({}));
        if let Some(entries) = tickets.as_object_mut() {
            entries.retain(|_, item| item["expires_at"].as_u64().is_some_and(|end| end > at));
        }
        tickets[group] = json!({
            "provider": record["provider"], "model":record["model"], "effort":record["requested_effort"],
            "kind":source["sample_kind"], "target":record["target_tokens"],
            "max_duration_sec":source["max_duration_sec"],
            "expires_at":at.saturating_add(RETRY_WINDOW_MS)
        });
        tx.put(RETRIES, &tickets)?;
    }
    Ok(())
}

pub(super) fn consume(tx: &mut Tx<'_>, parent: &str, sample: &Value, at: u64) -> Result<()> {
    let mut tickets = tx.get(RETRIES)?.unwrap_or_else(|| json!({}));
    let ticket = tickets
        .as_object_mut()
        .and_then(|entries| entries.remove(parent));
    let Some(ticket) = ticket else {
        anyhow::bail!("SAMPLE_RETRY_NOT_ALLOWED");
    };
    ensure!(
        ticket["expires_at"].as_u64().is_some_and(|end| at < end)
            && sample["provider"] == "gemini_web"
            && ticket["provider"] == sample["provider"]
            && ticket["kind"] == sample["sample_kind"]
            && ticket["model"] == sample["requested_model"]
            && ticket["effort"] == sample["requested_effort"]
            && ticket["target"] == sample["target_tokens"]
            && ticket["max_duration_sec"].as_u64().unwrap_or(180)
                == sample["max_duration_sec"].as_u64().unwrap_or(180),
        "SAMPLE_RETRY_NOT_ALLOWED"
    );
    tx.put(RETRIES, &tickets)?;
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
