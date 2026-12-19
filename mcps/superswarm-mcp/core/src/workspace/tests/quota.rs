use super::*;
use crate::workspace::space;
use std::path::Path;

fn actual(root: &Path) -> Result<u64> {
    let mut total = 0;
    for child in fs::read_dir(root)? {
        let child = child?;
        let meta = child.metadata()?;
        total += if meta.is_dir() {
            actual(&child.path())?
        } else {
            meta.len()
        };
    }
    Ok(total)
}

fn check(app: &App, scans: usize) -> Result<()> {
    let disk = actual(&app.root().join("workspaces"))?;
    assert_eq!(space::used(app, &paths::managed(app)?)?, disk);
    assert_eq!(space::stats(app), (disk, scans));
    Ok(())
}

#[test]
fn batch_reuses_only_the_same_directory_and_checks_each_new_source() -> Result<()> {
    let (_root, app) = test_app()?;
    let first = tempfile::tempdir()?;
    let second = tempfile::tempdir()?;
    let source = first.path().join("one.txt");
    let other = second.path().join("one.txt");
    fs::write(&source, b"first")?;
    fs::write(&other, b"second")?;
    let mut record = task("batch");
    app.file_write(None, |tx| {
        ingest(
            &app,
            tx,
            &mut record,
            &json!({"attachments":[
                {"path":source,"rel_path":"group/a.txt"},
                {"path":source,"rel_path":"group/b.txt"},
                {"path":other,"rel_path":"elsewhere/b.txt"},
                {"path":source,"rel_path":"group/c.txt"}
            ]}),
        )?;
        tx.save_task(&record)
    })?;
    let inbox = app.root().join("workspaces/batch/inbox");
    assert_eq!(fs::read(inbox.join("group/b.txt"))?, b"first");
    assert_eq!(fs::read(inbox.join("elsewhere/b.txt"))?, b"second");
    assert_eq!(fs::read(inbox.join("group/c.txt"))?, b"first");
    let mut next = task("refused");
    rejected(
        app.file_write(None, |tx| {
            ingest(
                &app,
                tx,
                &mut next,
                &json!({"attachments":[source,inbox.join("group/a.txt")]}),
            )
        }),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    assert!(!app.root().join("workspaces/refused/inbox/one.txt").exists());
    Ok(())
}

#[test]
fn first_chunk_refused_by_marker_budget_is_retryable_with_the_same_id() -> Result<()> {
    let runtime = tempfile::tempdir()?;
    let root = runtime.path().join("workspaces");
    fs::create_dir(&root)?;
    let other = root.join("other");
    fs::File::create(&other)?.set_len(1024 * 1024 - 5)?;
    let app = App::open(runtime.path(), json!({"max_workspaces_disk_mb":1}))?;
    let mut record = task("retry");
    rejected(
        stage(&app, &mut record, "file", "outbox", "note.txt", 0, b"abc"),
        "WORKSPACES_DISK_LIMIT",
    );
    assert_eq!(actual(&root.join("retry"))?, 0);
    fs::remove_file(other)?;
    stage(&app, &mut record, "file", "outbox", "note.txt", 0, b"abc")?;
    assert_eq!(space::stats(&app).0, actual(&root)?);
    Ok(())
}

#[cfg(windows)]
#[test]
fn locked_input_is_retried_and_unrelated_nested_growth_is_observed() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    let runtime = tempfile::tempdir()?;
    let assets = tempfile::tempdir()?;
    let path = assets.path().join("sample.txt");
    fs::write(&path, b"input")?;
    let app = App::open(
        runtime.path(),
        json!({"max_workspaces_disk_mb":1,"workspace_ttl_hours":0}),
    )?;
    let mut record = task("locked");
    app.file_write(None, |tx| {
        ingest(&app, tx, &mut record, &json!({"attachments":[path]}))?;
        terminal(tx, &mut record, 1)
    })?;
    let input = app.root().join("workspaces/locked/inbox/sample.txt");
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&input)?;
    sweep(&app)?;
    assert!(input.exists());
    drop(lock);
    sweep(&app)?;
    assert!(!input.exists());
    let file = fs::File::create(app.root().join("workspaces/locked/other"))?;
    file.set_len(1024 * 1024)?;
    file.sync_all()?;
    drop(file);
    rejected(
        app.file_write(None, |tx| space::check(&app, tx, "next", 1, "inbox")),
        "WORKSPACES_DISK_LIMIT",
    );
    rejected(
        space::check_restore(&app, "next", 1),
        "WORKSPACES_DISK_LIMIT",
    );
    Ok(())
}

