#[path = "cold_wire.rs"]
mod wire;

use crate::admission::{
    AdmissionController, AdmissionError, AdmissionLease, LeaseRequest, ManagedLeaseRegistry,
};
use crate::config::SandboxConfig;
use once_cell::sync::Lazy;
use parking_lot::Mutex as StateMutex;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::time::{sleep, timeout};
use wire::ColdWire;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(12);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const STARTUP_STDERR_MAX_LINES: usize = 16;
const STARTUP_STDERR_MAX_BYTES: usize = 2048;
const STARTUP_STDERR_MAX_LINE_BYTES: usize = 256;
const STARTUP_STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
const STARTUP_DETAIL_MAX_CHARS: usize = 500;
const STARTUP_MESSAGE_STDERR_MAX_CHARS: usize = 240;
const REJECTED_ERROR_MAX_CHARS: usize = 400;

struct ColdWorker {
    child: Child,
    wire: Arc<ColdWire>,
    stderr_forwarder: tokio::task::JoinHandle<()>,
    idle_since: Instant,
    _boot_lease: AdmissionLease,
}

impl Drop for ColdWorker {
    fn drop(&mut self) {
        self.stderr_forwarder.abort();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartupCauseKind {
    EntryMissing,
    SpawnFailed,
    StartupTimeout,
    WorkerExited,
    ProtocolMismatch,
}

impl StartupCauseKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::EntryMissing => "entry_missing",
            Self::SpawnFailed => "spawn_failed",
            Self::StartupTimeout => "startup_timeout",
            Self::WorkerExited => "worker_exited",
            Self::ProtocolMismatch => "protocol_mismatch",
        }
    }

    fn retryable(self) -> bool {
        matches!(self, Self::StartupTimeout)
    }
}

#[derive(Debug, Clone)]
struct StartupError {
    cause_kind: StartupCauseKind,
    message: String,
    detail: String,
}

enum BootFailure {
    Admission(AdmissionError),
    Cancelled,
    Startup(StartupError),
}

enum ExchangeError {
    TimedOut,
    Rejected {
        code: Option<i64>,
        message: Option<String>,
    },
    Disconnected(String),
}

enum HandshakeFailure {
    TimedOut {
        stage: &'static str,
        timeout_ms: u64,
    },
    Rejected {
        stage: &'static str,
        code: Option<i64>,
        message: Option<String>,
    },
    Disconnected {
        stage: &'static str,
        detail: String,
    },
    ProtocolMismatch {
        detail: String,
    },
}

struct StartupStderrRing {
    active: bool,
    in_private_key: bool,
    lines: VecDeque<String>,
    total_bytes: usize,
    partial: Vec<u8>,
}

impl StartupStderrRing {
    fn new() -> Self {
        Self {
            active: true,
            in_private_key: false,
            lines: VecDeque::new(),
            total_bytes: 0,
            partial: Vec::new(),
        }
    }

    fn push_bytes(&mut self, chunk: &[u8]) {
        if !self.active {
            return;
        }
        for &b in chunk {
            if b == b'\n' {
                let raw = std::mem::take(&mut self.partial);
                self.push_raw_line(&raw);
            } else if self.partial.len() < STARTUP_STDERR_MAX_LINE_BYTES * 2 {
                self.partial.push(b);
            }
        }
    }

    fn push_raw_line(&mut self, raw: &[u8]) {
        let decoded = String::from_utf8_lossy(raw);
        let trimmed = decoded.trim_matches(|c| c == '\r' || c == '\n').trim();
        if trimmed.is_empty() {
            return;
        }
        let line_text = if self.in_private_key {
            if trimmed.contains("-----END ") && trimmed.contains("PRIVATE KEY-----") {
                self.in_private_key = false;
            }
            return;
        } else if trimmed.contains("-----BEGIN ") && trimmed.contains("PRIVATE KEY-----") {
            if !(trimmed.contains("-----END ") && trimmed.contains("PRIVATE KEY-----")) {
                self.in_private_key = true;
            }
            "[REDACTED_PRIVATE_KEY]".to_string()
        } else {
            truncate_utf8_bytes(trimmed, STARTUP_STDERR_MAX_LINE_BYTES)
        };
        let clipped_len = line_text.len();
        while self.lines.len() >= STARTUP_STDERR_MAX_LINES
            || (self.total_bytes.saturating_add(clipped_len) > STARTUP_STDERR_MAX_BYTES
                && !self.lines.is_empty())
        {
            if let Some(old) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(old.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(clipped_len);
        self.lines.push_back(line_text);
    }

    fn snapshot_tail(&mut self) -> String {
        if !self.partial.is_empty() {
            let raw = std::mem::take(&mut self.partial);
            self.push_raw_line(&raw);
        }
        self.lines.iter().cloned().collect::<Vec<_>>().join(" | ")
    }

    fn finish_startup(&mut self) {
        self.active = false;
        self.in_private_key = false;
        self.lines.clear();
        self.lines.shrink_to_fit();
        self.partial.clear();
        self.partial.shrink_to_fit();
        self.total_bytes = 0;
    }
}

struct PendingToolCall {
    wire: Arc<ColdWire>,
    id: u64,
    armed: bool,
}

impl Drop for PendingToolCall {
    fn drop(&mut self) {
        self.wire.forget(self.id);
        if self.armed {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let wire = Arc::clone(&self.wire);
                let id = self.id;
                runtime.spawn(async move { request_cancellation(&wire, id).await });
            }
        }
    }
}

#[derive(Default)]
pub struct ColdCallContext<'a> {
    pub owner_id: Option<&'a str>,
    pub meta: Option<Value>,
    pub cancelled: Option<&'a AtomicBool>,
    pub progress: Option<mpsc::Sender<Value>>,
}

