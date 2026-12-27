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
/// 优雅退出等待时限：覆盖 OpenCode 清理链（settleCancellation 最长 8s + pool.close 停独立 opencode.exe 最长 5s = 13s）
/// 防止冷桥关机/热重载时提前强杀 Node 冷工而遗留孤儿 `opencode.exe` 进程。
const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(15);
const FORCE_KILL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RELEASED_LEASE_IDS: usize = 1024;
const STARTUP_STDERR_MAX_LINES: usize = 16;
const STARTUP_STDERR_MAX_BYTES: usize = 2048;
const STARTUP_STDERR_MAX_LINE_BYTES: usize = 256;
const STARTUP_STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
const STARTUP_DETAIL_MAX_CHARS: usize = 500;
const STARTUP_MESSAGE_STDERR_MAX_CHARS: usize = 240;
const REJECTED_ERROR_MAX_CHARS: usize = 400;

struct ColdWorker {
    child: Child,
    #[cfg(windows)]
    worker_identity: Option<WorkerIdentity>,
    #[cfg(windows)]
    pending_descendants: Vec<TrackedDescendant>,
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
        if !matches!(
            name,
            "smart_search" | "sandbox_council" | "sandbox_agent" | "sandbox_grok" | "sandbox_opencode"
        )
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
            failure(
                "cold_worker_result_unknown",
                unknown_result_message(name, UnknownResultKind::SendFailed),
                true,
            )
        } else {
            tokio::select! {
                biased;
                result = &mut reply => match result {
                    Ok(Ok(message)) => decode_tool_result(name, message),
                    _ => failure(
                        "cold_worker_result_unknown",
                        unknown_result_message(name, UnknownResultKind::NoReply),
                        true,
                    ),
                },
                _ = wait_for_cancellation(context.cancelled) => {
                    request_cancellation(&wire, id).await;
                    failure(
                        "cold_worker_result_unknown",
                        unknown_result_message(name, UnknownResultKind::Cancelled),
                        true,
                    )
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
        let worker_identity = capture_child_identity(&child);
        #[cfg(windows)]
        let mut startup_pending_descendants = Vec::new();
        #[cfg(windows)]
        if !child
            .id()
            .is_some_and(crate::win_job::assign_pid_to_parent_job_self_only)
        {
            wait_or_stop_child(
                &mut child,
                worker_identity.as_ref(),
                &mut startup_pending_descendants,
                false,
            )
            .await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "无法将按需工作进程纳入进程保护组，本次任务未发送。",
                "assign_pid_to_parent_job_self_only failed",
            )));
        }
        lease.mark_started();
        let Some(stdin) = child.stdin.take() else {
            #[cfg(windows)]
            wait_or_stop_child(
                &mut child,
                worker_identity.as_ref(),
                &mut startup_pending_descendants,
                false,
            )
            .await;
            #[cfg(not(windows))]
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "按需工作进程标准输入通道不可用，本次任务未发送。",
                "cold worker stdin is unavailable",
            )));
        };
        let Some(stdout) = child.stdout.take() else {
            #[cfg(windows)]
            wait_or_stop_child(
                &mut child,
                worker_identity.as_ref(),
                &mut startup_pending_descendants,
                false,
            )
            .await;
            #[cfg(not(windows))]
            wait_or_stop_child(&mut child, false).await;
            return Err(BootFailure::Startup(build_startup_error(
                StartupCauseKind::SpawnFailed,
                "按需工作进程标准输出通道不可用，本次任务未发送。",
                "cold worker stdout is unavailable",
            )));
        };
        let Some(mut stderr) = child.stderr.take() else {
            #[cfg(windows)]
            wait_or_stop_child(
                &mut child,
                worker_identity.as_ref(),
                &mut startup_pending_descendants,
                false,
            )
            .await;
            #[cfg(not(windows))]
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
            #[cfg(windows)]
            let (stopped, graceful_exit) = wait_or_stop_child_status(
                &mut child,
                worker_identity.as_ref(),
                &mut startup_pending_descendants,
                true,
            )
            .await;
            #[cfg(not(windows))]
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
            child,
            #[cfg(windows)]
            worker_identity,
            #[cfg(windows)]
            pending_descendants: Vec::new(),
            wire,
            stderr_forwarder,
            idle_since: Instant::now(),
            _boot_lease: lease,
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
        let (probe_wire, observed_idle_since, observed_token) = {
            let mut slot = self.worker.lock().await;
            let worker = slot.as_mut()?;
            if !Arc::ptr_eq(&worker.wire, wire) {
                return None;
            }
            if wire.is_closed() || matches!(worker.child.try_wait(), Ok(Some(_))) {
                return (!self.stop_worker(&mut slot, false).await)
                    .then_some(Duration::from_secs(5));
            }
            let Some(token) = wire.idle_check_token() else {
                return Some(Duration::from_secs(5));
            };
            let elapsed = worker.idle_since.elapsed();
            if elapsed < self.idle_after {
                return Some(self.idle_after.saturating_sub(elapsed));
            }
            (Arc::clone(&worker.wire), worker.idle_since, token)
        };

        // 注意：exchange() 本身会调用 reserve() 使 activity_seq + 1，因此期望的稳态 token 为 (activity_seq + 1, acquire_seq)
        let expected_after_status = (observed_token.0.wrapping_add(1), observed_token.1);
        let status = exchange(&probe_wire, "sandbox/cold/status", json!({}), CONTROL_TIMEOUT)
            .await
            .ok();
        let released_ids = status.as_ref().and_then(parse_idle_status_receipt);
        if released_ids.is_none() && !probe_wire.is_closed() {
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
        let Some(released_ids) = released_ids else {
            return Some(Duration::from_secs(5));
        };
        if wire.idle_check_token() != Some(expected_after_status)
            || worker.idle_since != observed_idle_since
        {
            return Some(Duration::from_secs(5));
        }
        let elapsed = worker.idle_since.elapsed();
        if elapsed < self.idle_after {
            return Some(self.idle_after.saturating_sub(elapsed));
        }
        if !wire.reconcile_idle_leases(expected_after_status, &released_ids) {
            return Some(Duration::from_secs(5));
        }
        (!self.stop_worker(&mut slot, true).await).then_some(Duration::from_secs(5))
    }

    async fn stop_worker(&self, slot: &mut Option<ColdWorker>, graceful: bool) -> bool {
        if let Some(worker) = slot.as_mut() {
            worker.wire.cancel_acquiring();
            worker.wire.close_stdin();
            #[cfg(windows)]
            let stopped = wait_or_stop_child(
                &mut worker.child,
                worker.worker_identity.as_ref(),
                &mut worker.pending_descendants,
                graceful,
            )
            .await;
            #[cfg(not(windows))]
            let stopped = wait_or_stop_child(&mut worker.child, graceful).await;
            if !stopped {
                return false;
            }
            worker.wire.release_exited_leases();
        }
        *slot = None;
        *self.status.lock() = None;
        true
    }
}

