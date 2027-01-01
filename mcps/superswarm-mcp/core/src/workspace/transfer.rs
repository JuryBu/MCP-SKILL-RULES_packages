use super::ownership;
use super::paths::{self, Dir, Grant, IO_ERROR, Root};
use super::space;
use super::storage::{self, CHUNK_BYTES, FILE_BYTES};
use crate::{App, Tx, ident, sha, text, uid};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};

fn array<'a>(args: &'a Value, key: &str, limit: usize) -> Result<&'a [Value]> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(value) => {
            let items = value
                .as_array()
                .with_context(|| format!("INVALID_ARGUMENT {key}"))?;
            ensure!(items.len() <= limit, "INVALID_ARGUMENT {key} 项数超出限制");
            Ok(items)
        }
    }
}

struct InputBatch {
    root: Dir,
    destination: Option<(String, Dir)>,
}

impl InputBatch {
    fn parent(&mut self, app: &App, tx: &mut Tx<'_>, id: &str, subdir: &str) -> Result<Dir> {
        if let Some((path, held)) = &self.destination
            && path == subdir
        {
            return Ok(held.clone());
        }
        let parent = ownership::directory(app, tx, id, "inbox", subdir)?;
        self.destination = Some((subdir.to_owned(), parent.clone()));
        Ok(parent)
    }
}

fn write_input(
    batch: &mut InputBatch,
    app: &App,
    tx: &mut Tx<'_>,
    task: &mut Value,
    path: &str,
    source: &mut File,
    total: u64,
    checksum: &str,
    mime: Option<&str>,
    origin: Option<(&Dir, &str, &str, &str)>,
) -> Result<()> {
    let id = text(task, "id")?;
    ensure!(total <= FILE_BYTES, "FILE_TOO_LARGE");
    let entries = storage::manifest(task, Root::Inbox)?;
    ensure!(
        entries.len() < 1024,
        "WORKSPACE_QUOTA_EXCEEDED 附件条数已达上限"
    );
    if let Some(entry) = storage::record(task, Root::Inbox, path)? {
        ensure!(
            entry["sha256"] == checksum && entry["total_bytes"].as_u64() == Some(total),
            "ARTIFACT_CONFLICT 该附件路径已有不同内容，请指定另一个 rel_path"
        );
    }
    let mime = match mime {
        Some(value) => value,
        None => storage::file_mime(path, source, total)?,
    };
    let (subdir, name) = path.rsplit_once('/').unwrap_or(("", path));
    let parent = batch.parent(app, tx, id, subdir)?;
    if let Some(mut existing) = paths::file_open(&parent, name, false, false)? {
        ensure!(
            existing
                .metadata()
                .context(IO_ERROR)?
                .permissions()
                .readonly(),
            "ARTIFACT_CONFLICT"
        );
        let (length, found) = storage::digest(&mut existing, FILE_BYTES, None)?;
        ensure!(
            length == total && found == checksum,
            "ARTIFACT_CONFLICT 输入路径已有不同内容"
        );
    } else {
        space::reserve_under(app, tx, &batch.root, id, total, total, "inbox")?;
        let change = space::Change::new(app);
        let linked = if let Some((source_dir, source_name, _, _)) = origin {
            match fs::hard_link(
                source_dir.path().join(source_name),
                parent.path().join(name),
            ) {
                Ok(()) => {
                    let link = paths::file_open(&parent, name, false, false)?.context(IO_ERROR)?;
                    ensure!(
                        paths::file_identity(source)?.0 == paths::file_identity(&link)?.0,
                        "ARTIFACT_CHECKSUM_MISMATCH"
                    );
                    parent.sync()?;
                    true
                }
                Err(error) if error.kind() == ErrorKind::CrossesDevices => false,
                #[cfg(windows)]
                Err(error) if error.raw_os_error() == Some(17) => false,
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                    bail!("ARTIFACT_CONFLICT")
                }
                Err(_) => bail!("{IO_ERROR}"),
            }
        } else {
            false
        };
        if !linked {
            let mut temporary = storage::temp(&parent)?;
            let (size, hash) = storage::digest(source, total, Some(temporary.as_file_mut()))?;
            ensure!(
                size == total && hash == checksum,
                "ARTIFACT_CHECKSUM_MISMATCH 输入附件在读取期间发生变化"
            );
            storage::immutable(temporary, &parent, name)?;
        }
        let written = paths::file_open(&parent, name, false, false)?.context(IO_ERROR)?;
        ensure!(
            written.metadata()?.len() == total,
            "ARTIFACT_CHECKSUM_MISMATCH"
        );
        change.apply(id, "inbox", 0, total);
        ownership::remember_file(tx, id, "inbox", path, &parent, &written)?;
    }
    let mut entry = json!({
        "file_id": uid("file_"), "rel_path": path, "sha256": checksum,
        "total_bytes": total, "mime_type": mime,
    });
    if let Some((_, _, source_id, artifact_id)) = origin {
        entry["source_task_id"] = json!(source_id);
        entry["source_artifact_id"] = json!(artifact_id);
    }
    if task["inbox_manifest"].is_null() {
        task["inbox_manifest"] = json!([]);
    }
    task["inbox_manifest"]
        .as_array_mut()
        .context("WORKSPACE_LEDGER_INVALID")?
        .push(entry);
    Ok(())
}

