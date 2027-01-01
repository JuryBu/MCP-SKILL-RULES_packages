use super::*;
use crate::workspace::storage;

#[test]
fn terminal_extension_only_and_no_active_content_for_unknown_or_binary_input() {
    for (path, expected) in [
        ("sub.dir/Notes.MD", "text/markdown"),
        ("foo.json", "application/json"),
        ("folder/App.Js", "text/javascript"),
        ("app.mjs", "text/javascript"),
        ("data.toml", "application/toml"),
        ("data.YAML", "application/yaml"),
        ("data.yml", "application/yaml"),
        ("table.csv", "text/csv"),
        ("page.html", "text/html"),
        ("style.css", "text/css"),
        ("feed.xml", "application/xml"),
        ("info.txt", "text/plain"),
        ("agent.py", "text/plain"),
        ("tools.rs", "text/plain"),
        ("lib.d.ts", "text/plain"),
        ("run.sh", "text/plain"),
        ("run.PS1", "text/plain"),
        ("Proof.LEAN", "text/plain"),
        ("paper.tex", "text/plain"),
        ("foo.py.bin", storage::BINARY),
        ("notes.json.gz", storage::BINARY),
        ("folder.md/README", storage::BINARY),
        (".py", storage::BINARY),
        ("empty.", storage::BINARY),
        ("file", storage::BINARY),
        ("logo.svg", storage::BINARY),
    ] {
        assert_eq!(
            storage::inline_mime(path, "中文".as_bytes()),
            expected,
            "{path}"
        );
    }
    for data in [b"a\x00b", b"\xff\x01a", b"\x1f\x8b\x08", b"ab\xe6"] {
        assert_eq!(storage::inline_mime("video.ts", data), storage::BINARY);
    }
    assert_eq!(storage::inline_mime("empty.md", b""), "text/markdown");
    let split = format!("{}中", "a".repeat(4095));
    assert_eq!(
        storage::inline_mime("split.MD", split.as_bytes()),
        "text/markdown"
    );
}

#[test]
fn inbox_obeys_alias_and_explicit_type_and_checks_only_the_owned_file() -> Result<()> {
    let (_root, app) = test_app()?;
    let inputs = tempfile::tempdir()?;
    let source = inputs.path().join("source.bin");
    let data = format!("{}中\n", "a".repeat(4095));
    fs::write(&source, data.as_bytes())?;
    let binary = inputs.path().join("binary.ts");
    fs::write(&binary, [0, 0, 1, 255])?;
    let mut receiver = task("incoming");
    let bad = json!({"attachments":[{"path":source,"mime_type":"bad\r\nX:t"}]});
    rejected(
        app.write(|tx| ingest(&app, tx, &mut receiver, &bad)),
        "INVALID_ARGUMENT",
    );
    assert_eq!(receiver["inbox_manifest"], json!([]));
    app.write(|tx| {
        ingest(
            &app,
            tx,
            &mut receiver,
            &json!({
                "attachments":[
                    {"path":source,"rel_path":"folder/read.MD"},
                    {"local_path":source,"alias":"log.py","mime_type":"text/x-custom"},
                    {"path":source,"alias":"notes.txt","mime_type":storage::BINARY},
                    binary,
                    source
                ]
            }),
        )
    })?;
    let files = &receiver["inbox_manifest"];
    assert_eq!(files[0]["mime_type"], "text/markdown");
    assert_eq!(files[0]["sha256"], sha(data.as_bytes()));
    assert_eq!(files[1]["mime_type"], "text/x-custom");
    for index in 2..=4 {
        assert_eq!(files[index]["mime_type"], storage::BINARY);
    }
    Ok(())
}

#[test]
fn imported_artifacts_keep_declared_types_and_infer_only_missing_types() -> Result<()> {
    let (_root, app) = test_app()?;
    let mut source = task("from_files");
    for (file, path, explicit, expected) in [
        ("first", "data.yaml", None, "application/yaml"),
        (
            "second",
            "fixed.yaml",
            Some(storage::BINARY),
            storage::BINARY,
        ),
    ] {
        stage(&app, &mut source, file, "outbox", path, 0, b"ok")?;
        let mut args = commit_args(file, "outbox", path, b"ok");
        if let Some(mime) = explicit {
            args["mime_type"] = json!(mime);
        }
        let first = invoke(&app, &mut source, "workspace_commit_artifact", args.clone())?;
        assert_eq!(first["mime_type"], expected);
        assert_eq!(
            invoke(&app, &mut source, "workspace_commit_artifact", args)?,
            first
        );
    }
    app.write(|tx| {
        finish(
            &app,
            tx,
            &mut source,
            &json!({"inline_artifacts":[
                {"rel_path":"a.md","data":"ok"},
                {"rel_path":"b.py","data":"ok","mime_type":"text/x-python"},
                {"rel_path":"c.rs","data":"ok"}
            ]}),
        )?;
        source["manifest"][4]
            .as_object_mut()
            .unwrap()
            .remove("mime_type");
        terminal(tx, &mut source, 10)
    })?;
    let previous = app.read(|tx| tx.require("task:from_files"))?;
    let mut receiver = task("to_files");
    app.write(|tx| {
        ingest(
            &app,
            tx,
            &mut receiver,
            &json!({
                "attach_artifacts_from_tasks":[{"task_id":"from_files"}]
            }),
        )
    })?;
    let files = &receiver["inbox_manifest"];
    for (index, mime) in [
        "application/yaml",
        storage::BINARY,
        "text/markdown",
        "text/x-python",
        "text/plain",
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(files[index]["mime_type"].as_str(), Some(*mime));
        assert_eq!(files[index]["sha256"], sha("ok"));
    }
    assert_eq!(app.read(|tx| tx.require("task:from_files"))?, previous);
    Ok(())
}
