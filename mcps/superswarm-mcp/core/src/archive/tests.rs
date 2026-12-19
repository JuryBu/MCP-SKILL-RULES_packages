use super::{Outboxes, checked_task, commit_move, mark_pending, parent};
use crate::{App, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::fs;

const ID: &str = "archive_fixture";
const KEY: &str = "task:archive_fixture";

fn setup() -> Result<(tempfile::TempDir, App, Outboxes, Value)> {
    let (directory, app) = test_app()?;
    let outboxes = Outboxes {
        live: parent(&app, "workspaces", ID, true)?.join("outbox"),
        saved: parent(&app, "archives", ID, true)?.join("outbox"),
    };
    fs::create_dir(&outboxes.live)?;
    let snapshot = json!({
        "id": ID,
        "internal_phase": "completed",
        "manifest": [{"rel_path": "result.txt"}],
        "iteration": {"group_id": "example"},
        "result": "initial",
    });
    app.write(|tx| tx.put(KEY, &snapshot))?;
    Ok((directory, app, outboxes, snapshot))
}

fn update(app: &App, edit: impl FnOnce(&mut Value)) -> Result<()> {
    app.write(|tx| {
        let mut current = tx.require(KEY)?;
        edit(&mut current);
        tx.put(KEY, &current)
    })
}

#[test]
fn both_archive_writes_preserve_newer_unrelated_data() -> Result<()> {
    let (_directory, app, outboxes, snapshot) = setup()?;
    update(&app, |task| task["result"] = json!("edited before pending"))?;
    let pending = mark_pending(&app, ID, true, &snapshot)?;
    assert_eq!(pending["archive_pending"], true);
    assert_eq!(pending["result"], "edited before pending");

    update(&app, |task| task["result"] = json!("edited before move"))?;
    commit_move(&app, ID, true, &pending, &outboxes, false)?;
    assert!(outboxes.location()?);
    let recorded = app.read(|tx| tx.require(KEY))?;
    assert_eq!(recorded["archived"], true);
    assert_eq!(recorded["archive_pending"], false);
    assert_eq!(recorded["result"], "edited before move");
    Ok(())
}

#[test]
fn archive_writes_recheck_manifest_and_protection_before_moving() -> Result<()> {
    let (_directory, app, outboxes, snapshot) = setup()?;
    update(&app, |task| {
        task["manifest"][0]["rel_path"] = json!("new.txt")
    })?;
    let error = mark_pending(&app, ID, true, &snapshot).unwrap_err();
    assert!(error.to_string().starts_with("ARCHIVE_CONFLICT"));
    let current = app.read(|tx| tx.require(KEY))?;
    assert!(current.get("archive_pending").is_none());
    let pending = mark_pending(&app, ID, true, &current)?;

    update(&app, |task| {
        task["manifest"][0]["rel_path"] = json!("newer.txt")
    })?;
    let error = commit_move(&app, ID, true, &pending, &outboxes, false).unwrap_err();
    assert!(error.to_string().starts_with("ARCHIVE_CONFLICT"));
    assert!(!outboxes.location()?);

    update(&app, |task| task["manifest"] = pending["manifest"].clone())?;
    app.write(|tx| tx.put("iteration_best:example", &json!({"task_id": ID})))?;
    let error = commit_move(&app, ID, true, &pending, &outboxes, false).unwrap_err();
    assert!(error.to_string().starts_with("ARCHIVE_PROTECTED"));
    assert!(!outboxes.location()?);
    assert_eq!(app.read(|tx| tx.require(KEY))?["archive_pending"], true);
    Ok(())
}

#[test]
fn pending_move_can_be_finished_after_a_rename_without_repeating_it() -> Result<()> {
    let (_directory, app, outboxes, snapshot) = setup()?;
    let pending = mark_pending(&app, ID, true, &snapshot)?;
    fs::rename(&outboxes.live, &outboxes.saved)?;
    let error = commit_move(&app, ID, true, &pending, &outboxes, false).unwrap_err();
    assert!(error.to_string().starts_with("ARCHIVE_CONFLICT"));
    assert!(outboxes.location()?);
    assert_eq!(app.read(|tx| tx.require(KEY))?["archive_pending"], true);

    let recovered = app.read(|tx| checked_task(tx, ID, true, None))?;
    commit_move(&app, ID, true, &recovered, &outboxes, true)?;
    let recorded = app.read(|tx| tx.require(KEY))?;
    assert_eq!(recorded["archived"], true);
    assert_eq!(recorded["archive_pending"], false);
    assert!(outboxes.location()?);
    Ok(())
}
