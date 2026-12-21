use crate::{Tx, gemini, ident, notice, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const HISTORY: &str = "speed:history:";
const WINDOW: usize = 128;
pub(super) const GEMINI_STREAM: &str = "gemini_cdp_stream";

pub(super) fn gemini_sample_mode(row: &Value) -> &'static str {
    match row["mode"].as_str() {
        Some("chat") => "chat",
        Some("task") => "task",
        _ if row["mode"].is_null()
            && row["prompt_version"].is_null()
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
        Some("dot") => dot_effort(&record["verified_effort"]).unwrap_or("unknown"),
        Some("gemini_web") if sample_mode(record) == "chat" => {
            gemini_effort_bucket(&record["observed_effort"])
        }
        _ => "unknown",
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
    record["completed_at"] = json!(at);
    record["event_id"] = json!(format!("sample:{id}"));
    record["tokenizer_version"] = json!("tok_est_v1");
    tx.put(&key, &record)?;
    tx.put(&format!("{HISTORY}{:020}:{id}", u64::MAX - at), &json!(id))?;
    notice::enqueue_sample(tx, id, &record)
}

#[derive(Clone, Copy, Default, Eq, Ord, PartialEq, PartialOrd)]
pub(super) struct Load {
    pub(super) concurrent_tasks: Option<u64>,
    first_concurrent_tasks: Option<u64>,
    variable: bool,
}

impl Load {
    pub(super) fn read(value: &Value) -> Option<Self> {
        if value["load_unknown"] == true {
            return None;
        }
        let first = value["first_concurrent_tasks"].as_u64();
        let concurrent_tasks = value["concurrent_tasks"].as_u64();
        Some(Self {
            concurrent_tasks,
            first_concurrent_tasks: first
                .filter(|count| concurrent_tasks.is_some_and(|last| *count != last)),
            variable: value["load_changed"] == true,
        })
    }

    pub(super) fn observed(value: &Value) -> Self {
        Self::read(value).unwrap_or_else(|| Self {
            variable: value["load_changed"] == true,
            ..Self::default()
        })
    }

    pub(super) fn changed(self) -> bool {
        self.first_concurrent_tasks.is_some() || self.variable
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
    if record["outcome"] != "completed" || record["sample_quality"] != "ok" || load.changed() {
        return None;
    }
    let key = match record["provider"].as_str() {
        Some("dot") if record["model_reported"] == true => "marginal_tps",
        Some("gemini_web") => "steady_est_tps",
        _ => return None,
    };
    record[key]
        .as_f64()
        .filter(|rate| rate.is_finite() && *rate > 0.0)
}

pub(super) fn valid_rate(record: &Value, load: Load) -> Option<f64> {
    if record["prompt_version"].is_null()
        || record["prompt_version"] == 1
        || comparable(record, load)
    {
        observed_rate(record, load)
    } else {
        None
    }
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
    effort: &'static str,
    requested_effort: Option<&'static str>,
    prompt_version: Option<u64>,
    target_tokens: Option<u64>,
    load: Load,
    comparable: bool,
}

impl Cohort {
    fn read(record: &Value, load: Load) -> Option<Self> {
        let provider = record["provider"].as_str()?;
        let raw_model = record["model"].as_str()?;
        let model = if provider == "gemini_web" {
            gemini::historical(raw_model).unwrap_or(raw_model)
        } else {
            raw_model
        };
        let effort = sample_effort(record);
        Some(Self {
            provider: provider.to_owned(),
            model: model.to_owned(),
            kind: record["sample_kind"].as_str()?.to_owned(),
            mode: sample_mode(record),
            effort,
            requested_effort: (provider == "dot" && effort == "unknown")
                .then(|| dot_effort(&record["effort"]))
                .flatten(),
            prompt_version: record["prompt_version"].as_u64(),
            target_tokens: target_tokens(record),
            load,
            comparable: comparable(record, load),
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
    slopes: Vec<f64>,
    total: usize,
    latest_at: u64,
    latest_quality: String,
    failed: usize,
    last_observed_at: Option<u64>,
}

impl Group {
    fn record(&mut self, record: &Value, load: Load) {
        let dot = record["provider"] == "dot";
        let quality = record["sample_quality"].as_str().unwrap_or("failed");
        if self.total == 0 {
            self.latest_at = record["completed_at"].as_u64().unwrap_or_default();
            self.latest_quality = quality.to_owned();
        }
        self.total += 1;
        if record["outcome"] != "completed" {
            self.failed += 1;
            return;
        }
        if load.changed() || (dot && record["model_reported"] != true) {
            return;
        }
        if dot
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
        if let Some(rate) = observed_rate(record, load) {
            self.values.push(rate);
            if self.last_observed_at.is_none() {
                self.last_observed_at = timestamp(&record["completed_at"]);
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
        let mut summary = json!({
            "provider":cohort.provider,"model":cohort.model,"sample_kind":cohort.kind,
            "mode":cohort.mode,"effort":cohort.effort,"requested_effort":cohort.requested_effort,
            "prompt_version":cohort.prompt_version,"target_tokens":cohort.target_tokens,
            "n":self.values.len(),"total":self.total,"rejected":self.total-self.values.len(),
            "failed":self.failed,"median_tps":rate,"latest_quality":self.latest_quality,
            "latest_at":self.latest_at,"slope_ms_per_token_range":bounds,
            "last_observed_at":self.last_observed_at,
            "last_valid_at":if cohort.comparable && rate.is_some() {self.last_observed_at} else {None},
            "calibration_eligible":cohort.provider == "dot" && cohort.comparable
                && load.concurrent_tasks == Some(0) && rate.is_some(),
            "interval_crosses_zero":crossing,
            "quality_flag":if load.changed() {"load_changed"}else if crossing {"interval_crosses_zero"}else if rate.is_none(){"no_valid_sample"}else{"ok"}
        });
        if let Some(count) = load.concurrent_tasks {
            summary["concurrent_tasks"] = json!(count);
        }
        if let Some(first) = load.first_concurrent_tasks {
            summary["first_concurrent_tasks"] = json!(first);
        }
        if load.variable {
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
            && seen.insert(group.to_owned())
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
mod tests {
    use super::*;

    #[test]
    fn negative_observations_are_not_discarded() {
        let mut group = Group::default();
        let load = Load::default();
        for elapsed in [100, -20, 220] {
            group.record(
                &json!({
                    "provider":"dot","outcome":"completed","model_reported":true,
                    "sample_quality":if elapsed>0 {"ok"}else{"non_positive_delta_ms"},
                    "delta_ms":elapsed,"delta_tokens":100,"marginal_tps":if elapsed>0 {Some(100_000.0/elapsed as f64)} else {None}
                }),
                load,
            );
        }
        let cohort = Cohort::read(
            &json!({"provider":"dot","model":"m","sample_kind":"dot_progress_diff"}),
            load,
        )
        .unwrap();
        let summary = group.summary(&cohort);
        assert_eq!(summary["total"], 3);
        assert_eq!(summary["n"], 2);
        assert!(summary["median_tps"].is_null());
        assert_eq!(summary["interval_crosses_zero"], true);
    }

    #[test]
    fn separates_unknown_load_and_groups_constant_load_without_using_mixed_pairs() -> Result<()> {
        let (_temp, app) = crate::test_app()?;
        app.write(|tx| {
            for (index, (id, count, first, rate)) in [
                ("smp_old", None, None, 70.0),
                ("smp_idle", Some(0_u64), None, 90.0),
                ("smp_one", Some(1), None, 50.0),
                ("smp_two", Some(2), None, 20.0),
                ("smp_changed", Some(0), Some(2_u64), 999.0),
            ]
            .into_iter()
            .enumerate()
            {
                let mut source = json!({"sample_id":id,"sample_kind":"dot_result_long"});
                if let Some(count) = count {
                    source["concurrent_tasks"] = json!(count);
                }
                if let Some(first) = first {
                    source["first_concurrent_tasks"] = json!(first);
                }
                insert(
                    tx,
                    &source,
                    json!({
                        "provider":"dot","model":"GPT-6.3 Astra","outcome":"completed",
                        "model_reported":true,"sample_quality":"ok","marginal_tps":rate,
                    }),
                    index as u64 + 1,
                )?;
            }
            Ok(())
        })?;
        let data = app.read(|tx| samples(tx, 100))?;
        let records = data["records"].as_array().unwrap();
        assert_eq!(records.len(), 5);
        assert_eq!(records[0]["sample_id"], "smp_changed");
        assert_eq!(records[0]["first_concurrent_tasks"], 2);
        assert_eq!(records[0]["concurrent_tasks"], 0);
        assert_eq!(records[0]["marginal_tps"], 999.0);
        assert_eq!(records[4]["sample_id"], "smp_old");
        assert!(records[4].get("concurrent_tasks").is_none());
        let groups = data["summary"].as_array().unwrap();
        assert_eq!(groups.len(), 5);
        for (load, rate) in [
            (None, 70.0),
            (Some(0), 90.0),
            (Some(1), 50.0),
            (Some(2), 20.0),
        ] {
            let group = groups
                .iter()
                .find(|group| {
                    group["concurrent_tasks"].as_u64() == load
                        && group["quality_flag"] != "load_changed"
                })
                .unwrap();
            assert_eq!(group["median_tps"], rate);
            assert_eq!(group["effort"], "unknown");
            assert_eq!(group["calibration_eligible"], false);
            assert!(group["last_valid_at"].is_null());
        }
        let mixed = groups
            .iter()
            .find(|group| group["quality_flag"] == "load_changed")
            .unwrap();
        assert_eq!(mixed["n"], 0);
        assert!(mixed["median_tps"].is_null());
        Ok(())
    }

    #[test]
    fn dot_stratifies_by_verified_effort_method_long_target_and_prompt_version() -> Result<()> {
        let (_temp, app) = crate::test_app()?;
        app.write(|tx| {
            for (index, (kind, effort, version, long_target, leg_target, rate)) in [
                ("dot_result_long", "ultra", 2, 6000, 6000, 90.0),
                ("dot_result_long", "ultra", 2, 6000, 600, 110.0),
                ("dot_result_long", "ultra", 2, 7000, 600, 130.0),
                ("dot_result_long", "max", 2, 6000, 600, 150.0),
                ("dot_result_long", "ultra", 1, 6000, 600, 170.0),
                ("dot_progress_diff", "ultra", 2, 6000, 6000, 190.0),
            ]
            .into_iter()
            .enumerate()
            {
                insert(
                    tx,
                    &json!({
                        "sample_id":format!("smp_dot_{index}"),"sample_kind":kind,
                        "concurrent_tasks":0,"first_concurrent_tasks":0
                    }),
                    json!({
                        "provider":"dot","model":"gpt-6.2-sol","outcome":"completed",
                        "model_reported":true,"runtime_verified":true,"sample_quality":"ok",
                        "effort":"high","verified_effort":effort,"prompt_version":version,
                        "group_final":true,"marginal_tps":rate,"target_tokens":leg_target,
                        "long":{"target_tokens":long_target}
                    }),
                    (index + 1) as u64,
                )?;
            }
            Ok(())
        })?;
        let payload = app.read(|tx| samples(tx, 50))?;
        let groups = payload["summary"].as_array().unwrap();
        assert_eq!(groups.len(), 5);
        let merged = groups.iter().find(|group| group["n"] == 2).unwrap();
        assert_eq!(merged["target_tokens"], 6000);
        assert_eq!(merged["effort"], "ultra");
        assert_eq!(merged["median_tps"], 100.0);
        assert_eq!(merged["calibration_eligible"], true);
        assert_eq!(merged["last_valid_at"], 2);
        let old = groups
            .iter()
            .find(|group| group["prompt_version"] == 1)
            .unwrap();
        assert_eq!(old["median_tps"], 170.0);
        assert_eq!(old["calibration_eligible"], false);
        Ok(())
    }

    #[test]
    fn gemini_groups_by_observed_effort_and_keeps_raw_history() -> Result<()> {
        let (_temp, app) = crate::test_app()?;
        app.write(|tx| {
            for (index, (id, model, mode, requested, observed, rate)) in [
                ("smp_legacy", "4_carbon", None, None, None, 10.0),
                (
                    "smp_requested",
                    "carbon",
                    Some("chat"),
                    Some("low"),
                    None,
                    30.0,
                ),
                (
                    "smp_invalid",
                    "carbon",
                    Some("chat"),
                    None,
                    Some("HIGH"),
                    50.0,
                ),
                ("smp_low", "carbon", Some("chat"), None, Some("low"), 60.0),
                (
                    "smp_medium",
                    "carbon",
                    Some("chat"),
                    Some("low"),
                    Some("medium"),
                    70.0,
                ),
                (
                    "smp_high_old",
                    "4_carbon",
                    Some("chat"),
                    Some("high"),
                    Some("high"),
                    80.0,
                ),
                (
                    "smp_high_new",
                    "carbon",
                    Some("chat"),
                    None,
                    Some("high"),
                    100.0,
                ),
                ("smp_neon_old", "4_neon", None, None, None, 30.0),
                ("smp_neon_new", "neon", Some("chat"), None, None, 50.0),
                ("smp_hydrogen", "4_hydrogen", None, None, None, 7.0),
                ("smp_helium", "helium", Some("chat"), None, None, 17.0),
                (
                    "smp_task",
                    "carbon",
                    Some("task"),
                    None,
                    Some("high"),
                    200.0,
                ),
            ]
            .into_iter()
            .enumerate()
            {
                let mut record = json!({
                    "provider":"gemini_web", "model":model, "outcome":"completed",
                    "sample_quality":"ok", "steady_est_tps":rate,
                });
                for (field, value) in [
                    ("mode", mode),
                    ("requested_effort", requested),
                    ("observed_effort", observed),
                ] {
                    if let Some(value) = value {
                        record[field] = json!(value);
                    }
                }
                insert(
                    tx,
                    &json!({"sample_id":id,"sample_kind":GEMINI_STREAM}),
                    record,
                    index as u64 + 1,
                )?;
            }
            Ok(())
        })?;
        let data = app.read(|tx| samples(tx, 100))?;
        let records = data["records"].as_array().unwrap();
        let raw = |id: &str| records.iter().find(|row| row["sample_id"] == id).unwrap();
        assert_eq!(raw("smp_legacy")["model"], "4_carbon");
        assert!(raw("smp_legacy").get("mode").is_none());
        assert!(raw("smp_legacy").get("observed_effort").is_none());
        assert_eq!(raw("smp_neon_old")["model"], "4_neon");
        assert_eq!(raw("smp_hydrogen")["model"], "4_hydrogen");
        assert_eq!(raw("smp_medium")["requested_effort"], "low");
        assert_eq!(raw("smp_medium")["observed_effort"], "medium");
        assert_eq!(raw("smp_invalid")["observed_effort"], "HIGH");

        let groups = data["summary"].as_array().unwrap();
        assert_eq!(groups.len(), 8);
        for (model, mode, effort, count, median) in [
            ("carbon", "chat", "unknown", 3, 30.0),
            ("carbon", "chat", "low", 1, 60.0),
            ("carbon", "chat", "medium", 1, 70.0),
            ("carbon", "chat", "high", 2, 90.0),
            ("carbon", "task", "unknown", 1, 200.0),
            ("neon", "chat", "unknown", 2, 40.0),
            ("4_hydrogen", "chat", "unknown", 1, 7.0),
            ("helium", "chat", "unknown", 1, 17.0),
        ] {
            let group = groups
                .iter()
                .find(|row| row["model"] == model && row["mode"] == mode && row["effort"] == effort)
                .unwrap();
            assert_eq!(group["n"], count);
            assert_eq!(group["median_tps"], median);
        }
        Ok(())
    }
}
