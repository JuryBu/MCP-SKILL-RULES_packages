use super::{call, finish, ingest, paths, sweep, verify_artifacts};
use crate::{App, Tx, sha, test_app};
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::fs;

mod grants;
mod mime;
mod quota;
mod v21;

fn task(id: &str) -> Value {
    json!({
        "id": id, "task_id": id, "provider": "gemini_web", "slot_id": "test_slot",
        "queue": "test_queue", "revision": 1, "internal_phase": "claimed_by_model",
        "created_at": 1, "lease_generation": 1, "message_seq": 0,
        "workspace": null, "inbox_manifest": [], "manifest": [], "notify_caller": null,
    })
}

fn invoke(app: &App, task: &mut Value, tool: &str, args: Value) -> Result<Value> {
    app.write(|tx| call(app, tx, task, tool, &args))
}

fn stage(
    app: &App,
    task: &mut Value,
    file: &str,
    root: &str,
    path: &str,
    offset: u64,
    bytes: &[u8],
) -> Result<Value> {
    invoke(
        app,
        task,
        "workspace_write_chunk",
        json!({
            "file_id": file, "target_root": root, "rel_path": path, "offset": offset,
            "data_base64": STANDARD.encode(bytes), "chunk_sha256": sha(bytes),
        }),
    )
}

fn commit_args(file: &str, root: &str, path: &str, body: &[u8]) -> Value {
    json!({
        "file_id": file, "target_root": root, "rel_path": path,
        "file_sha256": sha(body), "total_bytes": body.len(),
    })
}

fn rejected<T: std::fmt::Debug>(result: Result<T>, code: &str) {
    let error = result.expect_err("原操作应该被拒绝").to_string();
    assert!(error.starts_with(code), "期望 {code}，实际 {error}");
}

fn terminal(tx: &mut Tx<'_>, task: &mut Value, when: u64) -> Result<()> {
    task["internal_phase"] = json!("completed");
    task["completed_at"] = json!(when);
    tx.save_task(task)
}

#[test]
fn cached_block_reads_still_verify_the_requested_bytes() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mut record = task("block_read");
    let payload = vec![31u8; 97000];
    stage(&app, &mut record, "part", "outbox", "data.bin", 0, &payload)?;
    invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit_args("part", "outbox", "data.bin", &payload),
    )?;
    let args = json!({"root":"outbox","rel_path":"data.bin","offset":32767,"length":33000});
    for _ in 0..2 {
        let data = invoke(&app, &mut record, "workspace_read_chunk", args.clone())?;
        assert_eq!(data["chunk_sha256"], sha(&payload[32767..65767]));
        assert_eq!(data["file_sha256"], sha(&payload));
    }
    let original = app.root().join("workspaces/block_read/outbox/data.bin");
    fs::rename(&original, original.with_extension("saved"))?;
    fs::write(&original, vec![32u8; payload.len()])?;
    let mut permissions = original.metadata()?.permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&original, permissions)?;
    rejected(
        invoke(&app, &mut record, "workspace_read_chunk", args),
        "ARTIFACT_CHECKSUM_MISMATCH",
    );
    Ok(())
}

#[test]
fn chunks_resume_after_reopen_and_outbox_is_write_once() -> Result<()> {
    let (root, app) = test_app()?;
    let mut record = task("chunk_test");
    let end = stage(
        &app,
        &mut record,
        "file_one",
        "outbox",
        "nested/result.txt",
        3,
        b"def",
    )?;
    assert_eq!(end["offset"], 3);
    rejected(
        stage(
            &app,
            &mut record,
            "file_one",
            "outbox",
            "nested/result.txt",
            2,
            b"cd",
        ),
        "CHUNK_CONFLICT",
    );
    rejected(
        stage(
            &app,
            &mut record,
            "file_one",
            "outbox",
            "nested/result.txt",
            3,
            b"xxx",
        ),
        "CHUNK_CONFLICT",
    );
    rejected(
        stage(
            &app,
            &mut record,
            "file_one",
            "outbox",
            "other.txt",
            0,
            b"abc",
        ),
        "CHUNK_CONFLICT",
    );
    let commit = commit_args("file_one", "outbox", "nested/result.txt", b"abcdef");
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit.clone(),
        ),
        "ARTIFACT_INCOMPLETE",
    );
    let config = (*app.config).clone();
    drop(app);
    let app = App::open(root.path(), config)?;
    assert_eq!(
        stage(
            &app,
            &mut record,
            "file_one",
            "outbox",
            "nested/result.txt",
            3,
            b"def"
        )?,
        end
    );
    stage(
        &app,
        &mut record,
        "file_one",
        "outbox",
        "nested/result.txt",
        0,
        b"abc",
    )?;
    let mut cancelled = record.clone();
    rejected(
        app.write(|tx| -> Result<()> {
            call(
                &app,
                tx,
                &mut cancelled,
                "workspace_commit_artifact",
                &commit,
            )?;
            bail!("TEST_ROLLBACK");
        }),
        "TEST_ROLLBACK",
    );
    let entry = invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit.clone(),
    )?;
    assert_eq!(
        invoke(&app, &mut record, "workspace_commit_artifact", commit)?,
        entry
    );
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit_args("file_two", "outbox", "nested/result.txt", b"different"),
        ),
        "ARTIFACT_CONFLICT",
    );
    let snapshot = invoke(
        &app,
        &mut record,
        "workspace_read_chunk",
        json!({
            "root": "outbox", "rel_path": "nested/result.txt", "offset": 2, "length": 256, "encoding": "utf8",
        }),
    )?;
    assert_eq!(snapshot["data"], "cdef");
    assert_eq!(snapshot["length"], 4);
    assert_eq!(snapshot["file_sha256"], sha(b"abcdef"));
    assert_eq!(snapshot["chunk_sha256"], sha(b"cdef"));
    assert_eq!(snapshot["eof"], true);
    let binary = invoke(
        &app,
        &mut record,
        "workspace_read_chunk",
        json!({"root":"outbox","rel_path":"nested/result.txt","offset":2,"length":256}),
    )?;
    assert_eq!(binary["data"], "Y2RlZg==");
    assert_eq!(verify_artifacts(&app, &record)?, vec![entry]);
    Ok(())
}

