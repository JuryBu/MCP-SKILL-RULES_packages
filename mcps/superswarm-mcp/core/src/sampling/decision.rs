use crate::{Tx, phase, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

const RETRIES: &str = "speed:retryable";
const RETRY_WINDOW_MS: u64 = 15 * 60_000;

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
                && record["dup_ngram_ratio"]
                    .as_f64()
                    .is_some_and(|ratio| ratio <= 0.25)
                && matches!(
                    record["terminal_reason"].as_str(),
                    Some("short_output" | "bursty" | "load_changed")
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
        Some("ok") if record["load_changed"] == true => "load_changed",
        Some("ok") if record["load_unknown"] == true => "load_unknown",
        Some(quality) => quality,
        None => "failed",
    }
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
    if source["retry_of_group_id"].is_string() {
        record["retry_of_group_id"] = source["retry_of_group_id"].clone();
    }
    let eligible = released
        && record["retry_of_group_id"].is_null()
        && if dot {
            phase(source) == "completed"
                && record["runtime_verified"] == true
                && record["model_reported"] == true
                && record["load_changed"] == true
                && record["sample_quality"] == "ok"
        } else {
            gemini_retry(record)
        };
    record["retry_eligible"] = json!(eligible);
    if eligible {
        let group = text(source, "sample_group_id")?;
        let mut tickets = tx.get(RETRIES)?.unwrap_or_else(|| json!({}));
        if let Some(entries) = tickets.as_object_mut() {
            entries.retain(|_, item| item["expires_at"].as_u64().is_some_and(|end| end > at));
        }
        let length = record["long"]["target_tokens"]
            .as_u64()
            .or_else(|| record["target_tokens"].as_u64());
        let effort = if dot {
            &record["effort"]
        } else {
            &record["requested_effort"]
        };
        tickets[group] = json!({
            "provider": record["provider"], "model":record["model"], "effort":effort,
            "kind":source["sample_kind"], "target":length, "order":record["sample_order"],
            "expires_at":at.saturating_add(RETRY_WINDOW_MS)
        });
        tx.put(RETRIES, &tickets)?;
    }
    Ok(())
}

pub(super) fn consume(
    tx: &mut Tx<'_>,
    parent: &str,
    sample: &Value,
    at: u64,
) -> Result<Option<&'static str>> {
    let mut tickets = tx.get(RETRIES)?.unwrap_or_else(|| json!({}));
    let ticket = tickets
        .as_object_mut()
        .and_then(|entries| entries.remove(parent));
    let Some(ticket) = ticket else {
        anyhow::bail!("SAMPLE_RETRY_NOT_ALLOWED");
    };
    let order = match ticket["order"].as_str() {
        Some("SL") => Some("SL"),
        Some("LS") => Some("LS"),
        _ => None,
    };
    let dot = sample["provider"] == "dot";
    let (model, effort) = if dot {
        (&sample["model"], &sample["effort"])
    } else {
        (&sample["requested_model"], &sample["requested_effort"])
    };
    ensure!(
        ticket["expires_at"].as_u64().is_some_and(|end| at < end)
            && ticket["provider"] == sample["provider"]
            && ticket["kind"] == sample["sample_kind"]
            && &ticket["model"] == model
            && &ticket["effort"] == effort
            && ticket["target"] == sample["target_tokens"]
            && (!dot || order.is_some()),
        "SAMPLE_RETRY_NOT_ALLOWED"
    );
    tx.put(RETRIES, &tickets)?;
    Ok(order)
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
