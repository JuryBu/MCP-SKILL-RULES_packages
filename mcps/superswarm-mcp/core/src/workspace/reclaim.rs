use super::paths::{self, Dir, IO_ERROR};
use super::{cache, ownership, space};
use crate::{App, Tx, ident, now, phase, text};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::fs;

const PREFIX: &str = "workspace_due:";
const FOLDERS: [&str; 2] = ["staging", "inbox"];
const BATCH: usize = 8;

fn terminal_at(task: &Value) -> Option<u64> {
    match phase(task) {
        "completed" | "failed" | "cancelled" | "expired" => task["completed_at"].as_u64(),
        _ => None,
    }
}

fn key(folder: &str, stamp: u64, id: &str) -> String {
    format!("{PREFIX}{folder}:{stamp:020}:{id}")
}

fn marker(folder: &str, id: &str) -> String {
    format!("workspace_cleaned:{folder}:{id}")
}

pub(crate) fn mark_terminal(tx: &mut Tx<'_>, task: &Value) -> Result<()> {
    let Some(stamp) = terminal_at(task) else {
        return Ok(());
    };
    let id = text(task, "id")?;
    for folder in FOLDERS {
        if ownership::tracked(tx, id, folder)? && tx.get(&marker(folder, id))?.is_none() {
            tx.put(&key(folder, stamp, id), &json!(id))?;
        }
    }
    Ok(())
}

pub(crate) fn prepare(app: &App) -> Result<()> {
    cache::prepare(app)?;
    let root = paths::managed(app)?;
    if space::refresh(app, &root).is_err() {
        space::invalidate(app);
        return Ok(());
    }
    let mut missing = Vec::new();
    app.read(|tx| {
        for entry in fs::read_dir(root.path()).context(IO_ERROR)? {
            let entry = entry.context(IO_ERROR)?;
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if !ident(&id) {
                continue;
            }
            let mut tracked = false;
            for folder in FOLDERS {
                if ownership::tracked(tx, &id, folder)? && tx.get(&marker(folder, &id))?.is_none() {
                    tracked = true;
                    break;
                }
            }
            if !tracked {
                continue;
            }
            if let Some(task) = tx.get(&format!("task:{id}"))?
                && task["id"] == id
                && let Some(stamp) = terminal_at(&task)
            {
                for folder in FOLDERS {
                    let due = key(folder, stamp, &id);
                    if ownership::tracked(tx, &id, folder)?
                        && tx.get(&marker(folder, &id))?.is_none()
                        && tx.get(&due)?.is_none()
                    {
                        missing.push((due, id.clone()));
                    }
                }
            }
        }
        Ok(())
    })?;
    for group in missing.chunks(128) {
        app.write(|tx| {
            for (due, id) in group {
                tx.put(due, &json!(id))?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn clean(app: &App, tx: &mut Tx<'_>, root: &Dir, due: &str, id: &str, folder: &str) -> Result<()> {
    if !ident(id) {
        return tx.del(due);
    }
    let Some(task) = tx.get(&format!("task:{id}"))? else {
        return tx.del(due);
    };
    let Some(stamp) = terminal_at(&task) else {
        return tx.del(due);
    };
    if task["id"] != id || key(folder, stamp, id) != due {
        return tx.del(due);
    }
    if let Some(dir) = root.child(id, false)?
        && !ownership::clear_known(app, tx, &dir, id, folder)?
    {
        return Ok(());
    }
    tx.del(due)?;
    tx.put(&marker(folder, id), &json!(stamp))
}

pub(super) fn pressure(
    app: &App,
    tx: &mut Tx<'_>,
    root: &Dir,
    maximum: u64,
    skip: Option<&str>,
) -> Result<()> {
    let current = now();
    let mut candidates = Vec::new();
    for folder in FOLDERS {
        let prefix = format!("{PREFIX}{folder}:");
        for (due, value) in tx.scan(&prefix)? {
            let Some(id) = value.as_str().filter(|id| ident(id) && Some(*id) != skip) else {
                continue;
            };
            let Some(stamp) = due
                .strip_prefix(&prefix)
                .and_then(|rest| rest.split_once(':'))
                .and_then(|(stamp, _)| stamp.parse::<u64>().ok())
                .filter(|stamp| *stamp <= current)
            else {
                continue;
            };
            let seen = tx
                .get(&format!("workspace_seen:{id}"))?
                .and_then(|value| value.as_u64())
                .unwrap_or(stamp);
            candidates.push((seen.max(stamp), id.to_owned(), folder, due));
        }
    }
    candidates.sort_unstable();
    for (_, id, folder, due) in candidates {
        if space::used(app, root)? <= maximum {
            break;
        }
        clean(app, tx, root, &due, &id, folder)?;
    }
    Ok(())
}

pub fn sweep(app: &App) -> Result<()> {
    let root = paths::managed(app)?;
    let current = now();
    let ttl = app.config["workspace_ttl_hours"]
        .as_u64()
        .unwrap_or(168)
        .saturating_mul(3_600_000);
    for folder in FOLDERS {
        let prefix = format!("{PREFIX}{folder}:");
        let Some(until) = current.checked_sub(if folder == "inbox" { ttl } else { 0 }) else {
            continue;
        };
        let end = format!("{prefix}{until:020};");
        let mut after = prefix.clone();
        loop {
            let jobs = app.read(|tx| {
                Ok(tx
                    .page(&prefix, &after, BATCH)?
                    .into_iter()
                    .take_while(|(key, _)| key < &end)
                    .collect::<Vec<_>>())
            })?;
            let Some((cursor, _)) = jobs.last() else {
                break;
            };
            after.clone_from(cursor);
            app.file_write(None, |tx| {
                for (due, value) in &jobs {
                    if tx.get(due)?.as_ref() != Some(value) {
                        continue;
                    }
                    if let Some(id) = value.as_str() {
                        clean(app, tx, &root, due, id, folder)?;
                    } else {
                        tx.del(due)?;
                    }
                }
                Ok(())
            })?;
            if jobs.len() < BATCH {
                break;
            }
            std::thread::yield_now();
        }
    }
    let cap = space::ceiling(app);
    if app
        .storage()
        .lock()
        .map_or(true, |meter| meter.requires_check(&root, cap))
    {
        app.file_write(None, |tx| {
            if space::refresh(app, &root)? > cap {
                pressure(app, tx, &root, cap, None)?;
            }
            Ok(())
        })?;
    }
    cache::sweep(app)
}