/// 校验冷工 `sandbox/cold/status` 返回的空闲回执并提取有凭据的 `releasedLeaseIds`。
/// 仅当 `canRetire == true` 且 `activeCalls == 0 && runningTasks == 0 && heldLeases == 0` 时放行；
/// 任何非法字段、非零计数或非法 ID 均 fail-closed 返回 `None`，绝不清无凭据的已 accepted 许可。
fn parse_idle_status_receipt(value: &Value) -> Option<Vec<u64>> {
    if value["canRetire"] != true
        || value["activeCalls"].as_u64() != Some(0)
        || value["runningTasks"].as_u64() != Some(0)
        || value["heldLeases"].as_u64() != Some(0)
    {
        return None;
    }
    let Some(raw_ids) = value.get("releasedLeaseIds") else {
        return Some(Vec::new());
    };
    if raw_ids.is_null() {
        return Some(Vec::new());
    }
    let arr = raw_ids.as_array()?;
    if arr.len() > MAX_RELEASED_LEASE_IDS {
        return None;
    }
    let mut ids = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str()?;
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let parsed = s.parse::<u64>().ok()?;
        ids.push(parsed);
    }
    Some(ids)
}

#[cfg(windows)]
fn is_managed_job_runner_image(image_basename_lower: &str) -> bool {
    image_basename_lower == "windows-job-runner.exe"
        || (image_basename_lower.starts_with("windows-job-runner-")
            && image_basename_lower.ends_with(".exe"))
}

#[cfg(windows)]
struct WorkerIdentity {
    pid: u32,
    created: u64,
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WorkerIdentity {}

#[cfg(windows)]
unsafe impl Sync for WorkerIdentity {}

#[cfg(windows)]
impl Drop for WorkerIdentity {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
impl WorkerIdentity {
    fn pid_and_created(&self) -> (u32, u64) {
        (self.pid, self.created)
    }

    fn exit_time(&self) -> Option<u64> {
        if self.handle.is_null() {
            return None;
        }
        query_process_times(self.handle).and_then(|(_, exited)| exited)
    }
}

#[cfg(windows)]
struct TrackedDescendant {
    pid: u32,
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for TrackedDescendant {}

#[cfg(windows)]
impl Drop for TrackedDescendant {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
fn query_process_times(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<(u64, Option<u64>)> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    unsafe {
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        if GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) == 0 {
            return None;
        }
        let created = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        let exited_raw = ((exit.dwHighDateTime as u64) << 32) | (exit.dwLowDateTime as u64);
        let exited = (exited_raw != 0).then_some(exited_raw);
        Some((created, exited))
    }
}

#[cfg(windows)]
fn query_process_creation_time(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<u64> {
    query_process_times(handle).map(|(created, _)| created)
}

#[cfg(windows)]
fn query_process_image_basename_lower(
    handle: windows_sys::Win32::Foundation::HANDLE,
) -> std::result::Result<Option<String>, ()> {
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_GEN_FAILURE, ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_PARAMETER,
    };
    use windows_sys::Win32::System::Threading::QueryFullProcessImageNameW;

    let mut capacity: usize = 512;
    loop {
        let mut buf = vec![0u16; capacity];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok != 0 {
            if len == 0 {
                return Ok(None);
            }
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            return Ok(full
                .rsplit(['\\', '/'])
                .next()
                .map(|base| base.to_ascii_lowercase()));
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_INSUFFICIENT_BUFFER && capacity < 32_768 {
            capacity = (capacity * 2).min(32_768);
            continue;
        }
        if err == ERROR_INVALID_PARAMETER || err == ERROR_GEN_FAILURE {
            return Ok(None);
        }
        return Err(());
    }
}

#[cfg(windows)]
fn capture_child_identity(child: &Child) -> Option<WorkerIdentity> {
    use windows_sys::Win32::Foundation::{CloseHandle, DuplicateHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let pid = child.id()?;
    let raw = child.raw_handle()? as HANDLE;
    let created = query_process_creation_time(raw)?;
    let mut dup: HANDLE = std::ptr::null_mut();
    let ok = unsafe {
        let self_proc = GetCurrentProcess();
        DuplicateHandle(
            self_proc,
            raw,
            self_proc,
            &mut dup,
            PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            0,
        )
    };
    if ok == 0 || dup.is_null() {
        return None;
    }
    let dup_created = query_process_creation_time(dup);
    if dup_created != Some(created) {
        unsafe {
            CloseHandle(dup);
        }
        return None;
    }
    Some(WorkerIdentity {
        pid,
        created,
        handle: dup,
    })
}

/// 捕获冷工 `(worker_pid, worker_creation_time)` 直接派生的受控 `windows-job-runner*.exe`
/// 及其内部递归子孙进程，仅申请只读+等待权限（`PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE`），
/// 绝不申请 `PROCESS_TERMINATE`，也不按 `opencode.exe` 名称匹配或跨越非 runner 直接子进程（如 `detached` `node.exe`
/// 形态的 `sandbox-agent-server` 及其自身启动的子进程）向下扫描。
///
/// 已知保留边界：若在「杀前快照」与 `TerminateProcess(worker)` 极窄窗口内新起了 `windows-job-runner.exe`，
/// 且该 runner 在「冷工退出后补扫」之前已被 libuv 级联杀完退净但其内层 Job 孙进程仍在异步退出，则快照无法再通过
/// 已消失的 runner PID 观测该孙进程；此处仅对已可靠归属的 Job 子树做实核确认，快照失败或非退出型权限错误时返回 `Err(())` 按 fail-closed 保留租约。
#[cfg(windows)]
fn capture_managed_runner_subtrees(
    worker_identity: Option<(u32, u64)>,
    worker_exit_time: Option<u64>,
) -> std::result::Result<Vec<TrackedDescendant>, ()> {
    use std::collections::{HashMap, HashSet};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    let Some((worker_pid, worker_created)) = worker_identity else {
        return Err(());
    };
    let mut children_by_ppid: HashMap<u32, Vec<u32>> = HashMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return Err(());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID != 0 && entry.th32ProcessID != entry.th32ParentProcessID {
                    children_by_ppid
                        .entry(entry.th32ParentProcessID)
                        .or_default()
                        .push(entry.th32ProcessID);
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }

    let mut tracked = Vec::new();
    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(worker_pid);

    // 深度 1 严格筛选冷工直接派生的 windows-job-runner*.exe，非 runner 直接子进程（含 detached agent-server）立刻剪枝
    let mut queue: VecDeque<(u32, u64)> = VecDeque::new();
    if let Some(direct) = children_by_ppid.get(&worker_pid) {
        for &cid in direct {
            if !visited.insert(cid) {
                continue;
            }
            let handle = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    cid,
                )
            };
            if handle.is_null() {
                if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                    continue;
                }
                return Err(());
            }
            let Some(created) = query_process_creation_time(handle) else {
                let err = unsafe { GetLastError() };
                unsafe { CloseHandle(handle); }
                if err == ERROR_INVALID_PARAMETER {
                    continue;
                }
                return Err(());
            };
            // 防 PID 复用：runner 必须晚于冷工启动，且若已知冷工退出时间则必须早于冷工退出（留 10ms 抖动窗）
            if created.saturating_add(100_000) < worker_created {
                unsafe { CloseHandle(handle); }
                continue;
            }
            if let Some(exited) = worker_exit_time {
                if created > exited.saturating_add(100_000) {
                    unsafe { CloseHandle(handle); }
                    continue;
                }
            }
            let image_name = match query_process_image_basename_lower(handle) {
                Ok(name) => name,
                Err(()) => {
                    unsafe { CloseHandle(handle); }
                    return Err(());
                }
            };
            let is_runner = image_name.is_some_and(|name| is_managed_job_runner_image(&name));
            if !is_runner {
                unsafe { CloseHandle(handle); }
                continue;
            }
            tracked.push(TrackedDescendant { pid: cid, handle });
            if let Some(grand) = children_by_ppid.get(&cid) {
                for &gid in grand {
                    if visited.insert(gid) {
                        queue.push_back((gid, created));
                    }
                }
            }
        }
    }