#[derive(Clone, Copy, Default)]
pub struct ColdBridgeStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub in_flight: usize,
    pub held_leases: usize,
}

pub struct ColdBridge {
    config: SandboxConfig,
    admission: Arc<AdmissionController>,
    worker: Mutex<Option<ColdWorker>>,
    status: StateMutex<Option<(Option<u32>, Arc<ColdWire>)>>,
    shutting_down: AtomicBool,
    idle_after: Duration,
}

impl ColdBridge {
    pub fn new(config: SandboxConfig, leases: Arc<ManagedLeaseRegistry>) -> Self {
        let idle_after = Duration::from_secs(config.cold_worker_idle_secs);
        Self {
            config,
            admission: Arc::clone(leases.controller()),
            worker: Mutex::new(None),
            status: StateMutex::new(None),
            shutting_down: AtomicBool::new(false),
            idle_after,
        }
    }

    pub fn status_snapshot(&self) -> ColdBridgeStatus {
        let Some((pid, wire)) = self.status.lock().clone() else {
            return ColdBridgeStatus::default();
        };
        let (running, in_flight, held_leases) = wire.status();
        ColdBridgeStatus { running, pid, in_flight, held_leases }
    }

    pub async fn call(
        self: &Arc<Self>,
        name: &str,
        mut arguments: Value,
        context: ColdCallContext<'_>,
    ) -> Value {
        if !matches!(name, "smart_search" | "sandbox_council" | "sandbox_agent" | "sandbox_grok")
            && !(name == "sandbox_status" && arguments["action"] == "gc"
                && arguments["gcScope"] == "council")
        {
            return failure("cold_worker_route_not_supported", "此工具不由按需工作进程处理。", false);
        }
        if matches!(name, "smart_search" | "sandbox_council") {
            if let (Some(owner), Some(args)) = (context.owner_id, arguments.as_object_mut()) {
                args.entry("ownerId").or_insert_with(|| Value::String(owner.into()));
            }
        }

        if request_cancelled(context.cancelled) {
            return failure("admission_aborted", "调用已取消，任务未启动。", false);
        }
        let (wire, id, mut reply) = {
            let mut slot = self.worker.lock().await;
            if self.shutting_down.load(Ordering::Acquire) {
                return failure("cold_worker_stopping", "后端正在关闭，本次任务未发送。", false);
            }
            let disconnected = slot.as_mut().is_some_and(|worker| {
                worker.wire.is_closed() || matches!(worker.child.try_wait(), Ok(Some(_)))
            });
            if disconnected && !self.stop_worker(&mut slot, false).await {
                return failure("cold_worker_stopping", "上一个工作进程尚未确认退出，本次任务未发送。", false);
            }
            if slot.is_none() {
                match self.start(context.owner_id, context.cancelled).await {
                    Ok(worker) => {
                        let wire = Arc::clone(&worker.wire);
                        *self.status.lock() = Some((worker.child.id(), Arc::clone(&wire)));
                        *slot = Some(worker);
                        self.schedule_retirement(wire);
                    }
                    Err(BootFailure::Admission(error)) => {
                        let mut result = failure(&error.code, &error.message, false);
                        result["structuredContent"]["error"]["queueWaitMs"] = json!(error.queue_wait_ms);
                        result["structuredContent"]["error"]["retryAfterMs"] = json!(error.retry_after_ms);
                        result["structuredContent"]["error"]["admissionDecision"] = json!(error.admission_decision);
                        result["structuredContent"]["error"]["memoryPressure"] = wire::admission_pressure(&self.admission);
                        result["structuredContent"]["error"]["retryable"] = json!(matches!(
                            error.code.as_str(), "admission_timeout" | "admission_queue_full"
                        ));
                        return result;
                    }
                    Err(BootFailure::Cancelled) => {
                        return failure("admission_aborted", "调用已取消，任务未启动。", false);
                    }
                    Err(BootFailure::Startup(error)) => {
                        eprintln!(
                            "[sandbox cold worker] start failed ({}): {}",
                            error.cause_kind.as_str(),
                            error.detail
                        );
                        return startup_failure_response(&error);
                    }
                }
            }
            if self.shutting_down.load(Ordering::Acquire) {
                return failure("cold_worker_stopping", "后端正在关闭，本次任务未发送。", false);
            }
            if request_cancelled(context.cancelled) {
                return failure("admission_aborted", "调用已取消，任务未启动。", false);
            }
            let worker = slot.as_mut().expect("cold worker was started");
            worker.idle_since = Instant::now();
            let original_token = context.meta.as_ref().and_then(|meta| meta.get("progressToken"));
            let progress = original_token.cloned().zip(context.progress.clone());
            let Ok((id, reply)) = worker.wire.reserve(progress) else {
                return failure("cold_worker_unavailable", "按需工作进程已断开，本次任务未发送。", false);
            };
            (Arc::clone(&worker.wire), id, reply)
        };

        let mut params = json!({"name": name, "arguments": arguments});
        if let Some(mut meta) = context.meta {
            if let Some(fields) = meta.as_object_mut() {
                if fields.contains_key("progressToken") {
                    fields.insert("progressToken".into(), json!(id));
                }
                params["_meta"] = meta;
            }
        }
        let mut pending = PendingToolCall { wire: Arc::clone(&wire), id, armed: true };
        let response = if wire.send(request(id, "tools/call", params)).await.is_err() {
            failure("cold_worker_result_unknown", "工作进程连接中断，请查询原任务，不要重复提交。", true)
        } else {
            tokio::select! {
                biased;
                result = &mut reply => match result {
                    Ok(Ok(message)) => decode_tool_result(message),
                    _ => failure("cold_worker_result_unknown", "工作进程未交回结果，请查询原任务，不要重复提交。", true),
                },
                _ = wait_for_cancellation(context.cancelled) => {
                    request_cancellation(&wire, id).await;
                    failure("cold_worker_result_unknown", "已转告取消；是否停止请查询原任务。", true)
                }
            }
        };
        pending.armed = false;
        drop(pending);
        if let Some(worker) = self.worker.lock().await.as_mut() {
            if Arc::ptr_eq(&worker.wire, &wire) {
                worker.idle_since = Instant::now();
            }
        }
        response
    }

