use super::ownership;
use super::paths::{self, Dir, IO_ERROR, Root};
use crate::{App, Tx, ident, now, phase, sha, text};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use tempfile::NamedTempFile;

pub(super) const CHUNK_BYTES: usize = 256 * 1024;
pub(super) const FILE_BYTES: u64 = 64 * 1024 * 1024;
const TASK_BYTES: u64 = 256 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;
const HOUR_MS: u64 = 60 * 60 * 1000;

pub(super) fn number(args: &Value, key: &str) -> Result<u64> {
    args[key]
        .as_u64()
        .with_context(|| format!("INVALID_ARGUMENT {key}"))
}

pub(super) fn hash_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    let value = text(args, key)?;
    ensure!(
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')),
        "INVALID_ARGUMENT {key}"
    );
    Ok(value)
}

pub(super) fn body(value: &Value) -> Result<Vec<u8>> {
    let encoded = value.as_str().context("INVALID_ARGUMENT data_base64")?;
    ensure!(
        encoded.len() <= CHUNK_BYTES.div_ceil(3) * 4,
        "CHUNK_TOO_LARGE"
    );
    let decoded = STANDARD.decode(encoded).context("INVALID_BASE64")?;
    ensure!(decoded.len() <= CHUNK_BYTES, "CHUNK_TOO_LARGE");
    Ok(decoded)
}

pub(super) fn mime(args: &Value) -> Result<Option<&str>> {
    let Some(value) = args.get("mime_type") else {
        return Ok(None);
    };
    let value = value.as_str().context("INVALID_ARGUMENT mime_type")?;
    let (top, subtype) = value
        .split_once('/')
        .context("INVALID_ARGUMENT mime_type")?;
    ensure!(
        value.len() <= 128
            && [top, subtype].into_iter().all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&byte))
            }),
        "INVALID_ARGUMENT mime_type"
    );
    Ok(Some(value))
}

pub(super) fn manifest(task: &Value, root: Root) -> Result<&[Value]> {
    let name = if root == Root::Inbox {
        "inbox_manifest"
    } else {
        "manifest"
    };
    if task[name].is_null() {
        return Ok(&[]);
    }
    Ok(task[name].as_array().context("WORKSPACE_LEDGER_INVALID")?)
}

pub(super) fn root_of(entry: &Value) -> bool {
    entry.get("target_root").is_none_or(|root| root == "outbox")
}

pub(super) fn record<'a>(task: &'a Value, root: Root, path: &str) -> Result<Option<&'a Value>> {
    Ok(manifest(task, root)?.iter().find(|item| {
        item["rel_path"] == path
            && match root {
                Root::Inbox => true,
                Root::Outbox => root_of(item),
                Root::Workspace => item["target_root"] == "workspace",
            }
    }))
}

pub(super) fn set_record(
    task: &mut Value,
    root: Root,
    path: &str,
    replacement: Value,
) -> Result<()> {
    let old = record(task, root, path)?.cloned();
    let mut items = manifest(task, root)?.to_vec();
    if let Some(old) = old {
        let previous = items
            .iter_mut()
            .find(|item| **item == old)
            .context("WORKSPACE_LEDGER_INVALID")?;
        *previous = replacement;
    } else {
        items.push(replacement);
    }
    let name = if root == Root::Inbox {
        "inbox_manifest"
    } else {
        "manifest"
    };
    task[name] = Value::Array(items);
    Ok(())
}

pub(super) fn digest(
    file: &mut File,
    limit: u64,
    mut copy: Option<&mut File>,
) -> Result<(u64, String)> {
    file.seek(SeekFrom::Start(0)).context(IO_ERROR)?;
    let mut state = Sha256::new();
    let mut total = 0u64;
    let mut buffer = [0u8; 32 * 1024];
    loop {
        let count = file.read(&mut buffer).context(IO_ERROR)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        ensure!(total <= limit, "FILE_TOO_LARGE");
        let piece = &buffer[..count];
        state.update(piece);
        if let Some(output) = copy.as_deref_mut() {
            output.write_all(piece).context(IO_ERROR)?;
        }
    }
    Ok((total, hex::encode(state.finalize())))
}

pub(super) fn digest_prefix(
    file: &mut File,
    total: u64,
    mut copy: Option<&mut File>,
) -> Result<String> {
    ensure!(total <= FILE_BYTES, "FILE_TOO_LARGE");
    file.seek(SeekFrom::Start(0)).context(IO_ERROR)?;
    let mut remaining = total;
    let mut state = Sha256::new();
    let mut buffer = [0u8; 32 * 1024];
    while remaining > 0 {
        let length = remaining.min(buffer.len() as u64) as usize;
        let bytes = &mut buffer[..length];
        file.read_exact(bytes)
            .context("ARTIFACT_INCOMPLETE 暂存数据不完整")?;
        state.update(&*bytes);
        if let Some(output) = copy.as_deref_mut() {
            output.write_all(bytes).context(IO_ERROR)?;
        }
        remaining -= length as u64;
    }
    Ok(hex::encode(state.finalize()))
}

