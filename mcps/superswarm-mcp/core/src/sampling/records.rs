use crate::{Tx, gemini, ident, notice, text};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

pub(super) const HISTORY: &str = "speed:history:";
const WINDOW: usize = 128;
pub(super) const GEMINI_STREAM: &str = "gemini_cdp_stream";
pub(super) const TOKENIZER_V1: &str = "tok_est_v1";
pub(super) const TOKENIZER_V2: &str = "tok_est_v2";

pub(super) fn tokenizer(value: &Value) -> &'static str {
    match value.as_str() {
        Some(TOKENIZER_V2) => TOKENIZER_V2,
        None if value.is_null() => TOKENIZER_V1,
        Some(TOKENIZER_V1) => TOKENIZER_V1,
        _ => "unknown",
    }
}

pub(super) fn current(record: &Value) -> bool {
    record["experience_valid"].is_boolean()
}

pub(super) fn identity_status(record: &Value) -> Option<&'static str> {
    match record["identity_status"].as_str()? {
        "verified" => Some("verified"),
        "unconfirmed_receipt" => Some("unconfirmed_receipt"),
        "mismatch" => Some("mismatch"),
        _ => None,
    }
}

pub(super) fn public_model(provider: &str, model: &str) -> Option<String> {
    if provider == "gemini_web" {
        return gemini::historical(model).map(str::to_owned);
    }
    if provider != "dot" || model.trim().is_empty() {
        return None;
    }
    let normalized = model.trim().to_ascii_lowercase().replace([' ', '_'], "-");
    if let Some((version, family)) = normalized
        .strip_prefix("gpt-")
        .and_then(|name| name.split_once('-'))
        && matches!(family, "astra" | "sol" | "terra" | "luna")
        && (1..=3).contains(&version.split('.').count())
        && version.split('.').all(|part| {
            (1..=2).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return Some(normalized);
    }
    Some(format!("dot_model_{}", &crate::sha(normalized)[..16]))
}

pub(super) fn public_dot_label(model: &str) -> Option<String> {
    if model
        .strip_prefix("dot_model_")
        .is_some_and(|hash| hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        Some(model.to_ascii_lowercase())
    } else {
        public_model("dot", model)
    }
}

pub(super) fn sample_kind(record: &Value) -> Option<&'static str> {
    match record["sample_kind"].as_str()? {
        "dot_progress_diff" => Some("dot_progress_diff"),
        "dot_result_long" => Some("dot_result_long"),
        GEMINI_STREAM => Some(GEMINI_STREAM),
        _ => None,
    }
}

pub(super) fn actual_model(record: &Value) -> Option<String> {
    let provider = record["provider"].as_str()?;
    record["observed_model"]
        .as_str()
        .or_else(|| record["verified_model"].as_str())
        .or_else(|| {
            (identity_status(record) == Some("verified")
                || (provider == "dot"
                    && record["model_reported"] == true
                    && dot_field_receipted(record, "model")))
            .then(|| record["model"].as_str())
            .flatten()
        })
        .and_then(|model| public_model(provider, model))
}

fn dot_field_receipted(record: &Value, field: &str) -> bool {
    let receipted = |evidence: &Value, stage: &str| {
        evidence[stage]["verification_field_sources"][field] == "platform_receipt"
    };
    match record["sample_kind"].as_str() {
        Some("dot_progress_diff") => ["progress_35", "progress_85"]
            .into_iter()
            .all(|stage| receipted(&record["runtime_evidence"], stage)),
        Some("dot_result_long") => {
            receipted(&record["runtime_evidence"], "terminal")
                && receipted(&record["first_runtime_evidence"], "terminal")
        }
        _ => false,
    }
}

pub(super) fn gemini_sample_mode(row: &Value) -> &'static str {
    match row["mode"].as_str() {
        Some("chat") => "chat",
        Some("task") => "task",
        _ if row["mode"].is_null()
            && row["prompt_version"].is_null()
            && !current(row)
            && tokenizer(&row["tokenizer_version"]) == TOKENIZER_V1
            && row["sample_kind"] == GEMINI_STREAM =>
        {
            "chat"
        }
        _ => "unknown",
    }
}

pub(super) fn gemini_effort_bucket(value: &Value) -> &'static str {
    value
        .as_str()
        .and_then(|observed| {
            gemini::EFFORTS
                .into_iter()
                .find(|effort| *effort == observed)
        })
        .unwrap_or("unknown")
}

