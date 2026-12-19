use super::paths::{self, Dir, IO_ERROR};
use crate::{App, Tx, sha, text};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::ErrorKind;

fn key(id: &str, folder: &str, kind: &str, rel: &str) -> String {
    format!("workspace_owned:{id}:{folder}:{kind}:{}", sha(rel))
}

fn remember_dir(
    tx: &mut Tx<'_>,
    id: &str,
    folder: &str,
    rel: &str,
    parent: &Dir,
    dir: &Dir,
) -> Result<()> {
    tx.put(
        &key(id, folder, "dir", rel),
        &json!({
            "rel_path": rel, "parent_proof": parent.proof()?, "proof": dir.proof()?,
        }),
    )
}

pub(super) fn directory(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    folder: &str,
    rel: &str,
) -> Result<Dir> {
    anyhow::ensure!(crate::ident(id), "INVALID_TASK_ID");
    let root = paths::managed(app)?;
    let (task, created) = super::space::task_folder(&root, app, id)?;
    if created && folder == "inbox" {
        tx.put(
            &key(id, "inbox", "task", ""),
            &json!({"rel_path":"","parent_proof":root.proof()?,"proof":task.proof()?}),
        )?;
    }
    let (mut dir, created) = task.child_status(folder, true)?.context(IO_ERROR)?;
    if created {
        remember_dir(tx, id, folder, "", &task, &dir)?;
    }
    if !rel.is_empty() {
        let mut prefix = String::new();
        for name in paths::relative(rel)?.split('/') {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(name);
            let (child, created) = dir.child_status(name, true)?.context(IO_ERROR)?;
            if created {
                remember_dir(tx, id, folder, &prefix, &dir, &child)?;
            }
            dir = child;
        }
    }
    Ok(dir)
}

pub(super) fn remember_file(
    tx: &mut Tx<'_>,
    id: &str,
    folder: &str,
    rel: &str,
    parent: &Dir,
    file: &File,
) -> Result<()> {
    remember_file_proof(tx, id, folder, rel, parent, paths::file_proof(file)?)
}

pub(super) fn remember_file_proof(
    tx: &mut Tx<'_>,
    id: &str,
    folder: &str,
    rel: &str,
    parent: &Dir,
    proof: Value,
) -> Result<()> {
    tx.put(
        &key(id, folder, "file", rel),
        &json!({
            "rel_path": paths::relative(rel)?, "parent_proof": parent.proof()?, "proof": proof,
        }),
    )
}

pub(super) fn forget_file(tx: &mut Tx<'_>, id: &str, folder: &str, rel: &str) -> Result<()> {
    tx.del(&key(id, folder, "file", rel))
}

pub(super) fn owns_file(
    tx: &Tx<'_>,
    id: &str,
    folder: &str,
    rel: &str,
    parent: &Dir,
    file: &File,
) -> Result<bool> {
    let Some(witness) = tx.get(&key(id, folder, "file", rel))? else {
        return Ok(false);
    };
    Ok(witness["parent_proof"] == parent.proof()? && witness["proof"] == paths::file_proof(file)?)
}

pub(super) fn staging_witness(tx: &Tx<'_>, id: &str, dir: &Dir) -> Result<Option<Value>> {
    let Some(record) = tx.get(&key(id, "staging", "dir", ""))? else {
        return Ok(None);
    };
    let parent = dir.parent().context(IO_ERROR)?;
    Ok(owned_dir(&record, parent, dir)?.then_some(record))
}

pub(super) fn restore_staging_witness(
    tx: &mut Tx<'_>,
    id: &str,
    dir: &Dir,
    record: Option<&Value>,
) -> Result<()> {
    if let Some(record) = record {
        let parent = dir.parent().context(IO_ERROR)?;
        anyhow::ensure!(
            owned_dir(record, parent, dir)?,
            "WORKSPACE_RECOVERY_UNVERIFIED"
        );
        let key = key(id, "staging", "dir", "");
        if let Some(existing) = tx.get(&key)? {
            anyhow::ensure!(&existing == record, "WORKSPACE_RECOVERY_UNVERIFIED");
        } else {
            tx.put(&key, record)?;
        }
    }
    Ok(())
}

pub(crate) fn undo_inputs(app: &App, rows: &BTreeMap<String, Option<Value>>) {
    let mut owned = Vec::new();
    for (key, record) in rows {
        let Some(record) = record else { continue };
        let Some((id, rest)) = key
            .strip_prefix("workspace_owned:")
            .and_then(|rest| rest.split_once(":inbox:"))
        else {
            continue;
        };
        let Some((kind, _)) = rest.split_once(':') else {
            continue;
        };
        let Some(rel) = record["rel_path"].as_str() else {
            continue;
        };
        owned.push((kind, id, rel, record));
    }
    owned.sort_by_key(|(kind, _, rel, _)| {
        (
            match *kind {
                "file" => 0,
                "dir" => 1,
                _ => 2,
            },
            Reverse(rel.len()),
        )
    });
    for (kind, id, rel, record) in owned {
        if undo_one(app, id, kind, rel, record).is_err() {
            eprintln!("有一项未入账的附件未能安全撤回，请核对工作区。");
        }
        if kind == "file" {
            super::space::invalidate(app);
        }
    }
}

