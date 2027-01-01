use super::{PollRecord, avoid_until, diagnosis, recommended, reprobe_failures};
use crate::{App, Tx, ident, now};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Mutex, MutexGuard, PoisonError};

const DIAG_SLOTS_KEY: &str = "dot_diag:slots:v1";
const DIAG_EVENTS_KEY: &str = "dot_diag:events:v1";
const MAX_EVENTS: usize = 400;
const MAX_SLOTS: usize = 64;
const MAX_SEEN_FIRST_REPORTS: usize = 512;
const FLUSH_INTERVAL_MS: u64 = 60_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct SlotCounters {
    #[serde(default)]
    pub(crate) bells_enqueued: u64,
    #[serde(default)]
    pub(crate) bells_coalesced: u64,
    #[serde(default)]
    pub(crate) bells_budget_deferred: u64,
    #[serde(default)]
    pub(crate) bells_sent_2xx: u64,
    #[serde(default)]
    pub(crate) bells_failed: u64,
    #[serde(default)]
    pub(crate) polls_observed: u64,
    #[serde(default)]
    pub(crate) claims_observed: u64,
    #[serde(default)]
    pub(crate) first_reports: u64,
    #[serde(default)]
    pub(crate) rerouted_unclaimed: u64,
    #[serde(default)]
    pub(crate) rerouted_stalled: u64,
    #[serde(default)]
    pub(crate) expired_unclaimed: u64,
    #[serde(default)]
    pub(crate) suspect_marked: u64,
    #[serde(default)]
    pub(crate) reprobe_recovered: u64,
    #[serde(default)]
    pub(crate) sub_verified: u64,
    #[serde(default)]
    pub(crate) sub_410: u64,
    #[serde(default)]
    pub(crate) wake_triggered: u64,
    #[serde(default)]
    pub(crate) wake_failed: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_bell_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_bell_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_claim_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_first_report_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_reroute_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_recovery_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_wake_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_wake_detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct DiagEvent {
    pub(crate) at_ms: u64,
    pub(crate) slot: String,
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) detail: Option<String>,
}

#[derive(Default)]
struct DiagState {
    slots: BTreeMap<String, SlotCounters>,
    events: VecDeque<DiagEvent>,
    seen_first_reports: VecDeque<String>,
    version: u64,
    persisted_version: u64,
    persisted_at: u64,
}

#[derive(Default)]
pub(crate) struct DotDiagnostics {
    state: Mutex<DiagState>,
}

