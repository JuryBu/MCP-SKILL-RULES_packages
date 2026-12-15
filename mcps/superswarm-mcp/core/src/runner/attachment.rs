use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::Path,
};

use anyhow::{Result, ensure};
use axum::{
    body::Body,
    extract::{Path as AxumPath, State},
    http::{HeaderMap, HeaderValue, Method, header},
    response::Response,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio_util::io::ReaderStream;

use crate::{App, Tx, ident, now, phase, text};

use super::{
    Credentials, Http, LeaseRef, Runner,
    lease::{attachment_lists, matches_task},
    presence::{Slot, account_ready},
};

#[derive(Clone, PartialEq, Eq)]
struct Entry {
    rel_path: String,
    digest: String,
    total_bytes: Option<u64>,
}

impl Entry {
    fn parse(value: &Value) -> Result<Self> {
        let rel_path = text(value, "rel_path")?;
        let digest = text(value, "sha256")?;
        ensure!(
            safe_rel_path(rel_path)
                && digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "NOT_FOUND"
        );
        let total_bytes = match value.get("total_bytes") {
            None | Some(Value::Null) => None,
            Some(size) => Some(size.as_u64().ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?),
        };
        Ok(Self {
            rel_path: rel_path.to_owned(),
            digest: digest.to_owned(),
            total_bytes,
        })
    }

    fn merge(&mut self, other: Self) -> Result<()> {
        ensure!(
            self.rel_path == other.rel_path && self.digest == other.digest,
            "NOT_FOUND"
        );
        if let (Some(previous), Some(current)) = (self.total_bytes, other.total_bytes) {
            ensure!(previous == current, "NOT_FOUND");
        }
        self.total_bytes = self.total_bytes.or(other.total_bytes);
        Ok(())
    }
}

fn safe_rel_path(relative: &str) -> bool {
    !relative.is_empty()
        && relative.len() <= 4096
        && relative.split('/').all(|part| {
            let upper = part
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_uppercase();
            let reserved = matches!(
                upper.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            ) || ["COM", "LPT"].iter().any(|prefix| {
                upper.strip_prefix(*prefix).is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !reserved
                && !part.chars().any(|character| {
                    character.is_control()
                        || matches!(character, '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
                })
        })
}

pub(super) fn wire_manifest(task_id: &str, manifest: &Value) -> Result<Vec<Value>> {
    if manifest.is_null() {
        return Ok(Vec::new());
    }
    let entries = manifest
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_TASK"))?;
    let mut result = Vec::with_capacity(entries.len());
    for item in entries {
        let file_id = text(item, "file_id")?;
        ensure!(ident(task_id) && ident(file_id), "INVALID_TASK");
        let entry = Entry::parse(item)?;
        result.push(json!({
            "file_id": file_id,
            "rel_path": entry.rel_path,
            "sha256": entry.digest,
            "download_path": format!("/runner/v1/tasks/{task_id}/attachments/{file_id}")
        }));
    }
    Ok(result)
}

fn allowed(
    tx: &Tx<'_>,
    credentials: &Credentials,
    lease: &LeaseRef,
    file_id: &str,
) -> Result<Entry> {
    let paired = credentials.authorize(tx)?;
    let runner =
        Runner::load(tx, &credentials.runner_id)?.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    ensure!(
        runner.machine_role == paired.machine_role,
        "RUNNER_FORBIDDEN"
    );
    let task = tx
        .get(&format!("task:{}", lease.task_id))?
        .ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    let slot_id = text(&task, "slot_id")?;
    let slot = Slot::load(tx, slot_id)?;
    let at = now();
    ensure!(
        paired.permits(slot_id)
            && slot.holds(&credentials.runner_id, lease)
            && matches_task(
                &task,
                &credentials.runner_id,
                slot_id,
                slot.slot_fence_gen,
                lease
            )
            && account_ready(tx, slot_id, at)?
                .is_some_and(|account| account["queue"] == task["queue"])
            && match phase(&task) {
                "lease_reserved" => task["runner_lease_expires_at"]
                    .as_u64()
                    .is_some_and(|limit| at < limit),
                "send_permitted_unclaimed" | "claimed_by_model" => true,
                _ => false,
            },
        "NOT_FOUND"
    );
    let mut found: Option<Entry> = None;
    for manifest in attachment_lists(&task)? {
        if let Some(items) = manifest.as_array() {
            for item in items.iter().filter(|item| item["file_id"] == file_id) {
                let entry = Entry::parse(item)?;
                if let Some(previous) = &mut found {
                    previous.merge(entry)?;
                } else {
                    found = Some(entry);
                }
            }
        }
    }
    found.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))
}

#[cfg(windows)]
fn is_reparse(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[cfg(windows)]
fn check_open_path(file: &File, expected: &Path) -> Result<()> {
    use std::{
        ffi::OsString,
        os::windows::{ffi::OsStringExt, io::AsRawHandle},
        path::PathBuf,
    };
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;

    let mut buffer = vec![0u16; 32768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    } as usize;
    ensure!(length > 0 && length < buffer.len(), "NOT_FOUND");
    ensure!(
        PathBuf::from(OsString::from_wide(&buffer[..length])).as_path() == expected,
        "NOT_FOUND"
    );
    Ok(())
}

#[cfg(target_os = "linux")]
fn check_open_path(file: &File, expected: &Path) -> Result<()> {
    use std::os::fd::AsRawFd;

    let opened = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
    ensure!(opened.as_path() == expected, "NOT_FOUND");
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn check_open_path(_file: &File, _expected: &Path) -> Result<()> {
    anyhow::bail!("NOT_FOUND")
}

fn verified_file(root: &Path, task_id: &str, entry: &Entry) -> Result<(File, u64)> {
    ensure!(
        ident(task_id) && safe_rel_path(&entry.rel_path),
        "NOT_FOUND"
    );
    let root = root.canonicalize()?;
    let folders = ["workspaces", task_id, "inbox"];
    let mut path = root.clone();
    for name in folders {
        path.push(name);
        let metadata = fs::symlink_metadata(&path)?;
        ensure!(metadata.is_dir() && !is_reparse(&metadata), "NOT_FOUND");
    }
    let inbox = path.clone();
    let mut parts = entry.rel_path.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let metadata = fs::symlink_metadata(&path)?;
        ensure!(!is_reparse(&metadata), "NOT_FOUND");
        if parts.peek().is_some() {
            ensure!(metadata.is_dir(), "NOT_FOUND");
        } else {
            ensure!(metadata.is_file(), "NOT_FOUND");
        }
    }
    let canonical = path.canonicalize()?;
    ensure!(canonical.starts_with(&inbox), "NOT_FOUND");
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;

        const O_NOFOLLOW: i32 = 0x20000;
        const O_NONBLOCK: i32 = 0x0800;
        options.custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    let mut file = options.open(&canonical)?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file() && !is_reparse(&metadata), "NOT_FOUND");
    check_open_path(&file, &canonical)?;
    let length = metadata.len();
    ensure!(
        entry.total_bytes.is_none_or(|expected| expected == length),
        "NOT_FOUND"
    );
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut remaining = length;
    while remaining > 0 {
        let chunk = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..chunk])?;
        digest.update(&buffer[..chunk]);
        remaining -= chunk as u64;
    }
    ensure!(
        format!("{:x}", digest.finalize()) == entry.digest && file.metadata()?.len() == length,
        "NOT_FOUND"
    );
    file.seek(SeekFrom::Start(0))?;
    Ok((file, length))
}

