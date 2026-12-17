use super::{MAX_BATCH, optional_id, task, uint};
use crate::{App, Tx, ident};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

enum Id<'arg> {
    First(&'arg str),
    Invalid,
    Duplicate,
}

enum Selector<'arg> {
    Ids(Vec<Id<'arg>>),
    Group(&'arg str),
}

pub(super) struct Selection<'arg> {
    selector: Selector<'arg>,
    offset: usize,
    limit: usize,
}

pub(super) struct Hit {
    pub(super) task: Value,
    pub(super) usage: Value,
}

pub(super) enum Entry {
    Hit(Hit),
    Missing(Option<String>),
    Invalid,
    Duplicate,
}

impl Entry {
    pub(super) fn hit(&self) -> Option<&Hit> {
        match self {
            Self::Hit(hit) => Some(hit),
            _ => None,
        }
    }
}

pub(super) struct Snapshot {
    pub(super) entries: Vec<Entry>,
    pub(super) group: Option<String>,
    pub(super) best: Value,
    offset: usize,
    more: bool,
}

impl Snapshot {
    pub(super) fn hits(&self) -> impl Iterator<Item = &Hit> {
        self.entries.iter().filter_map(Entry::hit)
    }

    pub(super) fn page_metadata(&self, output: &mut Value, consumed: usize) {
        let mut not_found_ids = Vec::new();
        let mut not_found_indices = Vec::new();
        let mut invalid_indices = Vec::new();
        let mut duplicate_indices = Vec::new();
        for (index, entry) in self.entries[..consumed].iter().enumerate() {
            let input_index = self.offset + index;
            match entry {
                Entry::Hit(_) => {}
                Entry::Missing(Some(id)) => not_found_ids.push(id),
                Entry::Missing(None) => not_found_indices.push(input_index),
                Entry::Invalid => invalid_indices.push(input_index),
                Entry::Duplicate => duplicate_indices.push(input_index),
            }
        }
        output["next_cursor"] =
            json!((self.more || consumed < self.entries.len()).then_some(self.offset + consumed));
        for (key, value) in [
            ("not_found_ids", json!(not_found_ids)),
            ("not_found_indices", json!(not_found_indices)),
            ("invalid_indices", json!(invalid_indices)),
            ("duplicate_indices", json!(duplicate_indices)),
        ] {
            if value.as_array().is_some_and(|items| !items.is_empty()) {
                output[key] = value;
            }
        }
    }
}

pub(super) fn best_key(group: &str) -> String {
    format!("iteration_best:{group}")
}

pub(super) fn indexed_rounds(tx: &Tx<'_>, group: &str) -> Result<Vec<(u64, u64, String)>> {
    let prefix = format!("iteration:{group}:");
    let mut cursor = prefix.clone();
    let mut rows = Vec::new();
    loop {
        let page = tx.page(&prefix, &cursor, 32)?;
        if page.is_empty() {
            break;
        }
        for (key, _) in page {
            let id = &key[prefix.len()..];
            if let Some(task) = tx.get(&format!("task:{id}"))? {
                if let Some(round) = task["iteration"]["round_index"].as_u64() {
                    rows.push((
                        round,
                        task["created_at"].as_u64().unwrap_or_default(),
                        id.to_owned(),
                    ));
                }
            }
            cursor = key;
        }
    }
    rows.sort_unstable();
    Ok(rows)
}

fn public_task_id(id: &str) -> bool {
    id.strip_prefix("task_").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn parse_ids(value: &Value) -> Result<Vec<Id<'_>>> {
    let items = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT task_ids 必须是数组"))?;
    ensure!(
        (1..=MAX_BATCH).contains(&items.len()),
        "INVALID_ARGUMENT task_ids 须包含 1 至 {MAX_BATCH} 个标识"
    );
    let mut unique = BTreeSet::new();
    Ok(items
        .iter()
        .map(|item| match item.as_str().filter(|id| ident(id)) {
            Some(id) if unique.insert(id) => Id::First(id),
            Some(_) => Id::Duplicate,
            None => Id::Invalid,
        })
        .collect())
}

