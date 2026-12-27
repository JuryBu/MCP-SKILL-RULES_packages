#[path = "launch_events.rs"]
mod launch_events;
#[path = "launch_process.rs"]
mod launch_process;
#[path = "launch_registry.rs"]
mod launch_registry;
#[cfg(test)]
#[path = "launch_tests.rs"]
mod launch_tests;
#[path = "launch_worker.rs"]
mod launch_worker;

use crate::admission::{AdmissionController, LeaseRequest, ManagedLeaseRegistry};
use crate::config::{SandboxConfig, DEFAULT_TOOL_MEMORY_MB, MIN_PROCESS_TREE_MEMORY_MB};
use crate::mcp::ToolCallOutput;
use crate::win_job::{now_epoch_ms, read_job_metadata};
use launch_process::{boot_started_at, observe, registry_start_id, start_bootstrap, Evidence};
use launch_registry::{
    bytes_fingerprint, command_hash, file_key, read_json, task_file_name, trim_owner, write_atomic,
    write_json_atomic, CachedCheck, ExitMarker, LaunchTask, LegacyRows, ProcessIdentity,
    RecoveryItem, Registry, TaskStatus, VerifyFailure,
};
use launch_worker::{control_path_for, Handshake, WorkerSpec};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{btree_map, BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;

const REAPER_INTERVAL: Duration = Duration::from_secs(15);
const CACHE_VERIFY_BATCH_SIZE: usize = 64;
const CACHE_VERIFY_YIELD: Duration = Duration::from_millis(10);
const CACHE_VERIFY_TRANSIENT_RETRY_LIMIT: u8 = 6;
const DIRTY_SEQ_COMPACT_THRESHOLD: usize = 2048;
const MARKER_GRACE_MS: u64 = 2_000;
const STARTUP_LIMIT: Duration = Duration::from_secs(3);
const SHORT_POLL: Duration = Duration::from_millis(100);
const STATUS_POLL: Duration = Duration::from_millis(500);
const MAX_CONCURRENT_EVENT_EMITS: usize = 4;
const LAUNCH_TAG: &str = "launch";

#[derive(Debug, Clone, Default)]
pub struct LaunchOverviewStats {
    pub recovery_done: bool,
    pub legacy_zero_records: usize,
    pub running_tasks: usize,
    pub total_tasks: usize,
}

pub struct LaunchManager {
    config: SandboxConfig,
    admission: Arc<AdmissionController>,
    leases: Arc<ManagedLeaseRegistry>,
    registry: Registry,
    reap_lock: Mutex<()>,
    state: Mutex<State>,
    pending_verify: Mutex<VecDeque<CachedCheck>>,
    scan_epoch: AtomicU64,
    mutation_seq: AtomicU64,
    dirty_seq: Mutex<HashMap<String, u64>>,
    in_flight_mutations: Mutex<HashMap<String, usize>>,
    cache_disabled: AtomicBool,
    verify_rescan_used: AtomicBool,
    last_scan_cache_hits: AtomicUsize,
    boot_started_ms: Option<u64>,
    boot_pinned_for_test: bool,
    reaper: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
    first_scan: watch::Sender<bool>,
    wake_on_shutdown: Notify,
    wake_reaper: Notify,
    #[cfg(test)]
    reap_cycles: AtomicUsize,
}

struct EmitPermit {
    manager: Arc<LaunchManager>,
    task: LaunchTask,
}

impl Drop for EmitPermit {
    fn drop(&mut self) {
        self.manager.state.lock().emitting_events.remove(&self.task.id);
    }
}

struct MutationTracker<'a> {
    manager: &'a LaunchManager,
    key: String,
    committed: bool,
}

impl<'a> MutationTracker<'a> {
    fn begin(manager: &'a LaunchManager, task_id: &str) -> Self {
        let key = file_key(&task_file_name(task_id));
        *manager
            .in_flight_mutations
            .lock()
            .entry(key.clone())
            .or_insert(0) += 1;
        Self {
            manager,
            key,
            committed: false,
        }
    }

    fn commit(mut self) {
        let seq = self.manager.mutation_seq.fetch_add(1, Ordering::AcqRel) + 1;
        self.manager.dirty_seq.lock().insert(self.key.clone(), seq);
        self.committed = true;
    }
}

impl Drop for MutationTracker<'_> {
    fn drop(&mut self) {
        let mut inflight = self.manager.in_flight_mutations.lock();
        if let Some(count) = inflight.get_mut(&self.key) {
            if *count <= 1 {
                inflight.remove(&self.key);
            } else {
                *count -= 1;
            }
        }
    }
}

#[derive(Default)]
struct State {
    tasks: BTreeMap<String, IndexedEntry>,
    owners: HashSet<Arc<str>>,
    emitting_events: HashSet<String>,
    recovery_done: bool,
    fault: Option<String>,
    ignored_historical: usize,
}

struct Entry {
    record: LaunchTask,
    lease_id: Option<String>,
    dirty: bool,
    force_stop_sent: bool,
    disk_fingerprint: Option<[u8; 32]>,
}

enum IndexedEntry {
    Full(Box<Entry>),
    Finished(FinishedEntry),
}

struct FinishedEntry {
    owner: Arc<str>,
    preview: Box<str>,
    duration: Option<u64>,
    legacy_row: Option<usize>,
    status: TaskStatus,
    pid: u32,
    fingerprint: [u8; 32],
}

fn intern_owner(owners: &mut HashSet<Arc<str>>, owner: &str) -> Arc<str> {
    owners.get(owner).cloned().unwrap_or_else(|| {
        let interned = Arc::<str>::from(owner);
        owners.insert(Arc::clone(&interned));
        interned
    })
}

impl IndexedEntry {
    fn recovered(
        record: LaunchTask,
        legacy_row: Option<usize>,
        fingerprint: [u8; 32],
        owners: &mut HashSet<Arc<str>>,
    ) -> Self {
        if record.status != TaskStatus::Running && !launch_events::needs_delivery(&record) {
            return Self::Finished(FinishedEntry::from_parts(
                record.owner(),
                command_preview(&record.command),
                elapsed_seconds(&record),
                legacy_row,
                record.status,
                record.pid,
                fingerprint,
                owners,
            ));
        }
        let dirty = legacy_row.is_some() && record.status == TaskStatus::Running;
        Self::Full(Box::new(Entry {
            record,
            lease_id: None,
            dirty,
            force_stop_sent: false,
            disk_fingerprint: Some(fingerprint),
        }))
    }

    fn owner(&self) -> &str {
        match self {
            Self::Full(entry) => entry.record.owner(),
            Self::Finished(entry) => &entry.owner,
        }
    }
}

impl FinishedEntry {
    #[allow(clippy::too_many_arguments)]
    fn from_parts(
        owner: &str,
        preview: &str,
        duration: Option<u64>,
        legacy_row: Option<usize>,
        status: TaskStatus,
        pid: u32,
        fingerprint: [u8; 32],
        owners: &mut HashSet<Arc<str>>,
    ) -> Self {
        Self {
            owner: intern_owner(owners, owner),
            preview: preview.into(),
            duration,
            legacy_row,
            status,
            pid,
            fingerprint,
        }
    }

    fn from_entry(entry: &Entry, owners: &mut HashSet<Arc<str>>) -> io::Result<Self> {
        let fingerprint = match entry.disk_fingerprint {
            Some(fp) => fp,
            None => bytes_fingerprint(&serde_json::to_vec_pretty(&entry.record)?),
        };
        Ok(Self::from_parts(
            entry.record.owner(),
            command_preview(&entry.record.command),
            elapsed_seconds(&entry.record),
            None,
            entry.record.status,
            entry.record.pid,
            fingerprint,
            owners,
        ))
    }

    fn load_owned(
        &self,
        registry: &Registry,
        id: &str,
        expected_owner: &str,
        legacy_rows: &mut LegacyRows,
    ) -> Result<LaunchTask, ToolCallOutput> {
        let result = (|| {
            let (record, disk_fp) = registry.load_finished(id, self.legacy_row, legacy_rows)?;
            if disk_fp != self.fingerprint {
                return Err(io::Error::other("launch record changed since recovery"));
            }
            Ok(record)
        })();
        let record = result
            .map_err(|error| failure("launch_registry_read_failed", format!("{id}: {error}")))?;
        // 缓存绝不作为所有权证据：始终以磁盘原件中的 owner 做最终授权判定
        if record.owner() != expected_owner {
            return Err(failure(
                "launch_owner_mismatch",
                format!("launch 任务 {id} 不属于当前 owner，拒绝访问"),
            ));
        }
        Ok(record)
    }
}