impl DotDiagnostics {
    fn lock(&self) -> MutexGuard<'_, DiagState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn init_from_tx(&self, tx: &Tx<'_>) -> Result<()> {
        let mut state = self.lock();
        if let Some(raw) = tx.get(DIAG_SLOTS_KEY)?
            && let Ok(slots) = serde_json::from_value::<BTreeMap<String, SlotCounters>>(raw)
        {
            state.slots = slots;
        }
        if let Some(raw) = tx.get(DIAG_EVENTS_KEY)?
            && let Ok(events) = serde_json::from_value::<VecDeque<DiagEvent>>(raw)
        {
            state.events = events;
            while state.events.len() > MAX_EVENTS {
                state.events.pop_front();
            }
        }
        state.persisted_version = state.version;
        state.persisted_at = now();
        Ok(())
    }

    pub(crate) fn record(
        &self,
        slot: &str,
        kind: &str,
        task_id: Option<&str>,
        detail: Option<&str>,
        at: u64,
    ) {
        if !ident(slot) {
            return;
        }
        let mut state = self.lock();
        if kind == "first_report"
            && let Some(tid) = task_id
        {
            let dedup_key = match detail {
                Some(lease_gen) => format!("{slot}:{tid}:{lease_gen}"),
                None => format!("{slot}:{tid}"),
            };
            if state.seen_first_reports.iter().any(|k| k == &dedup_key) {
                return;
            }
            if state.seen_first_reports.len() >= MAX_SEEN_FIRST_REPORTS {
                state.seen_first_reports.pop_front();
            }
            state.seen_first_reports.push_back(dedup_key);
        }
        if !state.slots.contains_key(slot) && state.slots.len() >= MAX_SLOTS {
            if let Some(evict) = state
                .slots
                .iter()
                .min_by_key(|(_, c)| {
                    c.last_bell_at
                        .unwrap_or(0)
                        .max(c.last_claim_at.unwrap_or(0))
                        .max(c.last_first_report_at.unwrap_or(0))
                        .max(c.last_reroute_at.unwrap_or(0))
                })
                .map(|(k, _)| k.clone())
            {
                state.slots.remove(&evict);
            }
        }
        let entry = state.slots.entry(slot.to_owned()).or_default();
        let mut log_event = true;
        match kind {
            "bell_enqueued" => {
                entry.bells_enqueued = entry.bells_enqueued.saturating_add(1);
                entry.last_bell_at = Some(at);
                entry.last_bell_status = Some("queued_local".into());
                log_event = false;
            }
            "bell_coalesced" => {
                entry.bells_coalesced = entry.bells_coalesced.saturating_add(1);
            }
            "bell_budget_deferred" => {
                entry.bells_budget_deferred = entry.bells_budget_deferred.saturating_add(1);
                entry.last_bell_status = Some("budget_deferred".into());
            }
            "bell_sent_2xx" => {
                entry.bells_sent_2xx = entry.bells_sent_2xx.saturating_add(1);
                entry.last_bell_at = Some(at);
                entry.last_bell_status = Some("delivered_2xx".into());
            }
            "bell_failed" => {
                entry.bells_failed = entry.bells_failed.saturating_add(1);
                entry.last_bell_status = Some(
                    detail
                        .map(|d| format!("failed:{d}"))
                        .unwrap_or_else(|| "failed".into()),
                );
            }
            "list_polled" => {
                entry.polls_observed = entry.polls_observed.saturating_add(1);
                log_event = false;
            }
            "task_claimed" => {
                entry.claims_observed = entry.claims_observed.saturating_add(1);
                entry.last_claim_at = Some(at);
                entry.last_bell_status = Some("claimed".into());
            }
            "first_report" => {
                entry.first_reports = entry.first_reports.saturating_add(1);
                entry.last_first_report_at = Some(at);
                log_event = false;
            }
            "rerouted_unclaimed" => {
                entry.rerouted_unclaimed = entry.rerouted_unclaimed.saturating_add(1);
                entry.last_reroute_at = Some(at);
                entry.last_bell_status = Some("rerouted_unclaimed".into());
            }
            "rerouted_stalled" => {
                entry.rerouted_stalled = entry.rerouted_stalled.saturating_add(1);
                entry.last_reroute_at = Some(at);
                entry.last_bell_status = Some("rerouted_stalled".into());
            }
            "expired_unclaimed" => {
                entry.expired_unclaimed = entry.expired_unclaimed.saturating_add(1);
                entry.last_bell_status = Some("expired_unclaimed".into());
            }
            "suspect_marked" => {
                entry.suspect_marked = entry.suspect_marked.saturating_add(1);
            }
            "reprobe_recovered" => {
                entry.reprobe_recovered = entry.reprobe_recovered.saturating_add(1);
                entry.last_recovery_at = Some(at);
            }
            "sub_verified" => {
                entry.sub_verified = entry.sub_verified.saturating_add(1);
            }
            "sub_410" => {
                entry.sub_410 = entry.sub_410.saturating_add(1);
                entry.last_bell_status = Some("deactivated_410".into());
            }
            "wake_triggered" => {
                entry.wake_triggered = entry.wake_triggered.saturating_add(1);
                entry.last_wake_at = Some(at);
                entry.last_wake_detail = detail.map(truncate_detail);
            }
            "wake_failed" => {
                entry.wake_failed = entry.wake_failed.saturating_add(1);
                entry.last_wake_at = Some(at);
                entry.last_wake_detail = detail.map(truncate_detail);
            }
            _ => {}
        }
        if log_event {
            if state.events.len() >= MAX_EVENTS {
                state.events.pop_front();
            }
            state.events.push_back(DiagEvent {
                at_ms: at,
                slot: slot.to_owned(),
                kind: kind.to_owned(),
                task_id: task_id.map(str::to_owned),
                detail: detail.map(truncate_detail),
            });
        }
        state.version = state.version.saturating_add(1);
    }

    pub(crate) fn needs_flush(&self, at: u64) -> bool {
        let state = self.lock();
        state.version > state.persisted_version
            && (state.persisted_at == 0 || at.saturating_sub(state.persisted_at) >= FLUSH_INTERVAL_MS)
    }

    pub(crate) fn dirty_snapshot(
        &self,
        at: u64,
        force: bool,
    ) -> Option<(u64, BTreeMap<String, SlotCounters>, VecDeque<DiagEvent>)> {
        let state = self.lock();
        if state.version <= state.persisted_version {
            return None;
        }
        if !force
            && state.persisted_at > 0
            && at.saturating_sub(state.persisted_at) < FLUSH_INTERVAL_MS
        {
            return None;
        }
        Some((state.version, state.slots.clone(), state.events.clone()))
    }

    pub(crate) fn write_snapshot_in_tx(
        tx: &mut Tx<'_>,
        slots: &BTreeMap<String, SlotCounters>,
        events: &VecDeque<DiagEvent>,
    ) -> Result<()> {
        tx.put(DIAG_SLOTS_KEY, &serde_json::to_value(slots)?)?;
        tx.put(DIAG_EVENTS_KEY, &serde_json::to_value(events)?)?;
        Ok(())
    }

    pub(crate) fn mark_flushed(&self, version: u64, at: u64) {
        let mut state = self.lock();
        if state.persisted_version < version {
            state.persisted_version = version;
            state.persisted_at = at;
        }
    }

    pub(crate) fn report(&self, app: &App, hours: u64, limit: usize) -> Result<Value> {
        let at = now();
        let hours = hours.clamp(1, 24 * 30);
        let limit = limit.clamp(1, MAX_EVENTS);
        let floor = at.saturating_sub(hours.saturating_mul(3_600_000));
        let (counters_map, all_events) = {
            let state = self.lock();
            (state.slots.clone(), state.events.clone())
        };
        let polls = app.dot_polls.snapshot_all();
        let started_at = app.dot_polls.started_at();

        app.read(|tx| {
            let mut slot_rows = Vec::new();
            let mut total_enqueued = 0u64;
            let mut total_coalesced = 0u64;
            let mut total_sent = 0u64;
            let mut total_failed = 0u64;
            let mut total_budget_deferred = 0u64;
            let mut total_claims = 0u64;
            let mut total_rerouted_unclaimed = 0u64;
            let mut total_rerouted_stalled = 0u64;
            let mut total_expired = 0u64;
            let mut total_recovered = 0u64;
            let mut healthy_slots = 0u64;
            let mut total_slots = 0u64;

            for (key, account) in tx.scan("acct:")? {
                if account["provider"] != "dot" {
                    continue;
                }
                let Some(slot) = key.strip_prefix("acct:").filter(|s| ident(s)) else {
                    continue;
                };
                total_slots += 1;
                let sub = crate::events::slot_subscription_health(tx, slot, at)?;
                let live = sub["live"] == true;
                let poll: Option<&PollRecord> = polls.get(slot);
                let diag = diagnosis(&account, live, poll, started_at, at);
                if diag == "healthy" && account["enabled"] == true {
                    healthy_slots += 1;
                }
                let budget = crate::events::budget::snapshot(tx, &app.config, slot, at)?;
                let c = counters_map.get(slot).cloned().unwrap_or_default();
                total_enqueued = total_enqueued.saturating_add(c.bells_enqueued);
                total_coalesced = total_coalesced.saturating_add(c.bells_coalesced);
                total_sent = total_sent.saturating_add(c.bells_sent_2xx);
                total_failed = total_failed.saturating_add(c.bells_failed);
                total_budget_deferred = total_budget_deferred.saturating_add(c.bells_budget_deferred);
                total_claims = total_claims.saturating_add(c.claims_observed);
                total_rerouted_unclaimed = total_rerouted_unclaimed.saturating_add(c.rerouted_unclaimed);
                total_rerouted_stalled = total_rerouted_stalled.saturating_add(c.rerouted_stalled);
                total_expired = total_expired.saturating_add(c.expired_unclaimed);
                total_recovered = total_recovered.saturating_add(c.reprobe_recovered);

                let until = avoid_until(&account);
                let wake_last = tx
                    .get(&format!("dot_wake_last:{slot}"))?
                    .and_then(|v| v.as_u64());
                slot_rows.push(json!({
                    "slot": slot,
                    "queue": account["queue"],
                    "enabled": account["enabled"],
                    "diagnosis": diag,
                    "live_subscription": live,
                    "subscription_expires_at": sub["expires_at"],
                    "suspected": recommended(&account, at) && until > at,
                    "suspect_until": if recommended(&account, at) { json!(until) } else { Value::Null },
                    "reprobe_failures": reprobe_failures(&account),
                    "last_poll_at": poll.and_then(|r| r.last_poll_at),
                    "last_subscribe_at": poll.and_then(|r| r.last_subscribe_at),
                    "last_subscribe_error": poll.and_then(|r| r.last_subscribe_error.as_deref()),
                    "event_budget": budget,
                    "last_wake_at": wake_last.or(c.last_wake_at),
                    "wake": super::wake::status(tx, &app.config, slot, at)?,
                    "counters": c,
                }));
            }

            let mut window_counts: BTreeMap<String, u64> = BTreeMap::new();
            let mut recent = Vec::new();
            for ev in all_events.iter().rev() {
                if ev.at_ms >= floor {
                    *window_counts.entry(ev.kind.clone()).or_default() += 1;
                    if recent.len() < limit {
                        recent.push(ev.clone());
                    }
                }
            }

            let total_attempts = total_enqueued.saturating_add(total_coalesced);
            let coalesce_saved_pct = if total_attempts > 0 {
                (total_coalesced as f64 * 1000.0 / total_attempts as f64).round() / 10.0
            } else {
                0.0
            };

            Ok(json!({
                "ok": true,
                "generated_at": at,
                "observed_since": started_at,
                "window_hours": hours,
                "summary": {
                    "total_slots": total_slots,
                    "healthy_slots": healthy_slots,
                    "bells_enqueued": total_enqueued,
                    "bells_coalesced": total_coalesced,
                    "coalesce_saved_pct": coalesce_saved_pct,
                    "bells_budget_deferred": total_budget_deferred,
                    "bells_sent_2xx": total_sent,
                    "bells_failed": total_failed,
                    "claims_observed": total_claims,
                    "rerouted_unclaimed": total_rerouted_unclaimed,
                    "rerouted_stalled": total_rerouted_stalled,
                    "expired_unclaimed": total_expired,
                    "reprobe_recovered": total_recovered,
                    "window_event_counts": window_counts,
                },
                "slots": slot_rows,
                "recent_events": recent,
            }))
        })
    }
}

fn truncate_detail(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.chars().count() <= 160 {
        trimmed.to_owned()
    } else {
        let head: String = trimmed.chars().take(157).collect();
        format!("{head}...")
    }
}
