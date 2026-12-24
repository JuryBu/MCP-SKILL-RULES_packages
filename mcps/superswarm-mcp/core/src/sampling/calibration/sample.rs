use super::super::records::{
    GEMINI_STREAM, Load, TOKENIZER_V2, dot_effort, identity_status, public_dot_label, public_model,
    timestamp, tokenizer,
};
use serde::Serialize;
use serde_json::Value;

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
    "timing_inconsistent",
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
const GROUP_QUALITY: &[&str] = &[
    "ok",
    "interval_crosses_zero",
    "no_valid_sample",
    "load_changed",
];

#[derive(Clone, Serialize)]
pub(super) struct Group {
    model: String,
    pub(super) sample_kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    concurrent_tasks: Option<u64>,
    n: u64,
    total: u64,
    rejected: u64,
    pub(super) median_tps: Option<f64>,
    median_cps: Option<f64>,
    pub(super) calibration_eligible: bool,
    baseline_eligible: bool,
    baseline_n: u64,
    pub(super) baseline_median_tps: Option<f64>,
    last_baseline_at: Option<u64>,
    effort: Option<&'static str>,
    requested_effort: Option<&'static str>,
    actual_model: Option<String>,
    identity_status: Option<&'static str>,
    pub(super) tokenizer_version: &'static str,
    prompt_version: Option<u64>,
    target_tokens: Option<u64>,
    target_bytes: Option<u64>,
    latest_quality: Option<&'static str>,
    quality_flag: Option<&'static str>,
    latest_at: u64,
    last_observed_at: Option<u64>,
    last_valid_at: Option<u64>,
    pub(super) load_status: &'static str,
    load_changed: bool,
    load_unknown: bool,
    first_concurrent_tasks: Option<u64>,
    end_concurrent_tasks: Option<u64>,
    first_attempts: Option<u64>,
    retry_attempts: Option<u64>,
    failure_denominator: Option<u64>,
    failed_attempts: Option<u64>,
    legacy_attempts: Option<u64>,
}

pub(super) struct Selection {
    pub(super) model: Option<String>,
    pub(super) group: Option<Group>,
    pub(super) loaded_group: Option<Group>,
    pub(super) has_other_rate: bool,
    pub(super) load_changed: bool,
    pub(super) layers: Vec<Group>,
}

impl Group {
    fn priority(&self) -> (bool, bool, bool, bool, u64, bool) {
        (
            self.calibration_eligible,
            self.median_tps.is_some(),
            self.tokenizer_version == TOKENIZER_V2,
            self.load_status == "stable_loaded",
            self.last_baseline_at
                .or(self.last_valid_at)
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

fn catalog_alias<'a>(catalog: &'a Value, requested: &str) -> Option<&'a str> {
    let matches = |aliases: &Value| {
        aliases
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|alias| key(alias) == requested)
    };
    if let Some(map) = catalog.as_object() {
        return map.iter().find_map(|(model, aliases)| {
            (key(model) == requested || matches(aliases)).then_some(model.as_str())
        });
    }
    catalog.as_array()?.iter().find_map(|entry| {
        let model = entry.as_str().or_else(|| entry["id"].as_str())?;
        (key(model) == requested || matches(&entry["aliases"])).then_some(model)
    })
}

fn configured_dot_model(config: &Value) -> Option<&str> {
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
    actual
        .or_else(|| catalog_alias(&config["model_catalog"]["dot"], &normalized))
        .or(Some(requested))
}

pub(super) fn quality(value: &Value) -> Option<&'static str> {
    QUALITY.iter().copied().find(|quality| value == *quality)
}

