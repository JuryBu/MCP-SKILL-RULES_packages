use super::{pool::Pool, revise};
use crate::{App, Tx, ledger::ASSIGNMENT_COUNTER, phase, sampling, text};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
mod tests;

fn blocked_slot(task: &Value) -> Option<&str> {
    if task["provider"] == "gemini_web" && phase(task) == "unknown_needs_reconcile" {
        task["slot_id"].as_str()
    } else {
        None
    }
}

fn fresh_slot(task: &Value) -> Option<&str> {
    if task["provider"] != "gemini_web"
        || phase(task) != "queued"
        || sampling::is_sample(task)
        || task["message_seq"] != 0
        || task["lease_generation"] != 0
        || !task["send_permitted_at"].is_null()
        || !task["claimed_at"].is_null()
        || !task["runner_id"].is_null()
        || !task["runner_last_dispatch_seq"].is_null()
        || !task["claim_token_hint"].is_null()
        || !task["lease_hash"].is_null()
        || !(task["runner_gates"].is_null()
            || task["runner_gates"]
                .as_object()
                .is_some_and(|gates| gates.is_empty()))
        || !(task["steers"].is_null() || task["steers"].as_array().is_some_and(Vec::is_empty))
        || !matches!(task["mode"].as_str(), Some("task" | "chat"))
        || task["model"]
            .as_str()
            .and_then(crate::gemini::canonical)
            .is_none()
    {
        return None;
    }
    task["slot_id"].as_str()
}

pub(crate) fn redistribute(app: &App, tx: &mut Tx<'_>, tasks: &mut [Value]) -> Result<()> {
    let blocked: BTreeSet<String> = tasks
        .iter()
        .filter_map(blocked_slot)
        .map(str::to_owned)
        .collect();
    if blocked.is_empty() {
        return Ok(());
    }
    let mut waiting: Vec<_> = tasks
        .iter_mut()
        .filter(|task| {
            fresh_slot(task).is_some_and(|slot| blocked.contains(slot)) && !tx.file_busy(task)
        })
        .collect();
    if waiting.is_empty() {
        return Ok(());
    }
    waiting.sort_by_key(|task| task["cursor"].as_u64().unwrap_or_default());
    let mut pool = Pool::load(app, tx)?;
    pool.restrict_routes(tx, true);
    let mut assigned = tx
        .get(ASSIGNMENT_COUNTER)?
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    for task in waiting {
        let model = text(task, "model")?.to_owned();
        let Ok((mut target, cohort)) =
            pool.choose(&[("gemini_web", model)], 1, task["effort"].as_str())
        else {
            continue;
        };
        let slot = text(&target, "principal_id")?;
        if blocked.contains(slot) {
            continue;
        }
        tx.ensure_slot_alias("gemini_web", slot)?;
        task["slot_id"] = json!(slot);
        task["queue"] = json!(text(&target, "queue")?);
        assigned = assigned
            .checked_add(1)
            .ok_or_else(|| anyhow!("LEDGER_FULL"))?;
        task["assigned_seq"] = json!(assigned);
        let key = format!("acct:{slot}");
        target["last_assigned_seq"] = json!(assigned);
        tx.put(&key, &target)?;
        tx.put(ASSIGNMENT_COUNTER, &json!(assigned))?;
        revise(task)?;
        tx.save_task(task)?;
        pool.record_assignment(tx, task, cohort)?;
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct QueueHints(Option<BTreeMap<String, usize>>);

impl QueueHints {
    pub(super) fn annotate(&mut self, tx: &Tx<'_>, task: &mut Value) -> Result<()> {
        let Some(slot) = blocked_slot(task) else {
            return Ok(());
        };
        if self.0.is_none() {
            let mut counts = BTreeMap::new();
            for (key, _) in tx.scan("active:")? {
                if let Some(row) = tx.get(&format!("task:{}", &key[7..]))?
                    && row["provider"] == "gemini_web"
                    && phase(&row) == "queued"
                    && !sampling::is_sample(&row)
                    && let Some(source) = row["slot_id"].as_str()
                {
                    *counts.entry(source.to_owned()).or_default() += 1;
                }
            }
            self.0 = Some(counts);
        }
        if let Some(&count) = self.0.as_ref().and_then(|counts| counts.get(slot)) {
            task["blocked_same_slot"] = json!(count);
            task["blocked_hint"] = json!(format!("发送结果待核，勿重发；阻塞同槽 {count} 单"));
        }
        Ok(())
    }
}
