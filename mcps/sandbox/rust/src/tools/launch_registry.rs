use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_RECORD_BYTES: u64 = 1024 * 1024;
const MAX_LEGACY_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum TaskStatus {
    Running,
    Done,
    Failed,
}

impl TaskStatus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProcessIdentity {
    pub pid: u32,
    pub start_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LaunchTask {
    pub id: String,
    pub pid: u32,
    pub command: String,
    pub cwd: PathBuf,
    pub stdout_log: PathBuf,
    pub stderr_log: PathBuf,
    pub start_time: u64,
    pub status: TaskStatus,
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_identity: Option<ProcessIdentity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spec_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_marker_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_pid_since_ms: Option<u64>,
    #[serde(rename = "reservationMB", skip_serializing_if = "Option::is_none")]
    pub reservation_mb: Option<u64>,
    #[serde(rename = "maxMemoryMB", skip_serializing_if = "Option::is_none")]
    pub max_memory_mb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_metadata_path: Option<PathBuf>,
    #[serde(rename = "peakMemoryMB", skip_serializing_if = "Option::is_none")]
    pub peak_memory_mb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_limit_hit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_start_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_control_path: Option<PathBuf>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl LaunchTask {
    pub(super) fn owner(&self) -> &str {
        self.owner_id
            .as_deref()
            .filter(|owner| !trim_owner(owner).is_empty())
            .unwrap_or("global")
    }

    pub(super) fn started_at(&self) -> u64 {
        self.created_at_ms.unwrap_or(self.start_time)
    }

    pub(super) fn reservation(&self) -> u64 {
        self.reservation_mb
            .filter(|value| *value > 0)
            .unwrap_or(256)
    }

    fn is_deleted(&self) -> bool {
        self.extra.get("deleted") == Some(&Value::Bool(true))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExitMarker {
    pub launch_token: Option<String>,
    pub pid: Option<u32>,
    pub done: bool,
    pub exit_code: Option<i64>,
    pub signal: Option<String>,
    pub error: Option<String>,
    pub started_at_ms: Option<u64>,
    pub finished_at_ms: Option<u64>,
    pub peak_memory_bytes: Option<u64>,
    pub memory_limit_hit: Option<bool>,
}

impl ExitMarker {
    pub(super) fn read(task: &LaunchTask, now: u64) -> Option<Self> {
        let record: Value = read_json(task.exit_marker_path.as_deref()?).ok()?;
        let exit_code_present = record.get("exitCode").is_some();
        let marker: Self = serde_json::from_value(record).ok()?;
        if !marker.done {
            return None;
        }
        if let Some(token) = &task.launch_token {
            let (started, finished) = (marker.started_at_ms?, marker.finished_at_ms?);
            if marker.launch_token.as_ref() != Some(token)
                || marker.pid != Some(task.pid)
                || started < task.started_at()
                || finished < started
                || finished > now
                || !exit_code_present
                || (marker.exit_code == Some(0)
                    && (marker.error.is_some()
                        || marker.signal.is_some()
                        || marker.memory_limit_hit == Some(true)))
            {
                return None;
            }
        }
        Some(marker)
    }
}

pub(super) struct Registry {
    root: PathBuf,
}

#[derive(Default)]
pub(super) struct RecoveryScan {
    pub ignored_historical: usize,
    pub fault: Option<String>,
}

#[derive(Default)]
pub(super) struct LegacyRows(Option<io::Result<Vec<Value>>>);

impl Registry {
    pub(super) fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn task_path(&self, id: &str) -> PathBuf {
        self.root.join("tasks").join(task_file_name(id))
    }

    pub(super) fn scan(
        &self,
        boot_started: Option<u64>,
        mut accept: impl FnMut(LaunchTask, Option<usize>),
    ) -> RecoveryScan {
        let mut snapshot = RecoveryScan::default();
        let mut authoritative = HashSet::new();
        let legacy_exists = !matches!(
            fs::metadata(self.root.join("registry.json")),
            Err(error) if error.kind() == io::ErrorKind::NotFound
        );
        match fs::read_dir(self.root.join("tasks")) {
            Ok(entries) => {
                for entry in entries {
                    let entry = match entry {
                        Ok(entry) => entry,
                        Err(error) => {
                            snapshot.fault.get_or_insert_with(|| error.to_string());
                            continue;
                        }
                    };
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.ends_with(".json") {
                        continue;
                    }
                    let Ok(kind) = entry.file_type() else {
                        if legacy_exists {
                            authoritative.insert(file_key(&name));
                        }
                        snapshot
                            .fault
                            .get_or_insert_with(|| format!("cannot stat {name}"));
                        continue;
                    };
                    if !kind.is_file() {
                        continue;
                    }
                    let key = file_key(&name);
                    if legacy_exists {
                        authoritative.insert(key.clone());
                    }
                    match read_task_file(&entry.path(), boot_started) {
                        Ok(TaskFile::HistoricalZero) => snapshot.ignored_historical += 1,
                        Ok(TaskFile::Tombstone(id)) if file_key(&task_file_name(&id)) == key => {}
                        Ok(TaskFile::Task(task)) if file_key(&task_file_name(&task.id)) == key => {
                            accept(task, None)
                        }
                        Ok(_) => {
                            snapshot.fault.get_or_insert_with(|| {
                                format!("launch record id does not match {name}")
                            });
                        }
                        Err(error) => {
                            snapshot
                                .fault
                                .get_or_insert_with(|| format!("{name}: {error}"));
                        }
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                snapshot.fault = Some(format!("launch tasks directory: {error}"));
                return snapshot;
            }
        }
        if !legacy_exists {
            return snapshot;
        }
        match self.read_legacy() {
            Ok(rows) => {
                for (index, row) in rows.into_iter().enumerate() {
                    if row
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| authoritative.contains(&file_key(&task_file_name(id))))
                    {
                        continue;
                    }
                    match serde_json::from_value::<LaunchTask>(row) {
                        Ok(task) if !task.id.is_empty() && !task.is_deleted() => {
                            accept(task, Some(index));
                        }
                        _ => {
                            snapshot
                                .fault
                                .get_or_insert_with(|| "invalid launch registry.json row".into());
                        }
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                snapshot
                    .fault
                    .get_or_insert_with(|| format!("launch registry.json: {error}"));
            }
        }
        snapshot
    }

    fn read_legacy(&self) -> io::Result<Vec<Value>> {
        let bytes = read_bounded(
            &File::open(self.root.join("registry.json"))?,
            MAX_LEGACY_BYTES,
        )?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub(super) fn load_finished(
        &self,
        id: &str,
        legacy_row: Option<usize>,
        legacy_rows: &mut LegacyRows,
    ) -> io::Result<LaunchTask> {
        let path = self.task_path(id);
        let task = if let Some(row) = legacy_row {
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
                Ok(_) => return Err(io::Error::other("a current launch record shadows history")),
            }
            let rows = legacy_rows
                .0
                .get_or_insert_with(|| self.read_legacy())
                .as_ref()
                .map_err(|error| io::Error::new(error.kind(), error.to_string()))?;
            let row = rows
                .get(row)
                .ok_or_else(|| io::Error::other("missing launch registry.json row"))?;
            LaunchTask::deserialize(row)?
        } else {
            if !fs::symlink_metadata(&path)?.is_file() {
                return Err(io::Error::other("launch record is not a regular file"));
            }
            match read_task_file(&path, None)? {
                TaskFile::Task(task) => task,
                _ => return Err(io::Error::other("launch record is no longer available")),
            }
        };
        if task.id != id || task.status == TaskStatus::Running || task.is_deleted() {
            return Err(io::Error::other(
                "launch record id or terminal state changed",
            ));
        }
        Ok(task)
    }

    pub(super) fn save(&self, task: &LaunchTask) -> io::Result<()> {
        let path = self.checked_write_path(task)?;
        write_json_atomic(&path, task)
    }

    pub(super) fn tombstone(&self, task: &LaunchTask, now: u64) -> io::Result<()> {
        let path = self.checked_write_path(task)?;
        write_json_atomic(
            &path,
            &json!({"id": task.id, "deleted": true, "deletedAtMs": now}),
        )
    }

    fn checked_write_path(&self, task: &LaunchTask) -> io::Result<PathBuf> {
        let path = self.task_path(&task.id);
        match read_json::<LaunchTask>(&path) {
            Ok(current)
                if current.id == task.id
                    && current.owner_id == task.owner_id
                    && current.launch_token == task.launch_token
                    && current.pid == task.pid
                    && (current.process_identity.is_none()
                        || current.process_identity == task.process_identity)
                    && (current.native_start_id.is_none()
                        || current.native_start_id == task.native_start_id)
                    && (current.status == TaskStatus::Running || current.status == task.status)
                    && current.extra.get("sign") == task.extra.get("sign") =>
            {
                Ok(path)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(path),
            Ok(_) => Err(io::Error::other(
                "existing launch identity or owner differs",
            )),
            Err(error) => Err(error),
        }
    }
}

enum TaskFile {
    Task(LaunchTask),
    Tombstone(String),
    HistoricalZero,
}

#[derive(Deserialize)]
struct Tombstone {
    id: String,
    deleted: bool,
}

fn read_task_file(path: &Path, boot_started: Option<u64>) -> io::Result<TaskFile> {
    let file = File::open(path)?;
    let bytes = read_bounded(&file, MAX_RECORD_BYTES)?;
    if bytes.first() == Some(&0) {
        let metadata = file.metadata()?;
        if is_historical_zero(
            &bytes,
            metadata.created().ok().and_then(epoch_ms),
            metadata.modified().ok().and_then(epoch_ms),
            boot_started,
        ) {
            return Ok(TaskFile::HistoricalZero);
        }
    }
    match serde_json::from_slice::<LaunchTask>(&bytes) {
        Ok(task) if task.id.is_empty() => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing task id",
        )),
        Ok(task) if task.is_deleted() => Ok(TaskFile::Tombstone(task.id)),
        Ok(task) => Ok(TaskFile::Task(task)),
        Err(error) => match serde_json::from_slice::<Tombstone>(&bytes) {
            Ok(tombstone) if tombstone.deleted && !tombstone.id.is_empty() => {
                Ok(TaskFile::Tombstone(tombstone.id))
            }
            _ => Err(error.into()),
        },
    }
}

fn epoch_ms(time: SystemTime) -> Option<u64> {
    u64::try_from(time.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
}

fn is_historical_zero(
    bytes: &[u8],
    created: Option<u64>,
    modified: Option<u64>,
    boot_started: Option<u64>,
) -> bool {
    let Some(cutoff) = boot_started.and_then(|boot| boot.checked_sub(60_000)) else {
        return false;
    };
    created.is_some_and(|time| time > 0 && time < cutoff)
        && modified.is_some_and(|time| time > 0 && time < cutoff)
        && !bytes.is_empty()
        && bytes.iter().all(|byte| *byte == 0)
}

fn task_file_name(id: &str) -> String {
    let safe: String = id
        .chars()
        .map(|part| {
            if part.is_ascii_alphanumeric() || matches!(part, '.' | '_' | '-') {
                part
            } else {
                '_'
            }
        })
        .collect();
    format!("{}.json", if safe.is_empty() { "unknown" } else { &safe })
}

fn file_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_ascii_lowercase()
    } else {
        name.to_owned()
    }
}

pub(super) fn command_hash(command: &str, cwd: &Path) -> String {
    let mut hash = Sha256::new();
    hash.update(command.as_bytes());
    hash.update([0]);
    hash.update(cwd.to_string_lossy().as_bytes());
    format!("{:x}", hash.finalize())
}

pub(super) fn trim_owner(owner: &str) -> &str {
    owner.trim_matches(|letter| {
        matches!(letter,
        '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn read_bounded(file: &File, max: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "launch record too large",
        ));
    }
    Ok(bytes)
}

pub(super) fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<T> {
    let bytes = read_bounded(&File::open(path)?, MAX_RECORD_BYTES)?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub(super) fn write_json_atomic(path: &Path, value: &impl Serialize) -> io::Result<()> {
    write_atomic(path, &serde_json::to_vec_pretty(value)?)
}

pub(super) fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing launch directory"))?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".launch-tmp-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_records_require_both_preboot_timestamps() {
        let old = Some(500);
        let boot = Some(100_000);
        assert!(is_historical_zero(&[0, 0], old, old, boot));
        assert!(!is_historical_zero(&[], old, old, boot));
        assert!(!is_historical_zero(&[0, 1], old, old, boot));
        assert!(!is_historical_zero(&[0, 0], old, Some(40_000), boot));
        assert!(!is_historical_zero(&[0, 0], None, old, boot));
        assert!(!is_historical_zero(&[0, 0], old, old, None));
    }
}
