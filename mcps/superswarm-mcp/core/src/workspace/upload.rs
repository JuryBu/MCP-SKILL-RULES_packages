use super::IoEffect;
use super::journal::{self, UNVERIFIED};
use super::ownership;
use super::paths::{self, Dir, Grant, IO_ERROR, Root};
use super::storage::{self, FILE_BYTES};
use crate::{App, Tx, ident, sha, text, uid};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};

const MAX_CHUNKS: usize = 8192;
const RESERVE_STEP: u64 = 4 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct Chunk {
    length: u64,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
struct Upload {
    root: Root,
    rel_path: String,
    chunks: BTreeMap<u64, Chunk>,
    sealed: bool,
    #[serde(default)]
    lease_generation: Option<u64>,
}

#[derive(Deserialize, Eq, PartialEq, Serialize)]
struct Binding {
    task_id: String,
    file_id: String,
    target_root: Root,
    rel_path: String,
    lease_generation: u64,
}

#[derive(Deserialize, Serialize)]
struct InitialWrite {
    binding: Binding,
    stage: Value,
    staged_file: Value,
    directory_owner: Option<Value>,
    offset: u64,
    length: u64,
    checksum: String,
}

#[derive(Deserialize, Serialize)]
struct WorkspaceWrite {
    binding: Binding,
    granted_root: Value,
    destination_parent: Value,
    before: Option<Value>,
    published: Value,
    stage: Value,
    staged_file: Value,
    expected_base: Option<String>,
    checksum: String,
    total: u64,
    mime_type: String,
    artifact_id: String,
}

#[derive(Eq, PartialEq)]
struct Snapshot {
    proof: Value,
    length: u64,
    checksum: String,
    #[cfg(unix)]
    mode: u32,
}

struct Request<'a> {
    id: &'a str,
    file_id: &'a str,
    root: Root,
    path: &'a str,
    generation: u64,
    grant: Option<Grant>,
}

impl<'a> Request<'a> {
    fn open(app: &App, task: &'a Value, args: &'a Value) -> Result<Self> {
        let id = text(task, "id")?;
        let file_id = text(args, "file_id")?;
        ensure!(ident(id) && ident(file_id), "INVALID_ARGUMENT file_id");
        let path = paths::relative(text(args, "rel_path")?)?;
        let root = match args.get("target_root") {
            Some(value) => Root::parse(value.as_str().context("INVALID_ARGUMENT target_root")?)?,
            None => Root::Outbox,
        };
        ensure!(root != Root::Inbox, "WORKSPACE_OUT_OF_BOUNDS 输入附件只读");
        let grant = if root == Root::Workspace {
            let grant = Grant::open(app, task, true)?;
            grant.check(path)?;
            if let Some((parent, name)) = grant.dir.parent_for(path, false)? {
                paths::file_open(&parent, name, true, true)?;
            }
            Some(grant)
        } else {
            if let Some(root) = paths::root_for(app, task, root, false)?
                && let Some((parent, name)) = root.parent_for(path, false)?
            {
                paths::file_open(&parent, name, false, false)?;
            }
            None
        };
        let generation = crate::lifecycle::web_recovery::upload_generation(task)?;
        Ok(Self {
            id,
            file_id,
            root,
            path,
            generation,
            grant,
        })
    }

    fn key(&self) -> String {
        format!("workspace_upload:{}:{}", self.id, self.file_id)
    }

    fn binding(&self) -> Binding {
        Binding {
            task_id: self.id.to_owned(),
            file_id: self.file_id.to_owned(),
            target_root: self.root,
            rel_path: self.path.to_owned(),
            lease_generation: self.generation,
        }
    }

    fn journal_name(&self, kind: &str) -> String {
        format!("{kind}-{}.json", sha(self.file_id))
    }

    fn upload(&self, tx: &Tx<'_>, replay_sealed: bool) -> Result<Option<Upload>> {
        let upload = tx
            .get(&self.key())?
            .map(serde_json::from_value::<Upload>)
            .transpose()
            .context("WORKSPACE_LEDGER_INVALID")?;
        if let Some(existing) = &upload {
            ensure!(
                existing.root == self.root && existing.rel_path == self.path,
                "CHUNK_CONFLICT 文件标识已绑定其他路径"
            );
            ensure!(
                existing
                    .lease_generation
                    .is_none_or(|generation| generation == self.generation
                        || (replay_sealed && existing.sealed && generation < self.generation)),
                "CHUNK_CONFLICT 此文件标识属于上一代租约，请更换 file_id"
            );
        }
        Ok(upload)
    }