impl LaunchManager {
    pub fn new(
        config: SandboxConfig,
        admission: Arc<AdmissionController>,
        lease_registry: Arc<ManagedLeaseRegistry>,
    ) -> Self {
        let configured = std::env::var_os("SANDBOX_LAUNCH_DIR")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| config.launches_dir.clone());
        let root = std::path::absolute(&configured).unwrap_or(configured);
        Self::with_registry(config, admission, lease_registry, Registry::new(root))
    }

    fn with_registry(
        config: SandboxConfig,
        admission: Arc<AdmissionController>,
        lease_registry: Arc<ManagedLeaseRegistry>,
        registry: Registry,
    ) -> Self {
        Self::with_registry_inner(
            config,
            admission,
            lease_registry,
            registry,
            boot_started_at(),
            false,
        )
    }

    #[cfg(test)]
    fn with_registry_and_boot(
        config: SandboxConfig,
        admission: Arc<AdmissionController>,
        lease_registry: Arc<ManagedLeaseRegistry>,
        registry: Registry,
        boot_started_ms: Option<u64>,
    ) -> Self {
        Self::with_registry_inner(
            config,
            admission,
            lease_registry,
            registry,
            boot_started_ms,
            true,
        )
    }

    fn with_registry_inner(
        config: SandboxConfig,
        admission: Arc<AdmissionController>,
        lease_registry: Arc<ManagedLeaseRegistry>,
        registry: Registry,
        boot_started_ms: Option<u64>,
        boot_pinned_for_test: bool,
    ) -> Self {
        admission.set_recovery_state(true, false);
        Self {
            config,
            admission,
            leases: lease_registry,
            registry,
            reap_lock: Mutex::new(()),
            state: Mutex::new(State::default()),
            pending_verify: Mutex::new(VecDeque::new()),
            scan_epoch: AtomicU64::new(0),
            mutation_seq: AtomicU64::new(0),
            dirty_seq: Mutex::new(HashMap::new()),
            in_flight_mutations: Mutex::new(HashMap::new()),
            cache_disabled: AtomicBool::new(false),
            verify_rescan_used: AtomicBool::new(false),
            last_scan_cache_hits: AtomicUsize::new(0),
            boot_started_ms,
            boot_pinned_for_test,
            reaper: Mutex::new(None),
            closed: AtomicBool::new(false),
            first_scan: watch::channel(false).0,
            wake_on_shutdown: Notify::new(),
            wake_reaper: Notify::new(),
            #[cfg(test)]
            reap_cycles: AtomicUsize::new(0),
        }
    }

    /// 计算保守开机时间下界：生产下取 `min(启动时采样, 当前实时采样)`，双向防御 NTP 正/反向校时跳变。
    fn effective_boot_started_ms(&self) -> Option<u64> {
        let startup = self.boot_started_ms?;
        if self.boot_pinned_for_test {
            return Some(startup);
        }
        let current = boot_started_at()?;
        Some(startup.min(current))
    }

    fn is_key_superseded(&self, key: &str, snapshot_seq: u64) -> bool {
        self.dirty_seq
            .lock()
            .get(key)
            .copied()
            .is_some_and(|seq| seq > snapshot_seq)
    }

    fn is_key_in_flight(&self, key: &str) -> bool {
        self.in_flight_mutations
            .lock()
            .get(key)
            .copied()
            .is_some_and(|count| count > 0)
    }

    pub fn start_background_reaper(self: &Arc<Self>) {
        let mut handle = self.reaper.lock();
        if handle.is_some() || self.closed.load(Ordering::Acquire) {
            return;
        }
        let manager = Arc::clone(self);
        *handle = Some(tokio::spawn(async move {
            while !manager.closed.load(Ordering::Acquire) {
                let current = Arc::clone(&manager);
                let (sleep, pending_emits) =
                    match tokio::task::spawn_blocking(move || current.reap_step()).await {
                        Ok(res) => res,
                        Err(error) => {
                            manager.admission.set_recovery_state(true, true);
                            eprintln!("[sandbox launch] reaper: {error}");
                            (REAPER_INTERVAL, Vec::new())
                        }
                    };
                if !manager.closed.load(Ordering::Acquire) {
                    for permit in pending_emits {
                        let emitter_mgr = Arc::clone(&manager);
                        tokio::task::spawn_blocking(move || {
                            emitter_mgr.execute_fallback_emit(permit);
                        });
                    }
                }
                manager.first_scan.send_replace(true);
                // 首次恢复放通后，利用空闲周期低优先级、无锁分片复核开机前缓存命中项
                let deadline = tokio::time::Instant::now() + sleep;
                let mut verify_triggered_rescan = false;
                while !manager.closed.load(Ordering::Acquire) {
                    if manager.pending_verify.lock().is_empty() {
                        manager.compact_dirty_seq_if_idle();
                        break;
                    }
                    let verifier = Arc::clone(&manager);
                    let mismatch =
                        tokio::task::spawn_blocking(move || verifier.verify_cached_batch(CACHE_VERIFY_BATCH_SIZE))
                            .await
                            .ok()
                            .flatten();
                    if mismatch.is_some() {
                        // 检测到缓存或磁盘同大小同时间戳漂移：立即跳出睡眠触发一次无缓存全量重扫自愈
                        verify_triggered_rescan = true;
                        break;
                    }
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(CACHE_VERIFY_YIELD.min(remaining)) => {}
                        _ = manager.wake_on_shutdown.notified() => break,
                    }
                }
                if manager.closed.load(Ordering::Acquire) {
                    break;
                }
                if verify_triggered_rescan
                    && !manager.verify_rescan_used.swap(true, Ordering::AcqRel)
                {
                    // 仅允许后台验真检出缓存漂移后最多 1 次立刻无缓存重扫，彻底杜绝热自旋死循环
                    continue;
                }
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !remaining.is_zero() {
                    tokio::select! {
                        _ = tokio::time::sleep(remaining) => {}
                        _ = manager.wake_on_shutdown.notified() => {}
                        _ = manager.wake_reaper.notified() => {}
                    }
                }
            }
        }));
    }

    pub fn overview_stats(&self) -> LaunchOverviewStats {
        let state = self.state.lock();
        LaunchOverviewStats {
            recovery_done: state.recovery_done,
            legacy_zero_records: state.ignored_historical,
            running_tasks: state
                .tasks
                .values()
                .filter(|entry| matches!(entry, IndexedEntry::Full(full) if full.record.status == TaskStatus::Running))
                .count(),
            total_tasks: state.tasks.len(),
        }
    }

    pub fn emitter_probe_summary(&self) -> (bool, Option<&'static str>, Option<&'static str>, Value) {
        let probe = launch_events::probe_emitter(self.registry.root(), None);
        let json = probe.to_json();
        (probe.configured, probe.source, probe.emitter_id, json)
    }

    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        self.first_scan.send_replace(true);
        self.wake_on_shutdown.notify_one();
        let handle = self.reaper.lock().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
        let _state = self.state.lock();
        self.leases.release_all_by_tag(LAUNCH_TAG);
    }

    fn compact_dirty_seq_if_idle(&self) {
        if self.dirty_seq.lock().len() <= DIRTY_SEQ_COMPACT_THRESHOLD {
            return;
        }
        let Some(_reap_guard) = self.reap_lock.try_lock() else {
            return;
        };
        if !self.pending_verify.lock().is_empty() || !self.in_flight_mutations.lock().is_empty() {
            return;
        }
        self.dirty_seq.lock().clear();
    }

    fn verify_cached_batch(&self, batch_size: usize) -> Option<String> {
        let checks: Vec<CachedCheck> = {
            let mut queue = self.pending_verify.lock();
            if queue.is_empty() {
                return None;
            }
            let take = queue.len().min(batch_size.max(1));
            queue.drain(..take).collect()
        };
        let boot_ms = self.effective_boot_started_ms();
        let mut requeue = Vec::new();
        let mut max_transient_retry: u8 = 0;
        for mut check in checks {
            if self.closed.load(Ordering::Acquire) {
                break;
            }
            let current_epoch = self.scan_epoch.load(Ordering::Acquire);
            if check.scan_epoch < current_epoch {
                continue;
            }
            let key = file_key(&check.entry.file_name);
            if self.is_key_superseded(&key, check.snapshot_seq) {
                continue;
            }
            if self.is_key_in_flight(&key) {
                requeue.push(check);
                continue;
            }
            match self.registry.verify_cached_entry(&check, boot_ms, |_, task| {
                (command_preview(&task.command).to_owned(), elapsed_seconds(task))
            }) {
                Ok(()) => {}
                Err(VerifyFailure::TransientIo(_))
                    if check.transient_retries < CACHE_VERIFY_TRANSIENT_RETRY_LIMIT =>
                {
                    check.transient_retries += 1;
                    max_transient_retry = max_transient_retry.max(check.transient_retries);
                    requeue.push(check);
                }
                Err(VerifyFailure::TransientIo(reason) | VerifyFailure::Drift(reason)) => {
                    // 二次复核：若验证间隙本进程已开始或完成了对该文件的合法写盘，不判为篡改
                    if check.scan_epoch < self.scan_epoch.load(Ordering::Acquire)
                        || self.is_key_superseded(&key, check.snapshot_seq)
                    {
                        continue;
                    }
                    if self.is_key_in_flight(&key) {
                        requeue.push(check);
                        continue;
                    }
                    // 内存熔断：即使磁盘删除缓存因 Win32 共享锁失败，本会话也绝不再信旧缓存
                    self.cache_disabled.store(true, Ordering::Release);
                    self.registry.invalidate_scan_cache();
                    let message = format!("launch scan cache verification mismatch: {reason}");
                    eprintln!("[sandbox launch] {message}");
                    let mut state = self.state.lock();
                    if self.scan_epoch.load(Ordering::Acquire) == check.scan_epoch {
                        self.pending_verify.lock().clear();
                        state.recovery_done = false;
                        state.fault = Some(message.clone());
                        self.admission.set_recovery_state(true, true);
                    }
                    return Some(message);
                }
            }
        }
        if !requeue.is_empty() && !self.closed.load(Ordering::Acquire) {
            if max_transient_retry > 0 {
                // 为杀软或并行写盘瞬态 Win32 共享锁留出渐进退避宽限（累计 >= 250ms），不与 10ms yield 耦合
                let backoff_ms = u64::from(max_transient_retry).saturating_mul(15).min(80);
                std::thread::sleep(Duration::from_millis(backoff_ms));
            }
            let current_epoch = self.scan_epoch.load(Ordering::Acquire);
            let mut queue = self.pending_verify.lock();
            for item in requeue {
                if item.scan_epoch == current_epoch {
                    queue.push_back(item);
                }
            }
        }
        None
    }

    #[cfg(test)]
    fn verify_all_pending_cache(&self) -> Option<String> {
        loop {
            if self.pending_verify.lock().is_empty() {
                return None;
            }
            if let Some(err) = self.verify_cached_batch(CACHE_VERIFY_BATCH_SIZE) {
                return Some(err);
            }
        }
    }

    #[cfg(test)]
    fn reap(self: &Arc<Self>) -> Duration {
        let (sleep, pending_emits) = self.reap_step();
        for permit in pending_emits {
            self.execute_fallback_emit(permit);
        }
        sleep
    }

    fn execute_fallback_emit(&self, permit: EmitPermit) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let task = &permit.task;
        let Some(cfg) = task.terminal_event.as_ref().filter(|c| c.enabled) else {
            return;
        };
        let prev_attempts = task
            .terminal_event_delivery
            .as_ref()
            .map(|d| d.attempts)
            .unwrap_or(0);
        // 双保险防双发与绕过退避：若服务端目录回执已推进（attempts > prev_attempts、或从 Pending 推进、或已结案），直接吸收返回
        if let Some(disk_receipt) = launch_events::read_receipt_file(self.registry.root(), task) {
            let advanced = disk_receipt.attempts > prev_attempts
                || (prev_attempts == 0 && disk_receipt.state != launch_events::DeliveryState::Pending)
                || disk_receipt.state.is_settled(disk_receipt.attempts);
            if advanced {
                self.apply_delivery_result(&task.id, disk_receipt);
                return;
            }
        }
        let outcome = launch_events::derive_task_outcome(task);
        let sink = launch_events::resolve_sink_for_config(
            self.registry.root(),
            Some(&task.cwd),
            cfg,
        )
        .ok()
        .flatten();
        let audit_log = self.registry.root().join("events.jsonl");
        let started_at = task.started_at();
        let finished_at = task.finished_at_ms.unwrap_or_else(now_epoch_ms).max(started_at);
        let signal = (task.status_reason.as_deref() == Some("stopped")).then_some("stopped");
        let delivery = launch_events::execute_delivery(
            task,
            cfg,
            sink.as_ref(),
            outcome,
            started_at,
            finished_at,
            task.peak_memory_mb,
            task.memory_limit_hit == Some(true),
            task.exit_code,
            signal,
            prev_attempts,
            Some(&audit_log),
            "manager",
            Some(&self.closed),
        );
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let receipt_path = self.registry.event_receipt_path(&task.id);
        launch_events::write_receipt_file(&receipt_path, task.launch_token.as_deref(), &delivery);
        self.apply_delivery_result(&task.id, delivery);
    }

    fn apply_delivery_result(
        &self,
        task_id: &str,
        delivery: launch_events::TerminalEventDelivery,
    ) {
        let mut state = self.state.lock();
        let State { tasks, owners, .. } = &mut *state;
        if let Some(indexed) = tasks.get_mut(task_id) {
            if let IndexedEntry::Full(entry) = indexed {
                let should_update = match &entry.record.terminal_event_delivery {
                    None => true,
                    Some(cur) => {
                        delivery.attempts > cur.attempts
                            || (cur.state == launch_events::DeliveryState::Pending
                                && delivery.state != launch_events::DeliveryState::Pending)
                    }
                };
                if should_update {
                    entry.record.terminal_event_delivery = Some(delivery);
                    entry.dirty = true;
                    let _ = self.persist_entry(entry);
                }
                if entry.record.status != TaskStatus::Running
                    && !entry.dirty
                    && entry.lease_id.is_none()
                    && !launch_events::needs_delivery(&entry.record)
                {
                    if let Ok(summary) = FinishedEntry::from_entry(entry, owners) {
                        *indexed = IndexedEntry::Finished(summary);
                    }
                }
            }
        }
    }

    fn reap_step(self: &Arc<Self>) -> (Duration, Vec<EmitPermit>) {
        #[cfg(test)]
        self.reap_cycles.fetch_add(1, Ordering::Relaxed);
        let _reap_guard = self.reap_lock.lock();
        let recovering = {
            let state = self.state.lock();
            if self.closed.load(Ordering::Acquire) {
                return (REAPER_INTERVAL, Vec::new());
            }
            !state.recovery_done
        };

        // 阶段 1（全程无锁）：记录快照纪元与写序号水位，在锁外扫描并构建 FinishedEntry
        let recovery_bundle = if recovering {
            let snapshot_seq = self.mutation_seq.load(Ordering::Acquire);
            let epoch = self.scan_epoch.fetch_add(1, Ordering::AcqRel) + 1;
            let boot_ms = self.effective_boot_started_ms();
            let use_cache = !self.cache_disabled.load(Ordering::Acquire);
            let batch = self.registry.scan_for_recovery(
                boot_ms,
                use_cache,
                epoch,
                snapshot_seq,
                |_, task| (command_preview(&task.command).to_owned(), elapsed_seconds(task)),
            );
            let mut local_owners = HashSet::new();
            let mut scanned = BTreeMap::new();
            for item in batch.items {
                match item {
                    RecoveryItem::Task {
                        task,
                        legacy_row,
                        fingerprint,
                    } => {
                        scanned.entry(task.id.clone()).or_insert_with(|| {
                            IndexedEntry::recovered(task, legacy_row, fingerprint, &mut local_owners)
                        });
                    }
                    RecoveryItem::CachedFinished {
                        id,
                        owner,
                        preview,
                        duration,
                        status,
                        pid,
                        fingerprint,
                    } => {
                        scanned.entry(id).or_insert_with(|| {
                            IndexedEntry::Finished(FinishedEntry::from_parts(
                                &owner,
                                &preview,
                                duration,
                                None,
                                status,
                                pid,
                                fingerprint,
                                &mut local_owners,
                            ))
                        });
                    }
                }
            }
            self.last_scan_cache_hits
                .store(batch.cache_hits.len(), Ordering::Relaxed);
            Some((
                epoch,
                snapshot_seq,
                scanned,
                batch.ignored_historical,
                batch.fault,
                batch.cache_hits,
                batch.cache_to_write,
            ))
        } else {
            None
        };

        // 阶段 2（短锁原子合并 + 同锁装载 pending_verify 后才发布 recovery_done）
        let (
            mut sleep,
            recovery_done_now,
            post_cache_write,
            mut pending_emits,
            worker_probes,
        ) = {
            let mut state = self.state.lock();
            if self.closed.load(Ordering::Acquire) {
                return (REAPER_INTERVAL, Vec::new());
            }
            let mut fault = None;
            let mut post_cache_write = None;
            let State {
                tasks,
                owners,
                emitting_events,
                ignored_historical,
                ..
            } = &mut *state;
            if let Some((
                epoch,
                snapshot_seq,
                scanned,
                ignored,
                scan_fault,
                cache_hits,
                cache_to_write,
            )) = recovery_bundle
            {
                *ignored_historical = ignored;
                fault = scan_fault;
                if fault.is_none() {
                    tasks.retain(|id, entry| {
                        let key = file_key(&task_file_name(id));
                        if self.is_key_superseded(&key, snapshot_seq)
                            || self.is_key_in_flight(&key)
                        {
                            return true;
                        }
                        let present = scanned.contains_key(id);
                        match entry {
                            IndexedEntry::Full(entry) if !present && !entry.dirty => {
                                self.release_entry(entry);
                                false
                            }
                            IndexedEntry::Full(_) => true,
                            IndexedEntry::Finished(_) => present,
                        }
                    });
                }
                for (id, mut scanned_entry) in scanned {
                    let key = file_key(&task_file_name(&id));
                    if self.is_key_superseded(&key, snapshot_seq) || self.is_key_in_flight(&key) {
                        continue;
                    }
                    if let IndexedEntry::Finished(ref mut fin) = scanned_entry {
                        fin.owner = intern_owner(owners, &fin.owner);
                    }
                    match tasks.entry(id) {
                        btree_map::Entry::Vacant(entry) => {
                            entry.insert(scanned_entry);
                        }
                        btree_map::Entry::Occupied(mut entry)
                            if matches!(entry.get(), IndexedEntry::Finished(_)) =>
                        {
                            entry.insert(scanned_entry);
                        }
                        _ => {}
                    }
                }
                if fault.is_none() {
                    // 在发布 recovery_done = true 之前的同一把锁内原子装载待验队列，彻底消除 P2->P3 竞态窗口
                    let filtered_hits: VecDeque<CachedCheck> = cache_hits
                        .into_iter()
                        .filter(|check| {
                            let key = file_key(&check.entry.file_name);
                            !self.is_key_superseded(&key, snapshot_seq)
                        })
                        .collect();
                    *self.pending_verify.lock() = filtered_hits;
                    if let Some(entries) = cache_to_write {
                        let filtered_cache: Vec<_> = entries
                            .into_iter()
                            .filter(|entry| {
                                let key = file_key(&entry.file_name);
                                !self.is_key_superseded(&key, snapshot_seq)
                                    && !self.is_key_in_flight(&key)
                            })
                            .collect();
                        post_cache_write = Some((epoch, snapshot_seq, filtered_cache));
                    }
                }
            }
            let mut pending_emits: Vec<EmitPermit> = Vec::new();
            let mut worker_probes: Vec<LaunchTask> = Vec::new();
            let now = now_epoch_ms();
            let mut event_sleep_ms: Option<u64> = None;
            for indexed in tasks.values_mut() {
                let IndexedEntry::Full(entry) = indexed else {
                    continue;
                };
                if entry.record.status == TaskStatus::Running
                    || entry.dirty
                    || launch_events::needs_delivery(&entry.record)
                {
                    if let Err(error) = self.refresh_entry_inner(entry, false) {
                        fault.get_or_insert_with(|| format!("{}: {error}", entry.record.id));
                    }
                }
                if entry.record.status != TaskStatus::Running
                    && launch_events::needs_delivery(&entry.record)
                {
                    let already_in_flight = emitting_events.contains(&entry.record.id);
                    if already_in_flight {
                        event_sleep_ms = Some(event_sleep_ms.map_or(250, |cur| cur.min(250)));
                    } else {
                        let attempts = entry
                            .record
                            .terminal_event_delivery
                            .as_ref()
                            .map(|d| d.attempts)
                            .unwrap_or(0);
                        if attempts == 0 && entry.record.pid > 0 {
                            // 锁外探测 worker 是否已彻底退出（绝不按固定秒数抢发，兼容最长 15s 的合法慢 hook）
                            worker_probes.push(entry.record.clone());
                        } else if let Some(due_ms) =
                            launch_events::retry_due_in_ms(&entry.record, now)
                        {
                            if due_ms == 0 {
                                if emitting_events.len() < MAX_CONCURRENT_EVENT_EMITS {
                                    emitting_events.insert(entry.record.id.clone());
                                    pending_emits.push(EmitPermit {
                                        manager: Arc::clone(self),
                                        task: entry.record.clone(),
                                    });
                                }
                                event_sleep_ms =
                                    Some(event_sleep_ms.map_or(250, |cur| cur.min(250)));
                            } else {
                                let clamped = due_ms.max(50);
                                event_sleep_ms =
                                    Some(event_sleep_ms.map_or(clamped, |cur| cur.min(clamped)));
                            }
                        }
                    }
                }
                if entry.record.status != TaskStatus::Running
                    && !entry.dirty
                    && entry.lease_id.is_none()
                    && !launch_events::needs_delivery(&entry.record)
                {
                    if let Ok(summary) = FinishedEntry::from_entry(entry, owners) {
                        *indexed = IndexedEntry::Finished(summary);
                    }
                }
            }
            owners.retain(|owner| Arc::strong_count(owner) > 1);
            if state.fault != fault {
                if let Some(reason) = &fault {
                    eprintln!("[sandbox launch] recovery/registry: {reason}");
                }
            }
            state.recovery_done = fault.is_none();
            state.fault = fault;
            self.admission
                .set_recovery_state(!state.recovery_done, !state.recovery_done);
            let now = now_epoch_ms();
            let mut sleep = state
                .tasks
                .values()
                .filter_map(|entry| match entry {
                    IndexedEntry::Full(entry) => entry.record.missing_pid_since_ms,
                    IndexedEntry::Finished(_) => None,
                })
                .map(|missing| {
                    Duration::from_millis(
                        MARKER_GRACE_MS
                            .saturating_sub(now.saturating_sub(missing))
                            .max(25),
                    )
                })
                .min()
                .unwrap_or(REAPER_INTERVAL)
                .min(REAPER_INTERVAL);
            if let Some(ev_ms) = event_sleep_ms {
                sleep = sleep.min(Duration::from_millis(ev_ms));
            }
            (
                sleep,
                state.recovery_done,
                post_cache_write,
                pending_emits,
                worker_probes,
            )
        };

        // 阶段 2.5（完全锁外）：探测 attempts==0 的 worker 进程是否已退出；
        // - Evidence::Verified：worker 明确仍活，继续等，绝不抢发；
        // - Evidence::Unknown：在 UNKNOWN_WORKER_WAIT_CAP_MS (30s) 内继续等，超限后兜底核回执防永久卡死；
        // - Evidence::Gone/Changed（或 Unknown 超限）：先复读服务端回执，再在锁内复核最新记录仍为 attempts==0 才入队。
        if !worker_probes.is_empty() && !self.closed.load(Ordering::Acquire) {
            let mut still_waiting_worker = false;
            let now_probe = now_epoch_ms();
            for mut probe_task in worker_probes {
                let can_fallback = match observe(&mut probe_task, false) {
                    Evidence::Verified(_) => {
                        still_waiting_worker = true;
                        false
                    }
                    Evidence::Unknown => {
                        let elapsed =
                            now_probe.saturating_sub(probe_task.finished_at_ms.unwrap_or(0));
                        if elapsed < launch_events::UNKNOWN_WORKER_WAIT_CAP_MS {
                            still_waiting_worker = true;
                            false
                        } else {
                            true
                        }
                    }
                    Evidence::Gone | Evidence::Changed => true,
                };
                if !can_fallback {
                    continue;
                }
                if let Some(receipt) =
                    launch_events::read_receipt_file(self.registry.root(), &probe_task)
                {
                    self.apply_delivery_result(&probe_task.id, receipt.clone());
                    if !receipt.state.is_settled(receipt.attempts) {
                        still_waiting_worker = true;
                    }
                    continue;
                }
                let mut state = self.state.lock();
                if !state.emitting_events.contains(&probe_task.id) {
                    let fresh_task = match state.tasks.get(&probe_task.id) {
                        Some(IndexedEntry::Full(e))
                            if e.record.status != TaskStatus::Running
                                && launch_events::needs_delivery(&e.record)
                                && e.record
                                    .terminal_event_delivery
                                    .as_ref()
                                    .map_or(0, |d| d.attempts)
                                    == 0 =>
                        {
                            Some(e.record.clone())
                        }
                        _ => None,
                    };
                    if let Some(fresh) = fresh_task {
                        if state.emitting_events.len() < MAX_CONCURRENT_EVENT_EMITS {
                            state.emitting_events.insert(fresh.id.clone());
                            pending_emits.push(EmitPermit {
                                manager: Arc::clone(self),
                                task: fresh,
                            });
                        }
                        still_waiting_worker = true;
                    }
                }
            }
            if still_waiting_worker {
                sleep = sleep.min(Duration::from_millis(250));
            }
        }

        // 阶段 3（锁外）：仅在代号未过时且未熔断时原子落盘派生缓存
        if recovery_done_now && !self.cache_disabled.load(Ordering::Acquire) {
            if let Some((epoch, snapshot_seq, entries)) = post_cache_write {
                if self.scan_epoch.load(Ordering::Acquire) == epoch {
                    let final_entries: Vec<_> = entries
                        .into_iter()
                        .filter(|entry| {
                            let key = file_key(&entry.file_name);
                            !self.is_key_superseded(&key, snapshot_seq)
                                && !self.is_key_in_flight(&key)
                        })
                        .collect();
                    self.registry.write_scan_cache(&final_entries, now_epoch_ms());
                }
            }
        }
        (sleep, pending_emits)
    }

    fn refresh_entry(&self, entry: &mut Entry) -> io::Result<()> {
        self.refresh_entry_inner(entry, true)
    }

    fn refresh_entry_inner(&self, entry: &mut Entry, allow_wake_reaper: bool) -> io::Result<()> {
        let was_running = entry.record.status == TaskStatus::Running;
        if was_running {
            let before = entry.record.clone();
            refresh(&mut entry.record);
            let stopped = entry.force_stop_sent
                && entry.record.status != TaskStatus::Running
                && entry.record.memory_limit_hit != Some(true)
                && (entry.record.status == TaskStatus::Failed
                    || entry.record.exit_marker_path.is_none());
            if stopped {
                entry.record.status = TaskStatus::Failed;
                entry.record.status_reason = Some("stopped".into());
                entry.record.exit_code = Some(-1);
            }
            entry.dirty |= entry.record != before;
        }
        if entry.record.status != TaskStatus::Running
            && entry
                .record
                .terminal_event
                .as_ref()
                .is_some_and(|c| c.enabled)
        {
            if let Some(receipt) = launch_events::read_receipt_file(self.registry.root(), &entry.record) {
                let should_update = match &entry.record.terminal_event_delivery {
                    None => true,
                    Some(cur) => {
                        receipt.attempts > cur.attempts
                            || (cur.state == launch_events::DeliveryState::Pending
                                && receipt.state != launch_events::DeliveryState::Pending)
                    }
                };
                if should_update {
                    entry.record.terminal_event_delivery = Some(receipt);
                    entry.dirty = true;
                }
            }
        }
        let persisted = self.persist_entry(entry);
        if entry.record.status == TaskStatus::Running {
            if entry.lease_id.is_none() {
                entry.lease_id = Some(self.leases.adopt_managed(
                    LAUNCH_TAG,
                    entry.record.reservation(),
                    false,
                ));
            }
        } else if persisted.is_ok() {
            self.release_entry(entry);
            // 仅在非 reaper 路径首次把任务从 Running 转为终态且待发事件时唤醒 reaper，杜绝 0ms 热自旋
            if allow_wake_reaper && was_running && launch_events::needs_delivery(&entry.record) {
                self.wake_reaper.notify_one();
            }
        }
        persisted
    }

    fn persist_entry(&self, entry: &mut Entry) -> io::Result<()> {
        if entry.dirty {
            let tracker = MutationTracker::begin(self, &entry.record.id);
            let fp = self.registry.save(&entry.record)?;
            tracker.commit();
            entry.disk_fingerprint = Some(fp);
            entry.dirty = false;
        }
        Ok(())
    }

    fn release_entry(&self, entry: &mut Entry) {
        if let Some(lease_id) = entry.lease_id.take() {
            self.leases.release(&lease_id);
        }
    }

    pub async fn handle(self: &Arc<Self>, args: Value, caller_owner: &str) -> ToolCallOutput {
        let args = match LaunchParams::parse(args) {
            Ok(args) => args,
            Err(error) => return failure("invalid_launch_arguments", error),
        };
        if let Err(message) = args.validate(self.config.process_tree_max_memory_mb) {
            return failure("invalid_launch_arguments", message);
        }
        let owner = args
            .owner_id
            .as_deref()
            .map_or(caller_owner, |owner| {
                let normalized = trim_owner(owner);
                if normalized.is_empty() {
                    "global"
                } else {
                    normalized
                }
            })
            .to_owned();
        self.start_background_reaper();
        let _ = self.first_scan.subscribe().wait_for(|ready| *ready).await;
        if self.closed.load(Ordering::Acquire) {
            return failure("launch_shutdown", "后端正在关闭，未执行 launch 操作");
        }
        match args.action {
            Some(Action::List) => self.list(owner).await,
            Some(Action::Clean) => self.clean(args.task_id, owner).await,
            Some(Action::Status | Action::Kill) => {
                let Some(id) = args.task_id.filter(|id| !id.is_empty()) else {
                    return failure("launch_task_id_required", "需要 taskId 参数");
                };
                if matches!(args.action, Some(Action::Kill)) {
                    self.stop(id, owner).await
                } else {
                    let wait = Duration::from_secs_f64(args.wait_seconds.unwrap_or(0.0));
                    let lines = args.tail_lines.unwrap_or(10.0) as usize;
                    self.status(id, owner, wait, lines).await
                }
            }
            None | Some(Action::Launch) => self.start(args, owner).await,
        }
    }

    async fn start(self: &Arc<Self>, args: LaunchParams, owner: String) -> ToolCallOutput {
        let Some(command) = args
            .command
            .as_deref()
            .filter(|command| !command.is_empty())
        else {
            return failure("launch_command_required", "启动需要 command 参数");
        };
        if !cfg!(windows) {
            return failure(
                "windows_job_runner_missing",
                "此平台没有原生 Windows Job，任务未启动",
            );
        }
        if command.contains('\0') {
            return failure("invalid_launch_command", "command 含 NUL，任务未启动");
        }
        let cwd =
            match nonempty_path(args.cwd).map_or_else(std::env::current_dir, std::path::absolute) {
                Ok(path) if path.is_dir() => path,
                Ok(path) => {
                    return failure(
                        "working_directory_missing",
                        format!("工作目录不存在或不是目录: {}", path.display()),
                    )
                }
                Err(error) => return failure("working_directory_missing", error.to_string()),
            };
        let log_dir =
            nonempty_path(args.log_dir).unwrap_or_else(|| self.registry.root().to_owned());
        let log_dir = match std::path::absolute(log_dir) {
            Ok(path) => path,
            Err(error) => return failure("launch_log_directory", error.to_string()),
        };
        let maximum = args.max_memory_mb.unwrap_or(DEFAULT_TOOL_MEMORY_MB);
        if maximum > self.config.process_tree_max_memory_mb {
            return failure("invalid_launch_memory", "maxMemoryMB 大于服务端硬上限");
        }
        let request = args
            .memory_request_mb
            .unwrap_or(maximum.div_ceil(4).max(64).min(maximum));
        if request > maximum {
            return failure(
                "invalid_launch_memory",
                "memoryRequestMB 不能大于 maxMemoryMB",
            );
        }
        let terminal_event = match launch_events::parse_and_validate_config(args.on_terminal_event) {
            Ok(cfg) => cfg,
            Err(message) => return failure("invalid_launch_arguments", message),
        };
        let resolved_event_sink = if let Some(cfg) = terminal_event.clone() {
            let root = self.registry.root().to_owned();
            let cwd_clone = cwd.clone();
            match tokio::task::spawn_blocking(move || {
                launch_events::resolve_sink_for_config(&root, Some(&cwd_clone), &cfg)
            })
            .await
            {
                Ok(Ok(sink)) => sink,
                Ok(Err(message)) => return failure("invalid_launch_event_sink", message),
                Err(err) => return failure("launch_operation_failed", err.to_string()),
            }
        } else {
            None
        };
        let emitter_configured = resolved_event_sink.is_some();
        let emitter_id = resolved_event_sink.as_ref().map(|s| s.emitter_id());
        let emitter_source = resolved_event_sink
            .as_ref()
            .map(|s| s.source_label().to_owned());
        let acquire = self
            .leases
            .acquire_managed(
                LAUNCH_TAG,
                LeaseRequest {
                    owner_id: owner.clone(),
                    reservation_mb: request,
                    admission_budget_ms: 8_000,
                    retry_attempt: 0,
                    control: false,
                },
                None,
            )
            .await;
        let (lease_id, reserved) = match acquire {
            Ok(lease) => lease,
            Err(error) => {
                return ToolCallOutput::business_error(
                    &error.code,
                    format!("launch 尚未启动：{}", error.message),
                    true,
                    None,
                    Some(json!({
                        "commandStarted": false,
                        "queueWaitMs": error.queue_wait_ms,
                        "retryAfterMs": error.retry_after_ms,
                        "admissionDecision": error.admission_decision,
                    })),
                )
            }
        };
        let manager = Arc::clone(self);
        let spec = make_spec(
            &self.registry,
            command,
            cwd,
            log_dir,
            owner,
            maximum,
            reserved,
            terminal_event,
            emitter_source,
        );
        blocking(move || manager.start_admitted(spec, lease_id, emitter_configured, emitter_id)).await
    }

    fn start_admitted(
        &self,
        mut spec: WorkerSpec,
        lease_id: String,
        emitter_configured: bool,
        emitter_id: Option<&'static str>,
    ) -> ToolCallOutput {
        let id = spec.task.id.clone();
        let mut attempt = LaunchAttempt::new(&self.leases, lease_id);
        let result = self.commit_launch(&mut spec, &mut attempt);
        if let Err(error) = result {
            return ToolCallOutput::business_error(
                "launch_start_failed",
                format!("任务未启动: {error}"),
                false,
                None,
                Some(json!({"commandStarted": false})),
            );
        }
        let limit = Instant::now() + STARTUP_LIMIT;
        loop {
            let mut state = self.state.lock();
            let Some(indexed) = state.tasks.get_mut(&id) else {
                return ToolCallOutput::business_error(
                    "launch_start_unconfirmed",
                    "长任务已登记，请沿原 taskId 检查结果，勿重复启动。",
                    false,
                    None,
                    Some(json!({"taskId": id, "commandStarted": null})),
                );
            };
            let entry = match indexed {
                IndexedEntry::Full(entry) => entry,
                IndexedEntry::Finished(entry) => {
                    return match entry.load_owned(
                        &self.registry,
                        &id,
                        spec.task.owner(),
                        &mut LegacyRows::default(),
                    ) {
                        Ok(record) => launch_reply(
                            &record,
                            false,
                            launched_command_started(&record),
                            emitter_configured,
                            emitter_id,
                        ),
                        Err(error) => error,
                    };
                }
            };
            let started = launched_command_started(&entry.record);
            let terminal_evidence = ExitMarker::read(&entry.record, now_epoch_ms()).is_some();
            if !self.closed.load(Ordering::Acquire) && terminal_evidence {
                let _ = self.refresh_entry(entry);
            }
            if started == Some(true)
                || entry.record.status != TaskStatus::Running
                || self.closed.load(Ordering::Acquire)
                || Instant::now() >= limit
            {
                return launch_reply(
                    &entry.record,
                    entry.dirty,
                    started,
                    emitter_configured,
                    emitter_id,
                );
            }
            drop(state);
            std::thread::sleep(SHORT_POLL);
        }
    }

    fn commit_launch(
        &self,
        spec: &mut WorkerSpec,
        attempt: &mut LaunchAttempt<'_>,
    ) -> io::Result<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err(io::Error::other("后端正在关闭"));
        }
        let spec_path = spec
            .task
            .spec_path
            .clone()
            .ok_or_else(|| io::Error::other("missing spec path"))?;
        for path in [&spec.task.stdout_log, &spec.task.stderr_log] {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?;
            attempt.files.push(path.clone());
        }
        write_json_atomic(&spec_path, spec)?;
        attempt.files.push(spec_path.clone());
        let bootstrap = start_bootstrap(&spec_path)?;
        attempt.files.push(spec.handshake_path.clone());
        let deadline = Instant::now() + STARTUP_LIMIT;
        let handshake = loop {
            if self.closed.load(Ordering::Acquire) {
                return Err(io::Error::other("后端正在关闭"));
            }
            let bootstrap_exit_ok = bootstrap.startup_exit_ok()?;
            if let Ok(handshake) = read_json::<Handshake>(&spec.handshake_path) {
                if Some(&handshake.launch_token) != spec.task.launch_token.as_ref() {
                    return Err(io::Error::other("worker 启动凭据不匹配"));
                }
                if let Some(error) = handshake.error {
                    return Err(io::Error::other(error));
                }
                if bootstrap_exit_ok == Some(true) {
                    break handshake;
                }
            }
            if Instant::now() >= deadline {
                return Err(io::Error::other("worker 尚未准备好，未提交任务登记"));
            }
            if bootstrap_exit_ok == Some(false) {
                return Err(io::Error::other("启动保护进程失败"));
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let (pid, ticks) = handshake
            .pid
            .zip(
                handshake
                    .native_start_id
                    .as_deref()
                    .and_then(|id| id.parse::<u64>().ok()),
            )
            .filter(|(pid, ticks)| *pid > 0 && *ticks > 0)
            .ok_or_else(|| io::Error::other("worker 未返回有效进程身份"))?;
        spec.task.pid = pid;
        spec.task.native_start_id = handshake.native_start_id;
        spec.task.process_identity = Some(ProcessIdentity {
            pid,
            start_id: registry_start_id(ticks),
        });

        let mut state = self.state.lock();
        if self.closed.load(Ordering::Acquire) || !state.recovery_done {
            return Err(io::Error::other("后端已关闭或任务登记尚未恢复"));
        }
        if state.tasks.contains_key(&spec.task.id) || spec.registry_path.try_exists()? {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "任务 ID 已存在",
            ));
        }
        if !matches!(observe(&mut spec.task, false), Evidence::Verified(_)) {
            return Err(io::Error::other("无法核实准备接管的 worker 身份"));
        }
        let tracker = MutationTracker::begin(self, &spec.task.id);
        let fp = self.registry.save(&spec.task)?;
        tracker.commit();
        let lease_id = attempt
            .lease_id
            .take()
            .expect("lease held before launch commit");
        self.leases.mark_started(&lease_id);
        state.tasks.insert(
            spec.task.id.clone(),
            IndexedEntry::Full(Box::new(Entry {
                record: spec.task.clone(),
                lease_id: Some(lease_id),
                dirty: false,
                force_stop_sent: false,
                disk_fingerprint: Some(fp),
            })),
        );
        let _ = fs::remove_file(&spec.handshake_path);
        Ok(())
    }

    async fn list(self: &Arc<Self>, owner: String) -> ToolCallOutput {
        let manager = Arc::clone(self);
        blocking(move || {
            let mut state = manager.state.lock();
            let mut text = String::new();
            let mut entries = Vec::new();
            for (id, indexed) in state
                .tasks
                .iter_mut()
                .filter(|(_, entry)| entry.owner() == owner)
            {
                let (preview, status, duration, pid) = match indexed {
                    IndexedEntry::Full(entry) => {
                        if !manager.closed.load(Ordering::Acquire) {
                            let _ = manager.refresh_entry(entry);
                        }
                        let task = &entry.record;
                        (
                            command_preview(&task.command),
                            task.status,
                            elapsed_seconds(task),
                            task.pid,
                        )
                    }
                    IndexedEntry::Finished(entry) => (
                        entry.preview.as_ref(),
                        entry.status,
                        entry.duration,
                        entry.pid,
                    ),
                };
                text.push_str(&format!(
                    "  {id} | owner={owner} | {preview} | {} | {} | PID {pid}\n",
                    status.as_str(),
                    format_elapsed(duration),
                ));
                entries.push(json!({
                    "taskId": id, "ownerId": owner, "pid": pid,
                    "status": status.as_str(), "commandPreview": preview,
                }));
            }
            let summary = if entries.is_empty() {
                "📋 无活跃任务\n".to_owned()
            } else {
                format!("📋 任务列表 ({}):\n{text}", entries.len())
            };
            ToolCallOutput::ok(summary, Some(json!({"ok": true, "tasks": entries})))
        })
        .await
    }

    async fn clean(self: &Arc<Self>, selected: Option<String>, owner: String) -> ToolCallOutput {
        let manager = Arc::clone(self);
        blocking(move || {
            let mut state = manager.state.lock();
            if manager.closed.load(Ordering::Acquire) {
                return failure("launch_shutdown", "后端正在关闭，未清理任务");
            }
            let allowed = state
                .tasks
                .iter()
                .filter_map(|(id, entry)| {
                    (entry.owner() == owner && selected.as_ref().is_none_or(|known| known == id))
                        .then(|| id.clone())
                })
                .collect::<Vec<_>>();
            let mut cleaned = 0;
            let mut deferred_pending_events = 0;
            let mut errors = Vec::new();
            let mut legacy_rows = LegacyRows::default();
            for id in allowed {
                let event_in_flight = state.emitting_events.contains(&id);
                let Some(indexed) = state.tasks.get_mut(&id) else {
                    continue;
                };
                let task = match indexed {
                    IndexedEntry::Full(entry) => {
                        if let Err(error) = manager.refresh_entry(entry) {
                            errors.push(format!("{id}: {error}"));
                            continue;
                        }
                        Cow::Borrowed(&entry.record)
                    }
                    IndexedEntry::Finished(entry) => {
                        match entry.load_owned(&manager.registry, &id, &owner, &mut legacy_rows) {
                            Ok(task) => Cow::Owned(task),
                            Err(error) => {
                                errors.push(error.text);
                                continue;
                            }
                        }
                    }
                };
                if task.status != TaskStatus::Running {
                    if event_in_flight || launch_events::needs_delivery(&task) {
                        deferred_pending_events += 1;
                        errors.push(format!(
                            "{id}: 终态事件尚未完成投递，已保留凭据等待发送完毕后再清理"
                        ));
                        continue;
                    }
                    // 写前记入 in_flight，写成功才推进 dirty_seq；写失败自动回滚，绝不免除后台验真
                    let tracker = MutationTracker::begin(&manager, &task.id);
                    match manager.registry.tombstone(&task, now_epoch_ms()) {
                        Ok(()) => {
                            tracker.commit();
                            remove_task_artifacts(&manager.registry, &task);
                            drop(task);
                            state.tasks.remove(&id);
                            cleaned += 1;
                        }
                        Err(error) => errors.push(format!("{id}: {error}")),
                    }
                }
            }
            state.owners.retain(|owner| Arc::strong_count(owner) > 1);
            let remaining = state
                .tasks
                .values()
                .filter(|entry| entry.owner() == owner)
                .count();
            let warning = if errors.is_empty() {
                String::new()
            } else {
                format!("\n⚠️ {}", errors.join("\n"))
            };
            ToolCallOutput::ok(
                format!("🧹 清理了 {cleaned} 个已完成任务（剩余 {remaining} 个）{warning}\n"),
                Some(launch_outcome(
                    json!({
                        "cleaned": cleaned,
                        "remaining": remaining,
                        "deferredPendingEvents": deferred_pending_events,
                    }),
                    (!errors.is_empty())
                        .then_some(("launch_cleanup_incomplete", "部分任务未清理，请查看说明。")),
                )),
            )
        })
        .await
    }

    async fn status(
        self: &Arc<Self>,
        id: String,
        owner: String,
        wait: Duration,
        lines: usize,
    ) -> ToolCallOutput {
        let deadline = Instant::now() + wait;
        loop {
            let manager = Arc::clone(self);
            let task_id = id.clone();
            let request_owner = owner.clone();
            let snapshot =
                tokio::task::spawn_blocking(move || manager.inspect(&task_id, &request_owner))
                    .await;
            let (task, dirty) = match snapshot {
                Ok(Ok(task)) => task,
                Ok(Err(out)) => return out,
                Err(error) => return failure("launch_inspect_failed", error.to_string()),
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero()
                || task.status != TaskStatus::Running
                || self.closed.load(Ordering::Acquire)
            {
                return blocking(move || status_reply(&task, dirty, lines)).await;
            }
            tokio::time::sleep(remaining.min(STATUS_POLL)).await;
        }
    }

    fn inspect(&self, id: &str, owner: &str) -> Result<(LaunchTask, bool), ToolCallOutput> {
        let mut state = self.state.lock();
        let entry = owned_entry(&mut state, id, owner)?;
        match entry {
            IndexedEntry::Full(entry) => {
                if !self.closed.load(Ordering::Acquire) {
                    let _ = self.refresh_entry(entry);
                }
                Ok((entry.record.clone(), entry.dirty))
            }
            IndexedEntry::Finished(entry) => entry
                .load_owned(&self.registry, id, owner, &mut LegacyRows::default())
                .map(|record| (record, false)),
        }
    }

    async fn stop(self: &Arc<Self>, id: String, owner: String) -> ToolCallOutput {
        let manager = Arc::clone(self);
        let request_id = id.clone();
        let request_owner = owner.clone();
        match tokio::task::spawn_blocking(move || manager.begin_stop(&request_id, &request_owner))
            .await
        {
            Ok(Ok(())) => {}
            Ok(Err(out)) => return out,
            Err(error) => return failure("launch_stop_failed", error.to_string()),
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let manager = Arc::clone(self);
            let request_id = id.clone();
            let request_owner = owner.clone();
            match tokio::task::spawn_blocking(move || manager.inspect(&request_id, &request_owner))
                .await
            {
                Ok(Ok((task, dirty))) if task.status != TaskStatus::Running => {
                    let detail = if task.status_reason.as_deref() == Some("stopped") {
                        format!("🛑 已终止任务 {id} (PID {})", task.pid)
                    } else {
                        format!("任务 {id} 已结束 ({})", task.status.as_str())
                    };
                    return ToolCallOutput::ok(
                        format!("{detail}\n{}", registry_warning(dirty)),
                        Some(launch_outcome(task_view(&task), None)),
                    );
                }
                Ok(Ok(_)) => {}
                Ok(Err(out)) => return out,
                Err(error) => return failure("launch_stop_inspect_failed", error.to_string()),
            }
            if self.closed.load(Ordering::Acquire) || Instant::now() >= deadline {
                return ToolCallOutput::business_error(
                    "launch_stop_unconfirmed",
                    "已请求终止，尚未确认进程树退出，保留任务与资源。",
                    false,
                    Some("请用原 taskId 查询，不要重新提交任务。"),
                    Some(json!({"taskId": id, "status": "running", "stopRequested": true})),
                );
            }
            tokio::time::sleep(SHORT_POLL).await;
        }
    }

    fn begin_stop(&self, id: &str, owner: &str) -> Result<(), ToolCallOutput> {
        let mut state = self.state.lock();
        if self.closed.load(Ordering::Acquire) {
            return Err(failure("launch_shutdown", "后端正在关闭，未终止任务"));
        }
        let entry = match owned_entry(&mut state, id, owner)? {
            IndexedEntry::Full(entry) => entry,
            IndexedEntry::Finished(entry) => {
                let task =
                    entry.load_owned(&self.registry, id, owner, &mut LegacyRows::default())?;
                return Err(already_finished(&task));
            }
        };
        let _ = self.refresh_entry(entry);
        if entry.record.status != TaskStatus::Running {
            return Err(already_finished(&entry.record));
        }
        if entry.record.pid == std::process::id() {
            return Err(failure(
                "launch_identity_unknown",
                "登记 PID 指向当前后端，未发送终止",
            ));
        }
        let Evidence::Verified(process) = observe(&mut entry.record, true) else {
            return Err(failure(
                "launch_identity_unknown",
                "终止前暂无法确认 PID 身份，任务仍保留运行并将重试，未发送终止",
            ));
        };
        if let Some(control) = control_path_for(&entry.record) {
            write_atomic(control, b"cancel")
                .map_err(|error| failure("launch_stop_failed", error.to_string()))?;
        } else {
            entry.force_stop_sent |= process
                .terminate()
                .map_err(|error| failure("launch_stop_failed", error.to_string()))?;
            let _ = self.refresh_entry(entry);
        }
        Ok(())
    }
}

