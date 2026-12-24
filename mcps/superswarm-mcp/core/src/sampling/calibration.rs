mod attempts;
mod profile;
mod sample;

#[cfg(test)]
mod tests;

use super::records::{
    GEMINI_STREAM, Load, gemini_effort_bucket, gemini_sample_mode, identity_status, timestamp,
    tokenizer,
};
use crate::gemini;
use crate::ledger::usage::{self, Calibration, Work};
use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};

const PROVIDERS: [&str; 2] = ["dot", "gemini_web"];
const SCENARIOS: [&str; 3] = ["unscaled", "fixed_work", "proportional"];
const DISCLAIMER: &str =
    "基于本机同类型精确账本的离线迁移估算，仅用于量级参考，非官方用量或计费凭证。";

pub(super) fn safe_quality(value: &Value) -> Option<&'static str> {
    sample::quality(value)
}

#[derive(Clone, Copy, Default, Serialize)]
struct Totals {
    output_est: f64,
    input_est: f64,
    total_est: f64,
}

impl Totals {
    fn new(output: f64, input: f64) -> Option<Self> {
        let total = output + input;
        total.is_finite().then_some(Self {
            output_est: output,
            input_est: input,
            total_est: total,
        })
    }

    fn add(self, other: Self) -> Option<Self> {
        Self::new(
            self.output_est + other.output_est,
            self.input_est + other.input_est,
        )
    }
}

#[derive(Clone, Copy, Serialize)]
struct Interval {
    low: Totals,
    high: Totals,
}

#[derive(Clone, Copy, Serialize)]
struct Estimate {
    #[serde(flatten)]
    point: Totals,
    interval: Option<Interval>,
}

