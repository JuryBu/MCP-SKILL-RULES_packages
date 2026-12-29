use super::{check_cancel, Fault, ToolCallOutput, FILE_BYTES, MAX_ENTRIES};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::json;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::UNIX_EPOCH;

static DEVICE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)|~[0-9]")
        .unwrap()
});
static PRIVATE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:\.git|\.git-credentials|\.gitconfig|\.claude|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.codex|\.gemini|\.opencode|opencode\.jsonc?|[._]netrc|\.npmrc|\.pypirc|\.docker|\.config|\.envrc|\.env(?:\..*)?|id_(?:rsa|ecdsa|ed25519|dsa)(?:\..*)?|(?:auth|credentials|secrets?|tokens?|service[-_]?account.*|client[-_]?secret.*)\.json|.*\.(?:env|key|pem|p12|pfx|ppk|kdbx))$").unwrap()
});

fn validate_name(name: &str) -> Result<(), Fault> {
    if name.ends_with(['.', ' '])
        || name.chars().any(|ch| {
            matches!(
                ch,
                '\0'..='\x1f' | '\x7f' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
        })
        || DEVICE.is_match(name)
    {
        return Err(Fault::Path);
    }
    if PRIVATE.is_match(name) {
        return Err(Fault::Protected);
    }
    Ok(())
}

#[cfg(windows)]
fn validate_root(raw: &str) -> Result<(), Fault> {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let bytes = raw.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'/' | b'\\')
    {
        return Err(Fault::Path);
    }
    let root = [u16::from(bytes[0]), 58, 92, 0];
    if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6) {
        return Err(Fault::Path);
    }
    Ok(())
}

#[cfg(not(windows))]
fn validate_root(raw: &str) -> Result<(), Fault> {
    if !raw.starts_with('/')
        || raw.starts_with("//")
        || raw.contains('\\')
        || matches!(raw.split('/').nth(1), Some("dev" | "proc" | "sys"))
    {
        return Err(Fault::Path);
    }
    Ok(())
}

fn special(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
            FILE_ATTRIBUTE_RECALL_ON_OPEN, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let flags = FILE_ATTRIBUTE_DEVICE
            | FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
            | FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & flags != 0 {
            return true;
        }
    }
    !meta.is_file() && !meta.is_dir()
}

fn local_path(path: &Path) -> Result<&str, Fault> {
    let raw = path.to_str().ok_or(Fault::Path)?;
    #[cfg(windows)]
    let raw = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    validate_root(raw)?;
    let rest = if cfg!(windows) { &raw[3..] } else { &raw[1..] };
    for name in rest.split(['/', '\\']).filter(|part| !part.is_empty()) {
        validate_name(name)?;
    }
    Ok(raw)
}

pub(super) fn checked(raw: &str, cancelled: &AtomicBool) -> Result<PathBuf, Fault> {
    if raw.len() > 4096 {
        return Err(Fault::Path);
    }
    validate_root(raw)?;
    let path = Path::new(raw);
    local_path(path)?;
    let mut current = PathBuf::new();
    for part in path.components() {
        check_cancel(cancelled)?;
        current.push(part.as_os_str());
        if matches!(part, std::path::Component::Normal(_))
            && special(&fs::symlink_metadata(&current)?)
        {
            return Err(Fault::Protected);
        }
    }
    check_cancel(cancelled)?;
    if raw.ends_with(['/', '\\']) && fs::symlink_metadata(&current)?.is_file() {
        return Err(Fault::Path);
    }
    let actual = fs::canonicalize(path)?;
    local_path(&actual)?;
    Ok(actual)
}

#[cfg(windows)]
fn verify_handle(file: &File, path: &Path) -> Result<(u32, u32, u32), Fault> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY,
    };
    let handle = file.as_raw_handle();
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 && info.nNumberOfLinks != 1)
    {
        return Err(Fault::Protected);
    }
    let mut wide = vec![0u16; 4104];
    let count =
        unsafe { GetFinalPathNameByHandleW(handle, wide.as_mut_ptr(), wide.len() as u32, 0) };
    if count == 0 || count as usize >= wide.len() {
        return Err(Fault::Protected);
    }
    let final_name = String::from_utf16(&wide[..count as usize]).map_err(|_| Fault::Path)?;
    if !local_path(path)?.eq_ignore_ascii_case(local_path(Path::new(&final_name))?) {
        return Err(Fault::Changed);
    }
    Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

#[cfg(windows)]
fn attributes_handle(path: &Path) -> Result<File, Fault> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if special(&file.metadata()?) {
        return Err(Fault::Protected);
    }
    Ok(file)
}

