//! Post-accepted temporary attachment cleanup (`cleanup_after_accepted`).
//!
//! Captures verified regular-file identity & SHA-256 fingerprints at send time (persisted inside
//! the message record so cleanup survives process restarts), waits until every recipient in a
//! single or multi-recipient send reaches `accepted`, verifies no other in-flight delivery
//! (`prepared` / `dispatching` / `unknown`) still references the same file, re-validates path
//! safety + file identity + SHA-256 on a single no-follow handle off-lock, and then re-verifies
//! active deliveries under the `CoreStore` mutex immediately before marking the verified handle
//! for deletion via Win32 `SetFileInformationByHandle(FileDispositionInfo)` (or `fs::remove_file`
//! on non-Windows) so concurrent `stage_message` calls cannot race with deletion.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::serve::engine::auth::{
    expand_local_path_shortcuts, final_path_from_handle, is_remote_or_network_drive,
    is_reparse_or_symlink_meta, is_sensitive_path, open_validated_regular_file,
    require_single_hard_link,
};
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::{AttachmentStagingPinGuard, CoreEngine};
use crate::serve::store::CoreStore;

const MAX_ACTIVE_ATTACHMENT_SCAN: usize = 512;
const HASH_READ_CHUNK_BYTES: usize = 64 * 1024;
const UNKNOWN_ACTIVE_WINDOW_HOURS: i64 = 48;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileHandleIdentity {
    #[cfg(windows)]
    pub volume_serial: u32,
    #[cfg(windows)]
    pub file_index_high: u32,
    #[cfg(windows)]
    pub file_index_low: u32,
    #[cfg(windows)]
    pub creation_time: u64,
    #[cfg(windows)]
    pub last_write_time: u64,
    #[cfg(unix)]
    pub dev: u64,
    #[cfg(unix)]
    pub ino: u64,
    #[cfg(unix)]
    pub mtime: i64,
    #[cfg(unix)]
    pub mtime_nsec: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupFileSpec {
    pub canonical_path: String,
    pub file_name: String,
    pub bytes: u64,
    pub sha256: String,
    pub identity: FileHandleIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentCleanupSpec {
    pub enabled: bool,
    pub group_id: String,
    pub group_message_ids: Vec<String>,
    pub files: Vec<CleanupFileSpec>,
}

struct InFlightGroupGuard {
    group_id: String,
}

impl Drop for InFlightGroupGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = in_flight_groups().lock() {
            set.remove(&self.group_id);
        }
    }
}

fn in_flight_groups() -> &'static Mutex<HashSet<String>> {
    static LOCK: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(HashSet::new()))
}

fn try_acquire_group_guard(group_id: &str) -> Option<InFlightGroupGuard> {
    let mut set = in_flight_groups().lock().ok()?;
    if set.insert(group_id.to_string()) {
        Some(InFlightGroupGuard {
            group_id: group_id.to_string(),
        })
    } else {
        None
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Normalize a local path string for case-insensitive / verbatim-prefix-agnostic equality checks.
pub fn normalize_path_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    #[cfg(windows)]
    {
        let stripped = s
            .strip_prefix(r"\\?\")
            .or_else(|| s.strip_prefix(r"\??\"))
            .unwrap_or(&s);
        stripped.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.into_owned()
    }
}

pub(crate) fn hash_open_file_with_label(
    file: &mut File,
    max_bytes: u64,
    label: &str,
) -> Result<(u64, String), EngineError> {
    hash_open_file_with_budget(file, max_bytes, label, None, None)
}

pub(crate) fn hash_open_file_with_budget(
    file: &mut File,
    max_bytes: u64,
    label: &str,
    cancel: Option<&AtomicBool>,
    deadline: Option<Instant>,
) -> Result<(u64, String), EngineError> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_READ_CHUNK_BYTES];
    let mut total: u64 = 0;
    loop {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err(EngineError::new(
                "attachment_validation_cancelled",
                format!("{label}校验已随请求取消而中止，未入队"),
            ));
        }
        if deadline.is_some_and(|dl| Instant::now() >= dl) {
            return Err(EngineError::new(
                "attachment_validation_timeout",
                format!("{label}流式哈希校验超过单次请求时间预算，已中止且未入队；如改为保留原件发送，请保持文件原位，猫猫连线大件可能依赖原文件按需下载，确认收件方已完整下载并另存前不要移动或删除"),
            ));
        }
        let n = file
            .read(&mut buf)
            .map_err(|_| EngineError::invalid_input(format!("读取{label}内容失败")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(EngineError::invalid_input(format!(
                "{label}体积在校验期间超过上限 {max_bytes} B"
            )));
        }
        hasher.update(&buf[..n]);
    }
    Ok((total, hex::encode(hasher.finalize())))
}

fn hash_open_file(file: &mut File, max_bytes: u64) -> Result<(u64, String), EngineError> {
    hash_open_file_with_label(file, max_bytes, "待清理附件")
}

#[cfg(windows)]
fn extract_handle_identity(file: &File) -> Result<FileHandleIdentity, EngineError> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    #[derive(Default)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: [u32; 2],
        last_access_time: [u32; 2],
        last_write_time: [u32; 2],
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            h_file: *mut std::ffi::c_void,
            lp_file_information: *mut ByHandleFileInformation,
        ) -> i32;
    }

    let mut info = ByHandleFileInformation::default();
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if ok == 0 {
        return Err(EngineError::invalid_input(
            "无法读取待清理附件的文件句柄标识",
        ));
    }
    if info.number_of_links != 1 {
        return Err(EngineError::forbidden("不允许自动清理多硬链接别名文件")
            .with_reason_code("symlink_not_allowed"));
    }
    let to_u64 = |parts: [u32; 2]| -> u64 { ((parts[1] as u64) << 32) | (parts[0] as u64) };
    Ok(FileHandleIdentity {
        volume_serial: info.volume_serial_number,
        file_index_high: info.file_index_high,
        file_index_low: info.file_index_low,
        creation_time: to_u64(info.creation_time),
        last_write_time: to_u64(info.last_write_time),
    })
}

