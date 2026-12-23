use crate::{Tx, ident, now};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

const POLL_KEY_PREFIX: &str = "poll:dot:";
const POLL_META_KEY: &str = "poll:meta:liveness";
const FLUSH_INTERVAL_MS: u64 = 60_000;
const HOTSWAP_CONTINUITY_MS: u64 = 5 * 60_000;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PollRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_poll_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_subscribe_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_subscribe_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_subscribe_error_at: Option<u64>,
}

#[derive(Clone, Debug, Default)]
struct PollEntry {
    record: PollRecord,
    version: u64,
    persisted_version: u64,
    persisted_at: u64,
}

pub(crate) struct PollLedger {
    started_at: AtomicU64,
    last_meta_flush_at: AtomicU64,
    entries: Mutex<HashMap<String, PollEntry>>,
}

impl Default for PollLedger {
    fn default() -> Self {
        Self {
            started_at: AtomicU64::new(now()),
            last_meta_flush_at: AtomicU64::new(0),
            entries: Mutex::new(HashMap::new()),
        }
    }
}

impl PollLedger {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, PollEntry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn started_at(&self) -> u64 {
        self.started_at.load(Ordering::Acquire)
    }

    pub(crate) fn init_from_tx(&self, tx: &mut Tx<'_>) -> Result<()> {
        let stamp = now();
        let observed_since = match tx.get(POLL_META_KEY)? {
            Some(meta) => {
                let prev_alive = meta["last_alive_at"].as_u64().unwrap_or_default();
                let prev_since = meta["observed_since"].as_u64().unwrap_or(stamp);
                if prev_alive > 0 && stamp.saturating_sub(prev_alive) <= HOTSWAP_CONTINUITY_MS {
                    prev_since.min(stamp)
                } else {
                    stamp
                }
            }
            None => stamp,
        };
        self.started_at.store(observed_since, Ordering::Release);
        self.last_meta_flush_at.store(stamp, Ordering::Release);
        tx.put(
            POLL_META_KEY,
            &json!({
                "observed_since": observed_since,
                "last_alive_at": stamp,
            }),
        )?;

        let rows = tx.scan(POLL_KEY_PREFIX)?;
        let mut entries = self.lock();
        for (key, value) in rows {
            let Some(slot) = key.strip_prefix(POLL_KEY_PREFIX).filter(|slot| ident(slot)) else {
                continue;
            };
            let exists = tx
                .get(&format!("acct:{slot}"))?
                .is_some_and(|acct| acct["provider"] == "dot");
            if !exists {
                continue;
            }
            let Ok(record) = serde_json::from_value::<PollRecord>(value) else {
                continue;
            };
            let entry = entries.entry(slot.to_owned()).or_default();
            if entry.version == 0 {
                entry.record = record;
                // Keep persisted_at = 0 so the first fresh update after restart flushes promptly
                entry.persisted_at = 0;
            }
        }
        Ok(())
    }

    pub(crate) fn record_poll(&self, slot: &str, at: u64) {
        if !ident(slot) {
            return;
        }
        let mut entries = self.lock();
        let entry = entries.entry(slot.to_owned()).or_default();
        let updated = entry.record.last_poll_at.map_or(at, |prev| prev.max(at));
        if entry.record.last_poll_at != Some(updated) {
            entry.record.last_poll_at = Some(updated);
            entry.version = entry.version.saturating_add(1);
        }
    }

    pub(crate) fn record_subscribe_ok(&self, slot: &str, at: u64) {
        if !ident(slot) {
            return;
        }
        let mut entries = self.lock();
        let entry = entries.entry(slot.to_owned()).or_default();
        let updated = entry
            .record
            .last_subscribe_at
            .map_or(at, |prev| prev.max(at));
        let changed = entry.record.last_subscribe_at != Some(updated)
            || entry.record.last_subscribe_error.is_some()
            || entry.record.last_subscribe_error_at.is_some();
        if changed {
            entry.record.last_subscribe_at = Some(updated);
            entry.record.last_subscribe_error = None;
            entry.record.last_subscribe_error_at = None;
            entry.version = entry.version.saturating_add(1);
        }
    }

    pub(crate) fn record_subscribe_error(&self, slot: &str, attempt_at: u64, code: &str) {
        if !ident(slot) {
            return;
        }
        let mut entries = self.lock();
        let entry = entries.entry(slot.to_owned()).or_default();
        let prev_ok = entry.record.last_subscribe_at.unwrap_or_default();
        if attempt_at <= prev_ok {
            return;
        }
        let prev_err_at = entry.record.last_subscribe_error_at.unwrap_or_default();
        if attempt_at < prev_err_at {
            return;
        }
        let code = sanitize_error_code(code);
        if entry.record.last_subscribe_error.as_deref() != Some(code)
            || entry.record.last_subscribe_error_at != Some(attempt_at)
        {
            entry.record.last_subscribe_error = Some(code.to_owned());
            entry.record.last_subscribe_error_at = Some(attempt_at);
            entry.version = entry.version.saturating_add(1);
        }
    }