    fn stage(&self, app: &App, create: bool) -> Result<Option<Dir>> {
        let Some(dir) = paths::task_dir(app, self.id, create)? else {
            return Ok(None);
        };
        dir.child("staging", create)
    }
}

fn prove_legacy_initial(
    app: &App,
    request: &Request<'_>,
    upload: &Upload,
    stage: &Dir,
    staged_proof: &Value,
) -> Result<()> {
    if upload.lease_generation.is_some() {
        return Ok(());
    }
    let saved = journal::load::<InitialWrite>(app, stage, &request.journal_name("initial"))?
        .context(UNVERIFIED)?;
    let initial = saved.data;
    ensure!(
        request.generation > 0
            && initial.binding == request.binding()
            && initial.stage == stage.proof()?
            && &initial.staged_file == staged_proof
            && upload.chunks.get(&initial.offset).is_some_and(|chunk| {
                chunk.length == initial.length && chunk.sha256 == initial.checksum
            }),
        "{UNVERIFIED}"
    );
    Ok(())
}

fn recover_initial(
    app: &App,
    tx: &mut Tx<'_>,
    request: &Request<'_>,
    stage: &Dir,
    name: &str,
    offset: u64,
    payload: &[u8],
    checksum: &str,
) -> Result<()> {
    let journal_name = request.journal_name("initial");
    let saved = journal::load::<InitialWrite>(app, stage, &journal_name)?.context(UNVERIFIED)?;
    let mut file = paths::file_open(stage, name, false, true)?.context(UNVERIFIED)?;
    let length = payload.len() as u64;
    let initial = saved.data;
    ensure!(
        initial.binding == request.binding()
            && initial.stage == stage.proof()?
            && initial.staged_file == paths::file_proof(&file)?
            && initial.offset == offset
            && initial.length == length
            && initial.checksum == checksum
            && file.metadata().context(IO_ERROR)?.len() == offset + length,
        "{UNVERIFIED}"
    );
    file.seek(SeekFrom::Start(offset)).context(IO_ERROR)?;
    let mut buffer = [0u8; 16 * 1024];
    for expected in payload.chunks(buffer.len()) {
        let actual = &mut buffer[..expected.len()];
        file.read_exact(actual).context(UNVERIFIED)?;
        ensure!(&*actual == expected, "{UNVERIFIED}");
    }
    ownership::restore_staging_witness(tx, request.id, stage, initial.directory_owner.as_ref())?;
    ownership::remember_file(tx, request.id, "staging", name, stage, &file)?;
    ownership::remember_file_proof(tx, request.id, "staging", &journal_name, stage, saved.proof)
}