    // 深度 >= 2：仅递归已确认归属的 windows-job-runner*.exe 自身 Job 子树
    while let Some((pid, parent_created)) = queue.pop_front() {
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                continue;
            }
            return Err(());
        }
        let Some(created) = query_process_creation_time(handle) else {
            let err = unsafe { GetLastError() };
            unsafe { CloseHandle(handle); }
            if err == ERROR_INVALID_PARAMETER {
                continue;
            }
            return Err(());
        };
        if created.saturating_add(100_000) < parent_created {
            unsafe { CloseHandle(handle); }
            continue;
        }
        tracked.push(TrackedDescendant { pid, handle });
        if let Some(next_children) = children_by_ppid.get(&pid) {
            for &nid in next_children {
                if visited.insert(nid) {
                    queue.push_back((nid, created));
                }
            }
        }
    }

    Ok(tracked)
}

#[cfg(windows)]
fn retain_alive_descendants(tracked: Vec<TrackedDescendant>) -> Vec<TrackedDescendant> {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    tracked
        .into_iter()
        .filter(|p| unsafe { WaitForSingleObject(p.handle, 0) } != WAIT_OBJECT_0)
        .collect()
}

#[cfg(windows)]
fn merge_unique_descendants(
    dst: &mut Vec<TrackedDescendant>,
    incoming: Vec<TrackedDescendant>,
) {
    use std::collections::HashSet;
    let mut seen: HashSet<u32> = dst.iter().map(|t| t.pid).collect();
    for item in incoming {
        if seen.insert(item.pid) {
            dst.push(item);
        }
    }
}

