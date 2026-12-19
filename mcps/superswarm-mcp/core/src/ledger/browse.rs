use super::{App, RECORDS, Scope, Tx};
use crate::{active, ident};
use anyhow::{Context, Result, ensure};
use redb::ReadableTable;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{cmp::Reverse, collections::BinaryHeap};

#[cfg(test)]
mod tests;

const ACTIVE_INDEX: &str = "collect:a:";
const RECENT_INDEX: &str = "collect:r:";
const INDEX_STATE: &str = "collect:backfill:v1";
const BACKFILL_BATCH: usize = 32;

#[derive(Default)]
pub(super) struct Upgrade {
    done: bool,
    reported_failure: bool,
}

#[derive(Deserialize, Serialize)]
struct IndexProgress {
    through: u64,
    account_after: Option<String>,
    task_after: Option<String>,
}

impl IndexProgress {
    fn new(through: u64) -> Self {
        Self {
            through,
            account_after: Some("acct:".into()),
            task_after: Some("task:".into()),
        }
    }

    fn done(&self) -> bool {
        self.account_after.is_none() && self.task_after.is_none()
    }
}

#[derive(Deserialize)]
struct TaskOrder {
    cursor: u64,
    purpose: Option<String>,
}

fn indexed_key(prefix: &str, cursor: u64) -> String {
    format!("{prefix}{:020}", u64::MAX - cursor)
}

fn alias_prefix(provider: &str) -> Option<&'static str> {
    match provider {
        "dot" => Some("dot"),
        "gemini_web" => Some("gemini"),
        _ => None,
    }
}

impl App {
    pub(super) fn advance_browse_upgrade(&self) {
        let Ok(mut upgrade) = self.browse_upgrade.try_lock() else {
            return;
        };
        if upgrade.done {
            return;
        }
        match self.write_transaction(|tx| tx.backfill_browse_index()) {
            Ok(done) => {
                upgrade.done = done;
                upgrade.reported_failure = false;
            }
            Err(_) if !upgrade.reported_failure => {
                eprintln!("任务列表索引尚未补齐，将在后续写入时继续补齐。");
                upgrade.reported_failure = true;
            }
            Err(_) => {}
        }
    }
}