pub fn run_launch_bootstrap_cli(args: &[String]) -> i32 {
    launch_worker::run_bootstrap(args)
}

pub fn run_launch_worker_cli(args: &[String]) -> i32 {
    launch_worker::run_worker(args)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    #[serde(alias = "start")]
    Launch,
    Status,
    Kill,
    List,
    Clean,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaunchParams {
    command: Option<String>,
    cwd: Option<String>,
    log_dir: Option<String>,
    action: Option<Action>,
    task_id: Option<String>,
    tail_lines: Option<f64>,
    wait_seconds: Option<f64>,
    owner_id: Option<String>,
    #[serde(rename = "maxMemoryMB")]
    max_memory_mb: Option<u64>,
    #[serde(rename = "memoryRequestMB")]
    memory_request_mb: Option<u64>,
    on_terminal_event: Option<Value>,
}

impl LaunchParams {
    fn parse(mut args: Value) -> Result<Self, String> {
        let fields = args
            .as_object_mut()
            .ok_or_else(|| "launch 参数必须为对象".to_owned())?;
        if let Some(Value::String(action)) = fields.get_mut("action") {
            let normalized = action.trim().to_lowercase();
            if normalized.is_empty() {
                fields.remove("action");
            } else {
                *action = normalized;
            }
        }
        serde_json::from_value(args).map_err(|error| error.to_string())
    }

    fn validate(&self, cap: u64) -> Result<(), String> {
        if self
            .tail_lines
            .is_some_and(|number| !(1.0..=200.0).contains(&number))
        {
            return Err("tailLines 需在 1–200 之间".to_owned());
        }
        if self
            .wait_seconds
            .is_some_and(|number| !(0.0..=300.0).contains(&number))
        {
            return Err("waitSeconds 需在 0–300 之间".to_owned());
        }
        for (value, name) in [
            (self.max_memory_mb, "maxMemoryMB"),
            (self.memory_request_mb, "memoryRequestMB"),
        ] {
            if value.is_some_and(|number| !(MIN_PROCESS_TREE_MEMORY_MB..=cap).contains(&number)) {
                return Err(format!(
                    "{name} 需在 {MIN_PROCESS_TREE_MEMORY_MB}–{cap} 之间"
                ));
            }
        }
        Ok(())
    }
}

struct LaunchAttempt<'a> {
    leases: &'a ManagedLeaseRegistry,
    lease_id: Option<String>,
    files: Vec<PathBuf>,
}