    async fn start(
        &self,
        owner_id: Option<&str>,
        cancelled: Option<&AtomicBool>,
    ) -> std::result::Result<ColdWorker, BootFailure> {
        let target = &self.config.cold_worker_entry;
        if target.file_name().and_then(|name| name.to_str()) != Some("cold-worker-entry.js")
            || !target.is_file()
        {
            let name_hint = target
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("<empty>");
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::EntryMissing,
                "按需工作进程入口文件缺失，安装包可能不完整，请先重新构建或修复安装目录，本次任务未发送。",
                format!("cold worker entry missing (expected cold-worker-entry.js, got {name_hint})"),
            )));
        }
        let admission = self.admission.acquire(LeaseRequest {
            owner_id: crate::config::normalize_owner_id(owner_id, None),
            reservation_mb: crate::config::read_env_u64("SANDBOX_COLD_WORKER_RESERVATION_MB", 256, 192, 4096),
            admission_budget_ms: 10_000,
            retry_attempt: 0,
            control: false,
        });
        let lease = tokio::select! {
            biased;
            _ = wait_for_cancellation(cancelled) => return Err(BootFailure::Cancelled),
            result = admission => result.map_err(BootFailure::Admission)?,
        };
        if request_cancelled(cancelled) {
            return Err(BootFailure::Cancelled);
        }

        let mut command = Command::new(&self.config.cold_worker_node_cmd);
        command.arg(target).arg("--sandbox-cold-worker")
            .current_dir(&self.config.sandbox_root)
            .env_remove("SANDBOX_EPHEMERAL_JOB")
            .env("SANDBOX_COLD_WORKER_MODE", "1")
            .env("SANDBOX_DATA_ROOT", &self.config.data_root)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let msg = if error.kind() == std::io::ErrorKind::NotFound {
                    "未找到 Node 可执行文件，无法拉起按需工作进程，请检查 Node 安装或 SANDBOX_COLD_NODE_CMD 配置，本次任务未发送。"
                } else {
                    "无法拉起按需工作进程，请检查 Node 运行环境与权限，本次任务未发送。"
                };
                return Err(BootFailure::Startup(build_startup_error(
                    StartupCauseKind::SpawnFailed,
                    msg,
                    format!("spawn failed ({:?}): {error}", error.kind()),
                )));
            }
        };
        #[cfg(windows)]
        if !child
            .id()
            .is_some_and(crate::win_job::assign_pid_to_parent_job_self_only)
        {
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "无法将按需工作进程纳入进程保护组，本次任务未发送。",
                "assign_pid_to_parent_job_self_only failed",
            )));
        }
        lease.mark_started();
        let Some(stdin) = child.stdin.take() else {
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "按需工作进程标准输入通道不可用，本次任务未发送。",
                "cold worker stdin is unavailable",
            )));
        };
        let Some(stdout) = child.stdout.take() else {
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "按需工作进程标准输出通道不可用，本次任务未发送。",
                "cold worker stdout is unavailable",
            )));
        };
        let Some(mut stderr) = child.stderr.take() else {
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "按需工作进程标准错误通道不可用，本次任务未发送。",
                "cold worker stderr is unavailable",
            )));
        };

        let stderr_ring = Arc::new(StateMutex::new(StartupStderrRing::new()));
        let stderr_ring_writer = Arc::clone(&stderr_ring);
        let mut stderr_forwarder = tokio::spawn(async move {
            let mut diagnostics = tokio::io::stderr();
            let mut buf = [0u8; 1024];
            loop {
                match stderr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = &buf[..n];
                        {
                            let mut ring = stderr_ring_writer.lock();
                            if ring.active {
                                ring.push_bytes(chunk);
                            }
                        }
                        let _ = diagnostics.write_all(chunk).await;
                    }
                }
            }
        });

        let wire = ColdWire::connect(
            stdin, stdout, Arc::clone(&self.admission),
            self.config.hard_response_bytes.saturating_mul(4).clamp(4 * 1024 * 1024, 32 * 1024 * 1024),
        );
        let startup_timeout_ms = self.config.cold_worker_startup_timeout_ms;
        let deadline = Instant::now() + Duration::from_millis(startup_timeout_ms);
        let handshake: std::result::Result<(), HandshakeFailure> = async {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(HandshakeFailure::TimedOut {
                    stage: "initialize",
                    timeout_ms: startup_timeout_ms,
                });
            }
            exchange(
                &wire,
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "sandbox-native-parent", "version": "1" },
                }),
                rem,
            )
            .await
            .map_err(|err| map_exchange_error(err, "initialize", startup_timeout_ms))?;

            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(HandshakeFailure::TimedOut {
                    stage: "notifications/initialized",
                    timeout_ms: startup_timeout_ms,
                });
            }
            match timeout(
                rem,
                wire.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    return Err(HandshakeFailure::Disconnected {
                        stage: "notifications/initialized",
                        detail: error.to_string(),
                    });
                }
                Err(_) => {
                    return Err(HandshakeFailure::TimedOut {
                        stage: "notifications/initialized",
                        timeout_ms: startup_timeout_ms,
                    });
                }
            }

            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(HandshakeFailure::TimedOut {
                    stage: "sandbox/cold/status",
                    timeout_ms: startup_timeout_ms,
                });
            }
            let status = exchange(&wire, "sandbox/cold/status", json!({}), rem)
                .await
                .map_err(|err| map_exchange_error(err, "sandbox/cold/status", startup_timeout_ms))?;
            if status["coldProtocol"] != 1 {
                return Err(HandshakeFailure::ProtocolMismatch {
                    detail: format!("incompatible coldProtocol: {}", status["coldProtocol"]),
                });
            }
            Ok(())
        }
        .await;

        if let Err(failure_kind) = handshake {
            let early_exit = child.try_wait().ok().flatten().and_then(|s| s.code());
            wire.close_stdin();
            let (stopped, graceful_exit) = wait_or_stop_child_status(&mut child, true).await;
            if stopped {
                wire.release_exited_leases();
            }
            let _ = timeout(STARTUP_STDERR_DRAIN_TIMEOUT, &mut stderr_forwarder).await;
            stderr_forwarder.abort();
            let stderr_tail = stderr_ring.lock().snapshot_tail();
            let exit_code = match &failure_kind {
                HandshakeFailure::TimedOut { .. } => early_exit,
                _ => early_exit.or(graceful_exit),
            };
            return Err(BootFailure::Startup(classify_handshake_failure(
                failure_kind,
                exit_code,
                &stderr_tail,
            )));
        }

        stderr_ring.lock().finish_startup();
        Ok(ColdWorker {
            child, wire, stderr_forwarder, idle_since: Instant::now(), _boot_lease: lease,
        })
    }

    fn schedule_retirement(self: &Arc<Self>, wire: Arc<ColdWire>) {
        let bridge = Arc::downgrade(self);
        let idle_after = self.idle_after;
        tokio::spawn(async move {
            tokio::select! {
                _ = sleep(idle_after) => {},
                _ = wire.wait_closed() => {},
            }
            while let Some(bridge) = bridge.upgrade() {
                let delay = bridge.retire_idle(&wire).await;
                drop(bridge);
                match delay {
                    Some(delay) if wire.is_closed() => sleep(delay).await,
                    Some(delay) => tokio::select! {
                        _ = sleep(delay) => {},
                        _ = wire.wait_closed() => {},
                    },
                    None => break,
                }
            }
        });
    }

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let mut slot = self.worker.lock().await;
        self.stop_worker(&mut slot, true).await;
    }

    async fn retire_idle(&self, wire: &Arc<ColdWire>) -> Option<Duration> {
        let (probe_wire, observed_idle_since) = {
            let mut slot = self.worker.lock().await;
            let worker = slot.as_mut()?;
            if !Arc::ptr_eq(&worker.wire, wire) {
                return None;
            }
            if wire.is_closed() || matches!(worker.child.try_wait(), Ok(Some(_))) {
                return (!self.stop_worker(&mut slot, false).await)
                    .then_some(Duration::from_secs(5));
            }
            if !wire.ready_to_check_idle() {
                return Some(Duration::from_secs(5));
            }
            let elapsed = worker.idle_since.elapsed();
            if elapsed < self.idle_after {
                return Some(self.idle_after.saturating_sub(elapsed));
            }
            (Arc::clone(&worker.wire), worker.idle_since)
        };

        let status = exchange(&probe_wire, "sandbox/cold/status", json!({}), CONTROL_TIMEOUT)
            .await
            .ok();
        let can_retire = status.is_some_and(|value| value["canRetire"] == true);
        if !can_retire && !probe_wire.is_closed() {
            return Some(Duration::from_secs(5));
        }

        let mut slot = self.worker.lock().await;
        let worker = slot.as_mut()?;
        if !Arc::ptr_eq(&worker.wire, wire) {
            return None;
        }
        if wire.is_closed() || matches!(worker.child.try_wait(), Ok(Some(_))) {
            return (!self.stop_worker(&mut slot, false).await).then_some(Duration::from_secs(5));
        }
        if !can_retire || !wire.ready_to_check_idle() || worker.idle_since != observed_idle_since {
            return Some(Duration::from_secs(5));
        }
        let elapsed = worker.idle_since.elapsed();
        if elapsed < self.idle_after {
            return Some(self.idle_after.saturating_sub(elapsed));
        }
        if !wire.reconcile_idle_leases() {
            return Some(Duration::from_secs(5));
        }
        (!self.stop_worker(&mut slot, true).await).then_some(Duration::from_secs(5))
    }

    async fn stop_worker(&self, slot: &mut Option<ColdWorker>, graceful: bool) -> bool {
        if let Some(worker) = slot.as_mut() {
            worker.wire.close_stdin();
            if !wait_or_stop_child(&mut worker.child, graceful).await {
                return false;
            }
            worker.wire.release_exited_leases();
        }
        *slot = None;
        *self.status.lock() = None;
        true
    }
}

