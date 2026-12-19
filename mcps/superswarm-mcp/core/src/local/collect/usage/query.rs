use super::{
    ALL_HISTORY, HistoryTotals, PREFIX, Snapshot, TIME_UNITS, Totals, Tx, bucket_key,
    checked_index_id, prefix_end, time_bounds,
};
use anyhow::{Context, Result};
use chrono::{DateTime, Local, NaiveDate, NaiveTime};
use std::collections::BTreeMap;
use std::ops::Range;

const EXPORT_TIME_PROBE: usize = 64;

fn time_entry<'key>(key: &'key str, prefix: &str) -> Result<(u64, &'key str)> {
    let (reversed, id) = checked_index_id(key, prefix)?
        .split_once(':')
        .context("USAGE_INDEX_INVALID")?;
    let stamp = u64::MAX - reversed.parse::<u64>()?;
    Ok((stamp, id))
}

fn export_from_time(
    table: &Snapshot<'_>,
    provider: &str,
    after: &str,
    since: u64,
    limit: usize,
) -> Result<Option<Vec<String>>> {
    let prefix = format!("export:{provider}:");
    let (start, end) = time_bounds(&prefix, since, u64::MAX);
    let mut ids = Vec::new();
    for (position, entry) in table.range(&start, &end)?.enumerate() {
        if position == EXPORT_TIME_PROBE {
            return Ok(None);
        }
        let (key, _) = entry?;
        let (_, id) = time_entry(key.value(), &prefix)?;
        if id > after {
            ids.push(id.to_owned());
        }
    }
    ids.sort_unstable();
    ids.truncate(limit);
    Ok(Some(ids))
}

pub(crate) fn export_keys(
    tx: &Tx<'_>,
    provider: Option<&str>,
    after: Option<&str>,
    since: u64,
    limit: usize,
) -> Result<Vec<String>> {
    let table = Snapshot::open(tx)?;
    let provider = provider.unwrap_or("all");
    let after = after.unwrap_or_default();
    if since != 0
        && let Some(ids) = export_from_time(&table, provider, after, since, limit)?
    {
        return Ok(ids);
    }
    let prefix = format!("id:{provider}:");
    let start = format!("{prefix}{after}");
    let mut ids = Vec::new();
    for entry in table.range(&start, &prefix_end(&prefix))? {
        let (key, stamp) = entry?;
        let id = checked_index_id(key.value(), &prefix)?;
        if id <= after {
            continue;
        }
        let stamp = u64::from_be_bytes(stamp.value().try_into()?);
        if stamp >= since {
            ids.push(id.to_owned());
            if ids.len() >= limit {
                break;
            }
        }
    }
    Ok(ids)
}

pub(crate) enum HistoryWindow {
    All,
    Epoch(Range<u64>),
    LocalDates(Range<NaiveDate>),
}

pub(crate) struct HistoryPage {
    pub(crate) totals: Totals,
    pub(crate) models: BTreeMap<String, Totals>,
    pub(crate) keys: Vec<String>,
}

fn indexed_page(
    table: &Snapshot<'_>,
    prefix: &str,
    bounds: Option<Range<u64>>,
    offset: usize,
    limit: usize,
) -> Result<Vec<String>> {
    let (from, through) = match &bounds {
        Some(bounds) if bounds.is_empty() => return Ok(Vec::new()),
        Some(bounds) => (bounds.start, bounds.end - 1),
        None => (0, u64::MAX),
    };
    let (start, end) = time_bounds(prefix, from, through);
    let mut keys = Vec::new();
    let mut skipped = 0;
    for entry in table.range(&start, &end)? {
        let (key, stamp) = entry?;
        if bounds.is_some() && stamp.value().first() != Some(&1) {
            continue;
        }
        if skipped < offset {
            skipped += 1;
            continue;
        }
        let (_, id) = time_entry(key.value(), prefix)?;
        keys.push(format!("{PREFIX}{id}"));
        if keys.len() >= limit {
            break;
        }
    }
    Ok(keys)
}

