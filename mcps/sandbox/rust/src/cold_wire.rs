use crate::admission::{
    AdmissionController, AdmissionLease, AdmissionMode, LeaseRequest, PressureLevel,
};
use anyhow::{bail, Result};
use parking_lot::Mutex as StateMutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot, watch, Notify};

type Reply = Result<Value>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    NotEnqueued,
    WriteFailed,
}

struct PendingCall {
    reply: oneshot::Sender<Reply>,
    progress: Option<(Value, mpsc::Sender<Value>)>,
}

struct OutgoingFrame {
    bytes: Vec<u8>,
    written: oneshot::Sender<std::io::Result<()>>,
}

struct HeldLease {
    lease: AdmissionLease,
    accepted: bool,
}

#[derive(Default)]
struct WireState {
    closed: bool,
    activity_seq: u64,
    acquire_seq: u64,
    pending: HashMap<u64, PendingCall>,
    acquiring: HashMap<u64, watch::Sender<bool>>,
    held: HashMap<u64, HeldLease>,
}

pub(super) struct ColdWire {
    outbound: StateMutex<Option<mpsc::Sender<OutgoingFrame>>>,
    state: StateMutex<WireState>,
    disconnected: Notify,
    next_id: AtomicU64,
    admission: Arc<AdmissionController>,
}

impl ColdWire {
    pub(super) fn connect(
        mut stdin: ChildStdin,
        stdout: ChildStdout,
        admission: Arc<AdmissionController>,
        max_frame_bytes: usize,
    ) -> Arc<Self> {
        let (outbound, mut writes) = mpsc::channel::<OutgoingFrame>(32);
        let wire = Arc::new(Self {
            outbound: StateMutex::new(Some(outbound)),
            state: StateMutex::new(WireState::default()),
            disconnected: Notify::new(),
            next_id: AtomicU64::new(1),
            admission,
        });
        let writer = Arc::downgrade(&wire);
        tokio::spawn(async move {
            while let Some(frame) = writes.recv().await {
                let result = stdin.write_all(&frame.bytes).await;
                let failed = result.is_err();
                let _ = frame.written.send(result);
                if failed {
                    if let Some(wire) = writer.upgrade() {
                        wire.finish();
                        wire.close_stdin();
                    }
                    break;
                }
            }
            let _ = stdin.shutdown().await;
        });
        let reader = Arc::clone(&wire);
        tokio::spawn(async move {
            let mut input = BufReader::new(stdout);
            let mut line = Vec::new();
            loop {
                line.clear();
                let frame = (&mut input)
                    .take(max_frame_bytes as u64 + 1)
                    .read_until(b'\n', &mut line)
                    .await;
                match frame {
                    Ok(0) => break,
                    Ok(size) if size <= max_frame_bytes && line.ends_with(b"\n") => {}
                    _ => break,
                }
                let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                if message["jsonrpc"] != "2.0" || !message.is_object() {
                    break;
                }
                reader.receive(message);
            }
            reader.finish();
            reader.close_stdin();
        });
        wire
    }

    pub(super) fn reserve(
        &self,
        progress: Option<(Value, mpsc::Sender<Value>)>,
    ) -> Result<(u64, oneshot::Receiver<Reply>)> {
        let mut state = self.state.lock();
        if state.closed {
            bail!("冷工作进程连接已关闭");
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply, receiver) = oneshot::channel();
        state.activity_seq = state.activity_seq.wrapping_add(1);
        state.pending.insert(id, PendingCall { reply, progress });
        Ok((id, receiver))
    }

    pub(super) async fn send(&self, message: Value) -> Result<()> {
        match self.send_classified(message).await {
            SendOutcome::Sent => Ok(()),
            SendOutcome::NotEnqueued | SendOutcome::WriteFailed => {
                bail!("冷工作进程连接已关闭")
            }
        }
    }

