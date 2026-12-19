#[path = "usage/query.rs"]
mod query;
#[path = "usage/totals.rs"]
mod totals;

#[cfg(test)]
#[path = "usage/tests.rs"]
mod tests;

use super::{RECORDS, Scope, Tx, read_one};
use anyhow::{Result, ensure};
use redb::{Range, ReadOnlyTable, ReadableTable, Table, TableDefinition, WriteTransaction};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::collections::BTreeMap;
use totals::{HistoryTotals, PROVIDERS, Summary, provider_index, terminal};

pub(crate) use query::{HistoryWindow, export_keys, history_page};
pub(crate) use totals::{Calibration, Totals, Work};

pub(crate) const PREFIX: &str = "usage:";
const DERIVED: TableDefinition<&str, &[u8]> = TableDefinition::new("usage_derived_v1");
const SUMMARY: &str = "summary";
const ALL_HISTORY: &str = "history:all";
const TIME_UNITS: [u64; 4] = [86_400_000, 3_600_000, 60_000, 1_000];
type UsageWriter<'transaction> = Table<'transaction, &'static str, &'static [u8]>;
type UsageRange<'table> = Range<'table, &'static str, &'static [u8]>;

enum Snapshot<'transaction> {
    Reader(ReadOnlyTable<&'static str, &'static [u8]>),
    Writer(UsageWriter<'transaction>),
}

impl<'transaction> Snapshot<'transaction> {
    fn open(tx: &'transaction Tx<'_>) -> Result<Self> {
        Ok(match tx.scope {
            Scope::Reader(reader) => Self::Reader(reader.open_table(DERIVED)?),
            Scope::Writer(writer, _) => Self::Writer(writer.open_table(DERIVED)?),
            Scope::Staged(..) => anyhow::bail!("USAGE_REQUIRES_LEDGER_SNAPSHOT"),
        })
    }

    fn load<T: DeserializeOwned + Default>(&self, key: &str) -> Result<T> {
        match self {
            Self::Reader(table) => load(table, key),
            Self::Writer(table) => load(table, key),
        }
    }

    fn range(&self, start: &str, end: &str) -> Result<UsageRange<'_>> {
        Ok(match self {
            Self::Reader(table) => ReadableTable::range(table, start..end)?,
            Self::Writer(table) => table.range(start..end)?,
        })
    }
}

fn load<T: DeserializeOwned + Default>(
    table: &impl ReadableTable<&'static str, &'static [u8]>,
    key: &str,
) -> Result<T> {
    Ok(table
        .get(key)?
        .map(|row| serde_json::from_slice(row.value()))
        .transpose()?
        .unwrap_or_default())
}

fn store(table: &mut UsageWriter<'_>, key: &str, value: &impl Serialize) -> Result<()> {
    let encoded = serde_json::to_vec(value)?;
    table.insert(key, encoded.as_slice())?;
    Ok(())
}

fn prefix_end(prefix: &str) -> String {
    format!("{};", prefix.trim_end_matches(':'))
}

fn time_key(prefix: &str, stamp: u64) -> String {
    format!("{prefix}{:020}:", u64::MAX - stamp)
}

fn time_bounds(prefix: &str, first: u64, last: u64) -> (String, String) {
    let start = time_key(prefix, last);
    let end = first
        .checked_sub(1)
        .map_or_else(|| prefix_end(prefix), |before| time_key(prefix, before));
    (start, end)
}

fn bucket_key(unit: u64, stamp: u64) -> String {
    format!("bucket:{unit}:{}", stamp / unit)
}

fn duration_key(id: &str, provider: &str, stamp: u64, kind: &str) -> String {
    format!("{}{id}", time_key(&format!("{kind}:{provider}:"), stamp))
}

fn index(table: &mut UsageWriter<'_>, id: &str, record: &Value, remove: bool) -> Result<()> {
    let stamp = record["completed_at"].as_u64();
    let timestamp = stamp.unwrap_or_default();
    let known_provider = provider_index(record).map(|index| PROVIDERS[index]);
    for provider in std::iter::once("all").chain(known_provider) {
        let ordered_id = format!("id:{provider}:{id}");
        let ordered_time = duration_key(id, provider, timestamp, "export");
        let history = duration_key(id, provider, timestamp, "history");
        if remove {
            table.remove(ordered_id.as_str())?;
            table.remove(ordered_time.as_str())?;
            if terminal(record) {
                table.remove(history.as_str())?;
            }
        } else {
            table.insert(ordered_id.as_str(), timestamp.to_be_bytes().as_slice())?;
            table.insert(ordered_time.as_str(), &[][..])?;
            if terminal(record) {
                table.insert(history.as_str(), &[u8::from(stamp.is_some())][..])?;
            }
        }
    }
    Ok(())
}