pub(super) fn dot_effort(value: &Value) -> Option<&'static str> {
    [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "persistent",
        "ultra",
    ]
    .into_iter()
    .find(|effort| value == *effort)
}

pub(super) fn sample_mode(record: &Value) -> &'static str {
    if record["provider"] == "dot" {
        "task"
    } else {
        gemini_sample_mode(record)
    }
}

pub(super) fn sample_effort(record: &Value) -> &'static str {
    match record["provider"].as_str() {
        Some("dot")
            if !current(record)
                || identity_status(record) == Some("verified")
                || dot_field_receipted(record, "effort") =>
        {
            dot_effort(&record["verified_effort"]).unwrap_or("unknown")
        }
        Some("gemini_web") if sample_mode(record) == "chat" => {
            gemini_effort_bucket(&record["observed_effort"])
        }
        _ => "unknown",
    }
}

pub(super) fn requested_effort(record: &Value) -> Option<&'static str> {
    match record["provider"].as_str() {
        Some("dot") => {
            dot_effort(&record["requested_effort"]).or_else(|| dot_effort(&record["effort"]))
        }
        Some("gemini_web") if sample_mode(record) == "chat" => {
            let effort = gemini_effort_bucket(&record["requested_effort"]);
            (effort != "unknown").then_some(effort)
        }
        _ => None,
    }
}

pub(super) fn insert(tx: &mut Tx<'_>, source: &Value, mut record: Value, at: u64) -> Result<()> {
    let id = text(source, "sample_id")?;
    ensure!(ident(id) && id.starts_with("smp_"), "INVALID_SAMPLE_ID");
    let key = format!("sample:{id}");
    if tx.get(&key)?.is_some() {
        return Ok(());
    }
    for field in [
        "sample_id",
        "sample_group_id",
        "sample_role",
        "sample_kind",
        "created_at",
    ] {
        record[field] = source[field].clone();
    }
    for field in ["concurrent_tasks", "first_concurrent_tasks"] {
        if let Some(count) = source.get(field).filter(|count| !count.is_null()) {
            ensure!(count.is_u64(), "INVALID_SAMPLE_LOAD");
            record[field] = count.clone();
        }
    }
    if record["prompt_version"].is_null()
        && let Some(version) = source["sample_prompt_version"]
            .as_u64()
            .or_else(|| source["prompt_version"].as_u64())
    {
        record["prompt_version"] = json!(version);
    }
    if record["tokenizer_version"].is_null() {
        let version = source["tokenizer_version"]
            .as_str()
            .or_else(|| source["sample_tokenizer_version"].as_str())
            .or_else(|| record["measurement"]["tokenizer_version"].as_str())
            .or_else(|| record["long"]["tokenizer_version"].as_str())
            .unwrap_or(
                if record["provider"] == "dot" && record["prompt_version"] == 3 {
                    TOKENIZER_V2
                } else {
                    TOKENIZER_V1
                },
            );
        record["tokenizer_version"] = json!(version);
    }
    if record["sample_kind"] == "dot_progress_diff"
        && let Some(bytes) = record["target_bytes"]
            .as_u64()
            .or_else(|| source["target_bytes"].as_u64())
            .or_else(|| {
                (record["prompt_version"] == 3)
                    .then(|| target_tokens(&record).or_else(|| source["target_tokens"].as_u64()))
                    .flatten()
            })
        && bytes > 0
    {
        record["target_tokens"] = json!(bytes);
        record["target_bytes"] = json!(bytes);
    }
    record["completed_at"] = json!(at);
    record["event_id"] = json!(format!("sample:{id}"));
    tx.put(&key, &record)?;
    tx.put(&format!("{HISTORY}{:020}:{id}", u64::MAX - at), &json!(id))?;
    notice::enqueue_sample(tx, id, &record)
}

#[derive(Clone, Copy, Default, Eq, Ord, PartialEq, PartialOrd)]
pub(super) struct Load {
    pub(super) concurrent_tasks: Option<u64>,
    pub(super) first_concurrent_tasks: Option<u64>,
    pub(super) end_concurrent_tasks: Option<u64>,
    variable: bool,
    pub(super) unknown: bool,
}

impl Load {
    pub(super) fn observed(value: &Value) -> Self {
        let first = value["first_concurrent_tasks"].as_u64();
        let concurrent_tasks = value["concurrent_tasks"].as_u64();
        let end = value["end_concurrent_tasks"].as_u64();
        Self {
            concurrent_tasks,
            first_concurrent_tasks: first
                .filter(|count| concurrent_tasks.is_some_and(|last| *count != last)),
            end_concurrent_tasks: end
                .filter(|count| concurrent_tasks.is_some_and(|last| *count != last)),
            variable: value["load_changed"] == true,
            unknown: value["load_unknown"] == true || concurrent_tasks.is_none(),
        }
    }

