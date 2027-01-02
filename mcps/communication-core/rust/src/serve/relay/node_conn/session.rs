use std::collections::HashMap;
use std::future::Future;
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex,
};

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::{sleep_until, Instant};
use tokio_util::sync::CancellationToken;

use super::super::protocol::{
    decode_hybrid_frame_payload, decode_json_frame_payload, encode_json_frame, frame_type,
    read_wire_frame, WireFrame, BUNDLE_CHUNK_BYTES,
};
use super::super::{RelayError, RelayResult};
use super::{now_ms, NodeMetrics};

const WRITE_QUEUE: usize = 8;
const EVENT_QUEUE: usize = 16;
const MAX_PENDING: usize = 32;
const QUEUED: u8 = 0;
const STARTED: u8 = 1;
const SKIPPED: u8 = 2;

#[derive(Eq, Hash, PartialEq)]
pub(super) enum Key {
    Request(String),
    Pong(u64),
}

#[derive(Default)]
struct WriteMark(AtomicU8);

impl WriteMark {
    fn start(&self) -> bool {
        self.0
            .compare_exchange(QUEUED, STARTED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    fn skip(&self) {
        let _ = self
            .0
            .compare_exchange(QUEUED, SKIPPED, Ordering::AcqRel, Ordering::Acquire);
    }

    fn started(&self) -> bool {
        self.0.load(Ordering::Acquire) == STARTED
    }

    fn classify(&self, error: RelayError) -> RelayError {
        self.skip();
        if self.started() {
            error.unknown()
        } else {
            error.before_send()
        }
    }
}

struct WriteGuard(Arc<WriteMark>);

impl Drop for WriteGuard {
    fn drop(&mut self) {
        self.0.skip();
    }
}

pub(super) struct Outbound {
    bytes: Vec<u8>,
    mark: Arc<WriteMark>,
    completion: Option<oneshot::Sender<RelayResult<()>>>,
    deadline: Instant,
    cancel: CancellationToken,
}

struct PendingReply {
    expected: u8,
    sender: mpsc::Sender<WireFrame>,
    mark: Arc<WriteMark>,
}

struct Events {
    sender: Option<broadcast::Sender<WireFrame>>,
    initial_receiver: Option<broadcast::Receiver<WireFrame>>,
}

pub(super) struct Shared {
    pub stopped: CancellationToken,
    pub metrics: Mutex<NodeMetrics>,
    pub uploads: Mutex<std::collections::HashSet<String>>,
    pending: Mutex<HashMap<Arc<Key>, PendingReply>>,
    events: Mutex<Events>,
}

impl Shared {
    fn new(metrics: NodeMetrics) -> Self {
        let (sender, initial_receiver) = broadcast::channel(EVENT_QUEUE);
        Self {
            stopped: CancellationToken::new(),
            metrics: Mutex::new(metrics),
            uploads: Mutex::new(Default::default()),
            pending: Mutex::new(HashMap::new()),
            events: Mutex::new(Events {
                sender: Some(sender),
                initial_receiver: Some(initial_receiver),
            }),
        }
    }

    pub fn stop(&self) {
        self.stopped.cancel();
        drop(self.events.lock().unwrap().sender.take());
        self.pending.lock().unwrap().clear();
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WireFrame> {
        let mut events = self.events.lock().unwrap();
        if let Some(receiver) = events.initial_receiver.take() {
            return receiver;
        }
        events
            .sender
            .as_ref()
            .map_or_else(|| broadcast::channel(1).1, broadcast::Sender::subscribe)
    }

    pub fn pending_count(&self) -> usize {
        self.pending.lock().unwrap().len()
    }

    async fn dispatch(&self, outbound: &mpsc::Sender<Outbound>, frame: WireFrame) -> bool {
        let key = match frame.frame_type {
            frame_type::BUNDLE_DOWNLOAD_RES => match decode_hybrid_frame_payload(&frame.payload) {
                Ok((header, data)) if data.len() <= BUNDLE_CHUNK_BYTES => request_key(&header),
                _ => return false,
            },
            frame_type::PONG => json_payload(&frame)
                .and_then(|body| body.get("seq").and_then(Value::as_u64))
                .map(Key::Pong),
            frame_type::ENVELOPE_ACK
            | frame_type::RANGE_SYNC_RES
            | frame_type::BUNDLE_COMPLETE
            | frame_type::ADMIN_RESULT
            | frame_type::ERROR_FRAME => {
                let Some(body) = json_payload(&frame) else {
                    return false;
                };
                if frame.frame_type == frame_type::ERROR_FRAME
                    && body.get("req_id").and_then(Value::as_str).is_none()
                    && body.get("code").and_then(Value::as_str) == Some("BUNDLE_CHUNK_ERROR")
                {
                    return false;
                }
                request_key(&body)
            }
            frame_type::PING => {
                let Some(body) = json_payload(&frame) else {
                    return false;
                };
                let Some(seq) = body.get("seq").and_then(Value::as_u64) else {
                    return false;
                };
                let state = self.metrics.lock().unwrap().state.clone();
                let pong = json!({
                    "seq": seq,
                    "client_ts_ms": body["client_ts_ms"],
                    "server_ts_ms": now_ms(),
                    "node_state": state,
                    "free_bytes": 0,
                });
                let Ok(bytes) = encode_json_frame(frame_type::PONG, &pong) else {
                    return false;
                };
                return outbound
                    .try_send(Outbound {
                        bytes,
                        mark: Arc::new(WriteMark::default()),
                        completion: None,
                        deadline: super::deadline(std::time::Duration::from_secs(4)),
                        cancel: self.stopped.clone(),
                    })
                    .is_ok();
            }
            frame_type::TOPOLOGY_UPDATE | frame_type::DRAIN_NOTICE => {
                let Some(body) = json_payload(&frame) else {
                    return false;
                };
                {
                    let mut metrics = self.metrics.lock().unwrap();
                    if let Some(epoch) = body.get("epoch").and_then(Value::as_u64) {
                        metrics.epoch = metrics.epoch.max(epoch);
                    }
                    if frame.frame_type == frame_type::TOPOLOGY_UPDATE {
                        metrics.manifest = body;
                    } else {
                        metrics.state = body
                            .get("node_state")
                            .and_then(Value::as_str)
                            .unwrap_or("DRAINING")
                            .to_owned();
                    }
                }
                self.publish(frame);
                return true;
            }
            frame_type::PEER_PRESENCE
            | frame_type::RELAY_ENVELOPE
            | frame_type::STATE_TRACK_UPDATE
            | frame_type::BUNDLE_CHUNK => {
                self.publish(frame);
                return true;
            }
            _ => return true,
        };
        if let Some(key) = key {
            let sender = {
                let mut pending = self.pending.lock().unwrap();
                pending
                    .get(&key)
                    .and_then(|entry| {
                        (entry.mark.started()
                            && (frame.frame_type == entry.expected
                                || frame.frame_type == frame_type::ERROR_FRAME))
                            .then_some(entry.sender.clone())
                    })
                    .map(|sender| {
                        if frame.frame_type != frame_type::BUNDLE_DOWNLOAD_RES {
                            pending.remove(&key);
                        }
                        sender
                    })
            };
            if let Some(sender) = sender {
                let frame = match sender.try_send(frame) {
                    Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => return true,
                    Err(mpsc::error::TrySendError::Full(frame)) => frame,
                };
                tokio::select! {
                    biased;
                    _ = self.stopped.cancelled() => return false,
                    _ = sender.send(frame) => {}
                }
            }
        }
        true
    }

    fn publish(&self, frame: WireFrame) {
        if let Some(events) = self.events.lock().unwrap().sender.as_ref() {
            let _ = events.send(frame);
        }
    }
}

#[derive(Clone)]
pub(super) struct Session {
    pub shared: Arc<Shared>,
    outbound: mpsc::Sender<Outbound>,
}

impl Session {
    pub fn new(metrics: NodeMetrics) -> (Self, mpsc::Receiver<Outbound>) {
        let (outbound, writes) = mpsc::channel(WRITE_QUEUE);
        (
            Self {
                shared: Arc::new(Shared::new(metrics)),
                outbound,
            },
            writes,
        )
    }

    pub async fn read_loop<Reader: AsyncRead + Unpin>(&self, mut reader: Reader) {
        loop {
            let frame = tokio::select! {
                biased;
                _ = self.shared.stopped.cancelled() => break,
                frame = read_wire_frame(&mut reader) => frame,
            };
            let Ok(frame) = frame else { break };
            if !self.shared.dispatch(&self.outbound, frame).await {
                break;
            }
        }
        self.shared.stop();
    }

    pub async fn write_loop<Writer: AsyncWrite + Unpin>(
        &self,
        mut writer: Writer,
        mut writes: mpsc::Receiver<Outbound>,
    ) {
        while let Some(outbound) = tokio::select! {
            biased;
            _ = self.shared.stopped.cancelled() => None,
            outbound = writes.recv() => outbound,
        } {
            if let Err(error) = self.check_open(outbound.deadline, &outbound.cancel) {
                outbound.mark.skip();
                if let Some(completion) = outbound.completion {
                    let _ = completion.send(Err(error));
                }
                continue;
            }
            if !outbound.mark.start() {
                continue;
            }
            let result = tokio::select! {
                biased;
                result = async {
                    writer
                        .write_all(&outbound.bytes)
                        .await
                        .map_err(|_| connection_closed())?;
                    writer.flush().await.map_err(|_| connection_closed())?;
                    Ok::<_, RelayError>(())
                } => result,
                _ = self.shared.stopped.cancelled() => Err(connection_closed()),
                _ = outbound.cancel.cancelled() => Err(cancelled()),
                _ = sleep_until(outbound.deadline) => Err(timed_out()),
            };
            let send_failed = result.is_err();
            if let Some(completion) = outbound.completion {
                let _ = completion.send(result);
            }
            if send_failed {
                break;
            }
        }
        self.shared.stop();
    }

    pub async fn request(
        &self,
        key: Key,
        expected: u8,
        deadline: Instant,
        cancel: &CancellationToken,
        encode: impl FnOnce() -> RelayResult<Vec<u8>>,
    ) -> RelayResult<Response> {
        let permit = self.reserve(deadline, cancel).await?;
        let bytes = encode().map_err(RelayError::before_send)?;
        let mark = Arc::new(WriteMark::default());
        let capacity = if expected == frame_type::BUNDLE_DOWNLOAD_RES {
            2
        } else {
            1
        };
        let (sender, receiver) = mpsc::channel(capacity);
        let key = Arc::new(key);
        {
            let mut pending = self.shared.pending.lock().unwrap();
            if pending.len() >= MAX_PENDING || pending.contains_key(key.as_ref()) {
                return Err(
                    RelayError::new("NODE_BUSY", "relay pending request limit").before_send()
                );
            }
            pending.insert(
                key.clone(),
                PendingReply {
                    expected,
                    sender,
                    mark: mark.clone(),
                },
            );
        }
        let response = Response {
            key,
            mark: WriteGuard(mark.clone()),
            shared: self.shared.clone(),
            receiver,
        };
        if let Err(error) = self.check_open(deadline, cancel) {
            return Err(error.before_send());
        }
        permit.send(Outbound {
            bytes,
            mark,
            completion: None,
            deadline,
            cancel: cancel.clone(),
        });
        Ok(response)
    }

    pub async fn write(
        &self,
        deadline: Instant,
        cancel: &CancellationToken,
        encode: impl FnOnce() -> RelayResult<Vec<u8>>,
    ) -> RelayResult<()> {
        let permit = self.reserve(deadline, cancel).await?;
        let bytes = encode().map_err(RelayError::before_send)?;
        self.check_open(deadline, cancel)
            .map_err(RelayError::before_send)?;
        let mark = WriteGuard(Arc::new(WriteMark::default()));
        let (completion, written) = oneshot::channel();
        permit.send(Outbound {
            bytes,
            mark: mark.0.clone(),
            completion: Some(completion),
            deadline,
            cancel: cancel.clone(),
        });
        let outcome = tokio::select! {
            biased;
            received = written => received.map_err(|_| connection_closed()).and_then(|result| result),
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.shared.stopped.cancelled() => Err(connection_closed()),
            _ = sleep_until(deadline) => Err(timed_out()),
        };
        outcome.map_err(|error| mark.0.classify(error))
    }

    async fn reserve(
        &self,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> RelayResult<mpsc::Permit<'_, Outbound>> {
        self.check_open(deadline, cancel)
            .map_err(RelayError::before_send)?;
        self.until(deadline, cancel, self.outbound.reserve())
            .await
            .and_then(|result| result.map_err(|_| connection_closed()))
            .map_err(RelayError::before_send)
    }

    pub fn check_open(&self, deadline: Instant, cancel: &CancellationToken) -> RelayResult<()> {
        if cancel.is_cancelled() {
            Err(cancelled())
        } else if self.shared.stopped.is_cancelled() {
            Err(connection_closed())
        } else if Instant::now() >= deadline {
            Err(timed_out())
        } else {
            Ok(())
        }
    }

    pub async fn until<T>(
        &self,
        deadline: Instant,
        cancel: &CancellationToken,
        operation: impl Future<Output = T>,
    ) -> RelayResult<T> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.shared.stopped.cancelled() => Err(connection_closed()),
            _ = sleep_until(deadline) => Err(timed_out()),
            result = operation => Ok(result),
        }
    }
}

pub(super) struct Response {
    key: Arc<Key>,
    mark: WriteGuard,
    shared: Arc<Shared>,
    receiver: mpsc::Receiver<WireFrame>,
}

impl Response {
    pub async fn frame(
        &mut self,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> RelayResult<WireFrame> {
        let frame = tokio::select! {
            biased;
            reply = self.receiver.recv() => reply.ok_or_else(connection_closed),
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.shared.stopped.cancelled() => Err(connection_closed()),
            _ = sleep_until(deadline) => Err(timed_out()),
        };
        let frame = frame.map_err(|error| self.mark.0.classify(error))?;
        if frame.frame_type == frame_type::ERROR_FRAME {
            let value = decode_json_frame_payload(&frame.payload).map_err(RelayError::unknown)?;
            return Err(remote_error(&value, "code").unknown());
        }
        Ok(frame)
    }

    pub async fn json(
        mut self,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> RelayResult<Value> {
        let frame = self.frame(deadline, cancel).await?;
        decode_json_frame_payload(&frame.payload).map_err(RelayError::unknown)
    }
}

impl Drop for Response {
    fn drop(&mut self) {
        self.mark.0.skip();
        self.shared.pending.lock().unwrap().remove(&self.key);
    }
}

fn json_payload(frame: &WireFrame) -> Option<Value> {
    decode_json_frame_payload(&frame.payload).ok()
}

fn request_key(value: &Value) -> Option<Key> {
    value
        .get("req_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 96)
        .map(|id| Key::Request(id.to_owned()))
}

pub(super) fn remote_error(value: &Value, field: &str) -> RelayError {
    let code = match value.get(field).and_then(Value::as_str).unwrap_or_default() {
        code @ ("ACCESS_PIN_REQUIRED"
        | "WILDCARD_FORBIDDEN"
        | "INVALID_ENVELOPE"
        | "NODE_DRAINING"
        | "TOMBSTONED"
        | "STORAGE_ERROR"
        | "BAD_FRAME"
        | "FORBIDDEN"
        | "BUNDLE_TOO_LARGE"
        | "BUNDLE_CONFLICT"
        | "BUNDLE_INIT_FAILED"
        | "BUNDLE_NOT_FOUND"
        | "BUNDLE_IO_ERROR"
        | "BUNDLE_HASH_MISMATCH"
        | "BUNDLE_SIZE_MISMATCH"
        | "BUNDLE_FINALIZE_FAILED"
        | "BUNDLE_RELEASE_ERROR"
        | "BUNDLE_ACCESS_DENIED"
        | "INVALID_OFFSET"
        | "RANGE_SYNC_ERROR"
        | "INVALID_RANGE_PHASE") => code,
        _ => "REMOTE_ERROR",
    };
    RelayError::new(code, "relay node rejected the operation")
}

pub(super) fn definitive_rejection(mut error: RelayError) -> RelayError {
    error.request_sent = Some(true);
    error
}

pub(super) fn connection_closed() -> RelayError {
    RelayError::new("CONNECTION_CLOSED", "relay connection closed")
}

pub(super) fn cancelled() -> RelayError {
    RelayError::new("ABORT_ERR", "relay operation cancelled")
}

fn timed_out() -> RelayError {
    RelayError::new("REQUEST_TIMEOUT", "relay operation reached its deadline")
}