impl<'a> LaunchAttempt<'a> {
    fn new(leases: &'a ManagedLeaseRegistry, lease_id: String) -> Self {
        Self {
            leases,
            lease_id: Some(lease_id),
            files: Vec::new(),
        }
    }
}

impl Drop for LaunchAttempt<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.lease_id.take() {
            self.leases.release(&id);
            for path in &self.files {
                let _ = fs::remove_file(path);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn make_spec(
    registry: &Registry,
    command: &str,
    cwd: PathBuf,
    log_dir: PathBuf,
    owner: String,
    max_memory_mb: u64,
    reservation_mb: u64,
    terminal_event: Option<launch_events::LaunchTerminalEventConfig>,
    emitter_source: Option<String>,
) -> WorkerSpec {
    let id = uuid::Uuid::new_v4().to_string();
    let path = |suffix| log_dir.join(format!("{id}.{suffix}"));
    let now = now_epoch_ms();
    let event_enabled = terminal_event.as_ref().is_some_and(|c| c.enabled);
    let event_receipt = event_enabled.then(|| registry.event_receipt_path(&id));
    let initial_delivery = terminal_event.as_ref().filter(|c| c.enabled).map(|cfg| {
        launch_events::TerminalEventDelivery {
            event_id: launch_events::stable_event_id(&id),
            state: launch_events::DeliveryState::Pending,
            attempts: 0,
            topic: cfg.topic.clone(),
            last_attempt_at_ms: None,
            emitted_at_ms: None,
            evaluated_subscriptions: None,
            matched_subscriptions: None,
            queued_deliveries: None,
            skipped_backpressure: None,
            last_error_code: None,
            emitter_source,
        }
    });
    WorkerSpec {
        registry_path: registry.task_path(&id),
        handshake_path: path("worker.json"),
        task: LaunchTask {
            id: id.clone(),
            pid: 0,
            command: command.to_owned(),
            command_hash: Some(command_hash(command, &cwd)),
            cwd,
            stdout_log: path("stdout.log"),
            stderr_log: path("stderr.log"),
            status: TaskStatus::Running,
            exit_code: None,
            start_time: now,
            created_at_ms: Some(now),
            owner_id: Some(owner),
            spec_path: Some(path("spec.json")),
            exit_marker_path: Some(path("done.json")),
            memory_metadata_path: Some(path("memory.json")),
            native_control_path: Some(path("cancel")),
            event_receipt_path: event_receipt,
            terminal_event,
            terminal_event_delivery: initial_delivery,
            launch_token: Some(uuid::Uuid::new_v4().to_string()),
            max_memory_mb: Some(max_memory_mb),
            reservation_mb: Some(reservation_mb),
            native_start_id: None,
            process_identity: None,
            finished_at_ms: None,
            missing_pid_since_ms: None,
            peak_memory_mb: None,
            memory_limit_hit: None,
            status_reason: None,
            extra: Default::default(),
        },
    }
}

fn refresh(task: &mut LaunchTask) {
    let now = now_epoch_ms();
    if let Some(marker) = ExitMarker::read(task, now) {
        apply_marker(task, marker);
        return;
    }
    if let Some(meta) = task
        .memory_metadata_path
        .as_deref()
        .and_then(|path| read_json::<Value>(path).ok())
    {
        if let Some(peak) = meta.get("peakMemoryBytes").and_then(Value::as_u64) {
            task.peak_memory_mb = Some(megabytes(peak));
        }
        if let Some(hit) = meta.get("memoryLimitHit").and_then(Value::as_bool) {
            task.memory_limit_hit = Some(hit);
        }
    }
    match observe(task, false) {
        Evidence::Verified(_) => {
            task.missing_pid_since_ms = None;
            task.status_reason = None;
        }
        Evidence::Unknown => {
            task.missing_pid_since_ms = None;
            task.status_reason = Some("无法读取或安全迁移 PID 启动标识，保留任务以便重试".into());
        }
        evidence @ (Evidence::Changed | Evidence::Gone) => {
            let changed = matches!(evidence, Evidence::Changed);
            let reason = if changed {
                "PID 启动标识不匹配当前任务"
            } else {
                "PID 已退出，未取得有效完成标记"
            };
            if task.exit_marker_path.is_some() {
                let missing = *task.missing_pid_since_ms.get_or_insert(now);
                if now.saturating_sub(missing) < MARKER_GRACE_MS {
                    task.status_reason = Some("PID 已退出，等待完成标记落盘".into());
                    return;
                }
                if let Some(marker) = ExitMarker::read(task, now_epoch_ms()) {
                    apply_marker(task, marker);
                } else {
                    finish(task, TaskStatus::Failed, None, now, Some(reason));
                }
            } else if changed {
                finish(task, TaskStatus::Failed, None, now, Some(reason));
            } else {
                finish(task, TaskStatus::Done, Some(0), now, None);
            }
        }
    }
}

fn apply_marker(task: &mut LaunchTask, marker: ExitMarker) {
    task.peak_memory_mb = marker
        .peak_memory_bytes
        .map(megabytes)
        .or(task.peak_memory_mb);
    task.memory_limit_hit = Some(marker.memory_limit_hit == Some(true));
    let reason = if marker.memory_limit_hit == Some(true) {
        Some("memory_limit")
    } else {
        marker.error.as_deref().or(marker.signal.as_deref())
    };
    let status = if marker.exit_code == Some(0) {
        TaskStatus::Done
    } else {
        TaskStatus::Failed
    };
    finish(
        task,
        status,
        marker.exit_code,
        marker.finished_at_ms.unwrap_or_else(now_epoch_ms),
        reason,
    );
}

fn finish(
    task: &mut LaunchTask,
    status: TaskStatus,
    exit: Option<i64>,
    at: u64,
    reason: Option<&str>,
) {
    task.status = status;
    task.exit_code = exit;
    task.finished_at_ms = Some(at);
    task.status_reason = reason.map(str::to_owned);
    task.missing_pid_since_ms = None;
}

fn megabytes(bytes: u64) -> u64 {
    bytes.saturating_add(512 * 1024) / (1024 * 1024)
}

fn nonempty_path(path: Option<String>) -> Option<PathBuf> {
    path.filter(|path| !path.is_empty()).map(PathBuf::from)
}

fn owned_entry<'a>(
    state: &'a mut State,
    id: &str,
    owner: &str,
) -> Result<&'a mut IndexedEntry, ToolCallOutput> {
    let Some(entry) = state.tasks.get_mut(id) else {
        return Err(failure(
            "launch_task_not_found",
            format!("未找到任务 {id}，可使用 list 查看当前可见任务"),
        ));
    };
    if entry.owner() != owner {
        return Err(failure(
            "launch_owner_mismatch",
            format!("launch 任务 {id} 不属于当前 owner，拒绝访问"),
        ));
    }
    Ok(entry)
}