pub(super) fn exact(file: &mut File, total: u64, checksum: &str) -> Result<()> {
    let (actual, actual_hash) = digest(file, FILE_BYTES, None)?;
    ensure!(
        actual == total && actual_hash == checksum,
        "ARTIFACT_CHECKSUM_MISMATCH 文件内容与清单不符"
    );
    Ok(())
}

pub(super) fn open_record(app: &App, task: &Value, root: Root, path: &str) -> Result<File> {
    open_record_with_access(app, task, root, path, false)
}

pub(super) fn open_artifact(app: &App, task: &Value, root: Root, path: &str) -> Result<File> {
    open_record_with_access(app, task, root, path, true)
}

fn open_record_with_access(
    app: &App,
    task: &Value,
    root: Root,
    path: &str,
    published: bool,
) -> Result<File> {
    if published || root != Root::Workspace {
        ensure!(record(task, root, path)?.is_some(), "WORKSPACE_NOT_FOUND");
    }
    let root_dir = if root == Root::Workspace {
        let grant = paths::Grant::open(app, task, published)?;
        grant.check(path)?;
        grant.dir
    } else {
        paths::root_for(app, task, root, false)?.context("WORKSPACE_NOT_FOUND")?
    };
    let (parent, name) = root_dir
        .parent_for(path, false)?
        .context("WORKSPACE_NOT_FOUND")?;
    paths::file_open(&parent, name, false, root == Root::Workspace)?.context("WORKSPACE_NOT_FOUND")
}

pub(super) fn validate_record(file: &mut File, entry: &Value) -> Result<()> {
    exact(
        file,
        number(entry, "total_bytes")?,
        hash_arg(entry, "sha256")?,
    )
}

pub(super) fn temp(dir: &Dir) -> Result<NamedTempFile> {
    tempfile::Builder::new()
        .prefix(".superswarm-")
        .tempfile_in(dir.path())
        .context(IO_ERROR)
}

pub(super) fn move_once(source: &Path, target: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
        fn wide(path: &Path) -> io::Result<Vec<u16>> {
            let parent = path
                .parent()
                .ok_or_else(|| io::Error::from(ErrorKind::InvalidInput))?;
            let name = path
                .file_name()
                .ok_or_else(|| io::Error::from(ErrorKind::InvalidInput))?;
            Ok(parent
                .canonicalize()?
                .join(name)
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect())
        }
        let source = wide(source)?;
        let target = wide(target)?;
        let result =
            unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), MOVEFILE_WRITE_THROUGH) };
        if result == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
    #[cfg(unix)]
    {
        fs::hard_link(source, target)?;
        if let Err(error) = fs::remove_file(source) {
            let _ = fs::remove_file(target);
            return Err(error);
        }
        Ok(())
    }
}

pub(super) fn immutable(temporary: NamedTempFile, parent: &Dir, name: &str) -> Result<()> {
    let (file, path) = temporary.into_parts();
    let source = path.keep().context(IO_ERROR)?;
    let sealed = paths::read_only(&file);
    drop(file);
    let outcome = sealed.and_then(|()| {
        move_once(&source, &parent.path().join(name)).map_err(|error| {
            if error.kind() == ErrorKind::AlreadyExists {
                anyhow::anyhow!("ARTIFACT_CONFLICT")
            } else {
                anyhow::anyhow!(IO_ERROR)
            }
        })?;
        parent.sync()
    });
    if outcome.is_err() {
        paths::remove_file(&source)?;
    }
    outcome
}

pub(super) fn touch(tx: &mut Tx<'_>, id: &str) -> Result<()> {
    tx.put(&format!("workspace_seen:{id}"), &json!(now()))
}

fn bytes(dir: &Dir, depth: usize) -> Result<u64> {
    ensure!(depth <= 54, "WORKSPACE_OUT_OF_BOUNDS");
    let mut size = 0u64;
    for entry in fs::read_dir(dir.path()).context(IO_ERROR)? {
        let entry = entry.context(IO_ERROR)?;
        let meta = fs::symlink_metadata(entry.path()).context(IO_ERROR)?;
        ensure!(!paths::redirected(&meta), "WORKSPACE_OUT_OF_BOUNDS");
        if meta.is_dir() {
            let name = entry.file_name();
            let name = name.to_str().context("WORKSPACE_OUT_OF_BOUNDS")?;
            let child = dir.child(name, false)?.context(IO_ERROR)?;
            size = size.saturating_add(bytes(&child, depth + 1)?);
        } else {
            ensure!(meta.is_file(), "WORKSPACE_OUT_OF_BOUNDS");
            size = size.saturating_add(meta.len());
        }
    }
    Ok(size)
}