fn nonnegative(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

fn range(pair: Option<[f64; 2]>) -> Option<[f64; 2]> {
    pair.filter(|[low, high]| nonnegative(*low) && high.is_finite() && low <= high)
}

fn estimate(seconds: f64, cohort: &profile::Stratum, factor: f64) -> Option<Estimate> {
    let mass = seconds * factor;
    let point = |output_rate: f64, input_ratio: f64| {
        let output = mass * output_rate;
        Totals::new(output, output * input_ratio)
    };
    let interval = range(cohort.bootstrap_q_p10_p90)
        .zip(range(cohort.bootstrap_r_p10_p90))
        .and_then(|([output_low, output_high], [ratio_low, ratio_high])| {
            Some(Interval {
                low: point(output_low, ratio_low)?,
                high: point(output_high, ratio_high)?,
            })
        });
    Some(Estimate {
        point: point(cohort.q_output_per_active_sec, cohort.r_input_per_output)?,
        interval,
    })
}

fn positive(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

fn provider_view(
    profile: Option<&profile::Profile>,
    provider: &str,
    work: &Work,
    selection: sample::Selection,
) -> (Value, [Option<Estimate>; 3]) {
    let cloud_group = selection
        .group
        .as_ref()
        .filter(|group| group.calibration_eligible);
    let cloud_group = cloud_group.or_else(|| {
        selection
            .loaded_group
            .as_ref()
            .filter(|group| provider == "gemini_web" && group.calibration_eligible)
    });
    let cloud = cloud_group.and_then(|group| {
        if group.load_status == "stable_idle" {
            group.baseline_median_tps
        } else {
            group.median_tps
        }
    });
    let cloud_kind = cloud_group.map(|group| group.sample_kind);
    let cloud_tokenizer = cloud_group.map(|group| group.tokenizer_version);
    let loaded_only =
        provider == "dot" && selection.loaded_group.is_some() && !selection.has_other_rate;
    let seconds = work.seconds();
    let mut data = json!({
        "active_agent_seconds": seconds,
        "successful_tasks": work.successful_tasks,
        "timed_tasks": work.timed_tasks,
        "default_model": selection.model,
        "sample": selection.group,
        "loaded_sample": selection.loaded_group,
        "sample_layers": selection.layers,
        "load_changed": selection.load_changed,
        "v_cloud": cloud,
        "v_cloud_load_status": cloud_group.map(|group| group.load_status),
        "v_cloud_sample_kind": cloud_kind,
        "v_cloud_tokenizer_version": cloud_tokenizer,
        "v_local": null,
        "speed_ratio": null,
        "calibration_source": null,
        "n_segments": null,
        "source_sessions": null,
        "source_segments": null,
        "holdout": null,
        "scenario_status": {},
    });
    let mut scenarios = [None; 3];
    let mut reasons = ["unavailable_profile"; 3];
    if let Some((defaults, cohort, sessions, segments)) =
        profile.and_then(|item| item.cohort(provider))
    {
        let local = defaults
            .local_speed_baseline_tps
            .filter(|value| positive(*value));
        let ratio = cloud
            .zip(local)
            .map(|(cloud, local)| cloud / local)
            .filter(|value| positive(*value));
        let alpha = cohort
            .effective_duty_alpha
            .filter(|alpha| (0.0 < *alpha) && *alpha <= 1.0);
        let fixed = ratio
            .zip(alpha)
            .map(|(ratio, alpha)| 1.0 / (1.0 - alpha + alpha / ratio))
            .filter(|factor| positive(*factor));
        data["v_local"] = json!(local);
        data["speed_ratio"] = json!(ratio);
        data["calibration_source"] = json!(defaults.source);
        data["n_segments"] = json!(cohort.n_segments);
        data["source_sessions"] = json!(sessions);
        data["source_segments"] = json!(segments);
        let holdout = |value: Option<f64>| {
            value.filter(|value| cohort.holdout_n_segments > 0 && nonnegative(*value))
        };
        data["holdout"] = json!({
            "n_segments": cohort.holdout_n_segments,
            "output_ratio": holdout(cohort.holdout_output_ratio),
            "output_wape": holdout(cohort.holdout_output_wape),
            "input_ratio": holdout(cohort.holdout_input_ratio),
            "input_wape": holdout(cohort.holdout_input_wape),
        });
        let speed_reason = if cloud.is_none() {
            "missing_cloud_sample"
        } else if local.is_none() {
            "missing_local_baseline"
        } else {
            "out_of_range"
        };
        let fixed_reason = if ratio.is_some() && alpha.is_none() {
            "missing_duty_alpha"
        } else {
            speed_reason
        };
        for (index, (factor, missing)) in [
            (Some(1.0), "out_of_range"),
            (fixed, fixed_reason),
            (ratio, speed_reason),
        ]
        .into_iter()
        .enumerate()
        {
            let (amount, reason) = if !work.complete() {
                (None, "missing_timing")
            } else if let Some(factor) = factor {
                let amount = seconds.and_then(|seconds| estimate(seconds, cohort, factor));
                (
                    amount,
                    if amount.is_some() {
                        "ok"
                    } else {
                        "out_of_range"
                    },
                )
            } else {
                (None, missing)
            };
            scenarios[index] = amount;
            reasons[index] = reason;
        }
    }
    for (index, scenario) in SCENARIOS.into_iter().enumerate() {
        data[scenario] = json!(scenarios[index]);
        data["scenario_status"][scenario] = json!(if loaded_only && index != 0 {
            "loaded_only"
        } else {
            reasons[index]
        });
    }
    (data, scenarios)
}

fn aggregate(
    work: &[Work; 2],
    estimates: &[[Option<Estimate>; 3]; 2],
    index: usize,
) -> Option<Estimate> {
    let mut combined: Option<Estimate> = None;
    for (entry, estimates) in work.iter().zip(estimates) {
        if entry.successful_tasks == 0 {
            continue;
        }
        let amount = estimates[index]?;
        combined = Some(match combined {
            None => amount,
            Some(previous) => Estimate {
                point: previous.point.add(amount.point)?,
                interval: previous
                    .interval
                    .zip(amount.interval)
                    .and_then(|(left, right)| {
                        Some(Interval {
                            low: left.low.add(right.low)?,
                            high: left.high.add(right.high)?,
                        })
                    }),
            },
        });
    }
    combined
}

fn gemini_layer(row: &Value) -> Option<Value> {
    if row["provider"] != "gemini_web" || row["sample_kind"] != GEMINI_STREAM {
        return None;
    }
    let model = gemini::historical(row["model"].as_str()?)?;
    let load = Load::observed(row);
    let count = row["n"].as_u64()?;
    let total = row["total"].as_u64()?;
    let rejected = row["rejected"].as_u64()?;
    let latest_at = timestamp(&row["latest_at"])?;
    if count.checked_add(rejected)? > total {
        return None;
    }
    let load_changed = load.changed() || row["quality_flag"] == "load_changed";
    let current = row["failure_denominator"].as_u64().unwrap_or_default() > 0;
    let median_tps = row["median_tps"].as_f64().filter(|rate| {
        count != 0
            && (current || !load_changed)
            && row["interval_crosses_zero"] != true
            && !matches!(
                row["quality_flag"].as_str(),
                Some("interval_crosses_zero" | "no_valid_sample")
            )
            && positive(*rate)
    });
    let mode = gemini_sample_mode(row);
    let mut layer = json!({
        "model": model,
        "actual_model": row["actual_model"].as_str().and_then(gemini::historical),
        "mode": mode,
        "effort": (mode != "task").then(|| gemini_effort_bucket(&row["effort"])),
        "requested_effort": row["requested_effort"].as_str()
            .filter(|effort| mode == "chat" && gemini::EFFORTS.contains(effort)),
        "identity_status": identity_status(row),
        "sample_kind": GEMINI_STREAM,
        "concurrent_tasks": load.concurrent_tasks,
        "first_concurrent_tasks": row["first_concurrent_tasks"].as_u64(),
        "end_concurrent_tasks": row["end_concurrent_tasks"].as_u64(),
        "load_changed": load_changed,
        "load_unknown": load.unknown,
        "load_status": if load_changed {"changed"} else {load.status()},
        "n": count,
        "total": total,
        "rejected": rejected,
        "median_tps": median_tps,
        "median_cps": row["median_cps"].as_f64().filter(|rate| median_tps.is_some() && positive(*rate)),
        "latest_at": latest_at,
        "last_observed_at": timestamp(&row["last_observed_at"]),
        "last_valid_at": timestamp(&row["last_valid_at"]),
        "prompt_version": row["prompt_version"].as_u64(),
        "tokenizer_version": tokenizer(&row["tokenizer_version"]),
        "target_tokens": row["target_tokens"].as_u64(),
    });
    let baseline_n = row["baseline_n"].as_u64().unwrap_or_default();
    let baseline_at = timestamp(&row["last_baseline_at"]);
    let baseline = row["baseline_median_tps"].as_f64().filter(|rate| {
        row["baseline_eligible"] == true
            && identity_status(row) == Some("verified")
            && !load_changed
            && load.status() == "stable_idle"
            && baseline_n > 0
            && baseline_n <= count
            && baseline_at.is_some()
            && positive(*rate)
    });
    layer["baseline_eligible"] = json!(baseline.is_some());
    layer["baseline_n"] = json!(if baseline.is_some() { baseline_n } else { 0 });
    layer["baseline_median_tps"] = json!(baseline);
    layer["last_baseline_at"] = json!(baseline_at.filter(|_| baseline.is_some()));
    for field in [
        "first_attempts",
        "retry_attempts",
        "failure_denominator",
        "failed_attempts",
        "legacy_attempts",
    ] {
        layer[field] = json!(row[field].as_u64());
    }
    Some(layer)
}

pub(crate) fn view(app: &crate::App, tx: &crate::Tx<'_>, samples: &Value) -> Result<Value> {
    let profile = profile::load(app.root());
    let profile = profile.as_ref();
    let Calibration { work, gateway } = usage::calibration(tx)?;
    let mut data = json!({
        "available": profile.is_some(),
        "schema_version": profile.map(|_| "cal_v1"),
        "generated_at": profile.map(|item| item.generated_at),
        "date_range": profile.map(|item| &item.date_range),
        "idle_gap_sec": profile.map(|item| item.idle_gap_sec),
        "scope": "all_time",
        "disclaimer": DISCLAIMER,
        "gateway": gateway.view(),
        "providers": {},
        "pool": {},
    });
    let mut estimates = [[None; 3]; 2];
    for (index, (provider, recent)) in PROVIDERS
        .into_iter()
        .zip(attempts::collect(tx)?)
        .enumerate()
    {
        let selection = sample::select(&app.config, provider, samples);
        let (mut detail, amounts) = provider_view(profile, provider, &work[index], selection);
        if provider == "gemini_web" {
            let layers = samples["summary"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(gemini_layer)
                .collect::<Vec<_>>();
            detail["task_samples"] = json!(
                layers
                    .iter()
                    .filter(|row| row["mode"] == "task")
                    .collect::<Vec<_>>()
            );
            detail["chat_samples"] = json!(
                layers
                    .iter()
                    .filter(|row| row["mode"] == "chat")
                    .collect::<Vec<_>>()
            );
            detail["sample_layers"] = json!(layers);
        }
        detail["latest_attempts"] = json!(recent);
        data["providers"][provider] = detail;
        estimates[index] = amounts;
    }
    for (index, scenario) in SCENARIOS.into_iter().enumerate() {
        data["pool"][scenario] = json!(aggregate(&work, &estimates, index));
    }
    Ok(data)
}