fn import_artifacts(
    batch: &mut InputBatch,
    app: &App,
    tx: &mut Tx<'_>,
    task: &mut Value,
    selector: &Value,
) -> Result<()> {
    let id = text(selector, "task_id")?;
    ensure!(
        ident(id) && text(task, "id")? != id,
        "INVALID_ARGUMENT task_id"
    );
    let source = tx.require(&format!("task:{id}"))?;
    ensure!(source["id"] == id, "WORKSPACE_LEDGER_INVALID");
    let mut wanted = BTreeSet::new();
    let ids = array(selector, "artifact_ids", 256)?;
    for item in ids {
        let artifact = item
            .as_str()
            .filter(|name| ident(name))
            .context("INVALID_ARGUMENT artifact_ids")?;
        ensure!(
            wanted.insert(artifact),
            "INVALID_ARGUMENT artifact_ids 存在重复标识"
        );
    }
    let all = selector["artifact_ids"].is_null();
    for entry in storage::manifest(&source, Root::Outbox)? {
        let artifact_id = text(entry, "artifact_id")?;
        if !all && !wanted.remove(artifact_id) {
            continue;
        }
        if !storage::root_of(entry) {
            ensure!(all, "ARTIFACT_NOT_IMMUTABLE 只能引入已提交到 outbox 的产物");
            continue;
        }
        let source_path = paths::relative(text(entry, "rel_path")?)?;
        let root =
            paths::root_for(app, &source, Root::Outbox, false)?.context("ARTIFACT_UNAVAILABLE")?;
        let (parent, name) = root
            .parent_for(source_path, false)?
            .context("ARTIFACT_UNAVAILABLE")?;
        let mut file =
            paths::file_open(&parent, name, false, false)?.context("ARTIFACT_UNAVAILABLE")?;
        ensure!(
            file.metadata().context(IO_ERROR)?.permissions().readonly(),
            "ARTIFACT_NOT_IMMUTABLE"
        );
        storage::validate_record(&mut file, entry)?;
        let path = format!("{id}/{source_path}");
        paths::relative(&path)?;
        write_input(
            batch,
            app,
            tx,
            task,
            &path,
            &mut file,
            storage::number(entry, "total_bytes")?,
            storage::hash_arg(entry, "sha256")?,
            entry["mime_type"].as_str(),
            Some((&parent, name, id, artifact_id)),
        )?;
        storage::touch(tx, id)?;
    }
    ensure!(
        wanted.is_empty(),
        "ARTIFACT_NOT_FOUND 指定产物不在来源任务内"
    );
    Ok(())
}

