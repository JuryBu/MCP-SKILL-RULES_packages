mod bundles;
mod session;

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{self, AsyncRead, AsyncWriteExt};
use tokio::sync::{broadcast, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout, Instant};
use tokio_util::sync::CancellationToken;

use super::crypto::compute_auth_hmac;
use super::protocol::{
    decode_json_frame_payload, encode_json_frame, frame_type, read_wire_frame, WireFrame,
    PROTOCOL_VERSION, WIRE_PREFACE,
};
use super::tls::connect_pinned;
use super::{RelayError, RelayResult};
use session::{cancelled, definitive_rejection, remote_error, Key, Session};

pub use bundles::{BundleDownloadRequest, BundleDownloadResult, BundleUploadRequest};
pub(super) use bundles::transfer_timeout;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NodeEndpoint {
    pub node_id: String,
    pub host: String,
    pub port: u16,
    pub server_name: Option<String>,
    pub cert_sha256: String,
}

#[derive(Clone)]
pub struct NodeAuthConfig {
    pub cluster_secret: String,
    pub peer_id: String,
    pub machine_id: String,
    pub role: String,
    pub subscribed_entities: Vec<String>,
    pub access_tokens: BTreeMap<String, String>,
    pub known_epoch: u64,
    pub alpn_protocols: Vec<String>,
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub request_timeout: Duration,
    pub ping_interval: Duration,
    pub ping_timeout: Duration,
}

impl NodeAuthConfig {
    pub fn new(
        cluster_secret: impl Into<String>,
        peer_id: impl Into<String>,
        machine_id: impl Into<String>,
    ) -> Self {
        Self {
            cluster_secret: cluster_secret.into(),
            peer_id: peer_id.into(),
            machine_id: machine_id.into(),
            ..Self::default()
        }
    }
}

impl Default for NodeAuthConfig {
    fn default() -> Self {
        Self {
            cluster_secret: String::new(),
            peer_id: "M_local".to_owned(),
            machine_id: "local".to_owned(),
            role: "machine".to_owned(),
            subscribed_entities: Vec::new(),
            access_tokens: BTreeMap::new(),
            known_epoch: 0,
            alpn_protocols: Vec::new(),
            connect_timeout: Duration::from_secs(5),
            handshake_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(5),
            ping_interval: Duration::from_secs(25),
            ping_timeout: Duration::from_secs(4),
        }
    }
}

struct NodeMetrics {
    state: String,
    epoch: u64,
    manifest: Value,
    last_rtt_ms: Option<f64>,
    ewma_rtt_ms: Option<f64>,
    ewma_upload_bps: Option<f64>,
    free_bytes: Option<u64>,
    last_pong_at_ms: Option<i64>,
    connected_at_ms: i64,
}

impl NodeMetrics {
    fn update_rtt(&mut self, elapsed: Duration) {
        let sample = (elapsed.as_secs_f64() * 1000.0).max(0.1);
        self.last_rtt_ms = Some(sample);
        self.ewma_rtt_ms = Some(
            self.ewma_rtt_ms
                .map_or(sample, |prior| prior * 0.7 + sample * 0.3),
        );
    }
}

struct Connection {
    node_id: String,
    host: String,
    port: u16,
    cert_sha256: String,
    peer_id: String,
    request_timeout: Duration,
    ping_timeout: Duration,
    ping_seq: Arc<AtomicU64>,
    session: Session,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.session.shared.stop();
    }
}

#[derive(Clone)]
pub struct CloudNodeConnection {
    inner: Arc<Connection>,
}

