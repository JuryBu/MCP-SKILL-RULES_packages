use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, Mutex};

const DEFAULT_IDLE_TTL_MS: u64 = 60_000;
const CONTROL_RPC_TIMEOUT_MS: u64 = 15_000;
const INITIALIZE_TIMEOUT_MS: u64 = 30_000;
const GRACEFUL_EXIT_WAIT_MS: u64 = 15_000;
const SHUTDOWN_MAX_CONVERGENCE_MS: u64 = 90_000;

/// 会阻塞停机的可收敛活跃工作原因（若全部为 0 且仅剩不可收敛启动失败，不永久死循环）。
const ACTIVE_DRAINABLE_REASONS: &[&str] = &[
    "inFlight",
    "activeBackgroundTasks",
    "queuedBackgroundTasks",
    "activeRecoveryWatches",
    "activeSchedulerAttempts",
    "pendingRecords",
    "pendingAutoSummaries",
    "activeCorpusTasks",
    "activeIsolatedWorkers",
    "activeProgressiveTasks",
    "activeProviderOperations",
    "activeMaintenance",
    "pendingTaskIds",
    "providerActiveLease",
    "providerUnknownOutcome",
];

enum WriterCmd {
    Line { req_id: Option<u64>, line: String },
    CloseStdin,
}

#[derive(Debug, Clone)]
pub struct NodeWorkerConfig {
    pub node_command: String,
    pub node_entry: PathBuf,
    pub data_root: PathBuf,
    pub idle_ttl_ms: u64,
    pub client_info: Value,
    pub protocol_version: String,
}

impl NodeWorkerConfig {
    pub fn from_env(data_root: PathBuf, default_node_entry: PathBuf) -> Self {
        let node_command = env::var("MEMORY_STORE_NODE_COMMAND")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "node".to_string());
        let node_entry = env::var("MEMORY_STORE_NODE_ENTRY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or(default_node_entry);
        let idle_ttl_ms = env::var("MEMORY_STORE_NODE_IDLE_TTL_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v >= 1_000)
            .unwrap_or(DEFAULT_IDLE_TTL_MS);

        Self {
            node_command,
            node_entry,
            data_root,
            idle_ttl_ms,
            client_info: json!({
                "name": "memory-store-rust-supervisor",
                "version": env!("CARGO_PKG_VERSION"),
            }),
            protocol_version: "2024-11-05".to_string(),
        }
    }
}

#[derive(Debug)]
pub enum WorkerCallError {
    /// 明确未受理（WORKER_DRAINING 或尚未写入子进程 stdin），可等待旧代退出或恢复后安全重投一次
    DrainingNotAccepted { owner_generation: Option<String> },
    /// Node 明确返回的 JSON-RPC 协议层错误
    JsonRpcError {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    /// 受理结果不明（崩溃、管道断开、超时或旧代仍在退出中）——严禁自动重发！
    UnknownOutcome(String),
}

struct RunningWorker {
    pid: u32,
    owner_generation: std::sync::RwLock<String>,
    writer_tx: mpsc::UnboundedSender<WriterCmd>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, WorkerCallError>>>>>,
    exit_rx: tokio::sync::watch::Receiver<bool>,
    exited_flag: Arc<AtomicBool>,
    retiring: AtomicBool,
}

impl RunningWorker {
    fn generation(&self) -> String {
        self.owner_generation.read().unwrap().clone()
    }

    fn set_generation(&self, gen: String) {
        *self.owner_generation.write().unwrap() = gen;
    }

    fn is_exited(&self) -> bool {
        self.exited_flag.load(Ordering::SeqCst)
    }

    fn is_retiring(&self) -> bool {
        self.retiring.load(Ordering::SeqCst)
    }

    fn request_close_stdin(&self) {
        self.retiring.store(true, Ordering::SeqCst);
        let _ = self.writer_tx.send(WriterCmd::CloseStdin);
    }

    async fn send_request(
        &self,
        next_id: &AtomicU64,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, WorkerCallError> {
        let req_id = next_id.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let line = serde_json::to_string(&payload)
            .map_err(|e| WorkerCallError::UnknownOutcome(format!("serialize failed: {e}")))?;

        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(req_id, tx);

        if self
            .writer_tx
            .send(WriterCmd::Line {
                req_id: Some(req_id),
                line,
            })
            .is_err()
        {
            self.pending.lock().await.remove(&req_id);
            return Err(WorkerCallError::DrainingNotAccepted {
                owner_generation: Some(self.generation()),
            });
        }

        match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(Ok(val)) => val,
                Ok(Err(_)) => Err(WorkerCallError::UnknownOutcome(
                    "managed Node worker exited while request was in flight".to_string(),
                )),
                Err(_) => {
                    self.pending.lock().await.remove(&req_id);
                    Err(WorkerCallError::UnknownOutcome(format!(
                        "managed Node worker RPC timed out after {}ms ({method})",
                        dur.as_millis()
                    )))
                }
            },
            None => match rx.await {
                Ok(val) => val,
                Err(_) => Err(WorkerCallError::UnknownOutcome(
                    "managed Node worker exited while request was in flight".to_string(),
                )),
            },
        }
    }

