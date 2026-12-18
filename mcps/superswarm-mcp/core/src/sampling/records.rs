use crate::{Tx, gemini, ident, notice, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const HISTORY: &str = "speed:history:";
const WINDOW: usize = 128;
pub(super) const GEMINI_STREAM: &str = "gemini_cdp_stream";

pub(super) fn gemini_sample_mode(row: &Value) -> &'static str {
    match row["mode"].as_str() {
        Some("chat") => "chat",
        Some("task") => "task",
        _ if row["mode"].is_null() && row["sample_kind"] == GEMINI_STREAM => "chat",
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

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct GeminiGroup {
    mode: &'static str,
    effort: &'static str,
}

impl GeminiGroup {
    fn read(record: &Value) -> Self {
        let mode = gemini_sample_mode(record);
        Self {
            mode,
            effort: if mode == "chat" {
                gemini_effort_bucket(&record["observed_effort"])
            } else {
                "unknown"
            },
        }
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
    pub(super) concurrent_tasks: u64,
    first_concurrent_tasks: Option<u64>,
    variable: bool,
}

impl Load {
    pub(super) fn read(value: &Value) -> Option<Self> {
        if value["load_unknown"] == true {
            return None;
        }
        let first = match value.get("first_concurrent_tasks") {
            Some(count) => Some(count.as_u64()?),
            None => None,
        };
        let concurrent_tasks = match value.get("concurrent_tasks") {
            Some(count) => count.as_u64()?,
            None if first.is_none() => 0,
            None => return None,
        };
        Some(Self {
            concurrent_tasks,
            first_concurrent_tasks: first.filter(|count| *count != concurrent_tasks),
            variable: value["load_changed"] == true,
        })
    }

    pub(super) fn changed(self) -> bool {
        self.first_concurrent_tasks.is_some() || self.variable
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
    has_legacy: bool,
}

impl Group {
    fn record(&mut self, record: &Value, load: Load) {
        let dot = record["provider"] == "dot";
        if record["pair_pending"] == true {
            return;
        }
        let quality = record["sample_quality"].as_str().unwrap_or("failed");
        if self.total == 0 {
            self.latest_at = record["completed_at"].as_u64().unwrap_or_default();
            self.latest_quality = quality.to_owned();
        }
        self.total += 1;
        self.has_legacy |= record.get("concurrent_tasks").is_none();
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
        let key = if dot {
            "marginal_tps"
        } else {
            "steady_est_tps"
        };
        if quality == "ok"
            && let Some(rate) = record[key]
                .as_f64()
                .filter(|rate| rate.is_finite() && *rate > 0.0)
        {
            self.values.push(rate);
        }
    }

    fn summary(mut self, provider: &str, model: &str, kind: &str, load: Load) -> Value {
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
            "provider":provider,"model":model,"sample_kind":kind,
            "n":self.values.len(),"total":self.total,"rejected":self.total-self.values.len(),
            "failed":self.failed,"median_tps":rate,"latest_quality":self.latest_quality,
            "latest_at":self.latest_at,"slope_ms_per_token_range":bounds,
            "interval_crosses_zero":crossing,
            "quality_flag":if load.changed() {"load_changed"}else if crossing {"interval_crosses_zero"}else if rate.is_none(){"no_valid_sample"}else{"ok"}
        });
        if !self.has_legacy {
            summary["concurrent_tasks"] = json!(load.concurrent_tasks);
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

pub(crate) fn samples(tx: &Tx<'_>, limit: usize) -> Result<Value> {
    let mut groups = BTreeMap::<(String, String, String, Option<GeminiGroup>, Load), Group>::new();
    let mut records = Vec::new();
    for (_, id) in tx.page(HISTORY, HISTORY, WINDOW)? {
        let Some(id) = id.as_str().filter(|id| ident(id)) else {
            continue;
        };
        let Some(record) = tx.get(&format!("sample:{id}"))? else {
            continue;
        };
        if record["pair_pending"] != true
            && let Some(load) = Load::read(&record)
        {
            let provider = text(&record, "provider")?;
            let raw_model = text(&record, "model")?;
            let (model, runtime) = if provider == "gemini_web" {
                (
                    gemini::historical(raw_model).map_or(raw_model, |known| known),
                    Some(GeminiGroup::read(&record)),
                )
            } else {
                (raw_model, None)
            };
            let key = (
                provider.to_owned(),
                model.to_owned(),
                text(&record, "sample_kind")?.to_owned(),
                runtime,
                load,
            );
            groups.entry(key).or_default().record(&record, load);
        }
        if records.len() < limit.min(100) {
            records.push(record);
        }
    }
    let summary = groups
        .into_iter()
        .map(|((provider, model, kind, runtime, load), group)| {
            let mut summary = group.summary(&provider, &model, &kind, load);
            if let Some(runtime) = runtime {
                summary["mode"] = json!(runtime.mode);
                summary["effort"] = json!(runtime.effort);
            }
            summary
        })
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
        let summary = group.summary("dot", "m", "dot_progress_diff", load);
        assert_eq!(summary["total"], 3);
        assert_eq!(summary["n"], 2);
        assert!(summary["median_tps"].is_null());
        assert_eq!(summary["interval_crosses_zero"], true);
    }

    #[test]
    fn keeps_legacy_idle_and_groups_constant_load_without_using_mixed_pairs() -> Result<()> {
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
        assert_eq!(groups.len(), 4);
        assert!(
            groups
                .iter()
                .all(|group| group.get("mode").is_none() && group.get("effort").is_none())
        );
        assert!(groups[0].get("concurrent_tasks").is_none());
        assert_eq!(groups[0]["median_tps"], 80.0);
        assert_eq!(groups[1]["quality_flag"], "load_changed");
        assert_eq!(groups[1]["n"], 0);
        assert!(groups[1]["median_tps"].is_null());
        assert_eq!(groups[2]["concurrent_tasks"], 1);
        assert_eq!(groups[2]["median_tps"], 50.0);
        assert_eq!(groups[3]["concurrent_tasks"], 2);
        assert_eq!(groups[3]["median_tps"], 20.0);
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
