use super::paths::{self, Dir, IO_ERROR, Root};
use crate::{App, Tx, now, sha, text};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::fs;
use std::fs::File;
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use tempfile::NamedTempFile;

pub(super) const CHUNK_BYTES: usize = 256 * 1024;
pub(super) const FILE_BYTES: u64 = 64 * 1024 * 1024;
pub(super) const BINARY: &str = "application/octet-stream";
const TEXT_PREFIX: usize = 4096;

fn text_type(path: &str) -> Option<&'static str> {
    let extension = Path::new(path).extension()?.to_str()?;
    Some(match extension.to_ascii_lowercase().as_str() {
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "js" | "mjs" | "cjs" => "text/javascript",
        "toml" => "application/toml",
        "yaml" | "yml" => "application/yaml",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "xml" => "application/xml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "txt" | "py" | "pyi" | "rs" | "ts" | "tsx" | "jsx" | "sh" | "bash" | "ps1" | "c" | "h"
        | "cc" | "cpp" | "hpp" | "go" | "java" | "cs" | "rb" | "sql" | "ini" | "log" | "diff"
        | "patch" | "lean" | "tex" => "text/plain",
        _ => return None,
    })
}

fn looks_textual(bytes: &[u8], partial: bool) -> bool {
    !bytes
        .iter()
        .any(|byte| matches!(*byte, 0..=8 | 11 | 14..=31 | 127))
        && match std::str::from_utf8(bytes) {
            Ok(_) => true,
            Err(error) => partial && error.error_len().is_none(),
        }
}

pub(super) fn inline_mime(path: &str, bytes: &[u8]) -> &'static str {
    text_type(path)
        .filter(|_| {
            looks_textual(
                &bytes[..bytes.len().min(TEXT_PREFIX)],
                bytes.len() > TEXT_PREFIX,
            )
        })
        .unwrap_or(BINARY)
}

pub(super) fn file_mime(path: &str, file: &mut File, total: u64) -> Result<&'static str> {
    let Some(mime) = text_type(path) else {
        return Ok(BINARY);
    };
    let mut prefix = [0; TEXT_PREFIX];
    let count = total.min(prefix.len() as u64) as usize;
    file.rewind().context(IO_ERROR)?;
    file.read_exact(&mut prefix[..count]).context(IO_ERROR)?;
    Ok(if looks_textual(&prefix[..count], total > count as u64) {
        mime
    } else {
        BINARY
    })
}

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

pub(super) fn file_name_for(id: &str) -> String {
    format!("{}.part", sha(id))
}