#[test]
fn workspace_requires_grant_and_current_base() -> Result<()> {
    let (_root, app) = test_app()?;
    let input = tempfile::tempdir()?;
    fs::create_dir(input.path().join("allowed"))?;
    fs::write(input.path().join("allowed/original.txt"), b"old")?;
    fs::write(input.path().join("hidden.txt"), b"hidden")?;
    let mut record = task("external");
    let read = |path: &str| json!({"root": "workspace", "rel_path": path, "offset": 0, "length": 32, "encoding": "base64"});
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_read_chunk",
            read("allowed/original.txt"),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    record["workspace"] =
        json!({"root_path": input.path(), "access": "ro", "allowed_globs": ["allowed/*.txt"]});
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_read_chunk",
            read("hidden.txt"),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    let listed = invoke(
        &app,
        &mut record,
        "workspace_list",
        json!({"root": "workspace"}),
    )?;
    assert_eq!(
        listed["entries"],
        json!([{"rel_path": "allowed", "kind": "directory"}])
    );
    rejected(
        stage(
            &app,
            &mut record,
            "base_test",
            "workspace",
            "allowed/original.txt",
            0,
            b"new",
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    record["workspace"]["access"] = json!("rw");
    stage(
        &app,
        &mut record,
        "base_test",
        "workspace",
        "allowed/original.txt",
        0,
        b"new",
    )?;
    let mut commit = commit_args("base_test", "workspace", "allowed/original.txt", b"new");
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit.clone(),
        ),
        "INVALID_ARGUMENT",
    );
    commit["expected_base_sha256"] = json!(sha(b"not the base"));
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit.clone(),
        ),
        "WORKSPACE_BASE_MISMATCH",
    );
    assert_eq!(fs::read(input.path().join("allowed/original.txt"))?, b"old");
    commit["expected_base_sha256"] = json!(sha(b"old"));
    let artifact = invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit.clone(),
    )?;
    assert_eq!(
        invoke(&app, &mut record, "workspace_commit_artifact", commit)?,
        artifact
    );
    assert_eq!(fs::read(input.path().join("allowed/original.txt"))?, b"new");
    fs::write(input.path().join("allowed/original.txt"), b"edited")?;
    rejected(
        verify_artifacts(&app, &record),
        "ARTIFACT_CHECKSUM_MISMATCH",
    );
    Ok(())
}

