use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_RECORD_BYTES: u64 = 1024 * 1024;
const MAX_LEGACY_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SCAN_CACHE_BYTES: u64 = 32 * 1024 * 1024;
const SCAN_CACHE_VERSION: u32 = 1;
const SCAN_CACHE_FILE_NAME: &str = ".finished-scan-cache.v1.json";
const PARALLEL_SCAN_THRESHOLD: usize = 64;
const MAX_SCAN_THREADS: usize = 4;
#[cfg(windows)]
const WINDOWS_TO_UNIX_EPOCH_100NS: u64 = 116_444_736_000_000_000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_receipt_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_event: Option<super::launch_events::LaunchTerminalEventConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_event_delivery: Option<super::launch_events::TerminalEventDelivery>,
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

#[cfg(test)]
#[derive(Default)]
pub(super) struct RecoveryScan {
    #[allow(dead_code)]
    pub ignored_historical: usize,
    pub fault: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct FileStamp {
    pub size: u64,
    pub ctime_100ns: u64,
    pub mtime_100ns: u64,
    pub created_ms: Option<u64>,
    pub modified_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum CachedKind {
    Finished {
        id: String,
        owner: String,
        preview: String,
        duration: Option<u64>,
        status: TaskStatus,
        pid: u32,
        fingerprint_hex: String,
    },
    Tombstone {
        id: String,
        fingerprint_hex: String,
    },
    HistoricalZero,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedEntry {
    pub file_name: String,
    pub size: u64,
    pub ctime_100ns: u64,
    pub mtime_100ns: u64,
    pub kind: CachedKind,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanCacheFile {
    version: u32,
    #[serde(default)]
    written_at_ms: u64,
    entries: Vec<CachedEntry>,
}

#[derive(Clone, Debug)]
pub(super) struct CachedCheck {
    pub entry: CachedEntry,
    pub scan_epoch: u64,
    pub snapshot_seq: u64,
    pub transient_retries: u8,
}

#[derive(Debug)]
pub(super) enum VerifyFailure {
    TransientIo(String),
    Drift(String),
}

pub(super) enum RecoveryItem {
    Task {
        task: LaunchTask,
        legacy_row: Option<usize>,
        fingerprint: [u8; 32],
    },
    CachedFinished {
        id: String,
        owner: String,
        preview: String,
        duration: Option<u64>,
        status: TaskStatus,
        pid: u32,
        fingerprint: [u8; 32],
    },
}

#[derive(Default)]
pub(super) struct RecoveryBatch {
    pub items: Vec<RecoveryItem>,
    pub ignored_historical: usize,
    pub fault: Option<String>,
    pub cache_hits: Vec<CachedCheck>,
    pub cache_to_write: Option<Vec<CachedEntry>>,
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

    pub(super) fn event_receipt_path(&self, id: &str) -> PathBuf {
        event_receipt_path_in(&self.root, id)
    }

    pub(super) fn scan_cache_path(&self) -> PathBuf {
        self.root.join(SCAN_CACHE_FILE_NAME)
    }

    pub(super) fn write_scan_cache(&self, entries: &[CachedEntry], written_at_ms: u64) {
        if entries.is_empty() {
            self.invalidate_scan_cache();
            return;
        }
        let payload = ScanCacheFile {
            version: SCAN_CACHE_VERSION,
            written_at_ms,
            entries: entries.to_vec(),
        };
        let Ok(bytes) = serde_json::to_vec(&payload) else {
            return;
        };
        let target = self.scan_cache_path();
        let _ = write_atomic(&target, &bytes);
    }

    pub(super) fn invalidate_scan_cache(&self) {
        let path = self.scan_cache_path();
        let _ = retry_win_transient_io(|| match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        });
    }

    fn load_scan_cache(&self) -> (HashMap<String, CachedEntry>, Option<u64>) {
        let path = self.scan_cache_path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            return (HashMap::new(), None);
        };
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return (HashMap::new(), None);
        }
        let Ok(file) = File::open(&path) else {
            return (HashMap::new(), None);
        };
        let Ok(bytes) = read_bounded(&file, MAX_SCAN_CACHE_BYTES) else {
            return (HashMap::new(), None);
        };
        let Ok(parsed) = serde_json::from_slice::<ScanCacheFile>(&bytes) else {
            return (HashMap::new(), None);
        };
        if parsed.version != SCAN_CACHE_VERSION {
            return (HashMap::new(), None);
        }
        let written_at = (parsed.written_at_ms > 0).then_some(parsed.written_at_ms);
        let mut map = HashMap::with_capacity(parsed.entries.len());
        for entry in parsed.entries {
            if !is_valid_cached_entry(&entry) {
                continue;
            }
            map.insert(file_key(&entry.file_name), entry);
        }
        (map, written_at)
    }

    /// 兼容原测试及外部直调的无缓存全量扫描（不读取/不写入派生缓存）。
    #[cfg(test)]
    pub(super) fn scan(
        &self,
        boot_started: Option<u64>,
        mut accept: impl FnMut(LaunchTask, Option<usize>),
    ) -> RecoveryScan {
        let batch = self.scan_internal(boot_started, false, 0, 0, |_, _| (String::new(), None));
        for item in batch.items {
            if let RecoveryItem::Task {
                task, legacy_row, ..
            } = item
            {
                accept(task, legacy_row);
            }
        }
        RecoveryScan {
            ignored_historical: batch.ignored_historical,
            fault: batch.fault,
        }
    }

    /// 锁外冷恢复扫描：
    /// - 仅对 `mtime/ctime` 均严格早于 `min(boot_started, cache_written_at) - 60_000ms` 的开机前已确认终态/tombstone/全零文件启用派生缓存；
    /// - `use_cache == false` 时跳过派生缓存读取并强制全量实读（用于漂移后熔断自愈）；
    /// - 缓存绝不作为存活、所有权或清除证据；所有缓存命中均携带 `(scan_epoch, snapshot_seq)` 交后台无锁验真；
    /// - 未命中缓存的文件超过阈值后自动使用最多 4 线程并行读取，并直接对原字节计算 SHA-256（零重复 JSON 序列化）。
    pub(super) fn scan_for_recovery(
        &self,
        boot_started: Option<u64>,
        use_cache: bool,
        scan_epoch: u64,
        snapshot_seq: u64,
        summarize: impl Fn(&str, &LaunchTask) -> (String, Option<u64>) + Sync,
    ) -> RecoveryBatch {
        self.scan_internal(boot_started, use_cache, scan_epoch, snapshot_seq, summarize)
    }

    fn scan_internal(
        &self,
        boot_started: Option<u64>,
        use_cache: bool,
        scan_epoch: u64,
        snapshot_seq: u64,
        summarize: impl Fn(&str, &LaunchTask) -> (String, Option<u64>) + Sync,
    ) -> RecoveryBatch {
        let mut batch = RecoveryBatch::default();
        let mut authoritative = HashSet::new();
        let legacy_exists = !matches!(
            fs::metadata(self.root.join("registry.json")),
            Err(error) if error.kind() == io::ErrorKind::NotFound
        );
        let (cache_map, cache_written_at) = if use_cache && boot_started.is_some() {
            self.load_scan_cache()
        } else {
            (HashMap::new(), None)
        };
        let cache_bound_ms = match (boot_started, cache_written_at) {
            (Some(boot), Some(written)) => Some(boot.min(written)),
            (Some(boot), None) => Some(boot),
            (None, _) => None,
        };

        struct PendingRead {
            name: String,
            key: String,
            path: PathBuf,
            allow_cache: bool,
        }

        let mut pending: Vec<PendingRead> = Vec::new();
        let mut next_cache: Vec<CachedEntry> = Vec::new();
        let mut cache_changed = false;

        match fs::read_dir(self.root.join("tasks")) {
            Ok(entries) => {
                for entry in entries {
                    let entry = match entry {
                        Ok(entry) => entry,
                        Err(error) => {
                            batch.fault.get_or_insert_with(|| error.to_string());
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
                        batch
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
                    let meta = entry.metadata().ok();
                    let is_reparse = meta.as_ref().is_some_and(is_reparse_or_symlink);
                    let stamp = meta.as_ref().and_then(file_stamp_from_metadata);

                    if use_cache && !is_reparse {
                        if let Some(ref st) = stamp {
                            if is_preboot_stamp(st, cache_bound_ms) {
                                if let Some(cached) = cache_map.get(&key) {
                                    if cached.file_name == name
                                        && cached.size == st.size
                                        && cached.ctime_100ns == st.ctime_100ns
                                        && cached.mtime_100ns == st.mtime_100ns
                                    {
                                        match &cached.kind {
                                            CachedKind::Finished {
                                                id,
                                                owner,
                                                preview,
                                                duration,
                                                status,
                                                pid,
                                                fingerprint_hex,
                                            } => {
                                                if let Some(fp) = hex_decode_32(fingerprint_hex) {
                                                    batch.items.push(RecoveryItem::CachedFinished {
                                                        id: id.clone(),
                                                        owner: owner.clone(),
                                                        preview: preview.clone(),
                                                        duration: *duration,
                                                        status: *status,
                                                        pid: *pid,
                                                        fingerprint: fp,
                                                    });
                                                    batch.cache_hits.push(CachedCheck {
                                                        entry: cached.clone(),
                                                        scan_epoch,
                                                        snapshot_seq,
                                                        transient_retries: 0,
                                                    });
                                                    next_cache.push(cached.clone());
                                                    continue;
                                                }
                                            }
                                            CachedKind::Tombstone { .. } => {
                                                batch.cache_hits.push(CachedCheck {
                                                    entry: cached.clone(),
                                                    scan_epoch,
                                                    snapshot_seq,
                                                    transient_retries: 0,
                                                });
                                                next_cache.push(cached.clone());
                                                continue;
                                            }
                                            CachedKind::HistoricalZero => {
                                                batch.ignored_historical += 1;
                                                batch.cache_hits.push(CachedCheck {
                                                    entry: cached.clone(),
                                                    scan_epoch,
                                                    snapshot_seq,
                                                    transient_retries: 0,
                                                });
                                                next_cache.push(cached.clone());
                                                continue;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    pending.push(PendingRead {
                        name,
                        key,
                        path: entry.path(),
                        allow_cache: !is_reparse,
                    });
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                batch.fault = Some(format!("launch tasks directory: {error}"));
                return batch;
            }
        }

        enum DiskOutcome {
            HistoricalZero(Option<CachedEntry>),
            Tombstone(Option<CachedEntry>),
            Task {
                task: LaunchTask,
                fingerprint: [u8; 32],
                cached: Option<CachedEntry>,
            },
            Fault(String),
        }

        let process_one = |item: &PendingRead| -> DiskOutcome {
            match read_task_file(&item.path, boot_started) {
                Ok((TaskFile::HistoricalZero, _, handle_stamp)) => {
                    let cached = handle_stamp
                        .as_ref()
                        .filter(|st| {
                            use_cache
                                && item.allow_cache
                                && st.size > 0
                                && st.size <= MAX_RECORD_BYTES
                                && is_preboot_stamp(st, boot_started)
                        })
                        .map(|st| CachedEntry {
                            file_name: item.name.clone(),
                            size: st.size,
                            ctime_100ns: st.ctime_100ns,
                            mtime_100ns: st.mtime_100ns,
                            kind: CachedKind::HistoricalZero,
                        });
                    DiskOutcome::HistoricalZero(cached)
                }
                Ok((TaskFile::Tombstone(id), fp, handle_stamp))
                    if file_key(&task_file_name(&id)) == item.key =>
                {
                    let cached = handle_stamp
                        .as_ref()
                        .filter(|st| {
                            use_cache && item.allow_cache && is_preboot_stamp(st, boot_started)
                        })
                        .map(|st| CachedEntry {
                            file_name: item.name.clone(),
                            size: st.size,
                            ctime_100ns: st.ctime_100ns,
                            mtime_100ns: st.mtime_100ns,
                            kind: CachedKind::Tombstone {
                                id,
                                fingerprint_hex: hex_encode_32(&fp),
                            },
                        });
                    DiskOutcome::Tombstone(cached)
                }
                Ok((TaskFile::Task(task), fp, handle_stamp))
                    if file_key(&task_file_name(&task.id)) == item.key =>
                {
                    let cached = if use_cache
                        && item.allow_cache
                        && task.status != TaskStatus::Running
                        && !super::launch_events::needs_delivery(&task)
                    {
                        handle_stamp
                            .as_ref()
                            .filter(|st| is_preboot_stamp(st, boot_started))
                            .map(|st| {
                                let (preview, duration) = summarize(&item.name, &task);
                                CachedEntry {
                                    file_name: item.name.clone(),
                                    size: st.size,
                                    ctime_100ns: st.ctime_100ns,
                                    mtime_100ns: st.mtime_100ns,
                                    kind: CachedKind::Finished {
                                        id: task.id.clone(),
                                        owner: task.owner().to_owned(),
                                        preview,
                                        duration,
                                        status: task.status,
                                        pid: task.pid,
                                        fingerprint_hex: hex_encode_32(&fp),
                                    },
                                }
                            })
                    } else {
                        None
                    };
                    DiskOutcome::Task {
                        task,
                        fingerprint: fp,
                        cached,
                    }
                }
                Ok(_) => DiskOutcome::Fault(format!("launch record id does not match {}", item.name)),
                Err(error) => DiskOutcome::Fault(format!("{}: {error}", item.name)),
            }
        };

        let outcomes: Vec<DiskOutcome> = if pending.len() >= PARALLEL_SCAN_THRESHOLD {
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2)
                .clamp(2, MAX_SCAN_THREADS);
            let chunk_size = pending.len().div_ceil(workers);
            std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for chunk in pending.chunks(chunk_size) {
                    handles.push(scope.spawn(|| {
                        chunk.iter().map(&process_one).collect::<Vec<_>>()
                    }));
                }
                let mut merged = Vec::with_capacity(pending.len());
                for handle in handles {
                    match handle.join() {
                        Ok(part) => merged.extend(part),
                        Err(_) => merged.push(DiskOutcome::Fault(
                            "launch recovery worker thread panicked".into(),
                        )),
                    }
                }
                merged
            })
        } else {
            pending.iter().map(process_one).collect()
        };

        for outcome in outcomes {
            match outcome {
                DiskOutcome::HistoricalZero(cached) => {
                    batch.ignored_historical += 1;
                    if let Some(entry) = cached {
                        cache_changed = true;
                        next_cache.push(entry);
                    }
                }
                DiskOutcome::Tombstone(cached) => {
                    if let Some(entry) = cached {
                        cache_changed = true;
                        next_cache.push(entry);
                    }
                }
                DiskOutcome::Task {
                    task,
                    fingerprint,
                    cached,
                } => {
                    if let Some(entry) = cached {
                        cache_changed = true;
                        next_cache.push(entry);
                    }
                    batch.items.push(RecoveryItem::Task {
                        task,
                        legacy_row: None,
                        fingerprint,
                    });
                }
                DiskOutcome::Fault(reason) => {
                    batch.fault.get_or_insert(reason);
                }
            }
        }

        if use_cache && batch.fault.is_none() {
            if next_cache.len() != cache_map.len() {
                cache_changed = true;
            }
            if cache_changed {
                batch.cache_to_write = Some(next_cache);
            }
        }

        if !legacy_exists {
            return batch;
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
                            let fp = serde_json::to_vec(&task)
                                .map(|b| bytes_fingerprint(&b))
                                .unwrap_or([0u8; 32]);
                            batch.items.push(RecoveryItem::Task {
                                task,
                                legacy_row: Some(index),
                                fingerprint: fp,
                            });
                        }
                        _ => {
                            batch
                                .fault
                                .get_or_insert_with(|| "invalid launch registry.json row".into());
                        }
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                batch
                    .fault
                    .get_or_insert_with(|| format!("launch registry.json: {error}"));
            }
        }
        batch
    }

    /// 后台无锁验真单条开机前缓存记录：区分 Windows 瞬态共享锁与真实篡改/漂移。
    pub(super) fn verify_cached_entry(
        &self,
        check: &CachedCheck,
        boot_started: Option<u64>,
        summarize: impl Fn(&str, &LaunchTask) -> (String, Option<u64>),
    ) -> Result<(), VerifyFailure> {
        let entry = &check.entry;
        let path = self.root.join("tasks").join(&entry.file_name);
        let meta = fs::symlink_metadata(&path).map_err(|error| {
            let msg = format!("{}: stat failed: {error}", entry.file_name);
            if is_transient_win_lock_error(&error) {
                VerifyFailure::TransientIo(msg)
            } else {
                VerifyFailure::Drift(msg)
            }
        })?;
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(VerifyFailure::Drift(format!(
                "{}: not a regular file",
                entry.file_name
            )));
        }
        let stamp = file_stamp_from_metadata(&meta)
            .ok_or_else(|| VerifyFailure::Drift(format!("{}: missing timestamps", entry.file_name)))?;
        if !is_preboot_stamp(&stamp, boot_started)
            || stamp.size != entry.size
            || stamp.ctime_100ns != entry.ctime_100ns
            || stamp.mtime_100ns != entry.mtime_100ns
        {
            return Err(VerifyFailure::Drift(format!(
                "{}: metadata drifted",
                entry.file_name
            )));
        }
        let (parsed, disk_fp, handle_stamp) = read_task_file(&path, boot_started).map_err(|error| {
            let msg = format!("{}: read failed: {error}", entry.file_name);
            if is_transient_win_lock_error(&error) {
                VerifyFailure::TransientIo(msg)
            } else {
                VerifyFailure::Drift(msg)
            }
        })?;
        let Some(handle_stamp) = handle_stamp else {
            return Err(VerifyFailure::Drift(format!(
                "{}: missing handle metadata",
                entry.file_name
            )));
        };
        if !is_preboot_stamp(&handle_stamp, boot_started)
            || handle_stamp.size != entry.size
            || handle_stamp.ctime_100ns != entry.ctime_100ns
            || handle_stamp.mtime_100ns != entry.mtime_100ns
        {
            return Err(VerifyFailure::Drift(format!(
                "{}: handle metadata drifted",
                entry.file_name
            )));
        }
        let actual_hex = hex_encode_32(&disk_fp);
        match (&entry.kind, parsed) {
            (
                CachedKind::Finished {
                    id,
                    owner,
                    preview,
                    duration,
                    status,
                    pid,
                    fingerprint_hex,
                },
                TaskFile::Task(task),
            ) => {
                let (actual_preview, actual_duration) = summarize(&entry.file_name, &task);
                if &actual_hex != fingerprint_hex
                    || task.id != *id
                    || task.owner() != owner.as_str()
                    || task.status != *status
                    || task.status == TaskStatus::Running
                    || super::launch_events::needs_delivery(&task)
                    || task.pid != *pid
                    || actual_preview != *preview
                    || actual_duration != *duration
                {
                    return Err(VerifyFailure::Drift(format!(
                        "{}: finished entry content mismatch",
                        entry.file_name
                    )));
                }
                Ok(())
            }
            (
                CachedKind::Tombstone {
                    id,
                    fingerprint_hex,
                },
                TaskFile::Tombstone(actual_id),
            ) => {
                if &actual_hex != fingerprint_hex || actual_id != *id {
                    return Err(VerifyFailure::Drift(format!(
                        "{}: tombstone content mismatch",
                        entry.file_name
                    )));
                }
                Ok(())
            }
            (CachedKind::HistoricalZero, TaskFile::HistoricalZero) => Ok(()),
            _ => Err(VerifyFailure::Drift(format!(
                "{}: entry kind mismatch",
                entry.file_name
            ))),
        }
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
    ) -> io::Result<(LaunchTask, [u8; 32])> {
        let path = self.task_path(id);
        let (task, fingerprint) = if let Some(row) = legacy_row {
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
            let task = LaunchTask::deserialize(row)?;
            let fp = bytes_fingerprint(&serde_json::to_vec(&task)?);
            (task, fp)
        } else {
            let meta = fs::symlink_metadata(&path)?;
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                return Err(io::Error::other("launch record is not a regular file"));
            }
            match read_task_file(&path, None)? {
                (TaskFile::Task(task), fp, _) => (task, fp),
                _ => return Err(io::Error::other("launch record is no longer available")),
            }
        };
        if task.id != id || task.status == TaskStatus::Running || task.is_deleted() {
            return Err(io::Error::other(
                "launch record id or terminal state changed",
            ));
        }
        Ok((task, fingerprint))
    }

    pub(super) fn save(&self, task: &LaunchTask) -> io::Result<[u8; 32]> {
        let path = self.checked_write_path(task)?;
        let bytes = serde_json::to_vec_pretty(task)?;
        let fp = bytes_fingerprint(&bytes);
        write_atomic(&path, &bytes)?;
        Ok(fp)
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

fn retry_win_transient_io<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut last_err = None;
    for (attempt, delay_ms) in [0u64, 10, 25, 50].into_iter().enumerate() {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
        match op() {
            Ok(v) => return Ok(v),
            Err(error) if is_transient_win_lock_error(&error) => last_err = Some(error),
            Err(error) => return Err(error),
        }
    }
    Err(last_err.expect("transient retry loop must record last error"))
}

fn read_task_file(
    path: &Path,
    boot_started: Option<u64>,
) -> io::Result<(TaskFile, [u8; 32], Option<FileStamp>)> {
    let file = retry_win_transient_io(|| File::open(path))?;
    let metadata = file.metadata()?;
    let handle_stamp = (!is_reparse_or_symlink(&metadata))
        .then(|| file_stamp_from_metadata(&metadata))
        .flatten();
    let bytes = read_bounded(&file, MAX_RECORD_BYTES)?;
    let fp = bytes_fingerprint(&bytes);
    if bytes.first() == Some(&0) {
        if is_historical_zero(
            &bytes,
            metadata.created().ok().and_then(epoch_ms),
            metadata.modified().ok().and_then(epoch_ms),
            boot_started,
        ) {
            return Ok((TaskFile::HistoricalZero, fp, handle_stamp));
        }
    }
    match serde_json::from_slice::<LaunchTask>(&bytes) {
        Ok(task) if task.id.is_empty() => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing task id",
        )),
        Ok(task) if task.is_deleted() => Ok((TaskFile::Tombstone(task.id), fp, handle_stamp)),
        Ok(task) => Ok((TaskFile::Task(task), fp, handle_stamp)),
        Err(error) => match serde_json::from_slice::<Tombstone>(&bytes) {
            Ok(tombstone) if tombstone.deleted && !tombstone.id.is_empty() => {
                Ok((TaskFile::Tombstone(tombstone.id), fp, handle_stamp))
            }
            _ => Err(error.into()),
        },
    }
}

pub(super) fn bytes_fingerprint(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(super) fn hex_encode_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(super) fn hex_decode_32(hex: &str) -> Option<[u8; 32]> {
    let raw = hex.as_bytes();
    if raw.len() != 64 {
        return None;
    }
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = nibble(raw[i * 2])?;
        let lo = nibble(raw[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn is_transient_win_lock_error(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn file_stamp_from_metadata(meta: &fs::Metadata) -> Option<FileStamp> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let ctime_100ns = meta.creation_time();
        let mtime_100ns = meta.last_write_time();
        let created_ms = ctime_100ns
            .checked_sub(WINDOWS_TO_UNIX_EPOCH_100NS)
            .map(|t| t / 10_000);
        let modified_ms = mtime_100ns
            .checked_sub(WINDOWS_TO_UNIX_EPOCH_100NS)
            .map(|t| t / 10_000);
        Some(FileStamp {
            size: meta.file_size(),
            ctime_100ns,
            mtime_100ns,
            created_ms,
            modified_ms,
        })
    }
    #[cfg(not(windows))]
    {
        let created_ms = meta.created().ok().and_then(epoch_ms);
        let modified_ms = meta.modified().ok().and_then(epoch_ms);
        let ctime_100ns = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| u64::try_from(d.as_nanos() / 100).ok())
            .unwrap_or(0);
        let mtime_100ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| u64::try_from(d.as_nanos() / 100).ok())
            .unwrap_or(0);
        Some(FileStamp {
            size: meta.len(),
            ctime_100ns,
            mtime_100ns,
            created_ms,
            modified_ms,
        })
    }
}

fn is_preboot_stamp(stamp: &FileStamp, boot_started: Option<u64>) -> bool {
    let Some(cutoff) = boot_started.and_then(|boot| boot.checked_sub(60_000)) else {
        return false;
    };
    stamp.created_ms.is_some_and(|time| time > 0 && time < cutoff)
        && stamp.modified_ms.is_some_and(|time| time > 0 && time < cutoff)
}

fn is_valid_cached_entry(entry: &CachedEntry) -> bool {
    if !entry.file_name.ends_with(".json")
        || entry.file_name.contains('/')
        || entry.file_name.contains('\\')
    {
        return false;
    }
    let key = file_key(&entry.file_name);
    match &entry.kind {
        CachedKind::Finished {
            id,
            status,
            fingerprint_hex,
            ..
        } => {
            !id.is_empty()
                && *status != TaskStatus::Running
                && file_key(&task_file_name(id)) == key
                && hex_decode_32(fingerprint_hex).is_some()
        }
        CachedKind::Tombstone {
            id,
            fingerprint_hex,
        } => {
            !id.is_empty()
                && file_key(&task_file_name(id)) == key
                && hex_decode_32(fingerprint_hex).is_some()
        }
        CachedKind::HistoricalZero => entry.size > 0 && entry.size <= MAX_RECORD_BYTES,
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

pub(super) fn task_file_name(id: &str) -> String {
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

pub(super) fn event_receipt_path_in(launches_root: &Path, id: &str) -> PathBuf {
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
    launches_root
        .join("events")
        .join(format!("{}.event.json", if safe.is_empty() { "unknown" } else { &safe }))
}

pub(super) fn file_key(name: &str) -> String {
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

pub(super) fn read_json_regular_retry<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<T> {
    let meta = retry_win_transient_io(|| fs::symlink_metadata(path))?;
    if is_reparse_or_symlink(&meta) || !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "launch receipt is not a regular file",
        ));
    }
    let file = retry_win_transient_io(|| File::open(path))?;
    let bytes = read_bounded(&file, MAX_RECORD_BYTES)?;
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
        retry_win_transient_io(|| fs::rename(&temp, path))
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