    pub(super) fn changed(self) -> bool {
        self.first_concurrent_tasks.is_some()
            || self.end_concurrent_tasks.is_some()
            || self.variable
    }

    pub(super) fn status(self) -> &'static str {
        if self.changed() {
            "changed"
        } else if self.unknown {
            "unknown"
        } else if self.concurrent_tasks == Some(0) {
            "stable_idle"
        } else {
            "stable_loaded"
        }
    }
}

pub(super) fn terminal_group(record: &Value) -> Option<&str> {
    if record["pair_pending"] == true
        || record
            .get("group_final")
            .is_some_and(|finalized| finalized != true)
    {
        return None;
    }
    record["sample_group_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .or_else(|| record["sample_id"].as_str())
}

fn target_tokens(record: &Value) -> Option<u64> {
    let target = if record["sample_kind"] == "dot_result_long" {
        &record["long"]["target_tokens"]
    } else {
        &record["target_tokens"]
    };
    target.as_u64().filter(|target| *target > 0)
}

fn comparable(record: &Value, load: Load) -> bool {
    if record["group_final"] != true
        || record["prompt_version"] != 2
        || load.concurrent_tasks.is_none()
        || load.unknown
        || load.changed()
        || target_tokens(record).is_none()
        || sample_effort(record) == "unknown"
    {
        return false;
    }
    match record["provider"].as_str() {
        Some("dot") => {
            record["runtime_verified"] == true
                && record["model_reported"] == true
                && (record["sample_kind"] != "dot_result_long"
                    || record["first_concurrent_tasks"].is_u64())
        }
        Some("gemini_web") => {
            record["sample_kind"] == GEMINI_STREAM
                && sample_mode(record) == "chat"
                && record["model"]
                    .as_str()
                    .zip(record["observed_model"].as_str())
                    .is_some_and(|(expected, observed)| {
                        super::gemini_models_match(expected, observed)
                    })
        }
        _ => false,
    }
}

fn observed_rate(record: &Value, load: Load) -> Option<f64> {
    if record["outcome"] != "completed" {
        return None;
    }
    let current = current(record);
    if current {
        if record["experience_valid"] != true || identity_status(record) == Some("mismatch") {
            return None;
        }
    } else if record["sample_quality"] != "ok" || load.changed() {
        return None;
    }
    let key = match record["provider"].as_str() {
        Some("dot") if current || record["model_reported"] == true => "marginal_tps",
        Some("gemini_web") => "steady_est_tps",
        _ => return None,
    };
    record[key]
        .as_f64()
        .filter(|rate| rate.is_finite() && *rate > 0.0)
}

pub(super) fn valid_rate(record: &Value, load: Load) -> Option<f64> {
    if current(record)
        || record["prompt_version"].is_null()
        || record["prompt_version"] == 1
        || comparable(record, load)
    {
        observed_rate(record, load)
    } else {
        None
    }
}

pub(super) fn characters_per_second(record: &Value) -> Option<f64> {
    let field = match record["provider"].as_str()? {
        "dot" => "marginal_cps",
        "gemini_web" => "steady_cps",
        _ => return None,
    };
    record[field]
        .as_f64()
        .filter(|rate| rate.is_finite() && *rate > 0.0)
}

pub(super) fn baseline_rate(record: &Value, load: Load) -> Option<f64> {
    let version = tokenizer(&record["tokenizer_version"]);
    if record["baseline_eligible"] != true
        || record["group_final"] != true
        || identity_status(record) != Some("verified")
        || load.status() != "stable_idle"
        || version == "unknown"
        || (record["provider"] == "dot"
            && (version != TOKENIZER_V2
                || record["prompt_version"] != 3
                || sample_effort(record) == "unknown"
                || (record["sample_kind"] == "dot_result_long"
                    && record["first_concurrent_tasks"] != 0)))
    {
        return None;
    }
    valid_rate(record, load).filter(|_| current(record))
}

pub(super) fn timestamp(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|at| (1..=8_640_000_000_000_000).contains(at))
}