#[cfg(unix)]
fn verify_handle(file: &File, path: &Path) -> Result<(), Fault> {
    use std::os::unix::fs::MetadataExt;
    let opened = file.metadata()?;
    let current = fs::symlink_metadata(path)?;
    if opened.nlink() != 1
        || (opened.dev(), opened.ino()) != (current.dev(), current.ino())
        || fs::canonicalize(path)? != path
    {
        return Err(Fault::Protected);
    }
    Ok(())
}

fn metadata(path: &Path) -> Result<Metadata, Fault> {
    let meta = fs::symlink_metadata(path)?;
    if special(&meta) {
        return Err(Fault::Protected);
    }
    Ok(meta)
}

pub(super) fn bytes(path: &Path, cancelled: &AtomicBool) -> Result<Vec<u8>, Fault> {
    if !metadata(path)?.is_file() {
        return Err(Fault::Kind);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.open(path)?;
    verify_handle(&file, path)?;
    let before = file.metadata()?;
    if !before.is_file() || special(&before) {
        return Err(Fault::Protected);
    }
    if before.len() > FILE_BYTES as u64 {
        return Err(Fault::Large);
    }
    let mut bytes = vec![0; before.len() as usize + 1];
    let mut offset = 0;
    while offset < bytes.len() {
        check_cancel(cancelled)?;
        let end = (offset + 64 * 1024).min(bytes.len());
        let count = file.read(&mut bytes[offset..end])?;
        if count == 0 {
            break;
        }
        offset += count;
    }
    check_cancel(cancelled)?;
    bytes.truncate(offset);
    let after = file.metadata()?;
    if before.len() != bytes.len() as u64
        || before.len() != after.len()
        || before.modified()? != after.modified()?
    {
        return Err(Fault::Changed);
    }
    Ok(bytes)
}

pub(super) fn stat(path: &Path) -> Result<ToolCallOutput, Fault> {
    #[cfg(windows)]
    let meta = {
        let file = attributes_handle(path)?;
        verify_handle(&file, path)?;
        file.metadata()?
    };
    #[cfg(unix)]
    let meta = {
        use std::os::unix::fs::MetadataExt;
        let info = metadata(path)?;
        if info.is_file() && info.nlink() != 1 {
            return Err(Fault::Protected);
        }
        info
    };
    let size = meta.is_file().then_some(meta.len());
    let kind = if meta.is_dir() { "directory" } else { "file" };
    let modified = meta
        .modified()
        .ok()
        .map(|time| match time.duration_since(UNIX_EPOCH) {
            Ok(delta) => delta.as_millis() as i64,
            Err(delta) => -(delta.duration().as_millis() as i64),
        });
    let label = size.map_or_else(|| "目录".to_owned(), |bytes| format!("文件，{bytes} 字节"));
    let text = modified.map_or(label.clone(), |stamp| {
        format!("{label}，修改时间（Unix 毫秒）{stamp}")
    });
    Ok(ToolCallOutput::ok(
        text,
        Some(json!({
            "ok":true, "action":"stat", "type":kind, "sizeBytes":size, "modifiedAtMs":modified
        })),
    ))
}

type DirectoryEntries = Vec<(String, &'static str)>;

pub(super) fn list(path: &Path, cancelled: &AtomicBool) -> Result<(DirectoryEntries, bool), Fault> {
    let before = metadata(path)?;
    if !before.is_dir() {
        return Err(Fault::Kind);
    }
    #[cfg(windows)]
    let directory = attributes_handle(path)?;
    #[cfg(windows)]
    let identity = verify_handle(&directory, path)?;
    let mut entries = Vec::new();
    let mut omitted = false;
    for (index, entry) in fs::read_dir(path)?.enumerate() {
        check_cancel(cancelled)?;
        if index >= MAX_ENTRIES {
            return Err(Fault::Many);
        }
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            omitted = true;
            continue;
        };
        if validate_name(&name).is_err() {
            omitted = true;
            continue;
        }
        #[cfg(windows)]
        if special(&entry.metadata()?) {
            omitted = true;
            continue;
        }
        let kind = entry.file_type()?;
        if !kind.is_dir() && !kind.is_file() {
            omitted = true;
            continue;
        }
        entries.push((name, if kind.is_dir() { "directory" } else { "file" }));
    }
    if before.modified()? != metadata(path)?.modified()? || fs::canonicalize(path)? != path {
        return Err(Fault::Changed);
    }
    #[cfg(windows)]
    if identity != verify_handle(&attributes_handle(path)?, path)?
        || identity != verify_handle(&directory, path)?
    {
        return Err(Fault::Changed);
    }
    entries.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok((entries, omitted))
}
