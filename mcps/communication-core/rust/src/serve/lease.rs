//! Native runtime lease & endpoint lock management (`src/runtime-lease.mjs` parity).
//! Acquires `<state_dir>.runtime-lock`, `<endpoint_file>.runtime-lock`, and publishes
//! `<endpoint_file>` with exact v1 JSON records compatible with `launch-core.mjs` & `comm-core launch`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::launch::{native_tcp_state, TcpPortState};
use crate::win32_discover::{normalize_win_path, ProcessInspectEntry};

#[cfg(windows)]
use crate::win32_discover::win32;

const MAX_RECORD_BYTES: u64 = 65_536;
const PID_REUSE_GRACE_MS: i64 = 5_000;
const ATOMIC_RENAME_RETRIES: usize = 5;
const ATOMIC_RENAME_RETRY_DELAY: Duration = Duration::from_millis(25);

#[derive(Debug, Error)]
pub enum LeaseError {
    #[error("runtime_locked: {0}")]
    Locked(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeaseRecord {
    pub version: u32,
    pub state: String,
    pub owner_id: String,
    pub pid: u32,
    pub config_path: String,
    pub state_dir: String,
    pub endpoint_file: String,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<String>,
}

fn clean_canon(path: &Path) -> Result<String, LeaseError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| LeaseError::Locked(e.to_string()))?
            .join(path)
    };
    let resolved = match fs::canonicalize(&abs) {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let parent = abs
                .parent()
                .ok_or_else(|| LeaseError::Locked("no parent".to_string()))?;
            let name = abs
                .file_name()
                .ok_or_else(|| LeaseError::Locked("no file_name".to_string()))?;
            fs::canonicalize(parent)
                .map_err(|e| LeaseError::Locked(e.to_string()))?
                .join(name)
        }
        Err(err) => return Err(LeaseError::Locked(err.to_string())),
    };
    let s = resolved.to_string_lossy().to_string();
    Ok(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

fn path_exists_no_follow(path: &Path) -> Result<bool, LeaseError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(LeaseError::Locked(err.to_string())),
    }
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn read_record(path: &Path) -> Result<Option<(String, LeaseRecord)>, LeaseError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(LeaseError::Locked(err.to_string())),
    };
    if !meta.file_type().is_file() || meta.len() > MAX_RECORD_BYTES {
        return Err(LeaseError::Locked("invalid record shape".to_string()));
    }
    let text = fs::read_to_string(path).map_err(|e| LeaseError::Locked(e.to_string()))?;
    if text.len() as u64 > MAX_RECORD_BYTES {
        return Err(LeaseError::Locked("record exceeds max size".to_string()));
    }
    let rec: LeaseRecord =
        serde_json::from_str(&text).map_err(|e| LeaseError::Locked(e.to_string()))?;
    Ok(Some((text, rec)))
}

fn write_exclusive(path: &Path, text: &str) -> Result<(), LeaseError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| LeaseError::Locked(e.to_string()))?;
    }
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| LeaseError::Locked(e.to_string()))?;
    f.write_all(text.as_bytes())
        .map_err(|e| LeaseError::Locked(e.to_string()))?;
    let _ = f.sync_all();
    Ok(())
}

/// Strictly atomic file write via sibling temp file + rename.
/// Never falls back to non-atomic truncating `fs::write(path, ...)`.
/// Retries `rename` up to 5 times (25ms interval) to tolerate transient Windows antivirus/reader locks.
fn write_atomic(path: &Path, text: &str) -> Result<(), LeaseError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| LeaseError::Locked(e.to_string()))?;
    }
    let tmp = path.with_file_name(format!(
        "{}.tmp.{}.{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| LeaseError::Locked(format!("create temp file failed: {e}")))?;
        if let Err(e) = f.write_all(text.as_bytes()).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp);
            return Err(LeaseError::Locked(format!("write temp file failed: {e}")));
        }
    }

    let mut last_err = None;
    for attempt in 0..=ATOMIC_RENAME_RETRIES {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < ATOMIC_RENAME_RETRIES {
                    std::thread::sleep(ATOMIC_RENAME_RETRY_DELAY);
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(LeaseError::Locked(format!(
        "atomic rename failed after {} retries: {}",
        ATOMIC_RENAME_RETRIES,
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    )))
}

fn remove_file_with_retry(path: &Path) -> Result<(), LeaseError> {
    let mut last_err = None;
    for attempt in 0..=ATOMIC_RENAME_RETRIES {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < ATOMIC_RENAME_RETRIES {
                    std::thread::sleep(ATOMIC_RENAME_RETRY_DELAY);
                }
            }
        }
    }
    Err(LeaseError::Locked(format!(
        "remove file failed after {} retries: {}",
        ATOMIC_RENAME_RETRIES,
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    )))
}

struct RecoveringDirGuard {
    dir: PathBuf,
    marker: PathBuf,
    owner_id: String,
}

impl RecoveringDirGuard {
    fn acquire(dir: PathBuf, owner_id: String, serialized_owner: &str) -> Result<Self, LeaseError> {
        if let Some(parent) = dir.parent() {
            fs::create_dir_all(parent).map_err(|e| LeaseError::Locked(e.to_string()))?;
        }
        // Atomic exclusive directory creation: fails immediately if another instance holds recovery lock.
        fs::create_dir(&dir).map_err(|e| {
            LeaseError::Locked(format!(
                "recovery mutex dir {:?} already exists or unavailable: {e}",
                dir
            ))
        })?;
        let marker = dir.join("owner.json");
        if let Err(err) = write_exclusive(&marker, serialized_owner) {
            let _ = fs::remove_dir(&dir);
            return Err(err);
        }
        Ok(Self {
            dir,
            marker,
            owner_id,
        })
    }
}

impl Drop for RecoveringDirGuard {
    fn drop(&mut self) {
        let owns_marker = read_record(&self.marker)
            .ok()
            .flatten()
            .is_some_and(|(_, r)| r.owner_id == self.owner_id);
        if owns_marker {
            let _ = fs::remove_file(&self.marker);
            let _ = fs::remove_dir(&self.dir);
        }
    }
}