fn hit(tx: &Tx<'_>, mut task: Value, id: &str, with_usage: bool) -> Result<Entry> {
    ensure!(task.is_object(), "CORRUPT_TASK_RECORD 任务账本记录损坏");
    let slot_alias = tx.slot_alias(&task)?;
    let usage = if with_usage {
        let mut usage = tx.get(&format!("usage:{id}"))?.unwrap_or(Value::Null);
        if !usage["slot_id"].is_null() {
            let account = json!({ "provider": task["provider"], "principal_id": task["slot_id"] });
            let aliases = crate::notice::account_aliases(tx, &[account])?;
            if !usage["slot_id"]
                .as_str()
                .is_some_and(|saved| aliases.contains_key(saved))
            {
                usage["slot_id"] = Value::Null;
            }
        }
        usage
    } else {
        Value::Null
    };
    task["slot_alias"] = json!(slot_alias);
    Ok(Entry::Hit(Hit { task, usage }))
}

impl<'arg> Selection<'arg> {
    pub(super) fn parse(args: &'arg Value, default_limit: u64) -> Result<Self> {
        let group = optional_id(args, "iteration_group_id")?;
        let ids = &args["task_ids"];
        let selector = match (group, ids.is_null()) {
            (Some(group), true) => Selector::Group(group),
            (None, false) => Selector::Ids(parse_ids(ids)?),
            _ => anyhow::bail!("INVALID_ARGUMENT task_ids 与 iteration_group_id 须且只能选择一个"),
        };
        Ok(Self {
            selector,
            offset: uint(args, "cursor", 0, 0, 1_000_000)? as usize,
            limit: uint(args, "limit", default_limit, 1, MAX_BATCH as u64)? as usize,
        })
    }

    pub(super) fn snapshot(&self, app: &App, with_usage: bool) -> Result<Snapshot> {
        app.read(|tx| {
            let mut entries = Vec::with_capacity(self.limit);
            let mut group = None;
            let mut best = Value::Null;
            let end = self.offset + self.limit;
            let more = match &self.selector {
                Selector::Ids(ids) => {
                    for id in ids.iter().skip(self.offset).take(self.limit) {
                        entries.push(match *id {
                            Id::First(id) => {
                                let task = tx
                                    .get(&format!("task:{id}"))?
                                    .filter(|task| !crate::sampling::is_sample(task));
                                match task {
                                    Some(task) => hit(tx, task, id, with_usage)?,
                                    None => {
                                        Entry::Missing(public_task_id(id).then(|| id.to_owned()))
                                    }
                                }
                            }
                            Id::Invalid => Entry::Invalid,
                            Id::Duplicate => Entry::Duplicate,
                        });
                    }
                    end < ids.len()
                }
                Selector::Group(group_id) => {
                    group = Some((*group_id).to_owned());
                    let rows = indexed_rounds(tx, group_id)?;
                    ensure!(!rows.is_empty(), "ITERATION_GROUP_NOT_FOUND 迭代组没有记录");
                    best = tx.get(&best_key(group_id))?.unwrap_or(Value::Null);
                    let more = end < rows.len();
                    for (_, _, id) in rows.into_iter().skip(self.offset).take(self.limit) {
                        entries.push(hit(tx, task(tx, &id)?, &id, with_usage)?);
                    }
                    more
                }
            };
            let mut hints = crate::local::reroute::QueueHints::default();
            for entry in &mut entries {
                if let Entry::Hit(hit) = entry {
                    hints.annotate(tx, &mut hit.task)?;
                }
            }
            Ok(Snapshot {
                entries,
                group,
                best,
                offset: self.offset,
                more,
            })
        })
    }
}