pub(super) fn write(
    app: &App,
    tx: &mut Tx<'_>,
    task: &Value,
    args: &Value,
    guard: &impl Fn(IoEffect) -> Result<()>,
) -> Result<(Value, IoEffect)> {
    let request = Request::open(app, task, args)?;
    let offset = storage::number(args, "offset")?;
    let checksum = storage::hash_arg(args, "chunk_sha256")?;
    let payload = storage::body(&args["data_base64"])?;
    ensure!(
        sha(&payload) == checksum,
        "CHUNK_CHECKSUM_MISMATCH 分块校验不符"
    );
    let length = payload.len() as u64;
    let effect = if length == 0 {
        IoEffect::None
    } else {
        IoEffect::Progress
    };
    let answer = || json!({"ok": true, "file_id": request.file_id, "offset": offset, "length": length, "chunk_sha256": checksum});
    let end = offset
        .checked_add(length)
        .filter(|end| *end <= FILE_BYTES)
        .context("FILE_TOO_LARGE")?;
    ensure!(length != 0 || offset == 0, "INVALID_ARGUMENT offset");
    let known = request.upload(tx, false)?;
    let first = known.is_none();
    let mut upload = known.unwrap_or_else(|| Upload {
        root: request.root,
        rel_path: request.path.to_owned(),
        chunks: BTreeMap::new(),
        sealed: false,
        lease_generation: Some(request.generation),
    });

    if upload.lease_generation.is_none() && !upload.sealed {
        let (stage, name) = stage_existing(app, &request)?;
        let file = paths::file_open(&stage, &name, false, true)?.context(UNVERIFIED)?;
        ensure!(
            ownership::owns_file(tx, request.id, "staging", &name, &stage, &file)?,
            "{UNVERIFIED}"
        );
        prove_legacy_initial(app, &request, &upload, &stage, &paths::file_proof(&file)?)?;
        upload.lease_generation = Some(request.generation);
    }
    if let Some(previous) = upload.chunks.get(&offset) {
        ensure!(
            previous.length == length && previous.sha256 == checksum,
            "CHUNK_CONFLICT 同偏移已有不同分块"
        );
        if upload.sealed && upload.lease_generation.is_none() {
            let entry = storage::record(task, request.root, request.path)?.context(UNVERIFIED)?;
            ensure!(entry["file_id"] == request.file_id, "{UNVERIFIED}");
            let mut file = storage::open_artifact(app, task, request.root, request.path)?;
            storage::validate_record(&mut file, entry)?;
            file.seek(SeekFrom::Start(offset)).context(IO_ERROR)?;
            let mut actual = vec![0; payload.len()];
            file.read_exact(&mut actual).context(UNVERIFIED)?;
            ensure!(actual == payload, "{UNVERIFIED}");
        }
        guard(IoEffect::None)?;
        return Ok((answer(), IoEffect::None));
    }
    ensure!(!upload.sealed, "CHUNK_CONFLICT 文件已提交");
    ensure!(
        upload.chunks.len() < MAX_CHUNKS,
        "TOO_MANY_CHUNKS 请使用较大的分块"
    );
    ensure!(
        (length != 0 || upload.chunks.is_empty())
            && !upload.chunks.get(&0).is_some_and(|part| part.length == 0),
        "CHUNK_CONFLICT 空文件分块不能与其它分块混用"
    );
    if let Some((start, previous)) = upload.chunks.range(..offset).next_back() {
        ensure!(
            start.saturating_add(previous.length) <= offset,
            "CHUNK_CONFLICT 分块区间重叠"
        );
    }
    if let Some((next, _)) = upload.chunks.range(offset..).next() {
        ensure!(end <= *next, "CHUNK_CONFLICT 分块区间重叠");
    }

    let name = storage::file_name_for(request.file_id);
    let stage = request.stage(app, false)?;
    let existing = stage
        .as_ref()
        .map(|dir| paths::regular_meta(&dir.path().join(&name)))
        .transpose()?
        .flatten();
    if first && existing.is_some() {
        recover_initial(
            app,
            tx,
            &request,
            stage.as_ref().context(UNVERIFIED)?,
            &name,
            offset,
            &payload,
            checksum,
        )?;
        guard(effect)?;
        upload.chunks.insert(
            offset,
            Chunk {
                length,
                sha256: checksum.to_owned(),
            },
        );
        tx.put(&request.key(), &serde_json::to_value(upload)?)?;
        storage::touch(tx, request.id)?;
        return Ok((answer(), effect));
    }
    ensure!(first == existing.is_none(), "{UNVERIFIED}");
    let journal_name = request.journal_name("initial");
    if first && let Some(dir) = &stage {
        ensure!(
            paths::regular_meta(&dir.path().join(&journal_name))?.is_none(),
            "{UNVERIFIED}"
        );
    }
    let size = existing.as_ref().map_or(0, |meta| meta.len());
    let growth = end.saturating_sub(size);
    let preferred = if first {
        growth
    } else {
        end.next_multiple_of(RESERVE_STEP)
            .min(FILE_BYTES)
            .saturating_sub(size)
    };
    let reservation = super::space::reserve(app, tx, request.id, growth, preferred, "staging")?;
    guard(effect)?;
    let stage = ownership::directory(app, tx, request.id, "staging", "")?;
    let create_new = existing.is_none();
    let mut file = paths::staging_file(&stage, &name, create_new)?;
    let change = super::space::Change::new(app);
    if create_new {
        let initial = InitialWrite {
            binding: request.binding(),
            stage: stage.proof()?,
            staged_file: paths::file_proof(&file)?,
            directory_owner: ownership::staging_witness(tx, request.id, &stage)?,
            offset,
            length,
            checksum: checksum.to_owned(),
        };
        let encoded = journal::encode(app, &journal_name, &initial)?;
        if let Err(failure) = super::space::check(
            app,
            tx,
            request.id,
            end.saturating_add(encoded.len() as u64),
            "staging",
        ) {
            drop(file);
            paths::remove_owned(&stage, &name, &initial.staged_file)?;
            change.apply(request.id, "staging", 0, 0);
            return Err(failure);
        }
        let marker = journal::save(&stage, &journal_name, &encoded, None)?;
        super::space::Change::new(app).apply(request.id, "staging", 0, encoded.len() as u64);
        ownership::remember_file(tx, request.id, "staging", &journal_name, &stage, &marker)?;
    } else {
        ensure!(
            ownership::owns_file(tx, request.id, "staging", &name, &stage, &file)?,
            "STAGING_UNVERIFIED 已保留未确认归属的文件，请更换 file_id"
        );
        if reservation > growth {
            guard(effect)?;
            file.set_len(size + reservation).context(IO_ERROR)?;
        }
    }
    file.seek(SeekFrom::Start(offset)).context(IO_ERROR)?;
    guard(effect)?;
    file.write_all(&payload).context(IO_ERROR)?;
    file.sync_data().context(IO_ERROR)?;
    change.apply(request.id, "staging", size, file.metadata()?.len());
    if create_new {
        ownership::remember_file(tx, request.id, "staging", &name, &stage, &file)?;
    }
    upload.chunks.insert(
        offset,
        Chunk {
            length,
            sha256: checksum.to_owned(),
        },
    );
    tx.put(&request.key(), &serde_json::to_value(upload)?)?;
    storage::touch(tx, request.id)?;
    Ok((answer(), effect))
}