impl CloudNodeConnection {
    pub async fn connect(
        endpoint: &NodeEndpoint,
        auth: &NodeAuthConfig,
        cancel: &CancellationToken,
    ) -> RelayResult<Self> {
        if endpoint.host.trim().is_empty()
            || endpoint.port == 0
            || auth.cluster_secret.is_empty()
            || auth.peer_id.trim().is_empty()
            || auth.role.trim().is_empty()
        {
            return Err(RelayError::new(
                "CONNECTION_CONFIG_INVALID",
                "relay endpoint and authentication configuration are incomplete",
            )
            .before_send());
        }

        let mut tls = handshake_phase(
            auth.connect_timeout,
            cancel,
            "CONNECT_TIMEOUT",
            connect_pinned(
                &endpoint.host,
                endpoint.port,
                endpoint.server_name.as_deref(),
                &endpoint.cert_sha256,
                &auth.alpn_protocols,
            ),
        )
        .await?;
        let hello = handshake_phase(auth.handshake_timeout, cancel, "HELLO_TIMEOUT", async {
            tls.write_all(WIRE_PREFACE).await?;
            tls.flush().await?;
            handshake_frame(&mut tls, frame_type::SERVER_HELLO).await
        })
        .await?;

        let challenge = hello
            .get("challenge")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let Some(challenge) = challenge
            .filter(|_| hello.get("protocol").and_then(Value::as_str) == Some(PROTOCOL_VERSION))
        else {
            return Err(
                RelayError::new("HANDSHAKE_INVALID_HELLO", "invalid relay server hello")
                    .before_send(),
            );
        };
        let timestamp_ms = now_ms();
        let hmac = compute_auth_hmac(
            &auth.cluster_secret,
            challenge,
            &auth.peer_id,
            &auth.machine_id,
            &auth.role,
            timestamp_ms,
        );
        let client_auth = json!({
            "protocol": PROTOCOL_VERSION,
            "peer_id": auth.peer_id,
            "machine_id": auth.machine_id,
            "role": auth.role,
            "timestamp_ms": timestamp_ms,
            "hmac": hmac,
            "subscribed_entities": auth.subscribed_entities,
            "access_tokens": auth.access_tokens,
            "known_epoch": auth.known_epoch,
        });
        let auth_ok = handshake_phase(auth.handshake_timeout, cancel, "AUTH_TIMEOUT", async {
            let encoded = encode_json_frame(frame_type::CLIENT_AUTH, &client_auth)?;
            tls.write_all(&encoded).await?;
            tls.flush().await?;
            handshake_frame(&mut tls, frame_type::AUTH_OK).await
        })
        .await?;
        if auth_ok.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(
                RelayError::new("AUTH_REJECTED", "relay authentication rejected").before_send(),
            );
        }

