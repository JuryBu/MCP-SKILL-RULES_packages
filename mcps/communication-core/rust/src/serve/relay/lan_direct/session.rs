use super::super::crypto::timing_safe_equal_hex;
use super::super::protocol::{
    decode_hybrid_frame_payload, decode_json_frame_payload, encode_hybrid_frame, encode_json_frame,
    lan_frame_type as frame, WireFrame, BUNDLE_UPLOAD_CHUNK_BYTES,
};
use super::cache::Upload;
use super::{
    aborted, closed, handshake, is_safe_lan_bundle_id, lan_error, lock, millis, now_ms,
    valid_sha256, Inner, LanBundlePush, LanBundleReceipt, RelayError, RelayResult, LAN_TRANSPORT,
    MIB,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use tokio::time::{self, Instant};
use tokio_rustls::TlsStream;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type ReadSocket = ReadHalf<TlsStream<TcpStream>>;
type WriteSocket = WriteHalf<TlsStream<TcpStream>>;
type PendingReplies = HashMap<String, oneshot::Sender<(u8, Value)>>;
const MAX_INBOUND_UPLOADS: usize = 4;
const MAX_MISSED_PONGS: u64 = 2;
const MAX_PENDING_CONTROLS: usize = 32;

pub(super) struct Session {
    remote_machine: String,
    address: SocketAddr,
    pub(super) outbound: bool,
    writer: AsyncMutex<Option<WriteSocket>>,
    control_out: mpsc::Sender<Vec<u8>>,
    pending_controls: AtomicUsize,
    outbound_gate: AsyncMutex<()>,
    pending: Mutex<PendingReplies>,
    stop: CancellationToken,
    retired: AtomicBool,
    connected_at_ms: i64,
    inbound_count: AtomicUsize,
    outbound_count: AtomicUsize,
    last_rtt_ms: AtomicU64,
}

impl Session {
    pub(super) fn new(
        remote_machine: String,
        address: SocketAddr,
        outbound: bool,
        stop: CancellationToken,
        writer: WriteSocket,
    ) -> (Self, mpsc::Receiver<Vec<u8>>) {
        let (control_out, controls) = mpsc::channel(MAX_PENDING_CONTROLS);
        (
            Self {
                remote_machine,
                address,
                outbound,
                writer: AsyncMutex::new(Some(writer)),
                control_out,
                pending_controls: AtomicUsize::new(0),
                outbound_gate: AsyncMutex::new(()),
                pending: Mutex::new(HashMap::new()),
                stop,
                retired: AtomicBool::new(false),
                connected_at_ms: now_ms(),
                inbound_count: AtomicUsize::new(0),
                outbound_count: AtomicUsize::new(0),
                last_rtt_ms: AtomicU64::new(u64::MAX),
            },
            controls,
        )
    }

    pub(super) fn is_closed(&self) -> bool {
        self.stop.is_cancelled()
    }

    pub(super) fn cancel(&self) {
        self.stop.cancel();
    }

    pub(super) async fn cancelled(&self) {
        self.stop.cancelled().await;
    }

    pub(super) fn is_idle(&self) -> bool {
        self.outbound_count.load(Ordering::Relaxed) == 0
            && self.inbound_count.load(Ordering::Relaxed) == 0
    }

    pub(super) fn retire(&self) {
        self.retired.store(true, Ordering::Release);
        self.close_if_drained();
    }

    pub(super) fn is_retired(&self) -> bool {
        self.retired.load(Ordering::Acquire)
    }

    fn close_if_drained(&self) {
        if self.retired.load(Ordering::Acquire)
            && self.is_idle()
            && self.pending_controls.load(Ordering::Acquire) == 0
        {
            self.cancel();
        }
    }

    pub(super) fn diagnostics(&self) -> Value {
        let last_rtt = self.last_rtt_ms.load(Ordering::Relaxed);
        json!({
            "remote_machine": self.remote_machine,
            "direction": if self.outbound { "outbound" } else { "inbound" },
            "remote_addr": self.address.to_string(),
            "connected_at_ms": self.connected_at_ms,
            "last_rtt_ms": (last_rtt != u64::MAX).then_some(last_rtt),
            "active_outbound_pushes": self.outbound_count.load(Ordering::Relaxed),
            "active_inbound_uploads": self.inbound_count.load(Ordering::Relaxed),
        })
    }

    async fn write(&self, bytes: &[u8]) -> RelayResult<()> {
        let mut lock = tokio::select! {
            biased;
            _ = self.stop.cancelled() => return Err(closed()),
            lock = self.writer.lock() => lock,
        };
        let writer = lock.as_mut().ok_or_else(closed)?;
        let mut in_progress = InterruptedWrite(Some(self));
        let result = tokio::select! {
            biased;
            _ = self.stop.cancelled() => Err(closed()),
            result = async {
                writer.write_all(bytes).await?;
                writer.flush().await?;
                Ok(())
            } => result,
        };
        if result.is_ok() {
            in_progress.0.take();
        }
        result
    }

    async fn send_json(&self, kind: u8, value: &Value) -> RelayResult<()> {
        self.write(&encode_json_frame(kind, value)?).await
    }

    fn queue_control(&self, kind: u8, value: &Value) -> RelayResult<()> {
        let bytes = encode_json_frame(kind, value)?;
        self.pending_controls.fetch_add(1, Ordering::AcqRel);
        if self.control_out.try_send(bytes).is_err() {
            self.pending_controls.fetch_sub(1, Ordering::AcqRel);
            return Err(lan_error(
                "LAN_CONTROL_QUEUE_FULL",
                "LAN control writer is unavailable",
            ));
        }
        Ok(())
    }

    async fn run_control(&self, idle: Duration, mut controls: mpsc::Receiver<Vec<u8>>) {
        loop {
            let control = tokio::select! {
                biased;
                _ = self.stop.cancelled() => return,
                control = controls.recv() => control,
            };
            let Some(control) = control else { return };
            let sent = with_idle(idle, self.write(&control)).await;
            self.pending_controls.fetch_sub(1, Ordering::AcqRel);
            if sent.is_err() {
                self.cancel();
                return;
            }
            self.close_if_drained();
        }
    }

    async fn request(
        &self,
        kind: u8,
        request_id: &str,
        value: &Value,
        timeout: Duration,
    ) -> RelayResult<(u8, Value)> {
        let (reply, receiver) = oneshot::channel();
        lock(&self.pending).insert(request_id.to_owned(), reply);
        let _pending = PendingRequest {
            pending: &self.pending,
            id: request_id,
        };
        time::timeout(timeout, async {
            self.send_json(kind, value).await?;
            tokio::select! {
                biased;
                reply = receiver => reply.map_err(|_| closed()),
                _ = self.stop.cancelled() => Err(closed()),
            }
        })
        .await
        .map_err(|_| {
            lan_error(
                "LAN_REQUEST_TIMEOUT",
                "LAN peer did not acknowledge the request",
            )
        })?
    }

    pub(super) async fn push(
        &self,
        request: LanBundlePush<'_>,
        idle: Duration,
        cancellation: &CancellationToken,
    ) -> RelayResult<LanBundleReceipt> {
        let transfer_deadline =
            Duration::from_secs((30 + request.total_bytes.div_ceil(MIB)).min(300));
        let _gate = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(aborted().before_send()),
            _ = self.stop.cancelled() => return Err(closed().before_send()),
            result = time::timeout(transfer_deadline, self.outbound_gate.lock()) => {
                result.map_err(|_| lan_error("LAN_UPLOAD_TIMEOUT", "LAN upload waited too long to start").before_send())?
            }
        };
        let mut phase = TransferState::new(self);
        if self.retired.load(Ordering::Acquire) {
            return Err(closed().before_send());
        }
        let started = Instant::now();
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => Err(aborted()),
            result = time::timeout(
                transfer_deadline, self.upload(request, idle.min(transfer_deadline), &mut phase),
            ) => result.unwrap_or_else(|_| Err(lan_error("LAN_UPLOAD_TIMEOUT", "LAN bundle transfer timed out"))),
            _ = self.stop.cancelled() => Err(closed()),
        };
        match result {
            Ok((status, skipped_upload)) => Ok(LanBundleReceipt {
                bundle_id: request.bundle_id.to_owned(),
                bundle_sha256: request.bundle_sha256.to_ascii_lowercase(),
                total_bytes: request.total_bytes,
                transport: LAN_TRANSPORT,
                remote_addr: self.address.to_string(),
                status,
                skipped_upload,
                duration_ms: if skipped_upload {
                    0
                } else {
                    millis(started.elapsed()).max(1) as u64
                },
            }),
            Err(error) => {
                let uncertain = phase.phase == Phase::FinishInFlight;
                if phase.phase == Phase::Streaming && !self.is_closed() {
                    let cancelled = time::timeout(
                        idle.min(Duration::from_secs(2)),
                        self.send_json(
                            frame::BUNDLE_CANCEL,
                            &json!({ "bundle_id": request.bundle_id }),
                        ),
                    )
                    .await;
                    if matches!(cancelled, Ok(Ok(()))) {
                        phase.phase = Phase::Done;
                    }
                }
                Err(if uncertain {
                    error.unknown()
                } else {
                    error.before_send()
                })
            }
        }
    }

    async fn upload(
        &self,
        request: LanBundlePush<'_>,
        idle: Duration,
        phase: &mut TransferState<'_>,
    ) -> RelayResult<(&'static str, bool)> {
        let mut file = File::open(request.bundle_path).await?;
        let info = file.metadata().await?;
        if !info.is_file() || info.len() != request.total_bytes {
            return Err(lan_error(
                "LAN_SIZE_MISMATCH",
                "LAN source file does not match its declared length",
            ));
        }
        let sha256 = request.bundle_sha256.to_ascii_lowercase();
        let init_id = Uuid::new_v4().to_string();
        let init = json!({
            "req_id": init_id,
            "bundle_id": request.bundle_id,
            "bundle_sha256": sha256,
            "total_bytes": request.total_bytes,
            "ttl_sec": request.ttl_sec,
        });
        phase.phase = Phase::InitInFlight;
        let (kind, response) = self
            .request(
                frame::BUNDLE_INIT,
                &init_id,
                &init,
                idle.min(Duration::from_secs(10)),
            )
            .await?;
        check_response(kind, frame::BUNDLE_READY, &response, request.bundle_id)?;
        match string(&response, "status") {
            "ALREADY_EXISTS" => {
                phase.phase = Phase::Done;
                return Ok(("ALREADY_EXISTS", true));
            }
            "READY" => phase.phase = Phase::Streaming,
            "ERROR" => {
                phase.phase = Phase::Done;
                return Err(remote_rejection(&response));
            }
            _ => return Err(response_invalid()),
        }
        let mut buffer = vec![0; BUNDLE_UPLOAD_CHUNK_BYTES];
        let mut offset = 0;
        while offset < request.total_bytes {
            let wanted = (request.total_bytes - offset).min(buffer.len() as u64) as usize;
            let count =
                with_idle(idle, async { Ok(file.read(&mut buffer[..wanted]).await?) }).await?;
            if count == 0 {
                return Err(lan_error(
                    "LAN_READ_EOF",
                    "LAN bundle source ended before its declared length",
                ));
            }
            let chunk = encode_hybrid_frame(
                frame::BUNDLE_CHUNK,
                &json!({ "bundle_id": request.bundle_id, "offset": offset }),
                &buffer[..count],
            )?;
            with_idle(idle, self.write(&chunk)).await?;
            offset += count as u64;
        }
        let finish_id = Uuid::new_v4().to_string();
        let finish =
            json!({ "req_id": finish_id, "bundle_id": request.bundle_id, "bundle_sha256": sha256 });
        phase.phase = Phase::FinishInFlight;
        let (kind, response) = self
            .request(
                frame::BUNDLE_FINISH,
                &finish_id,
                &finish,
                idle.max(Duration::from_secs(30)),
            )
            .await?;
        check_response(kind, frame::BUNDLE_ACK, &response, request.bundle_id)?;
        let status = match string(&response, "status") {
            "STORED" => {
                if response.get("total_bytes").and_then(Value::as_u64) != Some(request.total_bytes)
                    || !timing_safe_equal_hex(string(&response, "bundle_sha256"), &sha256)
                {
                    return Err(response_invalid());
                }
                "STORED"
            }
            "ALREADY_EXISTS" => "ALREADY_EXISTS",
            "ERROR" => {
                phase.phase = Phase::Done;
                return Err(remote_rejection(&response));
            }
            _ => return Err(response_invalid()),
        };
        phase.phase = Phase::Done;
        Ok((status, false))
    }

    pub(super) async fn run(
        &self,
        inner: &Inner,
        reader: ReadSocket,
        controls: mpsc::Receiver<Vec<u8>>,
    ) {
        tokio::join!(
            self.run_reader(inner, reader),
            self.run_control(inner.options.idle_timeout, controls),
        );
    }

    async fn run_reader(&self, inner: &Inner, mut reader: ReadSocket) {
        let mut uploads = HashMap::new();
        let heartbeat = inner.options.heartbeat_interval;
        let tick = if heartbeat.is_zero() {
            Duration::from_secs(1)
        } else {
            heartbeat.clamp(Duration::from_millis(10), Duration::from_secs(1))
        };
        let mut ticks = time::interval_at(Instant::now() + tick, tick);
        ticks.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        let mut last_ping = Instant::now();
        let mut ping_seq = 0_u64;
        let mut missed_pongs = 0;
        'session: loop {
            let incoming = {
                let next = handshake::read_frame(&mut reader, true);
                tokio::pin!(next);
                loop {
                    tokio::select! {
                        biased;
                        _ = self.stop.cancelled() => break 'session,
                        _ = ticks.tick() => {
                            self.expire_uploads(inner, &mut uploads).await;
                            if !heartbeat.is_zero() && last_ping.elapsed() >= heartbeat {
                                if missed_pongs >= MAX_MISSED_PONGS {
                                    break 'session;
                                }
                                ping_seq = ping_seq.wrapping_add(1);
                                missed_pongs += 1;
                                last_ping = Instant::now();
                                let ping = json!({ "seq": ping_seq, "ts_ms": now_ms() });
                                if self.queue_control(frame::PING, &ping).is_err() {
                                    break 'session;
                                }
                            }
                        }
                        result = &mut next => break result,
                    }
                }
            };
            let Ok(incoming) = incoming else { break };
            missed_pongs = 0;
            if self.handle(inner, &mut uploads, incoming).await.is_err() {
                break;
            }
            self.inbound_count.store(uploads.len(), Ordering::Relaxed);
            self.close_if_drained();
        }
        self.cancel();
        self.writer.lock().await.take();
        lock(&self.pending).clear();
        for (_, upload) in uploads {
            inner.cache.abort(upload).await;
        }
        self.inbound_count.store(0, Ordering::Relaxed);
    }

    async fn expire_uploads(&self, inner: &Inner, uploads: &mut HashMap<String, Upload>) {
        let max_idle = inner.options.idle_timeout.max(Duration::from_secs(30));
        let expired: Vec<String> = uploads
            .iter()
            .filter(|(_, upload)| upload.last_progress.elapsed() >= max_idle)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            if let Some(upload) = uploads.remove(&id) {
                inner.cache.abort(upload).await;
            }
        }
        self.inbound_count.store(uploads.len(), Ordering::Relaxed);
        self.close_if_drained();
    }

    async fn handle(
        &self,
        inner: &Inner,
        uploads: &mut HashMap<String, Upload>,
        received: WireFrame,
    ) -> RelayResult<()> {
        let kind = received.frame_type;
        if kind == frame::BUNDLE_CHUNK {
            let (header, data) = decode_hybrid_frame_payload(&received.payload)?;
            let id = string(&header, "bundle_id");
            if let Some(upload) = uploads.get_mut(id) {
                if upload.failure.is_none() {
                    let result = match header.get("offset").and_then(Value::as_u64) {
                        Some(offset) if data.len() <= BUNDLE_UPLOAD_CHUNK_BYTES => {
                            upload.chunk(offset, data).await
                        }
                        _ => Err(lan_error(
                            "LAN_CHUNK_INVALID",
                            "Invalid LAN bundle chunk header or length",
                        )),
                    };
                    if let Err(error) = result {
                        upload.failure = Some(error);
                    }
                }
            }
            return Ok(());
        }
        if !matches!(
            kind,
            frame::PING
                | frame::PONG
                | frame::BUNDLE_READY
                | frame::BUNDLE_ACK
                | frame::ERROR
                | frame::BUNDLE_INIT
                | frame::BUNDLE_CANCEL
                | frame::BUNDLE_FINISH
        ) {
            return Err(lan_error(
                "LAN_FRAME_INVALID",
                "Unexpected LAN session frame",
            ));
        }
        let value = decode_json_frame_payload(&received.payload)?;
        match kind {
            frame::PING => {
                let pong = json!({ "seq": value.get("seq"), "ts_ms": value.get("ts_ms") });
                self.queue_control(frame::PONG, &pong)?;
            }
            frame::PONG => {
                if let Some(sent_at) = value.get("ts_ms").and_then(Value::as_i64) {
                    self.last_rtt_ms.store(
                        now_ms().saturating_sub(sent_at).max(0) as u64,
                        Ordering::Relaxed,
                    );
                }
            }
            frame::BUNDLE_READY | frame::BUNDLE_ACK | frame::ERROR => {
                let id = string(&value, "req_id");
                let receiver = lock(&self.pending).remove(id);
                if let Some(receiver) = receiver {
                    let _ = receiver.send((kind, value));
                }
            }
            frame::BUNDLE_INIT => {
                let mut reply = request_reply(&value, "READY");
                let id = string(&value, "bundle_id");
                let result = self.begin(inner, &value, uploads.len()).await;
                match result {
                    Ok(Some(upload)) => {
                        uploads.insert(id.to_owned(), upload);
                        self.inbound_count.store(uploads.len(), Ordering::Relaxed);
                    }
                    Ok(None) => reply["status"] = json!("ALREADY_EXISTS"),
                    Err(error) => set_error(&mut reply, &error),
                }
                self.queue_control(frame::BUNDLE_READY, &reply)?;
            }
            frame::BUNDLE_FINISH => {
                let mut reply = request_reply(&value, "STORED");
                let id = string(&value, "bundle_id");
                let result = match uploads.remove(id) {
                    Some(upload) => {
                        inner
                            .cache
                            .finish(upload, string(&value, "bundle_sha256"))
                            .await
                    }
                    None => Err(lan_error(
                        "LAN_UPLOAD_NOT_FOUND",
                        "No active LAN upload has this id",
                    )),
                };
                match result {
                    Ok(stored) => {
                        inner.stats.bundles_received.fetch_add(1, Ordering::Relaxed);
                        inner
                            .stats
                            .bytes_received
                            .fetch_add(stored.bytes, Ordering::Relaxed);
                        reply["bundle_sha256"] = json!(stored.sha256);
                        reply["total_bytes"] = json!(stored.bytes);
                    }
                    Err(error) => set_error(&mut reply, &error),
                }
                self.queue_control(frame::BUNDLE_ACK, &reply)?;
            }
            frame::BUNDLE_CANCEL => {
                if let Some(upload) = uploads.remove(string(&value, "bundle_id")) {
                    inner.cache.abort(upload).await;
                }
            }
            _ => unreachable!(),
        }
        Ok(())
    }

    async fn begin(
        &self,
        inner: &Inner,
        value: &Value,
        active_uploads: usize,
    ) -> RelayResult<Option<Upload>> {
        let id = string(value, "bundle_id");
        let hash = string(value, "bundle_sha256");
        let req_id = string(value, "req_id");
        let total_bytes = value
            .get("total_bytes")
            .and_then(Value::as_u64)
            .ok_or_else(|| lan_error("LAN_BUNDLE_INVALID", "Invalid declared byte count"))?;
        if !is_safe_lan_bundle_id(id)
            || !valid_sha256(hash)
            || req_id.is_empty()
            || req_id.len() > 128
        {
            return Err(lan_error(
                "LAN_BUNDLE_INVALID",
                "Invalid LAN bundle metadata",
            ));
        }
        if total_bytes > inner.options.max_bundle_bytes {
            return Err(lan_error(
                "LAN_BUNDLE_TOO_LARGE",
                "LAN bundle exceeds the configured limit",
            ));
        }
        if active_uploads >= MAX_INBOUND_UPLOADS {
            return Err(lan_error(
                "LAN_TOO_MANY_UPLOADS",
                "Too many concurrent LAN bundle uploads",
            ));
        }
        if self.retired.load(Ordering::Acquire) {
            return Err(closed());
        }
        let ttl = value.get("ttl_sec").and_then(Value::as_u64).unwrap_or(0);
        inner
            .cache
            .begin(&self.remote_machine, id, hash, total_bytes, ttl)
            .await
    }
}