fn remove_task_artifacts(registry: &Registry, task: &LaunchTask) {
    for (path, suffix) in [
        (Some(task.stdout_log.as_path()), "stdout.log"),
        (Some(task.stderr_log.as_path()), "stderr.log"),
        (task.exit_marker_path.as_deref(), "done.json"),
        (task.spec_path.as_deref(), "spec.json"),
        (task.memory_metadata_path.as_deref(), "memory.json"),
        (task.native_control_path.as_deref(), "cancel"),
    ] {
        if let Some(path) = path.filter(|path| {
            path.file_name().and_then(|name| name.to_str())
                == Some(&format!("{}.{suffix}", task.id))
        }) {
            let _ = fs::remove_file(path);
        }
    }
    let _ = fs::remove_file(registry.event_receipt_path(&task.id));
}

fn command_preview(command: &str) -> &str {
    command
        .char_indices()
        .nth(60)
        .map_or(command, |(end, _)| &command[..end])
}

fn elapsed_seconds(task: &LaunchTask) -> Option<u64> {
    let end = if task.status == TaskStatus::Running {
        Some(now_epoch_ms())
    } else {
        task.finished_at_ms
    };
    end.and_then(|end| end.checked_sub(task.start_time))
        .map(|ms| ms / 1_000)
}

