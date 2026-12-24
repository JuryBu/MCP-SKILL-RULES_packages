use super::super::records::{
    AttemptCounts, GEMINI_STREAM, Load, actual_model, baseline_rate, characters_per_second,
    current, identity_status, public_model, requested_effort, sample_effort, sample_kind,
    sample_mode, terminal_group, timestamp, tokenizer, valid_rate, visit_history,
};
use super::sample;
use crate::Tx;
use anyhow::Result;
use serde::Serialize;
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize)]
pub(super) struct Attempt {
    model: String,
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
    latest: Observation,
    last_valid: Option<Observation>,
    #[serde(flatten)]
    counts: AttemptCounts,
    current_invalid_streak: usize,
    #[serde(skip)]
    current_valid_seen: bool,
    #[serde(skip)]
    has_current: bool,
}

#[derive(Clone, Serialize)]
struct Observation {
    at: u64,
    quality: &'static str,
    terminal_reason: &'static str,
    sample_kind: &'static str,
    tokenizer_version: &'static str,
    prompt_version: Option<u64>,
    identity_status: Option<&'static str>,
    actual_model: Option<String>,
    actual_effort: Option<&'static str>,
    requested_effort: Option<&'static str>,
    concurrent_tasks: Option<u64>,
    first_concurrent_tasks: Option<u64>,
    end_concurrent_tasks: Option<u64>,
    load_changed: bool,
    load_unknown: bool,
    load_status: &'static str,
    attempt_role: Option<&'static str>,
    experience_valid: Option<bool>,
    baseline_eligible: bool,
    tps: Option<f64>,
    cps: Option<f64>,
}

impl Attempt {
    fn observe(&mut self, record: &Value, observed: Observation) {
        self.total += 1;
        self.counts.record(record, observed.tps);
        if current(record) {
            self.has_current = true;
            if observed.tps.is_some() {
                self.current_valid_seen = true;
            } else if !self.current_valid_seen {
                self.current_invalid_streak += 1;
            }
        }
        if let Some(rate) = observed.tps {
            self.n += 1;
            if self.last_valid_at.is_none() {
                self.last_valid_at = Some(observed.at);
                self.last_valid_tps = Some(rate);
                self.last_valid_concurrent_tasks = observed.concurrent_tasks;
                self.last_valid_effort = observed.actual_effort;
                self.last_valid = Some(observed);
            }
        } else if self.last_valid_at.is_none() {
            self.invalid_streak += 1;
        }
    }
}

impl Observation {
    fn read(record: &Value, at: u64, sample_kind: &'static str) -> Self {
        let load = Load::observed(record);
        let rate = valid_rate(record, load);
        let effort = sample_effort(record);
        let quality = sample::quality(&record["sample_quality"]).unwrap_or("unknown");
        Self {
            at,
            quality,
            terminal_reason: reason(record, load, quality, rate.is_some()),
            sample_kind,
            tokenizer_version: tokenizer(&record["tokenizer_version"]),
            prompt_version: record["prompt_version"].as_u64(),
            identity_status: identity_status(record),
            actual_model: actual_model(record),
            actual_effort: (effort != "unknown").then_some(effort),
            requested_effort: requested_effort(record),
            concurrent_tasks: load.concurrent_tasks,
            first_concurrent_tasks: record["first_concurrent_tasks"].as_u64(),
            end_concurrent_tasks: record["end_concurrent_tasks"].as_u64(),
            load_changed: load.changed(),
            load_unknown: load.unknown,
            load_status: load.status(),
            attempt_role: if record["retry_of_group_id"].is_string() {
                Some("retry")
            } else if current(record) {
                Some("first")
            } else {
                None
            },
            experience_valid: record["experience_valid"].as_bool(),
            baseline_eligible: baseline_rate(record, load).is_some(),
            tps: rate,
            cps: rate.and_then(|_| characters_per_second(record)),
        }
    }
}

fn reason(record: &Value, load: Load, quality: &'static str, valid: bool) -> &'static str {
    if current(record) && valid {
        return "ok";
    }
    if identity_status(record) == Some("mismatch") {
        return if quality == "model_mismatch" {
            "model_mismatch"
        } else {
            "runtime_mismatch"
        };
    }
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
        "load_changed",
        "load_unknown",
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
    if load.unknown {
        return "load_unknown";
    }
    if !matches!(record["prompt_version"].as_u64(), Some(2 | 3))
        || ((record["provider"] != "gemini_web" || sample_mode(record) != "task")
            && sample_effort(record) == "unknown")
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
        let (index, provider, sample_kind) =
            match (record["provider"].as_str(), sample_kind(record)) {
                (Some("dot"), Some(kind @ ("dot_progress_diff" | "dot_result_long"))) => {
                    (0, "dot", kind)
                }
                (Some("gemini_web"), Some(GEMINI_STREAM)) => (1, "gemini_web", GEMINI_STREAM),
                _ => return,
            };
        let (Some(group), Some(model), Some(at)) = (
            terminal_group(record),
            record["model"]
                .as_str()
                .and_then(|model| public_model(provider, model)),
            timestamp(&record["completed_at"]),
        ) else {
            return;
        };
        if !seen.insert((index, group.to_owned())) {
            return;
        }
        let mode = sample_mode(record);
        let observed = Observation::read(record, at, sample_kind);
        providers[index]
            .entry((model.clone(), mode, sample_kind))
            .or_insert_with(|| Attempt {
                model,
                mode,
                sample_kind,
                latest_at: at,
                latest_quality: observed.quality,
                terminal_reason: observed.terminal_reason,
                invalid_streak: 0,
                n: 0,
                total: 0,
                last_valid_at: None,
                last_valid_tps: None,
                last_valid_concurrent_tasks: None,
                last_valid_effort: None,
                latest: observed.clone(),
                last_valid: None,
                counts: AttemptCounts::default(),
                current_invalid_streak: 0,
                current_valid_seen: false,
                has_current: false,
            })
            .observe(record, observed);
    })?;
    Ok(providers.map(|groups| {
        let mut rows = groups.into_values().collect::<Vec<_>>();
        for row in &mut rows {
            if row.has_current {
                row.invalid_streak = row.current_invalid_streak;
            }
        }
        rows.sort_by_key(|row| Reverse(row.latest_at));
        rows
    }))
}
