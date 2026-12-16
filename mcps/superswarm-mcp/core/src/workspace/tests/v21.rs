use super::*;
use crate::workspace::{IoEffect, write_with_effect};
use std::cell::Cell;

#[test]
fn omitted_base_creates_missing_parents_and_replays_with_null() -> Result<()> {
    let (_root, app) = test_app()?;
    let directory = tempfile::tempdir()?;
    let mut record = task("create_without_base");
    record["workspace"] = json!({"root_path":directory.path(),"access":"rw"});
    let target = "missing/deep/new.txt";
    stage(&app, &mut record, "upload", "workspace", target, 0, b"new")?;
    let omitted = commit_args("upload", "workspace", target, b"new");
    let receipt = invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        omitted.clone(),
    )?;
    let path = directory.path().join(target);
    let proof = paths::publication_proof(&fs::File::open(&path)?)?;
    let mut explicit_null = omitted.clone();
    explicit_null["expected_base_sha256"] = Value::Null;
    for args in [explicit_null, omitted] {
        assert_eq!(
            invoke(&app, &mut record, "workspace_commit_artifact", args)?,
            receipt
        );
        assert_eq!(paths::publication_proof(&fs::File::open(&path)?)?, proof);
    }
    assert_eq!(fs::read(path)?, b"new");
    assert_eq!(record["manifest"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn absent_and_null_never_overwrite_even_an_empty_file() -> Result<()> {
    let (_root, app) = test_app()?;
    let directory = tempfile::tempdir()?;
    let mut record = task("existing_empty");
    record["workspace"] = json!({"root_path":directory.path(),"access":"rw"});
    let path = directory.path().join("empty.txt");
    fs::write(&path, b"")?;
    let original = paths::publication_proof(&fs::File::open(&path)?)?;
    stage(
        &app,
        &mut record,
        "upload",
        "workspace",
        "empty.txt",
        0,
        b"new",
    )?;
    let args = commit_args("upload", "workspace", "empty.txt", b"new");
    rejected(
        invoke(&app, &mut record, "workspace_commit_artifact", args.clone()),
        "INVALID_ARGUMENT expected_base_sha256",
    );
    for (base, code) in [
        (Value::Null, "WORKSPACE_BASE_MISMATCH"),
        (json!(sha(b"wrong")), "WORKSPACE_BASE_MISMATCH"),
        (json!("null"), "INVALID_ARGUMENT expected_base_sha256"),
        (json!(0), "INVALID_ARGUMENT expected_base_sha256"),
    ] {
        let mut request = args.clone();
        request["expected_base_sha256"] = base;
        rejected(
            invoke(&app, &mut record, "workspace_commit_artifact", request),
            code,
        );
        assert_eq!(paths::publication_proof(&fs::File::open(&path)?)?, original);
        assert!(fs::read(&path)?.is_empty());
    }
    let mut correct = args;
    correct["expected_base_sha256"] = json!(sha(b""));
    fs::rename(&path, directory.path().join("moved.txt"))?;
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            correct.clone(),
        ),
        "WORKSPACE_BASE_MISMATCH",
    );
    assert!(!path.exists());
    fs::rename(directory.path().join("moved.txt"), &path)?;
    invoke(&app, &mut record, "workspace_commit_artifact", correct)?;
    assert_eq!(fs::read(path)?, b"new");
    Ok(())
}

#[test]
fn signed_new_file_recovery_accepts_omission_without_republishing() -> Result<()> {
    let (_root, app) = test_app()?;
    let directory = tempfile::tempdir()?;
    let mut record = task("legacy_signed_create");
    record["workspace"] = json!({"root_path":directory.path(),"access":"rw"});
    stage(
        &app,
        &mut record,
        "upload",
        "workspace",
        "new.txt",
        0,
        b"new",
    )?;
    let key = "workspace_upload:legacy_signed_create:upload";
    app.write(|tx| {
        let mut upload = tx.require(key)?;
        upload.as_object_mut().unwrap().remove("lease_generation");
        tx.put(key, &upload)
    })?;
    let omitted = commit_args("upload", "workspace", "new.txt", b"new");
    let mut explicit_null = omitted.clone();
    explicit_null["expected_base_sha256"] = Value::Null;
    let mut uncommitted = record.clone();
    let mut receipt = Value::Null;
    rejected(
        app.file_write(None, |tx| -> Result<()> {
            receipt = call(
                &app,
                tx,
                &mut uncommitted,
                "workspace_commit_artifact",
                &explicit_null,
            )?;
            bail!("TEST_ROLLBACK");
        }),
        "TEST_ROLLBACK",
    );
    let path = directory.path().join("new.txt");
    let original = paths::publication_proof(&fs::File::open(&path)?)?;
    assert_eq!(fs::read(&path)?, b"new");
    assert!(record["manifest"].as_array().unwrap().is_empty());
    let (recovered, effect) = app.file_write(None, |tx| {
        write_with_effect(
            &app,
            tx,
            &mut record,
            "workspace_commit_artifact",
            &omitted,
            &|_| Ok(()),
        )
    })?;
    assert_eq!(recovered, receipt);
    assert_eq!(effect, IoEffect::Progress);
    assert_eq!(paths::publication_proof(&fs::File::open(&path)?)?, original);
    assert_eq!(app.read(|tx| tx.require(key))?["lease_generation"], 1);
    let (_, replay_effect) = app.file_write(None, |tx| {
        write_with_effect(
            &app,
            tx,
            &mut record,
            "workspace_commit_artifact",
            &explicit_null,
            &|_| Ok(()),
        )
    })?;
    assert_eq!(replay_effect, IoEffect::None);
    Ok(())
}

#[test]
fn omitted_base_does_not_clobber_a_competitor_at_either_publication_checkpoint() -> Result<()> {
    for checkpoint in [0, 1] {
        let (_root, app) = test_app()?;
        let directory = tempfile::tempdir()?;
        let mut record = task("create_race");
        record["workspace"] = json!({"root_path":directory.path(),"access":"rw"});
        stage(
            &app,
            &mut record,
            "upload",
            "workspace",
            "new.txt",
            0,
            b"ours",
        )?;
        let args = commit_args("upload", "workspace", "new.txt", b"ours");
        let path = directory.path().join("new.txt");
        let calls = Cell::new(0);
        rejected(
            app.file_write(None, |tx| {
                write_with_effect(
                    &app,
                    tx,
                    &mut record,
                    "workspace_commit_artifact",
                    &args,
                    &|effect| {
                        assert_eq!(effect, IoEffect::Progress);
                        let count = calls.get();
                        calls.set(count + 1);
                        if count == checkpoint {
                            fs::write(&path, b"competitor")?;
                        }
                        Ok(())
                    },
                )
            }),
            "WORKSPACE_BASE_MISMATCH",
        );
        assert_eq!(calls.get(), checkpoint + 1);
        assert_eq!(fs::read(path)?, b"competitor");
        assert!(record["manifest"].as_array().unwrap().is_empty());
    }
    Ok(())
}