    async fn send_classified(&self, message: Value) -> SendOutcome {
        let Ok(mut frame) = serde_json::to_vec(&message) else {
            return SendOutcome::NotEnqueued;
        };
        frame.push(b'\n');
        let (written, result) = oneshot::channel();
        let Some(sender) = self.outbound.lock().as_ref().cloned() else {
            return SendOutcome::NotEnqueued;
        };
        if sender
            .send(OutgoingFrame { bytes: frame, written })
            .await
            .is_err()
        {
            return SendOutcome::NotEnqueued;
        }
        drop(sender);
        match result.await {
            Ok(Ok(())) => SendOutcome::Sent,
            Ok(Err(_)) | Err(_) => SendOutcome::WriteFailed,
        }
    }

    pub(super) fn forget(&self, id: u64) {
        self.state.lock().pending.remove(&id);
    }

    pub(super) fn is_closed(&self) -> bool {
        self.state.lock().closed
    }

    pub(super) async fn wait_closed(&self) {
        if !self.is_closed() {
            self.disconnected.notified().await;
        }
    }

    pub(super) fn status(&self) -> (bool, usize, usize) {
        let state = self.state.lock();
        (!state.closed, state.pending.len(), state.held.len())
    }

    pub(super) fn idle_check_token(&self) -> Option<(u64, u64)> {
        let state = self.state.lock();
        (!state.closed && state.pending.is_empty() && state.acquiring.is_empty())
            .then_some((state.activity_seq, state.acquire_seq))
    }

    pub(super) fn cancel_acquiring(&self) {
        let mut state = self.state.lock();
        for (_, cancellation) in state.acquiring.drain() {
            cancellation.send_replace(true);
        }
    }

    pub(super) fn release_exited_leases(&self) {
        self.finish();
        self.state.lock().held.clear();
    }

    pub(super) fn reconcile_idle_leases(
        &self,
        expected_token: (u64, u64),
        released_lease_ids: &[u64],
    ) -> bool {
        let mut state = self.state.lock();
        if state.closed
            || !state.pending.is_empty()
            || !state.acquiring.is_empty()
            || (state.activity_seq, state.acquire_seq) != expected_token
        {
            return false;
        }
        // 严格仅按合法空闲 status 回执中明确列出的 releasedLeaseIds 精确移除；
        // 任何无凭据的 held 许可（含已 accepted 及刚签发在途未 accepted）均绝不凭空清除。
        for id in released_lease_ids {
            state.held.remove(id);
        }
        state.held.is_empty()
    }

    pub(super) fn close_stdin(&self) {
        self.outbound.lock().take();
    }

    fn finish(&self) {
        let mut state = self.state.lock();
        if state.closed {
            return;
        }
        state.closed = true;
        state.pending.clear();
        for (_, cancellation) in state.acquiring.drain() {
            cancellation.send_replace(true);
        }
        self.disconnected.notify_one();
    }

