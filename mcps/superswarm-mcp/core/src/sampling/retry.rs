use crate::{Tx, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::fmt;

const LEGACY_TICKETS: &str = "speed:retryable";
const TICKETS: &str = "speed:retryable:v2";
const SHORT_STREAK: &str = "speed:gemini:unknown_short_streak";
const WINDOW_MS: u64 = 15 * 60_000;
const COOLDOWN_MS: u64 = 60_000;

#[cfg(test)]
mod tests;

#[derive(Debug)]
pub(super) struct Cooldown {
    pub(super) retry_after_sec: u64,
}

impl fmt::Display for Cooldown {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SAMPLE_RETRY_COOLDOWN")
    }
}

impl std::error::Error for Cooldown {}

pub(super) fn reset(tx: &mut Tx<'_>) -> Result<()> {
    if tx.get(SHORT_STREAK)?.is_some() {
        tx.del(SHORT_STREAK)?;
    }
    Ok(())
}

pub(super) fn record_short(tx: &mut Tx<'_>) -> Result<bool> {
    let count = match tx.get(SHORT_STREAK)? {
        None => 0,
        Some(value) => value.as_u64().unwrap_or(2),
    };
    if count >= 2 {
        return Ok(true);
    }
    tx.put(SHORT_STREAK, &json!(count + 1))?;
    if count == 1
        && let Some(mut tickets) = tx.get(TICKETS)?
        && let Some(entries) = tickets.as_object_mut()
    {
        entries.retain(|_, ticket| ticket["unknown_short"] != true);
        tx.put(TICKETS, &tickets)?;
    }
    Ok(count == 1)
}

pub(super) fn issue(
    tx: &mut Tx<'_>,
    source: &Value,
    record: &Value,
    at: u64,
    short: bool,
) -> Result<bool> {
    let Some(created) = source["created_at"]
        .as_u64()
        .filter(|created| *created <= at)
    else {
        return Ok(false);
    };
    let expires = created.saturating_add(WINDOW_MS);
    let ready = at.saturating_add(COOLDOWN_MS);
    if ready >= expires {
        return Ok(false);
    }
    let group = text(source, "sample_group_id")?;
    let mut tickets = tx.get(TICKETS)?.unwrap_or_else(|| json!({}));
    if let Some(entries) = tickets.as_object_mut() {
        entries.retain(|_, ticket| ticket["expires_at"].as_u64().is_some_and(|end| end > at));
    }
    tickets[group] = json!({
        "provider":record["provider"], "model":record["model"], "effort":record["requested_effort"],
        "kind":source["sample_kind"], "target":record["target_tokens"],
        "max_duration_sec":source["max_duration_sec"], "unknown_short":short,
        "not_before_at":ready, "expires_at":expires
    });
    tx.put(TICKETS, &tickets)?;
    Ok(true)
}

fn legacy_window(tx: &Tx<'_>, parent: &str, expires: u64) -> Result<(u64, u64)> {
    let finished = expires
        .checked_sub(WINDOW_MS)
        .ok_or_else(|| anyhow::anyhow!("SAMPLE_RETRY_NOT_ALLOWED"))?;
    let prefix = format!("{}{:020}:", super::records::HISTORY, u64::MAX - finished);
    for (_, id) in tx.scan(&prefix)? {
        if let Some(id) = id.as_str()
            && let Some(row) = tx.get(&format!("sample:{id}"))?
            && row["sample_group_id"] == parent
            && row["retry_eligible"] == true
            && row["retry_of_group_id"].is_null()
            && row["completed_at"] == finished
            && let Some(created) = row["created_at"].as_u64()
            && created <= finished
        {
            return Ok((
                finished.saturating_add(COOLDOWN_MS),
                created.saturating_add(WINDOW_MS),
            ));
        }
    }
    anyhow::bail!("SAMPLE_RETRY_NOT_ALLOWED")
}

pub(super) fn consume(tx: &mut Tx<'_>, parent: &str, sample: &Value, at: u64) -> Result<()> {
    let mut key = TICKETS;
    let mut tickets = tx.get(key)?.unwrap_or_default();
    if tickets.get(parent).is_none() {
        key = LEGACY_TICKETS;
        tickets = tx.get(key)?.unwrap_or_default();
    }
    let ticket = &tickets[parent];
    let Some(expires) = ticket["expires_at"].as_u64() else {
        anyhow::bail!("SAMPLE_RETRY_NOT_ALLOWED");
    };
    ensure!(
        at < expires
            && sample["provider"] == "gemini_web"
            && ticket["provider"] == sample["provider"]
            && ticket["kind"] == sample["sample_kind"]
            && ticket["model"] == sample["requested_model"]
            && ticket["effort"] == sample["requested_effort"]
            && ticket["target"] == sample["target_tokens"]
            && ticket["max_duration_sec"].as_u64().unwrap_or(180)
                == sample["max_duration_sec"].as_u64().unwrap_or(180),
        "SAMPLE_RETRY_NOT_ALLOWED"
    );
    let ready = if key == LEGACY_TICKETS {
        let (ready, limit) = legacy_window(tx, parent, expires)?;
        ensure!(at < limit && ready < limit, "SAMPLE_RETRY_NOT_ALLOWED");
        ready
    } else {
        ticket["not_before_at"]
            .as_u64()
            .ok_or_else(|| anyhow::anyhow!("SAMPLE_RETRY_NOT_ALLOWED"))?
    };
    if at < ready {
        return Err(Cooldown {
            retry_after_sec: (ready - at).div_ceil(1000),
        }
        .into());
    }
    if let Some(entries) = tickets.as_object_mut() {
        entries.remove(parent);
    }
    tx.put(key, &tickets)
}