#[test]
fn refuses_escaping_and_alias_paths() -> Result<()> {
    let (_root, app) = test_app()?;
    let outside = tempfile::tempdir()?;
    let access = tempfile::tempdir()?;
    fs::write(outside.path().join("guard.txt"), b"untouched")?;
    let redirected = access.path().join("redirected");
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), &redirected)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        for path in [redirected.as_path(), outside.path()] {
            ensure!(
                path.to_str()
                    .is_some_and(|name| !name.chars().any(|ch| "\r\n%!\"&|<>^()".contains(ch))),
                "TEST_JUNCTION_PATH_UNSUPPORTED"
            );
        }
        let result = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&redirected)
            .arg(outside.path())
            .creation_flags(0x0800_0000)
            .output()?;
        ensure!(result.status.success(), "TEST_JUNCTION_SETUP_FAILED");
    }
    fs::hard_link(
        outside.path().join("guard.txt"),
        access.path().join("hard_link.txt"),
    )?;
    let mut record = task("path_test");
    record["workspace"] = json!({"root_path": access.path(), "access": "rw"});
    for path in [
        "../guard.txt",
        "/guard.txt",
        "C:/guard.txt",
        "dir\\guard.txt",
        "data.txt:secret",
        "trailing. ",
        "NUL.txt",
        "redirected/guard.txt",
        "hard_link.txt",
    ] {
        rejected(
            invoke(
                &app,
                &mut record,
                "workspace_read_chunk",
                json!({
                    "root": "workspace", "rel_path": path, "offset": 0, "length": 32, "encoding": "base64",
                }),
            ),
            "WORKSPACE_OUT_OF_BOUNDS",
        );
        rejected(
            stage(
                &app,
                &mut record,
                "path_test",
                "workspace",
                path,
                0,
                b"would not be written",
            ),
            "WORKSPACE_OUT_OF_BOUNDS",
        );
    }
    rejected(
        app.write(|tx| {
            ingest(
                &app,
                tx,
                &mut record,
                &json!({
                    "attachments": [redirected.join("guard.txt")],
                }),
            )
        }),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    assert_eq!(fs::read(outside.path().join("guard.txt"))?, b"untouched");
    Ok(())
}

#[test]
fn inline_expected_artifacts_and_readonly_hardlink() -> Result<()> {
    let runtime = tempfile::tempdir()?;
    let app = App::open(runtime.path(), json!({"workspace_ttl_hours": 0}))?;
    let mut original = task("original");
    let inline = json!([{"rel_path": "folder/answer.txt", "data": "正文", "sha256": sha("正文")}]);
    let location = app.root().join("workspaces/original");
    rejected(
        app.write(|tx| {
            finish(
                &app,
                tx,
                &mut original,
                &json!({
                    "inline_artifacts": inline, "expected_artifacts": ["not-written"],
                }),
            )
        }),
        "EXPECTED_ARTIFACT_MISSING",
    );
    assert!(!location.exists());
    app.write(|tx| {
        finish(&app, tx, &mut original, &json!({
            "inline_artifacts": inline, "expected_artifacts": [{"rel_path": "folder/answer.txt", "sha256": sha("正文")}],
        }))?;
        terminal(tx, &mut original, 10)
    })?;
    let verified = verify_artifacts(&app, &original)?;
    let snapshot: Value = serde_json::from_reader(fs::File::open(location.join("manifest.json"))?)?;
    assert_eq!(snapshot["manifest"], json!(verified));
    let mut discarded = task("discarded");
    let rejected_input = app.file_write(None, |tx| {
        ingest(
            &app,
            tx,
            &mut discarded,
            &json!({
                "attach_artifacts_from_tasks":[{"task_id":"original"},{"task_id":"missing"}]
            }),
        )
    });
    assert!(rejected_input.is_err());
    assert!(!app.root().join("workspaces/discarded").exists());
    assert_eq!(verify_artifacts(&app, &original)?, verified);
    assert!(
        location
            .join("outbox/folder/answer.txt")
            .metadata()?
            .permissions()
            .readonly()
    );
    let mut receiver = task("receiver");
    app.write(|tx| ingest(&app, tx, &mut receiver, &json!({
        "attach_artifacts_from_tasks": [{"task_id": "original", "artifact_ids": [verified[0]["artifact_id"]]}],
    })))?;
    let from = fs::File::open(location.join("outbox/folder/answer.txt"))?;
    let to = fs::File::open(
        app.root()
            .join("workspaces/receiver/inbox/original/folder/answer.txt"),
    )?;
    ensure!(
        paths::file_identity(&from)?.0 == paths::file_identity(&to)?.0,
        "TEST_NOT_HARDLINKED"
    );
    assert!(from.metadata()?.permissions().readonly());
    assert!(to.metadata()?.permissions().readonly());
    let output = invoke(
        &app,
        &mut receiver,
        "workspace_read_chunk",
        json!({
            "root": "inbox", "rel_path": "original/folder/answer.txt", "offset": 0, "length": 64,
            "encoding": "utf8",
        }),
    )?;
    assert_eq!(output["data"], "正文");
    drop(from);
    drop(to);
    app.write(|tx| terminal(tx, &mut receiver, 11))?;
    sweep(&app)?;
    assert!(!app.root().join("workspaces/receiver/inbox").exists());
    assert!(
        fs::metadata(location.join("outbox/folder/answer.txt"))?
            .permissions()
            .readonly()
    );
    assert_eq!(verify_artifacts(&app, &original)?, verified);
    Ok(())
}