fn complete_ranges(upload: &Upload, total: u64) -> Result<()> {
    let mut covered = 0u64;
    for (&start, chunk) in &upload.chunks {
        ensure!(start == covered, "ARTIFACT_INCOMPLETE 分块之间有缺口");
        covered = start
            .checked_add(chunk.length)
            .filter(|end| *end <= total)
            .context("ARTIFACT_INCOMPLETE 分块超出声明大小")?;
    }
    ensure!(covered == total, "ARTIFACT_INCOMPLETE 分块尚未传完");
    Ok(())
}

fn result_entry(request: &Request<'_>, total: u64, checksum: &str, mime: Option<&str>) -> Value {
    json!({
        "artifact_id": uid("artifact_"),
        "file_id": request.file_id,
        "rel_path": request.path,
        "sha256": checksum,
        "total_bytes": total,
        "mime_type": mime.unwrap_or(storage::BINARY),
        "target_root": request.root.name(),
    })
}

struct ExpectedBase<'a> {
    digest: Option<&'a str>,
    omitted: bool,
}

fn expected_base(args: &Value) -> Result<ExpectedBase<'_>> {
    let field = args.get("expected_base_sha256");
    let digest = match field {
        None | Some(Value::Null) => None,
        Some(_) => Some(storage::hash_arg(args, "expected_base_sha256")?),
    };
    Ok(ExpectedBase {
        digest,
        omitted: field.is_none(),
    })
}

fn artifact_effect(total: u64) -> IoEffect {
    if total == 0 {
        IoEffect::Activity
    } else {
        IoEffect::Progress
    }
}

fn commit_effect(
    task: &Value,
    request: &Request<'_>,
    total: u64,
    entry: &Value,
) -> Result<IoEffect> {
    Ok(
        if storage::record(task, request.root, request.path)? == Some(entry) {
            IoEffect::None
        } else {
            artifact_effect(total)
        },
    )
}

fn stage_existing(app: &App, request: &Request<'_>) -> Result<(Dir, String)> {
    let dir = request
        .stage(app, false)?
        .context("ARTIFACT_INCOMPLETE 尚无暂存文件")?;
    Ok((dir, storage::file_name_for(request.file_id)))
}