#[cfg(unix)]
fn extract_handle_identity(file: &File) -> Result<FileHandleIdentity, EngineError> {
    use std::os::unix::fs::MetadataExt;
    let meta = file
        .metadata()
        .map_err(|_| EngineError::invalid_input("无法读取待清理附件元数据"))?;
    if meta.nlink() != 1 {
        return Err(EngineError::forbidden("不允许自动清理多硬链接别名文件")
            .with_reason_code("symlink_not_allowed"));
    }
    Ok(FileHandleIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        mtime: meta.mtime(),
        mtime_nsec: meta.mtime_nsec(),
    })
}

fn core_private_blocked_roots(state_dir: &Path) -> Vec<PathBuf> {
    vec![state_dir.to_path_buf()]
}

/// Validate and snapshot every `attachment_refs` item at send-staging time so cleanup can verify
/// identity & content after `accepted` (including across process restarts).
pub fn capture_cleanup_spec(
    raw_refs: &[String],
    allowed_roots: &[PathBuf],
    state_dir: &Path,
    max_bytes: u64,
    group_id: String,
    group_message_ids: Vec<String>,
) -> Result<AttachmentCleanupSpec, EngineError> {
    capture_cleanup_spec_with_total_limit(
        raw_refs,
        allowed_roots,
        state_dir,
        max_bytes,
        None,
        group_id,
        group_message_ids,
    )
}

/// Validate and snapshot `attachment_refs` with an optional aggregate per-message byte budget
/// enforced across every referenced item (including duplicate references).
pub fn capture_cleanup_spec_with_total_limit(
    raw_refs: &[String],
    allowed_roots: &[PathBuf],
    state_dir: &Path,
    max_bytes: u64,
    max_total_bytes: Option<u64>,
    group_id: String,
    group_message_ids: Vec<String>,
) -> Result<AttachmentCleanupSpec, EngineError> {
    capture_cleanup_spec_with_budget(
        raw_refs,
        allowed_roots,
        state_dir,
        max_bytes,
        max_total_bytes,
        None,
        None,
        group_id,
        group_message_ids,
    )
}

/// Validate and snapshot `attachment_refs` with aggregate byte cap plus cooperative cancellation
/// and request-budget deadline checks so slow-disk hashing never outlives HTTP/facade timeouts
/// and silently stages a message after the caller timed out.
#[allow(clippy::too_many_arguments)]
pub fn capture_cleanup_spec_with_budget(
    raw_refs: &[String],
    allowed_roots: &[PathBuf],
    state_dir: &Path,
    max_bytes: u64,
    max_total_bytes: Option<u64>,
    cancel: Option<&AtomicBool>,
    deadline: Option<Instant>,
    group_id: String,
    group_message_ids: Vec<String>,
) -> Result<AttachmentCleanupSpec, EngineError> {
    let blocked_roots = core_private_blocked_roots(state_dir);
    // Pass 1 (microseconds, zero body read): validate every path, single-file cap, and aggregate
    // cap on already-opened handles before spending any I/O hashing large payloads.
    let mut staged_handles = Vec::with_capacity(raw_refs.len());
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut aggregate_bytes: u64 = 0;

    for raw in raw_refs {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err(EngineError::new(
                "attachment_validation_cancelled",
                "待清理附件校验已随请求取消而中止，未入队",
            ));
        }
        if deadline.is_some_and(|dl| Instant::now() >= dl) {
            return Err(EngineError::new(
                "attachment_validation_timeout",
                "待清理附件指纹校验超过单次请求时间预算，已中止且未入队；如改为保留原件发送，请保持文件原位，猫猫连线大件可能依赖原文件按需下载，确认收件方已完整下载并另存前不要移动或删除",
            ));
        }
        let opened =
            open_validated_regular_file(raw, allowed_roots, &blocked_roots, max_bytes, false)?;
        aggregate_bytes = aggregate_bytes.saturating_add(opened.bytes);
        if let Some(limit) = max_total_bytes {
            if aggregate_bytes > limit {
                return Err(EngineError::invalid_input(format!(
                    "单条消息附件总大小超过上限 {limit} B（当前已累计 {aggregate_bytes} B）"
                )));
            }
        }
        let path_key = normalize_path_key(&opened.canonical_path);
        if !seen_keys.insert(path_key) {
            continue;
        }
        let identity = extract_handle_identity(&opened.file)?;
        staged_handles.push((opened, identity));
    }

    // Pass 2: stream-hash the already-validated handles with cooperative cancel & deadline checks.
    let mut files: Vec<CleanupFileSpec> = Vec::with_capacity(staged_handles.len());
    for (mut opened, identity) in staged_handles {
        let (hashed_bytes, sha256) = hash_open_file_with_budget(
            &mut opened.file,
            max_bytes,
            "待清理附件",
            cancel,
            deadline,
        )?;
        if hashed_bytes != opened.bytes {
            return Err(EngineError::invalid_input(
                "附件在发送前校验期间发生并发修改，已取消自动清理登记",
            ));
        }
        let post_identity = extract_handle_identity(&opened.file)?;
        if post_identity != identity {
            return Err(EngineError::invalid_input(
                "附件在发送前校验期间发生并发修改，已取消自动清理登记",
            ));
        }
        files.push(CleanupFileSpec {
            canonical_path: opened.canonical_path.to_string_lossy().into_owned(),
            file_name: opened.file_name,
            bytes: hashed_bytes,
            sha256,
            identity,
        });
    }

    Ok(AttachmentCleanupSpec {
        enabled: true,
        group_id,
        group_message_ids,
        files,
    })
}