#[test]
fn image_contains_original_hash_mime_and_bounded_preview() -> Result<()> {
    let (_root, app) = test_app()?;
    let input = tempfile::tempdir()?;
    let path = input.path().join("sample.png");
    let image = image::RgbImage::from_pixel(30, 20, image::Rgb([40, 50, 60]));
    image.save(&path)?;
    let original = fs::read(&path)?;
    let mut record = task("image_test");
    app.write(|tx| ingest(&app, tx, &mut record, &json!({"attachments": [path]})))?;
    let unscaled = invoke(
        &app,
        &mut record,
        "workspace_read_image",
        json!({
            "root": "inbox", "rel_path": "sample.png",
        }),
    )?;
    assert_eq!(unscaled["_image"]["mimeType"], "image/png");
    let mut comparable = unscaled.clone();
    let warning = comparable
        .as_object_mut()
        .unwrap()
        .remove("warning")
        .unwrap();
    for instruction in ["Base64", "release_task", "attachments", "dot"] {
        assert!(warning.as_str().unwrap().contains(instruction));
    }
    record["provider"] = json!("dot");
    let dot = invoke(
        &app,
        &mut record,
        "workspace_read_image",
        json!({"root":"inbox","rel_path":"sample.png"}),
    )?;
    assert_eq!(dot, comparable);
    record["provider"] = json!("gemini_web");
    assert_eq!(
        STANDARD.decode(unscaled["_image"]["data"].as_str().unwrap())?,
        original
    );
    let scaled = invoke(
        &app,
        &mut record,
        "workspace_read_image",
        json!({
            "root": "inbox", "rel_path": "sample.png", "max_dim": 12,
        }),
    )?;
    assert_eq!(scaled["width"], 30);
    assert_eq!(scaled["height"], 20);
    assert_eq!(scaled["mime_type"], "image/png");
    assert_eq!(scaled["file_sha256"], sha(&original));
    assert_eq!(scaled["_image"]["mimeType"], "image/jpeg");
    assert!(scaled["_image"]["data"].as_str().unwrap().len() <= 192 * 1024);
    assert!(scaled["preview_width"].as_u64().unwrap() <= 12);
    Ok(())
}

#[test]
fn sweep_preserves_unknown_active_and_outbox_even_under_pressure() -> Result<()> {
    let runtime = tempfile::tempdir()?;
    let assets = tempfile::tempdir()?;
    let source = assets.path().join("tracked.txt");
    fs::write(&source, b"input")?;
    let app = App::open(
        runtime.path(),
        json!({"workspace_ttl_hours": 0, "max_workspaces_disk_mb": 1}),
    )?;
    let store = app.root().join("workspaces");
    let mut done = task("done");
    let mut unresolved = task("unresolved");
    let mut detached = task("detached");
    app.write(|tx| {
        ingest(&app, tx, &mut done, &json!({"attachments": [source]}))?;
        ingest(&app, tx, &mut unresolved, &json!({"attachments": [source]}))?;
        ingest(&app, tx, &mut detached, &json!({"attachments": [source]}))?;
        unresolved["internal_phase"] = json!("unknown_needs_reconcile");
        tx.save_task(&unresolved)
    })?;
    stage(
        &app,
        &mut done,
        "unfinished",
        "outbox",
        "unfinished.txt",
        0,
        b"staged",
    )?;
    app.write(|tx| {
        finish(
            &app,
            tx,
            &mut done,
            &json!({"inline_artifacts": [{"rel_path": "result.txt", "data": "output"}]}),
        )?;
        terminal(tx, &mut done, 1)
    })?;
    fs::create_dir(store.join("done/inbox/unknown_subdir"))?;
    fs::write(
        store.join("done/inbox/unknown_subdir/original.txt"),
        b"foreign",
    )?;
    fs::create_dir_all(store.join("unknown_task/inbox"))?;
    fs::write(
        store.join("unknown_task/inbox/original.txt"),
        b"unregistered",
    )?;
    let mut untracked = task("untracked");
    app.write(|tx| terminal(tx, &mut untracked, 1))?;
    fs::create_dir_all(store.join("untracked/staging"))?;
    fs::write(store.join("untracked/staging/original.txt"), b"unowned")?;
    let pressure = fs::File::create(store.join("unknown_task/unowned.data"))?;
    pressure.set_len(1024 * 1024 + 8)?;
    drop(pressure);
    sweep(&app)?;
    assert!(!store.join("done/inbox/tracked.txt").exists());
    assert!(!store.join("done/staging").exists());
    assert_eq!(
        fs::read(store.join("done/inbox/unknown_subdir/original.txt"))?,
        b"foreign"
    );
    assert_eq!(
        fs::read(store.join("unknown_task/inbox/original.txt"))?,
        b"unregistered"
    );
    assert_eq!(
        fs::read(store.join("detached/inbox/tracked.txt"))?,
        b"input"
    );
    assert_eq!(
        fs::read(store.join("untracked/staging/original.txt"))?,
        b"unowned"
    );
    assert_eq!(
        fs::read(store.join("unresolved/inbox/tracked.txt"))?,
        b"input"
    );
    assert_eq!(fs::read(store.join("done/outbox/result.txt"))?, b"output");
    assert!(store.join("done/manifest.json").is_file());
    let mut subsequent = task("new_input");
    rejected(
        stage(
            &app,
            &mut subsequent,
            "file_one",
            "outbox",
            "new.txt",
            0,
            b"no room",
        ),
        "WORKSPACES_DISK_LIMIT",
    );
    assert_eq!(
        fs::metadata(store.join("unknown_task/unowned.data"))?.len(),
        1024 * 1024 + 8
    );
    assert_eq!(
        verify_artifacts(&app, &done)?,
        done["manifest"].as_array().unwrap().to_vec()
    );
    Ok(())
}