fn install_outbox(
    app: &App,
    tx: &mut Tx<'_>,
    task: &Value,
    request: &Request<'_>,
    upload: Option<&Upload>,
    total: u64,
    checksum: &str,
    infer_mime: Option<&mut Value>,
    effect: IoEffect,
    guard: &impl Fn(IoEffect) -> Result<()>,
) -> Result<()> {
    guard(effect)?;
    let root = paths::root_for(app, task, Root::Outbox, true)?.context(IO_ERROR)?;
    let (parent, name) = root
        .parent_for(request.path, false)?
        .unwrap_or((root.clone(), ""));
    let existing = if name.is_empty() {
        None
    } else {
        paths::file_open(&parent, name, false, false)?
    };
    if let Some(mut file) = existing {
        ensure!(
            file.metadata().context(IO_ERROR)?.permissions().readonly(),
            "ARTIFACT_CONFLICT"
        );
        let (found_total, found_hash) = storage::digest(&mut file, FILE_BYTES, None)?;
        ensure!(
            found_total == total && found_hash == checksum,
            "ARTIFACT_CONFLICT 产物路径已占用"
        );
        if storage::record(task, Root::Outbox, request.path)?.is_none() {
            if let Some(mime) = infer_mime {
                *mime = json!(storage::file_mime(request.path, &mut file, total)?);
            }
            let upload = upload.context("ARTIFACT_INCOMPLETE")?;
            complete_ranges(upload, total)?;
            let (stage, staged_name) = stage_existing(app, request)?;
            ensure!(
                ownership::owns_file(tx, request.id, "staging", &staged_name, &stage, &file)?,
                "{UNVERIFIED}"
            );
            prove_legacy_initial(app, request, upload, &stage, &paths::file_proof(&file)?)?;
            guard(effect)?;
            ownership::forget_file(tx, request.id, "staging", &staged_name)?;
        } else {
            guard(IoEffect::None)?;
        }
        return Ok(());
    }
    ensure!(
        storage::record(task, Root::Outbox, request.path)?.is_none(),
        "ARTIFACT_UNAVAILABLE 产物文件已不可用"
    );
    let upload = upload.context("ARTIFACT_INCOMPLETE 尚无已接收分块")?;
    complete_ranges(upload, total)?;
    let (stage, staged_name) = stage_existing(app, request)?;
    let source = stage.path().join(&staged_name);
    let mut file =
        paths::file_open(&stage, &staged_name, false, true)?.context("ARTIFACT_INCOMPLETE")?;
    ensure!(
        ownership::owns_file(tx, request.id, "staging", &staged_name, &stage, &file)?,
        "STAGING_UNVERIFIED"
    );
    prove_legacy_initial(app, request, upload, &stage, &paths::file_proof(&file)?)?;
    let meta = file.metadata().context(IO_ERROR)?;
    let sealed = meta.permissions().readonly();
    ensure!(!sealed || meta.len() == total, "ARTIFACT_CHECKSUM_MISMATCH");
    ensure!(
        storage::digest_prefix(&mut file, total, None)? == checksum,
        "ARTIFACT_CHECKSUM_MISMATCH"
    );
    if let Some(mime) = infer_mime {
        *mime = json!(storage::file_mime(request.path, &mut file, total)?);
    }
    drop(file);
    if !sealed {
        guard(effect)?;
        let file = paths::staging_file(&stage, &staged_name, false)?;
        if meta.len() != total {
            let change = super::space::Change::new(app);
            file.set_len(total).context(IO_ERROR)?;
            change.apply(request.id, "staging", meta.len(), total);
        }
        paths::read_only(&file)?;
    }
    let (parent, name) = root.parent_for(request.path, true)?.context(IO_ERROR)?;
    guard(effect)?;
    storage::move_once(&source, &parent.path().join(name)).map_err(|error| {
        if error.kind() == ErrorKind::AlreadyExists {
            anyhow::anyhow!("ARTIFACT_CONFLICT")
        } else {
            anyhow::anyhow!(IO_ERROR)
        }
    })?;
    parent.sync()?;
    stage.sync()?;
    ownership::forget_file(tx, request.id, "staging", &staged_name)
}