fn verify_ancestors_no_reparse_local(path: &Path) -> bool {
    let mut prefix = PathBuf::new();
    for comp in path.components() {
        prefix.push(comp.as_os_str());
        if matches!(
            comp,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        ) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&prefix) else {
            return false;
        };
        if is_reparse_or_symlink_meta(&meta) {
            return false;
        }
    }
    true
}

fn path_in_blocked_roots(resolved: &Path, blocked_roots: &[PathBuf]) -> bool {
    let resolved_key = normalize_path_key(resolved);
    for blocked in blocked_roots {
        let b_key = normalize_path_key(blocked);
        if resolved_key == b_key
            || resolved_key.starts_with(&format!("{b_key}\\"))
            || resolved_key.starts_with(&format!("{b_key}/"))
        {
            return true;
        }
        if let Ok(canon_b) = fs::canonicalize(blocked) {
            let cb_key = normalize_path_key(&canon_b);
            if resolved_key == cb_key
                || resolved_key.starts_with(&format!("{cb_key}\\"))
                || resolved_key.starts_with(&format!("{cb_key}/"))
            {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
fn set_handle_delete_disposition(file: &File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct FileDispositionInfo {
        delete_file: u8,
    }

    const FILE_DISPOSITION_INFO_CLASS: i32 = 4;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetFileInformationByHandle(
            handle: *mut std::ffi::c_void,
            info_class: i32,
            info: *const std::ffi::c_void,
            bytes: u32,
        ) -> i32;
    }

    let info = FileDispositionInfo { delete_file: 1 };
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FILE_DISPOSITION_INFO_CLASS,
            (&info as *const FileDispositionInfo).cast(),
            std::mem::size_of::<FileDispositionInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Pin candidate attachment paths in memory on a blocking thread before pre-staging validation
/// until `stage_single_message` finishes committing to SQLite. Coordinates with any concurrent
/// per-path exclusive cleanup reservation so senders wait briefly for the cleaner to yield and
/// never hit Windows `ERROR_SHARING_VIOLATION`.
pub(crate) async fn pin_staging_attachments_async_with_budget(
    engine: &Arc<CoreEngine>,
    raw_refs: &[String],
    cancel: Option<&tokio_util::sync::CancellationToken>,
    deadline: Option<Instant>,
) -> Result<AttachmentStagingPinGuard, EngineError> {
    if cancel.is_some_and(tokio_util::sync::CancellationToken::is_cancelled) {
        return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
    }
    if deadline.is_some_and(|dl| Instant::now() >= dl) {
        return Err(EngineError::new(
            "attachment_validation_timeout",
            "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
        ));
    }
    if raw_refs.is_empty() {
        return Ok(engine.pin_staging_attachment_keys(Vec::new()));
    }
    let refs_owned = raw_refs.to_vec();
    let mut keys_handle = tokio::task::spawn_blocking(move || {
        let mut set: HashSet<String> = HashSet::new();
        for raw in refs_owned {
            let expanded = expand_local_path_shortcuts(&raw);
            let p = PathBuf::from(&expanded);
            set.insert(normalize_path_key(&p));
            if !is_remote_or_network_drive(&p) {
                if let Ok(canon) = fs::canonicalize(&p) {
                    set.insert(normalize_path_key(&canon));
                }
            }
        }
        set.into_iter().collect::<Vec<String>>()
    });
    let keys = match (cancel, deadline) {
        (Some(tok), Some(dl)) => {
            let rem = dl.saturating_duration_since(Instant::now());
            tokio::select! {
                biased;
                _ = tok.cancelled() => {
                    return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
                }
                _ = tokio::time::sleep(rem) => {
                    return Err(EngineError::new(
                        "attachment_validation_timeout",
                        "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
                    ));
                }
                res = &mut keys_handle => res.unwrap_or_default(),
            }
        }
        (Some(tok), None) => {
            tokio::select! {
                biased;
                _ = tok.cancelled() => {
                    return Err(EngineError::new("request_cancelled", "发送请求已取消，未入队"));
                }
                res = &mut keys_handle => res.unwrap_or_default(),
            }
        }
        (None, Some(dl)) => {
            let rem = dl.saturating_duration_since(Instant::now());
            tokio::select! {
                biased;
                _ = tokio::time::sleep(rem) => {
                    return Err(EngineError::new(
                        "attachment_validation_timeout",
                        "等待同路径附件释放超过单次请求时间预算，已中止且未入队",
                    ));
                }
                res = &mut keys_handle => res.unwrap_or_default(),
            }
        }
        (None, None) => keys_handle.await.unwrap_or_default(),
    };
    engine
        .pin_staging_attachment_keys_and_wait_with_budget(keys, cancel, deadline)
        .await
}

/// Fast metadata-only verification on an already opened no-follow handle (zero content scan).
fn verify_open_handle_metadata(
    file: &File,
    spec: &CleanupFileSpec,
    target: &Path,
    blocked_roots: &[PathBuf],
) -> Result<(), &'static str> {
    let Ok(meta) = file.metadata() else {
        return Err("failed");
    };
    if is_reparse_or_symlink_meta(&meta) || !meta.is_file() {
        return Err("skipped_unsafe");
    }
    if require_single_hard_link(file).is_err() {
        return Err("skipped_unsafe");
    }

    match final_path_from_handle(file) {
        Ok(fp) => {
            if is_remote_or_network_drive(&fp)
                || is_sensitive_path(&fp)
                || path_in_blocked_roots(&fp, blocked_roots)
            {
                return Err("skipped_unsafe");
            }
            if normalize_path_key(&fp) != normalize_path_key(target) {
                return Err("skipped_modified");
            }
        }
        Err(_) => {
            #[cfg(windows)]
            return Err("skipped_unsafe");
        }
    }

    let Ok(cur_identity) = extract_handle_identity(file) else {
        return Err("skipped_unsafe");
    };
    if cur_identity != spec.identity || meta.len() != spec.bytes {
        return Err("skipped_modified");
    }
    Ok(())
}

/// Phase 1 (off-lock): Open the SINGLE final exclusive delete-capable no-follow handle
/// (`GENERIC_READ | DELETE` + `share_mode(0)` on Windows), verify path safety, single hard link,
/// OS final path, handle identity, and full SHA-256 content match on THAT SAME handle, and keep
/// it open through Phase 2 active-peer re-verification and atomic delete disposition.
///
/// Because `share_mode(0)` blocks all external writers/renamers for the entire lifetime of this
/// single handle, no in-place same-length + restored-mtime overwrite can occur between SHA-256
/// verification and deletion. Concurrent in-process senders are serialized via the engine's
/// per-path reservation/pin protocol so they never collide with `ERROR_SHARING_VIOLATION`.
fn open_and_verify_exclusive_delete_handle(
    spec: &CleanupFileSpec,
    state_dir: &Path,
) -> Result<File, &'static str> {
    let target = PathBuf::from(&spec.canonical_path);
    let blocked_roots = core_private_blocked_roots(state_dir);

    if !target.is_absolute()
        || is_remote_or_network_drive(&target)
        || is_sensitive_path(&target)
        || path_in_blocked_roots(&target, &blocked_roots)
    {
        return Err("skipped_unsafe");
    }

    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if is_reparse_or_symlink_meta(&meta) || !meta.file_type().is_file() {
                return Err("skipped_unsafe");
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err("already_gone"),
        Err(_) => return Err("failed"),
    }

    if !verify_ancestors_no_reparse_local(&target) {
        return Err("skipped_unsafe");
    }

    let mut opts = OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const GENERIC_READ: u32 = 0x8000_0000;
        const DELETE: u32 = 0x0001_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        // Exclusive open (`share_mode(0)`) succeeds ONLY if zero other readers/writers hold the
        // file; any active external handle yields `skipped_in_use` safely without disrupting it.
        opts.access_mode(GENERIC_READ | DELETE)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(windows))]
    {
        opts.read(true);
    }

    let mut file = match opts.open(&target) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err("already_gone"),
        Err(err) => {
            #[cfg(windows)]
            {
                if matches!(err.raw_os_error(), Some(32 | 33)) {
                    return Err("skipped_in_use");
                }
            }
            if err.kind() == std::io::ErrorKind::PermissionDenied {
                return Err("skipped_in_use");
            }
            return Err("failed");
        }
    };

    verify_open_handle_metadata(&file, spec, &target, &blocked_roots)?;

    let Ok((hashed_bytes, cur_sha)) = hash_open_file(&mut file, spec.bytes.saturating_add(1))
    else {
        return Err("skipped_modified");
    };
    if hashed_bytes != spec.bytes || cur_sha != spec.sha256 {
        return Err("skipped_modified");
    }

    Ok(file)
}