#[derive(Eq, Ord, PartialEq, PartialOrd)]
struct Cohort {
    provider: String,
    model: String,
    kind: String,
    mode: &'static str,
    effort: Option<&'static str>,
    requested_effort: Option<&'static str>,
    actual_model: Option<String>,
    identity_status: Option<&'static str>,
    tokenizer_version: &'static str,
    current: bool,
    prompt_version: Option<u64>,
    target_tokens: Option<u64>,
    target_bytes: Option<u64>,
    load: Load,
    comparable: bool,
}

impl Cohort {
    fn read(record: &Value, load: Load) -> Option<Self> {
        let provider = record["provider"].as_str()?;
        let model = public_model(provider, record["model"].as_str()?)?;
        let mode = sample_mode(record);
        let effort = sample_effort(record);
        let kind = sample_kind(record)?;
        Some(Self {
            provider: provider.to_owned(),
            model,
            kind: kind.to_owned(),
            mode,
            effort: (provider != "gemini_web" || mode != "task").then_some(effort),
            requested_effort: (current(record) || (provider == "dot" && effort == "unknown"))
                .then(|| requested_effort(record))
                .flatten(),
            actual_model: current(record).then(|| actual_model(record)).flatten(),
            identity_status: identity_status(record),
            tokenizer_version: tokenizer(&record["tokenizer_version"]),
            current: current(record),
            prompt_version: record["prompt_version"].as_u64(),
            target_tokens: target_tokens(record),
            target_bytes: record["target_bytes"].as_u64(),
            load,
            comparable: !current(record) && comparable(record, load),
        })
    }
}

fn median(samples: &mut [f64]) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_by(f64::total_cmp);
    let mid = samples.len() / 2;
    Some(if samples.len().is_multiple_of(2) {
        (samples[mid - 1] + samples[mid]) * 0.5
    } else {
        samples[mid]
    })
}

#[derive(Default)]
struct Group {
    values: Vec<f64>,
    character_rates: Vec<f64>,
    baseline_values: Vec<f64>,
    slopes: Vec<f64>,
    total: usize,
    latest_at: u64,
    latest_quality: String,
    failed: usize,
    last_observed_at: Option<u64>,
    last_baseline_at: Option<u64>,
    counts: AttemptCounts,
}

#[derive(Default, Serialize)]
pub(super) struct AttemptCounts {
    first_attempts: usize,
    retry_attempts: usize,
    failure_denominator: usize,
    failed_attempts: usize,
    legacy_attempts: usize,
}

impl AttemptCounts {
    pub(super) fn record(&mut self, record: &Value, rate: Option<f64>) {
        if !current(record) {
            self.legacy_attempts += 1;
            return;
        }
        self.failure_denominator += 1;
        if record["retry_of_group_id"].is_string() {
            self.retry_attempts += 1;
        } else {
            self.first_attempts += 1;
        }
        if rate.is_none() {
            self.failed_attempts += 1;
        }
    }
}

impl Group {
    fn record(&mut self, record: &Value, load: Load) {
        let dot = record["provider"] == "dot";
        let quality =
            super::calibration::safe_quality(&record["sample_quality"]).unwrap_or("unknown");
        let rate = observed_rate(record, load);
        self.counts.record(record, rate);
        if self.total == 0 {
            self.latest_at = record["completed_at"].as_u64().unwrap_or_default();
            self.latest_quality = quality.to_owned();
        }
        self.total += 1;
        if record["outcome"] != "completed" {
            self.failed += 1;
            return;
        }
        if !current(record)
            && dot
            && !load.changed()
            && record["model_reported"] == true
            && matches!(
                quality,
                "ok" | "non_positive_delta_ms" | "nonpositive_delta_ms"
            )
            && let (Some(elapsed), Some(tokens)) =
                (record["delta_ms"].as_f64(), record["delta_tokens"].as_f64())
            && tokens > 0.0
        {
            self.slopes.push(elapsed / tokens);
        }
        if let Some(rate) = rate {
            self.values.push(rate);
            if let Some(cps) = characters_per_second(record) {
                self.character_rates.push(cps);
            }
            if self.last_observed_at.is_none() {
                self.last_observed_at = timestamp(&record["completed_at"]);
            }
        }
        if let Some(rate) = baseline_rate(record, load) {
            self.baseline_values.push(rate);
            if self.last_baseline_at.is_none() {
                self.last_baseline_at = timestamp(&record["completed_at"]);
            }
        }
    }

