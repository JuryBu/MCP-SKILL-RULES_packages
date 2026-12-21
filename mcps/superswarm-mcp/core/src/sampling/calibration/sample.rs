use super::super::records::{Load, dot_effort, timestamp};
use serde::Serialize;
use serde_json::Value;

const DOT_MODELS: &[&str] = &[
    "GPT-6.3 Astra",
    "GPT-6.3 SOL",
    "gpt-5.5-luna",
    "gpt-5.6-luna",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
];
const QUALITY: &[&str] = &[
    "ok",
    "bursty",
    "render_lagged",
    "short_output",
    "truncated",
    "low_entropy",
    "dom_throttled",
    "failed",
    "skipped",
    "incomplete",
    "missing_ready",
    "invalid_ready",
    "missing_sample",
    "out_of_order",
    "duplicate_step",
    "missing_tail_marker",
    "missing_clock",
    "non_text_result",
    "unexpected_result",
    "contaminated",
    "invalid_pair",
    "non_positive_delta_tokens",
    "non_positive_delta_ms",
    "nonpositive_delta_ms",
    "delta_ms_too_small",
    "runtime_mismatch",
    "model_mismatch",
    "model_unverified",
    "capture_unverified",
    "runtime_unverified",
    "unexpected_heartbeat",
    "workspace_attempt",
    "slot_changed",
    "rate_limited",
    "expired",
    "cancelled",
    "timeout",
    "auth_required",
    "policy_refusal",
    "platform_transient_error",
    "unclassified_short",
    "page_close_unconfirmed",
    "send_unconfirmed",
    "unknown",
];
const GROUP_QUALITY: &[&str] = &["ok", "interval_crosses_zero", "no_valid_sample"];

#[derive(Serialize)]
pub(super) struct Group {
    sample_kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    concurrent_tasks: Option<u64>,
    n: u64,
    total: u64,
    rejected: u64,
    pub(super) median_tps: Option<f64>,
    pub(super) calibration_eligible: bool,
    effort: Option<&'static str>,
    prompt_version: Option<u64>,
    target_tokens: Option<u64>,
    latest_quality: Option<&'static str>,
    quality_flag: Option<&'static str>,
    latest_at: u64,
    last_observed_at: Option<u64>,
    last_valid_at: Option<u64>,
}

pub(super) struct Selection {
    pub(super) model: Option<&'static str>,
    pub(super) group: Option<Group>,
    pub(super) loaded_group: Option<Group>,
    pub(super) load_changed: bool,
}

impl Group {
    fn priority(&self) -> (bool, bool, u64, bool) {
        (
            self.calibration_eligible,
            self.median_tps.is_some(),
            self.last_valid_at
                .or(self.last_observed_at)
                .unwrap_or(self.latest_at),
            self.sample_kind == "dot_result_long",
        )
    }
}

fn key(model: &str) -> String {
    model
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .map(|byte| char::from(byte.to_ascii_lowercase()))
        .collect()
}

pub(super) fn dot_model(model: &str) -> Option<&'static str> {
    if !model.is_ascii() || model.len() > 80 {
        return None;
    }
    let normalized = key(model);
    DOT_MODELS
        .iter()
        .copied()
        .find(|known| key(known) == normalized)
}

fn configured_dot_model(config: &Value) -> Option<&'static str> {
    let requested = config["dot_defaults"]["model"].as_str()?;
    let normalized = key(requested);
    let aliases = config["model_aliases"]["dot"].as_object();
    let actual = aliases.and_then(|aliases| {
        aliases.iter().find_map(|(alias, value)| {
            (key(alias) == normalized)
                .then_some(value.as_str())
                .flatten()
        })
    });
    dot_model(actual.unwrap_or(requested))
}

pub(super) fn quality(value: &Value) -> Option<&'static str> {
    QUALITY.iter().copied().find(|quality| value == *quality)
}

fn read_group(row: &Value, expected_effort: Option<&str>) -> Option<Group> {
    let load = Load::observed(row);
    if load.changed() || row["quality_flag"] == "load_changed" {
        return None;
    }
    let sample_kind = match row["sample_kind"].as_str() {
        Some("dot_progress_diff") => "dot_progress_diff",
        Some("dot_result_long") => "dot_result_long",
        _ => return None,
    };
    let n = row["n"].as_u64()?;
    let total = row["total"].as_u64()?;
    let rejected = row["rejected"].as_u64()?;
    let latest_at = timestamp(&row["latest_at"])?;
    if n.checked_add(rejected)? > total {
        return None;
    }
    let quality_flag = GROUP_QUALITY
        .iter()
        .copied()
        .find(|quality| row["quality_flag"] == *quality);
    let median_tps = row["median_tps"].as_f64().filter(|value| {
        n != 0
            && super::positive(*value)
            && !matches!(
                quality_flag,
                Some("interval_crosses_zero" | "no_valid_sample")
            )
            && row["interval_crosses_zero"] != true
    });
    let effort = dot_effort(&row["effort"]);
    let last_valid_at = timestamp(&row["last_valid_at"]);
    let prompt_version = row["prompt_version"].as_u64();
    let target_tokens = row["target_tokens"].as_u64().filter(|target| *target > 0);
    let calibration_eligible = row["calibration_eligible"] == true
        && load.concurrent_tasks == Some(0)
        && expected_effort.is_some()
        && effort == expected_effort
        && prompt_version == Some(2)
        && target_tokens.is_some()
        && last_valid_at.is_some()
        && median_tps.is_some();
    Some(Group {
        sample_kind,
        concurrent_tasks: load.concurrent_tasks,
        n,
        total,
        rejected,
        median_tps,
        calibration_eligible,
        effort,
        prompt_version,
        target_tokens,
        latest_quality: quality(&row["latest_quality"]),
        quality_flag,
        latest_at,
        last_observed_at: timestamp(&row["last_observed_at"]),
        last_valid_at,
    })
}

pub(super) fn select(config: &Value, provider: &str, samples: &Value) -> Selection {
    let model = match provider {
        "dot" => configured_dot_model(config),
        "gemini_web" => config["gemini_defaults"]["model"]
            .as_str()
            .and_then(|requested| {
                crate::local::pool::gemini_target(config, requested)
                    .ok()
                    .flatten()
            }),
        _ => None,
    };
    let mut selection = Selection {
        model,
        group: None,
        loaded_group: None,
        load_changed: false,
    };
    let Some(model) = model.filter(|_| provider == "dot") else {
        return selection;
    };
    let effort = dot_effort(&config["dot_defaults"]["effort"]);
    let mut unknown_load = None;
    for row in samples["summary"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| {
            row["provider"] == provider && row["model"].as_str().and_then(dot_model) == Some(model)
        })
    {
        if Load::observed(row).changed() || row["quality_flag"] == "load_changed" {
            selection.load_changed = true;
            continue;
        }
        let Some(group) = read_group(row, effort) else {
            continue;
        };
        let target = match group.concurrent_tasks {
            Some(0) => &mut selection.group,
            Some(_) if group.median_tps.is_some() => &mut selection.loaded_group,
            None => &mut unknown_load,
            Some(_) => continue,
        };
        if target
            .as_ref()
            .is_none_or(|previous| group.priority() >= previous.priority())
        {
            *target = Some(group);
        }
    }
    if selection.group.is_none() {
        selection.group = unknown_load;
    }
    selection
}