fn quota(app: &App) -> u64 {
    app.config["max_workspaces_disk_mb"]
        .as_u64()
        .unwrap_or(4096)
        .saturating_mul(MIB)
}

pub(super) fn check_growth(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    extra: u64,
    folder: &str,
) -> Result<()> {
    reserve_growth(app, tx, id, extra, extra, folder)?;
    Ok(())
}

pub(super) fn reserve_growth(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    required: u64,
    preferred: u64,
    folder: &str,
) -> Result<u64> {
    if required == 0 {
        return Ok(0);
    }
    ensure!(
        required <= TASK_BYTES,
        "WORKSPACE_QUOTA_EXCEEDED 任务附件已达配额"
    );
    let ceiling = quota(app);
    let maximum = ceiling
        .checked_sub(required)
        .context("WORKSPACES_DISK_LIMIT 新附件超出存储上限")?;
    let root = paths::managed(app)?;
    let mut task_room = TASK_BYTES;
    if let Some(dir) = root.child(id, false)? {
        let names: &[&str] = match folder {
            "inbox" => &["inbox"],
            "staging" | "outbox" => &["staging", "outbox"],
            _ => &[],
        };
        let mut total = 0u64;
        for name in names {
            if let Some(child) = dir.child(name, false)? {
                total = total.saturating_add(bytes(&child, 0)?);
            }
        }
        task_room = TASK_BYTES.saturating_sub(total);
        ensure!(
            required <= task_room,
            "WORKSPACE_QUOTA_EXCEEDED 任务附件已达配额"
        );
    }
    let mut measured = bytes(&root, 0).context("WORKSPACES_DISK_LIMIT 无法安全核对附件存储占用")?;
    if measured > maximum {
        prune(app, tx, &root, maximum, Some(id), false)?;
        measured = bytes(&root, 0).context("WORKSPACES_DISK_LIMIT 无法安全核对附件存储占用")?;
        ensure!(
            measured <= maximum,
            "WORKSPACES_DISK_LIMIT 已保全正式产物和未确认文件，空间不足以接收新附件"
        );
    }
    Ok(preferred
        .max(required)
        .min(task_room)
        .min(ceiling - measured))
}

pub(super) fn file_name_for(id: &str) -> String {
    format!("{}.part", sha(id))
}

fn clean(tx: &mut Tx<'_>, root: &Dir, id: &str) -> Result<()> {
    if let Some(task) = root.child(id, false)? {
        ownership::clear_known(tx, &task, id, "inbox")?;
        ownership::clear_known(tx, &task, id, "staging")?;
    }
    Ok(())
}

fn prune(
    app: &App,
    tx: &mut Tx<'_>,
    root: &Dir,
    maximum: u64,
    skip: Option<&str>,
    expire: bool,
) -> Result<()> {
    let current = now();
    let ttl = app.config["workspace_ttl_hours"]
        .as_u64()
        .unwrap_or(7 * 24)
        .saturating_mul(HOUR_MS);
    let mut candidates = Vec::new();
    for entry in fs::read_dir(root.path()).context(IO_ERROR)? {
        let entry = entry.context(IO_ERROR)?;
        let name = entry.file_name();
        let Some(id) = name.to_str().filter(|id| ident(id) && Some(*id) != skip) else {
            continue;
        };
        let Some(task) = tx.get(&format!("task:{id}"))? else {
            continue;
        };
        if task["id"] != id
            || !matches!(
                phase(&task),
                "completed" | "failed" | "cancelled" | "expired"
            )
        {
            continue;
        }
        let Some(stamp) = task["completed_at"]
            .as_u64()
            .filter(|stamp| *stamp <= current)
        else {
            continue;
        };
        let meta = fs::symlink_metadata(entry.path()).context(IO_ERROR)?;
        if !meta.is_dir() || paths::redirected(&meta) {
            continue;
        }
        if expire && current - stamp >= ttl {
            clean(tx, root, id)?;
        } else {
            let last_seen = tx
                .get(&format!("workspace_seen:{id}"))?
                .and_then(|when| when.as_u64())
                .unwrap_or(stamp);
            candidates.push((last_seen.max(stamp), id.to_owned()));
        }
    }
    let Ok(mut used) = bytes(root, 0) else {
        return Ok(());
    };
    if used <= maximum {
        return Ok(());
    }
    candidates.sort_unstable();
    for (_, id) in candidates {
        if used <= maximum {
            break;
        }
        let Some(dir) = root.child(&id, false)? else {
            continue;
        };
        let before = bytes(&dir, 0)?;
        clean(tx, root, &id)?;
        used = used.saturating_sub(before.saturating_sub(bytes(&dir, 0)?));
    }
    Ok(())
}

pub fn sweep(app: &App) -> Result<()> {
    app.file_write(None, |tx| {
        prune(app, tx, &paths::managed(app)?, quota(app), None, true)?;
        super::cache::expire(app, tx)
    })
}