    fn summary(mut self, cohort: &Cohort) -> Value {
        let load = cohort.load;
        self.slopes.sort_by(f64::total_cmp);
        let bounds = if self.slopes.len() >= 2 {
            let last = self.slopes.len() - 1;
            Some([self.slopes[last / 10], self.slopes[last - last / 10]])
        } else {
            None
        };
        let crossing = bounds.is_some_and(|[low, high]| low <= 0.0 && high >= 0.0);
        let rate = if crossing {
            None
        } else {
            median(&mut self.values)
        };
        let baseline_median_tps = median(&mut self.baseline_values);
        let mut summary = json!({
            "provider":cohort.provider,"model":cohort.model,"sample_kind":cohort.kind,
            "mode":cohort.mode,"effort":cohort.effort,"requested_effort":cohort.requested_effort,
            "prompt_version":cohort.prompt_version,"target_tokens":cohort.target_tokens,
            "n":self.values.len(),"total":self.total,"rejected":self.total-self.values.len(),
            "failed":self.failed,"median_tps":rate,"latest_quality":self.latest_quality,
            "latest_at":self.latest_at,"slope_ms_per_token_range":bounds,
            "last_observed_at":self.last_observed_at,
            "last_valid_at":if (cohort.current || cohort.comparable) && rate.is_some() {self.last_observed_at} else {None},
            "calibration_eligible":baseline_median_tps.is_some(),
            "interval_crosses_zero":crossing,
            "quality_flag":if load.changed() {"load_changed"}else if crossing {"interval_crosses_zero"}else if rate.is_none(){"no_valid_sample"}else{"ok"}
        });
        summary.as_object_mut().expect("object").extend(
            serde_json::to_value(&self.counts)
                .expect("counts")
                .as_object()
                .expect("object")
                .clone(),
        );
        summary["tokenizer_version"] = json!(cohort.tokenizer_version);
        summary["median_cps"] = json!(median(&mut self.character_rates));
        summary["target_bytes"] = json!(cohort.target_bytes);
        summary["actual_model"] = json!(cohort.actual_model);
        summary["identity_status"] = json!(cohort.identity_status);
        summary["load_status"] = json!(load.status());
        summary["load_unknown"] = json!(load.unknown);
        summary["baseline_eligible"] = json!(baseline_median_tps.is_some());
        summary["baseline_n"] = json!(self.baseline_values.len());
        summary["baseline_median_tps"] = json!(baseline_median_tps);
        summary["last_baseline_at"] = json!(self.last_baseline_at);
        if let Some(count) = load.concurrent_tasks {
            summary["concurrent_tasks"] = json!(count);
        }
        if let Some(first) = load.first_concurrent_tasks {
            summary["first_concurrent_tasks"] = json!(first);
        }
        if let Some(end) = load.end_concurrent_tasks {
            summary["end_concurrent_tasks"] = json!(end);
        }
        if load.changed() {
            summary["load_changed"] = json!(true);
        }
        summary
    }
}

fn history_record(tx: &Tx<'_>, id: &Value) -> Result<Option<Value>> {
    let Some(id) = id.as_str().filter(|id| ident(id)) else {
        return Ok(None);
    };
    tx.get(&format!("sample:{id}"))
}

pub(super) fn visit_history(tx: &Tx<'_>, mut visit: impl FnMut(&Value)) -> Result<()> {
    let mut cursor = HISTORY.to_owned();
    loop {
        let page = tx.page(HISTORY, &cursor, WINDOW)?;
        let finished = page.len() < WINDOW;
        for (key, id) in page {
            cursor = key;
            if let Some(record) = history_record(tx, &id)? {
                visit(&record);
            }
        }
        if finished {
            return Ok(());
        }
    }
}

pub(crate) fn samples(tx: &Tx<'_>, limit: usize) -> Result<Value> {
    let mut groups = BTreeMap::<Cohort, Group>::new();
    let mut seen = HashSet::new();
    let mut records = Vec::new();
    for (_, id) in tx.page(HISTORY, HISTORY, WINDOW)? {
        let Some(record) = history_record(tx, &id)? else {
            continue;
        };
        let load = Load::observed(&record);
        if let Some(group) = terminal_group(&record)
            && let Some(cohort) = Cohort::read(&record, load)
            && seen.insert((cohort.provider.clone(), group.to_owned()))
        {
            groups.entry(cohort).or_default().record(&record, load);
        }
        if records.len() < limit.min(100) {
            records.push(record);
        }
    }
    let summary = groups
        .into_iter()
        .map(|(cohort, group)| group.summary(&cohort))
        .collect::<Vec<_>>();
    Ok(json!({"ok":true,"records":records,"summary":summary,"summary_window":WINDOW}))
}

#[cfg(test)]
mod tests;