#[test]
fn disk_pressure_frees_oldest_proven_cache_only() -> Result<()> {
    let runtime = tempfile::tempdir()?;
    let assets = tempfile::tempdir()?;
    let source = assets.path().join("cache.txt");
    fs::write(&source, vec![b'a'; 64 * 1024])?;
    let app = App::open(runtime.path(), json!({"max_workspaces_disk_mb": 1}))?;
    let mut oldest = task("oldest");
    let mut recent = task("recent");
    app.write(|tx| {
        ingest(&app, tx, &mut oldest, &json!({"attachments": [source]}))?;
        ingest(&app, tx, &mut recent, &json!({"attachments": [source]}))?;
        terminal(tx, &mut oldest, 10)?;
        terminal(tx, &mut recent, 11)?;
        tx.put("workspace_seen:oldest", &json!(10))?;
        tx.put("workspace_seen:recent", &json!(11))
    })?;
    let mut current = task("in_progress");
    stage(
        &app,
        &mut current,
        "pressure",
        "outbox",
        "result.txt",
        950_000,
        b"chunk",
    )?;
    let store = app.root().join("workspaces");
    assert!(!store.join("oldest/inbox").exists());
    assert!(store.join("recent/inbox/cache.txt").is_file());
    Ok(())
}

#[test]
fn first_chunk_rolls_back_then_recovers_only_signed_bytes() -> Result<()> {
    let (_root, app) = test_app()?;
    let mut record = task("first_chunk_recovery");
    let mut cancelled = record.clone();
    let chunk = json!({
        "file_id": "original", "rel_path": "result.txt", "offset": 4,
        "data_base64": STANDARD.encode(b"tail"), "chunk_sha256": sha(b"tail"),
    });
    rejected(
        app.write(|tx| -> Result<()> {
            call(&app, tx, &mut cancelled, "workspace_write_chunk", &chunk)?;
            bail!("TEST_ROLLBACK");
        }),
        "TEST_ROLLBACK",
    );
    let folder = app.root().join("workspaces/first_chunk_recovery/staging");
    let staged = folder.join(format!("{}.part", sha("original")));
    assert_eq!(&fs::read(&staged)?[4..], b"tail");
    rejected(
        stage(
            &app,
            &mut record,
            "original",
            "outbox",
            "elsewhere.txt",
            4,
            b"tail",
        ),
        "WORKSPACE_RECOVERY_UNVERIFIED",
    );
    rejected(
        stage(
            &app,
            &mut record,
            "original",
            "outbox",
            "result.txt",
            4,
            b"fake",
        ),
        "WORKSPACE_RECOVERY_UNVERIFIED",
    );
    let unknown = folder.join(format!("{}.part", sha("foreign")));
    fs::write(&unknown, b"tail")?;
    rejected(
        stage(
            &app,
            &mut record,
            "foreign",
            "outbox",
            "result.txt",
            0,
            b"tail",
        ),
        "WORKSPACE_RECOVERY_UNVERIFIED",
    );
    assert_eq!(fs::read(&unknown)?, b"tail");
    fs::write(&staged, b"0000evil")?;
    rejected(
        invoke(&app, &mut record, "workspace_write_chunk", chunk.clone()),
        "WORKSPACE_RECOVERY_UNVERIFIED",
    );
    assert_eq!(fs::read(&staged)?, b"0000evil");
    fs::write(&staged, b"0000tail")?;
    assert_eq!(
        invoke(&app, &mut record, "workspace_write_chunk", chunk)?["length"],
        4
    );
    stage(
        &app,
        &mut record,
        "original",
        "outbox",
        "result.txt",
        0,
        b"head",
    )?;
    invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit_args("original", "outbox", "result.txt", b"headtail"),
    )?;
    Ok(())
}

