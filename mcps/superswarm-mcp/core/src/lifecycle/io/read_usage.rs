use super::{merge_read_activity, read_checkpoint, record_read};
use crate::{App, Tx, text, workspace::IoEffect};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, Write};
use std::sync::{Mutex, MutexGuard, PoisonError};

const BYTES_IN: &str = "gateway_visible_bytes_in";
const BYTES_OUT: &str = "gateway_visible_bytes_out";
const TOKEN_FLOOR: &str = "gateway_visible_tokens_floor";

#[derive(Default)]
struct OutputSize(u64);

impl Write for OutputSize {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len() as u64);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Traffic {
    input: u64,
    output: u64,
    frames: u64,
}

impl Traffic {
    fn measure(input: u64, answer: &Value) -> Result<Self> {
        let mut output = OutputSize::default();
        serde_json::to_writer(&mut output, answer)?;
        Ok(Self {
            input,
            output: output.0,
            frames: u64::from(input != 0) + u64::from(output.0 != 0),
        })
    }

    fn add(&mut self, other: Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.frames = self.frames.saturating_add(other.frames);
    }

    fn merge(self, task: &mut Value) {
        for (field, count) in [
            (BYTES_IN, self.input),
            (BYTES_OUT, self.output),
            (TOKEN_FLOOR, self.frames),
        ] {
            task[field] = json!(
                task[field]
                    .as_u64()
                    .unwrap_or_default()
                    .saturating_add(count)
            );
        }
    }
}

#[derive(Clone, Copy, Default)]
struct ReadReport {
    traffic: Traffic,
    activity: Option<(u64, u64)>,
    seen_generation: u64,
}

impl ReadReport {
    fn add(&mut self, task: &Value, traffic: Traffic, activity_at: Option<u64>) {
        self.traffic.add(traffic);
        if let Some(generation) = task["lease_generation"]
            .as_u64()
            .filter(|value| *value != 0)
        {
            self.seen_generation = self.seen_generation.max(generation);
            if let Some(at) = activity_at
                && self.activity.is_none_or(|(old_generation, old_at)| {
                    generation > old_generation || (generation == old_generation && at > old_at)
                })
            {
                self.activity = Some((generation, at));
            }
        }
    }

    fn merge(self, task: &mut Value) {
        self.traffic.merge(task);
        if let Some((generation, at)) = self.activity {
            merge_read_activity(task, generation, at);
        }
    }
}

type Reports = HashMap<String, ReadReport>;

#[derive(Default)]
pub(crate) struct ReadLedger {
    reports: Mutex<Reports>,
    seen: Mutex<HashMap<String, u64>>,
    checkpoint: Mutex<()>,
}

impl ReadLedger {
    fn lock(&self) -> MutexGuard<'_, Reports> {
        self.reports.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn lock_seen(&self) -> MutexGuard<'_, HashMap<String, u64>> {
        self.seen.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn has_any_read(&self, id: &str) -> bool {
        self.lock_seen().get(id).is_some_and(|seen| *seen > 0)
    }

    fn record_seen(&self, id: &str, generation: u64) {
        if generation == 0 {
            return;
        }
        let mut seen = self.lock_seen();
        let entry = seen.entry(id.to_owned()).or_insert(0);
        *entry = (*entry).max(generation);
    }

    pub(crate) fn begin_write(&self) -> ReadWrite<'_> {
        ReadWrite {
            ledger: self,
            reports: None,
            edits: HashMap::new(),
        }
    }
}

pub(crate) trait ReadChanges {
    fn accept(&mut self, task: &Value, traffic: Traffic, activity_at: u64) -> Result<()>;
    fn has_any_read(&mut self, id: &str) -> bool;
    fn merge_terminal(&mut self, task: &mut Value) -> Result<()>;
}

pub(crate) struct ReadWrite<'app> {
    ledger: &'app ReadLedger,
    reports: Option<MutexGuard<'app, Reports>>,
    edits: HashMap<String, Option<ReadReport>>,
}

