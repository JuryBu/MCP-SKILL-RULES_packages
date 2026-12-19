use crate::{phase, workspace::IoEffect};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

mod read_usage;
pub(super) use read_usage::finish_read;
pub(crate) use read_usage::{ReadChanges, ReadLedger};

const MAX_WINDOW_MS: u64 = 300_000;
const MAX_CREDIT_MS: u64 = 1_800_000;
const READ_CHECKPOINT_MS: u64 = 30_000;

#[derive(Deserialize, Serialize)]
struct Budget {
    #[serde(rename = "gen")]
    generation: u64,
    last_at: Option<u64>,
    window_ms: u64,
    left_ms: u64,
}

impl Budget {
    fn new(generation: u64, lifetime: u64) -> Self {
        Self {
            generation,
            last_at: None,
            window_ms: lifetime.min(MAX_WINDOW_MS),
            left_ms: lifetime.min(MAX_CREDIT_MS),
        }
    }

    fn stored(task: &Value) -> Option<Self> {
        let state = task.get("ws_io")?;
        let activity = state.get("last_at")?;
        if !activity.is_null() && !activity.is_u64() {
            return None;
        }
        let budget: Self = serde_json::from_value(state.clone()).ok()?;
        (budget.generation != 0
            && task["lease_generation"].as_u64() == Some(budget.generation)
            && (30_000..=MAX_WINDOW_MS).contains(&budget.window_ms)
            && budget.left_ms <= MAX_CREDIT_MS)
            .then_some(budget)
    }

    fn for_live_lease(task: &Value, at: u64, deadline: u64) -> Option<Self> {
        if task.get("ws_io").is_some() {
            return Self::stored(task);
        }
        let generation = task["lease_generation"]
            .as_u64()
            .filter(|generation| *generation != 0)?;
        let claimed_at = task["claimed_at"].as_u64()?;
        let last_renewal = task["last_heartbeat_at"]
            .as_u64()
            .unwrap_or(claimed_at)
            .max(claimed_at);
        let lifetime = deadline.checked_sub(last_renewal)?;
        (phase(task) == "claimed_by_model"
            && last_renewal <= at
            && at < deadline
            && (30_000..=super::MAX_LEASE_SECONDS * 1000).contains(&lifetime))
        .then(|| Self::new(generation, lifetime))
    }

    fn touch(&mut self, at: u64) {
        self.last_at = Some(self.last_at.unwrap_or(at).max(at));
    }
}

pub(super) fn grant(task: &mut Value, at: u64, deadline: u64) {
    if let Some(generation) = task["lease_generation"]
        .as_u64()
        .filter(|generation| *generation != 0)
    {
        task["ws_io"] = json!(Budget::new(generation, deadline.saturating_sub(at)));
    }
}

pub(super) fn last_activity_at(task: &Value) -> Option<u64> {
    Budget::stored(task)?.last_at
}

pub(super) fn explicit_renew(task: &mut Value, at: u64, deadline: u64) {
    let last = last_activity_at(task);
    grant(task, at, deadline);
    if let Some(last_at) = last {
        task["ws_io"]["last_at"] = json!(last_at);
    }
}

fn read_checkpoint(task: &Value, at: u64) -> Option<Budget> {
    let deadline = task["lease_expires_at"].as_u64()?;
    let mut budget = Budget::for_live_lease(task, at, deadline)?;
    if budget
        .last_at
        .is_some_and(|last_at| at.saturating_sub(last_at) < READ_CHECKPOINT_MS)
    {
        return None;
    }
    budget.touch(at);
    Some(budget)
}

pub(super) fn record_read(task: &mut Value, at: u64) -> bool {
    let Some(budget) = read_checkpoint(task, at) else {
        return false;
    };
    task["ws_io"] = json!(budget);
    true
}

fn merge_read_activity(task: &mut Value, generation: u64, at: u64) {
    if let Some(mut budget) = Budget::stored(task)
        && budget.generation == generation
    {
        budget.touch(at);
        task["ws_io"] = json!(budget);
    }
}

pub(super) struct Permit {
    deadline: u64,
    extended_deadline: u64,
    budget: Option<Budget>,
}

impl Permit {
    pub(super) fn new(task: &Value, at: u64) -> Result<Self> {
        let deadline = task["lease_expires_at"].as_u64().context("LEASE_EXPIRED")?;
        ensure!(
            phase(task) == "claimed_by_model" && at < deadline,
            "LEASE_EXPIRED"
        );
        let budget = Budget::for_live_lease(task, at, deadline);
        let extended_deadline = budget.as_ref().map_or(deadline, |budget| {
            if deadline - at <= budget.window_ms / 2 {
                at.saturating_add(budget.window_ms)
                    .min(deadline.saturating_add(budget.left_ms))
                    .max(deadline)
            } else {
                deadline
            }
        });
        Ok(Self {
            deadline,
            extended_deadline,
            budget,
        })
    }

    pub(super) fn check(&self, effect: IoEffect, at: u64) -> Result<()> {
        let cutoff = if effect == IoEffect::Progress {
            self.extended_deadline
        } else {
            self.deadline
        };
        ensure!(at < cutoff, "LEASE_EXPIRED");
        Ok(())
    }

    pub(super) fn record(self, task: &mut Value, effect: IoEffect, at: u64) {
        if effect == IoEffect::None {
            return;
        }
        if let Some(mut budget) = self.budget {
            if effect == IoEffect::Progress {
                budget.left_ms -= self.extended_deadline - self.deadline;
                task["lease_expires_at"] = json!(self.extended_deadline);
            }
            budget.touch(at);
            task["ws_io"] = json!(budget);
        }
    }
}