/// Commit deletion on an already-verified exclusive handle and close it immediately BEFORE
/// returning so NTFS unlinks the directory entry while the caller still holds `CoreStore`.
fn commit_delete_on_verified_handle(file: File, canonical_path: &str) -> &'static str {
    #[cfg(windows)]
    {
        let _ = canonical_path;
        let res = set_handle_delete_disposition(&file);
        drop(file);
        match res {
            Ok(()) => "deleted",
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => "skipped_in_use",
            Err(_) => "failed",
        }
    }
    #[cfg(not(windows))]
    {
        drop(file);
        match fs::remove_file(Path::new(canonical_path)) {
            Ok(()) => "deleted",
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => "already_gone",
            Err(_) => "failed",
        }
    }
}

/// Determine whether an `unknown` delivery should still block attachment cleanup.
/// - If `envelope.expires_at` is an RFC3339 timestamp: live iff `expires_at > now_utc`.
/// - If `expires_at` is `null`/absent: live iff `delivery.created_at` is within 48h (aligned with
///   CatLink/Codex unknown reconcilers), preventing ancient zombie `unknown` rows from permanently
///   blocking cleanup of reused filenames.
fn is_unknown_delivery_still_live(
    delivery: &Value,
    msg: Option<&Value>,
    now_utc: DateTime<Utc>,
) -> bool {
    if let Some(exp_str) = msg
        .and_then(|m| m.pointer("/envelope/expires_at"))
        .and_then(Value::as_str)
    {
        if let Ok(dt) = DateTime::parse_from_rfc3339(exp_str) {
            return dt.to_utc() > now_utc;
        }
    }
    let Some(created_str) = delivery.get("created_at").and_then(Value::as_str) else {
        return true;
    };
    let Ok(created_dt) = DateTime::parse_from_rfc3339(created_str) else {
        return true;
    };
    now_utc.signed_duration_since(created_dt.to_utc())
        <= Duration::hours(UNKNOWN_ACTIVE_WINDOW_HOURS)
}