fn read_group(row: &Value, model: String, expected_effort: Option<&str>) -> Option<Group> {
    let load = Load::observed(row);
    let load_changed = load.changed() || row["quality_flag"] == "load_changed";
    let sample_kind = match (row["provider"].as_str()?, row["sample_kind"].as_str()?) {
        ("dot", "dot_progress_diff") => "dot_progress_diff",
        ("dot", "dot_result_long") => "dot_result_long",
        ("gemini_web", GEMINI_STREAM) if row["mode"] == "task" => GEMINI_STREAM,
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
            && (!load_changed || row["failure_denominator"].as_u64().unwrap_or_default() > 0)
            && super::positive(*value)
            && !matches!(
                quality_flag,
                Some("interval_crosses_zero" | "no_valid_sample")
            )
            && row["interval_crosses_zero"] != true
    });
    let task = sample_kind == GEMINI_STREAM;
    let effort = if task {
        None
    } else {
        dot_effort(&row["effort"])
    };
    let actual_model = row["actual_model"].as_str().and_then(|actual| {
        if task {
            public_model("gemini_web", actual)
        } else {
            public_dot_label(actual)
        }
    });
    let last_valid_at = timestamp(&row["last_valid_at"]);
    let prompt_version = row["prompt_version"].as_u64();
    let target_tokens = row["target_tokens"].as_u64().filter(|target| *target > 0);
    let tokenizer_version = tokenizer(&row["tokenizer_version"]);
    let baseline_n = row["baseline_n"].as_u64().unwrap_or_default();
    let last_baseline_at = timestamp(&row["last_baseline_at"]);
    let baseline_median_tps = row["baseline_median_tps"]
        .as_f64()
        .filter(|rate| super::positive(*rate) && baseline_n > 0 && baseline_n <= n);
    let baseline_eligible = row["baseline_eligible"] == true
        && !load_changed
        && load.status() == "stable_idle"
        && identity_status(row) == Some("verified")
        && tokenizer_version == TOKENIZER_V2
        && prompt_version == Some(3)
        && median_tps.is_some()
        && last_baseline_at.is_some()
        && baseline_median_tps.is_some();
    let calibration_eligible = if task {
        let valid_load = baseline_eligible
            || (!load.unknown && (load_changed || load.status() == "stable_loaded"));
        valid_load
            && actual_model.as_ref() == Some(&model)
            && identity_status(row) == Some("verified")
            && tokenizer_version == TOKENIZER_V2
            && prompt_version == Some(3)
            && row["effort"].is_null()
            && row["requested_effort"].is_null()
            && row["failure_denominator"].as_u64().unwrap_or_default() > 0
            && median_tps.is_some()
            && last_valid_at.is_some()
    } else {
        baseline_eligible && expected_effort.is_some() && effort == expected_effort
    };
    Some(Group {
        model,
        sample_kind,
        mode: task.then_some("task"),
        concurrent_tasks: load.concurrent_tasks,
        n,
        total,
        rejected,
        median_tps,
        calibration_eligible,
        baseline_eligible,
        baseline_n: if baseline_eligible { baseline_n } else { 0 },
        baseline_median_tps: baseline_median_tps.filter(|_| baseline_eligible),
        last_baseline_at: last_baseline_at.filter(|_| baseline_eligible),
        effort,
        requested_effort: dot_effort(&row["requested_effort"]),
        actual_model,
        identity_status: identity_status(row),
        tokenizer_version,
        prompt_version,
        target_tokens,
        target_bytes: row["target_bytes"].as_u64(),
        latest_quality: quality(&row["latest_quality"]),
        quality_flag,
        latest_at,
        last_observed_at: timestamp(&row["last_observed_at"]),
        last_valid_at,
        median_cps: row["median_cps"]
            .as_f64()
            .filter(|rate| median_tps.is_some() && super::positive(*rate)),
        load_status: if load_changed {
            "changed"
        } else {
            load.status()
        },
        load_changed,
        load_unknown: load.unknown,
        first_concurrent_tasks: row["first_concurrent_tasks"].as_u64(),
        end_concurrent_tasks: row["end_concurrent_tasks"].as_u64(),
        first_attempts: row["first_attempts"].as_u64(),
        retry_attempts: row["retry_attempts"].as_u64(),
        failure_denominator: row["failure_denominator"].as_u64(),
        failed_attempts: row["failed_attempts"].as_u64(),
        legacy_attempts: row["legacy_attempts"].as_u64(),
    })
}

pub(super) fn select(config: &Value, provider: &str, samples: &Value) -> Selection {
    let configured = match provider {
        "dot" => configured_dot_model(config),
        "gemini_web" => {
            crate::local::pool::gemini_target(config, super::super::gemini_default(config))
                .ok()
                .flatten()
        }
        _ => None,
    };
    let model_key = configured.and_then(|model| public_model(provider, model));
    let mut selection = Selection {
        model: model_key.as_ref().map(|model| {
            if provider == "dot" && model.starts_with("gpt-") {
                configured.unwrap_or(model).trim().to_owned()
            } else {
                model.clone()
            }
        }),
        group: None,
        loaded_group: None,
        has_other_rate: false,
        load_changed: false,
        layers: Vec::new(),
    };
    let effort = dot_effort(&config["dot_defaults"]["effort"]);
    let mut unknown_load = None;
    for row in samples["summary"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["provider"] == provider)
    {
        let Some(model) = row["model"].as_str().and_then(|raw| {
            if provider == "gemini_web" {
                public_model(provider, raw)
            } else {
                public_dot_label(raw)
            }
        }) else {
            continue;
        };
        let is_default = model_key.as_ref() == Some(&model);
        let expected_effort = is_default.then_some(effort).flatten();
        let Some(group) = read_group(row, model, expected_effort) else {
            continue;
        };
        if provider == "dot" {
            selection.layers.push(group.clone());
        }
        if !is_default {
            continue;
        }
        selection.load_changed |= group.load_changed;
        selection.has_other_rate |=
            group.load_status != "stable_loaded" && group.median_tps.is_some();
        let target = match group.load_status {
            "stable_idle" => &mut selection.group,
            "stable_loaded" if group.median_tps.is_some() => &mut selection.loaded_group,
            "changed" if provider == "gemini_web" && group.calibration_eligible => {
                &mut selection.loaded_group
            }
            "unknown" if !group.load_changed => &mut unknown_load,
            _ => continue,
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