struct InterruptedWrite<'session>(Option<&'session Session>);

impl Drop for InterruptedWrite<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.0 {
            session.cancel();
        }
    }
}

struct PendingRequest<'session> {
    pending: &'session Mutex<PendingReplies>,
    id: &'session str,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        lock(self.pending).remove(self.id);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    InitInFlight,
    Streaming,
    FinishInFlight,
    Done,
}

struct TransferState<'session> {
    session: &'session Session,
    phase: Phase,
}

impl<'session> TransferState<'session> {
    fn new(session: &'session Session) -> Self {
        session.outbound_count.fetch_add(1, Ordering::Relaxed);
        Self {
            session,
            phase: Phase::Idle,
        }
    }
}

impl Drop for TransferState<'_> {
    fn drop(&mut self) {
        if !matches!(self.phase, Phase::Idle | Phase::Done) {
            self.session.cancel();
        }
        self.session.outbound_count.fetch_sub(1, Ordering::Relaxed);
        self.session.close_if_drained();
    }
}

async fn with_idle<T>(
    idle: Duration,
    operation: impl Future<Output = RelayResult<T>>,
) -> RelayResult<T> {
    time::timeout(idle, operation)
        .await
        .map_err(|_| lan_error("LAN_UPLOAD_STALLED", "LAN operation made no progress"))?
}