async fn wait_or_stop_child_status(child: &mut Child, graceful: bool) -> (bool, Option<i32>) {
    if let Ok(Some(status)) = child.try_wait() {
        return (true, status.code());
    }
    if graceful {
        if let Ok(Ok(status)) = timeout(SHUTDOWN_TIMEOUT, child.wait()).await {
            return (true, status.code());
        }
    }
    let kill = child.start_kill();
    let stopped = matches!(timeout(SHUTDOWN_TIMEOUT, child.wait()).await, Ok(Ok(_)));
    if !stopped {
        eprintln!("[sandbox cold worker] exit not confirmed: {kill:?}");
    }
    (stopped, None)
}

async fn wait_or_stop_child(child: &mut Child, graceful: bool) -> bool {
    wait_or_stop_child_status(child, graceful).await.0
}

async fn request_cancellation(wire: &ColdWire, id: u64) {
    let _ = wire.send(json!({
        "jsonrpc": "2.0", "method": "notifications/cancelled",
        "params": {"requestId": id, "reason": "caller cancelled"}
    })).await;
}

fn request(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

async fn exchange(
    wire: &ColdWire,
    method: &str,
    params: Value,
    request_timeout: Duration,
) -> std::result::Result<Value, ExchangeError> {
    let (id, reply) = wire
        .reserve(None)
        .map_err(|e| ExchangeError::Disconnected(e.to_string()))?;
    let result = timeout(request_timeout, async {
        wire.send(request(id, method, params))
            .await
            .map_err(|e| ExchangeError::Disconnected(e.to_string()))?;
        let response = match reply.await {
            Ok(Ok(message)) => message,
            Ok(Err(error)) => return Err(ExchangeError::Disconnected(error.to_string())),
            Err(_) => {
                return Err(ExchangeError::Disconnected(
                    "cold worker closed connection before replying".to_string(),
                ))
            }
        };
        if let Some(result) = response.get("result") {
            return Ok(result.clone());
        }
        let code = response
            .get("error")
            .and_then(|err| err.get("code"))
            .and_then(Value::as_i64);
        let message = response
            .get("error")
            .and_then(|err| err.get("message"))
            .and_then(Value::as_str)
            .map(str::to_string);
        Err(ExchangeError::Rejected { code, message })
    })
    .await;
    wire.forget(id);
    match result {
        Ok(inner) => inner,
        Err(_) => Err(ExchangeError::TimedOut),
    }
}

fn map_exchange_error(
    error: ExchangeError,
    stage: &'static str,
    timeout_ms: u64,
) -> HandshakeFailure {
    match error {
        ExchangeError::TimedOut => HandshakeFailure::TimedOut { stage, timeout_ms },
        ExchangeError::Rejected { code, message } => {
            HandshakeFailure::Rejected { stage, code, message }
        }
        ExchangeError::Disconnected(detail) => HandshakeFailure::Disconnected { stage, detail },
    }
}

fn build_startup_error(
    cause_kind: StartupCauseKind,
    message: impl Into<String>,
    raw_detail: impl AsRef<str>,
) -> StartupError {
    let detail = sanitize_diagnostic_text(raw_detail.as_ref(), STARTUP_DETAIL_MAX_CHARS);
    StartupError {
        cause_kind,
        message: message.into(),
        detail,
    }
}

fn classify_handshake_failure(
    failure_kind: HandshakeFailure,
    exit_code: Option<i32>,
    stderr_tail: &str,
) -> StartupError {
    match failure_kind {
        HandshakeFailure::TimedOut { stage, timeout_ms } => {
            if exit_code.is_some() {
                return build_worker_exited_error(
                    stage,
                    exit_code,
                    &format!("worker exited before handshake timeout ({timeout_ms}ms)"),
                    stderr_tail,
                );
            }
            let raw_detail = if stderr_tail.trim().is_empty() {
                format!("handshake stage {stage} timed out after {timeout_ms}ms")
            } else {
                format!(
                    "handshake stage {stage} timed out after {timeout_ms}ms; stderr: {stderr_tail}"
                )
            };
            build_startup_error(
                StartupCauseKind::StartupTimeout,
                format!(
                    "按需工作进程启动握手超过 {timeout_ms}ms，可能因系统低内存换页或冷启动偏慢，本次任务未发送；可稍后重试或调大 SANDBOX_COLD_WORKER_STARTUP_TIMEOUT_MS。"
                ),
                raw_detail,
            )
        }
        HandshakeFailure::ProtocolMismatch { detail } => build_startup_error(
            StartupCauseKind::ProtocolMismatch,
            "按需工作进程协议版本不兼容，请确认 Rust 主程序与 Node 产物版本一致，本次任务未发送。",
            detail,
        ),
        HandshakeFailure::Rejected {
            stage,
            code,
            message,
        } => {
            let mut raw = format!("control handshake stage {stage} rejected");
            if let Some(c) = code {
                raw.push_str(&format!(" (code={c})"));
            }
            if let Some(m) = message {
                raw.push_str(&format!(": {m}"));
            }
            if !stderr_tail.trim().is_empty() {
                raw.push_str(&format!("; stderr: {stderr_tail}"));
            }
            build_startup_error(
                StartupCauseKind::ProtocolMismatch,
                "按需工作进程拒绝了控制握手请求，可能存在协议或版本不兼容，本次任务未发送。",
                raw,
            )
        }
        HandshakeFailure::Disconnected { stage, detail } => {
            build_worker_exited_error(stage, exit_code, &detail, stderr_tail)
        }
    }
}

fn build_worker_exited_error(
    stage: &str,
    exit_code: Option<i32>,
    disconnect_detail: &str,
    stderr_tail: &str,
) -> StartupError {
    let clean_stderr = sanitize_diagnostic_text(stderr_tail, STARTUP_MESSAGE_STDERR_MAX_CHARS);
    let message = match (exit_code, clean_stderr.is_empty()) {
        (Some(code), false) => format!(
            "按需工作进程在启动期异常退出（exit={code}），本次任务未发送。诊断摘要：{clean_stderr}"
        ),
        (None, false) => format!(
            "按需工作进程在启动期异常退出，本次任务未发送。诊断摘要：{clean_stderr}"
        ),
        (Some(code), true) => format!(
            "按需工作进程在启动期异常退出（exit={code}），本次任务未发送。"
        ),
        (None, true) => "按需工作进程在启动期异常退出，本次任务未发送。".to_string(),
    };
    let mut raw_detail = format!("stage={stage}");
    if let Some(code) = exit_code {
        raw_detail.push_str(&format!(" exit={code}"));
    }
    if !disconnect_detail.trim().is_empty() {
        raw_detail.push_str(&format!(" ({disconnect_detail})"));
    }
    if !stderr_tail.trim().is_empty() {
        raw_detail.push_str(&format!(" stderr: {stderr_tail}"));
    }
    build_startup_error(StartupCauseKind::WorkerExited, message, raw_detail)
}

fn startup_failure_response(error: &StartupError) -> Value {
    let mut res = failure("cold_worker_unavailable", &error.message, false);
    res["structuredContent"]["error"]["causeKind"] = json!(error.cause_kind.as_str());
    res["structuredContent"]["error"]["detail"] = json!(error.detail);
    res["structuredContent"]["error"]["retryable"] = json!(error.cause_kind.retryable());
    res
}

fn decode_tool_result(message: Value) -> Value {
    if let Some(result) = message.get("result") {
        return result.clone();
    }
    if matches!(message["error"]["code"].as_i64(), Some(-32601 | -32602)) {
        let raw_detail = message["error"]["message"].as_str().unwrap_or("");
        let detail = sanitize_diagnostic_text(raw_detail, REJECTED_ERROR_MAX_CHARS);
        if detail.is_empty() {
            return failure(
                "cold_worker_request_rejected",
                "工作进程拒绝了方法或参数，任务未启动。",
                false,
            );
        }
        let msg = format!("工作进程拒绝了方法或参数，任务未启动：{detail}");
        let mut res = failure("cold_worker_request_rejected", &msg, false);
        res["structuredContent"]["error"]["detail"] = json!(detail);
        return res;
    }
    failure("cold_worker_result_unknown", "工作进程报告内部错误，请先查询原任务。", true)
}

fn sanitize_diagnostic_text(raw: &str, max_chars: usize) -> String {
    static REDACT_RULES: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
        vec![
            (
                Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
                    .expect("valid pem block regex"),
                "[REDACTED_PRIVATE_KEY]",
            ),
            (
                Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*")
                    .expect("valid pem line regex"),
                "[REDACTED_PRIVATE_KEY]",
            ),
            (
                Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").expect("valid ansi regex"),
                "",
            ),
            (
                Regex::new(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{3,}")
                    .expect("valid auth header regex"),
                "${1} [REDACTED]",
            ),
            (
                Regex::new(r"\bsk-[A-Za-z0-9_\-]{3,}").expect("valid sk key regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\bAIza[0-9A-Za-z_\-]{4,}").expect("valid aiza key regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b")
                    .expect("valid github token regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{16,}\b")
                    .expect("valid github pat regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\bxai-[A-Za-z0-9_\-]{8,}").expect("valid xai key regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\bAKIA[0-9A-Z]{16}\b").expect("valid aws key regex"),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{8,}\b")
                    .expect("valid jwt regex"),
                "[REDACTED_JWT]",
            ),
            (
                Regex::new(
                    r#"(?:[A-Za-z]:[/\\]|/)(?:[^\s"'<>|]*[/\\])?(?:\.ssh[/\\][^\s"'<>|]+|control\.key|[^/\\\s"'<>|]+\.(?:pem|key|p12|pfx|ppk)|\.env(?:\.[^\s"'<>|]+)?|credentials\.json|\.netrc)"#,
                )
                .expect("valid credential path regex"),
                "[REDACTED_CREDENTIAL_PATH]",
            ),
            (
                Regex::new(r"(?i)(https?://[^/\s:@]+:)([^/\s@]+)(@)")
                    .expect("valid url userinfo regex"),
                "${1}[REDACTED]${3}",
            ),
            (
                Regex::new(r"(?i)\b(Authorization\s*:\s*)(?:[A-Za-z0-9._-]+\s+)?([^\s,;}\]]{3,})")
                    .expect("valid authorization header regex"),
                "${1}[REDACTED]",
            ),
            (
                Regex::new(
                    r#"(?i)(^|[^A-Za-z0-9_])((?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|private[_-]?key|token|secret|credential))(["']?\s*[:=]\s*["']?)([^\s"',;}\]]{3,})(["']?)"#,
                )
                .expect("valid kv secret regex"),
                "${1}${2}${3}[REDACTED]${5}",
            ),
        ]
    });

    if raw.trim().is_empty() || max_chars == 0 {
        return String::new();
    }
    let mut text = raw.to_string();
    for (re, replacement) in REDACT_RULES.iter() {
        text = re.replace_all(&text, *replacement).into_owned();
    }
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&normalized, max_chars)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = 0;
    for (idx, ch) in s.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    s[..end].to_string()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    if max_chars <= 3 {
        return s.chars().take(max_chars).collect();
    }
    let mut out: String = s.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