fn snapshot(parent: &Dir, name: &str) -> Result<Option<Snapshot>> {
    let Some(mut file) = paths::file_open(parent, name, true, true)? else {
        return Ok(None);
    };
    let first = file.metadata().context(IO_ERROR)?;
    let (length, checksum) = storage::digest(&mut file, FILE_BYTES, None)?;
    let second = file.metadata().context(IO_ERROR)?;
    ensure!(
        first.len() == length
            && second.len() == length
            && first.modified().ok() == second.modified().ok(),
        "WORKSPACE_BASE_MISMATCH 文件校验期间发生变化"
    );
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    Ok(Some(Snapshot {
        proof: paths::publication_proof(&file)?,
        length,
        checksum,
        #[cfg(unix)]
        mode: second.permissions().mode() & 0o777,
    }))
}

fn retire_stage(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    stage: &Dir,
    name: &str,
    proof: &Value,
) -> Result<()> {
    let file = paths::file_open(stage, name, false, true)?;
    if let Some(file) = file {
        ensure!(
            &paths::file_proof(&file)? == proof
                && ownership::owns_file(tx, id, "staging", name, stage, &file)?,
            "{UNVERIFIED}"
        );
        let size = file.metadata()?.len();
        drop(file);
        let change = super::space::Change::new(app);
        paths::remove_file(&stage.path().join(name))?;
        change.apply(id, "staging", size, 0);
        stage.sync()?;
    }
    ownership::forget_file(tx, id, "staging", name)
}

fn persist_workspace_replace(
    temporary: tempfile::NamedTempFile,
    request: &Request<'_>,
    parent: &Dir,
    name: &str,
    before: &Snapshot,
) -> Result<()> {
    let target = parent.path().join(name);
    let first_error = match temporary.persist(&target) {
        Ok(_) => return Ok(()),
        Err(error) => error,
    };
    if request.root == Root::Workspace
        && first_error.error.kind() == ErrorKind::PermissionDenied
        && let Some(original_attrs) =
            paths::clear_readonly_for_replace(parent, name, &before.proof)?
    {
        match first_error.file.persist(&target) {
            Ok(_) => return Ok(()),
            Err(retry_error) => {
                paths::restore_readonly_after_failed_replace(
                    parent,
                    name,
                    &before.proof,
                    original_attrs,
                );
                return Err(retry_error.error).context("WORKSPACE_IO_ERROR 原子覆盖未完成");
            }
        }
    }
    Err(first_error.error).context("WORKSPACE_IO_ERROR 原子覆盖未完成")
}

