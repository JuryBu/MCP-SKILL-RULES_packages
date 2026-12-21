use crate::{gemini, lifecycle::verified_value};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const PROVIDERS: [&str; 2] = ["dot", "gemini_web"];

pub(super) fn provider_index(record: &Value) -> Option<usize> {
    let provider = record["provider"].as_str()?;
    PROVIDERS.iter().position(|known| *known == provider)
}

pub(super) fn terminal(record: &Value) -> bool {
    matches!(
        record["status"].as_str(),
        Some("completed" | "failed" | "cancelled" | "expired")
    )
}

fn adjust_count(total: &mut u64, count: u64, remove: bool) -> Result<()> {
    *total = if remove {
        total.checked_sub(count)
    } else {
        total.checked_add(count)
    }
    .context("USAGE_TOTAL_OUT_OF_RANGE")?;
    Ok(())
}

fn adjust_sum(total: &mut u128, value: u128, remove: bool) -> Result<()> {
    *total = if remove {
        total.checked_sub(value)
    } else {
        total.checked_add(value)
    }
    .context("USAGE_TOTAL_OUT_OF_RANGE")?;
    Ok(())
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct KnownTotal {
    pub(crate) count: u64,
    sum: u128,
}

impl KnownTotal {
    fn adjust(&mut self, value: Option<u64>, remove: bool) -> Result<()> {
        if let Some(value) = value {
            adjust_count(&mut self.count, 1, remove)?;
            adjust_sum(&mut self.sum, u128::from(value), remove)?;
        }
        Ok(())
    }

    fn merge(&mut self, other: Self) -> Result<()> {
        adjust_count(&mut self.count, other.count, false)?;
        adjust_sum(&mut self.sum, other.sum, false)
    }

    pub(crate) fn value(&self) -> Option<u64> {
        if self.count == 0 {
            None
        } else {
            u64::try_from(self.sum).ok()
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Totals {
    pub(crate) records: u64,
    pub(crate) completed: u64,
    pub(crate) failed: u64,
    pub(crate) artifacts: KnownTotal,
    pub(crate) estimated_tokens: KnownTotal,
    pub(crate) bytes_in: KnownTotal,
    pub(crate) bytes_out: KnownTotal,
    pub(crate) token_floor: KnownTotal,
    claimed_millis: KnownTotal,
}

pub(super) fn claimed_millis(record: &Value) -> Option<u64> {
    record["claimed_duration_ms"].as_u64().or_else(|| {
        record["active_agent_seconds"]
            .as_f64()
            .filter(|seconds| *seconds >= 0.0)
            .map(|seconds| (seconds * 1000.0).round())
            .filter(|millis| (0.0..u64::MAX as f64).contains(millis))
            .map(|millis| millis as u64)
    })
}

impl Totals {
    fn adjust(&mut self, record: &Value, remove: bool) -> Result<()> {
        let claimed_millis = claimed_millis(record);
        adjust_count(&mut self.records, 1, remove)?;
        adjust_count(
            &mut self.completed,
            u64::from(record["status"] == "completed"),
            remove,
        )?;
        adjust_count(
            &mut self.failed,
            u64::from(record["status"] == "failed"),
            remove,
        )?;
        self.artifacts
            .adjust(record["artifact_count"].as_u64(), remove)?;
        self.estimated_tokens
            .adjust(record["estimated_cloud_tokens"]["value"].as_u64(), remove)?;
        self.bytes_in
            .adjust(record["gateway_visible_bytes_in"].as_u64(), remove)?;
        self.bytes_out
            .adjust(record["gateway_visible_bytes_out"].as_u64(), remove)?;
        self.token_floor
            .adjust(record["gateway_visible_tokens_floor"].as_u64(), remove)?;
        self.claimed_millis.adjust(claimed_millis, remove)
    }

    fn merge(&mut self, other: Self) -> Result<()> {
        adjust_count(&mut self.records, other.records, false)?;
        adjust_count(&mut self.completed, other.completed, false)?;
        adjust_count(&mut self.failed, other.failed, false)?;
        self.artifacts.merge(other.artifacts)?;
        self.estimated_tokens.merge(other.estimated_tokens)?;
        self.bytes_in.merge(other.bytes_in)?;
        self.bytes_out.merge(other.bytes_out)?;
        self.token_floor.merge(other.token_floor)?;
        self.claimed_millis.merge(other.claimed_millis)
    }

    pub(crate) fn timed_tasks(&self) -> u64 {
        self.claimed_millis.count
    }

    pub(crate) fn active_seconds(&self) -> Option<f64> {
        self.claimed_millis
            .value()
            .map(|millis| millis as f64 / 1000.0)
    }

    fn pool_view(&self) -> Value {
        json!({
            "records": self.records,
            "completed": self.completed,
            "gateway_visible_tokens_floor": self.token_floor.value(),
            "estimated_cloud_tokens": self.estimated_tokens.value(),
            "estimates": self.estimated_tokens.count,
            "active_agent_seconds": self.active_seconds(),
            "timed_tasks": self.timed_tasks(),
            "provider_quota_observation": "unknown",
        })
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct HistoryTotals {
    all: Totals,
    providers: [Totals; 2],
    models: BTreeMap<String, Totals>,
}

impl HistoryTotals {
    pub(super) fn adjust(&mut self, record: &Value, remove: bool) -> Result<()> {
        self.all.adjust(record, remove)?;
        if let Some(provider) = provider_index(record) {
            self.providers[provider].adjust(record, remove)?;
            if PROVIDERS[provider] == "gemini_web" {
                let model = verified_value(record, "model")
                    .as_str()
                    .and_then(gemini::historical)
                    .unwrap_or_default();
                let totals = self.models.entry(model.to_owned()).or_default();
                totals.adjust(record, remove)?;
                if totals.records == 0 {
                    self.models.remove(model);
                }
            }
        }
        Ok(())
    }

    pub(super) fn merge(&mut self, other: Self) -> Result<()> {
        self.all.merge(other.all)?;
        for (total, incoming) in self.providers.iter_mut().zip(other.providers) {
            total.merge(incoming)?;
        }
        for (model, total) in other.models {
            self.models.entry(model).or_default().merge(total)?;
        }
        Ok(())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.all.records == 0
    }

    pub(super) fn for_provider(self, provider: &str) -> (Totals, BTreeMap<String, Totals>) {
        let [dot, gemini] = self.providers;
        match provider {
            "dot" => (dot, BTreeMap::new()),
            "gemini_web" => (gemini, self.models),
            _ => (self.all, self.models),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Summary {
    pool: [Totals; 2],
    pub(super) calibration: Calibration,
}

impl Summary {
    pub(super) fn adjust(&mut self, record: &Value, remove: bool) -> Result<()> {
        if let Some(provider) = provider_index(record) {
            self.pool[provider].adjust(record, remove)?;
            if terminal(record) && (record["purpose"].is_null() || record["purpose"] == "business")
            {
                self.calibration.gateway.adjust(record, remove)?;
                if record["status"] == "completed" {
                    self.calibration.work[provider].adjust(record, remove)?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn pool_view(&self) -> Value {
        let [dot, gemini] = &self.pool;
        json!({"dot": dot.pool_view(), "gemini_web": gemini.pool_view()})
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Calibration {
    pub(crate) work: [Work; 2],
    pub(crate) gateway: Gateway,
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Gateway {
    bytes_in: KnownTotal,
    bytes_out: KnownTotal,
    estimated_tokens: KnownTotal,
}

impl Gateway {
    fn adjust(&mut self, record: &Value, remove: bool) -> Result<()> {
        self.bytes_in
            .adjust(record["gateway_visible_bytes_in"].as_u64(), remove)?;
        self.bytes_out
            .adjust(record["gateway_visible_bytes_out"].as_u64(), remove)?;
        self.estimated_tokens
            .adjust(record["estimated_cloud_tokens"]["value"].as_u64(), remove)
    }

    pub(crate) fn view(&self) -> Value {
        json!({
            "bytes_in": self.bytes_in.value(),
            "bytes_out": self.bytes_out.value(),
            "estimated_tokens": self.estimated_tokens.value(),
            "measured_tasks": self.estimated_tokens.count,
        })
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Work {
    pub(crate) successful_tasks: u64,
    pub(crate) timed_tasks: u64,
    seconds_by_exponent: BTreeMap<u16, u128>,
}

impl Work {
    fn adjust(&mut self, record: &Value, remove: bool) -> Result<()> {
        adjust_count(&mut self.successful_tasks, 1, remove)?;
        let Some(seconds) = record["active_agent_seconds"]
            .as_f64()
            .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
        else {
            return Ok(());
        };
        adjust_count(&mut self.timed_tasks, 1, remove)?;
        let bits = seconds.to_bits();
        let exponent = ((bits >> 52) & 0x7ff) as u16;
        let fraction = bits & ((1 << 52) - 1);
        let significand = fraction | (u64::from(exponent != 0) << 52);
        let total = self.seconds_by_exponent.entry(exponent.max(1)).or_default();
        adjust_sum(total, u128::from(significand), remove)?;
        if *total == 0 {
            self.seconds_by_exponent.remove(&exponent.max(1));
        }
        Ok(())
    }

    pub(crate) fn seconds(&self) -> Option<f64> {
        if self.successful_tasks != 0 && self.timed_tasks == 0 {
            return None;
        }
        let summed = self
            .seconds_by_exponent
            .iter()
            .fold(0.0, |sum, (exponent, significand)| {
                let scale = f64::from_bits(u64::from(*exponent) << 52);
                sum + (*significand as f64 / (1_u64 << 52) as f64) * scale
            });
        summed.is_finite().then_some(summed)
    }

    pub(crate) fn complete(&self) -> bool {
        self.timed_tasks == self.successful_tasks
    }
}
