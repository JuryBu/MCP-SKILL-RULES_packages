use crate::{Tx, ident};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const DEFAULT_HOURLY_BUDGET: u64 = 18;
pub(crate) const DEFAULT_DAILY_BUDGET: u64 = 360;
const MAX_HOURLY_BUDGET: u64 = 60;
const MAX_DAILY_BUDGET: u64 = 1440;
const HOUR_MS: u64 = 3_600_000;
const DAY_MS: u64 = 86_400_000;
const RESERVED_CRITICAL: u64 = 2;
const KEY_PREFIX: &str = "dot_event_budget:";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Priority {
    Queued,
    Critical,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Allowed,
    DeferredUntil(u64),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Bucket {
    #[serde(default)]
    stamps: Vec<u64>,
}

fn key(principal_id: &str) -> String {
    format!("{KEY_PREFIX}{principal_id}")
}

fn limits(config: &Value) -> (u64, u64) {
    let hourly = config["dot_event_hourly_budget"]
        .as_u64()
        .unwrap_or(DEFAULT_HOURLY_BUDGET)
        .min(MAX_HOURLY_BUDGET);
    let daily = config["dot_event_daily_budget"]
        .as_u64()
        .unwrap_or(DEFAULT_DAILY_BUDGET)
        .min(MAX_DAILY_BUDGET);
    (hourly, daily)
}

fn queued_cap(cap: u64) -> u64 {
    if cap == 0 {
        0
    } else if cap >= 4 {
        cap.saturating_sub(RESERVED_CRITICAL)
    } else {
        cap
    }
}

fn load_pruned(tx: &Tx<'_>, principal_id: &str, stamp: u64) -> Result<Bucket> {
    let mut bucket: Bucket = tx
        .get(&key(principal_id))?
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    let day_floor = stamp.saturating_sub(DAY_MS);
    bucket.stamps.retain(|&ts| ts > day_floor && ts <= stamp);
    bucket.stamps.sort_unstable();
    Ok(bucket)
}

fn next_slot(stamps: &[u64], cap: u64, window_ms: u64, stamp: u64) -> Option<u64> {
    if cap == 0 {
        return None;
    }
    let floor = stamp.saturating_sub(window_ms);
    let active: Vec<u64> = stamps.iter().copied().filter(|&ts| ts > floor).collect();
    if (active.len() as u64) < cap {
        return None;
    }
    let excess_index = active.len().saturating_sub(cap as usize);
    Some(
        active[excess_index]
            .saturating_add(window_ms)
            .max(stamp.saturating_add(1_000)),
    )
}

pub(crate) fn check_and_reserve(
    tx: &mut Tx<'_>,
    config: &Value,
    principal_id: &str,
    priority: Priority,
    stamp: u64,
) -> Result<Decision> {
    if !ident(principal_id) {
        return Ok(Decision::Allowed);
    }
    let (hourly_cap, daily_cap) = limits(config);
    if hourly_cap == 0 && daily_cap == 0 {
        return Ok(Decision::Allowed);
    }
    let mut bucket = load_pruned(tx, principal_id, stamp)?;
    let eff_hourly = match priority {
        Priority::Queued => queued_cap(hourly_cap),
        Priority::Critical => hourly_cap,
    };
    let eff_daily = match priority {
        Priority::Queued => queued_cap(daily_cap),
        Priority::Critical => daily_cap,
    };
    let wait_hour = next_slot(&bucket.stamps, eff_hourly, HOUR_MS, stamp);
    let wait_day = next_slot(&bucket.stamps, eff_daily, DAY_MS, stamp);
    if let Some(until) = match (wait_hour, wait_day) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    } {
        return Ok(Decision::DeferredUntil(until));
    }
    bucket.stamps.push(stamp);
    tx.put(&key(principal_id), &serde_json::to_value(&bucket)?)?;
    Ok(Decision::Allowed)
}

pub(crate) fn snapshot(
    tx: &Tx<'_>,
    config: &Value,
    principal_id: &str,
    stamp: u64,
) -> Result<Value> {
    let (hourly_cap, daily_cap) = limits(config);
    let bucket = if ident(principal_id) {
        load_pruned(tx, principal_id, stamp)?
    } else {
        Bucket::default()
    };
    let hour_floor = stamp.saturating_sub(HOUR_MS);
    let hourly_used = bucket.stamps.iter().filter(|&&ts| ts > hour_floor).count() as u64;
    let daily_used = bucket.stamps.len() as u64;
    let q_hourly = queued_cap(hourly_cap);
    let q_daily = queued_cap(daily_cap);
    let next_hour = next_slot(&bucket.stamps, q_hourly, HOUR_MS, stamp);
    let next_day = next_slot(&bucket.stamps, q_daily, DAY_MS, stamp);
    let next_available_at = match (next_hour, next_day) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    Ok(json!({
        "hourly_used": hourly_used,
        "hourly_cap": hourly_cap,
        "queued_hourly_cap": q_hourly,
        "daily_used": daily_used,
        "daily_cap": daily_cap,
        "next_available_at": next_available_at,
    }))
}