/// Snapshot of active (`prepared` / `dispatching` / live `unknown`) attachment-bearing peer
/// message IDs and their referenced paths. `uncertain == true` on any store read error, missing
/// message record, or live-row cap overflow so callers fail-closed.
struct ActivePeerScan {
    peer_message_ids: HashSet<String>,
    referenced_keys: HashSet<String>,
    uncertain: bool,
}

fn scan_active_attachment_peers_locked(
    store: &CoreStore,
    exclude_message_ids: &HashSet<String>,
) -> Result<(Vec<(String, Value)>, bool), ()> {
    let now_utc = Utc::now();
    let mut peers: Vec<(String, Value)> = Vec::new();
    let mut after_did: Option<String> = None;
    let mut truncated = false;

    loop {
        let Ok(page) = store.list_active_attachment_deliveries_page(after_did.as_deref(), 128)
        else {
            return Err(());
        };
        if page.is_empty() {
            break;
        }
        let page_len = page.len();
        after_did = page
            .last()
            .and_then(|(d, _)| d.get("delivery_id").and_then(Value::as_str))
            .map(str::to_string);

        for (del, msg_opt) in page {
            let Some(mid) = del.get("message_id").and_then(Value::as_str) else {
                return Err(());
            };
            if exclude_message_ids.contains(mid) {
                continue;
            }
            if del.get("status").and_then(Value::as_str) == Some("unknown")
                && !is_unknown_delivery_still_live(&del, msg_opt.as_ref(), now_utc)
            {
                continue;
            }
            let Some(msg) = msg_opt else {
                return Err(());
            };
            if peers.len() >= MAX_ACTIVE_ATTACHMENT_SCAN {
                truncated = true;
                break;
            }
            peers.push((mid.to_string(), msg));
        }

        if truncated || page_len < 128 {
            break;
        }
    }
    Ok((peers, truncated))
}

fn collect_other_active_attachment_keys(
    engine: &CoreEngine,
    exclude_message_ids: &HashSet<String>,
) -> ActivePeerScan {
    let mut raw_paths: Vec<String> = Vec::new();
    let mut canon_keys: HashSet<String> = HashSet::new();
    let mut peer_ids: HashSet<String> = HashSet::new();

    {
        let store = engine.lock_store();
        let Ok((peers, truncated)) =
            scan_active_attachment_peers_locked(&store, exclude_message_ids)
        else {
            return ActivePeerScan {
                peer_message_ids: HashSet::new(),
                referenced_keys: HashSet::new(),
                uncertain: true,
            };
        };
        if truncated {
            return ActivePeerScan {
                peer_message_ids: peers.into_iter().map(|(id, _)| id).collect(),
                referenced_keys: HashSet::new(),
                uncertain: true,
            };
        }
        for (mid, msg) in peers {
            peer_ids.insert(mid);
            if let Some(files) = msg
                .pointer("/attachment_cleanup/files")
                .and_then(Value::as_array)
            {
                for f in files {
                    if let Some(cp) = f.get("canonical_path").and_then(Value::as_str) {
                        canon_keys.insert(normalize_path_key(Path::new(cp)));
                    }
                }
            }
            if let Some(refs) = msg
                .pointer("/envelope/attachment_refs")
                .and_then(Value::as_array)
            {
                for r in refs {
                    if let Some(s) = r.as_str() {
                        raw_paths.push(s.to_string());
                    }
                }
            }
        }
    }

    // Resolve local paths outside the store lock (skip UNC/network paths to avoid SMB stalls)
    for raw in raw_paths {
        let expanded = expand_local_path_shortcuts(&raw);
        let p = PathBuf::from(&expanded);
        canon_keys.insert(normalize_path_key(&p));
        if !is_remote_or_network_drive(&p) {
            if let Ok(c) = fs::canonicalize(&p) {
                canon_keys.insert(normalize_path_key(&c));
            }
        }
    }

    ActivePeerScan {
        peer_message_ids: peer_ids,
        referenced_keys: canon_keys,
        uncertain: false,
    }
}

/// Check under the already-held `CoreStore` mutex whether any NEW active attachment-bearing peer
/// message was staged since `baseline_peer_ids` (or whether scanning failed/truncated).
/// Does ZERO disk I/O while holding the lock.
fn has_new_active_attachment_peer_locked(
    store: &CoreStore,
    exclude_message_ids: &HashSet<String>,
    baseline_peer_ids: &HashSet<String>,
) -> bool {
    let Ok((peers, truncated)) = scan_active_attachment_peers_locked(store, exclude_message_ids)
    else {
        return true;
    };
    if truncated {
        return true;
    }
    peers
        .iter()
        .any(|(mid, _)| !baseline_peer_ids.contains(mid))
}

/// Single-handle race-free deletion coordinated with per-path reservations & staging pins:
/// 1) Reserve `fkey` atomically (rejecting if any sender currently pins this path).
/// 2) Off-lock: open the SINGLE final exclusive delete-capable handle (`share_mode(0)`) and verify
///    security, single hard link, identity, and full SHA-256 on THAT SAME handle.
/// 3) Keep THAT SAME handle open into `CoreStore` lock: verify zero newly staged active peers,
///    then atomically check `staging_pins == 0` under the per-path state lock and commit delete +
///    close handle BEFORE releasing `CoreStore` and the per-path reservation.
fn verify_and_delete_serialized(
    engine: &CoreEngine,
    spec: &CleanupFileSpec,
    group_set: &HashSet<String>,
    initial_scan: &ActivePeerScan,
) -> &'static str {
    verify_and_delete_serialized_with_hook(engine, spec, group_set, initial_scan, || {})
}