fn format_elapsed(duration: Option<u64>) -> String {
    match duration {
        Some(seconds) if seconds >= 3_600 => format!(
            "{}h {}m {}s",
            seconds / 3_600,
            seconds / 60 % 60,
            seconds % 60
        ),
        Some(seconds) if seconds >= 60 => format!("{}m {}s", seconds / 60, seconds % 60),
        Some(seconds) => format!("{seconds}s"),
        None => "结束时间未知".into(),
    }
}

fn failure(code: &str, message: impl Into<String>) -> ToolCallOutput {
    ToolCallOutput::business_error(code, message, false, None, None)
}

async fn blocking(operation: impl FnOnce() -> ToolCallOutput + Send + 'static) -> ToolCallOutput {
    match tokio::task::spawn_blocking(operation).await {
        Ok(output) => output,
        Err(error) => failure("launch_operation_failed", error.to_string()),
    }
}

fn registry_warning(dirty: bool) -> &'static str {
    if dirty {
        "\n⚠️ 任务状态尚未落盘，请保留当前后端并沿原 taskId 查询，勿重跑"
    } else {
        ""
    }
}

fn task_view(task: &LaunchTask) -> Value {
    let mut view = json!({
        "taskId": task.id, "ownerId": task.owner(), "pid": task.pid,
        "status": task.status.as_str(), "exitCode": task.exit_code,
        "statusReason": task.status_reason, "finishedAtMs": task.finished_at_ms,
        "stdoutLog": task.stdout_log, "stderrLog": task.stderr_log,
        "memoryLimitHit": task.memory_limit_hit, "peakMemoryMB": task.peak_memory_mb,
        "maxMemoryMB": task.max_memory_mb, "reservationMB": task.reservation_mb,
    });
    if let Some(cfg) = &task.terminal_event {
        view["terminalEvent"] = json!(cfg);
    }
    if let Some(delivery) = &task.terminal_event_delivery {
        view["terminalEventDelivery"] = json!(delivery);
    }
    view
}

