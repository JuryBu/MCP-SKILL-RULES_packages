use crate::{Tx, gemini, ident};
use anyhow::Result;
use serde_json::{Value, json};

const PROVIDER_PREFIX: &str = "speed:provider_state:";
const MODEL_PREFIX: &str = "speed:slot_state:";
pub(crate) const FAIL_COOLDOWN_MS: u64 = 60 * 60_000;

#[derive(Default)]
pub(crate) struct SlotState {
    provider: Value,
    model: Value,
}

fn canonical_model_key(provider: &str, model: &str) -> String {
    if provider == "gemini_web"
        && let Some(name) = gemini::canonical(model).or_else(|| gemini::historical(model))
    {
        return name.to_owned();
    }
    model
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

fn provider_key(provider: &str) -> String {
    format!("{PROVIDER_PREFIX}{provider}")
}

fn model_key(provider: &str, model: &str) -> String {
    format!(
        "{MODEL_PREFIX}{provider}:{}",
        canonical_model_key(provider, model)
    )
}

impl SlotState {
    pub(crate) fn load(tx: &Tx<'_>, provider: &str, model: &str) -> Result<Self> {
        let provider_raw = tx
            .get(&provider_key(provider))?
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let model_raw = tx
            .get(&model_key(provider, model))?
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        Ok(Self {
            provider: provider_raw,
            model: model_raw,
        })
    }

    pub(crate) fn last_picked_seq(&self, slot: &str) -> u64 {
        self.provider["last_picked_seq"][slot]
            .as_u64()
            .unwrap_or_default()
    }

    pub(crate) fn model_failed_recently(&self, slot: &str, at: u64) -> bool {
        self.model["failed_until"][slot]
            .as_u64()
            .is_some_and(|until| until > at)
    }

    pub(crate) fn provider_failed_recently(&self, slot: &str, at: u64) -> bool {
        self.provider["failed_until"][slot]
            .as_u64()
            .is_some_and(|until| until > at)
    }
}

pub(crate) fn record_picked(
    tx: &mut Tx<'_>,
    provider: &str,
    model: &str,
    slot: &str,
    _at: u64,
) -> Result<()> {
    if !ident(slot) || model.trim().is_empty() {
        return Ok(());
    }
    let key = provider_key(provider);
    let mut raw = tx
        .get(&key)?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let next_seq = raw["pick_seq"].as_u64().unwrap_or_default().saturating_add(1);
    raw["pick_seq"] = json!(next_seq);
    if !raw["last_picked_seq"].is_object() {
        raw["last_picked_seq"] = json!({});
    }
    raw["last_picked_seq"][slot] = json!(next_seq);
    raw["last_slot"] = json!(slot);
    tx.put(&key, &raw)
}

fn is_non_slot_queue_failure(record: &Value) -> bool {
    matches!(
        record["skip_or_error_reason"].as_str(),
        Some(
            "dispatch_expired"
                | "ram_below_threshold"
                | "queue_not_empty"
                | "slot_busy"
                | "runner_restarted"
        )
    ) || matches!(
        record["terminal_reason"].as_str(),
        Some(
            "dispatch_expired"
                | "ram_below_threshold"
                | "queue_not_empty"
                | "slot_busy"
                | "runner_restarted"
                | "slot_changed"
                | "cancelled"
        )
    ) || record["outcome"] == "skipped"
}

fn update_failure_bucket(
    tx: &mut Tx<'_>,
    key: &str,
    slot: &str,
    succeeded: bool,
    at: u64,
) -> Result<()> {
    let mut raw = tx
        .get(key)?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if succeeded {
        let mut changed = false;
        if let Some(map) = raw["failed_until"].as_object_mut()
            && map.remove(slot).is_some()
        {
            changed = true;
        }
        if let Some(map) = raw["failed_seq"].as_object_mut()
            && map.remove(slot).is_some()
        {
            changed = true;
        }
        if changed {
            tx.put(key, &raw)?;
        }
        return Ok(());
    }
    let next_seq = raw["outcome_seq"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(1);
    raw["outcome_seq"] = json!(next_seq);
    if !raw["failed_until"].is_object() {
        raw["failed_until"] = json!({});
    }
    if !raw["failed_seq"].is_object() {
        raw["failed_seq"] = json!({});
    }
    raw["failed_until"][slot] = json!(at.saturating_add(FAIL_COOLDOWN_MS));
    raw["failed_seq"][slot] = json!(next_seq);
    tx.put(key, &raw)
}

pub(crate) fn observe_outcome(
    tx: &mut Tx<'_>,
    source: &Value,
    record: &Value,
    at: u64,
) -> Result<()> {
    if record["group_final"] != true || !record["experience_valid"].is_boolean() {
        return Ok(());
    }
    let Some(provider) = record["provider"].as_str() else {
        return Ok(());
    };
    let Some(model) = record["model"].as_str().filter(|m| !m.trim().is_empty()) else {
        return Ok(());
    };
    let Some(slot) = source["slot_id"].as_str().filter(|s| ident(s)) else {
        return Ok(());
    };
    if is_non_slot_queue_failure(record) {
        return Ok(());
    }
    let succeeded = record["experience_valid"] == true;
    update_failure_bucket(tx, &model_key(provider, model), slot, succeeded, at)?;
    update_failure_bucket(tx, &provider_key(provider), slot, succeeded, at)
}
