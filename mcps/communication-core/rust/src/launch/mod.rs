use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use clap::Args;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use url::Url;

use crate::win32_discover::normalize_win_path;

#[cfg(windows)]
use crate::win32_discover::{unix_ms_to_iso, win32};

const MAX_RECORD_BYTES: u64 = 65_536;
const DEFAULT_READINESS_TIMEOUT_MS: u64 = 60_000;
const DEFAULT_NODE_OPTIONS: &[&str] = &["--max-old-space-size=384", "--max-semi-space-size=8"];

#[derive(Debug, Clone, Args)]
pub struct LaunchArgs {
    /// Path to launcher spec JSON file.
    #[arg(long)]
    pub spec: PathBuf,

    /// Read-only inspection of running core state.
    #[arg(long, conflicts_with = "start")]
    pub check: bool,

    /// Ensure core is running and supervise until exit.
    #[arg(long, conflicts_with = "check")]
    pub start: bool,

    /// Optional path to diagnostic log file (defaults to <spec_dir>/startup-diagnostic.log).
    #[arg(long)]
    pub diagnostic_log: Option<PathBuf>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherSpec {
    pub node: String,
    pub module_root: String,
    pub entry: String,
    pub config_path: String,
    pub state_dir: String,
    pub endpoint_file: String,
    pub user_sid: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub deployment_file: Option<String>,
    #[serde(default)]
    pub node_options: Option<Vec<String>>,
    #[serde(default)]
    pub readiness_timeout_ms: Option<u64>,
}

fn is_comm_core_binary_path(raw: &str) -> bool {
    let norm = normalize_win_path(raw);
    let file_name = norm.rsplit('\\').next().unwrap_or("");
    file_name == "comm-core.exe" || file_name == "comm-core"
}

fn is_node_binary_path(raw: &str) -> bool {
    let norm = normalize_win_path(raw);
    let file_name = norm.rsplit('\\').next().unwrap_or("");
    file_name == "node.exe" || file_name == "node"
}

impl LauncherSpec {
    pub fn is_rust_serve(&self) -> bool {
        if self.mode.as_deref() == Some("rust_serve") {
            return true;
        }
        is_comm_core_binary_path(&self.entry)
    }

    /// Unified executable check for rust_serve mode:
    /// requires `normalize_win_path(node) == normalize_win_path(entry)` or a `comm-core` binary,
    /// and strictly rejects `node.exe` so `node.exe serve ...` can never be spawned or matched.
    pub fn validate_rust_serve_executable(&self) -> bool {
        if !self.is_rust_serve() {
            return true;
        }
        if is_node_binary_path(&self.node) {
            return false;
        }
        normalize_win_path(&self.node) == normalize_win_path(&self.entry)
            || is_comm_core_binary_path(&self.node)
    }

    pub fn effective_node_options(&self) -> Vec<String> {
        match &self.node_options {
            Some(opts) => opts.clone(),
            None => DEFAULT_NODE_OPTIONS.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    pub fn effective_readiness_timeout_ms(&self) -> u64 {
        self.readiness_timeout_ms
            .unwrap_or(DEFAULT_READINESS_TIMEOUT_MS)
            .clamp(1_000, 300_000)
    }
}

#[derive(Debug, Clone)]
enum UrlField {
    Absent,
    Present(String),
    InvalidNull,
}

impl Default for UrlField {
    fn default() -> Self {
        Self::Absent
    }
}

fn deserialize_url_field<'de, D>(deserializer: D) -> Result<UrlField, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    match val {
        serde_json::Value::String(s) => Ok(UrlField::Present(s)),
        serde_json::Value::Null => Ok(UrlField::InvalidNull),
        _ => Err(serde::de::Error::custom("url must be a string")),
    }
}

#[derive(Debug, Clone, Deserialize)]
struct RuntimeRecord {
    version: u32,
    state: String,
    pid: u32,
    owner_id: String,
    started_at: String,
    #[serde(default)]
    closed_at: Option<String>,
    #[serde(default, deserialize_with = "deserialize_url_field")]
    url: UrlField,
    config_path: String,
    state_dir: String,
    endpoint_file: String,
}

#[derive(Debug, Clone)]
struct RecordSnapshot {
    text: String,
    record: RuntimeRecord,
}

#[derive(Debug, Clone)]
pub struct OsProcessInfo {
    pub pid: u32,
    pub executable: Option<String>,
    pub command: Option<String>,
    pub created_ms: Option<i64>,
    pub owner_sid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OsListenerInfo {
    pub port: u16,
    pub address: String,
    pub pid: u32,
}

#[derive(Debug, Clone)]
pub struct OsSnapshot {
    pub user_sid: Option<String>,
    pub boot_time_ms: i64,
    pub processes: Vec<OsProcessInfo>,
    pub listeners: Vec<OsListenerInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TcpPortState {
    Listening,
    Closed,
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
pub struct InspectionResult {
    pub status: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reused_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reused_executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_sha256: Option<BTreeMap<String, Option<String>>>,
}

#[derive(Debug, Clone, Serialize)]
struct LaunchReceipt {
    at: String,
    mode: String,
    #[serde(flatten)]
    inspection: InspectionResult,
    started: bool,
    readiness_timed_out: bool,
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

fn path_key(p: &Path) -> String {
    normalize_win_path(&p.to_string_lossy())
}

fn canonical_like_js(raw: &Path) -> Result<PathBuf, std::io::Error> {
    let abs = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        std::env::current_dir()?.join(raw)
    };
    match fs::canonicalize(&abs) {
        Ok(p) => Ok(p),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let Some(parent) = abs.parent() else {
                return Err(err);
            };
            let Some(name) = abs.file_name() else {
                return Err(err);
            };
            if parent == abs {
                return Err(err);
            }
            Ok(canonical_like_js(parent)?.join(name))
        }
        Err(err) => Err(err),
    }
}

fn path_exists_no_follow(path: &Path) -> Result<bool, std::io::Error> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

fn read_record_at(path: &Path) -> Result<Option<RecordSnapshot>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("record-unreadable".to_string()),
    };
    if !meta.file_type().is_file() || meta.len() > MAX_RECORD_BYTES {
        return Err("record-shape".to_string());
    }
    let text = fs::read_to_string(path).map_err(|_| "record-read".to_string())?;
    if text.len() as u64 > MAX_RECORD_BYTES {
        return Err("record-size".to_string());
    }
    let record: RuntimeRecord =
        serde_json::from_str(&text).map_err(|_| "record-json".to_string())?;
    Ok(Some(RecordSnapshot { text, record }))
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn record_port(record: &RuntimeRecord) -> Result<Option<u16>, String> {
    let raw_url = match &record.url {
        UrlField::Absent => return Ok(None),
        UrlField::InvalidNull => return Err("endpoint-scope".to_string()),
        UrlField::Present(s) => s,
    };
    let parsed = Url::parse(raw_url).map_err(|_| "endpoint-scope".to_string())?;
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
        return Err("endpoint-scope".to_string());
    }
    let port = parsed.port_or_known_default().ok_or("endpoint-port")?;
    if port == 0 {
        return Err("endpoint-port".to_string());
    }
    Ok(Some(port))
}

/// Parse Windows command-line quoting (exact parity with launch-core.mjs `commandWords`).
pub fn command_words(command: &str) -> Result<Vec<String>, &'static str> {
    let chars: Vec<char> = command.chars().collect();
    let mut words = Vec::new();
    let mut pos = 0usize;
    while pos < chars.len() {
        while pos < chars.len() && chars[pos].is_whitespace() {
            pos += 1;
        }
        if pos == chars.len() {
            break;
        }
        let mut word = String::new();
        let mut quoted = false;
        while pos < chars.len() && (quoted || !chars[pos].is_whitespace()) {
            let mut slashes = 0usize;
            while pos < chars.len() && chars[pos] == '\\' {
                slashes += 1;
                pos += 1;
            }
            if pos < chars.len() && chars[pos] == '"' {
                for _ in 0..(slashes / 2) {
                    word.push('\\');
                }
                if slashes % 2 == 1 {
                    word.push('"');
                } else {
                    quoted = !quoted;
                }
                pos += 1;
            } else {
                for _ in 0..slashes {
                    word.push('\\');
                }
                if pos < chars.len() {
                    word.push(chars[pos]);
                    pos += 1;
                }
            }
        }
        if quoted {
            return Err("command-quoting");
        }
        words.push(word);
    }
    Ok(words)
}