fn string<'value>(value: &'value Value, key: &str) -> &'value str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn request_reply(request: &Value, status: &str) -> Value {
    let request_id = string(request, "req_id");
    let bundle_id = string(request, "bundle_id");
    json!({
        "req_id": if request_id.len() <= 128 { request_id } else { "" },
        "bundle_id": if is_safe_lan_bundle_id(bundle_id) { bundle_id } else { "" },
        "status": status,
    })
}

fn set_error(response: &mut Value, error: &RelayError) {
    response["status"] = json!("ERROR");
    response["error_code"] = json!(error.code);
    response["error_message"] = json!(error.message);
}

fn response_invalid() -> RelayError {
    lan_error(
        "LAN_RESPONSE_INVALID",
        "LAN peer returned an unexpected bundle response",
    )
}

fn check_response(kind: u8, expected: u8, response: &Value, bundle_id: &str) -> RelayResult<()> {
    if kind == frame::ERROR {
        return Err(remote_rejection(response));
    }
    if kind != expected || string(response, "bundle_id") != bundle_id {
        return Err(response_invalid());
    }
    Ok(())
}

fn remote_rejection(response: &Value) -> RelayError {
    let code = match string(response, "error_code") {
        code @ ("LAN_BUNDLE_INVALID"
        | "LAN_BUNDLE_TOO_LARGE"
        | "LAN_TOO_MANY_UPLOADS"
        | "LAN_CACHE_QUOTA_EXCEEDED"
        | "LAN_BUNDLE_ID_CONFLICT"
        | "LAN_UPLOAD_IN_PROGRESS"
        | "LAN_UPLOAD_NOT_FOUND"
        | "LAN_SIZE_MISMATCH"
        | "LAN_HASH_MISMATCH"
        | "LAN_OFFSET_MISMATCH"
        | "LAN_SIZE_OVERFLOW"
        | "LAN_CHUNK_INVALID"
        | "LAN_CONNECTION_CLOSED") => code,
        _ => "LAN_REMOTE_ERROR",
    };
    lan_error(code, "LAN peer rejected the bundle")
}