fn verify_and_delete_serialized_with_hook<F>(
    engine: &CoreEngine,
    spec: &CleanupFileSpec,
    group_set: &HashSet<String>,
    initial_scan: &ActivePeerScan,
    after_hash_before_commit: F,
) -> &'static str
where
    F: FnOnce(),
{
    let fkey = normalize_path_key(Path::new(&spec.canonical_path));
    if initial_scan.uncertain || initial_scan.referenced_keys.contains(&fkey) {
        return "skipped_referenced";
    }

    let _reservation = match engine.try_reserve_attachment_cleanup(&fkey) {
        Ok(guard) => guard,
        Err(status) => return status,
    };

    // Phase 1 (off-lock): open the SINGLE exclusive delete-capable handle & verify full SHA-256
    let mut file_opt = match open_and_verify_exclusive_delete_handle(spec, &engine.state_dir) {
        Ok(f) => Some(f),
        Err(status) => return status,
    };

    after_hash_before_commit();

    // Phase 2 (under `CoreStore` lock, keeping the SAME exclusive handle open):
    // First scan SQLite for any newly staged attachment-bearing peer; while STILL holding
    // `CoreStore`, atomically check `staging_pins == 0` under `attachment_path_state` and commit
    // deletion + close handle before releasing `CoreStore` (and before `_reservation` drops).
    let mut scan_ref_ids = initial_scan.peer_message_ids.clone();
    for attempt in 0..2 {
        let new_att_peer = {
            let store = engine.lock_store();
            if has_new_active_attachment_peer_locked(&store, group_set, &scan_ref_ids) {
                true
            } else {
                let status = engine.commit_reserved_cleanup_if_unpinned(&fkey, || {
                    if let Some(file) = file_opt.take() {
                        commit_delete_on_verified_handle(file, &spec.canonical_path)
                    } else {
                        "failed"
                    }
                });
                drop(store);
                drop(file_opt);
                return status;
            }
        };

        if new_att_peer && attempt == 0 {
            let fresh = collect_other_active_attachment_keys(engine, group_set);
            if fresh.uncertain
                || fresh.referenced_keys.contains(&fkey)
                || engine.is_attachment_path_pinned(&fkey)
            {
                drop(file_opt);
                return "skipped_referenced";
            }
            scan_ref_ids = fresh.peer_message_ids;
            continue;
        }
        break;
    }

    drop(file_opt);
    "skipped_referenced"
}

/// Startup crash-recovery helper: cursor-scan `accepted` messages with pending `attachment_cleanup`
/// in bounded batches of up to `max_pages * 128` rows so incomplete earlier batch groups never
/// starve later ready groups and SQLite avoids unbounded startup lock pressure.
/// Returns `(candidates_scanned, next_after_rowid)` where `Some(r)` indicates additional rows may
/// remain past this budget and the caller should resume from `r`.
/// Must be called on a blocking thread with NO `CoreStore` lock held.
pub fn reconcile_pending_accepted_cleanups_batch_blocking(
    engine: &CoreEngine,
    mut after_rowid: i64,
    max_pages: usize,
) -> (usize, Option<i64>) {
    let page_limit = max_pages.max(1);
    let mut total_candidates = 0usize;
    let mut has_more = false;
    for page_idx in 0..page_limit {
        if engine.shutdown.is_cancelled() {
            return (total_candidates, None);
        }
        let page = {
            let store = engine.lock_store();
            store
                .list_pending_accepted_cleanup_message_ids_after(after_rowid, 128)
                .unwrap_or_default()
        };
        if page.is_empty() {
            has_more = false;
            break;
        }
        let page_len = page.len();
        if let Some((last_rowid, _)) = page.last() {
            after_rowid = *last_rowid;
        }
        let mids: Vec<String> = page.into_iter().map(|(_, mid)| mid).collect();
        total_candidates += mids.len();
        cleanup_accepted_messages_blocking(engine, &mids);
        if page_len < 128 {
            has_more = false;
            break;
        }
        if page_idx + 1 == page_limit {
            has_more = true;
        }
    }
    (total_candidates, has_more.then_some(after_rowid))
}

/// Drain all pending post-accepted attachment cleanups across cursor pages until exhausted (or
/// engine shutdown), preserving bounded 16x128 chunks per iteration.
/// Must be called on a blocking thread with NO `CoreStore` lock held.
pub fn reconcile_pending_accepted_cleanups_blocking(engine: &CoreEngine) -> usize {
    let mut cursor = 0i64;
    let mut total = 0usize;
    loop {
        let (scanned, next_cursor) =
            reconcile_pending_accepted_cleanups_batch_blocking(engine, cursor, 16);
        total += scanned;
        match next_cursor {
            Some(next) if next > cursor => cursor = next,
            _ => break,
        }
    }
    total
}

