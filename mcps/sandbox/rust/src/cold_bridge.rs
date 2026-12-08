#[path = "cold_wire.rs"]
mod wire;

use crate::admission::{
    AdmissionController, AdmissionError, AdmissionLease, LeaseRequest, ManagedLeaseRegistry,
};
use crate::config::SandboxConfig;
use anyhow::{bail, Context, Result};
use parking_lot::Mutex as StateMutex;
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::time::{sleep, timeout};
use wire::ColdWire;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(12);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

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

enum BootFailure {
    Admission(AdmissionError),
    Cancelled,
    Startup(anyhow::Error),
}

impl From<anyhow::Error> for BootFailure {
    fn from(error: anyhow::Error) -> Self {
        Self::Startup(error)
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
                        eprintln!("[sandbox cold worker] start failed: {error:#}");
                        return failure("cold_worker_unavailable", "按需工作进程未能启动，本次任务未发送。", false);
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
            return Err(anyhow::anyhow!("installed package does not contain the dedicated cold worker entry").into());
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
            .env("SANDBOX_COLD_WORKER_MODE", "1")
            .env("SANDBOX_DATA_ROOT", &self.config.data_root)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let mut child = command.spawn().context("cannot spawn Sandbox cold worker")?;
        #[cfg(windows)]
        if !child
            .id()
            .is_some_and(crate::win_job::assign_pid_to_parent_job_self_only)
        {
            wait_or_stop_child(&mut child, false).await;
            return Err(anyhow::anyhow!("cannot protect the Sandbox cold worker process").into());
        }
        lease.mark_started();
        let stdin = child.stdin.take().context("cold worker stdin is unavailable")?;
        let stdout = child.stdout.take().context("cold worker stdout is unavailable")?;
        let mut stderr = child.stderr.take().context("cold worker stderr is unavailable")?;
        let stderr_forwarder = tokio::spawn(async move {
            let mut diagnostics = tokio::io::stderr();
            let _ = tokio::io::copy(&mut stderr, &mut diagnostics).await;
        });
        let wire = ColdWire::connect(
            stdin, stdout, Arc::clone(&self.admission),
            self.config.hard_response_bytes.saturating_mul(4).clamp(4 * 1024 * 1024, 32 * 1024 * 1024),
        );
        let handshake = async {
            exchange(&wire, "initialize", json!({
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "sandbox-native-parent", "version": "1" },
            })).await?;
            wire.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await?;
            let status = exchange(&wire, "sandbox/cold/status", json!({})).await?;
            if status["coldProtocol"] != 1 {
                bail!("incompatible cold worker protocol");
            }
            Ok(())
        }.await;
        if let Err(error) = handshake {
            wire.close_stdin();
            if wait_or_stop_child(&mut child, true).await {
                wire.release_exited_leases();
            }
            stderr_forwarder.abort();
            return Err(error.into());
        }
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
        let mut slot = self.worker.lock().await;
        let worker = slot.as_mut()?;
        if !Arc::ptr_eq(&worker.wire, wire) {
            return None;
        }
        if wire.is_closed() || matches!(worker.child.try_wait(), Ok(Some(_))) {
            return (!self.stop_worker(&mut slot, false).await).then_some(Duration::from_secs(5));
        }
        if !wire.ready_to_check_idle() {
            return Some(Duration::from_secs(5));
        }
        if worker.idle_since.elapsed() < self.idle_after {
            return Some(self.idle_after.saturating_sub(worker.idle_since.elapsed()));
        }
        let status = exchange(wire, "sandbox/cold/status", json!({})).await.ok();
        if !status.is_some_and(|value| value["canRetire"] == true) || !wire.reconcile_idle_leases() {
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

async fn wait_or_stop_child(child: &mut Child, graceful: bool) -> bool {
    if matches!(child.try_wait(), Ok(Some(_)))
        || (graceful && matches!(timeout(SHUTDOWN_TIMEOUT, child.wait()).await, Ok(Ok(_))))
    {
        return true;
    }
    let kill = child.start_kill();
    let stopped = matches!(timeout(SHUTDOWN_TIMEOUT, child.wait()).await, Ok(Ok(_)));
    if !stopped {
        eprintln!("[sandbox cold worker] exit not confirmed: {kill:?}");
    }
    stopped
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

async fn exchange(wire: &ColdWire, method: &str, params: Value) -> Result<Value> {
    let (id, reply) = wire.reserve(None)?;
    let result = timeout(CONTROL_TIMEOUT, async {
        wire.send(request(id, method, params)).await?;
        let response = reply.await??;
        response.get("result").cloned().context("cold worker rejected control request")
    }).await;
    wire.forget(id);
    result.context("cold worker control request timed out")?
}

fn decode_tool_result(message: Value) -> Value {
    if let Some(result) = message.get("result") {
        return result.clone();
    }
    if matches!(message["error"]["code"].as_i64(), Some(-32601 | -32602)) {
        return failure("cold_worker_request_rejected", "工作进程拒绝了方法或参数，任务未启动。", false);
    }
    failure("cold_worker_result_unknown", "工作进程报告内部错误，请先查询原任务。", true)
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