pub(super) async fn download(
    State(app): State<App>,
    AxumPath((task_id, file_id)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Http {
    if method != Method::GET || !ident(&task_id) || !ident(&file_id) {
        return Err(anyhow::anyhow!("NOT_FOUND").into());
    }
    let credentials = Credentials::parse(&headers)?;
    let generation = headers
        .get("x-lease-generation")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| anyhow::anyhow!("INVALID_REQUEST"))?;
    let lease = LeaseRef {
        task_id,
        lease_generation: generation,
    };
    let entry = app.read(|tx| allowed(tx, &credentials, &lease, &file_id))?;
    let original = entry.clone();
    let root = app.root().to_owned();
    let task_id = lease.task_id.clone();
    let (file, length) =
        tokio::task::spawn_blocking(move || verified_file(&root, &task_id, &entry))
            .await
            .map_err(|_| anyhow::anyhow!("INTERNAL_ERROR"))?
            .map_err(|_| anyhow::anyhow!("NOT_FOUND"))?;
    let current = app.read(|tx| allowed(tx, &credentials, &lease, &file_id))?;
    if current != original {
        return Err(anyhow::anyhow!("NOT_FOUND").into());
    }
    let mut response = Response::new(Body::from_stream(ReaderStream::with_capacity(
        tokio::fs::File::from_std(file).take(length),
        64 * 1024,
    )));
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(
        "x-content-sha256",
        HeaderValue::from_str(&current.digest).map_err(anyhow::Error::from)?,
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_and_platform_aliases() {
        for path in [
            "../other",
            "/root",
            "nested//file",
            "nested/../file",
            "drive:C",
            "a\\b",
            "a/CON.txt",
            "nul",
            "part/COM¹.txt",
            "trailing.",
            "trailing ",
            "x/\tfile",
        ] {
            assert!(!safe_rel_path(path), "{path}");
        }
        assert!(safe_rel_path("目录/data.json"));
    }

    #[test]
    fn checks_real_file_and_never_reads_symlink() -> Result<()> {
        let root = tempfile::tempdir()?;
        let inbox = root.path().join("workspaces/task_test/inbox");
        fs::create_dir_all(&inbox)?;
        fs::write(inbox.join("sample.txt"), b"fixture")?;
        let entry = Entry {
            rel_path: "sample.txt".to_owned(),
            digest: crate::sha(b"fixture"),
            total_bytes: Some(7),
        };
        assert_eq!(verified_file(root.path(), "task_test", &entry)?.1, 7);
        fs::write(inbox.join("sample.txt"), b"changed")?;
        assert!(verified_file(root.path(), "task_test", &entry).is_err());
        #[cfg(target_os = "linux")]
        {
            let outside = root.path().join("outside");
            fs::write(&outside, b"fixture")?;
            fs::remove_file(inbox.join("sample.txt"))?;
            std::os::unix::fs::symlink(&outside, inbox.join("sample.txt"))?;
            assert!(verified_file(root.path(), "task_test", &entry).is_err());
        }
        Ok(())
    }
}