pub fn matches_command(command: &str, spec: &LauncherSpec) -> bool {
    let Ok(words) = command_words(command) else {
        return false;
    };
    let mut fields: HashMap<&str, String> = HashMap::from([
        ("--config", normalize_win_path(&spec.config_path)),
        ("--state-dir", normalize_win_path(&spec.state_dir)),
        ("--endpoint-file", normalize_win_path(&spec.endpoint_file)),
    ]);
    if let Some(ref dep) = spec.deployment_file {
        if !dep.trim().is_empty() {
            fields.insert("--deployment", normalize_win_path(dep));
        }
    }
    let mut pos = if spec.is_rust_serve() {
        if !spec.validate_rust_serve_executable() {
            return false;
        }
        if words.first().is_some_and(|w| is_node_binary_path(w)) {
            return false;
        }
        if words.get(1).map(String::as_str) != Some("serve") {
            return false;
        }
        2
    } else {
        let options = spec.effective_node_options();
        let option_count = if words.get(1).is_some_and(|w| w.starts_with("--")) {
            options.len()
        } else {
            0
        };
        if option_count > 0 {
            for (idx, opt) in options.iter().enumerate() {
                if words.get(idx + 1).map(String::as_str) != Some(opt.as_str()) {
                    return false;
                }
            }
        }
        let Some(entry) = words.get(1 + option_count) else {
            return false;
        };
        let expected_entry_key = normalize_win_path(&spec.entry);
        let entry_matches = if entry.contains(':') {
            normalize_win_path(entry) == expected_entry_key
        } else {
            let lower = entry.to_ascii_lowercase();
            lower == "scripts/live-service.mjs" || lower == r"scripts\live-service.mjs"
        };
        if !entry_matches {
            return false;
        }
        2 + option_count
    };

    let mut recovery = false;
    while pos < words.len() {
        let opt = words[pos].as_str();
        if opt == "--recover-terminated" && !recovery {
            recovery = true;
            pos += 1;
            continue;
        }
        let Some(expected) = fields.remove(opt) else {
            return false;
        };
        pos += 1;
        let Some(val) = words.get(pos) else {
            return false;
        };
        let Ok(canon) = canonical_like_js(Path::new(val)) else {
            return false;
        };
        if path_key(&canon) != expected {
            return false;
        }
        pos += 1;
    }
    fields.is_empty()
}

fn resolve_tcp_probe_addr(port: u16, host: &str) -> Option<SocketAddr> {
    let trimmed = host.trim().trim_matches(|c| c == '[' || c == ']');
    if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
        return Some(SocketAddr::new(ip, port));
    }
    if trimmed.eq_ignore_ascii_case("localhost") {
        return Some(SocketAddr::new(
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            port,
        ));
    }
    format!("{host}:{port}").parse().ok()
}

pub fn native_tcp_state(port: u16, host: &str) -> TcpPortState {
    let Some(addr) = resolve_tcp_probe_addr(port, host) else {
        return TcpPortState::Unknown;
    };
    // Windows loopback SYN retry takes ~1-2s before delivering WSAECONNREFUSED on a closed port,
    // while listening ports connect in <1ms; 2500ms guarantees deterministic Closed vs Listening!
    match TcpStream::connect_timeout(&addr, Duration::from_millis(2500)) {
        Ok(stream) => {
            drop(stream);
            TcpPortState::Listening
        }
        Err(err) if err.kind() == std::io::ErrorKind::ConnectionRefused => TcpPortState::Closed,
        Err(_) => TcpPortState::Unknown,
    }
}

#[cfg(windows)]
pub fn native_os_snapshot(pids: &[u32], ports: &[u16]) -> Result<OsSnapshot, String> {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    const WIN32_ERROR_ACCESS_DENIED: u32 = 5;
    const WIN32_ERROR_INVALID_PARAMETER: u32 = 87;

    let user_sid = win32::current_user_sid();
    let boot_time_ms = win32::boot_time_unix_ms();

    let mut processes = Vec::new();
    for &pid in pids {
        if let Some(info) = win32::inspect_process_by_pid(pid) {
            processes.push(OsProcessInfo {
                pid: info.pid,
                executable: info.executable,
                command: info.command,
                created_ms: info.created_ms,
                owner_sid: info.owner_sid,
            });
            continue;
        }
        // Fail-closed PID presence probe: distinguish confirmed Absent (87) from AccessDenied (5)
        // or ambiguous live handles so elevated/other-user PIDs are never misread as terminated.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if let Some(handle) = win32::OwnedHandle::from_raw(raw) {
            drop(handle);
            return Err(format!("pid {pid} presence ambiguous"));
        }
        let err = unsafe { GetLastError() };
        if err == WIN32_ERROR_INVALID_PARAMETER {
            continue;
        } else if err == WIN32_ERROR_ACCESS_DENIED {
            processes.push(OsProcessInfo {
                pid,
                executable: None,
                command: None,
                created_ms: None,
                owner_sid: None,
            });
        } else {
            return Err(format!("pid {pid} probe failed with win32 error {err}"));
        }
    }

    let port_set: HashSet<u16> = ports.iter().copied().collect();
    let listeners = if port_set.is_empty() {
        Vec::new()
    } else {
        win32::try_list_tcp_listeners()?
            .into_iter()
            .filter(|l| port_set.contains(&l.port))
            .map(|l| OsListenerInfo {
                port: l.port,
                address: l.address,
                pid: l.pid,
            })
            .collect()
    };

    Ok(OsSnapshot {
        user_sid,
        boot_time_ms,
        processes,
        listeners,
    })
}

#[cfg(not(windows))]
pub fn native_os_snapshot(_pids: &[u32], _ports: &[u16]) -> Result<OsSnapshot, String> {
    Err("windows-required".to_string())
}

fn uncertain(
    reason: impl Into<String>,
    record_sha256: Option<BTreeMap<String, Option<String>>>,
) -> InspectionResult {
    InspectionResult {
        status: "uncertain".to_string(),
        reason: reason.into(),
        pid: None,
        url: None,
        created: None,
        reused_pid: None,
        reused_executable: None,
        record_sha256,
    }
}

fn classify_record_ownership(
    endpoint: Option<&RuntimeRecord>,
    endpoint_lease: Option<&RuntimeRecord>,
    state_lease: Option<&RuntimeRecord>,
    pid_set: &[u32],
    url_set: &[String],
) -> Result<bool, &'static str> {
    if let Some(ep) = endpoint {
        if !matches!(ep.state.as_str(), "listening" | "closed") {
            return Err("scope-or-record-unreadable");
        }
    }

    let mut owner_set: Vec<&str> = Vec::new();
    for rec in [endpoint, endpoint_lease, state_lease].into_iter().flatten() {
        if !owner_set.contains(&rec.owner_id.as_str()) {
            owner_set.push(rec.owner_id.as_str());
        }
    }

    let ep_matches_lease = match (endpoint, endpoint_lease) {
        (Some(ep), Some(ep_lease)) => {
            ep.owner_id == ep_lease.owner_id && ep.state == ep_lease.state
        }
        _ => true,
    };

    if ep_matches_lease && owner_set.len() <= 1 && pid_set.len() <= 1 && url_set.len() <= 1 {
        return Ok(false);
    }

    // Controlled interrupted-startup split recovery (fail-closed):
    // Occurs when a previous `serve --recover-terminated` claimed `state_lock` (and optionally
    // `endpoint_lock`) with `state == "starting"`, and was abruptly terminated (e.g. rapid reboot)
    // before removing/publishing the older `endpoint.json`.
    // Never relax conflicting `listening` owners or >2 PIDs / >1 URL.
    let Some(st) = state_lease else {
        return Err("scope-or-record-unreadable");
    };
    if st.state != "starting" || !matches!(st.url, UrlField::Absent) || st.closed_at.is_some() {
        return Err("scope-or-record-unreadable");
    }
    if pid_set.len() > 2 || owner_set.len() > 2 || url_set.len() > 1 {
        return Err("scope-or-record-unreadable");
    }

    let mut old_ep_lease: Option<&RuntimeRecord> = None;
    if let Some(ep_l) = endpoint_lease {
        let is_same_starting = ep_l.state == "starting"
            && ep_l.owner_id == st.owner_id
            && ep_l.pid == st.pid
            && matches!(ep_l.url, UrlField::Absent)
            && ep_l.closed_at.is_none();
        let is_prior_record =
            matches!(ep_l.state.as_str(), "listening" | "closed") && ep_l.owner_id != st.owner_id;
        if is_prior_record {
            old_ep_lease = Some(ep_l);
        } else if !is_same_starting {
            return Err("scope-or-record-unreadable");
        }
    }

    if let Some(ep) = endpoint {
        if ep.owner_id == st.owner_id {
            return Err("scope-or-record-unreadable");
        }
        if let Some(prev_l) = old_ep_lease {
            if ep.owner_id != prev_l.owner_id
                || ep.state != prev_l.state
                || ep.pid != prev_l.pid
            {
                return Err("scope-or-record-unreadable");
            }
        }
    }

    Ok(true)
}