fn install_workspace(
    app: &App,
    tx: &mut Tx<'_>,
    task: &Value,
    request: &Request<'_>,
    upload: Option<&Upload>,
    total: u64,
    checksum: &str,
    base: ExpectedBase<'_>,
    mut entry: Value,
    guard: &impl Fn(IoEffect) -> Result<()>,
) -> Result<Value> {
    let grant = request.grant.as_ref().context("WORKSPACE_OUT_OF_BOUNDS")?;
    let location = grant.dir.parent_for(request.path, false)?;
    let before = match location.as_ref() {
        Some((parent, name)) => snapshot(parent, name)?,
        None => None,
    };
    let observed = before.as_ref().map(|file| file.checksum.as_str());
    if upload.is_none() && base.omitted && observed.is_some() {
        bail!("INVALID_ARGUMENT expected_base_sha256");
    }
    let upload = upload.context("ARTIFACT_INCOMPLETE 尚无已接收分块")?;
    if upload.sealed
        && let Some(entry) = storage::record(task, Root::Workspace, request.path)?
        && entry["file_id"] == request.file_id
        && entry["sha256"] == checksum
        && entry["total_bytes"].as_u64() == Some(total)
        && entry["expected_base_sha256"].as_str() == base.digest
        && before
            .as_ref()
            .is_some_and(|actual| actual.length == total && actual.checksum == checksum)
    {
        guard(IoEffect::None)?;
        return Ok(entry.clone());
    }
    ensure!(
        !upload.sealed,
        "WORKSPACE_BASE_MISMATCH 已提交的工作区文件发生变化"
    );
    complete_ranges(upload, total)?;
    let (stage, staged_name) = stage_existing(app, request)?;
    let journal_name = request.journal_name("writeback");
    let prior = journal::load::<WorkspaceWrite>(app, &stage, &journal_name)?;
    let root_proof = grant.dir.proof()?;
    let mime_type = text(&entry, "mime_type")?.to_owned();
    if let Some(prior) = &prior {
        let receipt = &prior.data;
        let (parent, _) = location.as_ref().context(UNVERIFIED)?;
        ensure!(
            receipt.binding == request.binding()
                && receipt.granted_root == root_proof
                && receipt.destination_parent == parent.proof()?
                && receipt.stage == stage.proof()?
                && receipt.expected_base.as_deref() == base.digest
                && receipt.checksum == checksum
                && receipt.total == total
                && receipt.mime_type == mime_type
                && ident(&receipt.artifact_id),
            "{UNVERIFIED}"
        );
        entry["artifact_id"] = json!(receipt.artifact_id);
        if let Some(actual) = &before
            && actual.proof == receipt.published
        {
            ensure!(
                actual.length == total && actual.checksum == checksum,
                "{UNVERIFIED}"
            );
            prove_legacy_initial(app, request, upload, &stage, &receipt.staged_file)?;
            guard(commit_effect(task, request, total, &entry)?)?;
            ownership::remember_file_proof(
                tx,
                request.id,
                "staging",
                &journal_name,
                &stage,
                prior.proof.clone(),
            )?;
            retire_stage(
                app,
                tx,
                request.id,
                &stage,
                &staged_name,
                &receipt.staged_file,
            )?;
            return Ok(entry);
        }
        ensure!(
            before.as_ref().map(|file| &file.proof) == receipt.before.as_ref(),
            "{UNVERIFIED}"
        );
    }
    ensure!(
        !(base.omitted && observed.is_some()),
        "INVALID_ARGUMENT expected_base_sha256"
    );
    ensure!(
        observed == base.digest,
        "WORKSPACE_BASE_MISMATCH 文件基线已变化"
    );
    let mut source =
        paths::file_open(&stage, &staged_name, false, true)?.context("ARTIFACT_INCOMPLETE")?;
    ensure!(
        ownership::owns_file(tx, request.id, "staging", &staged_name, &stage, &source)?,
        "STAGING_UNVERIFIED"
    );
    let stage_proof = paths::file_proof(&source)?;
    prove_legacy_initial(app, request, upload, &stage, &stage_proof)?;
    if let Some(prior) = &prior {
        ensure!(prior.data.staged_file == stage_proof, "{UNVERIFIED}");
    }
    guard(commit_effect(task, request, total, &entry)?)?;
    let (parent, name) = match location {
        Some(place) => place,
        None => grant
            .dir
            .parent_for(request.path, true)?
            .context(IO_ERROR)?,
    };
    let mut temporary = storage::temp(&parent)?;
    let actual_hash = storage::digest_prefix(&mut source, total, Some(temporary.as_file_mut()))?;
    ensure!(actual_hash == checksum, "ARTIFACT_CHECKSUM_MISMATCH");
    #[cfg(unix)]
    if let Some(old) = &before {
        use std::os::unix::fs::PermissionsExt;
        temporary
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(old.mode))
            .context(IO_ERROR)?;
    }
    temporary.as_file().sync_all().context(IO_ERROR)?;
    drop(source);
    let receipt = WorkspaceWrite {
        binding: request.binding(),
        granted_root: root_proof,
        destination_parent: parent.proof()?,
        before: before.as_ref().map(|file| file.proof.clone()),
        published: paths::publication_proof(temporary.as_file())?,
        stage: stage.proof()?,
        staged_file: stage_proof,
        expected_base: base.digest.map(str::to_owned),
        checksum: checksum.to_owned(),
        total,
        mime_type,
        artifact_id: text(&entry, "artifact_id")?.to_owned(),
    };
    let encoded = journal::encode(app, &journal_name, &receipt)?;
    let before_bytes =
        paths::regular_meta(&stage.path().join(&journal_name))?.map_or(0, |meta| meta.len());
    super::space::check(app, tx, request.id, encoded.len() as u64, "staging")?;
    let change = super::space::Change::new(app);
    let marker = journal::save(
        &stage,
        &journal_name,
        &encoded,
        prior.as_ref().map(|prior| &prior.proof),
    )?;
    change.apply(request.id, "staging", before_bytes, encoded.len() as u64);
    ownership::remember_file(tx, request.id, "staging", &journal_name, &stage, &marker)?;
    drop(marker);
    ensure!(
        snapshot(&parent, name)? == before,
        "WORKSPACE_BASE_MISMATCH 文件基线已变化"
    );
    guard(commit_effect(task, request, total, &entry)?)?;
    if let Some(old) = &before {
        persist_workspace_replace(temporary, request, &parent, name, old)?;
    } else {
        temporary
            .persist_noclobber(parent.path().join(name))
            .map_err(|error| {
                if error.error.kind() == ErrorKind::AlreadyExists {
                    anyhow::anyhow!("WORKSPACE_BASE_MISMATCH")
                } else {
                    anyhow::anyhow!(IO_ERROR)
                }
            })?;
    }
    parent.sync()?;
    let present = snapshot(&parent, name)?.context(UNVERIFIED)?;
    ensure!(
        present.proof == receipt.published
            && present.length == total
            && present.checksum == checksum,
        "{UNVERIFIED}"
    );
    retire_stage(
        app,
        tx,
        request.id,
        &stage,
        &staged_name,
        &receipt.staged_file,
    )?;
    Ok(entry)
}