/// 仅只读等待已可靠归属的 `windows-job-runner*.exe` Job 子树退出归零（不主动 `TerminateProcess` 任何子孙进程，
/// 依赖 Win32 Job / libuv 级联终止，并在超时或快照失败时 fail-closed 返回 `(false, remaining_alive)`，
/// 由调用方持久化仍存活句柄供后续重入继续等待，绝不丢句柄或把未确认写成已清）。
#[cfg(windows)]
fn wait_for_managed_runner_subtrees_exit(
    worker_identity: Option<(u32, u64)>,
    worker_exit_time: Option<u64>,
    mut tracked: Vec<TrackedDescendant>,
    timeout_budget: Duration,
) -> (bool, Vec<TrackedDescendant>) {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    let merge_fresh = |list: &mut Vec<TrackedDescendant>| -> bool {
        let Ok(fresh) = capture_managed_runner_subtrees(worker_identity, worker_exit_time) else {
            return false;
        };
        merge_unique_descendants(list, fresh);
        true
    };

    if !merge_fresh(&mut tracked) {
        eprintln!(
            "[sandbox cold worker] unable to verify managed job runner subtree snapshot; retaining leases"
        );
        return (false, retain_alive_descendants(tracked));
    }
    if tracked.is_empty() {
        return (true, Vec::new());
    }

    let deadline = Instant::now() + timeout_budget;
    loop {
        let mut any_alive = false;
        for proc in &tracked {
            let w = unsafe { WaitForSingleObject(proc.handle, 0) };
            if w != WAIT_OBJECT_0 {
                any_alive = true;
            }
        }
        if !any_alive {
            let prev_len = tracked.len();
            if !merge_fresh(&mut tracked) {
                eprintln!(
                    "[sandbox cold worker] post-exit subtree verification snapshot failed; retaining leases"
                );
                return (false, retain_alive_descendants(tracked));
            }
            if tracked.len() == prev_len {
                return (true, Vec::new());
            }
            continue;
        }
        if Instant::now() >= deadline {
            let alive = retain_alive_descendants(tracked);
            let alive_pids: Vec<u32> = alive.iter().map(|p| p.pid).collect();
            eprintln!(
                "[sandbox cold worker] managed job runner subtree exit not confirmed before timeout (alive pids: {:?}); retaining leases",
                alive_pids
            );
            return (false, alive);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(windows)]
async fn wait_or_stop_child_status(
    child: &mut Child,
    worker_identity: Option<&WorkerIdentity>,
    pending_descendants: &mut Vec<TrackedDescendant>,
    graceful: bool,
) -> (bool, Option<i32>) {
    let id_pair = worker_identity.map(WorkerIdentity::pid_and_created);
    let (worker_exited, exit_code, pre_kill_snapshot_failed) =
        if let Ok(Some(status)) = child.try_wait() {
            (true, status.code(), false)
        } else if graceful {
            if let Ok(Ok(status)) = timeout(GRACEFUL_SHUTDOWN_TIMEOUT, child.wait()).await {
                (true, status.code(), false)
            } else {
                let pre_result = tokio::task::spawn_blocking(move || {
                    capture_managed_runner_subtrees(id_pair, None)
                })
                .await
                .unwrap_or(Err(()));
                let pre_failed = match pre_result {
                    Ok(pre_tracked) => {
                        merge_unique_descendants(pending_descendants, pre_tracked);
                        false
                    }
                    Err(()) => {
                        eprintln!(
                            "[sandbox cold worker] pre-kill managed runner subtree snapshot failed; forcing fail-closed"
                        );
                        true
                    }
                };
                let kill = child.start_kill();
                let stopped = matches!(timeout(FORCE_KILL_TIMEOUT, child.wait()).await, Ok(Ok(_)));
                if !stopped {
                    eprintln!("[sandbox cold worker] exit not confirmed: {kill:?}");
                }
                (stopped, None, pre_failed)
            }
        } else {
            let pre_result = tokio::task::spawn_blocking(move || {
                capture_managed_runner_subtrees(id_pair, None)
            })
            .await
            .unwrap_or(Err(()));
            let pre_failed = match pre_result {
                Ok(pre_tracked) => {
                    merge_unique_descendants(pending_descendants, pre_tracked);
                    false
                }
                Err(()) => {
                    eprintln!(
                        "[sandbox cold worker] pre-kill managed runner subtree snapshot failed; forcing fail-closed"
                    );
                    true
                }
            };
            let kill = child.start_kill();
            let stopped = matches!(timeout(FORCE_KILL_TIMEOUT, child.wait()).await, Ok(Ok(_)));
            if !stopped {
                eprintln!("[sandbox cold worker] exit not confirmed: {kill:?}");
            }
            (stopped, None, pre_failed)
        };

    if !worker_exited {
        return (false, None);
    }
    let worker_exit_time = worker_identity.and_then(WorkerIdentity::exit_time);
    let carried = std::mem::take(pending_descendants);
    let (subtree_confirmed, remaining) = tokio::task::spawn_blocking(move || {
        wait_for_managed_runner_subtrees_exit(
            id_pair,
            worker_exit_time,
            carried,
            FORCE_KILL_TIMEOUT,
        )
    })
    .await
    .unwrap_or((false, Vec::new()));
    *pending_descendants = remaining;
    (subtree_confirmed && !pre_kill_snapshot_failed, exit_code)
}

#[cfg(not(windows))]
async fn wait_or_stop_child_status(child: &mut Child, graceful: bool) -> (bool, Option<i32>) {
    if let Ok(Some(status)) = child.try_wait() {
        return (true, status.code());
    }
    if graceful {
        if let Ok(Ok(status)) = timeout(GRACEFUL_SHUTDOWN_TIMEOUT, child.wait()).await {
            return (true, status.code());
        }
    }
    let kill = child.start_kill();
    let stopped = matches!(timeout(FORCE_KILL_TIMEOUT, child.wait()).await, Ok(Ok(_)));
    if !stopped {
        eprintln!("[sandbox cold worker] exit not confirmed: {kill:?}");
    }
    (stopped, None)
}

#[cfg(windows)]
async fn wait_or_stop_child(
    child: &mut Child,
    worker_identity: Option<&WorkerIdentity>,
    pending_descendants: &mut Vec<TrackedDescendant>,
    graceful: bool,
) -> bool {
    wait_or_stop_child_status(child, worker_identity, pending_descendants, graceful)
        .await
        .0
}

#[cfg(not(windows))]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnknownResultKind {
    SendFailed,
    NoReply,
    Cancelled,
    InternalError,
}

fn unknown_result_message(tool_name: &str, kind: UnknownResultKind) -> &'static str {
    if tool_name == "sandbox_opencode" {
        match kind {
            UnknownResultKind::SendFailed => {
                "工作进程连接中断，请用原 ownerId 和 taskId 或 requestId 调 action=status 查询原任务，不要重发新请求。"
            }
            UnknownResultKind::NoReply => {
                "工作进程未交回结果，请用原 ownerId 和 taskId 或 requestId 调 action=status 查询原任务，不要重发新请求。"
            }
            UnknownResultKind::Cancelled => {
                "已转告取消；是否停止请用原 ownerId 和 taskId 或 requestId 调 action=status 查询原任务，不要重发新请求。"
            }
            UnknownResultKind::InternalError => {
                "工作进程报告内部错误，请先用原 ownerId 和 taskId 或 requestId 调 action=status 查询原任务，不要重发新请求。"
            }
        }
    } else {
        match kind {
            UnknownResultKind::SendFailed => "工作进程连接中断，请查询原任务，不要重复提交。",
            UnknownResultKind::NoReply => "工作进程未交回结果，请查询原任务，不要重复提交。",
            UnknownResultKind::Cancelled => "已转告取消；是否停止请查询原任务。",
            UnknownResultKind::InternalError => "工作进程报告内部错误，请先查询原任务。",
        }
    }
}

fn decode_tool_result(tool_name: &str, message: Value) -> Value {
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
    failure(
        "cold_worker_result_unknown",
        unknown_result_message(tool_name, UnknownResultKind::InternalError),
        true,
    )
}