pub fn inspect_core_with<F, P>(
    spec: &LauncherSpec,
    mut os_snapshot: F,
    mut port_state: P,
) -> InspectionResult
where
    F: FnMut(&[u32], &[u16]) -> Result<OsSnapshot, String>,
    P: FnMut(u16, &str) -> TcpPortState,
{
    let scope_fields = [
        &spec.node,
        &spec.module_root,
        &spec.entry,
        &spec.config_path,
        &spec.state_dir,
        &spec.endpoint_file,
    ];
    for field in scope_fields {
        let p = Path::new(field);
        let Ok(canon) = canonical_like_js(p) else {
            return uncertain("scope-or-record-unreadable", None);
        };
        if path_key(&canon) != normalize_win_path(field) {
            return uncertain("scope-or-record-unreadable", None);
        }
    }

    let is_file = |raw: &str| {
        fs::symlink_metadata(raw)
            .map(|m| m.file_type().is_file())
            .unwrap_or(false)
    };
    let is_dir = |raw: &str| {
        fs::symlink_metadata(raw)
            .map(|m| m.file_type().is_dir())
            .unwrap_or(false)
    };
    if !is_file(&spec.node)
        || !is_dir(&spec.module_root)
        || !is_file(&spec.entry)
        || !is_file(&spec.config_path)
        || !is_dir(&spec.state_dir)
    {
        return uncertain("scope-or-record-unreadable", None);
    }
    if !spec.validate_rust_serve_executable() {
        return uncertain("rust-serve-executable-mismatch", None);
    }
    if let Some(ref dep) = spec.deployment_file {
        if !dep.trim().is_empty() {
            let Ok(canon) = canonical_like_js(Path::new(dep)) else {
                return uncertain("scope-or-record-unreadable", None);
            };
            if path_key(&canon) != normalize_win_path(dep) || !is_file(dep) {
                return uncertain("scope-or-record-unreadable", None);
            }
        }
    }

    let endpoint_path = PathBuf::from(&spec.endpoint_file);
    let endpoint_lock_path = PathBuf::from(format!("{}.runtime-lock", spec.endpoint_file));
    let state_lock_path = PathBuf::from(format!("{}.runtime-lock", spec.state_dir));
    let paths = [endpoint_path, endpoint_lock_path, state_lock_path];

    for lock_path in &paths[1..] {
        let rec_marker = PathBuf::from(format!("{}.recovering", lock_path.to_string_lossy()));
        match path_exists_no_follow(&rec_marker) {
            Ok(true) => return uncertain("existing-recovery-marker", None),
            Ok(false) => {}
            Err(_) => return uncertain("scope-or-record-unreadable", None),
        }
    }

    let mut snapshots: Vec<Option<RecordSnapshot>> = Vec::with_capacity(3);
    for p in &paths {
        match read_record_at(p) {
            Ok(snap) => snapshots.push(snap),
            Err(_) => return uncertain("scope-or-record-unreadable", None),
        }
    }

    let records: Vec<&RuntimeRecord> = snapshots
        .iter()
        .filter_map(|s| s.as_ref().map(|x| &x.record))
        .collect();

    for rec in &records {
        if rec.version != 1
            || !matches!(rec.state.as_str(), "starting" | "listening" | "closed")
            || rec.pid == 0
            || rec.owner_id.is_empty()
            || parse_iso_ms(&rec.started_at).is_none()
        {
            return uncertain("scope-or-record-unreadable", None);
        }
        for (actual, expected) in [
            (&rec.config_path, &spec.config_path),
            (&rec.state_dir, &spec.state_dir),
            (&rec.endpoint_file, &spec.endpoint_file),
        ] {
            let Ok(canon) = canonical_like_js(Path::new(actual)) else {
                return uncertain("scope-or-record-unreadable", None);
            };
            if path_key(&canon) != normalize_win_path(expected) {
                return uncertain("scope-or-record-unreadable", None);
            }
        }
        if matches!(rec.url, UrlField::InvalidNull) {
            return uncertain("scope-or-record-unreadable", None);
        }
        if rec.state == "listening" && !matches!(rec.url, UrlField::Present(_)) {
            return uncertain("scope-or-record-unreadable", None);
        }
        if rec.state == "closed"
            && rec
                .closed_at
                .as_deref()
                .and_then(parse_iso_ms)
                .is_none()
        {
            return uncertain("scope-or-record-unreadable", None);
        }
    }

    let endpoint = snapshots[0].as_ref().map(|s| &s.record);
    let endpoint_lease = snapshots[1].as_ref().map(|s| &s.record);
    let state_lease = snapshots[2].as_ref().map(|s| &s.record);

    let mut pid_set = Vec::new();
    for rec in &records {
        if !pid_set.contains(&rec.pid) {
            pid_set.push(rec.pid);
        }
    }
    let mut url_set = Vec::new();
    for rec in &records {
        if let UrlField::Present(ref u) = rec.url {
            if !url_set.contains(u) {
                url_set.push(u.clone());
            }
        }
    }
    let interrupted_startup_split = match classify_record_ownership(
        endpoint,
        endpoint_lease,
        state_lease,
        &pid_set,
        &url_set,
    ) {
        Ok(split) => split,
        Err(reason) => return uncertain(reason, None),
    };

    let database_path = Path::new(&spec.state_dir).join("core.sqlite");
    let database_exists = match path_exists_no_follow(&database_path) {
        Ok(b) => b,
        Err(_) => return uncertain("scope-or-record-unreadable", None),
    };
    if database_exists && state_lease.is_none() {
        return uncertain("scope-or-record-unreadable", None);
    }

    let mut ports = Vec::new();
    for rec in &records {
        match record_port(rec) {
            Ok(Some(port)) => {
                if !ports.contains(&port) {
                    ports.push(port);
                }
            }
            Ok(None) => {}
            Err(_) => return uncertain("scope-or-record-unreadable", None),
        }
    }

    let mut record_sha256 = BTreeMap::new();
    for (p, snap) in paths.iter().zip(snapshots.iter()) {
        let base = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        record_sha256.insert(base, snap.as_ref().map(|s| sha256_hex(&s.text)));
    }
    let evidence = Some(record_sha256);

    let Ok(os_snap) = os_snapshot(&pid_set, &ports) else {
        return uncertain("os-inspection-unavailable", None);
    };
    if os_snap.user_sid.as_deref() != Some(spec.user_sid.as_str()) {
        return uncertain("wrong-current-user", None);
    }

    let stable = |paths: &[PathBuf; 3], snapshots: &[Option<RecordSnapshot>]| -> bool {
        for (p, orig) in paths.iter().zip(snapshots.iter()) {
            let Ok(cur) = read_record_at(p) else {
                return false;
            };
            let orig_text = orig.as_ref().map(|s| s.text.as_str());
            let cur_text = cur.as_ref().map(|s| s.text.as_str());
            if cur_text != orig_text {
                return false;
            }
        }
        true
    };

    let is_stale_pid_reused = |snap: &OsSnapshot, proc_info: &OsProcessInfo| -> bool {
        let matching_records: Vec<&&RuntimeRecord> = records
            .iter()
            .filter(|rec| rec.pid == proc_info.pid)
            .collect();
        if matching_records.is_empty() || !snap.listeners.is_empty() {
            return false;
        }
        let matched_cmd = proc_info
            .command
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .is_some_and(|cmd| matches_command(cmd, spec));
        if matched_cmd {
            return false;
        }
        let mut latest_started = i64::MIN;
        for rec in &matching_records {
            let Some(ms) = parse_iso_ms(&rec.started_at) else {
                return false;
            };
            latest_started = latest_started.max(ms);
        }
        if snap.boot_time_ms > latest_started + 5_000
            && proc_info
                .created_ms
                .map_or(true, |c| c >= snap.boot_time_ms - 5_000)
        {
            return true;
        }
        let Some(created_ms) = proc_info.created_ms else {
            return false;
        };
        if created_ms <= latest_started + 5_000 {
            return false;
        }
        let diff_owner = proc_info
            .owner_sid
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .is_some_and(|owner| owner != spec.user_sid.as_str());
        let diff_exe = proc_info
            .executable
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .is_some_and(|exe| normalize_win_path(exe) != normalize_win_path(&spec.node));
        let diff_cmd = proc_info
            .command
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            && !matched_cmd;
        diff_owner || diff_exe || diff_cmd
    };

    let mut stale_reused_procs: Vec<OsProcessInfo> = Vec::new();
    if !os_snap.processes.is_empty() {
        if os_snap
            .processes
            .iter()
            .all(|proc_info| is_stale_pid_reused(&os_snap, proc_info))
        {
            stale_reused_procs = os_snap.processes.clone();
        } else {
            if interrupted_startup_split
                || os_snap.processes.len() != 1
                || endpoint.is_none()
                || endpoint_lease.is_none()
                || state_lease.is_none()
                || records.iter().any(|r| r.state != "listening")
            {
                return uncertain("incomplete-active-identity", evidence);
            }
            let current = &os_snap.processes[0];
            let ep = endpoint.unwrap();
            let exe_ok = current
                .executable
                .as_deref()
                .is_some_and(|e| normalize_win_path(e) == normalize_win_path(&spec.node));
            let cmd_ok = matches_command(current.command.as_deref().unwrap_or(""), spec);
            if current.pid != ep.pid
                || current.owner_sid.as_deref() != Some(spec.user_sid.as_str())
                || !exe_ok
                || !cmd_ok
            {
                return uncertain("process-identity-mismatch", evidence);
            }
            let Some(created_ms) = current.created_ms else {
                return uncertain("pid-reuse-or-start-time-mismatch", evidence);
            };
            for rec in &records {
                let Some(started_ms) = parse_iso_ms(&rec.started_at) else {
                    return uncertain("pid-reuse-or-start-time-mismatch", evidence);
                };
                if started_ms < created_ms - 2_000 || started_ms - created_ms > 120_000 {
                    return uncertain("pid-reuse-or-start-time-mismatch", evidence);
                }
            }
            let Some(&port) = ports.first() else {
                return uncertain("endpoint-not-owned-and-listening", evidence);
            };
            let listener_ok = os_snap.listeners.iter().any(|l| {
                l.pid == current.pid
                    && l.port == port
                    && matches!(l.address.as_str(), "127.0.0.1" | "::1" | "0.0.0.0" | "::")
            });
            if !listener_ok || port_state(port, "127.0.0.1") != TcpPortState::Listening {
                return uncertain("endpoint-not-owned-and-listening", evidence);
            }
            if !stable(&paths, &snapshots) {
                return uncertain("identity-changed-during-inspection", None);
            }
            #[cfg(windows)]
            let created_iso = unix_ms_to_iso(created_ms);
            #[cfg(not(windows))]
            let created_iso = DateTime::from_timestamp_millis(created_ms)
                .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true));
            return InspectionResult {
                status: "running".to_string(),
                reason: "three-records-process-owner-command-and-port-match".to_string(),
                pid: Some(current.pid),
                url: match &ep.url {
                    UrlField::Present(u) => Some(u.clone()),
                    _ => None,
                },
                created: created_iso,
                reused_pid: None,
                reused_executable: None,
                record_sha256: evidence,
            };
        }
    }

    if !os_snap.listeners.is_empty() {
        return uncertain("old-port-not-confirmed-closed", evidence);
    }
    if !stale_reused_procs.is_empty() || interrupted_startup_split {
        for &port in &ports {
            if port_state(port, "127.0.0.1") != TcpPortState::Closed {
                return uncertain("old-port-not-confirmed-closed", evidence);
            }
        }
    }

    let Ok(rechecked) = os_snapshot(&pid_set, &ports) else {
        return uncertain("termination-unconfirmed", evidence);
    };
    if rechecked.user_sid.as_deref() != Some(spec.user_sid.as_str())
        || !stable(&paths, &snapshots)
    {
        return uncertain("identity-changed-during-inspection", evidence);
    }
    if !rechecked.listeners.is_empty() {
        return uncertain("old-port-not-confirmed-closed", evidence);
    }
    if !rechecked.processes.is_empty() {
        let all_confirmed = !stale_reused_procs.is_empty()
            && rechecked.processes.iter().all(|proc_info| {
                stale_reused_procs
                    .iter()
                    .any(|prev| prev.pid == proc_info.pid)
                    && is_stale_pid_reused(&rechecked, proc_info)
            });
        if !all_confirmed {
            return uncertain("identity-changed-during-inspection", evidence);
        }
    }
    let db_now = match path_exists_no_follow(&database_path) {
        Ok(b) => b,
        Err(_) => return uncertain("termination-unconfirmed", evidence),
    };
    let mut rec_marker_now = false;
    for lock_path in &paths[1..] {
        let rec_marker = PathBuf::from(format!("{}.recovering", lock_path.to_string_lossy()));
        match path_exists_no_follow(&rec_marker) {
            Ok(true) => rec_marker_now = true,
            Ok(false) => {}
            Err(_) => return uncertain("termination-unconfirmed", evidence),
        }
    }
    if db_now != database_exists || rec_marker_now {
        return uncertain("scope-changed-during-termination-check", evidence);
    }

    if let Some(reused) = stale_reused_procs.into_iter().next() {
        return InspectionResult {
            status: "terminated".to_string(),
            reason: if interrupted_startup_split {
                "interrupted-startup-records-stale-pid-reused-and-old-port-closed".to_string()
            } else {
                "stale-pid-reused-by-unrelated-process-and-old-port-closed".to_string()
            },
            pid: None,
            url: None,
            created: None,
            reused_pid: Some(reused.pid),
            reused_executable: reused.executable,
            record_sha256: evidence,
        };
    }

    InspectionResult {
        status: "terminated".to_string(),
        reason: if interrupted_startup_split {
            "interrupted-startup-records-all-pids-absent-and-ports-closed".to_string()
        } else if !records.is_empty() {
            "exact-scope-pids-absent-and-both-loopbacks-closed".to_string()
        } else {
            "no-runtime-records-or-database".to_string()
        },
        pid: None,
        url: None,
        created: None,
        reused_pid: None,
        reused_executable: None,
        record_sha256: evidence,
    }
}