fn undo_one(app: &App, id: &str, kind: &str, rel: &str, record: &Value) -> Result<()> {
    let root = paths::managed(app)?;
    anyhow::ensure!(crate::ident(id), "INVALID_TASK_ID");
    let Some(task) = root.child(id, false)? else {
        return Ok(());
    };
    let (parent, name) = if kind == "task" {
        drop(task);
        (root, id)
    } else if kind == "dir" && rel.is_empty() {
        (task, "inbox")
    } else {
        let Some(dir) = task.child("inbox", false)? else {
            return Ok(());
        };
        let Some(found) = dir.parent_for(paths::relative(rel)?, false)? else {
            return Ok(());
        };
        found
    };
    anyhow::ensure!(
        parent.proof()? == record["parent_proof"],
        "WORKSPACE_RECOVERY_UNVERIFIED"
    );
    if kind == "file" {
        return paths::remove_owned(&parent, name, &record["proof"]);
    }
    if matches!(kind, "dir" | "task")
        && let Some(current) = parent.child(name, false)?
    {
        anyhow::ensure!(
            owned_dir(record, &parent, &current)?,
            "WORKSPACE_RECOVERY_UNVERIFIED"
        );
        drop(current);
        match fs::remove_dir(parent.path().join(name)) {
            Ok(()) => parent.sync()?,
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
                ) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn owned_dir(record: &Value, parent: &Dir, current: &Dir) -> Result<bool> {
    Ok(record["parent_proof"] == parent.proof()? && record["proof"] == current.proof()?)
}

fn safe_parent<'a>(dir: &Dir, rel: &'a str) -> Option<(Dir, &'a str)> {
    dir.parent_for(rel, false).ok().flatten()
}

pub(super) fn tracked(tx: &Tx<'_>, id: &str, folder: &str) -> Result<bool> {
    Ok(tx.get(&key(id, folder, "dir", ""))?.is_some())
}

pub(super) fn clear_known(
    app: &App,
    tx: &mut Tx<'_>,
    task: &Dir,
    id: &str,
    folder: &str,
) -> Result<bool> {
    let Some(owner) = tx.get(&key(id, folder, "dir", ""))? else {
        return Ok(true);
    };
    let Some(dir) = task.child(folder, false)? else {
        return Ok(true);
    };
    if !owned_dir(&owner, task, &dir)? {
        return Ok(true);
    }
    let mut pending = false;
    for (record_key, record) in tx.scan(&format!("workspace_owned:{id}:{folder}:file:"))? {
        let Some((parent, name)) = dir.parent_for(text(&record, "rel_path")?, false)? else {
            continue;
        };
        if record["parent_proof"] != parent.proof()? {
            continue;
        }
        let handle = match paths::file_open(&parent, name, false, false) {
            Ok(handle) => handle,
            Err(_) => {
                pending = true;
                continue;
            }
        };
        if let Some(file) = handle {
            if record["proof"] != paths::file_proof(&file)? {
                continue;
            }
            let size = file.metadata()?.len();
            drop(file);
            let removed = super::space::Change::new(app);
            if paths::remove_owned(&parent, name, &record["proof"]).is_err() {
                pending = true;
                continue;
            }
            removed.apply(id, folder, size, 0);
        }
        tx.del(&record_key)?;
    }
    if pending {
        return Ok(false);
    }
    let mut directories = tx.scan(&format!("workspace_owned:{id}:{folder}:dir:"))?;
    directories.sort_by_key(|(_, record)| Reverse(record["rel_path"].as_str().map_or(0, str::len)));
    drop(dir);
    for (record_key, record) in directories {
        let Some(rel) = record["rel_path"].as_str() else {
            continue;
        };
        let located = if rel.is_empty() {
            Some((task.clone(), folder))
        } else {
            let current = task.child(folder, false).ok().flatten();
            current.and_then(|current| safe_parent(&current, rel))
        };
        let Some((parent, name)) = located else {
            continue;
        };
        let Some(child) = parent.child(name, false).ok().flatten() else {
            continue;
        };
        if !owned_dir(&record, &parent, &child)? {
            continue;
        }
        drop(child);
        match fs::remove_dir(parent.path().join(name)) {
            Ok(()) => {
                parent.sync()?;
                tx.del(&record_key)?;
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::DirectoryNotEmpty | ErrorKind::NotFound
                ) => {}
            Err(_) => return Err(anyhow::anyhow!(IO_ERROR)),
        }
    }
    Ok(true)
}