pub(crate) fn sanitize_diagnostic_text(raw: &str, max_chars: usize) -> String {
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
        let res = decode_tool_result("sandbox_agent", msg);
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
        let truncated_res = decode_tool_result(
            "sandbox_agent",
            json!({
                "jsonrpc": "2.0",
                "id": 8,
                "error": { "code": -32601, "message": long_cn }
            }),
        );
        let truncated_detail = truncated_res["structuredContent"]["error"]["detail"]
            .as_str()
            .expect("truncated detail");
        assert!(truncated_detail.chars().count() <= REJECTED_ERROR_MAX_CHARS);
        assert!(truncated_detail.ends_with("..."));

        let empty_res = decode_tool_result(
            "sandbox_agent",
            json!({
                "jsonrpc": "2.0",
                "id": 9,
                "error": { "code": -32602 }
            }),
        );
        assert_eq!(
            empty_res["structuredContent"]["error"]["code"],
            json!("cold_worker_request_rejected")
        );
        assert!(empty_res["structuredContent"]["error"].get("detail").is_none());

        let unknown_other = decode_tool_result(
            "sandbox_agent",
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "error": { "code": -32000, "message": "internal" }
            }),
        );
        assert_eq!(
            unknown_other["structuredContent"]["error"]["code"],
            json!("cold_worker_result_unknown")
        );
        assert_eq!(
            unknown_other["structuredContent"]["error"]["mayHaveStarted"],
            json!(true)
        );
        assert_eq!(
            unknown_other["structuredContent"]["error"]["message"].as_str(),
            Some("工作进程报告内部错误，请先查询原任务。")
        );

        let unknown_opencode = decode_tool_result(
            "sandbox_opencode",
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "error": { "code": -32000, "message": "internal" }
            }),
        );
        let oc_msg = unknown_opencode["structuredContent"]["error"]["message"]
            .as_str()
            .expect("opencode unknown message present");
        assert!(oc_msg.contains("ownerId") && oc_msg.contains("taskId") && oc_msg.contains("requestId"));
        assert!(oc_msg.contains("action=status"));
    }

    #[test]
    fn unknown_result_guidance_scopes_opencode_status_lookup_only_to_opencode() {
        for kind in [
            UnknownResultKind::SendFailed,
            UnknownResultKind::NoReply,
            UnknownResultKind::Cancelled,
            UnknownResultKind::InternalError,
        ] {
            let oc = unknown_result_message("sandbox_opencode", kind);
            assert!(
                oc.contains("ownerId")
                    && oc.contains("taskId")
                    && oc.contains("requestId")
                    && oc.contains("action=status"),
                "opencode unknown message ({kind:?}) missing action=status guidance: {oc}"
            );
            for other in ["sandbox_agent", "sandbox_grok", "sandbox_council", "smart_search"] {
                let msg = unknown_result_message(other, kind);
                assert!(
                    !msg.contains("requestId") && !msg.contains("action=status"),
                    "non-opencode tool {other} ({kind:?}) must keep generic wording: {msg}"
                );
            }
        }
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

    #[test]
    fn parse_idle_status_receipt_validates_counters_and_released_lease_ids() {
        assert_eq!(
            parse_idle_status_receipt(&json!({
                "coldProtocol": 1, "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true
            })),
            Some(vec![])
        );
        assert_eq!(
            parse_idle_status_receipt(&json!({
                "coldProtocol": 1, "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true,
                "releasedLeaseIds": ["7", "42"]
            })),
            Some(vec![7, 42])
        );
        // 任一活跃计数非零、canRetire=false 或非法 releasedLeaseIds 均拒收
        for invalid in [
            json!({ "activeCalls": 1, "runningTasks": 0, "heldLeases": 0, "canRetire": true }),
            json!({ "activeCalls": 0, "runningTasks": 1, "heldLeases": 0, "canRetire": true }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 1, "canRetire": true }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": false }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true, "releasedLeaseIds": ["not-num"] }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true, "releasedLeaseIds": ["+7"] }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true, "releasedLeaseIds": [""] }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true, "releasedLeaseIds": [42] }),
            json!({ "activeCalls": 0, "runningTasks": 0, "heldLeases": 0, "canRetire": true, "releasedLeaseIds": "42" }),
        ] {
            assert_eq!(parse_idle_status_receipt(&invalid), None, "should reject: {invalid}");
        }
    }

    #[tokio::test]
    async fn cold_bridge_live_service_blocks_retirement_then_retires_via_released_lease_ids() {
        // 空白 D：真实 ColdBridge + 真实子进程端到端验证：
        // 1) 在途活服务持有 accepted 许可且 runningTasks=1 时，跨越多轮 retire_idle 绝不误杀；
        // 2) 模拟 release 通知丢失后，仅凭合法空闲 status.releasedLeaseIds 精确对账移除并优雅退休，父租约归 0；
        // 3) 顺带在真实冷工管道上验证 acquire.pressureProbe=true 与 sandbox/cold/pressure 返 keepIdle=true。
        use crate::admission::AdmissionLimits;
        use crate::win_job::{now_epoch_ms, SystemMemorySample};

        #[cfg(windows)]
        crate::win_job::init_parent_job();

        let tmp = std::env::temp_dir().join(format!("sandbox-cold-retire-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create tmp dir");
        let entry = tmp.join("cold-worker-entry.js");
        let worker_script = r#"
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let busy = false;
let heldLeaseId = null;
let claimIdleWithoutProof = false;
let droppedReleaseIds = [];
let nextId = 500;
const pending = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const req = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  const frame = params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params };
  send(frame);
});
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'mock-cold', version: '1' }, capabilities: {} } });
  } else if (msg.method === 'sandbox/cold/status') {
    const effectiveBusy = !claimIdleWithoutProof && busy;
    const effectiveHeld = !claimIdleWithoutProof && Boolean(heldLeaseId);
    send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        coldProtocol: 1,
        activeCalls: 0,
        runningTasks: effectiveBusy ? 1 : 0,
        heldLeases: effectiveHeld ? 1 : 0,
        canRetire: !effectiveBusy && !effectiveHeld,
        releasedLeaseIds: droppedReleaseIds,
      }
    });
  } else if (msg.method === 'tools/call') {
    const mode = msg.params?.arguments?.mode;
    if (mode === 'start_live') {
      const acq = await req('sandbox/cold/acquire', { ownerId: 'u1', reservationMB: 128, admissionBudgetMs: 2000 });
      const probe = await req('sandbox/cold/pressure');
      heldLeaseId = acq.leaseId;
      busy = true;
      claimIdleWithoutProof = false;
      send({ jsonrpc: '2.0', method: 'notifications/sandbox/cold/lease', params: { leaseId: heldLeaseId, action: 'accepted' } });
      send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          content: [{ type: 'text', text: 'started' }],
          structuredContent: { ok: true, leaseId: heldLeaseId, pressureProbe: acq.pressureProbe, keepIdle: probe.keepIdle }
        }
      });
    } else if (mode === 'probe_pressure') {
      const probe = await req('sandbox/cold/pressure');
      send({
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: 'probed' }], structuredContent: { ok: true, keepIdle: probe.keepIdle } }
      });
    } else if (mode === 'claim_idle_without_proof') {
      claimIdleWithoutProof = true;
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'claimed' }], structuredContent: { ok: true } } });
    } else if (mode === 'finish_with_dropped_release') {
      // 故意不发 notifications/sandbox/cold/lease(release)，仅登记进 releasedLeaseIds 验精确对账
      if (heldLeaseId) droppedReleaseIds.push(heldLeaseId);
      heldLeaseId = null;
      busy = false;
      claimIdleWithoutProof = false;
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'finished' }], structuredContent: { ok: true } } });
    }
  }
});
rl.on('close', () => process.exit(0));
"#;
        std::fs::write(&entry, worker_script).expect("write mock cold worker");

        let mut cfg = SandboxConfig::from_env();
        cfg.cold_worker_entry = entry.clone();
        cfg.sandbox_root = tmp.clone();
        cfg.data_root = tmp.clone();
        cfg.cold_worker_idle_secs = 0;

        let mut limits = AdmissionLimits::from_env();
        limits.system_headroom_mb = 512;
        limits.yellow_physical_memory_mb = 1536;
        limits.commit_headroom_mb = 4096;
        let admission = AdmissionController::new(limits);
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        let leases = ManagedLeaseRegistry::new(Arc::clone(&admission));
        let mut bridge = ColdBridge::new(cfg, leases);
        bridge.idle_after = Duration::from_millis(120);
        let bridge = Arc::new(bridge);

        let r1 = bridge
            .call(
                "sandbox_opencode",
                json!({ "ownerId": "u1", "mode": "start_live" }),
                ColdCallContext::default(),
            )
            .await;
        assert_eq!(r1["structuredContent"]["ok"], json!(true), "r1={r1}");
        assert_eq!(r1["structuredContent"]["pressureProbe"], json!(true));
        assert_eq!(r1["structuredContent"]["keepIdle"], json!(true));
        assert_eq!(bridge.status_snapshot().held_leases, 1);

        // 切低内存后真实管道验证 sandbox/cold/pressure 返回 keepIdle=false，再恢复绿灯
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: false,
            low_memory: true,
            observed_at_ms: now_epoch_ms(),
        });
        let r_low = bridge
            .call(
                "sandbox_opencode",
                json!({ "ownerId": "u1", "mode": "probe_pressure" }),
                ColdCallContext::default(),
            )
            .await;
        assert_eq!(r_low["structuredContent"]["keepIdle"], json!(false));
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });

        // 等待超过 idle_after 后手动驱动 retire_idle 两次，验证活服务在途绝不被误杀
        tokio::time::sleep(Duration::from_millis(160)).await;
        let wire_live = {
            let slot = bridge.worker.lock().await;
            Arc::clone(&slot.as_ref().expect("worker alive").wire)
        };
        assert_eq!(bridge.retire_idle(&wire_live).await, Some(Duration::from_secs(5)));
        assert_eq!(bridge.retire_idle(&wire_live).await, Some(Duration::from_secs(5)));
        assert!(bridge.status_snapshot().running, "live service must block retirement");
        assert_eq!(bridge.status_snapshot().held_leases, 1);

        // 反例：冷工无 releasedLeaseIds 凭据谎报 canRetire=true, heldLeases=0 → Rust 绝不误清 accepted 许可、绝不退休
        let r_claim = bridge
            .call(
                "sandbox_opencode",
                json!({ "ownerId": "u1", "mode": "claim_idle_without_proof" }),
                ColdCallContext::default(),
            )
            .await;
        assert_eq!(r_claim["structuredContent"]["ok"], json!(true));
        tokio::time::sleep(Duration::from_millis(160)).await;
        assert_eq!(bridge.retire_idle(&wire_live).await, Some(Duration::from_secs(5)));
        assert!(bridge.status_snapshot().running, "unproven idle status must NOT clear accepted lease or retire");
        assert_eq!(bridge.status_snapshot().held_leases, 1);

        // 模拟任务完成且 release 通知丢失 → 放回 releasedLeaseIds
        let r2 = bridge
            .call(
                "sandbox_opencode",
                json!({ "ownerId": "u1", "mode": "finish_with_dropped_release" }),
                ColdCallContext::default(),
            )
            .await;
        assert_eq!(r2["structuredContent"]["ok"], json!(true));
        assert_eq!(bridge.status_snapshot().held_leases, 1, "dropped release still held before reconcile");

        // 过 idle_after 后触发 retire_idle → 应经 releasedLeaseIds 精确移除并优雅退休，租约归 0
        tokio::time::sleep(Duration::from_millis(160)).await;
        assert_eq!(bridge.retire_idle(&wire_live).await, None);
        assert!(!bridge.status_snapshot().running, "idle worker should retire after releasedLeaseIds reconcile");
        assert_eq!(bridge.status_snapshot().held_leases, 0);
        assert_eq!(admission.snapshot().active_leases, 0);
        assert_eq!(admission.snapshot().active_reserved_mb, 0);

        bridge.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cold_bridge_disconnect_preserves_held_lease_until_child_exit_confirmed() {
        // 真实子进程反例：子进程拿到未 accepted/已 accepted 许可后，提前关闭 stdout 触发断联但进程本身滞留，
        // Rust 在未确认子进程退出前绝不释放许可，仅 stop_worker 确认退出后才经 release_exited_leases 归零。
        use crate::admission::AdmissionLimits;
        use crate::win_job::{now_epoch_ms, SystemMemorySample};

        #[cfg(windows)]
        crate::win_job::init_parent_job();

        let tmp = std::env::temp_dir().join(format!("sandbox-cold-disc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create tmp dir");
        let entry = tmp.join("cold-worker-entry.js");
        let worker_script = r#"
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 700;
const pending = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const req = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'mock-disc', version: '1' }, capabilities: {} } });
  } else if (msg.method === 'sandbox/cold/status') {
    send({ jsonrpc: '2.0', id: msg.id, result: { coldProtocol: 1, activeCalls: 0, runningTasks: 0, heldLeases: 0, canRetire: true } });
  } else if (msg.method === 'tools/call') {
    await req('sandbox/cold/acquire', { ownerId: 'u1', reservationMB: 128, admissionBudgetMs: 2000 });
    // 拿到许可后故意不发 accepted 也不回复 tools/call，直接发非法帧炸断 reader 管道，但进程故意滞留等待父进程回收
    process.stdout.write('NOT_JSON_FORCE_DISCONNECT\n');
    setTimeout(() => process.exit(0), 60000);
  }
});
"#;
        std::fs::write(&entry, worker_script).expect("write mock disc worker");

        let mut cfg = SandboxConfig::from_env();
        cfg.cold_worker_entry = entry.clone();
        cfg.sandbox_root = tmp.clone();
        cfg.data_root = tmp.clone();
        cfg.cold_worker_idle_secs = 60;

        let mut limits = AdmissionLimits::from_env();
        limits.system_headroom_mb = 512;
        limits.yellow_physical_memory_mb = 1536;
        limits.commit_headroom_mb = 4096;
        let admission = AdmissionController::new(limits);
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        let leases = ManagedLeaseRegistry::new(Arc::clone(&admission));
        let bridge = Arc::new(ColdBridge::new(cfg, leases));

        let res = bridge
            .call(
                "sandbox_opencode",
                json!({ "ownerId": "u1" }),
                ColdCallContext::default(),
            )
            .await;
        assert_eq!(res["structuredContent"]["ok"], json!(false));
        assert_eq!(
            res["structuredContent"]["error"]["code"],
            json!("cold_worker_result_unknown")
        );

        // 此时管道已关闭，但在未通过 stop_worker 确认子进程退出前，该笔已投递未 accepted 的许可必须仍被持有（不早释）
        // （注意后台 schedule_retirement 会被 wait_closed 唤醒并调用 stop_worker 强杀子进程并归零；
        //  因此我们等待其确认回收完成后验证最终归零、无孤儿残留）
        for _ in 0..80 {
            if admission.snapshot().active_leases == 0 && !bridge.status_snapshot().running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!bridge.status_snapshot().running);
        assert_eq!(bridge.status_snapshot().held_leases, 0);
        assert_eq!(admission.snapshot().active_leases, 0);
        assert_eq!(admission.snapshot().active_reserved_mb, 0);

        bridge.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(windows)]
    #[test]
    fn managed_job_runner_image_matches_runner_only() {
        assert!(is_managed_job_runner_image("windows-job-runner.exe"));
        assert!(is_managed_job_runner_image("windows-job-runner-220.exe"));
        // 绝不扩大匹配到 opencode.exe / node.exe 或其他无关程序（防误碰手动实例与脱离常驻的 sandbox-agent-server）
        assert!(!is_managed_job_runner_image("opencode.exe"));
        assert!(!is_managed_job_runner_image("opencode-cli.exe"));
        assert!(!is_managed_job_runner_image("node.exe"));
        assert!(!is_managed_job_runner_image("cmd.exe"));
        assert!(!is_managed_job_runner_image("powershell.exe"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn force_stop_cold_worker_waits_for_runner_subtree_and_ignores_detached_server_tree() {
        // 实证：
        // 1) 冷工直接派生非 detached 受控 windows-job-runner-mock.exe（下挂受控孙进程），强杀冷工后 libuv 级联终止，
        //    wait_or_stop_child 仅用只读+同步句柄等待该受控子树实核退出归零才返回 true；
        // 2) 冷工同时派生 detached:true 独立 node 进程（模拟 sandbox-agent-server），且该 detached 进程自身又挂了一棵
        //    windows-job-runner-mock.exe —— 深度 1 剪枝必须 100% 豁免它，既不误杀也不因它存活而卡死冷工回收！
        // 3) 若受控 runner 的后代仍存活超预算（未确认退出），wait_for_managed_runner_subtrees_exit 必须 fail-closed 返回 false 保留租约！
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };

        let tmp = std::env::temp_dir().join(format!("sandbox-cold-subtree-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create tmp dir");

        let is_pid_alive = |pid: u32| -> bool {
            if pid == 0 {
                return false;
            }
            unsafe {
                let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
                if h.is_null() {
                    return false;
                }
                let alive = WaitForSingleObject(h, 0) != WAIT_OBJECT_0;
                CloseHandle(h);
                alive
            }
        };
        let kill_pid = |pid: u32| {
            if pid == 0 {
                return;
            }
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    let _ = TerminateProcess(h, 1);
                    CloseHandle(h);
                }
            }
        };

        let node_exe = std::process::Command::new("where.exe")
            .arg("node")
            .output()
            .ok()
            .and_then(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .next()
                    .map(|s| std::path::PathBuf::from(s.trim()))
            })
            .expect("locate node.exe");
        let mock_runner_exe = tmp.join("windows-job-runner-mock.exe");
        std::fs::copy(&node_exe, &mock_runner_exe).expect("copy mock runner exe");

        let pids_path = tmp.join("pids.json");
        let gc_pid_path = tmp.join("gc.pid");
        let det_pid_path = tmp.join("det.pid");
        let det_runner_pid_path = tmp.join("det-runner.pid");
        let sleeper_script = tmp.join("sleeper.cjs");
        std::fs::write(
            &sleeper_script,
            "const fs = require('node:fs'); fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);",
        )
        .expect("write sleeper script");

        // 受控 runner：非 detached 启动受控孙进程（模拟 Case 1 级联退出链）
        let runner_script = tmp.join("runner.cjs");
        std::fs::write(
            &runner_script,
            format!(
                "const {{ spawn }} = require('node:child_process');\n\
                 spawn(process.execPath, [{:?}, {:?}], {{ windowsHide: true, stdio: 'ignore' }});\n\
                 setInterval(() => {{}}, 1000);\n",
                sleeper_script.to_string_lossy(),
                gc_pid_path.to_string_lossy(),
            ),
        )
        .expect("write runner script");

        // detached 模拟 sandbox-agent-server：自身还挂着一个独立 windows-job-runner-mock.exe
        let det_server_script = tmp.join("det-server.cjs");
        std::fs::write(
            &det_server_script,
            format!(
                "const fs = require('node:fs');\n\
                 const {{ spawn }} = require('node:child_process');\n\
                 fs.writeFileSync({:?}, String(process.pid));\n\
                 spawn({:?}, [{:?}, {:?}], {{ windowsHide: true, stdio: 'ignore' }});\n\
                 setInterval(() => {{}}, 1000);\n",
                det_pid_path.to_string_lossy(),
                mock_runner_exe.to_string_lossy(),
                sleeper_script.to_string_lossy(),
                det_runner_pid_path.to_string_lossy(),
            ),
        )
        .expect("write det server script");

        let worker_script = tmp.join("worker.cjs");
        std::fs::write(
            &worker_script,
            format!(
                "const fs = require('node:fs');\n\
                 const {{ spawn }} = require('node:child_process');\n\
                 const managed = spawn({:?}, [{:?}], {{ windowsHide: true, stdio: 'ignore' }});\n\
                 const det = spawn({:?}, [{:?}], {{ detached: true, windowsHide: true, stdio: 'ignore' }});\n\
                 det.unref();\n\
                 fs.writeFileSync({:?}, JSON.stringify({{ workerPid: process.pid, managedPid: managed.pid }}));\n\
                 setInterval(() => {{}}, 1000);\n",
                mock_runner_exe.to_string_lossy(),
                runner_script.to_string_lossy(),
                node_exe.to_string_lossy(),
                det_server_script.to_string_lossy(),
                pids_path.to_string_lossy(),
            ),
        )
        .expect("write worker script");

        let mut cmd = Command::new(&node_exe);
        cmd.arg(&worker_script)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let mut child = cmd.spawn().expect("spawn test worker");
        let worker_identity = capture_child_identity(&child);

        for _ in 0..120 {
            if pids_path.exists()
                && gc_pid_path.exists()
                && det_pid_path.exists()
                && det_runner_pid_path.exists()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let pids: Value =
            serde_json::from_str(&std::fs::read_to_string(&pids_path).expect("read pids"))
                .expect("parse pids");
        let managed_pid = pids["managedPid"].as_u64().unwrap() as u32;
        let gc_pid: u32 = std::fs::read_to_string(&gc_pid_path)
            .expect("read gc pid")
            .trim()
            .parse()
            .expect("parse gc pid");
        let det_pid: u32 = std::fs::read_to_string(&det_pid_path)
            .expect("read det pid")
            .trim()
            .parse()
            .expect("parse det pid");
        let det_runner_pid: u32 = std::fs::read_to_string(&det_runner_pid_path)
            .expect("read det runner pid")
            .trim()
            .parse()
            .expect("parse det runner pid");

        assert!(is_pid_alive(managed_pid), "managed runner should be alive pre-stop");
        assert!(is_pid_alive(gc_pid), "managed grandchild should be alive pre-stop");
        assert!(is_pid_alive(det_pid), "detached server should be alive pre-stop");
        assert!(is_pid_alive(det_runner_pid), "detached server's own runner should be alive pre-stop");

        // 负向验证（未确认不写成已清）：当冷工和受控 runner 尚在存活且只给 120ms 预算时，
        // 只读等待门禁必须 fail-closed 返回 false，且绝不主动 TerminateProcess 杀掉任何进程，同时保留仍存活后代句柄！
        let id_pair = worker_identity.as_ref().map(WorkerIdentity::pid_and_created);
        assert!(worker_identity.is_some(), "must capture independent WorkerIdentity handle");
        assert!(
            worker_identity.as_ref().and_then(WorkerIdentity::exit_time).is_none(),
            "running worker must not report exit_time before exit"
        );
        let pre_captured = capture_managed_runner_subtrees(id_pair, None)
            .expect("snapshot should succeed");
        assert!(
            pre_captured.iter().any(|t| t.pid == managed_pid)
                && pre_captured.iter().any(|t| t.pid == gc_pid),
            "must track direct runner and its grandchild"
        );
        assert!(
            !pre_captured.iter().any(|t| t.pid == det_pid || t.pid == det_runner_pid),
            "depth-1 pruning must exclude detached server and its own runner"
        );
        let (ok_live, carried_live) = wait_for_managed_runner_subtrees_exit(
            id_pair,
            None,
            pre_captured,
            Duration::from_millis(120),
        );
        assert!(!ok_live, "live runner subtree must fail-closed (return false, retain leases)");
        assert!(
            carried_live.iter().any(|t| t.pid == managed_pid)
                && carried_live.iter().any(|t| t.pid == gc_pid),
            "fail-closed timeout must retain alive descendant handles for re-entry"
        );
        assert!(is_pid_alive(managed_pid), "read-only wait must never terminate processes");

        // 正向强停冷工：libuv 级联杀死冷工直属 runner 与孙进程，门禁实核归零返回 true，
        // 且独立 WorkerIdentity 句柄在 child.raw_handle() 已失效后仍能查到真实 worker_exit_time >= worker_created，
        // 同时 detached server 及其自身 runner 100% 存活不受任何干扰！
        let mut pending = carried_live;
        let stopped =
            wait_or_stop_child(&mut child, worker_identity.as_ref(), &mut pending, false).await;
        assert!(stopped, "wait_or_stop_child must confirm managed runner subtree exit");
        assert!(pending.is_empty(), "confirmed stop must clear pending_descendants");
        assert!(
            child.raw_handle().is_none(),
            "tokio Child drops raw_handle after exit (proving why WorkerIdentity needs an independent handle)"
        );
        let exit_ts = worker_identity
            .as_ref()
            .and_then(WorkerIdentity::exit_time)
            .expect("independent WorkerIdentity handle must report worker_exit_time after child exit");
        assert!(
            exit_ts >= worker_identity.as_ref().unwrap().created,
            "worker_exit_time must be >= worker_created"
        );
        assert!(!is_pid_alive(managed_pid), "managed runner must be dead after stop");
        assert!(!is_pid_alive(gc_pid), "managed grandchild must be dead after stop");
        assert!(is_pid_alive(det_pid), "detached agent-server model must survive");
        assert!(is_pid_alive(det_runner_pid), "detached server's own runner must survive");

        // 严审 A P0-1 专门回归：模拟深度 1 runner 已退出消失、唯独孙进程仍活在 pending_descendants 中；
        // 即便快照找不到任何深度 1 runner（返回空），重入 wait_for_managed_runner_subtrees_exit 仍必须
        // fail-closed 返回 false 并继续保留该孙进程句柄，绝不误判归零提前释租，直到孙进程真退才返回 true！
        let orphan_handle = unsafe {
            OpenProcess(
                windows_sys::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION
                    | PROCESS_SYNCHRONIZE,
                0,
                det_runner_pid,
            )
        };
        assert!(!orphan_handle.is_null(), "open surviving process handle");
        let simulated_pending = vec![TrackedDescendant {
            pid: det_runner_pid,
            handle: orphan_handle,
        }];
        let (reentry_ok_still_alive, reentry_still_alive) = wait_for_managed_runner_subtrees_exit(
            id_pair,
            Some(exit_ts),
            simulated_pending,
            Duration::from_millis(120),
        );
        assert!(
            !reentry_ok_still_alive,
            "P0-1 regression: re-entry with dead depth-1 runner but live persisted grandchild must stay fail-closed"
        );
        assert_eq!(
            reentry_still_alive.len(),
            1,
            "P0-1 regression: live grandchild handle must remain persisted across retries"
        );
        assert_eq!(reentry_still_alive[0].pid, det_runner_pid);

        // 清理测试模拟的 detached 树后再重入，确认孙进程真退后门禁精确放行
        kill_pid(det_runner_pid);
        kill_pid(det_pid);
        let (reentry_ok_after_exit, reentry_after_exit) = wait_for_managed_runner_subtrees_exit(
            id_pair,
            Some(exit_ts),
            reentry_still_alive,
            Duration::from_secs(3),
        );
        assert!(
            reentry_ok_after_exit && reentry_after_exit.is_empty(),
            "once persisted grandchild actually exits, re-entry must confirm and clear pending handles"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
