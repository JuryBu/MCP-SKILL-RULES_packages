use crate::{Tx, ident, notice, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const HISTORY: &str = "speed:history:";
const WINDOW: usize = 128;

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
    record["completed_at"] = json!(at);
    record["event_id"] = json!(format!("sample:{id}"));
    record["tokenizer_version"] = json!("tok_est_v1");
    tx.put(&key, &record)?;
    tx.put(&format!("{HISTORY}{:020}:{id}", u64::MAX - at), &json!(id))?;
    notice::enqueue_sample(tx, id, &record)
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
}

impl Group {
    fn record(&mut self, record: &Value) {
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
        if record["outcome"] != "completed" {
            self.failed += 1;
            return;
        }
        if dot && record["model_reported"] != true {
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

    fn summary(mut self, provider: &str, model: &str, kind: &str) -> Value {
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
        json!({
            "provider":provider,"model":model,"sample_kind":kind,
            "n":self.values.len(),"total":self.total,"rejected":self.total-self.values.len(),
            "failed":self.failed,"median_tps":rate,"latest_quality":self.latest_quality,
            "latest_at":self.latest_at,"slope_ms_per_token_range":bounds,
            "interval_crosses_zero":crossing,
            "quality_flag":if crossing {"interval_crosses_zero"}else if rate.is_none(){"no_valid_sample"}else{"ok"}
        })
    }
}

pub(crate) fn samples(tx: &Tx<'_>, limit: usize) -> Result<Value> {
    let mut groups = BTreeMap::<(String, String, String), Group>::new();
    let mut records = Vec::new();
    for (_, id) in tx.page(HISTORY, HISTORY, WINDOW)? {
        let Some(id) = id.as_str().filter(|id| ident(id)) else {
            continue;
        };
        let Some(record) = tx.get(&format!("sample:{id}"))? else {
            continue;
        };
        let key = (
            text(&record, "provider")?.to_owned(),
            text(&record, "model")?.to_owned(),
            text(&record, "sample_kind")?.to_owned(),
        );
        if record["pair_pending"] != true {
            groups.entry(key).or_default().record(&record);
        }
        if records.len() < limit.min(100) {
            records.push(record);
        }
    }
    let summary = groups
        .into_iter()
        .map(|((provider, model, kind), group)| group.summary(&provider, &model, &kind))
        .collect::<Vec<_>>();
    Ok(json!({"ok":true,"records":records,"summary":summary,"summary_window":WINDOW}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negative_observations_are_not_discarded() {
        let mut group = Group::default();
        for elapsed in [100, -20, 220] {
            group.record(&json!({
                "provider":"dot","outcome":"completed","model_reported":true,
                "sample_quality":if elapsed>0 {"ok"}else{"non_positive_delta_ms"},
                "delta_ms":elapsed,"delta_tokens":100,"marginal_tps":if elapsed>0 {Some(100_000.0/elapsed as f64)} else {None}
            }));
        }
        let summary = group.summary("dot", "m", "dot_progress_diff");
        assert_eq!(summary["total"], 3);
        assert_eq!(summary["n"], 2);
        assert!(summary["median_tps"].is_null());
        assert_eq!(summary["interval_crosses_zero"], true);
    }
}
