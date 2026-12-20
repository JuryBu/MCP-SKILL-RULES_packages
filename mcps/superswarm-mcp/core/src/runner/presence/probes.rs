use std::{cmp::Reverse, collections::HashSet};

use anyhow::Result;
use serde_json::{Value, json};

use crate::{Tx, lifecycle, phase};

use super::super::LeaseReport;
use super::{LeaseRef, PageHold, Policy, Runner, Slot, account_enabled, lease};

const MIN_IDLE_MS: u64 = 90_000;
const REGULAR_INTERVAL_MS: u64 = 180_000;
const WAITING_INTERVAL_MS: u64 = 300_000;
const MAX_PROBES: u64 = 2;

pub(super) struct Candidate {
    lease: LeaseRef,
    slot_id: String,
    idle_ms: u64,
    due_at: u64,
}

impl Candidate {
    fn priority(&self) -> (u64, Reverse<u64>, &str) {
        (self.due_at, Reverse(self.idle_ms), &self.lease.task_id)
    }

    pub(super) fn consider(
        best: &mut Option<Self>,
        tx: &Tx<'_>,
        runner: &Runner,
        task: &Value,
        hold: &PageHold,
        slot_id: &str,
        at: u64,
    ) {
        if hold.page_open
            || hold.open_requested
            || !hold.has_chat_url
            || hold.lease.lease_generation == 0
            || task["mode"] != "task"
            || phase(task) != "claimed_by_model"
            || !task["lease_expires_at"]
                .as_u64()
                .is_some_and(|end| end > at)
            || tx.file_busy(task)
        {
            return;
        }
        let Some(last_activity) =
            lifecycle::last_activity_at(task).or_else(|| task["claimed_at"].as_u64())
        else {
            return;
        };
        let idle_ms = at.saturating_sub(last_activity);
        let last_probe_at = task["last_approval_probe_at"].as_u64();
        let interval = probe_interval(task, hold.lease.lease_generation);
        let due_at = last_activity
            .saturating_add(MIN_IDLE_MS)
            .max(last_probe_at.map_or(0, |last| last.saturating_add(interval)));
        if idle_ms < MIN_IDLE_MS
            || last_probe_at.is_some_and(|last| at.saturating_sub(last) < interval)
            || best.as_ref().is_some_and(|candidate| {
                (due_at, Reverse(idle_ms), hold.lease.task_id.as_str()) >= candidate.priority()
            })
            || !lease::next_steer(task).is_ok_and(|next| next.is_none())
            || !lease::reopen_in_progress(task, runner, at).is_ok_and(|opening| !opening)
        {
            return;
        }
        *best = Some(Self {
            lease: hold.lease.clone(),
            slot_id: slot_id.to_owned(),
            idle_ms,
            due_at,
        });
    }
}

fn probe_interval(task: &Value, generation: u64) -> u64 {
    let approval = &task["runner_approval"];
    if approval["lease_generation"] == generation {
        match approval["outcome"].as_str() {
            Some("waiting_approval") => return WAITING_INTERVAL_MS,
            Some("auto_approved") => return MIN_IDLE_MS,
            _ => {}
        }
    }
    REGULAR_INTERVAL_MS
}

pub(super) struct Batch<'reports> {
    candidates: Vec<Candidate>,
    open_reports: HashSet<(&'reports str, u64)>,
    reported_open_slots: HashSet<&'reports str>,
    reported_open: u64,
    counter_open: u64,
    unreported_open: u64,
    opening: u64,
    limit: u64,
}

impl<'reports> Batch<'reports> {
    pub(super) fn new(
        runner: &Runner,
        policy: &Policy,
        at: u64,
        reports: &'reports [LeaseReport],
        reported_open: u64,
    ) -> Option<Self> {
        let limit = runner.max_browser_pages.min(policy.max_pages);
        let counter_open = runner.counters.browser_active_pages;
        if !policy.early_close_verified
            || runner.drain
            || !runner.admitted(at)
            || counter_open.max(reported_open) >= limit
        {
            return None;
        }
        let mut open_reports = HashSet::new();
        let mut reported_open_slots = HashSet::new();
        for report in reports
            .iter()
            .filter(|report| report.page_open == Some(true))
        {
            open_reports.insert((report.lease.task_id.as_str(), report.lease.lease_generation));
            if let Some(slot_id) = report.slot_id.as_deref() {
                reported_open_slots.insert(slot_id);
            }
        }
        Some(Self {
            candidates: Vec::new(),
            open_reports,
            reported_open_slots,
            reported_open,
            counter_open,
            unreported_open: 0,
            opening: 0,
            limit,
        })
    }

    fn capacity(&self) -> usize {
        let occupied = (self.reported_open + self.unreported_open).max(self.counter_open);
        self.limit
            .saturating_sub(occupied + self.opening)
            .min(MAX_PROBES) as usize
    }

    pub(super) fn can_consider(&self, slot_id: &str) -> bool {
        self.capacity() > 0 && !self.reported_open_slots.contains(slot_id)
    }

    pub(super) fn record_slot(
        &mut self,
        slot: &Slot,
        candidate: Option<Candidate>,
        inspecting: bool,
    ) {
        let mut busy = false;
        for hold in &slot.holds {
            let reported = self
                .open_reports
                .contains(&(hold.lease.task_id.as_str(), hold.lease.lease_generation));
            self.unreported_open += u64::from(hold.page_open && !reported);
            self.opening += u64::from(hold.open_requested && !hold.page_open);
            busy |= hold.page_open || hold.open_requested || reported;
        }
        if inspecting && !busy {
            self.unreported_open += 1;
        }
        if !busy
            && !inspecting
            && let Some(candidate) = candidate
        {
            self.candidates.push(candidate);
        }
    }

    pub(super) fn exclude_slot(&mut self, slot_id: &str) {
        self.candidates
            .retain(|candidate| candidate.slot_id != slot_id);
    }

    pub(super) fn dispatch(
        mut self,
        tx: &mut Tx<'_>,
        session_gen: u64,
        heartbeat_seq: u64,
        at: u64,
    ) -> Result<Vec<Value>> {
        let capacity = self.capacity();
        if capacity == 0 {
            return Ok(Vec::new());
        }
        self.candidates
            .sort_by(|first, second| first.priority().cmp(&second.priority()));
        let mut directives = Vec::new();
        for candidate in self.candidates {
            if directives.len() == capacity {
                break;
            }
            if account_enabled(tx, &candidate.slot_id, at)?.is_none() {
                continue;
            }
            let key = format!("task:{}", candidate.lease.task_id);
            let mut task = tx.require(&key)?;
            let first = task["last_approval_probe_at"].is_null();
            if task["policy_refusal_count"] == 1
                && task["last_approval_probe_at"] != task["runner_approval"]["at"]
            {
                task["policy_refusal_count"] = json!(0);
            }
            task["last_approval_probe_at"] = json!(at);
            task["approval_probe_pending"] = json!({
                "session_gen": session_gen,
                "heartbeat_seq": heartbeat_seq, "first":first,
                "lease_generation": candidate.lease.lease_generation,
                "at": at,
                "message_seq": task["message_seq"].as_u64().unwrap_or_default()
            });
            tx.put(&key, &task)?;
            directives.push(json!({
                "task_id": candidate.lease.task_id,
                "lease_generation": candidate.lease.lease_generation,
                "slot_id": candidate.slot_id,
                "idle_sec": candidate.idle_ms / 1000
            }));
        }
        Ok(directives)
    }
}

#[cfg(test)]
mod tests;