#[test]
fn writeback_recovers_publication_without_overwriting_a_replacement() -> Result<()> {
    let (_root, app) = test_app()?;
    let workspace = tempfile::tempdir()?;
    let mut record = task("writeback_recovery");
    record["workspace"] = json!({"root_path": workspace.path(), "access": "rw"});
    for (name, file_id, substitute) in [
        ("owned.txt", "approved", false),
        ("foreign.txt", "changed", true),
    ] {
        let target = workspace.path().join(name);
        fs::write(&target, b"base")?;
        stage(
            &app,
            &mut record,
            file_id,
            "workspace",
            name,
            0,
            b"published",
        )?;
        let mut args = commit_args(file_id, "workspace", name, b"published");
        args["expected_base_sha256"] = json!(sha(b"base"));
        let mut uncommitted = record.clone();
        let mut receipt = Value::Null;
        rejected(
            app.write(|tx| -> Result<()> {
                receipt = call(
                    &app,
                    tx,
                    &mut uncommitted,
                    "workspace_commit_artifact",
                    &args,
                )?;
                bail!("TEST_ROLLBACK");
            }),
            "TEST_ROLLBACK",
        );
        assert_eq!(fs::read(&target)?, b"published");
        if substitute {
            let retained = workspace.path().join("retained.txt");
            fs::rename(&target, &retained)?;
            fs::write(&target, b"published")?;
            let unowned = paths::publication_proof(&fs::File::open(&target)?)?;
            rejected(
                invoke(&app, &mut record, "workspace_commit_artifact", args),
                "WORKSPACE_RECOVERY_UNVERIFIED",
            );
            assert_eq!(
                paths::publication_proof(&fs::File::open(&target)?)?,
                unowned
            );
            assert_eq!(fs::read(&retained)?, b"published");
        } else {
            let published = paths::publication_proof(&fs::File::open(&target)?)?;
            let alternate = json!({
                "file_id": file_id, "target_root": "workspace", "rel_path": name,
                "file_sha256": sha(b"published"), "total_bytes": 9, "expected_base_sha256": sha(b"published"),
            });
            rejected(
                invoke(&app, &mut record, "workspace_commit_artifact", alternate),
                "WORKSPACE_RECOVERY_UNVERIFIED",
            );
            assert_eq!(
                invoke(&app, &mut record, "workspace_commit_artifact", args)?,
                receipt
            );
            assert_eq!(
                paths::publication_proof(&fs::File::open(&target)?)?,
                published
            );
        }
    }
    assert_eq!(verify_artifacts(&app, &record)?.len(), 1);
    Ok(())
}

#[test]
fn attachment_aliases_keep_path_rules_and_reject_disagreement() -> Result<()> {
    let (_root, app) = test_app()?;
    let inputs = tempfile::tempdir()?;
    let source = inputs.path().join("data.txt");
    fs::write(&source, b"input")?;
    let mut record = task("alias_test");
    rejected(app.write(|tx| ingest(&app, tx, &mut record, &json!({
        "attachments": [{"path": source, "local_path": "different", "alias": "input.txt"}],
    }))), "ATTACHMENT_FIELD_CONFLICT");
    rejected(app.write(|tx| ingest(&app, tx, &mut record, &json!({
        "attachments": [{"local_path": source, "rel_path": "first.txt", "alias": "second.txt"}],
    }))), "ATTACHMENT_FIELD_CONFLICT");
    rejected(
        app.write(|tx| {
            ingest(
                &app,
                tx,
                &mut record,
                &json!({
                    "attachments": [{"local_path": source, "alias": "../outside.txt"}],
                }),
            )
        }),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    app.write(|tx| ingest(&app, tx, &mut record, &json!({
        "attachments": [
            {"local_path": source, "alias": "nested/input.txt"},
            {"path": source, "local_path": source, "rel_path": "same.txt", "alias": "same.txt"},
        ],
    })))?;
    assert_eq!(record["inbox_manifest"][0]["rel_path"], "nested/input.txt");
    assert_eq!(record["inbox_manifest"][1]["rel_path"], "same.txt");
    Ok(())
}

#[test]
fn archived_outbox_is_read_only_fallback_and_requires_flag() -> Result<()> {
    let (_root, app) = test_app()?;
    let mut record = task("archive_test");
    stage(
        &app,
        &mut record,
        "file_one",
        "outbox",
        "result.txt",
        0,
        b"archive",
    )?;
    let entry = invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit_args("file_one", "outbox", "result.txt", b"archive"),
    )?;
    let original = app.root().join("workspaces/archive_test/outbox");
    let archive = app.root().join("archives/archive_test");
    fs::create_dir_all(&archive)?;
    fs::rename(&original, archive.join("outbox"))?;
    rejected(verify_artifacts(&app, &record), "WORKSPACE_NOT_FOUND");
    record["archive_pending"] = json!(true);
    assert_eq!(verify_artifacts(&app, &record)?, vec![entry.clone()]);
    record["archive_pending"] = json!(false);
    record["archived"] = json!(true);
    assert_eq!(verify_artifacts(&app, &record)?, vec![entry]);
    let original_write =
        paths::root_for(&app, &record, paths::Root::Outbox, true)?.expect("写入时只打开原目录");
    assert!(original_write.path().is_dir());
    assert!(!original_write.path().join("result.txt").exists());
    let original_read =
        paths::root_for(&app, &record, paths::Root::Outbox, false)?.expect("原目录优先");
    assert_eq!(original_read.proof()?, original_write.proof()?);
    Ok(())
}

