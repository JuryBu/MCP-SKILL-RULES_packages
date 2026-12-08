use crate::admission::{AdmissionController, AdmissionLease, LeaseRequest};
use anyhow::{bail, Context, Result};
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
        state.pending.insert(id, PendingCall { reply, progress });
        Ok((id, receiver))
    }

    pub(super) async fn send(&self, message: Value) -> Result<()> {
        let mut frame = serde_json::to_vec(&message)?;
        frame.push(b'\n');
        let (written, result) = oneshot::channel();
        let sender = self.outbound.lock().as_ref().cloned().context("冷工作进程连接已关闭")?;
        sender.send(OutgoingFrame { bytes: frame, written }).await.context("冷工作进程连接已关闭")?;
        drop(sender);
        result.await??;
        Ok(())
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

    pub(super) fn ready_to_check_idle(&self) -> bool {
        let state = self.state.lock();
        !state.closed && state.pending.is_empty() && state.acquiring.is_empty()
    }

    pub(super) fn release_exited_leases(&self) {
        self.finish();
        self.state.lock().held.clear();
    }

    pub(super) fn reconcile_idle_leases(&self) -> bool {
        let mut state = self.state.lock();
        if state.closed || !state.acquiring.is_empty() {
            return false;
        }
        state.held.retain(|_, entry| entry.accepted);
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
                                state.acquiring.insert(id, cancel_sender);
                                true
                            }
                        };
                        if reserved {
                            tokio::spawn(async move { wire.acquire(id, params, cancellation).await });
                        }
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
        let reservation_mb = params["reservationMB"]
            .as_u64().unwrap_or_else(|| self.admission.snapshot().limits.min_reservation_mb);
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
                        "queueWaitMs": started.elapsed().as_millis() as u64
                    });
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
        if self.send(json!({ "jsonrpc": "2.0", "id": id, "result": result })).await.is_err() {
            self.finish();
        }
    }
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