        let metadata_string = |field| {
            auth_ok
                .get(field)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    hello
                        .get(field)
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
        };
        let manifest = auth_ok.get("manifest").cloned().unwrap_or(Value::Null);
        let metrics = NodeMetrics {
            epoch: auth_ok
                .get("epoch")
                .and_then(Value::as_u64)
                .or_else(|| hello.get("epoch").and_then(Value::as_u64))
                .unwrap_or(0)
                .max(manifest.get("epoch").and_then(Value::as_u64).unwrap_or(0)),
            manifest,
            state: metadata_string("node_state").unwrap_or("ACTIVE").to_owned(),
            last_rtt_ms: None,
            ewma_rtt_ms: None,
            ewma_upload_bps: None,
            free_bytes: None,
            last_pong_at_ms: None,
            connected_at_ms: now_ms(),
        };
        let (session, writes) = Session::new(metrics);
        let (reader, writer) = io::split(tls);
        let read_session = session.clone();
        let write_session = session.clone();
        let mut tasks = vec![
            tokio::spawn(async move { read_session.read_loop(reader).await }),
            tokio::spawn(async move { write_session.write_loop(writer, writes).await }),
        ];
        let ping_seq = Arc::new(AtomicU64::new(0));
        if !auth.ping_interval.is_zero() {
            let ping_session = session.clone();
            let sequence = ping_seq.clone();
            let interval = auth.ping_interval;
            let ping_timeout = auth.ping_timeout;
            tasks.push(tokio::spawn(async move {
                heartbeat(ping_session, sequence, interval, ping_timeout).await;
            }));
        }
        Ok(Self {
            inner: Arc::new(Connection {
                node_id: metadata_string("node_id")
                    .unwrap_or(&endpoint.node_id)
                    .to_owned(),
                host: endpoint.host.clone(),
                port: endpoint.port,
                cert_sha256: endpoint.cert_sha256.to_ascii_lowercase(),
                peer_id: auth.peer_id.clone(),
                request_timeout: auth.request_timeout,
                ping_timeout: auth.ping_timeout,
                ping_seq,
                session,
                tasks: Mutex::new(tasks),
            }),
        })
    }

    pub fn node_id(&self) -> &str {
        &self.inner.node_id
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WireFrame> {
        self.inner.session.shared.subscribe()
    }

    pub fn is_authenticated(&self) -> bool {
        !self.inner.session.shared.stopped.is_cancelled()
    }

    pub fn manifest(&self) -> Value {
        self.inner
            .session
            .shared
            .metrics
            .lock()
            .unwrap()
            .manifest
            .clone()
    }

    pub fn diagnostics(&self) -> Value {
        let shared = &self.inner.session.shared;
        let pending_count = shared.pending_count();
        let metrics = shared.metrics.lock().unwrap();
        let connected = self.is_authenticated();
        json!({
            "node_id": self.inner.node_id,
            "host": self.inner.host,
            "port": self.inner.port,
            "state": metrics.state,
            "node_state": metrics.state,
            "epoch": metrics.epoch,
            "connected": connected,
            "authenticated": connected,
            "cert_sha256": self.inner.cert_sha256,
            "pending_request_count": pending_count,
            "connected_at_ms": metrics.connected_at_ms,
            "last_pong_at_ms": metrics.last_pong_at_ms,
            "last_rtt_ms": metrics.last_rtt_ms,
            "ewma_rtt_ms": metrics.ewma_rtt_ms,
            "ewma_upload_bps": metrics.ewma_upload_bps,
            "free_bytes": metrics.free_bytes,
        })
    }

    pub async fn send_envelope(
        &self,
        envelope: &Value,
        cancel: &CancellationToken,
    ) -> RelayResult<Value> {
        let started = Instant::now();
        let ack = self
            .request_json(
                "env",
                frame_type::RELAY_ENVELOPE,
                frame_type::ENVELOPE_ACK,
                envelope,
                deadline(self.inner.request_timeout),
                cancel,
            )
            .await?;
        let status = ack.get("status").and_then(Value::as_str);
        if envelope.get("dedupe_key").and_then(Value::as_str)
            != ack.get("dedupe_key").and_then(Value::as_str)
            || (status != Some("DUPLICATE")
                && envelope.get("msg_id").and_then(Value::as_str)
                    != ack.get("msg_id").and_then(Value::as_str))
            || ack
                .get("msg_id")
                .and_then(Value::as_str)
                .map_or(true, str::is_empty)
        {
            return Err(invalid_ack(
                "envelope acknowledgement identity did not match",
            ));
        }
        let mut metrics = self.inner.session.shared.metrics.lock().unwrap();
        metrics.update_rtt(started.elapsed());
        match status {
            Some("CLOUD_STORED" | "DUPLICATE") => Ok(ack),
            Some("REJECTED") => {
                let error = remote_error(&ack, "error_code");
                if error.code == "NODE_DRAINING" {
                    metrics.state = "DRAINING".to_owned();
                }
                Err(match error.code.as_str() {
                    "NODE_DRAINING" => error.before_send(),
                    "INVALID_ENVELOPE" | "ACCESS_PIN_REQUIRED" | "TOMBSTONED" => {
                        definitive_rejection(error)
                    }
                    _ => error.unknown(),
                })
            }
            _ => Err(invalid_ack("unexpected envelope acknowledgement status")),
        }
    }

    pub async fn send_state_update(
        &self,
        state: &Value,
        cancel: &CancellationToken,
    ) -> RelayResult<()> {
        self.inner
            .session
            .write(deadline(self.inner.request_timeout), cancel, || {
                encode_json_frame(frame_type::STATE_TRACK_UPDATE, state)
            })
            .await
    }

    pub async fn send_range_sync_req(
        &self,
        request: &Value,
        cancel: &CancellationToken,
    ) -> RelayResult<Value> {
        self.request_json(
            "rsync",
            frame_type::RANGE_SYNC_REQ,
            frame_type::RANGE_SYNC_RES,
            request,
            deadline(Duration::from_secs(15)),
            cancel,
        )
        .await
    }

    pub async fn ping(&self, cancel: &CancellationToken) -> RelayResult<Value> {
        ping_session(
            &self.inner.session,
            &self.inner.ping_seq,
            self.inner.ping_timeout,
            cancel,
        )
        .await
    }

    pub async fn close(&self) -> RelayResult<()> {
        self.inner.session.shared.stop();
        let mut tasks = self.inner.tasks.lock().await;
        while let Some(task) = tasks.last_mut() {
            let _ = task.await;
            tasks.pop();
        }
        Ok(())
    }

    async fn request_json(
        &self,
        prefix: &str,
        outgoing: u8,
        incoming: u8,
        value: &Value,
        until: Instant,
        cancel: &CancellationToken,
    ) -> RelayResult<Value> {
        if !value.is_object() {
            return Err(RelayError::new("BAD_FRAME", "expected relay JSON object").before_send());
        }
        let id = request_id(prefix);
        self.inner
            .session
            .request(Key::Request(id.clone()), incoming, until, cancel, || {
                let mut payload = value.clone();
                payload["req_id"] = Value::String(id);
                encode_json_frame(outgoing, &payload)
            })
            .await?
            .json(until, cancel)
            .await
    }
}