pub fn ingest(app: &App, tx: &mut Tx<'_>, task: &mut Value, args: &Value) -> Result<()> {
    if !task["workspace"].is_null() {
        Grant::open(app, task, false)?;
    }
    let attachments = array(args, "attachments", 256)?;
    let sources = array(args, "attach_artifacts_from_tasks", 64)?;
    if attachments.is_empty() && sources.is_empty() {
        return Ok(());
    }
    let plans = attachments
        .iter()
        .map(|attachment| -> Result<_> {
            let path = match attachment.as_str() {
                Some(path) => path,
                None => attachment_field(attachment, "path", "local_path")?
                    .context("INVALID_ARGUMENT attachments.path")?,
            };
            let explicit = attachment_field(attachment, "rel_path", "alias")?
                .map(paths::relative)
                .transpose()?;
            Ok((path, explicit, storage::mime(attachment)?))
        })
        .collect::<Result<Vec<_>>>()?;
    let mut batch = InputBatch {
        root: paths::managed(app)?,
        destination: None,
    };
    let mut previous = None;
    for (path, explicit, mime) in plans {
        let (parent, name) = paths::local_file(app, task, path, &mut previous)?;
        let rel_path = explicit.unwrap_or(name.as_str());
        let mut source =
            paths::file_open(&parent, &name, false, true)?.context("WORKSPACE_NOT_FOUND")?;
        let (total, checksum) = storage::digest(&mut source, FILE_BYTES, None)?;
        write_input(
            &mut batch,
            app,
            tx,
            task,
            rel_path,
            &mut source,
            total,
            &checksum,
            mime,
            None,
        )?;
    }
    for selector in sources {
        import_artifacts(&mut batch, app, tx, task, selector)?;
    }
    storage::touch(tx, text(task, "id")?)
}

fn attachment_field<'a>(arg: &'a Value, primary: &str, alias: &str) -> Result<Option<&'a str>> {
    let first = arg.get(primary).map(|_| text(arg, primary)).transpose()?;
    let second = arg.get(alias).map(|_| text(arg, alias)).transpose()?;
    ensure!(
        first
            .zip(second)
            .is_none_or(|(first, second)| first == second),
        "ATTACHMENT_FIELD_CONFLICT {primary} 与 {alias} 不一致"
    );
    Ok(first.or(second))
}

fn root(entry: &Value) -> Result<Root> {
    if storage::root_of(entry) {
        return Ok(Root::Outbox);
    }
    ensure!(
        entry["target_root"] == "workspace",
        "WORKSPACE_LEDGER_INVALID"
    );
    Ok(Root::Workspace)
}

pub(crate) fn verify_artifact_entry(app: &App, task: &Value, entry: &Value) -> Result<()> {
    let root = root(entry)?;
    let mut file = storage::open_artifact(app, task, root, text(entry, "rel_path")?)?;
    if root == Root::Outbox {
        ensure!(
            file.metadata().context(IO_ERROR)?.permissions().readonly(),
            "ARTIFACT_NOT_IMMUTABLE"
        );
    }
    storage::validate_record(&mut file, entry)
}

pub fn verify_artifacts(app: &App, task: &Value) -> Result<Vec<Value>> {
    let entries = storage::manifest(task, Root::Outbox)?;
    for entry in entries {
        verify_artifact_entry(app, task, entry)?;
    }
    Ok(entries.to_vec())
}

struct Inline {
    entry: Value,
    body: Vec<u8>,
}