pub fn inspect_core(spec: &LauncherSpec) -> InspectionResult {
    inspect_core_with(spec, native_os_snapshot, native_tcp_state)
}

#[cfg(windows)]
fn bind_child_to_kill_on_close_job(pid: u32) -> Option<win32::OwnedHandle> {
    use std::mem::{size_of, zeroed};
    use std::ptr::null;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    if pid == 0 {
        return None;
    }
    let job = win32::OwnedHandle::from_raw(unsafe { CreateJobObjectW(null(), null()) })?;
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let set_ok = unsafe {
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if set_ok == 0 {
        return None;
    }
    let proc_handle = win32::OwnedHandle::from_raw(unsafe {
        OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
    })?;
    let assigned = unsafe { AssignProcessToJobObject(job.raw(), proc_handle.raw()) };
    if assigned == 0 {
        return None;
    }
    Some(job)
}

async fn graceful_stop_child(child: &mut tokio::process::Child, rust_serve: bool) {
    if rust_serve {
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(b"shutdown\n").await;
            let _ = stdin.flush().await;
            drop(stdin);
            if tokio::time::timeout(Duration::from_secs(8), child.wait())
                .await
                .is_ok()
            {
                return;
            }
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn wait_child_or_shutdown_signal(
    child: &mut tokio::process::Child,
    rust_serve: bool,
) -> i32 {
    #[cfg(windows)]
    {
        use tokio::signal::windows;
        let mut ctrl_c = windows::ctrl_c().ok();
        let mut ctrl_break = windows::ctrl_break().ok();
        let mut ctrl_close = windows::ctrl_close().ok();
        let mut ctrl_shutdown = windows::ctrl_shutdown().ok();

        async fn recv_opt(sig: &mut Option<windows::CtrlC>) {
            match sig {
                Some(s) => {
                    let _ = s.recv().await;
                }
                None => std::future::pending::<()>().await,
            }
        }
        async fn recv_break(sig: &mut Option<windows::CtrlBreak>) {
            match sig {
                Some(s) => {
                    let _ = s.recv().await;
                }
                None => std::future::pending::<()>().await,
            }
        }
        async fn recv_close(sig: &mut Option<windows::CtrlClose>) {
            match sig {
                Some(s) => {
                    let _ = s.recv().await;
                }
                None => std::future::pending::<()>().await,
            }
        }
        async fn recv_shutdown(sig: &mut Option<windows::CtrlShutdown>) {
            match sig {
                Some(s) => {
                    let _ = s.recv().await;
                }
                None => std::future::pending::<()>().await,
            }
        }

        tokio::select! {
            res = child.wait() => {
                match res {
                    Ok(status) => status.code().unwrap_or(1),
                    Err(_) => 1,
                }
            }
            _ = recv_opt(&mut ctrl_c) => {
                graceful_stop_child(child, rust_serve).await;
                0
            }
            _ = recv_break(&mut ctrl_break) => {
                graceful_stop_child(child, rust_serve).await;
                0
            }
            _ = recv_close(&mut ctrl_close) => {
                graceful_stop_child(child, rust_serve).await;
                0
            }
            _ = recv_shutdown(&mut ctrl_shutdown) => {
                graceful_stop_child(child, rust_serve).await;
                0
            }
        }
    }
    #[cfg(not(windows))]
    {
        tokio::select! {
            res = child.wait() => {
                match res {
                    Ok(status) => status.code().unwrap_or(1),
                    Err(_) => 1,
                }
            }
            _ = tokio::signal::ctrl_c() => {
                graceful_stop_child(child, rust_serve).await;
                0
            }
        }
    }
}

fn append_diagnostic_line(path: &Path, json_line: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{json_line}");
    }
}

fn is_child_still_starting(spec: &LauncherSpec, child_pid: u32) -> bool {
    let ep_lock = PathBuf::from(format!("{}.runtime-lock", spec.endpoint_file));
    let state_lock = PathBuf::from(format!("{}.runtime-lock", spec.state_dir));
    let matches_starting = |p: &Path| {
        read_record_at(p)
            .ok()
            .flatten()
            .is_some_and(|snap| snap.record.pid == child_pid && snap.record.state == "starting")
    };
    matches_starting(&state_lock) && matches_starting(&ep_lock)
}

fn read_stderr_tail(stderr_tail: &Arc<Mutex<String>>) -> String {
    stderr_tail
        .lock()
        .map(|g| {
            let trimmed = g.trim();
            if trimmed.len() > 1500 {
                let mut cut = trimmed.len() - 1500;
                while cut < trimmed.len() && !trimmed.is_char_boundary(cut) {
                    cut += 1;
                }
                trimmed[cut..].to_string()
            } else {
                trimmed.to_string()
            }
        })
        .unwrap_or_default()
}

pub async fn run(args: LaunchArgs) -> i32 {
    let is_start = args.start;
    if is_start {
        crate::serve::normalize_windows_process_priority();
    }
    let mode = if is_start { "--start" } else { "--check" };

    let spec_raw = match fs::read_to_string(&args.spec) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Failed to read launcher spec {:?}: {err}", args.spec);
            return 2;
        }
    };
    let spec: LauncherSpec = match serde_json::from_str(&spec_raw) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Invalid launcher spec JSON: {err}");
            return 2;
        }
    };

    let diag_log = args.diagnostic_log.unwrap_or_else(|| {
        args.spec
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("startup-diagnostic.log")
    });

    if !is_start {
        let inspection = inspect_core(&spec);
        let ok = inspection.status == "running";
        let receipt = LaunchReceipt {
            at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            mode: mode.to_string(),
            inspection,
            started: false,
            readiness_timed_out: false,
        };
        println!("{}", serde_json::to_string(&receipt).unwrap_or_default());
        return if ok { 0 } else { 3 };
    }

    // --start mode
    let before = inspect_core(&spec);
    if before.status != "terminated" {
        let ok = before.status == "running";
        let receipt = LaunchReceipt {
            at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            mode: mode.to_string(),
            inspection: before,
            started: false,
            readiness_timed_out: false,
        };
        let line = serde_json::to_string(&receipt).unwrap_or_default();
        println!("{line}");
        append_diagnostic_line(&diag_log, &line);
        return if ok { 0 } else { 3 };
    }

    let rust_serve = spec.is_rust_serve();
    if rust_serve && !spec.validate_rust_serve_executable() {
        let receipt = LaunchReceipt {
            at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            mode: mode.to_string(),
            inspection: uncertain("rust-serve-executable-mismatch", None),
            started: false,
            readiness_timed_out: false,
        };
        let line = serde_json::to_string(&receipt).unwrap_or_default();
        println!("{line}");
        append_diagnostic_line(&diag_log, &line);
        return 3;
    }
    let mut cmd = Command::new(&spec.node);
    if rust_serve {
        cmd.arg("serve");
    } else {
        for opt in spec.effective_node_options() {
            cmd.arg(opt);
        }
        cmd.arg(&spec.entry);
    }
    cmd.arg("--config")
        .arg(&spec.config_path)
        .arg("--state-dir")
        .arg(&spec.state_dir)
        .arg("--endpoint-file")
        .arg(&spec.endpoint_file);
    if let Some(ref dep) = spec.deployment_file {
        if !dep.trim().is_empty() {
            cmd.arg("--deployment").arg(dep);
        }
    }
    cmd.arg("--recover-terminated")
        .current_dir(&spec.module_root)
        .stdin(if rust_serve { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("Failed to spawn core child process: {err}");
            return 1;
        }
    };
    let child_pid = child.id().unwrap_or(0);
    #[cfg(windows)]
    let _child_job_guard = bind_child_to_kill_on_close_job(child_pid);

    let listening = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listening_clone = Arc::clone(&listening);
    if let Some(mut stdout) = child.stdout.take() {
        tokio::spawn(async move {
            const MAX_LINE_BYTES: usize = 8192;
            let mut chunk = [0u8; 2048];
            let mut line_buf: Vec<u8> = Vec::with_capacity(512);
            let mut skipping_oversized_line = false;

            while let Ok(n) = stdout.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                // After readiness is observed, drain stdout allocation-free to prevent EPIPE.
                if listening_clone.load(std::sync::atomic::Ordering::Acquire) {
                    continue;
                }
                for &b in &chunk[..n] {
                    if b == b'\n' {
                        if !skipping_oversized_line && !line_buf.is_empty() {
                            let line = String::from_utf8_lossy(&line_buf);
                            let trimmed = line.trim_end_matches('\r');
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                                if val.get("event").and_then(|v| v.as_str()) == Some("listening") {
                                    listening_clone
                                        .store(true, std::sync::atomic::Ordering::Release);
                                }
                            }
                        }
                        line_buf.clear();
                        skipping_oversized_line = false;
                    } else if !skipping_oversized_line {
                        if line_buf.len() < MAX_LINE_BYTES {
                            line_buf.push(b);
                        } else {
                            line_buf.clear();
                            skipping_oversized_line = true;
                        }
                    }
                }
            }
        });
    }

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    let stderr_clone = Arc::clone(&stderr_tail);
    let mut stderr_handle = child.stderr.take().map(|mut stderr| {
        tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                if let Ok(mut guard) = stderr_clone.lock() {
                    guard.push_str(&chunk);
                    if guard.len() > 4096 {
                        let cut = guard.len() - 4096;
                        let mut valid_cut = cut;
                        while valid_cut < guard.len() && !guard.is_char_boundary(valid_cut) {
                            valid_cut += 1;
                        }
                        guard.drain(..valid_cut);
                    }
                }
            }
        })
    });

    let readiness_timeout_ms = spec.effective_readiness_timeout_ms();
    let timeout = Duration::from_millis(readiness_timeout_ms);
    let wait_started = Instant::now();
    let deadline = wait_started + timeout;
    let mut exited_early: Option<i32> = None;

    while !listening.load(std::sync::atomic::Ordering::Acquire) && Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                exited_early = Some(status.code().unwrap_or(1));
                break;
            }
            Ok(None) => tokio::time::sleep(Duration::from_millis(50)).await,
            Err(_) => {
                exited_early = Some(1);
                break;
            }
        }
    }

    // Re-check whether the child exited right at the deadline boundary before attributing to timeout.
    if exited_early.is_none() {
        if let Ok(Some(status)) = child.try_wait() {
            exited_early = Some(status.code().unwrap_or(1));
        }
    }

    let inspection = inspect_core(&spec);
    if exited_early.is_none() && inspection.status != "running" {
        if let Ok(Some(status)) = child.try_wait() {
            exited_early = Some(status.code().unwrap_or(1));
        }
    }
    let started = exited_early.is_none()
        && inspection.status == "running"
        && inspection.pid == Some(child_pid);
    // Avoid false-abort race when child finished publishing its listening endpoint right at the
    // deadline boundary before the stdout reader flipped the atomic flag.
    let readiness_timed_out = !started
        && !listening.load(std::sync::atomic::Ordering::Acquire)
        && exited_early.is_none();

    let receipt = LaunchReceipt {
        at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        mode: mode.to_string(),
        inspection: inspection.clone(),
        started,
        readiness_timed_out,
    };
    let receipt_line = serde_json::to_string(&receipt).unwrap_or_default();
    println!("{receipt_line}");
    append_diagnostic_line(&diag_log, &receipt_line);

    if (readiness_timed_out || !started) && exited_early.is_none() {
        let child_still_starting = child_pid != 0 && is_child_still_starting(&spec, child_pid);
        let elapsed_ms = wait_started.elapsed().as_millis() as u64;
        graceful_stop_child(&mut child, rust_serve).await;
        if let Some(h) = stderr_handle.take() {
            let _ = tokio::time::timeout(Duration::from_millis(120), h).await;
        }
        let tail = read_stderr_tail(&stderr_tail);
        let abort_rec = serde_json::json!({
            "at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "mode": "--readiness-abort",
            "pid": child_pid,
            "readiness_timed_out": readiness_timed_out,
            "readiness_timeout_ms": readiness_timeout_ms,
            "elapsed_ms": elapsed_ms,
            "child_still_starting": child_still_starting,
            "inspection_status": inspection.status,
            "inspection_reason": inspection.reason,
            "stderr_tail": tail,
        });
        append_diagnostic_line(&diag_log, &abort_rec.to_string());
        return 3;
    }

    let mut exit_code = if started { 0 } else { 3 };

    let child_exit_code = if let Some(code) = exited_early {
        code
    } else {
        wait_child_or_shutdown_signal(&mut child, rust_serve).await
    };

    if child_exit_code != 0 {
        exit_code = child_exit_code;
        if let Some(h) = stderr_handle.take() {
            let _ = tokio::time::timeout(Duration::from_millis(120), h).await;
        }
        let tail = read_stderr_tail(&stderr_tail);
        let exit_rec = serde_json::json!({
            "at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "mode": "--child-exit",
            "pid": child_pid,
            "exit_code": child_exit_code,
            "stderr_tail": tail,
        });
        append_diagnostic_line(&diag_log, &exit_rec.to_string());
    }

    exit_code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_command_words_identically_to_js() {
        let cmd = r#""C:\Program Files\nodejs\node.exe" --max-old-space-size=384 --max-semi-space-size=8 "C:\dir with space\entry.mjs" --config "C:\a\cfg.json" --recover-terminated"#;
        let words = command_words(cmd).unwrap();
        assert_eq!(
            words,
            vec![
                r"C:\Program Files\nodejs\node.exe",
                "--max-old-space-size=384",
                "--max-semi-space-size=8",
                r"C:\dir with space\entry.mjs",
                "--config",
                r"C:\a\cfg.json",
                "--recover-terminated",
            ]
        );
        assert!(command_words(r#"node.exe "unclosed"#).is_err());
    }

    #[test]
    fn inspect_core_handles_terminated_running_and_stale_pid_reuse() {
        let tmp = std::env::temp_dir().join(format!(
            "comm-core-launch-unit-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("state")).unwrap();
        let node = tmp.join("node.exe");
        let entry = tmp.join("live.mjs");
        let cfg = tmp.join("cfg.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&node, b"fake").unwrap();
        fs::write(&entry, b"fake").unwrap();
        fs::write(&cfg, b"{}").unwrap();

        let canon_tmp = fs::canonicalize(&tmp).unwrap();
        let clean = |p: PathBuf| {
            let s = p.to_string_lossy().to_string();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        };
        let spec = LauncherSpec {
            node: clean(canon_tmp.join("node.exe")),
            module_root: clean(canon_tmp.clone()),
            entry: clean(canon_tmp.join("live.mjs")),
            config_path: clean(canon_tmp.join("cfg.json")),
            state_dir: clean(canon_tmp.join("state")),
            endpoint_file: clean(canon_tmp.join("endpoint.json")),
            user_sid: "S-1-5-21-1000".to_string(),
            mode: None,
            deployment_file: None,
            node_options: None,
            readiness_timeout_ms: Some(5_000),
        };

        // 1) Clean state with no records -> terminated
        let res = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: 1_700_000_000_000,
                    processes: vec![],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res.status, "terminated");
        assert_eq!(res.reason, "no-runtime-records-or-database");

        // 2) Active 3 records + matching process + listening port -> running
        let now_ms = 1_700_000_100_000i64;
        let started_iso = DateTime::from_timestamp_millis(now_ms + 500)
            .unwrap()
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let rec = serde_json::json!({
            "version": 1,
            "state": "listening",
            "pid": 4242,
            "owner_id": "owner-1",
            "started_at": started_iso,
            "url": "http://127.0.0.1:59999/mcp",
            "config_path": spec.config_path,
            "state_dir": spec.state_dir,
            "endpoint_file": spec.endpoint_file,
        })
        .to_string();
        fs::write(&ep, &rec).unwrap();
        fs::write(format!("{}.runtime-lock", spec.endpoint_file), &rec).unwrap();
        fs::write(format!("{}.runtime-lock", spec.state_dir), &rec).unwrap();

        let cmd = format!(
            "\"{}\" --max-old-space-size=384 --max-semi-space-size=8 \"{}\" --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\" --recover-terminated",
            spec.node, spec.entry, spec.config_path, spec.state_dir, spec.endpoint_file
        );

        let running = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: 1_700_000_000_000,
                    processes: vec![OsProcessInfo {
                        pid: 4242,
                        executable: Some(spec.node.clone()),
                        command: Some(cmd.clone()),
                        created_ms: Some(now_ms),
                        owner_sid: Some("S-1-5-21-1000".to_string()),
                    }],
                    listeners: vec![OsListenerInfo {
                        port: 59999,
                        address: "127.0.0.1".to_string(),
                        pid: 4242,
                    }],
                })
            },
            |_port, _host| TcpPortState::Listening,
        );
        assert_eq!(running.status, "running");
        assert_eq!(running.pid, Some(4242));

        // 3) Stale PID reused by unrelated process after reboot -> terminated
        let reused = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: now_ms + 60_000,
                    processes: vec![OsProcessInfo {
                        pid: 4242,
                        executable: Some(r"C:\Windows\System32\svchost.exe".to_string()),
                        command: Some("svchost.exe -k netsvcs".to_string()),
                        created_ms: Some(now_ms + 65_000),
                        owner_sid: Some("S-1-5-18".to_string()),
                    }],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(reused.status, "terminated");
        assert_eq!(reused.reused_pid, Some(4242));

        // 4) Bad-case: explicit "url": null must be rejected as uncertain
        let null_url_rec = serde_json::json!({
            "version": 1,
            "state": "closed",
            "pid": 4242,
            "owner_id": "owner-1",
            "started_at": started_iso,
            "closed_at": started_iso,
            "url": null,
            "config_path": spec.config_path,
            "state_dir": spec.state_dir,
            "endpoint_file": spec.endpoint_file,
        })
        .to_string();
        fs::write(&ep, &null_url_rec).unwrap();
        fs::write(format!("{}.runtime-lock", spec.endpoint_file), &null_url_rec).unwrap();
        fs::write(format!("{}.runtime-lock", spec.state_dir), &null_url_rec).unwrap();
        let bad_null = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: 1_700_000_000_000,
                    processes: vec![],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(bad_null.status, "uncertain");

        // 5) Bad-case: non-existent module_root must be rejected as uncertain
        let mut bad_root_spec = spec.clone();
        bad_root_spec.module_root = format!("{}\\missing-module-root", clean(canon_tmp.clone()));
        let bad_root = inspect_core_with(
            &bad_root_spec,
            |_pids, _ports| panic!("must fail before os_snapshot"),
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(bad_root.status, "uncertain");

        // 6) Rust serve mode command matching & deployment_file verification
        let dep = tmp.join("deploy.json");
        fs::write(&dep, b"{}").unwrap();
        let exe = tmp.join("comm-core.exe");
        fs::write(&exe, b"fake").unwrap();
        let rust_spec = LauncherSpec {
            node: clean(canon_tmp.join("comm-core.exe")),
            module_root: clean(canon_tmp.clone()),
            entry: clean(canon_tmp.join("comm-core.exe")),
            config_path: clean(canon_tmp.join("cfg.json")),
            state_dir: clean(canon_tmp.join("state")),
            endpoint_file: clean(canon_tmp.join("endpoint.json")),
            user_sid: "S-1-5-21-1000".to_string(),
            mode: Some("rust_serve".to_string()),
            deployment_file: Some(clean(canon_tmp.join("deploy.json"))),
            node_options: None,
            readiness_timeout_ms: Some(5_000),
        };
        assert!(rust_spec.is_rust_serve());
        let rust_cmd = format!(
            "\"{}\" serve --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\" --deployment \"{}\" --recover-terminated",
            rust_spec.node,
            rust_spec.config_path,
            rust_spec.state_dir,
            rust_spec.endpoint_file,
            rust_spec.deployment_file.as_ref().unwrap(),
        );
        assert!(matches_command(&rust_cmd, &rust_spec));
        let bad_rust_cmd = format!(
            "\"{}\" facade --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\"",
            rust_spec.node, rust_spec.config_path, rust_spec.state_dir, rust_spec.endpoint_file,
        );
        assert!(!matches_command(&bad_rust_cmd, &rust_spec));

        // 7) Bad-case: rust_serve with node.exe must be rejected (never allow `node.exe serve ...`)
        let mut mismatched_rust_spec = rust_spec.clone();
        mismatched_rust_spec.node = clean(canon_tmp.join("node.exe"));
        assert!(mismatched_rust_spec.is_rust_serve());
        assert!(!mismatched_rust_spec.validate_rust_serve_executable());
        let bad_node_serve_cmd = format!(
            "\"{}\" serve --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\" --deployment \"{}\"",
            mismatched_rust_spec.node,
            mismatched_rust_spec.config_path,
            mismatched_rust_spec.state_dir,
            mismatched_rust_spec.endpoint_file,
            mismatched_rust_spec.deployment_file.as_ref().unwrap(),
        );
        assert!(!matches_command(&bad_node_serve_cmd, &mismatched_rust_spec));
        let bad_rust_inspect = inspect_core_with(
            &mismatched_rust_spec,
            |_pids, _ports| panic!("must fail before os_snapshot"),
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(bad_rust_inspect.status, "uncertain");
        assert_eq!(bad_rust_inspect.reason, "rust-serve-executable-mismatch");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn inspect_core_handles_interrupted_startup_split_fail_closed() {
        let tmp = std::env::temp_dir().join(format!(
            "comm-core-launch-split-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("state")).unwrap();
        let exe = tmp.join("comm-core.exe");
        let cfg = tmp.join("cfg.json");
        let ep = tmp.join("endpoint.json");
        fs::write(&exe, b"fake").unwrap();
        fs::write(&cfg, b"{}").unwrap();

        let canon_tmp = fs::canonicalize(&tmp).unwrap();
        let clean = |p: PathBuf| {
            let s = p.to_string_lossy().to_string();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        };
        let spec = LauncherSpec {
            node: clean(canon_tmp.join("comm-core.exe")),
            module_root: clean(canon_tmp.clone()),
            entry: clean(canon_tmp.join("comm-core.exe")),
            config_path: clean(canon_tmp.join("cfg.json")),
            state_dir: clean(canon_tmp.join("state")),
            endpoint_file: clean(canon_tmp.join("endpoint.json")),
            user_sid: "S-1-5-21-1000".to_string(),
            mode: Some("rust_serve".to_string()),
            deployment_file: None,
            node_options: None,
            readiness_timeout_ms: Some(5_000),
        };
        let ep_lock_path = format!("{}.runtime-lock", spec.endpoint_file);
        let state_lock_path = format!("{}.runtime-lock", spec.state_dir);

        let old_ms = 1_700_000_100_000i64;
        let new_ms = 1_700_200_100_000i64;
        let old_iso = DateTime::from_timestamp_millis(old_ms)
            .unwrap()
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let new_iso = DateTime::from_timestamp_millis(new_ms)
            .unwrap()
            .to_rfc3339_opts(SecondsFormat::Millis, true);

        let old_listening = serde_json::json!({
            "version": 1,
            "state": "listening",
            "pid": 12756,
            "owner_id": "owner-old-12756",
            "started_at": old_iso,
            "url": "http://127.0.0.1:61507/mcp",
            "config_path": spec.config_path,
            "state_dir": spec.state_dir,
            "endpoint_file": spec.endpoint_file,
        })
        .to_string();
        let new_starting = serde_json::json!({
            "version": 1,
            "state": "starting",
            "pid": 13052,
            "owner_id": "owner-new-13052",
            "started_at": new_iso,
            "config_path": spec.config_path,
            "state_dir": spec.state_dir,
            "endpoint_file": spec.endpoint_file,
        })
        .to_string();

        // Case 1 (exact 2026-12-23 rapid-reboot incident shape):
        // old listening endpoint.json + paired new starting locks, both PIDs absent & port closed -> terminated
        fs::write(&ep, &old_listening).unwrap();
        fs::write(&ep_lock_path, &new_starting).unwrap();
        fs::write(&state_lock_path, &new_starting).unwrap();
        let mut queried_pids: Vec<Vec<u32>> = Vec::new();
        let res_dead = inspect_core_with(
            &spec,
            |pids, _ports| {
                queried_pids.push(pids.to_vec());
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: vec![],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_dead.status, "terminated", "res={res_dead:?}");
        assert_eq!(
            res_dead.reason,
            "interrupted-startup-records-all-pids-absent-and-ports-closed"
        );
        assert!(queried_pids[0].contains(&12756) && queried_pids[0].contains(&13052));

        // Case 2: Both PIDs reused by unrelated processes after reboot -> terminated
        let res_reused = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: vec![
                        OsProcessInfo {
                            pid: 12756,
                            executable: Some(r"C:\Windows\System32\svchost.exe".to_string()),
                            command: Some("svchost.exe -k netsvcs".to_string()),
                            created_ms: Some(new_ms + 65_000),
                            owner_sid: Some("S-1-5-18".to_string()),
                        },
                        OsProcessInfo {
                            pid: 13052,
                            executable: Some(r"C:\Windows\System32\RuntimeBroker.exe".to_string()),
                            command: Some("RuntimeBroker.exe -Embedding".to_string()),
                            created_ms: Some(new_ms + 66_000),
                            owner_sid: Some("S-1-5-21-1000".to_string()),
                        },
                    ],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_reused.status, "terminated", "res={res_reused:?}");
        assert_eq!(
            res_reused.reason,
            "interrupted-startup-records-stale-pid-reused-and-old-port-closed"
        );
        assert_eq!(res_reused.reused_pid, Some(12756));

        // Case 3 (Fail-Closed): new starting PID 13052 is still alive -> MUST remain uncertain!
        let res_new_alive = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: old_ms - 10_000,
                    processes: vec![OsProcessInfo {
                        pid: 13052,
                        executable: Some(spec.node.clone()),
                        command: Some(format!(
                            "\"{}\" serve --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\" --recover-terminated",
                            spec.node, spec.config_path, spec.state_dir, spec.endpoint_file
                        )),
                        created_ms: Some(new_ms - 100),
                        owner_sid: Some("S-1-5-21-1000".to_string()),
                    }],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_new_alive.status, "uncertain");
        assert_eq!(res_new_alive.reason, "incomplete-active-identity");

        // Case 4 (Fail-Closed): old listening PID 12756 is still alive -> MUST remain uncertain!
        let res_old_alive = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: old_ms - 10_000,
                    processes: vec![OsProcessInfo {
                        pid: 12756,
                        executable: Some(spec.node.clone()),
                        command: Some(format!(
                            "\"{}\" serve --config \"{}\" --state-dir \"{}\" --endpoint-file \"{}\"",
                            spec.node, spec.config_path, spec.state_dir, spec.endpoint_file
                        )),
                        created_ms: Some(old_ms - 100),
                        owner_sid: Some("S-1-5-21-1000".to_string()),
                    }],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_old_alive.status, "uncertain");
        assert_eq!(res_old_alive.reason, "incomplete-active-identity");

        // Case 5 (Fail-Closed): both PIDs absent, but active TCP probe shows old port not Closed -> uncertain
        let res_port_open = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: vec![],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Listening,
        );
        assert_eq!(res_port_open.status, "uncertain");
        assert_eq!(res_port_open.reason, "old-port-not-confirmed-closed");

        // Case 6 (Fail-Closed): process appears between first snapshot and recheck -> uncertain
        let mut snap_calls = 0usize;
        let res_race = inspect_core_with(
            &spec,
            |_pids, _ports| {
                snap_calls += 1;
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: if snap_calls == 1 {
                        vec![]
                    } else {
                        vec![OsProcessInfo {
                            pid: 13052,
                            executable: Some(r"C:\Windows\System32\svchost.exe".to_string()),
                            command: Some("svchost.exe".to_string()),
                            created_ms: Some(new_ms + 65_000),
                            owner_sid: Some("S-1-5-18".to_string()),
                        }]
                    },
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_race.status, "uncertain");
        assert_eq!(res_race.reason, "identity-changed-during-inspection");

        // Case 7: Crash between step 1 (state_lock=starting) and step 2 (ep_lock still old listening) -> terminated
        fs::write(&ep, &old_listening).unwrap();
        fs::write(&ep_lock_path, &old_listening).unwrap();
        fs::write(&state_lock_path, &new_starting).unwrap();
        let res_half = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: vec![],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_half.status, "terminated", "res={res_half:?}");
        assert_eq!(
            res_half.reason,
            "interrupted-startup-records-all-pids-absent-and-ports-closed"
        );

        // Case 8 (Fail-Closed): conflicting dual-listening owners must NEVER be relaxed
        let second_listening = serde_json::json!({
            "version": 1,
            "state": "listening",
            "pid": 13052,
            "owner_id": "owner-new-13052",
            "started_at": new_iso,
            "url": "http://127.0.0.1:61507/mcp",
            "config_path": spec.config_path,
            "state_dir": spec.state_dir,
            "endpoint_file": spec.endpoint_file,
        })
        .to_string();
        fs::write(&ep, &old_listening).unwrap();
        fs::write(&ep_lock_path, &second_listening).unwrap();
        fs::write(&state_lock_path, &second_listening).unwrap();
        let res_dual_listen = inspect_core_with(
            &spec,
            |_pids, _ports| panic!("conflicting listening owners must reject before os_snapshot"),
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_dual_listen.status, "uncertain");
        assert_eq!(res_dual_listen.reason, "scope-or-record-unreadable");

        // Case 9 (Fail-Closed): reversed states (state_lock=listening, ep_lock=starting) must reject
        fs::write(&ep, &old_listening).unwrap();
        fs::write(&ep_lock_path, &new_starting).unwrap();
        fs::write(&state_lock_path, &old_listening).unwrap();
        let res_reversed = inspect_core_with(
            &spec,
            |_pids, _ports| panic!("reversed lock states must reject before os_snapshot"),
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_reversed.status, "uncertain");
        assert_eq!(res_reversed.reason, "scope-or-record-unreadable");

        // Case 10 (Fail-Closed): AccessDenied placeholder (None metadata) MUST stay uncertain on
        // same boot, and only recover after physical reboot proof.
        fs::write(&ep, &old_listening).unwrap();
        fs::write(&ep_lock_path, &new_starting).unwrap();
        fs::write(&state_lock_path, &new_starting).unwrap();
        let access_denied_proc = OsProcessInfo {
            pid: 13052,
            executable: None,
            command: None,
            created_ms: None,
            owner_sid: None,
        };
        let res_denied_same_boot = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: old_ms - 10_000,
                    processes: vec![access_denied_proc.clone()],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_denied_same_boot.status, "uncertain");
        assert_eq!(res_denied_same_boot.reason, "incomplete-active-identity");

        let res_denied_after_reboot = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: new_ms + 60_000,
                    processes: vec![access_denied_proc.clone()],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_denied_after_reboot.status, "terminated");
        assert_eq!(res_denied_after_reboot.reused_pid, Some(13052));

        // Case 11 (Fail-Closed): owner_sid == None with created_ms on same boot and no exe/cmd
        // must NOT misclassify as diff_owner == true.
        let unknown_owner_same_boot = OsProcessInfo {
            pid: 13052,
            executable: None,
            command: None,
            created_ms: Some(new_ms + 30_000),
            owner_sid: None,
        };
        let res_unknown_owner = inspect_core_with(
            &spec,
            |_pids, _ports| {
                Ok(OsSnapshot {
                    user_sid: Some("S-1-5-21-1000".to_string()),
                    boot_time_ms: old_ms - 10_000,
                    processes: vec![unknown_owner_same_boot.clone()],
                    listeners: vec![],
                })
            },
            |_port, _host| TcpPortState::Closed,
        );
        assert_eq!(res_unknown_owner.status, "uncertain");
        assert_eq!(res_unknown_owner.reason, "incomplete-active-identity");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn native_tcp_state_handles_ipv6_loopback_without_bracket_error() {
        assert_eq!(
            resolve_tcp_probe_addr(8080, "::1"),
            Some("[::1]:8080".parse().unwrap())
        );
        assert_eq!(
            resolve_tcp_probe_addr(8080, "[::1]"),
            Some("[::1]:8080".parse().unwrap())
        );
        assert_eq!(
            resolve_tcp_probe_addr(8080, "localhost"),
            Some("127.0.0.1:8080".parse().unwrap())
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(native_tcp_state(port, "127.0.0.1"), TcpPortState::Listening);
        drop(listener);
        assert_eq!(native_tcp_state(port, "127.0.0.1"), TcpPortState::Closed);
    }
}