fn failure(code: &str, message: &str, may_have_started: bool) -> Value {
    json!({
        "content": [{"type":"text","text":format!("{message}（{code}）")}],
        "structuredContent": {
            "ok": false, "error": {"code":code,"message":message,"mayHaveStarted":may_have_started,"retryable":false}
        }
    })
}

fn request_cancelled(cancelled: Option<&AtomicBool>) -> bool {
    cancelled.is_some_and(|flag| flag.load(Ordering::Acquire))
}

async fn wait_for_cancellation(cancelled: Option<&AtomicBool>) {
    if let Some(flag) = cancelled {
        while !flag.load(Ordering::Acquire) {
            sleep(Duration::from_millis(50)).await;
        }
    } else {
        std::future::pending().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_tool_result_preserves_sanitized_and_truncated_param_error() {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": 7,
            "error": {
                "code": -32602,
                "message": "Invalid params: missing required field 'model'; leaked sk-xxxx Bearer xxx AIzaSyDemo1234"
            }
        });
        let res = decode_tool_result(msg);
        assert_eq!(res["structuredContent"]["ok"], json!(false));
        assert_eq!(
            res["structuredContent"]["error"]["code"],
            json!("cold_worker_request_rejected")
        );
        assert_eq!(
            res["structuredContent"]["error"]["mayHaveStarted"],
            json!(false)
        );
        let detail = res["structuredContent"]["error"]["detail"]
            .as_str()
            .expect("detail present");
        let err_msg = res["structuredContent"]["error"]["message"]
            .as_str()
            .expect("message present");
        let content_text = res["content"][0]["text"].as_str().expect("text present");
        for text in [detail, err_msg, content_text] {
            assert!(text.contains("missing required field 'model'"));
            assert!(!text.contains("sk-xxxx"));
            assert!(!text.contains("Bearer xxx"));
            assert!(!text.contains("AIzaSyDemo1234"));
        }

        let long_cn = format!("参数校验失败：{}", "中".repeat(450));
        let truncated_res = decode_tool_result(json!({
            "jsonrpc": "2.0",
            "id": 8,
            "error": { "code": -32601, "message": long_cn }
        }));
        let truncated_detail = truncated_res["structuredContent"]["error"]["detail"]
            .as_str()
            .expect("truncated detail");
        assert!(truncated_detail.chars().count() <= REJECTED_ERROR_MAX_CHARS);
        assert!(truncated_detail.ends_with("..."));

        let empty_res = decode_tool_result(json!({
            "jsonrpc": "2.0",
            "id": 9,
            "error": { "code": -32602 }
        }));
        assert_eq!(
            empty_res["structuredContent"]["error"]["code"],
            json!("cold_worker_request_rejected")
        );
        assert!(empty_res["structuredContent"]["error"].get("detail").is_none());

        let unknown_res = decode_tool_result(json!({
            "jsonrpc": "2.0",
            "id": 10,
            "error": { "code": -32000, "message": "internal" }
        }));
        assert_eq!(
            unknown_res["structuredContent"]["error"]["code"],
            json!("cold_worker_result_unknown")
        );
        assert_eq!(
            unknown_res["structuredContent"]["error"]["mayHaveStarted"],
            json!(true)
        );
    }

    #[test]
    fn startup_failure_classification_and_redaction() {
        let timeout_err = classify_handshake_failure(
            HandshakeFailure::TimedOut {
                stage: "initialize",
                timeout_ms: 20_000,
            },
            None,
            "slow boot with token=secret_val_123",
        );
        let timeout_res = startup_failure_response(&timeout_err);
        assert_eq!(
            timeout_res["structuredContent"]["error"]["code"],
            json!("cold_worker_unavailable")
        );
        assert_eq!(
            timeout_res["structuredContent"]["error"]["causeKind"],
            json!("startup_timeout")
        );
        assert_eq!(
            timeout_res["structuredContent"]["error"]["retryable"],
            json!(true)
        );
        assert_eq!(
            timeout_res["structuredContent"]["error"]["mayHaveStarted"],
            json!(false)
        );
        assert!(timeout_res["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("20000ms"));
        assert!(!timeout_res["structuredContent"]["error"]["detail"]
            .as_str()
            .unwrap()
            .contains("secret_val_123"));

        let entry_err = build_startup_error(
            StartupCauseKind::EntryMissing,
            "入口缺失",
            "cold-worker-entry.js missing",
        );
        let entry_res = startup_failure_response(&entry_err);
        assert_eq!(
            entry_res["structuredContent"]["error"]["causeKind"],
            json!("entry_missing")
        );
        assert_eq!(
            entry_res["structuredContent"]["error"]["retryable"],
            json!(false)
        );

        let spawn_err = build_startup_error(
            StartupCauseKind::SpawnFailed,
            "无法拉起",
            "spawn failed (NotFound)",
        );
        let spawn_res = startup_failure_response(&spawn_err);
        assert_eq!(
            spawn_res["structuredContent"]["error"]["causeKind"],
            json!("spawn_failed")
        );
        assert_eq!(
            spawn_res["structuredContent"]["error"]["retryable"],
            json!(false)
        );

        let exited_err = classify_handshake_failure(
            HandshakeFailure::Disconnected {
                stage: "initialize",
                detail: "pipe closed".to_string(),
            },
            Some(1),
            "Error [ERR_MODULE_NOT_FOUND]: key=sk-xxxx auth=Bearer xxx g=AIza12345678 path=C:\\Users\\Alice\\.ssh\\id_ed25519",
        );
        let exited_res = startup_failure_response(&exited_err);
        assert_eq!(
            exited_res["structuredContent"]["error"]["causeKind"],
            json!("worker_exited")
        );
        assert_eq!(
            exited_res["structuredContent"]["error"]["retryable"],
            json!(false)
        );
        let exited_msg = exited_res["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap();
        let exited_detail = exited_res["structuredContent"]["error"]["detail"]
            .as_str()
            .unwrap();
        for text in [exited_msg, exited_detail] {
            assert!(text.contains("ERR_MODULE_NOT_FOUND"));
            assert!(!text.contains("sk-xxxx"));
            assert!(!text.contains("Bearer xxx"));
            assert!(!text.contains("AIza12345678"));
            assert!(!text.contains("id_ed25519"));
        }

        let proto_err = classify_handshake_failure(
            HandshakeFailure::ProtocolMismatch {
                detail: "incompatible coldProtocol: 2".to_string(),
            },
            None,
            "",
        );
        let proto_res = startup_failure_response(&proto_err);
        assert_eq!(
            proto_res["structuredContent"]["error"]["causeKind"],
            json!("protocol_mismatch")
        );
        assert_eq!(
            proto_res["structuredContent"]["error"]["retryable"],
            json!(false)
        );
    }

    #[test]
    fn sanitize_diagnostic_text_redacts_common_secret_patterns() {
        let raw = "sk-xxxx Bearer xxx AIzaTestKey99 api_key=my_secret_123 {\"api_key\":\"json_secret_456\"} \
                   OPENAI_API_KEY=my_custom_provider_key_12345 EXA_API_KEY=exa_live_9876543210 DB_PASSWORD=super_secret_pw GITHUB_TOKEN=raw_tok_999 \
                   {\"token\":\"raw_json_token_999\",\"secret\":\"my_app_secret\"} Authorization: ApiKey custom_api_secret_999 \
                   https://admin:hunter2@proxy.internal:8080/api \
                   -----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY----- \
                   C:\\Users\\Demo\\.local\\share\\sandbox-agent\\runtime\\control.key";
        let sanitized = sanitize_diagnostic_text(raw, 800);
        for leaked in [
            "sk-xxxx",
            "Bearer xxx",
            "AIzaTestKey99",
            "my_secret_123",
            "json_secret_456",
            "my_custom_provider_key_12345",
            "exa_live_9876543210",
            "super_secret_pw",
            "raw_tok_999",
            "raw_json_token_999",
            "my_app_secret",
            "custom_api_secret_999",
            "hunter2",
            "MIIEvQIBADAN",
            "control.key",
        ] {
            assert!(!sanitized.contains(leaked), "leaked secret: {leaked} in {sanitized}");
        }
        assert!(sanitized.contains("[REDACTED_KEY]"));
        assert!(sanitized.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(sanitized.contains("[REDACTED_CREDENTIAL_PATH]"));
    }

    #[test]
    fn startup_stderr_ring_redacts_multiline_pem_even_when_header_evicted() {
        let mut ring = StartupStderrRing::new();
        ring.push_bytes(b"-----BEGIN RSA PRIVATE KEY-----\n");
        for i in 0..24 {
            ring.push_bytes(format!("MIIE_SECRET_BODY_LINE_{i:02}\n").as_bytes());
        }
        ring.push_bytes(b"-----END RSA PRIVATE KEY-----\n");
        ring.push_bytes(b"fatal: startup failed\n");
        let tail = ring.snapshot_tail();
        assert!(!tail.contains("MIIE_SECRET_BODY_LINE_"), "PEM body leaked: {tail}");
        assert!(tail.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(tail.contains("fatal: startup failed"));
    }

    #[test]
    fn startup_stderr_ring_enforces_bounds_and_flushes_partial_line() {
        let mut ring = StartupStderrRing::new();
        for i in 0..32 {
            ring.push_bytes(format!("line-{i}: {}\n", "a".repeat(200)).as_bytes());
        }
        ring.push_bytes("尾行中文无换行".as_bytes());
        let tail = ring.snapshot_tail();
        assert!(ring.lines.len() <= STARTUP_STDERR_MAX_LINES);
        assert!(ring.total_bytes <= STARTUP_STDERR_MAX_BYTES);
        assert!(tail.contains("尾行中文无换行"));
        assert!(!tail.contains("line-0:"));

        ring.finish_startup();
        ring.push_bytes(b"ignored-after-startup\n");
        assert!(ring.lines.is_empty());
        assert_eq!(ring.total_bytes, 0);
    }
}