    fn receive(self: &Arc<Self>, message: Value) {
        if let Some(method) = message["method"].as_str() {
            let params = &message["params"];
            match method {
                "sandbox/cold/acquire" => {
                    if let Some(id) = message["id"].as_u64() {
                        let wire = Arc::clone(self);
                        let params = params.clone();
                        let (cancel_sender, cancellation) = watch::channel(false);
                        let reserved = {
                            let mut state = self.state.lock();
                            if state.closed || state.acquiring.contains_key(&id) || state.held.contains_key(&id) {
                                false
                            } else {
                                state.acquire_seq = state.acquire_seq.wrapping_add(1);
                                state.acquiring.insert(id, cancel_sender);
                                true
                            }
                        };
                        if reserved {
                            tokio::spawn(async move { wire.acquire(id, params, cancellation).await });
                        }
                    }
                }
                "sandbox/cold/pressure" => {
                    if let Some(id) = message.get("id").cloned() {
                        let keep_idle = can_keep_idle_service(&self.admission);
                        let wire = Arc::clone(self);
                        tokio::spawn(async move {
                            let _ = wire
                                .send(json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "keepIdle": keep_idle },
                                }))
                                .await;
                        });
                    }
                }
                "notifications/sandbox/cold/lease" => self.update_lease(params),
                "notifications/cancelled" => {
                    if let Some(id) = params["requestId"].as_u64() {
                        let mut state = self.state.lock();
                        if let Some(cancellation) = state.acquiring.get(&id) {
                            cancellation.send_replace(true);
                        }
                        if state.held.get(&id).is_some_and(|entry| !entry.accepted) {
                            state.held.remove(&id);
                        }
                    }
                }
                "notifications/progress" => {
                    if let Some(id) = params["progressToken"].as_u64() {
                        let progress = self.state.lock().pending.get(&id)
                            .and_then(|pending| pending.progress.clone());
                        if let Some((token, sender)) = progress {
                            let mut params = params.clone();
                            params["progressToken"] = token;
                            let _ = sender.try_send(params);
                        }
                    }
                }
                _ => {
                    if let Some(id) = message.get("id").cloned() {
                        let wire = Arc::clone(self);
                        tokio::spawn(async move {
                            let _ = wire.send(json!({
                                "jsonrpc": "2.0", "id": id,
                                "error": {"code": -32601, "message": "Unsupported cold worker request"},
                            })).await;
                        });
                    }
                }
            }
            return;
        }
        if let Some(id) = message["id"].as_u64() {
            if let Some(pending) = self.state.lock().pending.remove(&id) {
                let result = if message.get("result").is_some() || message.get("error").is_some() {
                    Ok(message)
                } else {
                    Err(anyhow::anyhow!("冷工作进程返回了不完整的响应"))
                };
                let _ = pending.reply.send(result);
            }
        }
    }

    fn update_lease(&self, params: &Value) {
        let Some(id) = params["leaseId"].as_str().and_then(|id| id.parse::<u64>().ok()) else {
            return;
        };
        let mut state = self.state.lock();
        if let Some(entry) = state.held.get_mut(&id) {
            match params["action"].as_str() {
                Some("accepted") => entry.accepted = true,
                Some("started") => {
                    entry.accepted = true;
                    entry.lease.mark_started();
                }
                Some("observe") => {
                    if let Some(memory_mb) = params["memoryMB"].as_f64() {
                        entry.lease.observe_memory_mb(memory_mb);
                    }
                }
                Some("release") => { state.held.remove(&id); }
                _ => {}
            }
        }
    }

    async fn acquire(&self, id: u64, params: Value, cancellation: watch::Receiver<bool>) {
        let started = Instant::now();
        let owner_id = crate::config::normalize_owner_id(params["ownerId"].as_str(), None);
        let max_res = i64::MAX as u64;
        let reservation_mb = params["reservationMB"]
            .as_u64()
            .filter(|v| *v > 0)
            .or_else(|| {
                params["reservationMB"]
                    .as_f64()
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map(|v| v.ceil().min(max_res as f64) as u64)
            })
            .map(|v| v.min(max_res))
            .unwrap_or_else(|| self.admission.snapshot().limits.min_reservation_mb);
        let admission_budget_ms = params["admissionBudgetMs"].as_u64().unwrap_or(10_000);
        let retry_attempt = params["retryAttempt"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32;
        let control = params["control"].as_bool().unwrap_or(false);
        let admission = self.admission.acquire_cancellable(LeaseRequest {
            owner_id, reservation_mb, admission_budget_ms, retry_attempt, control,
        }, cancellation).await;
        let result = {
            let mut state = self.state.lock();
            let cancelled = state.acquiring.remove(&id).is_none_or(|signal| *signal.borrow());
            if cancelled || state.closed {
                return;
            }
            match admission {
                Ok(lease) => {
                    let reply = json!({
                        "ok": true, "leaseId": id.to_string(), "reservedMB": lease.reserved_mb,
                        "acquiredAt": lease.acquired_at_ms, "control": lease.control,
                        "queueWaitMs": started.elapsed().as_millis() as u64,
                        "pressureProbe": true
                    });
                    state.acquire_seq = state.acquire_seq.wrapping_add(1);
                    state.held.insert(id, HeldLease { lease, accepted: false });
                    reply
                }
                Err(error) => json!({
                    "ok": false, "code": error.code, "message": error.message,
                    "queueWaitMs": error.queue_wait_ms, "retryAfterMs": error.retry_after_ms,
                    "admissionDecision": error.admission_decision,
                    "memoryPressure": admission_pressure(&self.admission)
                }),
            }
        };
        match self
            .send_classified(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            .await
        {
            SendOutcome::Sent => {}
            SendOutcome::NotEnqueued => {
                // 仅当 100% 确定回包未入队（0 字节写出、绝对未交付冷工）时早释该笔未 accepted 许可；
                // 不在 finish() 一概清未 accepted，避免误释已投递或部分写出的在途许可。
                {
                    let mut state = self.state.lock();
                    if state.held.get(&id).is_some_and(|entry| !entry.accepted) {
                        state.held.remove(&id);
                    }
                }
                self.finish();
            }
            SendOutcome::WriteFailed => {
                // 帧已入队给 writer（可能部分写或对端已收），绝不早释，留待子进程确认退出后由 release_exited_leases() 清理。
                self.finish();
            }
        }
    }
}

pub(super) fn can_keep_idle_service(admission: &AdmissionController) -> bool {
    let state = admission.snapshot();
    let Some(sample) = state.latest_sample else {
        return false;
    };
    let fresh = state
        .sample_age_ms
        .is_some_and(|age| age <= state.limits.pressure_sample_max_age_ms);
    let fixed_limit_exceeded = state.limits.admission_mode == AdmissionMode::Fixed
        && (state.active_reserved_mb >= state.limits.admission_limit_mb
            || state.active_reserved_mb >= state.limits.hard_limit_mb
            || state.observed_memory_mb >= state.limits.hard_limit_mb as f64);
    state.queued == 0
        && !state.recovery_pending
        && !state.recovery_failed
        && !sample.low_memory
        && fresh
        && state.pressure_level == PressureLevel::Green
        && !fixed_limit_exceeded
}

pub(super) fn admission_pressure(admission: &AdmissionController) -> Value {
    let state = admission.snapshot();
    json!({
        "activeReservedMB": state.active_reserved_mb,
        "observedMemoryMB": state.observed_memory_mb,
        "admissionLimitMB": state.limits.admission_limit_mb,
        "hardLimitMB": state.limits.hard_limit_mb,
        "systemHeadroomMB": state.limits.system_headroom_mb,
        "commitHeadroomMB": state.limits.commit_headroom_mb,
        "commitCriticalFloorMB": state.limits.commit_critical_floor_mb,
        "systemAvailableMemoryMB": state.latest_sample.as_ref().map(|sample| sample.physical_available_mb),
        "commitAvailableMemoryMB": state.latest_sample.as_ref().map(|sample| sample.commit_available_mb),
        "pressureLevel": state.pressure_level,
        "queued": state.queued,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admission::AdmissionLimits;
    use crate::win_job::{now_epoch_ms, SystemMemorySample};
    use std::time::Duration;

    fn test_admission(mode: AdmissionMode) -> Arc<AdmissionController> {
        let mut limits = AdmissionLimits::from_env();
        limits.admission_mode = mode;
        limits.min_reservation_mb = 64;
        limits.admission_limit_mb = 1536;
        limits.hard_limit_mb = 2048;
        limits.system_headroom_mb = 512;
        limits.commit_headroom_mb = 4096;
        limits.commit_critical_floor_mb = 1536;
        limits.yellow_physical_memory_mb = 1536;
        limits.pressure_sample_max_age_ms = 2000;
        let ctrl = AdmissionController::new(limits);
        ctrl.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        ctrl
    }

    fn test_wire_with_channel(
        admission: Arc<AdmissionController>,
        outbound: Option<mpsc::Sender<OutgoingFrame>>,
    ) -> Arc<ColdWire> {
        Arc::new(ColdWire {
            outbound: StateMutex::new(outbound),
            state: StateMutex::new(WireState::default()),
            disconnected: Notify::new(),
            next_id: AtomicU64::new(1),
            admission,
        })
    }

    #[tokio::test]
    async fn acquire_not_enqueued_releases_unaccepted_lease_while_write_failed_and_finish_preserve_held() {
        // B1: outbound 已关闭（确定未入队、0 字节写出）→ 立即释放该笔未 accepted 许可
        let admission = test_admission(AdmissionMode::Watermark);
        let wire = test_wire_with_channel(Arc::clone(&admission), None);
        let (tx, rx) = watch::channel(false);
        wire.state.lock().acquiring.insert(10, tx);
        wire.acquire(
            10,
            json!({ "ownerId": "u1", "reservationMB": 256, "admissionBudgetMs": 1000 }),
            rx,
        )
        .await;
        assert!(wire.is_closed());
        assert_eq!(wire.status().2, 0, "NotEnqueued must release unaccepted lease immediately");
        assert_eq!(admission.snapshot().active_leases, 0);

        // B2: 帧已入队但 writer 返回 WriteFailed（可能部分写/已投递）→ 绝不早释，直至 release_exited_leases()
        let admission2 = test_admission(AdmissionMode::Watermark);
        let (out_tx, mut out_rx) = mpsc::channel::<OutgoingFrame>(4);
        let wire2 = test_wire_with_channel(Arc::clone(&admission2), Some(out_tx));
        tokio::spawn(async move {
            if let Some(frame) = out_rx.recv().await {
                let _ = frame
                    .written
                    .send(Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "partial write")));
            }
        });
        let (tx2, rx2) = watch::channel(false);
        wire2.state.lock().acquiring.insert(11, tx2);
        wire2
            .acquire(
                11,
                json!({ "ownerId": "u1", "reservationMB": 256, "admissionBudgetMs": 1000 }),
                rx2,
            )
            .await;
        assert!(wire2.is_closed());
        assert_eq!(
            wire2.status().2,
            1,
            "WriteFailed must NOT prematurely release possibly delivered lease before process exit"
        );
        assert_eq!(admission2.snapshot().active_leases, 1);

        // finish() 重复调用也绝不清 state.held；仅确认子进程退出后的 release_exited_leases() 清零
        wire2.finish();
        assert_eq!(wire2.status().2, 1);
        assert_eq!(admission2.snapshot().active_leases, 1);
        wire2.release_exited_leases();
        assert_eq!(wire2.status().2, 0);
        assert_eq!(admission2.snapshot().active_leases, 0);
    }

    #[tokio::test]
    async fn acquire_waiting_in_queue_is_cancelled_on_disconnect_with_zero_leak() {
        // 空白 A：acquire 在排队中遭遇冷工断联（finish()）→ 立即取消唤醒且 0 泄漏
        let admission = test_admission(AdmissionMode::Watermark);
        admission.set_recovery_state(true, false);
        let (out_tx, _out_rx) = mpsc::channel::<OutgoingFrame>(4);
        let wire = test_wire_with_channel(Arc::clone(&admission), Some(out_tx));

        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u1", "reservationMB": 256, "admissionBudgetMs": 5000 }
        }));

        for _ in 0..40 {
            if admission.snapshot().queued == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(admission.snapshot().queued, 1);

        wire.finish();
        for _ in 0..40 {
            if admission.snapshot().queued == 0 && wire.state.lock().acquiring.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(admission.snapshot().queued, 0);
        assert_eq!(admission.snapshot().active_leases, 0);
        assert_eq!(wire.status().2, 0);
    }

    #[tokio::test]
    async fn notifications_cancelled_releases_unaccepted_only_and_preserves_accepted() {
        // 空白 C：取消通知与 acquire 竞态——未 accepted 释放，已 accepted 绝不误删
        let admission = test_admission(AdmissionMode::Watermark);
        let (out_tx, mut out_rx) = mpsc::channel::<OutgoingFrame>(8);
        let wire = test_wire_with_channel(Arc::clone(&admission), Some(out_tx));
        let (frames_tx, mut frames_rx) = mpsc::channel::<Value>(8);
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                let parsed: Value = serde_json::from_slice(&frame.bytes).unwrap();
                let _ = frame.written.send(Ok(()));
                let _ = frames_tx.send(parsed).await;
            }
        });

        // 1) 未 accepted 的 lease 31 收到 notifications/cancelled → 立刻移除并释放
        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 31,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u1", "reservationMB": 128, "admissionBudgetMs": 1000 }
        }));
        let reply31 = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
            .await
            .expect("reply31 timeout")
            .expect("reply31 frame");
        assert_eq!(reply31["result"]["ok"], json!(true));
        assert_eq!(reply31["result"]["pressureProbe"], json!(true));
        assert_eq!(wire.status().2, 1);

        wire.receive(json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 31 }
        }));
        assert_eq!(wire.status().2, 0);
        assert_eq!(admission.snapshot().active_leases, 0);

        // 2) 已 accepted 的 lease 32 收到 notifications/cancelled → 绝不误删，直至 release
        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 32,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u1", "reservationMB": 128, "admissionBudgetMs": 1000 }
        }));
        let _reply32 = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
            .await
            .unwrap()
            .unwrap();
        wire.receive(json!({
            "jsonrpc": "2.0",
            "method": "notifications/sandbox/cold/lease",
            "params": { "leaseId": "32", "action": "accepted" }
        }));
        wire.receive(json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 32 }
        }));
        assert_eq!(wire.status().2, 1, "accepted lease must not be dropped by late cancel");
        assert_eq!(admission.snapshot().active_leases, 1);

        wire.receive(json!({
            "jsonrpc": "2.0",
            "method": "notifications/sandbox/cold/lease",
            "params": { "leaseId": "32", "action": "release" }
        }));
        assert_eq!(wire.status().2, 0);
        assert_eq!(admission.snapshot().active_leases, 0);
    }

    #[tokio::test]
    async fn pressure_probe_returns_keep_idle_only_on_fresh_green_unblocked_state() {
        // 契约 ①：sandbox/cold/pressure 不占业务许可，仅可信绿灯无排队无硬限返回 keepIdle: true
        let admission = test_admission(AdmissionMode::Watermark);
        let (out_tx, mut out_rx) = mpsc::channel::<OutgoingFrame>(8);
        let wire = test_wire_with_channel(Arc::clone(&admission), Some(out_tx));
        let (frames_tx, mut frames_rx) = mpsc::channel::<Value>(8);
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                let parsed: Value = serde_json::from_slice(&frame.bytes).unwrap();
                let _ = frame.written.send(Ok(()));
                let _ = frames_tx.send(parsed).await;
            }
        });

        // 绿灯可信 → true（严格按 Node 实际线格式：不带 params 字段）
        wire.receive(json!({ "jsonrpc": "2.0", "id": 101, "method": "sandbox/cold/pressure" }));
        let r1 = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv()).await.unwrap().unwrap();
        assert_eq!(r1["id"], json!(101));
        assert_eq!(r1["result"]["keepIdle"], json!(true));
        assert_eq!(admission.snapshot().active_leases, 0);

        // Windows 低内存信号 → false
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: false,
            low_memory: true,
            observed_at_ms: now_epoch_ms(),
        });
        assert!(!can_keep_idle_service(&admission));
        wire.receive(json!({ "jsonrpc": "2.0", "id": 102, "method": "sandbox/cold/pressure" }));
        let r2 = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv()).await.unwrap().unwrap();
        assert_eq!(r2["id"], json!(102));
        assert_eq!(r2["result"]["keepIdle"], json!(false));

        // 黄色物理水位 → false
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 1200,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: false,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        assert!(!can_keep_idle_service(&admission));

        // 采样过期 → false
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms().saturating_sub(10_000),
        });
        assert!(!can_keep_idle_service(&admission));

        // 恢复绿灯但有 recovery_pending / queued → false
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 4096,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: true,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        assert!(can_keep_idle_service(&admission));
        admission.set_recovery_state(true, false);
        assert!(!can_keep_idle_service(&admission));

        // Fixed 模式触及 admission_limit_mb (1536MB) 或 hard_limit_mb (2048MB) → 均返回 false（与 AdmissionController 阻断线一致）
        let fixed = test_admission(AdmissionMode::Fixed);
        assert!(can_keep_idle_service(&fixed));
        let mid = fixed.adopt_lease(1536, false);
        assert!(!can_keep_idle_service(&fixed));
        drop(mid);
        assert!(can_keep_idle_service(&fixed));
        let _big = fixed.adopt_lease(2048, false);
        assert!(!can_keep_idle_service(&fixed));
    }

    #[test]
    fn reconcile_idle_leases_removes_only_proven_released_ids_and_guards_acquire_seq() {
        let admission = test_admission(AdmissionMode::Watermark);
        let wire = test_wire_with_channel(Arc::clone(&admission), None);
        let l1 = admission.adopt_lease(128, false);
        let l2 = admission.adopt_lease(128, false);
        let l3 = admission.adopt_lease(128, false);
        {
            let mut st = wire.state.lock();
            st.activity_seq = 2;
            st.acquire_seq = 5;
            st.held.insert(1, HeldLease { lease: l1, accepted: true });
            st.held.insert(2, HeldLease { lease: l2, accepted: true });
            st.held.insert(3, HeldLease { lease: l3, accepted: false });
        }

        // 若 activity_seq 或 acquire_seq 不匹配（status 在途期间发生了并发 call 或新 acquire），绝不按陈旧 status 移除任何许可
        assert!(!wire.reconcile_idle_leases((2, 4), &[1, 2, 3]));
        assert!(!wire.reconcile_idle_leases((1, 5), &[1, 2, 3]));
        assert_eq!(wire.status().2, 3);
        assert_eq!(admission.snapshot().active_leases, 3);

        // 仅凭据移除 ID=1；无凭据的已 accepted ID=2 与在途未 accepted ID=3 均绝不可移除，返回 false 阻断退休
        assert!(!wire.reconcile_idle_leases((2, 5), &[1]));
        assert_eq!(wire.status().2, 2);
        assert!(wire.state.lock().held.contains_key(&2));
        assert!(wire.state.lock().held.contains_key(&3));
        assert_eq!(admission.snapshot().active_leases, 2);

        // 再提供 ID=2、ID=3 明确凭据后清空并允许退休
        assert!(wire.reconcile_idle_leases((2, 5), &[2, 3]));
        assert_eq!(wire.status().2, 0);
        assert_eq!(admission.snapshot().active_leases, 0);
    }

    #[tokio::test]
    async fn acquire_denied_serializes_uppercase_mb_and_rounds_float_reservation_up() {
        // 1) 黄灯下 256MB（>192MB）拒绝包：admissionDecision 5 个 MB 字段必须严格为大写 MB，与 Node Zod/diagnostics 100% 对齐
        let admission = test_admission(AdmissionMode::Watermark);
        admission.update_system_sample(SystemMemorySample {
            physical_total_mb: 16384,
            physical_available_mb: 1200,
            commit_limit_mb: 32768,
            commit_available_mb: 8192,
            high_memory: false,
            low_memory: false,
            observed_at_ms: now_epoch_ms(),
        });
        let (out_tx, mut out_rx) = mpsc::channel::<OutgoingFrame>(8);
        let wire = test_wire_with_channel(Arc::clone(&admission), Some(out_tx));
        let (frames_tx, mut frames_rx) = mpsc::channel::<Value>(8);
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                let parsed: Value = serde_json::from_slice(&frame.bytes).unwrap();
                let _ = frame.written.send(Ok(()));
                let _ = frames_tx.send(parsed).await;
            }
        });

        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 201,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u-deny", "reservationMB": 256, "admissionBudgetMs": 60 }
        }));
        let denied = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
            .await
            .expect("denied reply timeout")
            .expect("denied reply frame");
        let res = &denied["result"];
        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["code"], json!("admission_timeout"));
        let dec = res["admissionDecision"].as_object().expect("admissionDecision object");
        for upper in [
            "startupReservedMB",
            "reservedMB",
            "protectedReservationMB",
            "projectedPhysicalAvailableMB",
            "projectedCommitAvailableMB",
        ] {
            assert!(dec.contains_key(upper), "missing uppercase MB key {upper} in {dec:?}");
        }
        for lower in [
            "startupReservedMb",
            "reservedMb",
            "protectedReservationMb",
            "projectedPhysicalAvailableMb",
            "projectedCommitAvailableMb",
        ] {
            assert!(!dec.contains_key(lower), "unexpected lowercase Mb key {lower} in {dec:?}");
        }
        assert_eq!(dec["reservedMB"], json!(256));

        // 2) 浮点 reservationMB=128.4 向上取整为 129（不退回 64）
        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 202,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u-float", "reservationMB": 128.4, "admissionBudgetMs": 500 }
        }));
        let granted = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
            .await
            .expect("float reply timeout")
            .expect("float reply frame");
        assert_eq!(granted["result"]["ok"], json!(true));
        assert_eq!(granted["result"]["reservedMB"], json!(129));

        // 3) 严审 A P2-2：reservationMB = 0 / 0.0 必须回退 min_reservation_mb (64)，不能按 0MB 记账
        for (req_id, zero_val) in [(203, json!(0)), (204, json!(0.0))] {
            wire.receive(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "sandbox/cold/acquire",
                "params": { "ownerId": "u-zero", "reservationMB": zero_val, "admissionBudgetMs": 500 }
            }));
            let reply = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
                .await
                .expect("zero reply timeout")
                .expect("zero reply frame");
            assert_eq!(reply["result"]["ok"], json!(true));
            assert_eq!(reply["result"]["reservedMB"], json!(64));
        }

        // 4) 严审 A P2-2：极大值 reservationMB = 1e20 绝不可经 as i64 回绕绕过水位检查，必须安全拒绝
        wire.receive(json!({
            "jsonrpc": "2.0",
            "id": 205,
            "method": "sandbox/cold/acquire",
            "params": { "ownerId": "u-huge", "reservationMB": 1e20, "admissionBudgetMs": 60 }
        }));
        let huge_denied = tokio::time::timeout(Duration::from_secs(2), frames_rx.recv())
            .await
            .expect("huge reply timeout")
            .expect("huge reply frame");
        assert_eq!(huge_denied["result"]["ok"], json!(false));
        assert_eq!(huge_denied["result"]["code"], json!("admission_timeout"));
        let blocked_by = huge_denied["result"]["admissionDecision"]["blockedBy"]
            .as_array()
            .expect("blockedBy array");
        assert!(
            blocked_by.iter().any(|v| v == "physical_memory_critical")
                && blocked_by.iter().any(|v| v == "commit_memory_critical"),
            "huge reservation must trip critical watermarks without wraparound: {blocked_by:?}"
        );
        wire.release_exited_leases();
    }
}
