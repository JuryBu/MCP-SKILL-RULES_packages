use super::Pool;
use crate::{Tx, text};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};

pub(super) fn weight(account: &Value) -> u64 {
    account["weight"]
        .as_u64()
        .filter(|value| (1..=100).contains(value))
        .unwrap_or(1)
}

pub(super) fn priority(account: &Value) -> i64 {
    account["priority"].as_i64().unwrap_or_default()
}

#[derive(Default)]
pub(in crate::local) struct Cohort {
    floor: Option<(bool, u64, usize)>,
    peak: Option<(u64, usize)>,
    largest_step: u64,
    newcomers: Vec<usize>,
}

impl Cohort {
    pub(super) fn include(&mut self, index: usize, account: &Value, full: bool) {
        self.largest_step = self.largest_step.max(step(account));
        if let Some(pass) = account["stride_pass"].as_u64() {
            if self.peak.is_none_or(|(current, _)| pass > current) {
                self.peak = Some((pass, index));
            }
            let rank = (full, pass, index);
            if self.floor.is_none_or(|current| rank < current) {
                self.floor = Some(rank);
            }
        } else if !full {
            self.newcomers.push(index);
        }
    }

    fn debt_floor(&self) -> u64 {
        self.peak
            .map_or(0, |(peak, _)| peak.saturating_sub(self.largest_step))
    }

    pub(super) fn pass(&self, account: &Value) -> u64 {
        account["stride_pass"]
            .as_u64()
            .or_else(|| self.floor.map(|(_, pass, _)| pass))
            .unwrap_or_default()
            .max(self.debt_floor())
    }
}

fn step(account: &Value) -> u64 {
    10_000 / weight(account)
}

impl Pool<'_> {
    pub(super) fn advance_stride(
        &mut self,
        tx: &mut Tx<'_>,
        task: &Value,
        cohort: Cohort,
    ) -> Result<()> {
        let slot = text(task, "slot_id")?;
        let debt_floor = cohort.debt_floor();
        let selected = self
            .accounts
            .iter()
            .position(|account| account["principal_id"] == slot)
            .ok_or_else(|| anyhow!("ACCOUNT_CHANGED"))?;
        let current = cohort.pass(&self.accounts[selected]);
        let initial = cohort.floor.map_or(0, |(_, pass, _)| pass).max(debt_floor);
        if debt_floor > 0
            && (current == debt_floor || (!cohort.newcomers.is_empty() && initial == debt_floor))
            && let Some((_, index)) = cohort.peak
        {
            tx.watch_stride(text(&self.accounts[index], "principal_id")?);
        }
        if !cohort.newcomers.is_empty() {
            if let Some((_, _, index)) = cohort.floor {
                tx.watch_stride(text(&self.accounts[index], "principal_id")?);
            }
            for index in cohort.newcomers {
                let account = &mut self.accounts[index];
                if index != selected {
                    account["stride_pass"] = json!(initial);
                    tx.record_stride(text(account, "principal_id")?, initial)?;
                }
            }
        }
        let account = &mut self.accounts[selected];
        let pass = current
            .checked_add(step(account))
            .ok_or_else(|| anyhow!("LEDGER_FULL 调度游标已达上限"))?;
        account["last_assigned_seq"] = task["assigned_seq"].clone();
        account["stride_pass"] = json!(pass);
        tx.record_stride(slot, pass)
    }
}
