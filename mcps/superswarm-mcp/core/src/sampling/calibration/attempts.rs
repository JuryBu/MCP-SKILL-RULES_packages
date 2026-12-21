use super::super::records::{
    GEMINI_STREAM, Load, sample_effort, sample_mode, terminal_group, timestamp, valid_rate,
    visit_history,
};
use super::sample;
use crate::{Tx, gemini};
use anyhow::Result;
use serde::Serialize;
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize)]
pub(super) struct Attempt {
    model: &'static str,
    mode: &'static str,
    sample_kind: &'static str,
    latest_at: u64,
    latest_quality: &'static str,
    terminal_reason: &'static str,
    invalid_streak: usize,
    n: usize,
    total: usize,
    last_valid_at: Option<u64>,
    last_valid_tps: Option<f64>,
    last_valid_concurrent_tasks: Option<u64>,
    last_valid_effort: Option<&'static str>,
}

impl Attempt {
    fn observe(&mut self, at: u64, rate: Option<f64>, load: Load, effort: &'static str) {
        self.total += 1;
        if let Some(rate) = rate {
            self.n += 1;
            if self.last_valid_at.is_none() {
                self.last_valid_at = Some(at);
                self.last_valid_tps = Some(rate);
                self.last_valid_concurrent_tasks = load.concurrent_tasks;
                self.last_valid_effort = (effort != "unknown").then_some(effort);
            }
        } else if self.last_valid_at.is_none() {
            self.invalid_streak += 1;
        }
    }
}

fn reason(record: &Value, load: Load, quality: &'static str, valid: bool) -> &'static str {
    let stated = &record["terminal_reason"];
    let errors = [
        stated,
        &record["skip_or_error_reason"],
        &record["short_answer_class"],
        &record["outcome"],
        &record["sample_quality"],
    ];
    if let Some(reason) = [
        "policy_refusal",
        "auth_required",
        "rate_limited",
        "platform_transient_error",
        "timeout",
        "probe_expired",
        "dispatch_expired",
        "report_timeout",
        "runner_restarted",
        "network_error",
        "dom_error",
        "ram_below_threshold",
        "queue_not_empty",
        "slot_busy",
        "slot_not_ready",
        "page_close_unconfirmed",
        "send_unconfirmed",
        "unclassified_short",
        "delta_ms_too_small",
        "expired",
        "cancelled",
    ]
    .into_iter()
    .find(|reason| errors.iter().any(|error| *error == *reason))
    {
        return reason;
    }
    if let Some(reason) = sample::quality(stated).filter(|reason| *reason != "ok") {
        return reason;
    }
    if record["outcome"] != "completed" && quality == "ok" {
        return "failed";
    }
    if quality != "ok" {
        return quality;
    }
    if load.changed() {
        return "load_changed";
    }
    if valid {
        return "ok";
    }
    if load.concurrent_tasks.is_none() {
        return "load_unknown";
    }
    if record["prompt_version"] != 2
        || sample_effort(record) == "unknown"
        || (record["provider"] == "dot" && record["runtime_verified"] != true)
    {
        return "runtime_unverified";
    }
    "sample_quality"
}

pub(super) fn collect(tx: &Tx<'_>) -> Result<[Vec<Attempt>; 2]> {
    let mut providers = [BTreeMap::new(), BTreeMap::new()];
    let mut seen = HashSet::new();
    visit_history(tx, |record| {
        let (index, model, sample_kind) = match (
            record["provider"].as_str(),
            record["model"].as_str(),
            record["sample_kind"].as_str(),
        ) {
            (Some("dot"), Some(model), Some("dot_progress_diff")) => {
                (0, sample::dot_model(model), "dot_progress_diff")
            }
            (Some("dot"), Some(model), Some("dot_result_long")) => {
                (0, sample::dot_model(model), "dot_result_long")
            }
            (Some("gemini_web"), Some(model), Some(GEMINI_STREAM)) => {
                (1, gemini::historical(model), GEMINI_STREAM)
            }
            _ => return,
        };
        let (Some(group), Some(model), Some(at)) = (
            terminal_group(record),
            model,
            timestamp(&record["completed_at"]),
        ) else {
            return;
        };
        if !seen.insert(group.to_owned()) {
            return;
        }
        let mode = sample_mode(record);
        let load = Load::observed(record);
        let rate = valid_rate(record, load);
        let effort = sample_effort(record);
        providers[index]
            .entry((model, mode, sample_kind))
            .or_insert_with(|| {
                let quality = sample::quality(&record["sample_quality"]).unwrap_or("unknown");
                Attempt {
                    model,
                    mode,
                    sample_kind,
                    latest_at: at,
                    latest_quality: quality,
                    terminal_reason: reason(record, load, quality, rate.is_some()),
                    invalid_streak: 0,
                    n: 0,
                    total: 0,
                    last_valid_at: None,
                    last_valid_tps: None,
                    last_valid_concurrent_tasks: None,
                    last_valid_effort: None,
                }
            })
            .observe(at, rate, load, effort);
    })?;
    Ok(providers.map(|groups| {
        let mut rows = groups.into_values().collect::<Vec<_>>();
        rows.sort_by_key(|row| Reverse(row.latest_at));
        rows
    }))
}