pub(super) fn commit(
    app: &App,
    tx: &mut Tx<'_>,
    task: &mut Value,
    args: &Value,
    guard: &impl Fn(IoEffect) -> Result<()>,
) -> Result<(Value, IoEffect)> {
    let request = Request::open(app, task, args)?;
    let checksum = storage::hash_arg(args, "file_sha256")?;
    let total = storage::number(args, "total_bytes")?;
    ensure!(total <= FILE_BYTES, "FILE_TOO_LARGE");
    let mime = storage::mime(args)?;
    let mut upload = request.upload(
        tx,
        task["provider"] == "gemini_web" && task["upload_generation"].is_u64(),
    )?;
    if upload.as_ref().is_some_and(|state| {
        state.sealed
            && state
                .lease_generation
                .is_some_and(|generation| generation != request.generation)
    }) {
        let existing = storage::record(task, request.root, request.path)?.context(UNVERIFIED)?;
        ensure!(
            existing["file_id"] == request.file_id
                && existing["sha256"] == checksum
                && existing["total_bytes"].as_u64() == Some(total),
            "ARTIFACT_CONFLICT"
        );
    }
    let mut entry = result_entry(&request, total, checksum, mime);
    match request.root {
        Root::Outbox => {
            let existing = storage::record(task, Root::Outbox, request.path)?;
            ensure!(
                upload.as_ref().is_none_or(|upload| !upload.sealed) || existing.is_some(),
                "ARTIFACT_UNAVAILABLE 产物文件已不可用"
            );
            if let Some(existing) = existing {
                ensure!(
                    existing["sha256"] == checksum
                        && existing["total_bytes"].as_u64() == Some(total),
                    "ARTIFACT_CONFLICT 产物不可覆盖"
                );
                entry = existing.clone();
            }
            let effect = commit_effect(task, &request, total, &entry)?;
            let infer_mime = if mime.is_none() && existing.is_none() {
                Some(&mut entry["mime_type"])
            } else {
                None
            };
            install_outbox(
                app,
                tx,
                task,
                &request,
                upload.as_ref(),
                total,
                checksum,
                infer_mime,
                effect,
                guard,
            )?;
        }
        Root::Workspace => {
            let base = expected_base(args)?;
            entry["expected_base_sha256"] = json!(base.digest);
            entry = install_workspace(
                app,
                tx,
                task,
                &request,
                upload.as_ref(),
                total,
                checksum,
                base,
                entry,
                guard,
            )?;
        }
        Root::Inbox => bail!("WORKSPACE_OUT_OF_BOUNDS"),
    }
    let effect = commit_effect(task, &request, total, &entry)?;
    if effect == IoEffect::None
        && upload
            .as_ref()
            .is_some_and(|upload| upload.lease_generation != Some(request.generation))
    {
        return Ok((entry, effect));
    }
    let upload = upload.get_or_insert_with(|| Upload {
        root: request.root,
        rel_path: request.path.to_owned(),
        chunks: BTreeMap::new(),
        sealed: true,
        lease_generation: Some(request.generation),
    });
    upload.sealed = true;
    upload.lease_generation = Some(request.generation);
    tx.put(&request.key(), &serde_json::to_value(upload)?)?;
    storage::touch(tx, request.id)?;
    let root = request.root;
    let path = request.path.to_owned();
    storage::set_record(task, root, &path, entry.clone())?;
    Ok((entry, effect))
}
