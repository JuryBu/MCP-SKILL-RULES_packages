use super::*;

#[test]
fn split_grants_keep_listing_and_reads_separate_from_publication() -> Result<()> {
    let (_root, app) = test_app()?;
    let mounted = tempfile::tempdir()?;
    fs::create_dir_all(mounted.path().join("inputs/nested"))?;
    fs::create_dir(mounted.path().join("results"))?;
    fs::write(mounted.path().join("inputs/nested/source.txt"), b"input")?;
    fs::write(mounted.path().join("results/existing.txt"), b"other")?;
    let mut record = task("split_workspace");
    record["workspace"] = json!({
        "root_path": mounted.path(), "access": "rw",
        "read_globs": ["inputs/nested/*.txt"], "write_globs": ["results/*.txt"],
    });
    for (subdir, entries) in [
        ("", json!([{"rel_path":"inputs","kind":"directory"}])),
        (
            "inputs",
            json!([{"rel_path":"inputs/nested","kind":"directory"}]),
        ),
        (
            "inputs/nested",
            json!([{"rel_path":"inputs/nested/source.txt","kind":"file","total_bytes":5}]),
        ),
        ("results", json!([])),
    ] {
        let listed = invoke(
            &app,
            &mut record,
            "workspace_list",
            json!({"root": "workspace", "subdir": subdir}),
        )?;
        assert_eq!(listed["entries"], entries);
        assert_eq!(listed["truncated"], false);
    }
    let read = |path: &str| json!({"root":"workspace","rel_path":path,"offset":0,"length":32});
    let allowed = invoke(
        &app,
        &mut record,
        "workspace_read_chunk",
        read("inputs/nested/source.txt"),
    )?;
    assert_eq!(allowed["chunk_sha256"], sha(b"input"));
    for path in ["results/existing.txt", "results/new.txt"] {
        rejected(
            invoke(&app, &mut record, "workspace_read_chunk", read(path)),
            "WORKSPACE_OUT_OF_BOUNDS",
        );
    }
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_read_image",
            json!({"root":"workspace","rel_path":"results/existing.txt"}),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_list",
            json!({"root":"workspace","subdir":mounted.path()}),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    let restricted = "inputs/nested/source.txt";
    rejected(
        stage(
            &app,
            &mut record,
            "wrong_dir",
            "workspace",
            restricted,
            0,
            b"new",
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_commit_artifact",
            commit_args("wrong_dir", "workspace", restricted, b"new"),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    let destination = "results/new.txt";
    let body = b"published";
    stage(
        &app,
        &mut record,
        "write_only",
        "workspace",
        destination,
        0,
        body,
    )?;
    invoke(
        &app,
        &mut record,
        "workspace_commit_artifact",
        commit_args("write_only", "workspace", destination, body),
    )?;
    assert_eq!(fs::read(mounted.path().join(restricted))?, b"input");
    assert_eq!(fs::read(mounted.path().join(destination))?, body);
    assert_eq!(verify_artifacts(&app, &record)?[0]["sha256"], sha(body));
    rejected(
        invoke(&app, &mut record, "workspace_read_chunk", read(destination)),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    Ok(())
}

#[test]
fn split_grants_default_only_to_legacy_and_never_override_ro() -> Result<()> {
    let (_root, app) = test_app()?;
    let mounted = tempfile::tempdir()?;
    let mut record = task("workspace_fallback");
    let policy = |fields: Value| {
        let mut result = json!({"root_path": mounted.path(), "access": "rw"});
        result
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        result
    };
    for (fields, read_paths, write_paths) in [
        (json!({}), [true, true], [true, true]),
        (
            json!({"allowed_globs":["old/**"]}),
            [true, false],
            [true, false],
        ),
        (
            json!({"read_globs":["new/**"]}),
            [false, true],
            [false, false],
        ),
        (
            json!({"write_globs":["new/**"]}),
            [false, false],
            [false, true],
        ),
        (
            json!({"allowed_globs":["old/**"],"read_globs":["new/**"]}),
            [false, true],
            [true, false],
        ),
        (
            json!({"allowed_globs":["old/**"],"write_globs":["new/**"]}),
            [true, false],
            [false, true],
        ),
        (
            json!({"allowed_globs":["old/**"],"read_globs":["new/**"],"write_globs":["new/**"]}),
            [false, true],
            [false, true],
        ),
    ] {
        record["workspace"] = policy(fields);
        for (index, path) in ["old/item.txt", "new/item.txt"].into_iter().enumerate() {
            assert_eq!(
                paths::Grant::open(&app, &record, false)?
                    .check(path)
                    .is_ok(),
                read_paths[index]
            );
            assert_eq!(
                paths::Grant::open(&app, &record, true)?.check(path).is_ok(),
                write_paths[index]
            );
        }
    }
    record["workspace"] = policy(json!({"read_globs":["new/**"]}));
    rejected(
        stage(
            &app,
            &mut record,
            "denied",
            "workspace",
            "new/item.txt",
            0,
            b"no",
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    record["workspace"] = policy(json!({"write_globs":["new/**"]}));
    rejected(
        invoke(
            &app,
            &mut record,
            "workspace_list",
            json!({"root":"workspace"}),
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    record["workspace"]["access"] = json!("ro");
    rejected(
        stage(
            &app,
            &mut record,
            "denied",
            "workspace",
            "new/item.txt",
            0,
            b"no",
        ),
        "WORKSPACE_OUT_OF_BOUNDS",
    );
    assert!(!mounted.path().join("new").exists());
    stage(
        &app,
        &mut record,
        "outbox_ok",
        "outbox",
        "item.txt",
        0,
        b"ok",
    )?;
    Ok(())
}