    fn send_notification(&self, method: &str, params: Value) -> Result<(), WorkerCallError> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let line = serde_json::to_string(&payload)
            .map_err(|e| WorkerCallError::UnknownOutcome(format!("serialize failed: {e}")))?;
        self.writer_tx
            .send(WriterCmd::Line { req_id: None, line })
            .map_err(|_| WorkerCallError::UnknownOutcome("worker stdin closed".to_string()))
    }
}

pub struct CounterGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for CounterGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 单实例按需短命 Node Worker 托管器：
/// - 同一时刻全数据根最多只允许 1 个受管 Node Worker；
/// - `spawn` 后立即入槽，握手失败亦走 `retire_worker_locked` 等真实退出，杜绝双 Writer；
/// - 剥离 `Child` 锁，由唯一专用 `exit_reaper` 协程直等 `child.wait().await`（不依赖 stdout EOF，无死锁）；
/// - 快路径持 `worker` 锁原子递增 `worker_in_flight`，闭合 `maybe_drain_idle` / `probe_can_shutdown` TOCTOU 竞态；
/// - `shutdown_gracefully` 遵守同一代 `canShutdown=true` 门禁，同时区分可收敛在途写 vs 不可收敛阻断并支持二次 SIGINT 逃生。
pub struct NodeWorkerSupervisor {
    config: NodeWorkerConfig,
    lifecycle_lock: Mutex<()>,
    worker: Mutex<Option<Arc<RunningWorker>>>,
    next_rpc_id: AtomicU64,
    worker_in_flight: Arc<AtomicUsize>,
    total_in_flight: Arc<AtomicUsize>,
    startup_scan_done: AtomicBool,
    last_activity_ms: AtomicI64,
    shutting_down: AtomicBool,
}

impl NodeWorkerSupervisor {
    pub fn new(config: NodeWorkerConfig) -> Arc<Self> {
        Arc::new(Self {
            config,
            lifecycle_lock: Mutex::new(()),
            worker: Mutex::new(None),
            next_rpc_id: AtomicU64::new(1),
            worker_in_flight: Arc::new(AtomicUsize::new(0)),
            total_in_flight: Arc::new(AtomicUsize::new(0)),
            startup_scan_done: AtomicBool::new(false),
            last_activity_ms: AtomicI64::new(chrono::Utc::now().timestamp_millis()),
            shutting_down: AtomicBool::new(false),
        })
    }

    pub fn idle_ttl_ms(&self) -> u64 {
        self.config.idle_ttl_ms
    }

    pub fn mark_startup_scan_done(&self) {
        self.startup_scan_done.store(true, Ordering::SeqCst);
    }

    pub fn enter_total_in_flight(&self) -> CounterGuard {
        self.total_in_flight.fetch_add(1, Ordering::SeqCst);
        CounterGuard {
            counter: self.total_in_flight.clone(),
        }
    }

    pub async fn is_worker_running(&self) -> bool {
        let guard = self.worker.lock().await;
        guard.as_ref().map(|w| !w.is_exited()).unwrap_or(false)
    }

