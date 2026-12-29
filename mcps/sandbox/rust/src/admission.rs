//! 全局实时水位资源接纳控制器（100% 复刻 1.18+ watermark 策略与 fixed 兼容模式）。
//!
//! 公开契约供 `exec`、`batch`、`session`、`launch`、`codex`、`smart_search` 与 `cold_bridge` 统一复用。

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Notify;

use crate::config::{read_env_f64, read_env_u64};
use crate::win_job::{now_epoch_ms, SystemMemorySample};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdmissionMode {
    Watermark,
    Fixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PressureLevel {
    Green,
    Yellow,
    Red,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionLimits {
    pub admission_mode: AdmissionMode,
    pub startup_observation_ms: u64,
    pub min_reservation_mb: u64,
    pub admission_limit_mb: u64,
    pub hard_limit_mb: u64,
    pub system_headroom_mb: u64,
    pub commit_headroom_mb: u64,
    pub commit_critical_floor_mb: u64,
    pub yellow_physical_memory_mb: u64,
    pub yellow_max_reservation_mb: u64,
    pub small_request_physical_weight: f64,
    pub pressure_sample_max_age_ms: u64,
    pub max_queue_size: usize,
}

impl AdmissionLimits {
    pub fn from_env() -> Self {
        let mode = match std::env::var("SANDBOX_ADMISSION_MODE")
            .unwrap_or_default()
            .trim()
            .to_lowercase()
            .as_str()
        {
            "fixed" => AdmissionMode::Fixed,
            _ => AdmissionMode::Watermark,
        };
        Self {
            admission_mode: mode,
            startup_observation_ms: read_env_u64(
                "SANDBOX_ADMISSION_STARTUP_OBSERVATION_MS",
                1000,
                100,
                10_000,
            ),
            min_reservation_mb: read_env_u64("SANDBOX_ADMISSION_MIN_RESERVATION_MB", 64, 16, 1024),
            admission_limit_mb: read_env_u64("SANDBOX_ADMISSION_LIMIT_MB", 1536, 128, 32768),
            hard_limit_mb: read_env_u64("SANDBOX_ADMISSION_HARD_LIMIT_MB", 2048, 256, 65536),
            system_headroom_mb: read_env_u64("SANDBOX_ADMISSION_SYSTEM_HEADROOM_MB", 512, 128, 8192),
            commit_headroom_mb: read_env_u64(
                "SANDBOX_ADMISSION_COMMIT_HEADROOM_MB",
                4096,
                512,
                32768,
            ),
            commit_critical_floor_mb: read_env_u64(
                "SANDBOX_ADMISSION_COMMIT_CRITICAL_FLOOR_MB",
                1536,
                256,
                16384,
            ),
            yellow_physical_memory_mb: read_env_u64(
                "SANDBOX_ADMISSION_YELLOW_PHYSICAL_MB",
                1536,
                512,
                16384,
            ),
            yellow_max_reservation_mb: {
                let key = if std::env::var_os("SANDBOX_ADMISSION_YELLOW_MAX_REQUEST_MB").is_some()
                {
                    "SANDBOX_ADMISSION_YELLOW_MAX_REQUEST_MB"
                } else {
                    "SANDBOX_ADMISSION_YELLOW_MAX_RESERVATION_MB"
                };
                read_env_u64(key, 192, 32, 1024)
            },
            small_request_physical_weight: {
                let key = if std::env::var_os("SANDBOX_ADMISSION_SMALL_PHYSICAL_WEIGHT").is_some()
                {
                    "SANDBOX_ADMISSION_SMALL_PHYSICAL_WEIGHT"
                } else {
                    "SANDBOX_ADMISSION_SMALL_WEIGHT"
                };
                read_env_f64(key, 0.25, 0.1, 1.0)
            },
            pressure_sample_max_age_ms: read_env_u64(
                "SANDBOX_ADMISSION_PRESSURE_MAX_AGE_MS",
                2000,
                500,
                30_000,
            ),
            max_queue_size: read_env_u64("SANDBOX_ADMISSION_MAX_QUEUE", 256, 16, 4096) as usize,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionDecision {
    pub admission_mode: AdmissionMode,
    #[serde(rename = "startupReservedMB")]
    pub startup_reserved_mb: u64,
    #[serde(rename = "reservedMB")]
    pub reserved_mb: u64,
    #[serde(rename = "protectedReservationMB")]
    pub protected_reservation_mb: u64,
    pub physical_reservation_weight: f64,
    #[serde(rename = "projectedPhysicalAvailableMB")]
    pub projected_physical_available_mb: Option<i64>,
    #[serde(rename = "projectedCommitAvailableMB")]
    pub projected_commit_available_mb: Option<i64>,
    pub pressure_sample_age_ms: Option<u64>,
    pub blocked_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionError {
    pub code: String,
    pub message: String,
    pub queue_wait_ms: u64,
    pub retry_after_ms: u64,
    pub admission_decision: AdmissionDecision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionSnapshot {
    pub limits: AdmissionLimits,
    pub pressure_level: PressureLevel,
    pub latest_sample: Option<SystemMemorySample>,
    pub sample_age_ms: Option<u64>,
    pub active_reserved_mb: u64,
    pub startup_reserved_mb: u64,
    pub active_leases: usize,
    pub observed_memory_mb: f64,
    pub peak_reserved_mb: u64,
    pub queued: usize,
    pub peak_queued: usize,
    pub wait_completed: u64,
    pub wait_timed_out: u64,
    pub wait_cancelled: u64,
    pub avg_wait_ms: u64,
    pub max_wait_ms: u64,
    pub recovery_pending: bool,
    pub recovery_failed: bool,
}

#[derive(Debug, Clone)]
pub struct LeaseRequest {
    pub owner_id: String,
    pub reservation_mb: u64,
    pub admission_budget_ms: u64,
    pub retry_attempt: u32,
    pub control: bool,
}

struct LeaseEntry {
    reserved_mb: u64,
    observed_mb: f64,
    #[allow(dead_code)]
    acquired_at_ms: u64,
    started_at_ms: Option<u64>,
    last_observed_at_ms: u64,
    last_growth_mb: f64,
    control: bool,
}

struct WaiterEntry {
    id: u64,
    #[allow(dead_code)]
    owner_id: String,
    reservation_mb: u64,
}

struct InnerState {
    limits: AdmissionLimits,
    latest_sample: Option<SystemMemorySample>,
    leases: HashMap<u64, LeaseEntry>,
    waiters: VecDeque<WaiterEntry>,
    peak_reserved_mb: u64,
    peak_queued: usize,
    wait_completed: u64,
    wait_timed_out: u64,
    wait_cancelled: u64,
    total_wait_ms: u64,
    max_wait_ms: u64,
    recovery_pending: bool,
    recovery_failed: bool,
    last_granted_owner: Option<String>,
}

pub struct AdmissionController {
    inner: Mutex<InnerState>,
    notify: Notify,
    next_id: AtomicU64,
}

pub struct AdmissionLease {
    id: u64,
    pub reserved_mb: u64,
    pub control: bool,
    pub acquired_at_ms: u64,
    released: AtomicBool,
    controller: Arc<AdmissionController>,
}

impl AdmissionLease {
    pub fn mark_started(&self) {
        if self.released.load(Ordering::Relaxed) {
            return;
        }
        let mut st = self.controller.inner.lock();
        if let Some(entry) = st.leases.get_mut(&self.id) {
            if entry.started_at_ms.is_none() {
                entry.started_at_ms = Some(now_epoch_ms());
            }
        }
    }

    pub fn observe_memory_mb(&self, memory_mb: f64) {
        if self.released.load(Ordering::Relaxed) || !memory_mb.is_finite() || memory_mb < 0.0 {
            return;
        }
        let mut st = self.controller.inner.lock();
        if let Some(entry) = st.leases.get_mut(&self.id) {
            if memory_mb > entry.observed_mb {
                entry.last_growth_mb += memory_mb - entry.observed_mb;
                entry.last_observed_at_ms = now_epoch_ms();
            }
            entry.observed_mb = memory_mb;
        }
    }

    pub fn release(&self) -> bool {
        if self.released.swap(true, Ordering::AcqRel) {
            return false;
        }
        {
            let mut st = self.controller.inner.lock();
            st.leases.remove(&self.id);
        }
        self.controller.notify.notify_waiters();
        true
    }
}

impl Drop for AdmissionLease {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

impl AdmissionController {
    pub fn new(limits: AdmissionLimits) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(InnerState {
                limits,
                latest_sample: None,
                leases: HashMap::new(),
                waiters: VecDeque::new(),
                peak_reserved_mb: 0,
                peak_queued: 0,
                wait_completed: 0,
                wait_timed_out: 0,
                wait_cancelled: 0,
                total_wait_ms: 0,
                max_wait_ms: 0,
                recovery_pending: false,
                recovery_failed: false,
                last_granted_owner: None,
            }),
            notify: Notify::new(),
            next_id: AtomicU64::new(1),
        })
    }

    pub fn update_system_sample(&self, sample: SystemMemorySample) {
        {
            let mut st = self.inner.lock();
            st.latest_sample = Some(sample);
            // 已被最新系统采样覆盖的成熟租约增长扣账归零
            for entry in st.leases.values_mut() {
                if entry.last_observed_at_ms > 0
                    && sample.observed_at_ms > entry.last_observed_at_ms
                {
                    entry.last_growth_mb = 0.0;
                }
            }
        }
        self.notify.notify_waiters();
    }

    pub fn set_recovery_state(&self, pending: bool, failed: bool) {
        {
            let mut st = self.inner.lock();
            st.recovery_pending = pending;
            st.recovery_failed = failed;
        }
        self.notify.notify_waiters();
    }

    /// 接纳既有后台恢复任务或冷桥租约（不阻塞等待队列，直接登记占用并可观测/释放）。
    pub fn adopt_lease(self: &Arc<Self>, reservation_mb: u64, control: bool) -> AdmissionLease {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let now = now_epoch_ms();
        {
            let mut st = self.inner.lock();
            st.leases.insert(
                id,
                LeaseEntry {
                    reserved_mb: reservation_mb,
                    observed_mb: 0.0,
                    acquired_at_ms: now,
                    started_at_ms: Some(now),
                    last_observed_at_ms: now,
                    last_growth_mb: 0.0,
                    control,
                },
            );
            let cur: u64 = st.leases.values().map(|e| e.reserved_mb).sum();
            st.peak_reserved_mb = st.peak_reserved_mb.max(cur);
        }
        AdmissionLease {
            id,
            reserved_mb: reservation_mb,
            control,
            acquired_at_ms: now,
            released: AtomicBool::new(false),
            controller: Arc::clone(self),
        }
    }

    pub fn derive_memory_request_mb(&self, max_memory_mb: u64, explicit_request_mb: Option<u64>) -> u64 {
        if let Some(req) = explicit_request_mb {
            return req.clamp(16, max_memory_mb.max(16));
        }
        let min_res = self.inner.lock().limits.min_reservation_mb;
        let quarter = (max_memory_mb + 3) / 4;
        quarter.max(min_res).min(max_memory_mb.max(16))
    }

    pub fn snapshot(&self) -> AdmissionSnapshot {
        let st = self.inner.lock();
        let now = now_epoch_ms();
        let (startup_reserved_mb, active_reserved_mb, observed_memory_mb) =
            Self::compute_accounting(&st, now);
        let sample_age_ms = st
            .latest_sample
            .map(|s| now.saturating_sub(s.observed_at_ms));
        let pressure_level = Self::compute_pressure_level(&st, sample_age_ms);
        let total_waits = st.wait_completed + st.wait_timed_out;
        let avg_wait_ms = if total_waits > 0 {
            st.total_wait_ms / total_waits
        } else {
            0
        };
        AdmissionSnapshot {
            limits: st.limits.clone(),
            pressure_level,
            latest_sample: st.latest_sample,
            sample_age_ms,
            active_reserved_mb,
            startup_reserved_mb,
            active_leases: st.leases.len(),
            observed_memory_mb,
            peak_reserved_mb: st.peak_reserved_mb,
            queued: st.waiters.len(),
            peak_queued: st.peak_queued,
            wait_completed: st.wait_completed,
            wait_timed_out: st.wait_timed_out,
            wait_cancelled: st.wait_cancelled,
            avg_wait_ms,
            max_wait_ms: st.max_wait_ms,
            recovery_pending: st.recovery_pending,
            recovery_failed: st.recovery_failed,
        }
    }

    fn compute_accounting(st: &InnerState, now_ms: u64) -> (u64, u64, f64) {
        let obs_win = st.limits.startup_observation_ms;
        let latest_ts = st.latest_sample.map(|s| s.observed_at_ms).unwrap_or(0);
        let mut startup_reserved: u64 = 0;
        let mut active_reserved: u64 = 0;
        let mut observed_sum: f64 = 0.0;

        for entry in st.leases.values() {
            if entry.control {
                continue;
            }
            active_reserved = active_reserved.saturating_add(entry.reserved_mb);
            observed_sum += entry.observed_mb;

            // 仍在启动盲区：尚未开始、或开始后未满观察窗口、或尚未被更新的系统采样覆盖
            let matured = match entry.started_at_ms {
                None => false,
                Some(started) => {
                    now_ms.saturating_sub(started) >= obs_win
                        && latest_ts >= started.saturating_add(obs_win)
                }
            };
            if !matured {
                let effective = entry.reserved_mb.max(entry.observed_mb.ceil() as u64);
                startup_reserved = startup_reserved.saturating_add(effective);
            } else if entry.last_growth_mb > 0.0 {
                startup_reserved =
                    startup_reserved.saturating_add(entry.last_growth_mb.ceil() as u64);
            }
        }
        (startup_reserved, active_reserved, observed_sum)
    }

    fn compute_pressure_level(st: &InnerState, sample_age_ms: Option<u64>) -> PressureLevel {
        let Some(sample) = st.latest_sample else {
            return PressureLevel::Yellow;
        };
        let age = sample_age_ms.unwrap_or(u64::MAX);
        if sample.low_memory
            || sample.physical_available_mb < st.limits.system_headroom_mb
            || sample.commit_available_mb < st.limits.commit_critical_floor_mb
        {
            return PressureLevel::Red;
        }
        if age > st.limits.pressure_sample_max_age_ms
            || sample.physical_available_mb < st.limits.yellow_physical_memory_mb
            || sample.commit_available_mb < st.limits.commit_headroom_mb
            || st.recovery_pending
            || st.recovery_failed
        {
            return PressureLevel::Yellow;
        }
        PressureLevel::Green
    }

    fn evaluate(&self, st: &InnerState, req_mb: u64, control: bool, now_ms: u64) -> AdmissionDecision {
        let (startup_reserved_mb, active_reserved_mb, _) = Self::compute_accounting(st, now_ms);
        let sample_age_ms = st
            .latest_sample
            .map(|s| now_ms.saturating_sub(s.observed_at_ms));
        let mut blocked_by = Vec::new();

        if control {
            return AdmissionDecision {
                admission_mode: st.limits.admission_mode,
                startup_reserved_mb,
                reserved_mb: req_mb,
                protected_reservation_mb: 0,
                physical_reservation_weight: 0.0,
                projected_physical_available_mb: st.latest_sample.map(|s| s.physical_available_mb as i64),
                projected_commit_available_mb: st.latest_sample.map(|s| s.commit_available_mb as i64),
                pressure_sample_age_ms: sample_age_ms,
                blocked_by,
            };
        }

        if st.recovery_pending {
            blocked_by.push("recovery_pending".to_string());
        }
        if st.recovery_failed {
            blocked_by.push("recovery_failed".to_string());
        }

        let is_small = req_mb <= st.limits.yellow_max_reservation_mb;
        let phys_weight = if is_small {
            st.limits.small_request_physical_weight
        } else {
            1.0
        };

        let (proj_phys, proj_commit) = match st.latest_sample {
            None => {
                blocked_by.push("pressure_sample_missing".to_string());
                (None, None)
            }
            Some(sample) => {
                let age = sample_age_ms.unwrap_or(u64::MAX);
                if age > st.limits.pressure_sample_max_age_ms {
                    blocked_by.push("pressure_sample_stale".to_string());
                }
                if sample.low_memory {
                    blocked_by.push("windows_low_memory".to_string());
                }
                // 契约对齐：未观测启动预留按 phys_weight (0.25) 计入物理风险，新请求本身不打折；全程 i128 防极值回绕
                let deduct_phys_i128 =
                    ((startup_reserved_mb as f64) * phys_weight).ceil() as i128 + req_mb as i128;
                let deduct_commit_i128 = (startup_reserved_mb as i128) + (req_mb as i128);
                let pp = ((sample.physical_available_mb as i128) - deduct_phys_i128)
                    .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
                let pc = ((sample.commit_available_mb as i128) - deduct_commit_i128)
                    .clamp(i64::MIN as i128, i64::MAX as i128) as i64;

                if sample.physical_available_mb < st.limits.system_headroom_mb
                    || pp < st.limits.system_headroom_mb as i64
                {
                    blocked_by.push("physical_memory_critical".to_string());
                }
                if sample.commit_available_mb < st.limits.commit_critical_floor_mb
                    || pc < st.limits.commit_critical_floor_mb as i64
                {
                    blocked_by.push("commit_memory_critical".to_string());
                }

                // 黄色水位：小请求（<= 192MB）在未触及紧急底线时可前进，重请求需满足重任务保留余量
                if !is_small {
                    if pp < st.limits.yellow_physical_memory_mb as i64 {
                        blocked_by.push("physical_memory_yellow".to_string());
                    }
                    if pc < st.limits.commit_headroom_mb as i64 {
                        blocked_by.push("commit_memory_yellow".to_string());
                    }
                }
                (Some(pp), Some(pc))
            }
        };

        if st.limits.admission_mode == AdmissionMode::Fixed {
            if active_reserved_mb.saturating_add(req_mb) > st.limits.admission_limit_mb {
                blocked_by.push("fixed_admission_limit".to_string());
            }
            if active_reserved_mb.saturating_add(req_mb) > st.limits.hard_limit_mb {
                blocked_by.push("fixed_hard_limit".to_string());
            }
        }

        AdmissionDecision {
            admission_mode: st.limits.admission_mode,
            startup_reserved_mb,
            reserved_mb: req_mb,
            protected_reservation_mb: req_mb,
            physical_reservation_weight: phys_weight,
            projected_physical_available_mb: proj_phys,
            projected_commit_available_mb: proj_commit,
            pressure_sample_age_ms: sample_age_ms,
            blocked_by,
        }
    }

    pub async fn acquire(
        self: &Arc<Self>,
        req: LeaseRequest,
    ) -> Result<AdmissionLease, AdmissionError> {
        let budget_ms = req.admission_budget_ms.min(10_000);
        let start = Instant::now();
        let waiter_id = self.next_id.fetch_add(1, Ordering::Relaxed);

        struct WaiterCleanupGuard {
            controller: Arc<AdmissionController>,
            waiter_id: u64,
            armed: bool,
        }
        impl Drop for WaiterCleanupGuard {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                let mut st = self.controller.inner.lock();
                let before = st.waiters.len();
                st.waiters.retain(|w| w.id != self.waiter_id);
                if st.waiters.len() < before {
                    st.wait_cancelled += 1;
                }
            }
        }

        // 快速路径：控制请求或立即可接纳
        {
            let mut st = self.inner.lock();
            if st.waiters.len() >= st.limits.max_queue_size && !req.control {
                let decision = self.evaluate(&st, req.reservation_mb, req.control, now_epoch_ms());
                return Err(AdmissionError {
                    code: "admission_queue_full".to_string(),
                    message: "等待队列已满，请稍后重试".to_string(),
                    queue_wait_ms: 0,
                    retry_after_ms: 1000,
                    admission_decision: decision,
                });
            }
            let now = now_epoch_ms();
            let decision = self.evaluate(&st, req.reservation_mb, req.control, now);
            if decision.blocked_by.is_empty() {
                return Ok(self.grant_locked(&mut st, waiter_id, &req, now));
            }
            st.waiters.push_back(WaiterEntry {
                id: waiter_id,
                owner_id: req.owner_id.clone(),
                reservation_mb: req.reservation_mb,
            });
            st.peak_queued = st.peak_queued.max(st.waiters.len());
        }

        // RAII 守卫：无论外层 tokio::select! 取消还是提前 drop，均确定性离队防残留
        let mut guard = WaiterCleanupGuard {
            controller: Arc::clone(self),
            waiter_id,
            armed: true,
        };

        // 等待循环（按 owner 公平轮转 + 不阻塞可接纳小请求）
        let deadline = start + Duration::from_millis(budget_ms);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let notified = self.notify.notified();
            let _ = tokio::time::timeout(remaining.min(Duration::from_millis(250)), notified).await;

            let mut st = self.inner.lock();
            let now = now_epoch_ms();
            let decision = self.evaluate(&st, req.reservation_mb, req.control, now);
            if decision.blocked_by.is_empty() {
                // 检查前面是否有同级更早可接纳的不同 owner（防饥饿轮转）
                let can_take = st
                    .waiters
                    .front()
                    .map(|w| w.id == waiter_id || w.reservation_mb > req.reservation_mb || st.last_granted_owner.as_deref() != Some(&req.owner_id))
                    .unwrap_or(true);
                if can_take {
                    st.waiters.retain(|w| w.id != waiter_id);
                    guard.armed = false;
                    let waited = start.elapsed().as_millis() as u64;
                    st.wait_completed += 1;
                    st.total_wait_ms += waited;
                    st.max_wait_ms = st.max_wait_ms.max(waited);
                    st.last_granted_owner = Some(req.owner_id.clone());
                    return Ok(self.grant_locked(&mut st, waiter_id, &req, now));
                }
            }

            if Instant::now() >= deadline {
                st.waiters.retain(|w| w.id != waiter_id);
                guard.armed = false;
                let waited = start.elapsed().as_millis() as u64;
                st.wait_timed_out += 1;
                st.total_wait_ms += waited;
                st.max_wait_ms = st.max_wait_ms.max(waited);
                let exp = req.retry_attempt.min(4);
                let retry_after_ms = 500u64 * (1u64 << exp);
                let reasons = decision.blocked_by.join(", ");
                return Err(AdmissionError {
                    code: "admission_timeout".to_string(),
                    message: format!(
                        "启动前资源接纳等待超时（{}ms，申请 {}MB，阻断因素: {}）",
                        waited, req.reservation_mb, reasons
                    ),
                    queue_wait_ms: waited,
                    retry_after_ms,
                    admission_decision: decision,
                });
            }
        }
    }

    fn grant_locked(
        self: &Arc<Self>,
        st: &mut InnerState,
        id: u64,
        req: &LeaseRequest,
        now_ms: u64,
    ) -> AdmissionLease {
        st.leases.insert(
            id,
            LeaseEntry {
                reserved_mb: req.reservation_mb,
                observed_mb: 0.0,
                acquired_at_ms: now_ms,
                started_at_ms: None,
                last_observed_at_ms: now_ms,
                last_growth_mb: 0.0,
                control: req.control,
            },
        );
        let cur: u64 = st.leases.values().filter(|e| !e.control).map(|e| e.reserved_mb).sum();
        st.peak_reserved_mb = st.peak_reserved_mb.max(cur);
        AdmissionLease {
            id,
            reserved_mb: req.reservation_mb,
            control: req.control,
            acquired_at_ms: now_ms,
            released: AtomicBool::new(false),
            controller: Arc::clone(self),
        }
    }

    /// 带取消信号的资源许可申请（供冷桥内部 stdio RPC 与后台任务使用）。
    pub async fn acquire_cancellable(
        self: &Arc<Self>,
        req: LeaseRequest,
        mut cancel_rx: tokio::sync::watch::Receiver<bool>,
    ) -> Result<AdmissionLease, AdmissionError> {
        let wait_start = Instant::now();
        if *cancel_rx.borrow() {
            let st = self.inner.lock();
            let decision = self.evaluate(&st, req.reservation_mb, req.control, now_epoch_ms());
            return Err(AdmissionError {
                code: "admission_aborted".to_string(),
                message: "资源接纳等待已取消".to_string(),
                queue_wait_ms: 0,
                retry_after_ms: 0,
                admission_decision: decision,
            });
        }
        tokio::select! {
            res = self.acquire(req.clone()) => res,
            _ = async move {
                loop {
                    if *cancel_rx.borrow() {
                        break;
                    }
                    if cancel_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => {
                // 注意：若 waiter 已入队，drop acquire future 时 WaiterCleanupGuard 已计 wait_cancelled += 1；
                // 此处不再重复递增，避免双倍计数。
                let queue_wait_ms = wait_start.elapsed().as_millis() as u64;
                let st = self.inner.lock();
                let decision = self.evaluate(&st, req.reservation_mb, req.control, now_epoch_ms());
                Err(AdmissionError {
                    code: "admission_aborted".to_string(),
                    message: "资源接纳等待已取消".to_string(),
                    queue_wait_ms,
                    retry_after_ms: 0,
                    admission_decision: decision,
                })
            }
        }
    }
}

/// 按字符串 `lease_id` + `tag` 托管的许可注册表（专供冷桥内部 stdio 反向 RPC 与长后台任务使用）。
/// 冷桥异常断开时调用 `release_all_by_tag("cold_bridge")` 即可确定性回收全部未释许可，杜绝内存记账泄漏。
pub struct ManagedLeaseRegistry {
    controller: Arc<AdmissionController>,
    entries: Mutex<HashMap<String, (String, AdmissionLease)>>,
}

impl ManagedLeaseRegistry {
    pub fn new(controller: Arc<AdmissionController>) -> Arc<Self> {
        Arc::new(Self {
            controller,
            entries: Mutex::new(HashMap::new()),
        })
    }

    pub fn controller(&self) -> &Arc<AdmissionController> {
        &self.controller
    }

    pub async fn acquire_managed(
        &self,
        tag: impl Into<String>,
        req: LeaseRequest,
        cancel_rx: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> Result<(String, u64), AdmissionError> {
        let lease = match cancel_rx {
            Some(rx) => self.controller.acquire_cancellable(req, rx).await?,
            None => self.controller.acquire(req).await?,
        };
        let reserved = lease.reserved_mb;
        let lease_id = uuid::Uuid::new_v4().to_string();
        self.entries
            .lock()
            .insert(lease_id.clone(), (tag.into(), lease));
        Ok((lease_id, reserved))
    }

    pub fn adopt_managed(&self, tag: impl Into<String>, reservation_mb: u64, control: bool) -> String {
        let lease = self.controller.adopt_lease(reservation_mb, control);
        let lease_id = uuid::Uuid::new_v4().to_string();
        self.entries
            .lock()
            .insert(lease_id.clone(), (tag.into(), lease));
        lease_id
    }

    pub fn mark_started(&self, lease_id: &str) -> bool {
        if let Some((_, lease)) = self.entries.lock().get(lease_id) {
            lease.mark_started();
            true
        } else {
            false
        }
    }

    #[allow(dead_code)]
    pub fn observe_memory_mb(&self, lease_id: &str, memory_mb: f64) -> bool {
        if let Some((_, lease)) = self.entries.lock().get(lease_id) {
            lease.observe_memory_mb(memory_mb);
            true
        } else {
            false
        }
    }

    pub fn release(&self, lease_id: &str) -> bool {
        if let Some((_, lease)) = self.entries.lock().remove(lease_id) {
            lease.release()
        } else {
            false
        }
    }

    pub fn release_all_by_tag(&self, tag: &str) -> usize {
        let mut map = self.entries.lock();
        let keys: Vec<String> = map
            .iter()
            .filter(|(_, (t, _))| t == tag)
            .map(|(k, _)| k.clone())
            .collect();
        let mut count = 0;
        for k in keys {
            if let Some((_, lease)) = map.remove(&k) {
                lease.release();
                count += 1;
            }
        }
        count
    }

    #[allow(dead_code)]
    pub fn active_count_by_tag(&self, tag: &str) -> usize {
        self.entries
            .lock()
            .values()
            .filter(|(t, _)| t == tag)
            .count()
    }
}