fn record_port(url_str: &str) -> Result<u16, LeaseError> {
    let parsed = url::Url::parse(url_str)
        .map_err(|_| LeaseError::Locked("invalid endpoint url".to_string()))?;
    let host = parsed.host_str().unwrap_or("");
    let host_ok = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
    if parsed.scheme() != "http"
        || !host_ok
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/mcp"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(LeaseError::Locked("endpoint url out of scope".to_string()));
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| LeaseError::Locked("missing endpoint port".to_string()))?;
    if port == 0 {
        return Err(LeaseError::Locked("invalid endpoint port 0".to_string()));
    }
    Ok(port)
}

fn verify_port_closed_with<P, L>(
    port: u16,
    mut port_probe: P,
    mut os_listeners_empty: L,
) -> Result<(), LeaseError>
where
    P: FnMut(u16, &str) -> TcpPortState,
    L: FnMut(u16) -> Option<bool>,
{
    // Authoritative OS TCP listener table fast path (covers both IPv4 & IPv6 on Windows via
    // double-sampled GetExtendedTcpTable in ~45ms, avoiding ~2s per-family loopback SYN
    // retransmit stalls on closed ports). Falls back to active dual-stack probe when unavailable.
    match os_listeners_empty(port) {
        Some(true) => return Ok(()),
        Some(false) => {
            return Err(LeaseError::Locked(format!(
                "previous port {port} still has active OS listener"
            )));
        }
        None => {}
    }

    if port_probe(port, "127.0.0.1") != TcpPortState::Closed {
        return Err(LeaseError::Locked(format!(
            "previous port {port} still listening or unknown on 127.0.0.1"
        )));
    }
    match port_probe(port, "::1") {
        TcpPortState::Closed => Ok(()),
        TcpPortState::Listening => Err(LeaseError::Locked(format!(
            "previous port {port} still listening on ::1"
        ))),
        TcpPortState::Unknown => Err(LeaseError::Locked(format!(
            "previous port {port} ipv6 state unknown without confirmed empty OS listeners"
        ))),
    }
}

#[allow(dead_code)]
fn command_mentions_scope(
    command: &str,
    config_norm: &str,
    state_norm: &str,
    endpoint_norm: &str,
) -> bool {
    let cmd = command.replace('/', "\\").to_ascii_lowercase();
    let contains_norm = |norm: &str| !norm.is_empty() && cmd.contains(norm);
    cmd.contains("live-service")
        || cmd.contains("comm-core")
        || contains_norm(state_norm)
        || contains_norm(config_norm)
        || contains_norm(endpoint_norm)
}

#[allow(dead_code)]
fn is_core_runtime_exe(exe_norm: &str) -> bool {
    let base = exe_norm.rsplit('\\').next().unwrap_or("");
    matches!(base, "node.exe" | "node" | "comm-core.exe" | "comm-core")
}

/// Fail-closed PID reuse check for Windows:
/// Returns `true` ONLY when there is explicit proof the old PID has been reused by an unrelated process
/// (cross-reboot proof, or same-boot `created_ms > started_at + 5s` combined with proven different user
/// or proven non-empty unrelated command + different non-runtime executable).
/// If `command` is `None` or reuse proof is incomplete, returns `false` (treat as active -> reject).
#[allow(dead_code)]
fn is_windows_pid_proven_reused(
    rec: &LeaseRecord,
    config_norm: &str,
    state_norm: &str,
    endpoint_norm: &str,
    current_user_sid: Option<&str>,
    current_exe_norm: Option<&str>,
    boot_time_ms: i64,
    proc_info: &ProcessInspectEntry,
) -> bool {
    if proc_info.pid != rec.pid {
        return false;
    }
    let Some(started_at_ms) = parse_iso_ms(&rec.started_at) else {
        return false;
    };
    if let Some(ref cmd) = proc_info.command {
        if !cmd.trim().is_empty()
            && command_mentions_scope(cmd, config_norm, state_norm, endpoint_norm)
        {
            return false;
        }
    }
    // Cross-reboot physical proof: OS booted > 5s after old record started_at
    if boot_time_ms > started_at_ms.saturating_add(PID_REUSE_GRACE_MS)
        && proc_info
            .created_ms
            .map_or(true, |c| c >= boot_time_ms.saturating_sub(PID_REUSE_GRACE_MS))
    {
        return true;
    }
    let Some(created_ms) = proc_info.created_ms else {
        return false;
    };
    if created_ms <= started_at_ms.saturating_add(PID_REUSE_GRACE_MS) {
        return false;
    }
    let different_owner = match (current_user_sid, proc_info.owner_sid.as_deref()) {
        (Some(cur), Some(owner)) => {
            !cur.trim().is_empty() && !owner.trim().is_empty() && owner != cur
        }
        _ => false,
    };
    let has_command = proc_info
        .command
        .as_deref()
        .is_some_and(|c| !c.trim().is_empty());
    if !has_command {
        // Without command line on same boot, require explicit different-owner proof and non-runtime exe
        let maybe_runtime_exe = proc_info
            .executable
            .as_deref()
            .map(normalize_win_path)
            .is_some_and(|exe| is_core_runtime_exe(&exe));
        return different_owner && !maybe_runtime_exe;
    }
    let different_exe = proc_info
        .executable
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(normalize_win_path)
        .is_some_and(|exe_norm| {
            !is_core_runtime_exe(&exe_norm)
                && current_exe_norm.map_or(true, |cur| exe_norm != cur)
        });
    different_owner || different_exe
}

#[cfg(windows)]
enum WindowsPidProbe {
    Absent,
    Alive(ProcessInspectEntry),
    AccessDenied,
    AliveUnknown,
}