const TASK_FAILED_OUTPUT: (&str, &str) = (
    "launch_task_failed",
    "长任务未成功完成，请按原 taskId 查看退出原因和日志。",
);

fn launch_outcome(mut output: Value, error: Option<(&str, &str)>) -> Value {
    output["ok"] = json!(error.is_none());
    if let Some((code, message)) = error {
        output["error"] = json!({"code": code, "message": message, "retryable": false});
    }
    output
}

fn launched_command_started(task: &LaunchTask) -> Option<bool> {
    task.memory_metadata_path
        .as_deref()
        .and_then(|path| read_job_metadata(path).ok())
        .map(|info| info.command_started)
}

fn already_finished(task: &LaunchTask) -> ToolCallOutput {
    ToolCallOutput::ok(
        format!("⚠️ 任务 {} 已结束 ({})\n", task.id, task.status.as_str()),
        Some(launch_outcome(task_view(task), None)),
    )
}

fn launch_reply(
    task: &LaunchTask,
    dirty: bool,
    started: Option<bool>,
    emitter_configured: bool,
    emitter_id: Option<&'static str>,
) -> ToolCallOutput {
    let label = match (task.status, started) {
        (TaskStatus::Done, _) => "✅ 长任务已完成",
        (TaskStatus::Failed, _) => "❌ 长任务已失败",
        (TaskStatus::Running, Some(true)) => "🚀 长任务已启动",
        (TaskStatus::Running, _) => "⚠️ 长任务已登记，启动状态待确认，请沿原 taskId 查询，勿重跑",
    };
    let error = match (task.status, started) {
        (TaskStatus::Failed, _) => Some(TASK_FAILED_OUTPUT),
        (TaskStatus::Running, started) if started != Some(true) => Some((
            "launch_start_unconfirmed",
            "长任务已登记，请沿原 taskId 检查结果，勿重复启动。",
        )),
        _ => None,
    };
    let mut output = launch_outcome(task_view(task), error);
    output["commandStarted"] =
        json!(started.filter(|started| *started || task.status != TaskStatus::Running));
    let event_line = if let Some(cfg) = task.terminal_event.as_ref().filter(|c| c.enabled) {
        output["terminalEventEmitterConfigured"] = json!(emitter_configured);
        let topic_label = cfg
            .topic
            .as_deref()
            .unwrap_or("sandbox.launch.<state>");
        let event_id = launch_events::stable_event_id(&task.id);
        if emitter_configured {
            format!(
                "🔔 终态唤醒: 已启用 | topic={topic_label} | eventId={event_id} | emitter={}\n",
                emitter_id.unwrap_or(launch_events::DEFAULT_EMITTER_DISPLAY_ID)
            )
        } else {
            format!(
                "⚠️ 终态唤醒: 已启用但本机未检测到可用发射器（comm-core.exe / launch hook），请保留原 taskId 查询 | topic={topic_label} | eventId={event_id}\n"
            )
        }
    } else {
        String::new()
    };
    ToolCallOutput::ok(
        format!(
            "{label}{}\n📋 taskId: {}\n👤 ownerId: {}\n📂 PID: {}\n📁 cwd: {}\n调度请求: {}MB\n内存硬上限: {}MB\n{}📄 stdout: {}\n📄 stderr: {}\n",
            registry_warning(dirty), task.id, task.owner(), task.pid, task.cwd.display(),
            task.reservation(), task.max_memory_mb.unwrap_or(DEFAULT_TOOL_MEMORY_MB),
            event_line, task.stdout_log.display(), task.stderr_log.display(),
        ),
        Some(output),
    )
}

