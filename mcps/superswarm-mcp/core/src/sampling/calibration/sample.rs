use super::super::records::Load;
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
    "runtime_mismatch",
    "model_mismatch",
    "model_unverified",
    "unexpected_heartbeat",
    "workspace_attempt",
    "slot_changed",
    "rate_limited",
    "expired",
    "cancelled",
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
    latest_quality: Option<&'static str>,
    quality_flag: Option<&'static str>,
    latest_at: u64,
}

pub(super) struct Selection {
    pub(super) model: Option<&'static str>,
    pub(super) group: Option<Group>,
    pub(super) loaded_group: Option<Group>,
    pub(super) load_changed: bool,
}

impl Group {
    fn priority(&self) -> (bool, u64, bool) {
        (
            self.median_tps.is_some(),
            self.latest_at,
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

fn canonical(models: &'static [&'static str], model: &str) -> Option<&'static str> {
    if !model.is_ascii() || model.len() > 80 {
        return None;
    }
    let normalized = key(model);
    models
        .iter()
        .copied()
        .find(|known| key(known) == normalized)
}

fn configured_model(
    config: &Value,
    provider: &str,
    defaults: &str,
    fallback: &'static str,
    models: &'static [&'static str],
) -> Option<&'static str> {
    let requested = config[defaults]["model"].as_str().unwrap_or(fallback);
    let normalized = key(requested);
    let aliases = config["model_aliases"][provider].as_object();
    let actual = aliases.and_then(|aliases| {
        aliases.iter().find_map(|(alias, value)| {
            (key(alias) == normalized)
                .then_some(value.as_str())
                .flatten()
        })
    });
    canonical(models, actual.unwrap_or(requested))
}

fn read_group(provider: &str, row: &Value) -> Option<Group> {
    if Load::read(row)?.changed() || row["quality_flag"] == "load_changed" {
        return None;
    }
    let sample_kind = match (provider, row["sample_kind"].as_str()) {
        ("dot", Some("dot_progress_diff")) => "dot_progress_diff",
        ("dot", Some("dot_result_long")) => "dot_result_long",
        _ => return None,
    };
    let n = row["n"].as_u64()?;
    let total = row["total"].as_u64()?;
    let rejected = row["rejected"].as_u64()?;
    let latest_at = row["latest_at"].as_u64()?;
    if n.checked_add(rejected)? > total || !(1..=8_640_000_000_000_000).contains(&latest_at) {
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
    let latest_quality = QUALITY
        .iter()
        .copied()
        .find(|quality| row["latest_quality"] == *quality);
    Some(Group {
        sample_kind,
        concurrent_tasks: row["concurrent_tasks"].as_u64(),
        n,
        total,
        rejected,
        median_tps,
        latest_quality,
        quality_flag,
        latest_at,
    })
}

pub(super) fn select(config: &Value, provider: &str, samples: &Value) -> Selection {
    let (defaults, fallback, models) = match provider {
        "dot" => ("dot_defaults", "GPT-6.3 Astra", DOT_MODELS),
        "gemini_web" => {
            let requested = config["gemini_defaults"]["model"]
                .as_str()
                .unwrap_or("carbon");
            return Selection {
                model: crate::local::pool::gemini_target(config, requested)
                    .ok()
                    .flatten(),
                group: None,
                loaded_group: None,
                load_changed: false,
            };
        }
        _ => {
            return Selection {
                model: None,
                group: None,
                loaded_group: None,
                load_changed: false,
            };
        }
    };
    let model = configured_model(config, provider, defaults, fallback, models);
    let mut selection = Selection {
        model,
        group: None,
        loaded_group: None,
        load_changed: false,
    };
    let Some(model) = model else {
        return selection;
    };
    for row in samples["summary"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| {
            row["provider"] == provider
                && row["model"].as_str().and_then(|raw| canonical(models, raw)) == Some(model)
        })
    {
        if provider == "dot"
            && row["sample_kind"] == "dot_result_long"
            && Load::read(row).is_some_and(Load::changed)
        {
            selection.load_changed = true;
            continue;
        }
        let Some(group) = read_group(provider, row) else {
            continue;
        };
        let target = match group.concurrent_tasks {
            None | Some(0) => &mut selection.group,
            Some(_) if group.median_tps.is_some() => &mut selection.loaded_group,
            Some(_) => continue,
        };
        if target
            .as_ref()
            .is_none_or(|previous| group.priority() >= previous.priority())
        {
            *target = Some(group);
        }
    }
    selection
}