fn request_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

fn deadline(duration: Duration) -> Instant {
    Instant::now() + duration.min(Duration::from_secs(24 * 60 * 60))
}

fn invalid_ack(message: &str) -> RelayError {
    RelayError::new("INVALID_RESPONSE", message).unknown()
}

async fn handshake_phase<T>(
    limit: Duration,
    cancel: &CancellationToken,
    timeout_code: &str,
    operation: impl Future<Output = RelayResult<T>>,
) -> RelayResult<T> {
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(cancelled()),
        outcome = timeout(limit, operation) => outcome.unwrap_or_else(|_| {
            Err(RelayError::new(timeout_code, "relay handshake deadline exceeded"))
        }),
    };
    result.map_err(RelayError::before_send)
}

async fn handshake_frame(
    reader: &mut (impl AsyncRead + Unpin),
    expected: u8,
) -> RelayResult<Value> {
    let frame = read_wire_frame(reader).await?;
    if frame.frame_type == frame_type::ERROR_FRAME {
        let value = decode_json_frame_payload(&frame.payload)?;
        return Err(remote_error(&value, "code"));
    }
    if frame.frame_type != expected {
        return Err(RelayError::new(
            "HANDSHAKE_SEQUENCE",
            "unexpected relay handshake frame",
        ));
    }
    decode_json_frame_payload(&frame.payload)
}

async fn ping_session(
    session: &Session,
    sequence: &AtomicU64,
    ping_timeout: Duration,
    cancel: &CancellationToken,
) -> RelayResult<Value> {
    let seq = sequence.fetch_add(1, Ordering::Relaxed) + 1;
    let client_time = now_ms();
    let started = Instant::now();
    let until = deadline(ping_timeout);
    let pong = session
        .request(Key::Pong(seq), frame_type::PONG, until, cancel, || {
            encode_json_frame(
                frame_type::PING,
                &json!({"seq": seq, "client_ts_ms": client_time}),
            )
        })
        .await?
        .json(until, cancel)
        .await?;
    if pong.get("client_ts_ms").and_then(Value::as_i64) != Some(client_time) {
        return Err(invalid_ack("relay PONG did not echo the client timestamp"));
    }
    let mut metrics = session.shared.metrics.lock().unwrap();
    metrics.update_rtt(started.elapsed());
    metrics.last_pong_at_ms = Some(now_ms());
    if let Some(state) = pong.get("node_state").and_then(Value::as_str) {
        metrics.state = state.to_owned();
    }
    if let Some(free_bytes) = pong.get("free_bytes").and_then(Value::as_u64) {
        metrics.free_bytes = Some(free_bytes);
    }
    Ok(pong)
}

async fn heartbeat(
    session: Session,
    sequence: Arc<AtomicU64>,
    interval: Duration,
    ping_timeout: Duration,
) {
    let stopped = &session.shared.stopped;
    let mut failures = 0;
    loop {
        if ping_session(&session, &sequence, ping_timeout, stopped)
            .await
            .is_ok()
        {
            failures = 0;
        } else {
            failures += 1;
            if failures >= 2 {
                session.shared.stop();
                break;
            }
        }
        tokio::select! {
            biased;
            _ = stopped.cancelled() => break,
            _ = sleep(interval) => {}
        }
    }
}