fn status_reply(task: &LaunchTask, dirty: bool, lines: usize) -> ToolCallOutput {
    let mut output = launch_outcome(
        task_view(task),
        (task.status == TaskStatus::Failed).then_some(TASK_FAILED_OUTPUT),
    );
    let stdout_size = fs::metadata(&task.stdout_log).map_or(0, |meta| meta.len());
    let stderr_size = fs::metadata(&task.stderr_log).map_or(0, |meta| meta.len());
    let log_tail = launch_log_tail(&task.stdout_log, lines);
    output["stdoutBytes"] = json!(stdout_size);
    output["stderrBytes"] = json!(stderr_size);
    let label = match task.status {
        TaskStatus::Running => "🔄 运行中",
        TaskStatus::Done => "✅ 已完成",
        TaskStatus::Failed => "❌ 已失败",
    };
    let reason = task
        .status_reason
        .as_deref()
        .map_or(String::new(), |reason| format!("\n⚠️ 状态说明: {reason}"));
    let event_delivery_line = task.terminal_event_delivery.as_ref().map_or(String::new(), |d| {
        let mut extra = String::new();
        if let (Some(m), Some(q)) = (d.matched_subscriptions, d.queued_deliveries) {
            extra.push_str(&format!(" | matched={m} queued={q}"));
        }
        if let Some(err) = &d.last_error_code {
            extra.push_str(&format!(" | err={err}"));
        }
        format!(
            "\n🔔 终态事件: state={} | attempts={} | eventId={}{}",
            d.state.as_str(),
            d.attempts,
            d.event_id,
            extra
        )
    });
    ToolCallOutput::ok(
        format!(
            "{} {label} | owner={} | {} | PID {} | exitCode={}{}{}\n📄 stdout {stdout_size} bytes | stderr {stderr_size} bytes\n📋 最近 {lines} 行:\n{log_tail}\n{}",
            task.id, task.owner(), format_elapsed(elapsed_seconds(task)), task.pid,
            task.exit_code.map_or_else(|| "null".into(), |code| code.to_string()),
            reason, event_delivery_line, registry_warning(dirty),
        ),
        Some(output),
    )
}

fn launch_log_tail(path: &Path, lines: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    const MAX_TAIL: u64 = 512 * 1024;
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return "(日志文件尚未创建)".into()
        }
        Err(error) => return format!("(读取失败: {error})"),
    };
    let loaded = (|| -> io::Result<_> {
        let size = file.metadata()?.len();
        let mut prefix = [0u8; 3];
        let prefix_size = file.read(&mut prefix)?;
        let utf16 = match &prefix[..prefix_size.min(2)] {
            [255, 254] => Some(true),
            [254, 255] => Some(false),
            _ => None,
        };
        let mut offset = size.saturating_sub(MAX_TAIL);
        if utf16.is_some() {
            offset += offset % 2;
        }
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::new();
        file.take(size - offset).read_to_end(&mut bytes)?;
        Ok((bytes, offset, utf16))
    })();
    let (bytes, offset, utf16) = match loaded {
        Ok(loaded) => loaded,
        Err(error) => return format!("(读取失败: {error})"),
    };
    let decoded = if let Some(little_endian) = utf16 {
        let words = bytes
            .chunks_exact(2)
            .map(|pair| {
                let pair = [pair[0], pair[1]];
                if little_endian {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect::<Vec<_>>();
        String::from_utf16_lossy(&words)
    } else {
        let bytes = if offset > 0 {
            let Some(line) = bytes.iter().position(|byte| *byte == b'\n') else {
                return "(日志尾部窗口内没有完整行，已保留原日志)".into();
            };
            &bytes[line + 1..]
        } else {
            bytes.as_slice()
        };
        match std::str::from_utf8(bytes) {
            Ok(text) => text.to_owned(),
            Err(error) if error.error_len().is_none() => {
                String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned()
            }
            Err(_) if !bytes.contains(&0) => match crate::win_job::decode_gb18030(bytes) {
                Some(text) => text,
                None => return "(日志含未知编码或非文本字节，已保留原日志)".into(),
            },
            Err(_) => return "(日志含未知编码或非文本字节，已保留原日志)".into(),
        }
    };
    let decoded = if utf16.is_some() && offset > 0 {
        let Some((_, tail)) = decoded.split_once('\n') else {
            return "(日志尾部窗口内没有完整行，已保留原日志)".into();
        };
        tail
    } else {
        decoded.trim_start_matches('\u{feff}')
    };
    static VT: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let decoded = VT
        .get_or_init(|| regex::Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("static ANSI regex"))
        .replace_all(decoded, "");
    if decoded
        .chars()
        .any(|letter| letter.is_control() && !matches!(letter, '\t' | '\r' | '\n'))
    {
        return "(日志含未知编码或非文本字节，已保留原日志)".into();
    }
    let tail = decoded
        .trim_end()
        .rsplitn(lines + 1, '\n')
        .collect::<Vec<_>>();
    if tail == [""] {
        return "(日志为空)".into();
    }
    let output = tail[..tail.len().min(lines)]
        .iter()
        .rev()
        .map(|line| line.trim_end_matches('\r'))
        .collect::<Vec<_>>()
        .join("\n");
    if offset > 0 {
        format!("(日志尾部已限于 {MAX_TAIL} bytes)\n{output}")
    } else {
        output
    }
}

#[cfg(test)]
mod param_compat_tests {
    use super::*;

    #[test]
    fn null_optional_fields_are_treated_as_omitted() {
        let parsed = LaunchParams::parse(json!({
            "command": "echo hi",
            "cwd": null,
            "logDir": null,
            "action": null,
            "taskId": null,
            "tailLines": null,
            "waitSeconds": null,
            "ownerId": null,
            "maxMemoryMB": null,
            "memoryRequestMB": null,
        }))
        .expect("null optional fields should parse as omitted");
        assert_eq!(parsed.command.as_deref(), Some("echo hi"));
        assert!(parsed.cwd.is_none());
        assert!(parsed.log_dir.is_none());
        assert!(parsed.action.is_none());
        assert!(parsed.task_id.is_none());
        assert!(parsed.tail_lines.is_none());
        assert!(parsed.wait_seconds.is_none());
        assert!(parsed.owner_id.is_none());
        assert!(parsed.max_memory_mb.is_none());
        assert!(parsed.memory_request_mb.is_none());
        assert!(parsed.validate(4096).is_ok());
    }

    #[test]
    fn wait_seconds_zero_is_allowed_while_out_of_range_rejected() {
        let ok = LaunchParams::parse(json!({
            "action": "status",
            "taskId": "task-1",
            "waitSeconds": 0,
        }))
        .expect("waitSeconds=0 should parse");
        assert_eq!(ok.wait_seconds, Some(0.0));
        assert!(ok.validate(4096).is_ok());

        let neg = LaunchParams::parse(json!({
            "action": "status",
            "taskId": "task-1",
            "waitSeconds": -1,
        }))
        .unwrap();
        assert!(neg.validate(4096).is_err());

        let too_big = LaunchParams::parse(json!({
            "action": "status",
            "taskId": "task-1",
            "waitSeconds": 301,
        }))
        .unwrap();
        assert!(too_big.validate(4096).is_err());

        let bad_tail = LaunchParams::parse(json!({
            "action": "status",
            "taskId": "task-1",
            "tailLines": 0,
        }))
        .unwrap();
        assert!(bad_tail.validate(4096).is_err());
    }

    #[test]
    fn action_start_and_launch_aliases_preserve_existing_actions() {
        let start = LaunchParams::parse(json!({
            "action": "start",
            "command": "echo hi",
        }))
        .expect("action=start alias should parse");
        assert_eq!(start.action, Some(Action::Launch));

        let launch = LaunchParams::parse(json!({
            "action": "launch",
            "command": "echo hi",
        }))
        .expect("action=launch should parse");
        assert_eq!(launch.action, Some(Action::Launch));

        let upper_start = LaunchParams::parse(json!({
            "action": " START ",
            "command": "echo hi",
        }))
        .expect("case-insensitive start alias should parse");
        assert_eq!(upper_start.action, Some(Action::Launch));

        let blank_action = LaunchParams::parse(json!({
            "action": "   ",
            "command": "echo hi",
        }))
        .expect("blank action string should be treated as omitted");
        assert!(blank_action.action.is_none());

        assert_eq!(
            LaunchParams::parse(json!({"action": "status"})).unwrap().action,
            Some(Action::Status)
        );
        assert_eq!(
            LaunchParams::parse(json!({"action": "kill"})).unwrap().action,
            Some(Action::Kill)
        );
        assert_eq!(
            LaunchParams::parse(json!({"action": "list"})).unwrap().action,
            Some(Action::List)
        );
        assert_eq!(
            LaunchParams::parse(json!({"action": "clean"})).unwrap().action,
            Some(Action::Clean)
        );
        assert!(LaunchParams::parse(json!({"action": "stop"})).is_err());
    }
}