fn namespace_conflict(first: &str, second: &str) -> bool {
    #[cfg(windows)]
    let (first, second) = (first.to_lowercase(), second.to_lowercase());
    #[cfg(windows)]
    let (first, second) = (first.as_str(), second.as_str());
    first == second
        || first
            .strip_prefix(second)
            .is_some_and(|rest| rest.starts_with('/'))
        || second
            .strip_prefix(first)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn preflight(task: &Value, args: &Value) -> Result<(Value, Vec<Inline>)> {
    let mut updated = task.clone();
    let mut inline = Vec::new();
    let mut bytes = 0usize;
    for artifact in array(args, "inline_artifacts", 128)? {
        let path = paths::relative(text(artifact, "rel_path")?)?;
        ensure!(
            artifact
                .get("target_root")
                .is_none_or(|target| target == "outbox"),
            "WORKSPACE_OUT_OF_BOUNDS 内联产物只能提交到 outbox"
        );
        let body = if let Some(base64) = artifact.get("data_base64") {
            ensure!(
                artifact.get("data").is_none(),
                "INVALID_ARGUMENT inline_artifacts"
            );
            storage::body(base64)?
        } else {
            let data = artifact["data"]
                .as_str()
                .context("INVALID_ARGUMENT inline_artifacts.data_base64")?;
            ensure!(data.len() <= CHUNK_BYTES, "CHUNK_TOO_LARGE");
            data.as_bytes().to_owned()
        };
        bytes = bytes.saturating_add(body.len());
        ensure!(
            bytes <= 2 * CHUNK_BYTES,
            "INLINE_QUOTA_EXCEEDED 请改用分块上传"
        );
        let sum = sha(&body);
        for key in ["file_sha256", "sha256"] {
            if artifact.get(key).is_some() {
                ensure!(
                    storage::hash_arg(artifact, key)? == sum,
                    "ARTIFACT_CHECKSUM_MISMATCH"
                );
            }
        }
        if artifact.get("total_bytes").is_some() {
            ensure!(
                storage::number(artifact, "total_bytes")? == body.len() as u64,
                "ARTIFACT_CHECKSUM_MISMATCH"
            );
        }
        let mime = storage::mime(artifact)?.unwrap_or_else(|| storage::inline_mime(path, &body));
        if let Some(existing) = storage::record(&updated, Root::Outbox, path)? {
            ensure!(
                existing["sha256"] == sum
                    && existing["total_bytes"].as_u64() == Some(body.len() as u64),
                "ARTIFACT_CONFLICT 产物不可覆盖"
            );
            continue;
        }
        for entry in storage::manifest(&updated, Root::Outbox)?
            .iter()
            .filter(|entry| storage::root_of(entry))
        {
            ensure!(
                !namespace_conflict(text(entry, "rel_path")?, path),
                "ARTIFACT_CONFLICT 产物路径与其它文件重合"
            );
        }
        let entry = json!({
            "artifact_id": uid("artifact_"), "rel_path": path, "sha256": sum,
            "total_bytes": body.len() as u64, "mime_type": mime, "target_root": "outbox",
        });
        storage::set_record(&mut updated, Root::Outbox, path, entry.clone())?;
        inline.push(Inline { entry, body });
    }
    let manifest = storage::manifest(&updated, Root::Outbox)?;
    for expected in array(args, "expected_artifacts", 1024)? {
        if let Some(name) = expected.as_str() {
            paths::relative(name)?;
            ensure!(
                manifest
                    .iter()
                    .any(|entry| entry["artifact_id"] == name || entry["rel_path"] == name),
                "EXPECTED_ARTIFACT_MISSING 仍有产物未提交"
            );
        } else {
            let path = expected
                .get("rel_path")
                .map(|_| text(expected, "rel_path"))
                .transpose()?;
            let id = expected
                .get("artifact_id")
                .map(|_| text(expected, "artifact_id"))
                .transpose()?;
            ensure!(
                path.is_some() || id.is_some(),
                "INVALID_ARGUMENT expected_artifacts"
            );
            if let Some(path) = path {
                paths::relative(path)?;
            }
            if let Some(id) = id {
                ensure!(ident(id), "INVALID_ARGUMENT artifact_id");
            }
            let expected_root = match expected.get("target_root") {
                Some(_) => Some(Root::parse(text(expected, "target_root")?)?),
                None => None,
            };
            let checksum = expected
                .get("sha256")
                .map(|_| storage::hash_arg(expected, "sha256"))
                .transpose()?;
            let file_checksum = expected
                .get("file_sha256")
                .map(|_| storage::hash_arg(expected, "file_sha256"))
                .transpose()?;
            let total = expected
                .get("total_bytes")
                .map(|_| storage::number(expected, "total_bytes"))
                .transpose()?;
            ensure!(
                manifest.iter().any(|entry| {
                    path.is_none_or(|path| entry["rel_path"] == path)
                        && id.is_none_or(|id| entry["artifact_id"] == id)
                        && expected_root.is_none_or(|expected| {
                            root(entry).is_ok_and(|actual| actual == expected)
                        })
                        && checksum.is_none_or(|sum| entry["sha256"] == sum)
                        && file_checksum.is_none_or(|sum| entry["sha256"] == sum)
                        && total.is_none_or(|total| entry["total_bytes"].as_u64() == Some(total))
                }),
                "EXPECTED_ARTIFACT_MISSING 仍有产物未提交或未通过清单核对"
            );
        }
    }
    Ok((updated, inline))
}

pub fn finish(app: &App, tx: &mut Tx<'_>, task: &mut Value, args: &Value) -> Result<()> {
    let (updated, inline) = preflight(task, args)?;
    verify_artifacts(app, task)?;
    let id = text(task, "id")?;
    let dir = paths::task_dir(app, id, true)?.context(IO_ERROR)?;
    let snapshot = json!({"task_id": id, "manifest": storage::manifest(&updated, Root::Outbox)?});
    let snapshot = serde_json::to_vec(&snapshot).context(IO_ERROR)?;
    let previous =
        paths::regular_meta(&dir.path().join("manifest.json"))?.map_or(0, |meta| meta.len());
    let snapshot_size = snapshot.len() as u64;
    if !inline.is_empty() {
        let outbox = paths::root_for(app, task, Root::Outbox, true)?.context(IO_ERROR)?;
        let mut pending = Vec::new();
        let mut growth = 0u64;
        for item in &inline {
            let path = text(&item.entry, "rel_path")?;
            if let Some((parent, name)) = outbox.parent_for(path, false)?
                && let Some(mut file) = paths::file_open(&parent, name, false, false)?
            {
                ensure!(
                    file.metadata().context(IO_ERROR)?.permissions().readonly(),
                    "ARTIFACT_CONFLICT"
                );
                let (total, hash) = storage::digest(&mut file, FILE_BYTES, None)?;
                ensure!(
                    total == item.body.len() as u64 && item.entry["sha256"] == hash,
                    "ARTIFACT_CONFLICT 产物不可覆盖"
                );
                continue;
            }
            growth += item.body.len() as u64;
            pending.push(item);
        }
        space::check(app, tx, id, growth, "outbox")?;
        space::check(
            app,
            tx,
            id,
            growth.saturating_add(snapshot_size),
            "manifest",
        )?;
        for item in pending {
            let (parent, name) = outbox
                .parent_for(text(&item.entry, "rel_path")?, true)?
                .context(IO_ERROR)?;
            let change = space::Change::new(app);
            let mut temporary = storage::temp(&parent)?;
            temporary
                .as_file_mut()
                .write_all(&item.body)
                .context(IO_ERROR)?;
            storage::immutable(temporary, &parent, name)?;
            change.apply(id, "outbox", 0, item.body.len() as u64);
        }
    } else {
        space::check(app, tx, id, snapshot_size, "manifest")?;
    }
    let change = space::Change::new(app);
    let mut file = storage::temp(&dir)?;
    file.as_file_mut().write_all(&snapshot).context(IO_ERROR)?;
    file.as_file().sync_all().context(IO_ERROR)?;
    file.persist(dir.path().join("manifest.json"))
        .map_err(|_| anyhow::anyhow!(IO_ERROR))?;
    dir.sync()?;
    change.apply(id, "manifest", previous, snapshot_size);
    storage::touch(tx, id)?;
    task["manifest"] = updated["manifest"].clone();
    Ok(())
}