    /// 供 Rust Broker 关 stdin 前无损核验排空（带 token 验权，不触发 CloseStdin）。
    pub async fn probe_can_shutdown(&self) -> Value {
        if !self.startup_scan_done.load(Ordering::SeqCst) {
            return json!({
                "canShutdown": false,
                "activeNode": self.is_worker_running().await,
                "inFlight": self.total_in_flight.load(Ordering::SeqCst),
                "blockingReasons": ["startupScanPending"],
                "pendingTaskIds": [],
                "unknownOutcomeTaskIds": [],
            });
        }

        let _guard = self.lifecycle_lock.lock().await;
        let pre_in_flight = self.total_in_flight.load(Ordering::SeqCst);
        let provider_issues = crate::startup_scan::scan_provider_control_issues(&self.config.data_root);

        let current = {
            let guard = self.worker.lock().await;
            guard.clone()
        };

        let Some(worker) = current else {
            let post_in_flight = self.total_in_flight.load(Ordering::SeqCst);
            let mut reasons = provider_issues;
            if pre_in_flight > 0 || post_in_flight > 0 {
                reasons.push("rustInFlight".to_string());
            }
            return json!({
                "canShutdown": reasons.is_empty(),
                "activeNode": false,
                "inFlight": post_in_flight,
                "blockingReasons": reasons,
                "pendingTaskIds": [],
                "unknownOutcomeTaskIds": [],
            });
        };

        if worker.is_exited() {
            self.clear_slot_if_same_and_exited(&worker).await;
            let post_in_flight = self.total_in_flight.load(Ordering::SeqCst);
            let mut reasons = provider_issues;
            if pre_in_flight > 0 || post_in_flight > 0 {
                reasons.push("rustInFlight".to_string());
            }
            return json!({
                "canShutdown": reasons.is_empty(),
                "activeNode": false,
                "inFlight": post_in_flight,
                "blockingReasons": reasons,
                "pendingTaskIds": [],
                "unknownOutcomeTaskIds": [],
            });
        }

        if worker.is_retiring() {
            return json!({
                "canShutdown": false,
                "activeNode": true,
                "inFlight": self.total_in_flight.load(Ordering::SeqCst),
                "ownerPid": worker.pid,
                "ownerGeneration": worker.generation(),
                "blockingReasons": ["workerRetiring"],
                "pendingTaskIds": [],
                "unknownOutcomeTaskIds": [],
            });
        }

        let status_res = worker
            .send_request(
                &self.next_rpc_id,
                "memory-store/workerStatus",
                json!({}),
                Some(Duration::from_millis(CONTROL_RPC_TIMEOUT_MS)),
            )
            .await;

        let post_in_flight = self.total_in_flight.load(Ordering::SeqCst);
        let worker_in_flight = self.worker_in_flight.load(Ordering::SeqCst);
        let post_provider_issues =
            crate::startup_scan::scan_provider_control_issues(&self.config.data_root);

        match status_res {
            Ok(st) => {
                let mut reasons: Vec<String> = st
                    .get("blockingReasons")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                if pre_in_flight > 0 || post_in_flight > 0 || worker_in_flight > 0 {
                    reasons.push("rustInFlight".to_string());
                }
                for issue in post_provider_issues {
                    if !reasons.contains(&issue) {
                        reasons.push(issue);
                    }
                }
                let node_can_drain = st
                    .get("canDrain")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let can_shutdown = node_can_drain && reasons.is_empty();
                json!({
                    "canShutdown": can_shutdown,
                    "activeNode": true,
                    "inFlight": post_in_flight,
                    "ownerPid": worker.pid,
                    "ownerGeneration": worker.generation(),
                    "blockingReasons": reasons,
                    "pendingTaskIds": st.get("pendingTaskIds").cloned().unwrap_or_else(|| json!([])),
                    "unknownOutcomeTaskIds": st.get("unknownOutcomeTaskIds").cloned().unwrap_or_else(|| json!([])),
                    "nextWakeAtMs": st.get("nextWakeAtMs").cloned().unwrap_or(Value::Null),
                })
            }
            Err(_) => json!({
                "canShutdown": false,
                "activeNode": true,
                "inFlight": post_in_flight,
                "ownerPid": worker.pid,
                "ownerGeneration": worker.generation(),
                "blockingReasons": ["workerStatusUnknown"],
                "pendingTaskIds": [],
                "unknownOutcomeTaskIds": [],
            }),
        }
    }

    pub async fn ensure_started_for_recovery(&self) -> Result<(), WorkerCallError> {
        let _guard = self.lifecycle_lock.lock().await;
        if self.shutting_down.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _ = self.ensure_worker_locked().await?;
        self.touch_activity();
        Ok(())
    }