impl ReadWrite<'_> {
    fn lock(&mut self) -> &Reports {
        let ledger = self.ledger;
        self.reports.get_or_insert_with(|| ledger.lock())
    }

    pub(crate) fn committed(self) {
        let Some(mut reports) = self.reports else {
            return;
        };
        if !self.edits.is_empty() {
            let mut seen = self.ledger.lock_seen();
            for (id, report) in self.edits {
                if let Some(report) = report {
                    if report.seen_generation > 0 {
                        let entry = seen.entry(id.clone()).or_insert(0);
                        *entry = (*entry).max(report.seen_generation);
                    }
                    reports.insert(id, report);
                } else {
                    seen.remove(&id);
                    reports.remove(&id);
                }
            }
        }
    }
}

impl ReadChanges for ReadWrite<'_> {
    fn accept(&mut self, task: &Value, traffic: Traffic, activity_at: u64) -> Result<()> {
        let id = text(task, "id")?;
        let current = self.lock().get(id).copied();
        self.edits
            .entry(id.to_owned())
            .or_insert(current)
            .get_or_insert_with(ReadReport::default)
            .add(task, traffic, Some(activity_at));
        Ok(())
    }

    fn has_any_read(&mut self, id: &str) -> bool {
        if let Some(edited) = self.edits.get(id) {
            return edited
                .as_ref()
                .is_some_and(|report| report.seen_generation > 0);
        }
        self.lock()
            .get(id)
            .is_some_and(|report| report.seen_generation > 0)
    }

    fn merge_terminal(&mut self, task: &mut Value) -> Result<()> {
        let id = text(task, "id")?;
        let current = self.lock().get(id).copied();
        let pending = self.edits.get(id).copied().unwrap_or(current);
        if let Some(report) = pending {
            self.edits.insert(id.to_owned(), None);
            report.merge(task);
        }
        Ok(())
    }
}

fn accept_without_checkpoint(
    app: &App,
    traffic: Traffic,
    active: bool,
    revalidate: &impl Fn(&Tx<'_>) -> Result<(Value, u64)>,
) -> Result<bool> {
    let mut reports = app.workspace_reads.lock();
    let (task, at) = app.read(|tx| revalidate(tx))?;
    let id = text(&task, "id")?;
    ensure!(!app.workspace_read_busy(id)?, "TASK_IO_BUSY");
    if active && read_checkpoint(&task, at).is_some() {
        return Ok(false);
    }
    let entry = reports.entry(id.to_owned()).or_default();
    entry.add(&task, traffic, active.then_some(at));
    let seen_generation = entry.seen_generation;
    app.workspace_reads.record_seen(id, seen_generation);
    Ok(true)
}

pub(in crate::lifecycle) fn finish_read(
    app: &App,
    answer: &Value,
    input_size: u64,
    effect: IoEffect,
    revalidate: impl Fn(&Tx<'_>) -> Result<(Value, u64)>,
) -> Result<()> {
    let traffic = Traffic::measure(input_size, answer)?;
    let active = effect != IoEffect::None;
    if accept_without_checkpoint(app, traffic, active, &revalidate)? {
        return Ok(());
    }
    let _checkpoint = app
        .workspace_reads
        .checkpoint
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if accept_without_checkpoint(app, traffic, active, &revalidate)? {
        return Ok(());
    }
    app.write(|tx| {
        let (mut task, at) = revalidate(tx)?;
        ensure!(!tx.file_busy(&task), "TASK_IO_BUSY");
        if record_read(&mut task, at) {
            task["revision"] = json!(task["revision"].as_u64().unwrap_or_default() + 1);
            tx.save_task(&task)?;
            if task["provider"] == "dot"
                && !crate::sampling::is_sample(&task)
                && let (Some(slot), Some(id)) = (
                    task["slot_id"].as_str().filter(|slot| crate::ident(slot)),
                    task["id"].as_str(),
                )
            {
                let key = format!("acct:{slot}");
                if let Some(mut account) = tx.get(&key)?
                    && crate::lifecycle::doorbell::clear_pending_reprobe_for_task(&mut account, id)
                {
                    tx.put(&key, &account)?;
                }
            }
        }
        tx.workspace_reads
            .as_deref_mut()
            .context("WORKSPACE_READ_USAGE_UNAVAILABLE")?
            .accept(&task, traffic, at)
    })
}

#[cfg(test)]
mod tests;