impl Tx<'_> {
    pub(crate) fn slot_alias(&self, task: &Value) -> Result<Option<String>> {
        let Some(prefix) = task["provider"].as_str().and_then(alias_prefix) else {
            return Ok(None);
        };
        let Some(slot) = task["slot_id"].as_str().filter(|slot| ident(slot)) else {
            return Ok(None);
        };
        let ordinal = self
            .get(&format!("slot_alias:{prefix}:{slot}"))?
            .and_then(|stored| stored.as_u64())
            .filter(|ordinal| *ordinal > 0);
        Ok(ordinal.map(|ordinal| format!("{prefix}_slot_{ordinal}")))
    }

    pub(crate) fn ensure_slot_alias(&mut self, provider: &str, slot: &str) -> Result<()> {
        let prefix = alias_prefix(provider).context("INVALID_ARGUMENT provider")?;
        ensure!(ident(slot), "INVALID_ARGUMENT slot_id");
        ensure!(matches!(self.scope, Scope::Writer(..)), "READ_ONLY");
        let key = format!("slot_alias:{prefix}:{slot}");
        if let Some(value) = self.get(&key)? {
            ensure!(
                value.as_u64().is_some_and(|ordinal| ordinal > 0),
                "CORRUPT_SLOT_ALIAS"
            );
            return Ok(());
        }
        let counter = format!("slot_alias_next:{prefix}");
        let previous = match self.get(&counter)? {
            None => 0,
            Some(value) => value.as_u64().context("CORRUPT_SLOT_ALIAS")?,
        };
        let ordinal = previous.checked_add(1).context("LEDGER_FULL")?;
        self.put(&counter, &json!(ordinal))?;
        self.put(&key, &json!(ordinal))
    }

    pub(super) fn ensure_browse_task_alias(&mut self, task: &Value) -> Result<()> {
        let Some(provider) = task["provider"]
            .as_str()
            .filter(|provider| alias_prefix(provider).is_some())
        else {
            return Ok(());
        };
        let Some(slot) = task["slot_id"].as_str().filter(|slot| ident(slot)) else {
            return Ok(());
        };
        if self.slot_alias(task)?.is_none()
            && self.get(&format!("acct:{slot}"))?.is_some_and(|account| {
                account["principal_id"] == slot && account["provider"] == provider
            })
        {
            self.ensure_slot_alias(provider, slot)?;
        }
        Ok(())
    }

    pub(super) fn save_browse_keys(
        &mut self,
        id: &str,
        cursor: u64,
        created: bool,
        was_active: bool,
        is_active: bool,
        sample: bool,
    ) -> Result<()> {
        if created {
            if !sample {
                self.put(&indexed_key(RECENT_INDEX, cursor), &json!(id))?;
            }
            if let Some(mut progress) = self.browse_progress()?
                && progress.through.checked_add(1) == Some(cursor)
            {
                progress.through = cursor;
                self.put(INDEX_STATE, &serde_json::to_value(progress)?)?;
            }
        }
        if sample {
            return Ok(());
        }
        if is_active && !was_active {
            self.put(&indexed_key(ACTIVE_INDEX, cursor), &json!(id))?;
        } else if was_active && !is_active {
            self.del(&indexed_key(ACTIVE_INDEX, cursor))?;
        }
        Ok(())
    }

    fn current_cursor(&self) -> Result<u64> {
        match self.get("system:cursor")? {
            None => Ok(0),
            Some(value) => value.as_u64().context("CORRUPT_TASK_CURSOR"),
        }
    }

    fn browse_progress(&self) -> Result<Option<IndexProgress>> {
        self.get(INDEX_STATE)?
            .map(serde_json::from_value)
            .transpose()
            .context("CORRUPT_COLLECT_INDEX")
    }

    fn backfill_browse_index(&mut self) -> Result<bool> {
        let current = self.current_cursor()?;
        let mut progress = self
            .browse_progress()?
            .filter(|progress| progress.through == current)
            .unwrap_or_else(|| IndexProgress::new(current));
        if progress.done() {
            return Ok(true);
        }
        if let Some(after) = &progress.account_after {
            let accounts = self.page("acct:", after, BACKFILL_BATCH)?;
            for (key, account) in &accounts {
                let slot = &key["acct:".len()..];
                if ident(slot)
                    && account["principal_id"] == slot
                    && let Some(provider) = account["provider"]
                        .as_str()
                        .filter(|provider| alias_prefix(provider).is_some())
                {
                    self.ensure_slot_alias(provider, slot)?;
                }
            }
            progress.account_after = if accounts.len() == BACKFILL_BATCH {
                accounts.last().map(|(key, _)| key.clone())
            } else {
                None
            };
        }
        if let Some(after) = &progress.task_after {
            let Scope::Writer(writer, _) = self.scope else {
                anyhow::bail!("READ_ONLY");
            };
            let tasks = task_order_page(&writer.open_table(RECORDS)?, after, BACKFILL_BATCH)?;
            for (key, cursor) in &tasks {
                let Some(cursor) = cursor else { continue };
                let id = &key["task:".len()..];
                self.put(&indexed_key(RECENT_INDEX, *cursor), &json!(id))?;
                let key = indexed_key(ACTIVE_INDEX, *cursor);
                if self.get(&format!("active:{id}"))?.is_some() {
                    self.put(&key, &json!(id))?;
                } else {
                    self.del(&key)?;
                }
            }
            progress.task_after = if tasks.len() == BACKFILL_BATCH {
                tasks.last().map(|(key, _)| key.clone())
            } else {
                None
            };
        }
        let done = progress.done();
        self.put(INDEX_STATE, &serde_json::to_value(progress)?)?;
        Ok(done)
    }

    pub(crate) fn browse_tasks(
        &self,
        active_only: bool,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<(u64, Value)>> {
        let current = self.current_cursor()?;
        if self
            .browse_progress()?
            .is_some_and(|progress| progress.through == current && progress.done())
        {
            return self.browse_indexed(active_only, before, limit);
        }
        let keys = match self.scope {
            Scope::Writer(writer, _) => {
                legacy_task_keys(&writer.open_table(RECORDS)?, active_only, before, limit)?
            }
            Scope::Reader(reader) => {
                legacy_task_keys(&reader.open_table(RECORDS)?, active_only, before, limit)?
            }
            Scope::Staged(..) => self.legacy_snapshot_keys(active_only, before, limit)?,
        };
        keys.into_iter()
            .map(|(cursor, key)| Ok((cursor, self.require(&key)?)))
            .collect()
    }

    fn legacy_snapshot_keys(
        &self,
        active_only: bool,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<(u64, String)>> {
        let prefix = if active_only { "active:" } else { "task:" };
        let mut after = prefix.to_owned();
        let mut newest = BinaryHeap::new();
        loop {
            let page = self.page(prefix, &after, BACKFILL_BATCH)?;
            let exhausted = page.len() < BACKFILL_BATCH;
            for (key, value) in page {
                let id = &key[prefix.len()..];
                let task = if active_only {
                    self.get(&format!("task:{id}"))?
                        .context("CORRUPT_COLLECT_INDEX")?
                } else {
                    value
                };
                let order = serde_json::from_value(task).context("CORRUPT_TASK_CURSOR")?;
                keep_legacy_key(&mut newest, id, order_cursor(order)?, before, limit);
                after = key;
            }
            if exhausted {
                return Ok(sorted_legacy_keys(newest));
            }
        }
    }

    fn browse_indexed(
        &self,
        active_only: bool,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<(u64, Value)>> {
        let prefix = if active_only {
            ACTIVE_INDEX
        } else {
            RECENT_INDEX
        };
        let mut after = before.map_or_else(|| prefix.to_owned(), |seq| indexed_key(prefix, seq));
        let mut rows = Vec::new();
        while rows.len() < limit {
            let available = limit - rows.len();
            let batch = self.page(prefix, &after, available)?;
            let exhausted = batch.len() < available;
            for (key, id) in batch {
                let id = id
                    .as_str()
                    .filter(|id| ident(id))
                    .context("CORRUPT_COLLECT_INDEX")?;
                let task = self.require(&format!("task:{id}"))?;
                let cursor = task["cursor"].as_u64().context("CORRUPT_TASK_CURSOR")?;
                ensure!(key == indexed_key(prefix, cursor), "CORRUPT_COLLECT_INDEX");
                after = key;
                if !crate::sampling::is_sample(&task) && (!active_only || active(&task)) {
                    rows.push((cursor, task));
                }
            }
            if exhausted {
                break;
            }
        }
        Ok(rows)
    }
}

fn task_cursor(value: &[u8]) -> Result<Option<u64>> {
    order_cursor(serde_json::from_slice(value).context("CORRUPT_TASK_CURSOR")?)
}

fn order_cursor(order: TaskOrder) -> Result<Option<u64>> {
    ensure!(order.cursor > 0, "CORRUPT_TASK_CURSOR");
    Ok((order.purpose.as_deref() != Some("speed_sample")).then_some(order.cursor))
}

fn task_order_page(
    table: &impl ReadableTable<&'static str, &'static [u8]>,
    after: &str,
    limit: usize,
) -> Result<Vec<(String, Option<u64>)>> {
    let mut tasks = Vec::new();
    for item in table.range(after..)? {
        let (key, value) = item?;
        let key = key.value();
        if !key.starts_with("task:") || tasks.len() >= limit {
            break;
        }
        if key != after {
            tasks.push((key.to_owned(), task_cursor(value.value())?));
        }
    }
    Ok(tasks)
}

fn legacy_task_keys(
    table: &impl ReadableTable<&'static str, &'static [u8]>,
    active_only: bool,
    before: Option<u64>,
    limit: usize,
) -> Result<Vec<(u64, String)>> {
    let prefix = if active_only { "active:" } else { "task:" };
    let mut newest: BinaryHeap<Reverse<(u64, String)>> = BinaryHeap::new();
    for item in table.range(prefix..)? {
        let (key, value) = item?;
        let Some(id) = key.value().strip_prefix(prefix) else {
            break;
        };
        let cursor = if active_only {
            let key = format!("task:{id}");
            let task = table.get(key.as_str())?.context("CORRUPT_COLLECT_INDEX")?;
            task_cursor(task.value())?
        } else {
            task_cursor(value.value())?
        };
        keep_legacy_key(&mut newest, id, cursor, before, limit);
    }
    Ok(sorted_legacy_keys(newest))
}

fn keep_legacy_key(
    newest: &mut BinaryHeap<Reverse<(u64, String)>>,
    id: &str,
    cursor: Option<u64>,
    before: Option<u64>,
    limit: usize,
) {
    let Some(cursor) = cursor else { return };
    if before.is_some_and(|anchor| cursor >= anchor) {
        return;
    }
    if newest.len() < limit || newest.peek().is_some_and(|entry| cursor > entry.0.0) {
        if newest.len() == limit {
            newest.pop();
        }
        newest.push(Reverse((cursor, format!("task:{id}"))));
    }
}

fn sorted_legacy_keys(newest: BinaryHeap<Reverse<(u64, String)>>) -> Vec<(u64, String)> {
    newest
        .into_sorted_vec()
        .into_iter()
        .map(|Reverse(entry)| entry)
        .collect()
}