    /// 透传标准 `tools/call` 到受管单实例 Node Worker。
    /// 若命中确定未受理的 `WORKER_DRAINING`，持在途计数直至恢复/等旧代退完后重投一次；
    /// 受理不明（超时/崩溃）绝不自动重发！
    pub async fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, WorkerCallError> {
        for attempt in 0..2 {
            let (worker, in_flight_guard) = self.acquire_ready_worker_and_enter().await?;
            self.touch_activity();
            let call_res = worker
                .send_request(
                    &self.next_rpc_id,
                    "tools/call",
                    json!({
                        "name": name,
                        "arguments": arguments,
                    }),
                    None,
                )
                .await;
            self.touch_activity();

            match call_res {
                Ok(val) => {
                    if let Some(gen) = detect_draining_rejection(&val) {
                        if attempt == 0 && !self.shutting_down.load(Ordering::SeqCst) {
                            eprintln!(
                                "[memory-store-rust] tools/call({name}) received WORKER_DRAINING (gen={gen:?}), handling drain/resume to retry once"
                            );
                            // 保持 in_flight_guard 直到进入 handle_draining_rejection 拿锁，防止 idle 误判 still_idle=true
                            self.handle_draining_rejection(
                                if gen.is_empty() { None } else { Some(gen.as_str()) },
                                in_flight_guard,
                            )
                            .await;
                            continue;
                        }
                        drop(in_flight_guard);
                        return Err(WorkerCallError::DrainingNotAccepted {
                            owner_generation: if gen.is_empty() { None } else { Some(gen) },
                        });
                    }
                    drop(in_flight_guard);
                    return Ok(val);
                }
                Err(WorkerCallError::DrainingNotAccepted { owner_generation }) => {
                    if attempt == 0 && !self.shutting_down.load(Ordering::SeqCst) {
                        self.handle_draining_rejection(owner_generation.as_deref(), in_flight_guard)
                            .await;
                        continue;
                    }
                    drop(in_flight_guard);
                    return Err(WorkerCallError::DrainingNotAccepted { owner_generation });
                }
                Err(WorkerCallError::JsonRpcError {
                    code,
                    message,
                    data,
                }) => {
                    let is_draining = message.contains("WORKER_DRAINING")
                        || data
                            .as_ref()
                            .and_then(|d| d.get("code"))
                            .and_then(|c| c.as_str())
                            == Some("WORKER_DRAINING");
                    if is_draining && attempt == 0 && !self.shutting_down.load(Ordering::SeqCst) {
                        let gen = data
                            .as_ref()
                            .and_then(|d| d.get("ownerGeneration"))
                            .and_then(|g| g.as_str())
                            .map(|s| s.to_string());
                        self.handle_draining_rejection(gen.as_deref(), in_flight_guard)
                            .await;
                        continue;
                    }
                    drop(in_flight_guard);
                    return Err(WorkerCallError::JsonRpcError {
                        code,
                        message,
                        data,
                    });
                }
                Err(other) => {
                    drop(in_flight_guard);
                    self.cleanup_exited_worker().await;
                    return Err(other);
                }
            }
        }
        Err(WorkerCallError::UnknownOutcome(
            "managed Node worker remained draining after retry".to_string(),
        ))
    }

    /// 定时空闲巡检：仅在无在途调用且空闲超过 `idle_ttl_ms` 时发起安全排空。
    pub async fn maybe_drain_idle(&self) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        if self.worker_in_flight.load(Ordering::SeqCst) > 0 {
            return;
        }
        let now_ms = chrono::Utc::now().timestamp_millis();
        let last = self.last_activity_ms.load(Ordering::SeqCst);
        if (now_ms - last) < (self.config.idle_ttl_ms as i64) {
            return;
        }

        let Ok(_guard) = self.lifecycle_lock.try_lock() else {
            return;
        };
        if self.shutting_down.load(Ordering::SeqCst)
            || self.worker_in_flight.load(Ordering::SeqCst) > 0
        {
            return;
        }
        let current = {
            let guard = self.worker.lock().await;
            guard.clone()
        };
        let Some(worker) = current else {
            return;
        };
        if worker.is_exited() {
            self.clear_slot_if_same_and_exited(&worker).await;
            return;
        }
        if worker.is_retiring() {
            let _ = self.wait_retiring_exit_locked(&worker).await;
            return;
        }

        let expected_gen = worker.generation();
        let drain_res = worker
            .send_request(
                &self.next_rpc_id,
                "memory-store/workerDrain",
                json!({
                    "expectedOwnerGeneration": expected_gen,
                    "reason": "idle_ttl",
                    "drainTimeoutMs": 5000,
                }),
                Some(Duration::from_millis(CONTROL_RPC_TIMEOUT_MS)),
            )
            .await;

        let Ok(ticket) = drain_res else {
            eprintln!("[memory-store-rust] idle workerDrain timed out or failed; attempting workerResume to avoid stuck draining state");
            if !self.shutting_down.load(Ordering::SeqCst) && !worker.is_exited() {
                let _ = worker
                    .send_request(
                        &self.next_rpc_id,
                        "memory-store/workerResume",
                        json!({ "expectedOwnerGeneration": expected_gen }),
                        Some(Duration::from_millis(5_000)),
                    )
                    .await;
            }
            self.touch_activity();
            return;
        };

        let can_shutdown = ticket
            .get("canShutdown")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let ticket_gen = ticket
            .get("ownerGeneration")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        // 持 worker 锁原子检查 in_flight==0 并置 retiring=true，防止与快路径 acquire 产生 TOCTOU
        let approved_and_locked = if can_shutdown && ticket_gen == expected_gen {
            let guard = self.worker.lock().await;
            let same_alive = guard
                .as_ref()
                .map(|w| w.generation() == expected_gen && !w.is_exited() && !w.is_retiring())
                .unwrap_or(false);
            if same_alive && self.worker_in_flight.load(Ordering::SeqCst) == 0 {
                worker.request_close_stdin();
                true
            } else {
                false
            }
        } else {
            false
        };