    pub(crate) fn snapshot_all(&self) -> BTreeMap<String, PollRecord> {
        self.lock()
            .iter()
            .map(|(slot, entry)| (slot.clone(), entry.record.clone()))
            .collect()
    }

    pub(crate) fn needs_meta_flush(&self, at: u64) -> bool {
        let last = self.last_meta_flush_at.load(Ordering::Acquire);
        last == 0 || at.saturating_sub(last) >= FLUSH_INTERVAL_MS
    }

    pub(crate) fn needs_flush(&self, at: u64) -> bool {
        self.needs_meta_flush(at)
            || self.lock().values().any(|entry| {
                entry.version > entry.persisted_version
                    && (entry.persisted_at == 0
                        || at.saturating_sub(entry.persisted_at) >= FLUSH_INTERVAL_MS)
            })
    }

    pub(crate) fn dirty_snapshot(&self, at: u64, force: bool) -> Vec<(String, u64, PollRecord)> {
        self.lock()
            .iter()
            .filter(|(_, entry)| {
                entry.version > entry.persisted_version
                    && (force
                        || entry.persisted_at == 0
                        || at.saturating_sub(entry.persisted_at) >= FLUSH_INTERVAL_MS)
            })
            .map(|(slot, entry)| (slot.clone(), entry.version, entry.record.clone()))
            .collect()
    }

    pub(crate) fn write_dirty_in_tx(
        &self,
        tx: &mut Tx<'_>,
        batch: &[(String, u64, PollRecord)],
        at: u64,
    ) -> Result<(Vec<(String, u64, bool)>, bool)> {
        let mut outcomes = Vec::with_capacity(batch.len());
        for (slot, version, incoming) in batch {
            let exists = tx
                .get(&format!("acct:{slot}"))?
                .is_some_and(|acct| acct["provider"] == "dot");
            let key = format!("{POLL_KEY_PREFIX}{slot}");
            if exists {
                let merged = match tx
                    .get(&key)?
                    .and_then(|val| serde_json::from_value::<PollRecord>(val).ok())
                {
                    Some(existing) => merge_records(existing, incoming.clone()),
                    None => incoming.clone(),
                };
                tx.put(&key, &json!(merged))?;
            } else {
                tx.del(&key)?;
            }
            outcomes.push((slot.clone(), *version, exists));
        }
        let wrote_meta = if self.needs_meta_flush(at) {
            let observed_since = self.started_at();
            let prev_alive = tx
                .get(POLL_META_KEY)?
                .and_then(|meta| meta["last_alive_at"].as_u64())
                .unwrap_or_default();
            tx.put(
                POLL_META_KEY,
                &json!({
                    "observed_since": observed_since,
                    "last_alive_at": prev_alive.max(at),
                }),
            )?;
            true
        } else {
            false
        };
        Ok((outcomes, wrote_meta))
    }

    pub(crate) fn mark_flushed(&self, outcomes: &[(String, u64, bool)], wrote_meta: bool, at: u64) {
        if wrote_meta {
            self.last_meta_flush_at.fetch_max(at, Ordering::AcqRel);
        }
        if outcomes.is_empty() {
            return;
        }
        let mut entries = self.lock();
        for (slot, written_version, exists) in outcomes {
            if !*exists {
                if let Some(entry) = entries.get(slot)
                    && entry.version == *written_version
                {
                    entries.remove(slot);
                }
                continue;
            }
            if let Some(entry) = entries.get_mut(slot)
                && entry.persisted_version < *written_version
            {
                entry.persisted_version = *written_version;
                entry.persisted_at = at;
            }
        }
    }
}

fn merge_records(existing: PollRecord, incoming: PollRecord) -> PollRecord {
    let last_poll_at = match (existing.last_poll_at, incoming.last_poll_at) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let last_subscribe_at = match (existing.last_subscribe_at, incoming.last_subscribe_at) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let best_ok = last_subscribe_at.unwrap_or_default();
    let best_err = [
        existing
            .last_subscribe_error
            .zip(existing.last_subscribe_error_at),
        incoming
            .last_subscribe_error
            .zip(incoming.last_subscribe_error_at),
    ]
    .into_iter()
    .flatten()
    .filter(|(_, err_at)| *err_at > best_ok)
    .max_by_key(|(_, err_at)| *err_at);
    let (last_subscribe_error, last_subscribe_error_at) = match best_err {
        Some((code, err_at)) => (Some(code), Some(err_at)),
        None => (None, None),
    };
    PollRecord {
        last_poll_at,
        last_subscribe_at,
        last_subscribe_error,
        last_subscribe_error_at,
    }
}

pub(crate) fn sanitize_error_code(raw: &str) -> &'static str {
    match raw {
        "challenge_failed" => "challenge_failed",
        "invalid_url" | "non_public_address" => "callback_rejected",
        "connection_failed" | "timeout" | "dns_failed" => "network_error",
        "payload_too_large" | "response_too_large" => "response_rejected",
        _ => "subscribe_failed",
    }
}