#[test]
fn workspace_overwrite_clears_readonly_on_regular_file_and_keeps_outbox_immutable() -> Result<()> {
    let (_root, app) = test_app()?;
    let workspace = tempfile::tempdir()?;
    fs::create_dir(workspace.path().join("allowed"))?;
    let target = workspace.path().join("allowed/copied.txt");
    fs::write(&target, b"from-outbox")?;
    let mut permissions = fs::metadata(&target)?.permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&target, permissions)?;
    assert!(fs::metadata(&target)?.permissions().readonly());

    let mut record = task("readonly_overwrite");
    record["workspace"] = json!({
        "root_path": workspace.path(),
        "access": "rw",
        "write_globs": ["allowed/*.txt"],
    });
    stage(
        &app,
        &mut record,
        "ro_file",
        "workspace",
        "allowed/copied.txt",
        0,
        b"updated-body",
    )?;
    let mut commit = commit_args(
        "ro_file",
        "workspace",
        "allowed/copied.txt",
        b"updated-body",
    );
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit.clone(),
        ),
        "INVALID_ARGUMENT expected_base_sha256",
    );
    assert_eq!(fs::read(&target)?, b"from-outbox");
    assert!(fs::metadata(&target)?.permissions().readonly());

    commit["expected_base_sha256"] = json!(sha(b"wrong-base"));
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit.clone(),
        ),
        "WORKSPACE_BASE_MISMATCH",
    );
    assert_eq!(fs::read(&target)?, b"from-outbox");
    assert!(fs::metadata(&target)?.permissions().readonly());

    commit["expected_base_sha256"] = json!(sha(b"from-outbox"));
    let artifact = invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit.clone(),
    )?;
    assert_eq!(artifact["sha256"], sha(b"updated-body"));
    assert_eq!(artifact["total_bytes"], 12);
    assert_eq!(artifact["target_root"], "workspace");
    assert_eq!(fs::read(&target)?, b"updated-body");
    assert_eq!(verify_artifacts(&app, &record)?, vec![artifact.clone()]);
    assert_eq!(
        invoke(&app, &mut record, "workspace_commit_artifact", commit)?,
        artifact
    );

    #[cfg(windows)]
    {
        use std::os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_READONLY, FILE_BASIC_INFO, FILE_WRITE_ATTRIBUTES, FileBasicInfo,
            SetFileInformationByHandle,
        };
        let pure_target = workspace.path().join("allowed/pure_readonly.txt");
        fs::write(&pure_target, b"pure-ro")?;
        let handle = fs::OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .open(&pure_target)?;
        let info = FILE_BASIC_INFO {
            CreationTime: 0,
            LastAccessTime: 0,
            LastWriteTime: 0,
            ChangeTime: 0,
            FileAttributes: FILE_ATTRIBUTE_READONLY,
        };
        let ok = unsafe {
            SetFileInformationByHandle(
                handle.as_raw_handle().cast(),
                FileBasicInfo,
                (&raw const info).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            )
        };
        ensure!(ok != 0, "TEST_SET_PURE_READONLY_FAILED");
        drop(handle);
        assert_eq!(
            fs::metadata(&pure_target)?.file_attributes() & FILE_ATTRIBUTE_READONLY,
            FILE_ATTRIBUTE_READONLY
        );
        stage(
            &app,
            &mut record,
            "pure_ro_file",
            "workspace",
            "allowed/pure_readonly.txt",
            0,
            b"pure-updated",
        )?;
        let mut pure_commit = commit_args(
            "pure_ro_file",
            "workspace",
            "allowed/pure_readonly.txt",
            b"pure-updated",
        );
        pure_commit["expected_base_sha256"] = json!(sha(b"pure-ro"));
        invoke(&app, &mut record, "workspace_commit_artifact", pure_commit)?;
        assert_eq!(fs::read(&pure_target)?, b"pure-updated");
    }

    stage(
        &app,
        &mut record,
        "outbox_v1",
        "outbox",
        "result.txt",
        0,
        b"sealed-v1",
    )?;
    invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit_args("outbox_v1", "outbox", "result.txt", b"sealed-v1"),
    )?;
    let outbox_file = app
        .root()
        .join("workspaces/readonly_overwrite/outbox/result.txt");
    assert!(fs::metadata(&outbox_file)?.permissions().readonly());
    stage(
        &app,
        &mut record,
        "outbox_v2",
        "outbox",
        "result.txt",
        0,
        b"sealed-v2",
    )?;
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit_args("outbox_v2", "outbox", "result.txt", b"sealed-v2"),
        ),
        "ARTIFACT_CONFLICT",
    );
    assert_eq!(fs::read(&outbox_file)?, b"sealed-v1");
    assert!(fs::metadata(&outbox_file)?.permissions().readonly());
    Ok(())
}