fn filtered_window(
    tx: &Tx<'_>,
    table: &Snapshot<'_>,
    prefix: &str,
    bounds: Range<u64>,
    offset: usize,
    limit: usize,
    matches: impl Fn(u64) -> bool,
) -> Result<(HistoryTotals, Vec<String>)> {
    let mut totals = HistoryTotals::default();
    let mut keys = Vec::new();
    if bounds.is_empty() {
        return Ok((totals, keys));
    }
    let (start, end) = time_bounds(prefix, bounds.start, bounds.end - 1);
    let mut position = 0;
    for entry in table.range(&start, &end)? {
        let (key, stamp) = entry?;
        if stamp.value().first() != Some(&1) {
            continue;
        }
        let (stamp, id) = time_entry(key.value(), prefix)?;
        if matches(stamp) {
            let key = format!("{PREFIX}{id}");
            totals.adjust(&tx.require(&key)?, false)?;
            if position >= offset && keys.len() < limit {
                keys.push(key);
            }
            position += 1;
        }
    }
    Ok((totals, keys))
}

fn epoch_totals(tx: &Tx<'_>, table: &Snapshot<'_>, bounds: Range<u64>) -> Result<HistoryTotals> {
    let mut cursor = bounds.start;
    let mut totals = HistoryTotals::default();
    while cursor < bounds.end {
        if let Some(unit) = TIME_UNITS
            .into_iter()
            .find(|unit| cursor % *unit == 0 && *unit <= bounds.end - cursor)
        {
            totals.merge(table.load(&bucket_key(unit, cursor))?)?;
            cursor += unit;
        } else {
            let unit = TIME_UNITS[TIME_UNITS.len() - 1];
            let next = cursor
                .saturating_add(unit - (cursor % unit))
                .min(bounds.end);
            let (partial, _) =
                filtered_window(tx, table, "history:all:", cursor..next, 0, 0, |_| true)?;
            totals.merge(partial)?;
            cursor = next;
        }
    }
    Ok(totals)
}

pub(crate) fn history_page(
    tx: &Tx<'_>,
    provider: &str,
    window: HistoryWindow,
    offset: usize,
    limit: usize,
) -> Result<HistoryPage> {
    let table = Snapshot::open(tx)?;
    let prefix = format!("history:{provider}:");
    let (totals, keys) = match window {
        HistoryWindow::LocalDates(dates) => {
            let day = TIME_UNITS[0] as i64;
            let bound =
                |date: NaiveDate| date.and_time(NaiveTime::MIN).and_utc().timestamp_millis();
            let from = bound(dates.start).saturating_sub(day).max(0) as u64;
            let until = bound(dates.end).saturating_add(day).max(0) as u64;
            let (totals, keys) =
                filtered_window(tx, &table, &prefix, from..until, offset, limit, |stamp| {
                    i64::try_from(stamp)
                        .ok()
                        .and_then(DateTime::from_timestamp_millis)
                        .is_some_and(|time| {
                            dates.contains(&time.with_timezone(&Local).date_naive())
                        })
                })?;
            (totals.for_provider(provider), keys)
        }
        window => {
            let (summary, bounds) = match window {
                HistoryWindow::All => (table.load(ALL_HISTORY)?, None),
                HistoryWindow::Epoch(bounds) => {
                    (epoch_totals(tx, &table, bounds.clone())?, Some(bounds))
                }
                HistoryWindow::LocalDates(_) => unreachable!(),
            };
            let totals = summary.for_provider(provider);
            let keys = if (offset as u64) < totals.0.records && limit != 0 {
                indexed_page(&table, &prefix, bounds, offset, limit)?
            } else {
                Vec::new()
            };
            (totals, keys)
        }
    };
    Ok(HistoryPage {
        totals: totals.0,
        models: totals.1,
        keys,
    })
}