fn adjust_history(table: &mut UsageWriter<'_>, record: &Value, remove: bool) -> Result<()> {
    if !terminal(record) {
        return Ok(());
    }
    let buckets = record["completed_at"]
        .as_u64()
        .into_iter()
        .flat_map(|stamp| TIME_UNITS.map(|unit| bucket_key(unit, stamp)));
    for key in std::iter::once(ALL_HISTORY.to_owned()).chain(buckets) {
        let mut totals: HistoryTotals = load(table, &key)?;
        totals.adjust(record, remove)?;
        if totals.is_empty() {
            table.remove(key.as_str())?;
        } else {
            store(table, &key, &totals)?;
        }
    }
    Ok(())
}

pub(super) fn rebuild(tx: &mut Tx<'_>) -> Result<()> {
    let Scope::Writer(writer, _) = tx.scope else {
        anyhow::bail!("READ_ONLY");
    };
    writer.delete_table(DERIVED)?;
    let mut derived = writer.open_table(DERIVED)?;
    let records = writer.open_table(RECORDS)?;
    let mut summary = Summary::default();
    let mut histories: BTreeMap<String, HistoryTotals> = BTreeMap::new();
    let end = prefix_end(PREFIX);
    for entry in records.range(PREFIX..end.as_str())? {
        let (key, raw) = entry?;
        let id = key.value().strip_prefix(PREFIX).unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let record: Value = serde_json::from_slice(raw.value())?;
        summary.adjust(&record, false)?;
        index(&mut derived, id, &record, false)?;
        if terminal(&record) {
            let buckets = record["completed_at"]
                .as_u64()
                .into_iter()
                .flat_map(|stamp| TIME_UNITS.map(|unit| bucket_key(unit, stamp)));
            for bucket in std::iter::once(ALL_HISTORY.to_owned()).chain(buckets) {
                histories
                    .entry(bucket)
                    .or_default()
                    .adjust(&record, false)?;
            }
        }
    }
    for (bucket, totals) in histories {
        if !totals.is_empty() {
            store(&mut derived, &bucket, &totals)?;
        }
    }
    store(&mut derived, SUMMARY, &summary)?;
    tx.changed = true;
    Ok(())
}

pub(super) fn update(writer: &WriteTransaction, key: &str, encoded: Option<&[u8]>) -> Result<()> {
    let Some(id) = key.strip_prefix(PREFIX).filter(|id| !id.is_empty()) else {
        return Ok(());
    };
    let old = read_one(&writer.open_table(RECORDS)?, key)?;
    let new: Option<Value> = encoded.map(serde_json::from_slice).transpose()?;
    if old == new {
        return Ok(());
    }
    let mut derived = writer.open_table(DERIVED)?;
    let mut summary: Summary = load(&derived, SUMMARY)?;
    for (record, remove) in [(old.as_ref(), true), (new.as_ref(), false)] {
        if let Some(record) = record {
            summary.adjust(record, remove)?;
            index(&mut derived, id, record, remove)?;
            adjust_history(&mut derived, record, remove)?;
        }
    }
    store(&mut derived, SUMMARY, &summary)
}

pub(crate) fn pool_totals(tx: &Tx<'_>) -> Result<Value> {
    let summary: Summary = Snapshot::open(tx)?.load(SUMMARY)?;
    Ok(summary.pool_view())
}

pub(crate) fn calibration(tx: &Tx<'_>) -> Result<Calibration> {
    let summary: Summary = Snapshot::open(tx)?.load(SUMMARY)?;
    Ok(summary.calibration)
}

fn checked_index_id<'key>(key: &'key str, prefix: &str) -> Result<&'key str> {
    let tail = key.strip_prefix(prefix).unwrap_or_default();
    ensure!(!tail.is_empty(), "USAGE_INDEX_INVALID");
    Ok(tail)
}