/// Evaluate and execute post-accepted attachment cleanup for one or more newly `accepted`
/// `message_id`s. Must be called on a blocking thread with NO `CoreStore` lock held.
pub fn cleanup_accepted_messages_blocking(engine: &CoreEngine, accepted_message_ids: &[String]) {
    if accepted_message_ids.is_empty() {
        return;
    }

    // 1) Fast read-only probe under store lock: collect candidate specs whose entire group is accepted
    //    or has any recalled member (tuple: `(spec, any_recalled, group_mismatch)`).
    let mut candidate_specs: Vec<(AttachmentCleanupSpec, bool, bool)> = Vec::new();
    let mut seen_groups: HashSet<String> = HashSet::new();

    {
        let store = engine.lock_store();
        for mid in accepted_message_ids {
            let Ok(Some(msg)) = store.get_message(mid) else {
                continue;
            };
            if msg
                .pointer("/attachment_cleanup_result/status")
                .and_then(Value::as_str)
                == Some("completed")
            {
                continue;
            }
            let Some(raw_spec) = msg.get("attachment_cleanup") else {
                continue;
            };
            let Ok(spec) = serde_json::from_value::<AttachmentCleanupSpec>(raw_spec.clone()) else {
                continue;
            };
            if !spec.enabled || spec.files.is_empty() || spec.group_message_ids.is_empty() {
                continue;
            }
            if !seen_groups.insert(spec.group_id.clone()) {
                continue;
            }

            // Require EVERY message in the send group to have reached `accepted` AND carry the
            // exact same `group_id`, `group_message_ids`, and file fingerprint snapshot so mixed-
            // version retries can NEVER delete a newer file version that an earlier member never saw.
            // If any member was explicitly recalled (`failed_before_send` / `message_recalled`),
            // retain the shared files and converge the group cleanup record immediately.
            // P2-4: Scan ALL group members without early-break on non-accepted so a later
            // `message_recalled` member is ALWAYS detected even when an earlier member is still
            // `prepared`, and keep `any_recalled` semantically distinct from `group_mismatch`!
            let mut all_accepted = true;
            let mut any_recalled = false;
            let mut group_mismatch = false;
            for gmid in &spec.group_message_ids {
                let del_opt = store.get_delivery_for_message(gmid).ok().flatten();
                let st = del_opt
                    .as_ref()
                    .and_then(|d| d.get("status").and_then(Value::as_str));
                if st == Some("failed_before_send")
                    && del_opt
                        .as_ref()
                        .and_then(|d| d.pointer("/error/code").and_then(Value::as_str))
                        == Some("message_recalled")
                {
                    any_recalled = true;
                    all_accepted = false;
                    continue;
                }
                if st != Some("accepted") {
                    all_accepted = false;
                    continue;
                }
                let member_spec = store
                    .get_message(gmid)
                    .ok()
                    .flatten()
                    .and_then(|m| m.get("attachment_cleanup").cloned())
                    .and_then(|v| serde_json::from_value::<AttachmentCleanupSpec>(v).ok());
                if member_spec.as_ref() != Some(&spec) {
                    group_mismatch = true;
                }
            }
            if any_recalled {
                candidate_specs.push((spec, true, false));
            } else if all_accepted {
                candidate_specs.push((spec, false, group_mismatch));
            }
        }
    }

    for (spec, any_recalled, group_mismatch) in candidate_specs {
        let Some(_group_guard) = try_acquire_group_guard(&spec.group_id) else {
            continue;
        };

        // Re-check completion across EVERY group message under lock after acquiring in-flight guard.
        // If a prior crash left some members completed and others missing, propagate the existing
        // completed result atomically instead of re-running deletion.
        let (all_done, existing_completed_result) = {
            let store = engine.lock_store();
            let mut done_count = 0usize;
            let mut found_result: Option<Value> = None;
            for gmid in &spec.group_message_ids {
                if let Ok(Some(m)) = store.get_message(gmid) {
                    if let Some(res) = m.get("attachment_cleanup_result") {
                        if res.get("status").and_then(Value::as_str) == Some("completed") {
                            done_count += 1;
                            if found_result.is_none() {
                                found_result = Some(res.clone());
                            }
                        }
                    }
                }
            }
            (done_count == spec.group_message_ids.len(), found_result)
        };
        if all_done {
            continue;
        }
        if let Some(prev_result) = existing_completed_result {
            let updated_mids = {
                let mut store = engine.lock_store();
                store
                    .update_messages_attachment_cleanup_result(
                        &spec.group_message_ids,
                        &prev_result,
                    )
                    .unwrap_or_default()
            };
            for gmid in updated_mids {
                engine.notify_message_event(&gmid);
            }
            continue;
        }

        if any_recalled || group_mismatch {
            let file_status = if any_recalled {
                "skipped_member_recalled"
            } else {
                "skipped_group_mismatch"
            };
            let file_results: Vec<Value> = spec
                .files
                .iter()
                .map(|fspec| {
                    json!({
                        "file_name": fspec.file_name,
                        "status": file_status,
                    })
                })
                .collect();
            let mut result_record = json!({
                "status": "completed",
                "group_id": spec.group_id,
                "cleaned_at": now_iso(),
                "deleted_count": 0,
                "already_gone_count": 0,
                "skipped_count": spec.files.len(),
                "failed_count": 0,
                "files": file_results,
            });
            if any_recalled {
                result_record["decision"] = json!("retain");
                result_record["reason"] = json!("member_recalled");
            }
            let updated_mids = {
                let mut store = engine.lock_store();
                store
                    .update_messages_attachment_cleanup_result(
                        &spec.group_message_ids,
                        &result_record,
                    )
                    .unwrap_or_default()
            };
            for gmid in updated_mids {
                engine.notify_message_event(&gmid);
            }
            continue;
        }

        let group_set: HashSet<String> = spec.group_message_ids.iter().cloned().collect();
        let initial_scan = collect_other_active_attachment_keys(engine, &group_set);

        let mut file_results: Vec<Value> = Vec::with_capacity(spec.files.len());
        let mut deleted_count = 0usize;
        let mut already_gone_count = 0usize;
        let mut skipped_count = 0usize;
        let mut failed_count = 0usize;

        for fspec in &spec.files {
            let outcome = verify_and_delete_serialized(engine, fspec, &group_set, &initial_scan);
            match outcome {
                "deleted" => deleted_count += 1,
                "already_gone" => already_gone_count += 1,
                "failed" => failed_count += 1,
                _ => skipped_count += 1,
            }
            file_results.push(json!({
                "file_name": fspec.file_name,
                "status": outcome,
            }));
        }

        let result_record = json!({
            "status": "completed",
            "group_id": spec.group_id,
            "cleaned_at": now_iso(),
            "deleted_count": deleted_count,
            "already_gone_count": already_gone_count,
            "skipped_count": skipped_count,
            "failed_count": failed_count,
            "files": file_results,
        });

        let updated_mids = {
            let mut store = engine.lock_store();
            store
                .update_messages_attachment_cleanup_result(&spec.group_message_ids, &result_record)
                .unwrap_or_default()
        };
        for gmid in updated_mids {
            engine.notify_message_event(&gmid);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::serve::config::ServiceConfig;
    use std::sync::Barrier;

    fn test_engine(state_dir: PathBuf) -> Arc<CoreEngine> {
        let cfg: ServiceConfig = serde_json::from_value(json!({
            "local_machine_id": "development",
            "adapters": [],
            "principals": [],
            "targets": []
        }))
        .unwrap();
        let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
        CoreEngine::build(store, cfg, state_dir, None).unwrap()
    }

    #[test]
    fn single_exclusive_handle_blocks_in_place_mtime_preserved_tamper_and_yields_to_late_pin() {
        let root =
            std::env::temp_dir().join(format!("comm-core-cleanup-unit-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let engine = test_engine(state_dir.clone());

        // 1) Concurrent pin registered AFTER SHA-256 hash completes and BEFORE Phase 2 commit
        //    MUST abort deletion atomically (`skipped_referenced`) and preserve the file.
        let pin_file = root.join("late-pin-race.bin");
        fs::write(&pin_file, b"original-late-pin-bytes").unwrap();
        let spec_pin = capture_cleanup_spec(
            &[pin_file.to_str().unwrap().to_string()],
            &[],
            &state_dir,
            1024 * 1024,
            "grp-pin".to_string(),
            vec!["m-pin".to_string()],
        )
        .unwrap();
        let fspec_pin = &spec_pin.files[0];
        let fkey_pin = normalize_path_key(Path::new(&fspec_pin.canonical_path));
        let empty_scan = ActivePeerScan {
            peer_message_ids: HashSet::new(),
            referenced_keys: HashSet::new(),
            uncertain: false,
        };
        let group_set: HashSet<String> = ["m-pin".to_string()].into_iter().collect();

        let barrier_enter = Arc::new(Barrier::new(2));
        let barrier_pinned = Arc::new(Barrier::new(2));
        let eng_bg = Arc::clone(&engine);
        let fkey_bg = fkey_pin.clone();
        let b1 = Arc::clone(&barrier_enter);
        let b2 = Arc::clone(&barrier_pinned);
        let pinner = std::thread::spawn(move || {
            b1.wait();
            let _guard = eng_bg.pin_staging_attachment_keys(vec![fkey_bg]);
            b2.wait();
            std::thread::sleep(std::time::Duration::from_millis(80));
        });

        let status_pin = verify_and_delete_serialized_with_hook(
            &engine,
            fspec_pin,
            &group_set,
            &empty_scan,
            || {
                barrier_enter.wait();
                barrier_pinned.wait();
            },
        );
        pinner.join().unwrap();
        assert_eq!(status_pin, "skipped_referenced");
        assert!(pin_file.exists(), "late concurrent pin must preserve file");

        // 2) While the single exclusive handle is held between SHA-256 and commit, an in-place
        //    same-length + restored-mtime overwrite on Windows MUST be rejected by OS share_mode(0).
        #[cfg(windows)]
        {
            let tamper_file = root.join("in-flight-tamper.bin");
            fs::write(&tamper_file, b"aaaa-original-16").unwrap();
            let orig_mtime = fs::metadata(&tamper_file).unwrap().modified().unwrap();
            let spec_t = capture_cleanup_spec(
                &[tamper_file.to_str().unwrap().to_string()],
                &[],
                &state_dir,
                1024 * 1024,
                "grp-t".to_string(),
                vec!["m-t".to_string()],
            )
            .unwrap();
            let fspec_t = &spec_t.files[0];
            let gset_t: HashSet<String> = ["m-t".to_string()].into_iter().collect();
            let mut overwrite_blocked = false;
            let status_t = verify_and_delete_serialized_with_hook(
                &engine,
                fspec_t,
                &gset_t,
                &empty_scan,
                || {
                    let open_res = fs::OpenOptions::new().write(true).open(&tamper_file);
                    overwrite_blocked = open_res.is_err();
                    if let Ok(mut f) = open_res {
                        use std::io::Write;
                        let _ = f.write_all(b"bbbb-tampered-16");
                        let _ = f.set_modified(orig_mtime);
                    }
                },
            );
            assert!(
                overwrite_blocked,
                "exclusive delete handle must reject concurrent in-place tamper"
            );
            assert_eq!(status_t, "deleted");
            assert!(!tamper_file.exists());
        }

        let _ = fs::remove_dir_all(&root);
    }
}