        if approved_and_locked {
            eprintln!(
                "[memory-store-rust] workerDrain approved (pid={}, gen={expected_gen}); closing stdin for graceful exit",
                worker.pid
            );
            let _ = self.wait_retiring_exit_locked(&worker).await;
        } else {
            let blocking = ticket
                .get("blockingReasons")
                .cloned()
                .unwrap_or_else(|| json!([]));
            eprintln!(
                "[memory-store-rust] workerDrain deferred (canShutdown={can_shutdown}, blocking={blocking}); resuming Node worker"
            );
            if !self.shutting_down.load(Ordering::SeqCst) && !worker.is_exited() && !worker.is_retiring() {
                let _ = worker
                    .send_request(
                        &self.next_rpc_id,
                        "memory-store/workerResume",
                        json!({ "expectedOwnerGeneration": expected_gen }),
                        Some(Duration::from_millis(CONTROL_RPC_TIMEOUT_MS)),
                    )
                    .await;
            }
            self.touch_activity();
        }
    }

    /// 进程总关闭（stdin EOF / SIGINT / 父进程死亡）：
    /// - 严格遵守同一代 `canShutdown === true` 门禁，绝不截断仍在执行写入/摘要/Record 的子进程；
    /// - 区分「可收敛在途活」与「不可收敛启动阻断（如损坏态导致 providerReady/recordReady 永久 false）」；
    /// - 引入最大收敛上限（90s）与二次 SIGINT 逃生，超限且无活跃在途写时显式关 stdin 让 Node 走自身 12s `gracefulExit` 收尾，绝不永久死循环成双孤儿。
    pub async fn shutdown_gracefully(&self, reason: &str) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let _guard = self.lifecycle_lock.lock().await;
        let started = Instant::now();
        let mut non_drainable_streak = 0u32;

        loop {
            let current = {
                let guard = self.worker.lock().await;
                guard.clone()
            };
            let Some(worker) = current else {
                return;
            };
            if worker.is_exited() {
                self.clear_slot_if_same_and_exited(&worker).await;
                return;
            }
            if worker.is_retiring() {
                let exited = self.wait_retiring_exit_locked(&worker).await;
                if exited {
                    return;
                }
                if started.elapsed() >= Duration::from_millis(SHUTDOWN_MAX_CONVERGENCE_MS) {
                    eprintln!(
                        "[memory-store-rust] shutdown({reason}): retiring Node worker (pid={}) did not exit within {}ms; leaving without force-kill",
                        worker.pid, SHUTDOWN_MAX_CONVERGENCE_MS
                    );
                    return;
                }
                continue;
            }

            let expected_gen = worker.generation();
            let drain_fut = worker.send_request(
                &self.next_rpc_id,
                "memory-store/workerDrain",
                json!({
                    "expectedOwnerGeneration": expected_gen,
                    "reason": reason,
                    "drainTimeoutMs": 5000,
                }),
                Some(Duration::from_millis(CONTROL_RPC_TIMEOUT_MS)),
            );

            let drain_res = tokio::select! {
                biased;
                _ = tokio::signal::ctrl_c() => {
                    eprintln!("[memory-store-rust] shutdown({reason}): second SIGINT received; closing Node stdin for final gracefulExit");
                    let _ = self.retire_worker_locked(worker).await;
                    return;
                }
                res = drain_fut => res,
            };

            match drain_res {
                Ok(ticket) => {
                    let can_shutdown = ticket
                        .get("canShutdown")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let ticket_gen = ticket
                        .get("ownerGeneration")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if can_shutdown && ticket_gen == expected_gen {
                        eprintln!(
                            "[memory-store-rust] shutdown({reason}): workerDrain approved (pid={}, gen={expected_gen}); closing stdin",
                            worker.pid
                        );
                        let _ = self.retire_worker_locked(worker).await;
                        return;
                    }

                    let reasons: Vec<String> = ticket
                        .get("blockingReasons")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                .collect()
                        })
                        .unwrap_or_default();
                    let has_active_drainable = reasons
                        .iter()
                        .any(|r| ACTIVE_DRAINABLE_REASONS.contains(&r.as_str()));

                    if !has_active_drainable && self.worker_in_flight.load(Ordering::SeqCst) == 0 {
                        non_drainable_streak += 1;
                    } else {
                        non_drainable_streak = 0;
                    }

                    let elapsed_ms = started.elapsed().as_millis() as u64;
                    if non_drainable_streak >= 3 || (elapsed_ms >= SHUTDOWN_MAX_CONVERGENCE_MS && !has_active_drainable) {
                        eprintln!(
                            "[memory-store-rust] shutdown({reason}): no active drainable work remains (non-convergent blocking={reasons:?}, streak={non_drainable_streak}); handing off to Node gracefulExit via stdin close"
                        );
                        let _ = self.retire_worker_locked(worker).await;
                        return;
                    }

                    let pending_ids = ticket
                        .get("pendingTaskIds")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    eprintln!(
                        "[memory-store-rust] shutdown({reason}) waiting for active work (pid={}, gen={expected_gen}, blocking={reasons:?}, pendingTaskIds={pending_ids})",
                        worker.pid
                    );
                }
                Err(err) => {
                    if worker.is_exited() {
                        self.clear_slot_if_same_and_exited(&worker).await;
                        return;
                    }
                    if started.elapsed() >= Duration::from_millis(SHUTDOWN_MAX_CONVERGENCE_MS) {
                        eprintln!(
                            "[memory-store-rust] shutdown({reason}): workerDrain stayed unknown for {}ms ({err:?}); closing stdin for Node gracefulExit",
                            SHUTDOWN_MAX_CONVERGENCE_MS
                        );
                        let _ = self.retire_worker_locked(worker).await;
                        return;
                    }
                    eprintln!(
                        "[memory-store-rust] shutdown({reason}): workerDrain outcome unknown ({err:?}); refusing to cut stdin prematurely, retrying"
                    );
                }
            }

            tokio::select! {
                biased;
                _ = tokio::signal::ctrl_c() => {
                    eprintln!("[memory-store-rust] shutdown({reason}): second SIGINT received; closing Node stdin for final gracefulExit");
                    let _ = self.retire_worker_locked(worker).await;
                    return;
                }
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
        }
    }

    fn touch_activity(&self) {
        self.last_activity_ms
            .store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
    }

    /// 原子检查 `!retiring && !exited` 并在 `worker` 锁内递增 `worker_in_flight`，彻底消除与 `maybe_drain_idle` 的 TOCTOU 竞态。
    async fn acquire_ready_worker_and_enter(
        &self,
    ) -> Result<(Arc<RunningWorker>, CounterGuard), WorkerCallError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(WorkerCallError::UnknownOutcome(
                "supervisor is shutting down".to_string(),
            ));
        }
        {
            let guard = self.worker.lock().await;
            if let Some(ref w) = *guard {
                if !w.is_exited() && !w.is_retiring() {
                    self.worker_in_flight.fetch_add(1, Ordering::SeqCst);
                    return Ok((
                        w.clone(),
                        CounterGuard {
                            counter: self.worker_in_flight.clone(),
                        },
                    ));
                }
            }
        }

        let _life = self.lifecycle_lock.lock().await;
        let w = self.ensure_worker_locked().await?;
        let guard = self.worker.lock().await;
        let _ = &*guard;
        if w.is_exited() || w.is_retiring() {
            return Err(WorkerCallError::DrainingNotAccepted {
                owner_generation: Some(w.generation()),
            });
        }
        self.worker_in_flight.fetch_add(1, Ordering::SeqCst);
        Ok((
            w,
            CounterGuard {
                counter: self.worker_in_flight.clone(),
            },
        ))
    }

    async fn handle_draining_rejection(
        &self,
        rejected_gen: Option<&str>,
        in_flight_guard: CounterGuard,
    ) {
        let _guard = self.lifecycle_lock.lock().await;
        // 拿到 lifecycle_lock 后即可释放旧尝试的 in_flight_guard，保证期间 maybe_drain_idle 无法抢锁误判 still_idle
        drop(in_flight_guard);

        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let current = {
            let guard = self.worker.lock().await;
            guard.clone()
        };
        let Some(w) = current else {
            return;
        };
        if w.is_exited() {
            self.clear_slot_if_same_and_exited(&w).await;
            return;
        }
        let cur_gen = w.generation();
        if !rejected_gen.map(|g| g == cur_gen).unwrap_or(true) {
            return;
        }
        if w.is_retiring() {
            let _ = self.wait_retiring_exit_locked(&w).await;
            return;
        }
        let resume = w
            .send_request(
                &self.next_rpc_id,
                "memory-store/workerResume",
                json!({ "expectedOwnerGeneration": cur_gen }),
                Some(Duration::from_millis(5_000)),
            )
            .await;
        if resume.is_err() && w.is_exited() {
            self.clear_slot_if_same_and_exited(&w).await;
        }
    }

    async fn cleanup_exited_worker(&self) {
        let _guard = self.lifecycle_lock.lock().await;
        let current = {
            let guard = self.worker.lock().await;
            guard.clone()
        };
        if let Some(w) = current {
            if w.is_exited() {
                self.clear_slot_if_same_and_exited(&w).await;
            }
        }
    }

    async fn clear_slot_if_same_and_exited(&self, target: &Arc<RunningWorker>) {
        if !target.is_exited() {
            return;
        }
        let mut guard = self.worker.lock().await;
        if guard
            .as_ref()
            .map(|w| Arc::ptr_eq(w, target))
            .unwrap_or(false)
        {
            *guard = None;
        }
    }

    async fn retire_worker_locked(&self, worker: Arc<RunningWorker>) -> bool {
        worker.request_close_stdin();
        self.wait_retiring_exit_locked(&worker).await
    }

    async fn wait_retiring_exit_locked(&self, worker: &Arc<RunningWorker>) -> bool {
        if worker.is_exited() {
            self.clear_slot_if_same_and_exited(worker).await;
            return true;
        }
        let mut rx = worker.exit_rx.clone();
        let confirmed_exit = matches!(
            tokio::time::timeout(
                Duration::from_millis(GRACEFUL_EXIT_WAIT_MS),
                rx.wait_for(|&exited| exited),
            )
            .await,
            Ok(Ok(ref flag)) if **flag
        ) && worker.is_exited();

        if confirmed_exit {
            self.clear_slot_if_same_and_exited(worker).await;
            eprintln!(
                "[memory-store-rust] managed Node worker (pid={}, gen={}) exited gracefully",
                worker.pid,
                worker.generation()
            );
            true
        } else {
            eprintln!(
                "[memory-store-rust] managed Node worker (pid={}, gen={}) still retiring after {}ms; slot retained, refusing to spawn second writer",
                worker.pid,
                worker.generation(),
                GRACEFUL_EXIT_WAIT_MS
            );
            false
        }
    }

    async fn ensure_worker_locked(&self) -> Result<Arc<RunningWorker>, WorkerCallError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(WorkerCallError::UnknownOutcome(
                "supervisor is shutting down".to_string(),
            ));
        }

        let existing = {
            let guard = self.worker.lock().await;
            guard.clone()
        };
        if let Some(w) = existing {
            if w.is_exited() {
                self.clear_slot_if_same_and_exited(&w).await;
            } else if w.is_retiring() {
                let exited = self.wait_retiring_exit_locked(&w).await;
                if !exited {
                    return Err(WorkerCallError::UnknownOutcome(format!(
                        "previous managed Node worker (pid={}, gen={}) is still retiring; refusing to spawn a second writer",
                        w.pid,
                        w.generation()
                    )));
                }
            } else {
                return Ok(w);
            }
        }

        self.spawn_and_handshake_locked().await
    }

    async fn spawn_and_handshake_locked(&self) -> Result<Arc<RunningWorker>, WorkerCallError> {
        let mut cmd = Command::new(&self.config.node_command);
        cmd.arg(&self.config.node_entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .env("MEMORY_STORE_MANAGED_BY_RUST", "1")
            .env("MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT", "0")
            .env("MEMORY_STORE_DATA_ROOT", &self.config.data_root);

        if let Some(entry_parent) = self.config.node_entry.parent() {
            let worker_cwd = if entry_parent.file_name().and_then(|n| n.to_str()) == Some("dist") {
                entry_parent.parent().unwrap_or(entry_parent)
            } else {
                entry_parent
            };
            if worker_cwd.is_dir() {
                cmd.current_dir(worker_cwd);
            }
        }

        #[cfg(windows)]
        {
            // 使用 CREATE_NO_WINDOW（而非 DETACHED_PROCESS）为受管 Node 分配无窗口隐藏控制台，
            // 避免其后代 CUI 子进程在无控制台上下文下被 Windows 强制弹出可见纯黑空窗口。
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            WorkerCallError::UnknownOutcome(format!(
                "failed to spawn managed Node worker ({} {}): {e}",
                self.config.node_command,
                self.config.node_entry.display()
            ))
        })?;

        let pid = child.id().unwrap_or(0);
        let stdin: ChildStdin = child.stdin.take().ok_or_else(|| {
            WorkerCallError::UnknownOutcome("failed to capture Node worker stdin".to_string())
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            WorkerCallError::UnknownOutcome("failed to capture Node worker stdout".to_string())
        })?;

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<WriterCmd>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, WorkerCallError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (exit_tx, exit_rx) = tokio::sync::watch::channel(false);
        let exited_flag = Arc::new(AtomicBool::new(false));
        let placeholder_gen = format!("handshake-pending-{pid}");

        // 1. 专用 stdin 写协程：支持显式 CloseStdin，并把未发出队列中的请求精准回调为 DrainingNotAccepted
        let pending_writer = pending.clone();
        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(cmd) = writer_rx.recv().await {
                match cmd {
                    WriterCmd::Line { line, .. } => {
                        if stdin.write_all(line.as_bytes()).await.is_err()
                            || stdin.write_all(b"\n").await.is_err()
                            || stdin.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    WriterCmd::CloseStdin => {
                        let _ = stdin.shutdown().await;
                        // 排空通道里所有已排队但未写入 stdin 的请求，明确标 DrainingNotAccepted
                        while let Ok(rem) = writer_rx.try_recv() {
                            if let WriterCmd::Line { req_id: Some(id), .. } = rem {
                                if let Some(tx) = pending_writer.lock().await.remove(&id) {
                                    let _ = tx.send(Err(WorkerCallError::DrainingNotAccepted {
                                        owner_generation: None,
                                    }));
                                }
                            }
                        }
                        break;
                    }
                }
            }
            let _ = stdin.shutdown().await;
            drop(stdin);
        });

        // 2. 唯一专用 exit-reaper 协程：直接持有 child 并 await child.wait()（不依赖 stdout EOF，无锁死锁）
        let pending_reaper = pending.clone();
        let exited_reaper = exited_flag.clone();
        tokio::spawn(async move {
            let confirmed = match child.wait().await {
                Ok(status) => {
                    eprintln!("[memory-store-rust] managed Node worker (pid={pid}) exited: {status:?}");
                    true
                }
                Err(err) => {
                    eprintln!("[memory-store-rust] wait() error for managed Node worker (pid={pid}): {err}; checking try_wait");
                    matches!(child.try_wait(), Ok(Some(_)))
                }
            };
            if confirmed {
                exited_reaper.store(true, Ordering::SeqCst);
                let _ = exit_tx.send(true);
                let mut guard = pending_reaper.lock().await;
                for (_, tx) in guard.drain() {
                    let _ = tx.send(Err(WorkerCallError::UnknownOutcome(format!(
                        "managed Node worker (pid={pid}) exited before responding"
                    ))));
                }
            } else {
                eprintln!("[memory-store-rust] exit of managed Node worker (pid={pid}) could not be confirmed; retaining generation slot");
            }
        });

        // 3. 专用 stdout 读协程：仅负责解码 JSON-RPC 响应并唤醒 pending
        let pending_reader = pending.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    eprintln!("[memory-store-rust] ignored non-JSON line from Node stdout");
                    continue;
                };
                let Some(id) = val.get("id").and_then(|v| v.as_u64()) else {
                    continue;
                };
                let sender = pending_reader.lock().await.remove(&id);
                let Some(tx) = sender else {
                    continue;
                };
                if let Some(err) = val.get("error") {
                    let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(-32603);
                    let message = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("Node worker error")
                        .to_string();
                    let data = err.get("data").cloned();
                    let _ = tx.send(Err(WorkerCallError::JsonRpcError {
                        code,
                        message,
                        data,
                    }));
                } else if let Some(result) = val.get("result") {
                    let _ = tx.send(Ok(result.clone()));
                } else {
                    let _ = tx.send(Err(WorkerCallError::UnknownOutcome(
                        "malformed JSON-RPC response from Node worker".to_string(),
                    )));
                }
            }
        });

        // spawn 后立即入槽，任何握手失败都走 retire_worker_locked 等真实退出，物理杜绝双 Writer
        let worker = Arc::new(RunningWorker {
            pid,
            owner_generation: std::sync::RwLock::new(placeholder_gen),
            writer_tx,
            pending,
            exit_rx,
            exited_flag,
            retiring: AtomicBool::new(false),
        });
        *self.worker.lock().await = Some(worker.clone());

        let handshake: Result<String, WorkerCallError> = async {
            worker
                .send_request(
                    &self.next_rpc_id,
                    "initialize",
                    json!({
                        "protocolVersion": self.config.protocol_version,
                        "capabilities": {},
                        "clientInfo": self.config.client_info,
                    }),
                    Some(Duration::from_millis(INITIALIZE_TIMEOUT_MS)),
                )
                .await?;

            worker.send_notification("notifications/initialized", json!({}))?;

            let status = worker
                .send_request(
                    &self.next_rpc_id,
                    "memory-store/workerStatus",
                    json!({}),
                    Some(Duration::from_millis(CONTROL_RPC_TIMEOUT_MS)),
                )
                .await?;

            let owner_generation = status
                .get("ownerGeneration")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    WorkerCallError::UnknownOutcome(
                        "managed Node worker did not return ownerGeneration".to_string(),
                    )
                })?
                .to_string();

            Ok(owner_generation)
        }
        .await;

        match handshake {
            Ok(owner_generation) => {
                worker.set_generation(owner_generation.clone());
                self.touch_activity();
                eprintln!(
                    "[memory-store-rust] managed Node worker ready (pid={pid}, gen={owner_generation})"
                );
                Ok(worker)
            }
            Err(err) => {
                eprintln!(
                    "[memory-store-rust] managed Node worker (pid={pid}) handshake failed ({err:?}); retiring before allowing next spawn"
                );
                let _ = self.retire_worker_locked(worker).await;
                Err(err)
            }
        }
    }
}

fn detect_draining_rejection(result: &Value) -> Option<String> {
    let meta = result
        .get("_meta")
        .and_then(|m| m.get("memory-store/worker"))?;
    let accepted = meta.get("accepted").and_then(|v| v.as_bool());
    let code = meta.get("code").and_then(|v| v.as_str());
    if accepted == Some(false) && code == Some("WORKER_DRAINING") {
        let gen = meta
            .get("ownerGeneration")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Some(gen)
    } else {
        None
    }
}