#[test]
fn copies_writes_reservations_and_truncation_do_not_rescan() -> Result<()> {
    let (_root, app) = test_app()?;
    let assets = tempfile::tempdir()?;
    let mut sources = Vec::new();
    for index in 0..16 {
        let source = assets.path().join(format!("item{index}.txt"));
        fs::write(&source, vec![b'x'; index + 32])?;
        sources.push(source);
    }
    let mut record = task("measure");
    app.file_write(None, |tx| {
        ingest(&app, tx, &mut record, &json!({"attachments":sources}))?;
        tx.save_task(&record)
    })?;
    check(&app, 1)?;
    let mut offset = 0;
    for payload in [b"begin", b"later", b"again"] {
        stage(
            &app,
            &mut record,
            "pick",
            "outbox",
            "pick.txt",
            offset,
            payload,
        )?;
        offset += payload.len() as u64;
        check(&app, 1)?;
    }
    let reserved = space::stats(&app).0;
    let args = commit_args("pick", "outbox", "pick.txt", b"beginlateragain");
    invoke(&app, &mut record, "workspace_commit_artifact", args.clone())?;
    assert!(space::stats(&app).0 < reserved);
    invoke(&app, &mut record, "workspace_commit_artifact", args)?;
    check(&app, 1)?;
    app.write(|tx| {
        finish(&app, tx, &mut record, &json!({}))?;
        terminal(tx, &mut record, 1)
    })?;
    check(&app, 1)?;
    sweep(&app)?;
    let count = space::stats(&app).1;
    check(&app, count)?;
    sweep(&app)?;
    check(&app, count)?;
    assert_eq!(
        fs::read(app.root().join("workspaces/measure/outbox/pick.txt"))?,
        b"beginlateragain"
    );
    Ok(())
}

#[test]
fn failed_file_transaction_accounts_for_published_bytes_and_discarded_inputs() -> Result<()> {
    let (_root, app) = test_app()?;
    let assets = tempfile::tempdir()?;
    let path = assets.path().join("input.txt");
    fs::write(&path, b"input")?;
    let mut record = task("rolled_back");
    rejected(
        app.file_write(None, |tx| -> Result<()> {
            ingest(&app, tx, &mut record, &json!({"attachments":[path]}))?;
            finish(
                &app,
                tx,
                &mut record,
                &json!({"inline_artifacts":[{"rel_path":"done.txt","data":"survives"}]}),
            )?;
            bail!("REJECTED")
        }),
        "REJECTED",
    );
    let root = app.root().join("workspaces");
    assert!(!root.join("rolled_back/inbox/input.txt").exists());
    assert_eq!(
        fs::read(root.join("rolled_back/outbox/done.txt"))?,
        b"survives"
    );
    assert_eq!(space::used(&app, &paths::managed(&app)?)?, actual(&root)?);
    Ok(())
}

#[test]
fn replacing_a_manifest_requires_room_for_the_whole_temporary_file() -> Result<()> {
    let runtime = tempfile::tempdir()?;
    let config = json!({"max_workspaces_disk_mb":1});
    let mut record = task("replacement");
    let store = runtime.path().join("workspaces");
    let dir = store.join("replacement");
    fs::create_dir_all(&dir)?;
    let snapshot = serde_json::to_vec(&json!({"task_id":"replacement","manifest":[]}))?;
    let original = vec![b'x'; snapshot.len()];
    let manifest = dir.join("manifest.json");
    fs::write(&manifest, &original)?;
    fs::File::create(store.join("other"))?.set_len(1024 * 1024 - 2 * snapshot.len() as u64 + 1)?;
    let app = App::open(runtime.path(), config)?;
    rejected(
        app.write(|tx| finish(&app, tx, &mut record, &json!({}))),
        "WORKSPACES_DISK_LIMIT",
    );
    assert_eq!(fs::read(&manifest)?, original);
    fs::remove_file(store.join("other"))?;
    app.write(|tx| finish(&app, tx, &mut record, &json!({})))?;
    assert_eq!(fs::read(&manifest)?, snapshot);
    assert_eq!(space::stats(&app).0, actual(&store)?);
    Ok(())
}