#[cfg(windows)]
fn probe_windows_pid(pid: u32) -> WindowsPidProbe {
    if let Some(info) = win32::inspect_process_by_pid(pid) {
        return WindowsPidProbe::Alive(info);
    }
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    const WIN32_ERROR_ACCESS_DENIED: u32 = 5;
    const WIN32_ERROR_INVALID_PARAMETER: u32 = 87;

    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if let Some(handle) = win32::OwnedHandle::from_raw(raw) {
        drop(handle);
        return WindowsPidProbe::AliveUnknown;
    }
    let err = unsafe { GetLastError() };
    if err == WIN32_ERROR_INVALID_PARAMETER {
        WindowsPidProbe::Absent
    } else if err == WIN32_ERROR_ACCESS_DENIED {
        WindowsPidProbe::AccessDenied
    } else {
        WindowsPidProbe::AliveUnknown
    }
}

fn verify_previous_terminated(
    rec: &LeaseRecord,
    config_norm: &str,
    state_norm: &str,
    endpoint_norm: &str,
) -> Result<(), LeaseError> {
    if rec.version != 1
        || rec.pid == 0
        || rec.owner_id.trim().is_empty()
        || parse_iso_ms(&rec.started_at).is_none()
    {
        return Err(LeaseError::Locked("invalid previous record metadata".to_string()));
    }
    if normalize_win_path(&rec.config_path) != config_norm
        || normalize_win_path(&rec.state_dir) != state_norm
        || normalize_win_path(&rec.endpoint_file) != endpoint_norm
    {
        return Err(LeaseError::Locked("record identity mismatch".to_string()));
    }
    if rec.state == "closed" {
        if rec
            .closed_at
            .as_deref()
            .and_then(parse_iso_ms)
            .is_none()
        {
            return Err(LeaseError::Locked("closed record missing valid closed_at".to_string()));
        }
        return Ok(());
    }
    if !matches!(rec.state.as_str(), "starting" | "listening") {
        return Err(LeaseError::Locked(format!("unexpected record state {}", rec.state)));
    }
    if rec.state == "listening" && rec.url.is_none() {
        return Err(LeaseError::Locked("listening record missing url".to_string()));
    }

    #[cfg(windows)]
    {
        let boot_time_ms = win32::boot_time_unix_ms();
        let current_user_sid = win32::current_user_sid();
        let current_exe_norm = std::env::current_exe()
            .ok()
            .map(|p| normalize_win_path(&p.to_string_lossy()));
        match probe_windows_pid(rec.pid) {
            WindowsPidProbe::Absent => {}
            WindowsPidProbe::Alive(proc_info) => {
                if !is_windows_pid_proven_reused(
                    rec,
                    config_norm,
                    state_norm,
                    endpoint_norm,
                    current_user_sid.as_deref(),
                    current_exe_norm.as_deref(),
                    boot_time_ms,
                    &proc_info,
                ) {
                    return Err(LeaseError::Locked(format!(
                        "previous pid {} still alive or reuse unproven",
                        rec.pid
                    )));
                }
            }
            WindowsPidProbe::AccessDenied => {
                let rebooted_after = parse_iso_ms(&rec.started_at)
                    .is_some_and(|s| boot_time_ms > s.saturating_add(PID_REUSE_GRACE_MS));
                if !rebooted_after {
                    return Err(LeaseError::Locked(format!(
                        "previous pid {} alive (access denied, reuse unproven)",
                        rec.pid
                    )));
                }
            }
            WindowsPidProbe::AliveUnknown => {
                return Err(LeaseError::Locked(format!(
                    "previous pid {} presence ambiguous (fail-closed)",
                    rec.pid
                )));
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = endpoint_norm;
    }

    if let Some(ref url_str) = rec.url {
        let port = record_port(url_str)?;
        verify_port_closed_with(port, native_tcp_state, |p| {
            #[cfg(windows)]
            {
                let first = win32::try_list_tcp_listeners().ok()?;
                if first.iter().any(|l| l.port == p) {
                    return Some(false);
                }
                std::thread::sleep(Duration::from_millis(40));
                let second = win32::try_list_tcp_listeners().ok()?;
                Some(!second.iter().any(|l| l.port == p))
            }
            #[cfg(not(windows))]
            {
                let _ = p;
                None
            }
        })?;
    }
    Ok(())
}

pub struct ActiveRuntimeLease {
    state_lock_path: PathBuf,
    endpoint_lock_path: PathBuf,
    endpoint_file_path: PathBuf,
    state_dir_path: PathBuf,
    owner: LeaseRecord,
    prior_state_lock_text: Option<String>,
    prior_state_was_closed: bool,
    prior_endpoint_file_text: Option<String>,
    rollback_closed_endpoint_text: Option<String>,
    published: bool,
    released: bool,
}

impl ActiveRuntimeLease {
    pub fn acquire(
        config_path: &Path,
        state_dir: &Path,
        endpoint_file: &Path,
        recover_terminated: bool,
    ) -> Result<Self, LeaseError> {
        let cfg = clean_canon(config_path)?;
        let st = clean_canon(state_dir)?;
        let ep = clean_canon(endpoint_file)?;
        let cfg_norm = normalize_win_path(&cfg);
        let st_norm = normalize_win_path(&st);
        let ep_norm = normalize_win_path(&ep);
        let db_path = Path::new(&st).join("core.sqlite");
        let db_norm = normalize_win_path(&db_path.to_string_lossy());
        if ep_norm == cfg_norm || ep_norm == st_norm || ep_norm == db_norm {
            return Err(LeaseError::Locked("endpoint_file collides with config/state/database".to_string()));
        }

        let state_lock_path = PathBuf::from(format!("{st}.runtime-lock"));
        let endpoint_lock_path = PathBuf::from(format!("{ep}.runtime-lock"));
        let endpoint_file_path = PathBuf::from(&ep);
        let state_recovering_dir =
            PathBuf::from(format!("{}.recovering", state_lock_path.to_string_lossy()));
        let endpoint_recovering_dir =
            PathBuf::from(format!("{}.recovering", endpoint_lock_path.to_string_lossy()));

        if path_exists_no_follow(&endpoint_recovering_dir)? {
            return Err(LeaseError::Locked(
                "existing endpoint recovery marker".to_string(),
            ));
        }

        let owner = LeaseRecord {
            version: 1,
            state: "starting".to_string(),
            owner_id: Uuid::new_v4().to_string(),
            pid: std::process::id(),
            config_path: cfg,
            state_dir: st.clone(),
            endpoint_file: ep,
            started_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            url: None,
            closed_at: None,
        };
        let serialized =
            serde_json::to_string(&owner).map_err(|e| LeaseError::Locked(e.to_string()))?;

        // Acquire atomic `.recovering` mutex directory around validation, TOCTOU check, and claim.
        let _recovering_guard = RecoveringDirGuard::acquire(
            state_recovering_dir,
            owner.owner_id.clone(),
            &serialized,
        )?;

        // Fail-closed: refuse lockless startup when core.sqlite already exists without state_lock_path
        let db_exists = path_exists_no_follow(&db_path)?;
        let state_lock_exists = path_exists_no_follow(&state_lock_path)?;
        if db_exists && !state_lock_exists {
            return Err(LeaseError::Locked(
                "core.sqlite exists without state runtime-lock".to_string(),
            ));
        }

        // Pre-validate ALL three records BEFORE mutating any lock file on disk (no half-clobbered locks!)
        let prev_state = read_record(&state_lock_path)?;
        let prev_ep_lock = read_record(&endpoint_lock_path)?;
        let prev_ep_file = read_record(&endpoint_file_path)?;

        if let Some((_, ref ep_rec)) = prev_ep_file {
            if !matches!(ep_rec.state.as_str(), "listening" | "closed") {
                return Err(LeaseError::Locked(
                    "endpoint file has unexpected state".to_string(),
                ));
            }
        }

        let mut verified_keys: std::collections::HashSet<(u32, String, String, Option<String>)> =
            std::collections::HashSet::new();
        for rec_opt in [&prev_state, &prev_ep_lock, &prev_ep_file] {
            if let Some((_, prev)) = rec_opt {
                if prev.state != "closed" && !recover_terminated {
                    return Err(LeaseError::Locked(
                        "runtime lock or endpoint still active".to_string(),
                    ));
                }
                let key = (
                    prev.pid,
                    prev.owner_id.clone(),
                    prev.state.clone(),
                    prev.url.clone(),
                );
                if verified_keys.insert(key) {
                    verify_previous_terminated(prev, &cfg_norm, &st_norm, &ep_norm)?;
                } else if normalize_win_path(&prev.config_path) != cfg_norm
                    || normalize_win_path(&prev.state_dir) != st_norm
                    || normalize_win_path(&prev.endpoint_file) != ep_norm
                {
                    return Err(LeaseError::Locked("record identity mismatch".to_string()));
                }
            }
        }

        // TOCTOU protection: re-read all three records and verify exact byte equality before mutating anything
        let recheck_state = read_record(&state_lock_path)?.map(|(t, _)| t);
        let recheck_ep_lock = read_record(&endpoint_lock_path)?.map(|(t, _)| t);
        let recheck_ep_file = read_record(&endpoint_file_path)?.map(|(t, _)| t);
        if recheck_state != prev_state.as_ref().map(|(t, _)| t.clone())
            || recheck_ep_lock != prev_ep_lock.as_ref().map(|(t, _)| t.clone())
            || recheck_ep_file != prev_ep_file.as_ref().map(|(t, _)| t.clone())
            || path_exists_no_follow(&endpoint_recovering_dir)?
        {
            return Err(LeaseError::Locked(
                "runtime records changed concurrently during acquire".to_string(),
            ));
        }

        let prior_state_lock_text = prev_state.as_ref().map(|(t, _)| t.clone());
        let prior_state_was_closed = prev_state.as_ref().is_some_and(|(_, r)| r.state == "closed");
        let prior_endpoint_lock_text = prev_ep_lock.as_ref().map(|(t, _)| t.clone());
        let rollback_closed_endpoint_text = prev_ep_file
            .as_ref()
            .filter(|(_, r)| r.state == "closed")
            .map(|(t, _)| t.clone());

        // Archive terminated locks & claim atomically
        if let Some((prev_text, prev)) = &prev_state {
            if prev.state != "closed" {
                let archive = PathBuf::from(format!(
                    "{}.terminated-{}.json",
                    state_lock_path.to_string_lossy(),
                    owner.owner_id
                ));
                let _ = write_exclusive(&archive, prev_text);
            }
            write_atomic(&state_lock_path, &serialized)?;
        } else {
            write_exclusive(&state_lock_path, &serialized)?;
        }

        let claim_ep_res = if let Some((prev_text, prev)) = &prev_ep_lock {
            if prev.state != "closed" {
                let archive = PathBuf::from(format!(
                    "{}.terminated-{}.json",
                    endpoint_lock_path.to_string_lossy(),
                    owner.owner_id
                ));
                let _ = write_exclusive(&archive, prev_text);
            }
            write_atomic(&endpoint_lock_path, &serialized)
        } else {
            write_exclusive(&endpoint_lock_path, &serialized)
        };
        if let Err(err) = claim_ep_res {
            // Roll back state_lock_path so partial acquire failure never leaves inconsistent locks
            if let Some(ref prior) = prior_state_lock_text {
                let _ = write_atomic(&state_lock_path, prior);
            } else {
                let _ = fs::remove_file(&state_lock_path);
            }
            return Err(err);
        }

        if let Some((prev_text, prev)) = &prev_ep_file {
            if prev.state == "listening" {
                let archive = PathBuf::from(format!(
                    "{}.terminated-{}.json",
                    endpoint_file_path.to_string_lossy(),
                    owner.owner_id
                ));
                let _ = write_exclusive(&archive, prev_text);
            }
            // Remove the stale previous endpoint file immediately once both `starting` locks are
            // claimed, so a hard shutdown/power-loss before `publish()` never leaves a dual-PID
            // split (`starting` new locks + stale `listening`/`closed` old endpoint.json).
            if let Err(err) = remove_file_with_retry(&endpoint_file_path) {
                if let Some(ref prior) = prior_endpoint_lock_text {
                    let _ = write_atomic(&endpoint_lock_path, prior);
                } else {
                    let _ = fs::remove_file(&endpoint_lock_path);
                }
                if let Some(ref prior) = prior_state_lock_text {
                    let _ = write_atomic(&state_lock_path, prior);
                } else {
                    let _ = fs::remove_file(&state_lock_path);
                }
                return Err(err);
            }
        }

        Ok(Self {
            state_lock_path,
            endpoint_lock_path,
            endpoint_file_path,
            state_dir_path: PathBuf::from(st),
            owner,
            prior_state_lock_text,
            prior_state_was_closed,
            prior_endpoint_file_text: None,
            rollback_closed_endpoint_text,
            published: false,
            released: false,
        })
    }

    pub fn publish(&mut self, url: &str) -> Result<(), LeaseError> {
        if self.released {
            return Err(LeaseError::Locked("lease already released".to_string()));
        }
        let _ = record_port(url)?;

        // Verify disk ownership of both runtime locks before publishing all three files
        let owns_state = read_record(&self.state_lock_path)?
            .is_some_and(|(_, r)| r.owner_id == self.owner.owner_id && r.pid == self.owner.pid);
        if !owns_state {
            return Err(LeaseError::Locked(
                "state_lock_path ownership lost before publish".to_string(),
            ));
        }
        let owns_ep_lock = read_record(&self.endpoint_lock_path)?
            .is_some_and(|(_, r)| r.owner_id == self.owner.owner_id && r.pid == self.owner.pid);
        if !owns_ep_lock {
            return Err(LeaseError::Locked(
                "endpoint_lock_path ownership lost before publish".to_string(),
            ));
        }
        if !self.published {
            let current_ep_text = read_record(&self.endpoint_file_path)?.map(|(t, _)| t);
            if current_ep_text != self.prior_endpoint_file_text {
                return Err(LeaseError::Locked(
                    "endpoint_file_path changed externally before publish".to_string(),
                ));
            }
        }

        let mut next_owner = self.owner.clone();
        next_owner.state = "listening".to_string();
        next_owner.url = Some(url.to_string());
        let serialized =
            serde_json::to_string(&next_owner).map_err(|e| LeaseError::Locked(e.to_string()))?;

        write_atomic(&self.state_lock_path, &serialized)?;
        write_atomic(&self.endpoint_lock_path, &serialized)?;
        write_atomic(&self.endpoint_file_path, &serialized)?;
        self.owner = next_owner;
        self.published = true;
        Ok(())
    }

    pub fn close(&mut self) -> Result<(), LeaseError> {
        if self.released {
            return Ok(());
        }
        self.released = true;

        let owns_state = read_record(&self.state_lock_path)
            .ok()
            .flatten()
            .is_some_and(|(_, r)| r.owner_id == self.owner.owner_id);
        let owns_ep_lock = read_record(&self.endpoint_lock_path)
            .ok()
            .flatten()
            .is_some_and(|(_, r)| r.owner_id == self.owner.owner_id);

        if !self.published {
            // Startup aborted before publish: roll back cleanly to avoid dual-PID bricking
            // (old PID in endpoint.json + new PID in state_lock_path).
            if owns_ep_lock {
                let _ = fs::remove_file(&self.endpoint_lock_path);
            }
            if self.prior_state_was_closed {
                if owns_state {
                    if let Some(ref prior_text) = self.prior_state_lock_text {
                        let _ = write_atomic(&self.state_lock_path, prior_text);
                    }
                }
                if owns_state && owns_ep_lock {
                    if let Some(ref ep_text) = self.rollback_closed_endpoint_text {
                        if !path_exists_no_follow(&self.endpoint_file_path).unwrap_or(true) {
                            let _ = write_atomic(&self.endpoint_file_path, ep_text);
                        }
                    }
                }
            } else if owns_state {
                // Fail-safe: on transient metadata probe error, assume core.sqlite exists and
                // persist a `closed` state lock rather than deleting it (which would brick restarts).
                let db_exists = path_exists_no_follow(&self.state_dir_path.join("core.sqlite"))
                    .unwrap_or(true);
                if db_exists {
                    let mut closed = self.owner.clone();
                    closed.state = "closed".to_string();
                    closed.closed_at =
                        Some(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
                    if let Ok(serialized) = serde_json::to_string(&closed) {
                        let _ = write_atomic(&self.state_lock_path, &serialized);
                    }
                } else {
                    let _ = fs::remove_file(&self.state_lock_path);
                }
            }
            return Ok(());
        }

        let mut closed = self.owner.clone();
        closed.state = "closed".to_string();
        closed.closed_at = Some(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
        let serialized =
            serde_json::to_string(&closed).map_err(|e| LeaseError::Locked(e.to_string()))?;

        // Verify ownership before mutating/removing locks so an exiting old instance never clobbers a newer one
        if owns_state {
            let _ = write_atomic(&self.state_lock_path, &serialized);
        }
        if read_record(&self.endpoint_file_path)
            .ok()
            .flatten()
            .is_some_and(|(_, r)| r.owner_id == self.owner.owner_id)
        {
            let _ = write_atomic(&self.endpoint_file_path, &serialized);
        }
        if owns_ep_lock {
            let _ = fs::remove_file(&self.endpoint_lock_path);
        }
        Ok(())
    }
}

impl Drop for ActiveRuntimeLease {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_tmp(tag: &str) -> PathBuf {
        let tmp = std::env::temp_dir().join(format!(
            "comm-core-lease-{tag}-{}-{}",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("actor-state")).unwrap();
        tmp
    }

    #[test]
    fn acquires_publishes_and_closes_three_records_cleanly() {
        let tmp = mk_tmp("basic");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        let mut lease = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        lease.publish("http://127.0.0.1:54321/mcp").unwrap();

        let (_, ep_rec) = read_record(&ep).unwrap().unwrap();
        assert_eq!(ep_rec.state, "listening");
        assert_eq!(ep_rec.url.as_deref(), Some("http://127.0.0.1:54321/mcp"));

        lease.close().unwrap();
        let (_, ep_closed) = read_record(&ep).unwrap().unwrap();
        assert_eq!(ep_closed.state, "closed");
        assert!(ep_closed.closed_at.is_some());

        // Re-acquiring after clean close succeeds without recover_terminated
        let lease2 = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        drop(lease2);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_lockless_startup_when_core_sqlite_exists() {
        let tmp = mk_tmp("lockless-db");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();
        fs::write(state_dir.join("core.sqlite"), b"sqlite-placeholder").unwrap();

        let res = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true);
        assert!(res.is_err(), "must refuse lockless startup when core.sqlite exists");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_acquire_when_recovering_dir_exists() {
        let tmp = mk_tmp("recovering-mutex");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        let st_canon = clean_canon(&state_dir).unwrap();
        let rec_dir = PathBuf::from(format!("{st_canon}.runtime-lock.recovering"));
        fs::create_dir(&rec_dir).unwrap();

        let res = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true);
        assert!(res.is_err(), "must fail-closed when .recovering mutex dir exists");
        assert!(rec_dir.exists(), "must not remove another owner's .recovering dir");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unpublished_close_restores_prior_closed_lock_without_dual_pid_brick() {
        let tmp = mk_tmp("rollback");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        // Write prior closed records from an old PID (999999)
        let cfg_c = clean_canon(&cfg).unwrap();
        let st_c = clean_canon(&state_dir).unwrap();
        let ep_c = clean_canon(&ep).unwrap();
        let old_closed = LeaseRecord {
            version: 1,
            state: "closed".to_string(),
            owner_id: "old-owner-1".to_string(),
            pid: 999_999,
            config_path: cfg_c,
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some("http://127.0.0.1:54321/mcp".to_string()),
            closed_at: Some("2026-01-01T00:05:00.000Z".to_string()),
        };
        let old_text = serde_json::to_string(&old_closed).unwrap();
        let state_lock = PathBuf::from(format!("{st_c}.runtime-lock"));
        let ep_lock = PathBuf::from(format!("{ep_c}.runtime-lock"));
        fs::write(&state_lock, &old_text).unwrap();
        fs::write(&ep, &old_text).unwrap();

        // Acquire new lease, then drop/close WITHOUT publishing (simulating mid-startup failure)
        let mut lease = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        lease.close().unwrap();

        // state_lock_path must be restored to prior PID 999_999 (matching endpoint.json),
        // and newly created endpoint_lock_path must be deleted.
        let (after_text, after_rec) = read_record(&state_lock).unwrap().unwrap();
        assert_eq!(after_text, old_text);
        assert_eq!(after_rec.pid, 999_999);
        assert!(read_record(&ep_lock).unwrap().is_none());
        let (_, ep_rec) = read_record(&ep).unwrap().unwrap();
        assert_eq!(ep_rec.pid, 999_999);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn acquire_removes_stale_listening_endpoint_so_hard_kill_never_leaves_dual_pid_split() {
        let tmp = mk_tmp("hard-kill-no-split");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();
        fs::write(state_dir.join("core.sqlite"), b"sqlite-placeholder").unwrap();

        let closed_port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let cfg_c = clean_canon(&cfg).unwrap();
        let st_c = clean_canon(&state_dir).unwrap();
        let ep_c = clean_canon(&ep).unwrap();
        let stale_listening = LeaseRecord {
            version: 1,
            state: "listening".to_string(),
            owner_id: "dead-owner-1".to_string(),
            pid: 999_991,
            config_path: cfg_c,
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some(format!("http://127.0.0.1:{closed_port}/mcp")),
            closed_at: None,
        };
        let stale_text = serde_json::to_string(&stale_listening).unwrap();
        let state_lock = PathBuf::from(format!("{st_c}.runtime-lock"));
        let ep_lock = PathBuf::from(format!("{ep_c}.runtime-lock"));
        fs::write(&ep, &stale_text).unwrap();
        fs::write(&ep_lock, &stale_text).unwrap();
        fs::write(&state_lock, &stale_text).unwrap();

        let lease = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true).unwrap();
        // Stale endpoint file MUST already be archived and removed before publish().
        assert!(
            read_record(&ep).unwrap().is_none(),
            "stale listening endpoint.json must be removed during acquire()"
        );
        let archive = PathBuf::from(format!("{ep_c}.terminated-{}.json", lease.owner.owner_id));
        assert!(archive.is_file(), "archived stale endpoint record must exist");
        let (_, st_rec) = read_record(&state_lock).unwrap().unwrap();
        let (_, ep_lock_rec) = read_record(&ep_lock).unwrap().unwrap();
        assert_eq!(st_rec.state, "starting");
        assert_eq!(ep_lock_rec.state, "starting");
        assert_eq!(st_rec.owner_id, ep_lock_rec.owner_id);

        // Simulate abrupt OS shutdown/kill before publish() (no Drop/close()).
        std::mem::forget(lease);

        // On next boot, disk only has single-PID `starting` locks (no stale old `endpoint.json`).
        assert!(read_record(&ep).unwrap().is_none());
        // Replace PID with a definitely-dead PID to simulate post-reboot check.
        let mut crashed_rec = st_rec.clone();
        crashed_rec.pid = 999_992;
        let crashed_text = serde_json::to_string(&crashed_rec).unwrap();
        fs::write(&state_lock, &crashed_text).unwrap();
        fs::write(&ep_lock, &crashed_text).unwrap();

        let mut lease2 = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true).unwrap();
        lease2.publish("http://127.0.0.1:54322/mcp").unwrap();
        let (_, live_ep) = read_record(&ep).unwrap().unwrap();
        assert_eq!(live_ep.state, "listening");
        assert_eq!(live_ep.url.as_deref(), Some("http://127.0.0.1:54322/mcp"));
        lease2.close().unwrap();

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn acquire_recovers_legacy_dual_pid_split_and_unpublished_close_writes_clean_closed_lock() {
        let tmp = mk_tmp("legacy-split-close");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();
        fs::write(state_dir.join("core.sqlite"), b"sqlite-placeholder").unwrap();

        let closed_port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let cfg_c = clean_canon(&cfg).unwrap();
        let st_c = clean_canon(&state_dir).unwrap();
        let ep_c = clean_canon(&ep).unwrap();

        let old_listening = LeaseRecord {
            version: 1,
            state: "listening".to_string(),
            owner_id: "old-owner-12756".to_string(),
            pid: 999_991,
            config_path: cfg_c.clone(),
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some(format!("http://127.0.0.1:{closed_port}/mcp")),
            closed_at: None,
        };
        let interrupted_starting = LeaseRecord {
            version: 1,
            state: "starting".to_string(),
            owner_id: "interrupted-owner-13052".to_string(),
            pid: 999_992,
            config_path: cfg_c,
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-02T00:00:00.000Z".to_string(),
            url: None,
            closed_at: None,
        };
        let state_lock = PathBuf::from(format!("{st_c}.runtime-lock"));
        let ep_lock = PathBuf::from(format!("{ep_c}.runtime-lock"));
        fs::write(&ep, serde_json::to_string(&old_listening).unwrap()).unwrap();
        fs::write(&ep_lock, serde_json::to_string(&interrupted_starting).unwrap()).unwrap();
        fs::write(&state_lock, serde_json::to_string(&interrupted_starting).unwrap()).unwrap();

        let mut lease = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true).unwrap();
        assert!(read_record(&ep).unwrap().is_none());
        // Simulate clean startup abort before publish: must NOT resurrect old dead listening lock.
        lease.close().unwrap();
        assert!(read_record(&ep).unwrap().is_none());
        assert!(read_record(&ep_lock).unwrap().is_none());
        let (_, st_after) = read_record(&state_lock).unwrap().unwrap();
        assert_eq!(st_after.state, "closed");
        assert!(st_after.closed_at.is_some());
        assert_eq!(st_after.pid, std::process::id());

        // Subsequent normal startup succeeds even without recover_terminated.
        let lease_next = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        drop(lease_next);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unpublished_close_after_ownership_loss_never_writes_back_closed_endpoint() {
        let tmp = mk_tmp("lost-owner-no-ep-clobber");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        let cfg_c = clean_canon(&cfg).unwrap();
        let st_c = clean_canon(&state_dir).unwrap();
        let ep_c = clean_canon(&ep).unwrap();
        let old_closed = LeaseRecord {
            version: 1,
            state: "closed".to_string(),
            owner_id: "prior-closed-owner".to_string(),
            pid: 999_991,
            config_path: cfg_c,
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some("http://127.0.0.1:54321/mcp".to_string()),
            closed_at: Some("2026-01-01T00:05:00.000Z".to_string()),
        };
        let old_text = serde_json::to_string(&old_closed).unwrap();
        let state_lock = PathBuf::from(format!("{st_c}.runtime-lock"));
        let ep_lock = PathBuf::from(format!("{ep_c}.runtime-lock"));
        fs::write(&state_lock, &old_text).unwrap();
        fs::write(&ep, &old_text).unwrap();

        let mut lease_a = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        assert!(read_record(&ep).unwrap().is_none());

        // Simulate lease A losing ownership to a newer starting instance B while endpoint.json is absent.
        let mut lease_b_rec = lease_a.owner.clone();
        lease_b_rec.owner_id = "newer-starting-owner-b".to_string();
        let b_text = serde_json::to_string(&lease_b_rec).unwrap();
        fs::write(&state_lock, &b_text).unwrap();
        fs::write(&ep_lock, &b_text).unwrap();

        // When lease A closes without ownership, it MUST NOT restore old closed endpoint.json.
        lease_a.close().unwrap();
        assert!(
            read_record(&ep).unwrap().is_none(),
            "lost-ownership lease MUST NOT write rollback endpoint.json over newer starting owner"
        );
        let (_, st_cur) = read_record(&state_lock).unwrap().unwrap();
        assert_eq!(st_cur.owner_id, "newer-starting-owner-b");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn acquire_rejects_partial_close_when_state_lock_closed_but_endpoint_listening_on_live_port() {
        let tmp = mk_tmp("partial-close-live-port");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        let live_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let live_port = live_listener.local_addr().unwrap().port();
        let cfg_c = clean_canon(&cfg).unwrap();
        let st_c = clean_canon(&state_dir).unwrap();
        let ep_c = clean_canon(&ep).unwrap();
        let url = format!("http://127.0.0.1:{live_port}/mcp");

        let closed_state = LeaseRecord {
            version: 1,
            state: "closed".to_string(),
            owner_id: "same-owner-closing".to_string(),
            pid: 999_995,
            config_path: cfg_c.clone(),
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some(url.clone()),
            closed_at: Some("2026-01-01T00:05:00.000Z".to_string()),
        };
        let still_listening = LeaseRecord {
            state: "listening".to_string(),
            closed_at: None,
            ..closed_state.clone()
        };
        let state_lock = PathBuf::from(format!("{st_c}.runtime-lock"));
        let ep_lock = PathBuf::from(format!("{ep_c}.runtime-lock"));
        fs::write(&state_lock, serde_json::to_string(&closed_state).unwrap()).unwrap();
        fs::write(&ep_lock, serde_json::to_string(&still_listening).unwrap()).unwrap();
        fs::write(&ep, serde_json::to_string(&still_listening).unwrap()).unwrap();

        // Even though state_lock is `closed` with the same (pid, owner_id, url),
        // the `listening` records MUST NOT skip port/process verification!
        let res = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true);
        assert!(
            res.is_err(),
            "closed state_lock must never allow same-owner listening records to bypass live-port check"
        );
        drop(live_listener);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn publish_fails_if_state_lock_owner_was_replaced() {
        let tmp = mk_tmp("publish-owner-check");
        let state_dir = tmp.join("actor-state");
        let cfg = tmp.join("config.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&cfg, b"{}").unwrap();

        let mut lease = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, false).unwrap();
        let mut foreign = lease.owner.clone();
        foreign.owner_id = "foreign-owner".to_string();
        fs::write(&lease.state_lock_path, serde_json::to_string(&foreign).unwrap()).unwrap();

        assert!(lease.publish("http://127.0.0.1:54321/mcp").is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn record_port_supports_default_http_80_and_ipv6_unknown_fallback() {
        assert_eq!(record_port("http://127.0.0.1/mcp").unwrap(), 80);
        assert_eq!(record_port("http://localhost:54321/mcp").unwrap(), 54321);
        assert!(record_port("https://127.0.0.1:54321/mcp").is_err());
        assert!(record_port("http://example.com:80/mcp").is_err());

        // 127.0.0.1 Closed + ::1 Unknown + OS listeners empty -> Ok
        assert!(verify_port_closed_with(
            80,
            |_port, host| if host == "127.0.0.1" {
                TcpPortState::Closed
            } else {
                TcpPortState::Unknown
            },
            |_port| Some(true),
        )
        .is_ok());

        // 127.0.0.1 Closed + ::1 Unknown + OS listeners NOT empty -> Err
        assert!(verify_port_closed_with(
            80,
            |_port, host| if host == "127.0.0.1" {
                TcpPortState::Closed
            } else {
                TcpPortState::Unknown
            },
            |_port| Some(false),
        )
        .is_err());

        // Authoritative OS listener table empty fast path must NOT invoke slow loopback probe
        let mut probe_calls = 0usize;
        assert!(verify_port_closed_with(
            54321,
            |_port, _host| {
                probe_calls += 1;
                TcpPortState::Closed
            },
            |_port| Some(true),
        )
        .is_ok());
        assert_eq!(probe_calls, 0);

        // When OS listener table is unavailable (None), fall back strictly to dual-stack probe
        let mut fallback_hosts: Vec<String> = Vec::new();
        assert!(verify_port_closed_with(
            54321,
            |_port, host| {
                fallback_hosts.push(host.to_string());
                TcpPortState::Closed
            },
            |_port| None,
        )
        .is_ok());
        assert_eq!(fallback_hosts, vec!["127.0.0.1", "::1"]);

        assert!(verify_port_closed_with(
            54321,
            |_port, host| if host == "127.0.0.1" {
                TcpPortState::Closed
            } else {
                TcpPortState::Unknown
            },
            |_port| None,
        )
        .is_err());
    }

    #[test]
    fn windows_pid_reuse_check_is_fail_closed() {
        let rec = LeaseRecord {
            version: 1,
            state: "listening".to_string(),
            owner_id: "owner-1".to_string(),
            pid: 4242,
            config_path: r"C:\app\config.json".to_string(),
            state_dir: r"C:\app\state".to_string(),
            endpoint_file: r"C:\app\endpoint.json".to_string(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some("http://127.0.0.1:54321/mcp".to_string()),
            closed_at: None,
        };
        let started_ms = parse_iso_ms(&rec.started_at).unwrap();
        let boot_before = started_ms - 60_000;

        // command = None, same user, same boot -> MUST be fail-closed (false)
        let proc_no_cmd = ProcessInspectEntry {
            pid: 4242,
            executable: Some(r"C:\Windows\System32\notepad.exe".to_string()),
            command: None,
            created_ms: Some(started_ms + 30_000),
            owner_sid: Some("S-1-5-21-1000".to_string()),
        };
        assert!(!is_windows_pid_proven_reused(
            &rec,
            r"c:\app\config.json",
            r"c:\app\state",
            r"c:\app\endpoint.json",
            Some("S-1-5-21-1000"),
            Some(r"c:\app\comm-core.exe"),
            boot_before,
            &proc_no_cmd,
        ));

        // Same boot, created too early -> MUST be fail-closed (false)
        let proc_too_early = ProcessInspectEntry {
            pid: 4242,
            executable: Some(r"C:\Windows\System32\notepad.exe".to_string()),
            command: Some("notepad.exe".to_string()),
            created_ms: Some(started_ms + 1_000),
            owner_sid: Some("S-1-5-21-1000".to_string()),
        };
        assert!(!is_windows_pid_proven_reused(
            &rec,
            r"c:\app\config.json",
            r"c:\app\state",
            r"c:\app\endpoint.json",
            Some("S-1-5-21-1000"),
            Some(r"c:\app\comm-core.exe"),
            boot_before,
            &proc_too_early,
        ));

        // Same boot, explicit different exe + command + created > started_at + 5s -> proven reused (true)
        let proc_reused = ProcessInspectEntry {
            pid: 4242,
            executable: Some(r"C:\Windows\System32\notepad.exe".to_string()),
            command: Some("notepad.exe notes.txt".to_string()),
            created_ms: Some(started_ms + 30_000),
            owner_sid: Some("S-1-5-21-1000".to_string()),
        };
        assert!(is_windows_pid_proven_reused(
            &rec,
            r"c:\app\config.json",
            r"c:\app\state",
            r"c:\app\endpoint.json",
            Some("S-1-5-21-1000"),
            Some(r"c:\app\comm-core.exe"),
            boot_before,
            &proc_reused,
        ));

        // Cross-reboot physical proof -> proven reused (true)
        let proc_after_reboot = ProcessInspectEntry {
            pid: 4242,
            executable: None,
            command: None,
            created_ms: Some(started_ms + 65_000),
            owner_sid: Some("S-1-5-18".to_string()),
        };
        assert!(is_windows_pid_proven_reused(
            &rec,
            r"c:\app\config.json",
            r"c:\app\state",
            r"c:\app\endpoint.json",
            Some("S-1-5-21-1000"),
            Some(r"c:\app\comm-core.exe"),
            started_ms + 60_000,
            &proc_after_reboot,
        ));
    }
}