#[test]
fn readonly_hardlink_target_never_clears_readonly_attribute() -> Result<()> {
    let (_root, app) = test_app()?;
    let outside = tempfile::tempdir()?;
    let workspace = tempfile::tempdir()?;
    let sealed = outside.path().join("sealed.txt");
    fs::write(&sealed, b"immutable")?;
    let mut permissions = fs::metadata(&sealed)?.permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&sealed, permissions)?;
    let linked = workspace.path().join("linked.txt");
    fs::hard_link(&sealed, &linked)?;

    let mut record = task("readonly_hardlink");
    record["workspace"] = json!({"root_path": workspace.path(), "access": "rw"});
    rejected(
        stage(
            &app,
            &mut record,
            "link_id",
            "workspace",
            "linked.txt",
            0,
            b"tampered",
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    assert_eq!(fs::read(&sealed)?, b"immutable");
    assert!(fs::metadata(&sealed)?.permissions().readonly());
    assert!(fs::metadata(&linked)?.permissions().readonly());

    #[cfg(windows)]
    {
        use crate::workspace::write_with_effect;
        use std::cell::Cell;

        let race_target = workspace.path().join("race.txt");
        let race_sibling = workspace.path().join("race_link.txt");
        fs::write(&race_target, b"base-ro")?;
        let mut ro = fs::metadata(&race_target)?.permissions();
        ro.set_readonly(true);
        fs::set_permissions(&race_target, ro)?;

        stage(
            &app,
            &mut record,
            "race_id",
            "workspace",
            "race.txt",
            0,
            b"new-body",
        )?;
        let mut commit = commit_args("race_id", "workspace", "race.txt", b"new-body");
        commit["expected_base_sha256"] = json!(sha(b"base-ro"));
        let calls = Cell::new(0);
        rejected(
            app.file_write(None, |tx| {
                write_with_effect(
                    &app,
                    tx,
                    &mut record,
                    "workspace_commit_artifact",
                    &commit,
                    &|_| {
                        let step = calls.get();
                        calls.set(step + 1);
                        if step == 1 {
                            fs::hard_link(&race_target, &race_sibling)?;
                        }
                        Ok(())
                    },
                )
            }),
            "WORKSPACE_OUT_OF_BOUNDS",
        );
        assert_eq!(calls.get(), 2);
        assert_eq!(fs::read(&race_target)?, b"base-ro");
        assert!(fs::metadata(&race_target)?.permissions().readonly());
        assert!(fs::metadata(&race_sibling)?.permissions().readonly());

        let single_target = workspace.path().join("single_check.txt");
        fs::write(&single_target, b"check")?;
        let mut single_ro = fs::metadata(&single_target)?.permissions();
        single_ro.set_readonly(true);
        fs::set_permissions(&single_target, single_ro)?;
        let parent = paths::Dir::absolute(workspace.path())?;
        let proof = paths::publication_proof(&fs::File::open(&single_target)?)?;
        rejected(
            paths::clear_readonly_for_replace(&parent, "single_check.txt", &json!([0, "00"])),
            "WORKSPACE_BASE_MISMATCH",
        );
        assert!(fs::metadata(&single_target)?.permissions().readonly());

        let saved_attrs = paths::clear_readonly_for_replace(&parent, "single_check.txt", &proof)?
            .expect("只读常规单链接文件应返回原属性");
        assert!(!fs::metadata(&single_target)?.permissions().readonly());
        assert_eq!(
            paths::clear_readonly_for_replace(&parent, "single_check.txt", &proof)?,
            None
        );
        paths::restore_readonly_after_failed_replace(
            &parent,
            "single_check.txt",
            &proof,
            saved_attrs,
        );
        assert!(fs::metadata(&single_target)?.permissions().readonly());
    }
    Ok(())
}
