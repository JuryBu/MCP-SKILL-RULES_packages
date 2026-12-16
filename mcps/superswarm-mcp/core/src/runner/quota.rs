use anyhow::Result;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::Tx;

const MAX_CLOCK_SKEW_MS: u64 = 5 * 60 * 1000;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {
    plan_tier: String,
    observed_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_used_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_reset_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weekly_used_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weekly_reset_at_ms: Option<u64>,
}

fn valid_time(timestamp: u64) -> bool {
    (1..=253_402_300_799_999).contains(&timestamp)
}

fn validated(value: Value) -> Option<Observation> {
    if !value.is_object() {
        return None;
    }
    let sample: Observation = serde_json::from_value(value).ok()?;
    (matches!(
        sample.plan_tier.as_str(),
        "ultra" | "pro" | "free" | "unknown"
    ) && valid_time(sample.observed_at)
        && sample.current_used_pct.is_none_or(|percent| percent <= 100)
        && sample.weekly_used_pct.is_none_or(|percent| percent <= 100)
        && sample.current_reset_at_ms.is_none_or(valid_time)
        && sample.weekly_reset_at_ms.is_none_or(valid_time))
    .then_some(sample)
}

pub(super) fn decode<'de, Input>(input: Input) -> Result<Option<Observation>, Input::Error>
where
    Input: Deserializer<'de>,
{
    Ok(validated(Value::deserialize(input)?))
}

fn key(slot_id: &str) -> String {
    format!("runner_quota:{slot_id}")
}

pub(crate) fn latest(tx: &Tx<'_>, slot_id: &str) -> Result<Option<Observation>> {
    Ok(tx.get(&key(slot_id))?.and_then(validated))
}

pub(super) fn record(tx: &mut Tx<'_>, slot_id: &str, sample: &Observation, at: u64) -> Result<()> {
    if sample.observed_at > at.saturating_add(MAX_CLOCK_SKEW_MS)
        || latest(tx, slot_id)?.is_some_and(|previous| previous.observed_at >= sample.observed_at)
    {
        return Ok(());
    }
    if tx.get(&format!("acct:{slot_id}"))?.is_some_and(|account| {
        account["provider"] == "gemini_web" && account["principal_id"] == slot_id
    }) {
        tx.put(&key(slot_id), &serde_json::to_value(sample)?)?;
    }
    Ok(())
}
