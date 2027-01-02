use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, Notify, RwLock};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{sleep, timeout, Instant};
use tokio_util::sync::CancellationToken;

use super::crypto::{decrypt_relay_payload, verify_cluster_manifest};
use super::node_conn::{
    BundleDownloadRequest, BundleDownloadResult, BundleUploadRequest, CloudNodeConnection,
    NodeAuthConfig, NodeEndpoint,
};
use super::protocol::{
    decode_json_frame_payload, delivery_stage, frame_type, should_advance_state_track, WireFrame,
};
use super::range_sync::{
    lock_ring, logical_entity, persist_inbound, persist_state, persist_state_row, read_state_row,
    record_machine_received, run_range_sync, state_reporter_base, text_field,
    PersistedRelayEnvelope, RangeSyncEvent, RangeSyncIo, RangeSyncOptions, RangeSyncReport,
};
use super::ring_store::SharedRelayRingStore;
use super::{RelayError, RelayFuture, RelayResult};

const ACTIVE: &str = "ACTIVE";
const MAX_PLAIN_BYTES: usize = 64 * 1024 * 1024;

pub struct CloudRelayPoolConfig {
    pub auth: NodeAuthConfig,
    pub initial_manifest: Option<Value>,
    pub endpoint_overrides: Vec<Value>,
    pub auto_range_sync: bool,
    pub connect_timeout: Duration,
    pub startup_wait: Duration,
    pub heartbeat_interval: Duration,
    pub heartbeat_timeout: Duration,
    pub reconnect_min: Duration,
    pub reconnect_max: Duration,
    pub primary_probe_min: Duration,
    pub primary_probe_max: Duration,
    pub retire_grace: Duration,
    /// Optional external cancellation token honored during `startup_wait` so caller shutdown
    /// deterministically closes the pool instead of dropping detached worker tasks.
    pub startup_cancel: Option<CancellationToken>,
}

impl CloudRelayPoolConfig {
    pub fn new(auth: NodeAuthConfig, initial_manifest: Option<Value>) -> Self {
        Self {
            auth,
            initial_manifest,
            endpoint_overrides: Vec::new(),
            auto_range_sync: true,
            connect_timeout: Duration::from_secs(5),
            startup_wait: Duration::from_secs(5),
            heartbeat_interval: Duration::from_secs(25),
            heartbeat_timeout: Duration::from_secs(4),
            reconnect_min: Duration::from_millis(500),
            reconnect_max: Duration::from_secs(30),
            primary_probe_min: Duration::from_secs(60),
            primary_probe_max: Duration::from_secs(300),
            retire_grace: Duration::ZERO,
            startup_cancel: None,
        }
    }
}

#[derive(Clone, Debug)]
pub enum CloudRelayPoolEvent {
    Envelope {
        node_id: String,
        message: PersistedRelayEnvelope,
    },
    State {
        node_id: String,
        state: Value,
    },
    PeerPresence {
        node_id: String,
        presence: Value,
    },
    Control {
        node_id: String,
        control: Value,
    },
    Topology {
        epoch: i64,
    },
    NodeConnected {
        node_id: String,
        port: u16,
    },
    NodeDisconnected {
        node_id: String,
    },
    EndpointPromoted {
        node_id: String,
        from_port: u16,
        to_port: u16,
    },
    RangeSync {
        node_id: String,
        report: RangeSyncReport,
    },
    Warning {
        node_id: Option<String>,
        code: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct CloudPublishReceipt {
    pub node_id: String,
    pub ack: Value,
}

pub trait PoolLink: RangeSyncIo {
    fn subscribe(&self) -> broadcast::Receiver<WireFrame>;
    fn is_authenticated(&self) -> bool;
    fn diagnostics(&self) -> Value;
    fn manifest(&self) -> Value {
        self.diagnostics()["manifest"].clone()
    }
    fn ping<'call>(&'call self, cancel: &'call CancellationToken) -> RelayFuture<'call, Value>;
    fn close(&self) -> RelayFuture<'_, ()>;
    fn native(&self) -> Option<&CloudNodeConnection> {
        None
    }
}

pub trait PoolConnector: Send + Sync {
    fn connect<'call>(
        &'call self,
        endpoint: &'call NodeEndpoint,
        auth: &'call NodeAuthConfig,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Arc<dyn PoolLink>>;
}

struct NativeConnector;

impl PoolConnector for NativeConnector {
    fn connect<'call>(
        &'call self,
        endpoint: &'call NodeEndpoint,
        auth: &'call NodeAuthConfig,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Arc<dyn PoolLink>> {
        Box::pin(async move {
            let link = CloudNodeConnection::connect(endpoint, auth, cancel).await?;
            Ok(Arc::new(link) as Arc<dyn PoolLink>)
        })
    }
}

impl RangeSyncIo for CloudNodeConnection {
    fn request<'call>(
        &'call self,
        request: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(self.send_range_sync_req(request, cancel))
    }

    fn envelope<'call>(
        &'call self,
        envelope: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value> {
        Box::pin(self.send_envelope(envelope, cancel))
    }

    fn state<'call>(
        &'call self,
        state: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, ()> {
        Box::pin(self.send_state_update(state, cancel))
    }
}

impl PoolLink for CloudNodeConnection {
    fn subscribe(&self) -> broadcast::Receiver<WireFrame> {
        CloudNodeConnection::subscribe(self)
    }

    fn is_authenticated(&self) -> bool {
        CloudNodeConnection::is_authenticated(self)
    }

    fn diagnostics(&self) -> Value {
        CloudNodeConnection::diagnostics(self)
    }

    fn manifest(&self) -> Value {
        CloudNodeConnection::manifest(self)
    }

    fn ping<'call>(&'call self, cancel: &'call CancellationToken) -> RelayFuture<'call, Value> {
        Box::pin(CloudNodeConnection::ping(self, cancel))
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(CloudNodeConnection::close(self))
    }

    fn native(&self) -> Option<&CloudNodeConnection> {
        Some(self)
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Endpoint {
    host: String,
    port: u16,
    server_name: Option<String>,
    high_bandwidth: bool,
    alpn_protocols: Option<Vec<String>>,
}

#[derive(Clone, PartialEq, Eq)]
struct NodeRoute {
    pin: String,
    endpoints: Vec<Endpoint>,
}

struct NodeSpec {
    route: NodeRoute,
    state: String,
    priority: i64,
}

struct LiveLink {
    connection: Arc<dyn PoolLink>,
    endpoint: Endpoint,
    index: usize,
    current: AtomicBool,
    draining: AtomicBool,
    in_flight: RwLock<()>,
    stats: Mutex<LinkStats>,
}

#[derive(Default)]
struct LinkStats {
    rtt_ms: Option<f64>,
    free_bytes: Option<u64>,
    ewma_upload_bps: Option<f64>,
    success_count: u64,
    failures: u32,
    last_failure: Option<Instant>,
    last_selected: Option<Instant>,
}

impl LiveLink {
    fn routable(&self) -> bool {
        self.current.load(Ordering::Acquire)
            && !self.draining.load(Ordering::Acquire)
            && self.connection.is_authenticated()
    }

    fn score(&self, priority: i64, bundle_bytes: Option<u64>) -> Option<f64> {
        let stats = self.stats.lock().ok()?;
        let now = Instant::now();
        if let Some(bytes) = bundle_bytes {
            if stats
                .free_bytes
                .is_some_and(|free| u128::from(free) * 5 < u128::from(bytes) * 6)
            {
                return None;
            }
            let bandwidth = if self.endpoint.high_bandwidth {
                60_000_000.0
            } else {
                0.0
            };
            let free = stats
                .free_bytes
                .map_or(0.0, |bytes| (bytes as f64 / 1_048_576.0).min(100_000.0));
            return Some(
                -bandwidth - stats.ewma_upload_bps.unwrap_or(1_000_000.0) - free * 100.0
                    + f64::from(stats.failures) * 35_000_000.0,
            );
        }
        let total = stats
            .success_count
            .saturating_add(u64::from(stats.failures));
        let rate = if total == 0 {
            0.0
        } else {
            f64::from(stats.failures) / total as f64
        };
        let recent = if stats
            .last_failure
            .is_some_and(|last| now - last < Duration::from_secs(30))
        {
            f64::from(stats.failures.min(6)) * 500.0
        } else {
            0.0
        };
        let probe = if stats.failures == 0
            && stats
                .last_selected
                .is_some_and(|last| now - last > Duration::from_secs(60))
        {
            5.0
        } else {
            0.0
        };
        Some(
            stats.rtt_ms.unwrap_or(50.0) + rate * 400.0 + recent
                - priority.clamp(0, 100) as f64 * 0.1
                - probe,
        )
    }

    fn selected(&self) {
        if let Ok(mut stats) = self.stats.lock() {
            stats.last_selected = Some(Instant::now());
        }
    }

    fn outcome(&self, success: bool) {
        if let Ok(mut stats) = self.stats.lock() {
            if success {
                stats.success_count = stats.success_count.saturating_add(1);
                stats.failures = stats.failures.saturating_sub(1);
            } else {
                stats.failures = stats.failures.saturating_add(1);
                stats.last_failure = Some(Instant::now());
            }
        }
    }

    fn note_error(&self, error: &RelayError) {
        if error.code == "NODE_DRAINING" {
            self.draining.store(true, Ordering::Release);
        }
    }

    fn note_pong(&self, pong: &Value, elapsed: Duration) {
        if let Ok(mut stats) = self.stats.lock() {
            let sample = elapsed.as_secs_f64() * 1000.0;
            stats.rtt_ms = Some(ewma(stats.rtt_ms, sample));
            stats.free_bytes = pong.get("free_bytes").and_then(Value::as_u64);
        }
        let state = text_field(pong, "node_state");
        if !state.is_empty() {
            self.draining.store(state != ACTIVE, Ordering::Release);
        }
    }

    fn note_upload(&self, bytes: u64, elapsed: Duration) {
        if bytes == 0 || elapsed.is_zero() {
            return;
        }
        if let Ok(mut stats) = self.stats.lock() {
            stats.ewma_upload_bps = Some(ewma(
                stats.ewma_upload_bps,
                bytes as f64 / elapsed.as_secs_f64(),
            ));
        }
    }
}

fn ewma(previous: Option<f64>, sample: f64) -> f64 {
    previous.map_or(sample, |last| last * 0.8 + sample * 0.2)
}

struct Connected {
    link: Arc<LiveLink>,
    receiver: broadcast::Receiver<WireFrame>,
    manifest: Option<Value>,
}

struct Worker {
    generation: u64,
    spec: NodeSpec,
    cancel: CancellationToken,
    work: JoinHandle<()>,
    link: Option<Arc<LiveLink>>,
}

#[derive(Default)]
struct Topology {
    manifest: Option<Value>,
    next_generation: u64,
    workers: BTreeMap<String, Worker>,
    retired: Vec<JoinHandle<()>>,
}

struct PoolInner {
    config: CloudRelayPoolConfig,
    ring: SharedRelayRingStore,
    connector: Arc<dyn PoolConnector>,
    events: broadcast::Sender<CloudRelayPoolEvent>,
    topology: Mutex<Topology>,
    changed: Notify,
    cancel: CancellationToken,
    close_gate: tokio::sync::Mutex<Vec<JoinHandle<()>>>,
}

struct PoolOwner {
    inner: Arc<PoolInner>,
    initial_events: Mutex<Option<broadcast::Receiver<CloudRelayPoolEvent>>>,
}

impl Drop for PoolOwner {
    fn drop(&mut self) {
        self.inner.cancel.cancel();
    }
}

#[derive(Clone)]
pub struct CloudRelayPool {
    owner: Arc<PoolOwner>,
}

impl CloudRelayPool {
    pub async fn start(
        config: CloudRelayPoolConfig,
        ring: SharedRelayRingStore,
    ) -> RelayResult<Self> {
        Self::start_with_connector(config, ring, Arc::new(NativeConnector)).await
    }

    pub async fn start_with_connector(
        mut config: CloudRelayPoolConfig,
        ring: SharedRelayRingStore,
        connector: Arc<dyn PoolConnector>,
    ) -> RelayResult<Self> {
        if config.auth.cluster_secret.is_empty()
            || config.auth.peer_id.is_empty()
            || config.connect_timeout.is_zero()
            || config.heartbeat_interval.is_zero()
            || config.heartbeat_timeout.is_zero()
            || config.reconnect_min.is_zero()
            || config.reconnect_min > config.reconnect_max
            || config.primary_probe_min > config.primary_probe_max
        {
            return Err(RelayError::new(
                "POOL_CONFIG_INVALID",
                "invalid cloud relay identity or timing policy",
            )
            .before_send());
        }
        let (events, receiver) = broadcast::channel(256);
        let initial = config.initial_manifest.take();
        if initial
            .as_ref()
            .is_some_and(|value| !verify_cluster_manifest(&config.auth.cluster_secret, value))
        {
            return Err(RelayError::new(
                "MANIFEST_SIGNATURE_INVALID",
                "invalid initial cloud relay manifest signature",
            )
            .before_send());
        }
        let persisted = lock_ring(&ring)?
            .load_manifest()?
            .filter(|value| verify_cluster_manifest(&config.auth.cluster_secret, value));
        let bootstrap = match (initial, persisted) {
            (Some(initial), Some(persisted))
                if initial["epoch"].as_i64() == persisted["epoch"].as_i64()
                    && !same_manifest_signature(&initial, &persisted) =>
            {
                return Err(RelayError::new(
                    "MANIFEST_EPOCH_CONFLICT",
                    "conflicting signed bootstrap manifest epoch",
                )
                .before_send());
            }
            (Some(initial), Some(persisted))
                if persisted["epoch"].as_i64() > initial["epoch"].as_i64() =>
            {
                Some(persisted)
            }
            (Some(initial), _) => Some(initial),
            (None, persisted) => persisted,
        };
        let startup_cancel = config.startup_cancel.clone();
        if startup_cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return Err(RelayError::new("ABORT_ERR", "cloud relay pool startup cancelled").before_send());
        }
        let inner = Arc::new(PoolInner {
            config,
            ring,
            connector,
            events,
            topology: Mutex::new(Topology::default()),
            changed: Notify::new(),
            cancel: CancellationToken::new(),
            close_gate: tokio::sync::Mutex::new(Vec::new()),
        });
        let pool = Self {
            owner: Arc::new(PoolOwner {
                inner,
                initial_events: Mutex::new(Some(receiver)),
            }),
        };
        let inner = pool.inner();
        if let Some(manifest) = bootstrap {
            inner
                .adopt_manifest(&manifest, None)
                .map_err(RelayError::before_send)?;
        }
        if !inner.config.startup_wait.is_zero() && !inner.topology()?.workers.is_empty() {
            let _ = timeout(inner.config.startup_wait, async {
                loop {
                    let changed = inner.changed.notified();
                    tokio::pin!(changed);
                    changed.as_mut().enable();
                    if !pool.authenticated_node_ids().is_empty()
                        || inner.cancel.is_cancelled()
                        || startup_cancel.as_ref().is_some_and(CancellationToken::is_cancelled)
                    {
                        break;
                    }
                    if let Some(ref cancel) = startup_cancel {
                        tokio::select! {
                            biased;
                            _ = cancel.cancelled() => break,
                            _ = changed => {}
                        }
                    } else {
                        changed.await;
                    }
                }
            })
            .await;
        }
        if startup_cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            let _ = timeout(Duration::from_secs(1), pool.close()).await;
            return Err(RelayError::new("ABORT_ERR", "cloud relay pool startup cancelled").before_send());
        }
        Ok(pool)
    }

    fn inner(&self) -> &Arc<PoolInner> {
        &self.owner.inner
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CloudRelayPoolEvent> {
        if let Ok(mut initial) = self.owner.initial_events.lock() {
            if let Some(receiver) = initial.take() {
                return receiver;
            }
        }
        self.inner().events.subscribe()
    }

    pub fn ring_store(&self) -> &SharedRelayRingStore {
        &self.inner().ring
    }

    pub fn apply_manifest(&self, manifest: &Value) -> RelayResult<bool> {
        self.inner().adopt_manifest(manifest, None)
    }

    pub fn authenticated_node_ids(&self) -> Vec<String> {
        self.inner().topology().map_or_else(
            |_| Vec::new(),
            |topology| {
                topology
                    .workers
                    .iter()
                    .filter(|(_, worker)| {
                        worker
                            .link
                            .as_ref()
                            .is_some_and(|link| link.connection.is_authenticated())
                    })
                    .map(|(node_id, _)| node_id.clone())
                    .collect()
            },
        )
    }

    pub fn healthy(&self) -> bool {
        !self.inner().ranked(None, None).is_empty()
    }

    pub fn status(&self) -> Value {
        let inner = self.inner();
        let Ok(topology) = inner.topology() else {
            return json!({"healthy": false, "closed": inner.cancel.is_cancelled(), "code": "POOL_LOCK"});
        };
        let nodes: Vec<_> = topology
            .workers
            .iter()
            .map(|(id, worker)| {
                let link = worker.link.as_deref();
                let auth = link.is_some_and(|link| link.connection.is_authenticated());
                let stats = link.and_then(|link| link.stats.lock().ok());
                json!({
                    "node_id": id, "node_state": worker.spec.state, "authenticated": auth,
                    "routable": worker.spec.state == ACTIVE && link.is_some_and(LiveLink::routable),
                    "port": link.map(|link| link.endpoint.port),
                    "on_fallback_endpoint": link.is_some_and(|link| link.index > 0),
                    "ewma_rtt_ms": stats.as_ref().and_then(|stats| stats.rtt_ms),
                    "free_bytes": stats.as_ref().and_then(|stats| stats.free_bytes),
                    "failures": stats.as_ref().map_or(0, |stats| stats.failures),
                })
            })
            .collect();
        json!({
            "healthy": !inner.cancel.is_cancelled() && nodes.iter().any(|node| node["routable"] == true),
            "closed": inner.cancel.is_cancelled(),
            "epoch": topology.manifest.as_ref().and_then(|manifest| manifest["epoch"].as_i64()),
            "nodes": nodes,
        })
    }

    pub async fn publish_envelope(
        &self,
        envelope: &Value,
        cancel: &CancellationToken,
    ) -> RelayResult<CloudPublishReceipt> {
        self.publish_envelope_via(envelope, None, cancel).await
    }

    pub async fn publish_envelope_via(
        &self,
        envelope: &Value,
        preferred_node: Option<&str>,
        cancel: &CancellationToken,
    ) -> RelayResult<CloudPublishReceipt> {
        let inner = self.inner();
        inner.ensure_running(cancel)?;
        let msg_id = text_field(envelope, "msg_id");
        let target = text_field(envelope, "target_entity");
        let dedupe = text_field(envelope, "dedupe_key");
        if msg_id.is_empty()
            || dedupe.is_empty()
            || target.is_empty()
            || text_field(envelope, "from_peer") != inner.config.auth.peer_id
            || envelope["backfill"] == true
            || envelope["drain_handoff"] == true
        {
            return Err(
                RelayError::new("ENVELOPE_INVALID", "invalid outbound relay envelope")
                    .before_send(),
            );
        }
        let control = text_field(envelope, "origin_kind") == "system_control";
        let payload = inner.decode(envelope).map_err(RelayError::before_send)?;
        if !control
            && lock_ring(&inner.ring)
                .and_then(|store| store.is_tombstoned(msg_id, target))
                .map_err(RelayError::before_send)?
        {
            return Err(
                RelayError::new("TOMBSTONED", "relay envelope is tombstoned").before_send(),
            );
        }
        let mut exhausted = no_routes();
        let mut attempted = BTreeSet::new();
        while let Some((node_id, link)) = inner.next_route(None, preferred_node, &attempted) {
            let _lease = inner.lease(&link, cancel).await?;
            if !inner.current_route(&node_id, &link, false) {
                continue;
            }
            attempted.insert(node_id.clone());
            link.selected();
            match link.connection.envelope(envelope, cancel).await {
                Ok(ack) => {
                    let status = text_field(&ack, "status");
                    let ack_id = text_field(&ack, "msg_id");
                    if !matches!(status, "CLOUD_STORED" | "DUPLICATE")
                        || ack_id.is_empty()
                        || text_field(&ack, "dedupe_key") != dedupe
                        || (status == "CLOUD_STORED" && ack_id != msg_id)
                    {
                        return Err(RelayError::new(
                            "ENVELOPE_ACK_INVALID",
                            "unrecognized cloud envelope receipt",
                        )
                        .unknown());
                    }
                    link.outcome(true);
                    if !control && ack_id == msg_id {
                        inner.record_cloud_ack(&node_id, envelope, &payload, &ack);
                    }
                    return Ok(CloudPublishReceipt { node_id, ack });
                }
                Err(error) => {
                    link.outcome(false);
                    link.note_error(&error);
                    if !may_try_another(&error)
                        || cancel.is_cancelled()
                        || inner.cancel.is_cancelled()
                    {
                        return Err(error);
                    }
                    exhausted = exhausted_after(error);
                }
            }
        }
        Err(exhausted)
    }

    pub async fn send_state_update(
        &self,
        state: &Value,
        cancel: &CancellationToken,
    ) -> RelayResult<()> {
        let inner = self.inner();
        inner.ensure_running(cancel)?;
        if !should_advance_state_track(None, state)
            || text_field(state, "msg_id").is_empty()
            || text_field(state, "target_entity").is_empty()
            || state_reporter_base(state) != Some(inner.config.auth.peer_id.as_str())
        {
            return Err(
                RelayError::new("STATE_TRACK_INVALID", "invalid local relay state update")
                    .before_send(),
            );
        }
        let (state, updated) = inner
            .prepare_state(state)
            .map_err(RelayError::before_send)?;
        if updated {
            inner.emit(CloudRelayPoolEvent::State {
                node_id: String::new(),
                state: state.clone(),
            });
        }
        let mut exhausted = no_routes();
        let mut attempted = BTreeSet::new();
        while let Some((node_id, link)) = inner.next_route(None, None, &attempted) {
            let _lease = inner.lease(&link, cancel).await?;
            if !inner.current_route(&node_id, &link, false) {
                continue;
            }
            attempted.insert(node_id);
            match link.connection.state(&state, cancel).await {
                Ok(()) => return Ok(()),
                Err(error) if may_try_another(&error) && !cancel.is_cancelled() => {
                    exhausted = exhausted_after(error);
                }
                Err(error) => return Err(error),
            }
        }
        Err(exhausted)
    }

    pub async fn upload_bundle(
        &self,
        request: &BundleUploadRequest,
        preferred_node: Option<&str>,
        cancel: &CancellationToken,
    ) -> RelayResult<CloudPublishReceipt> {
        const MULTI_NODE_PRIMARY_IDLE_CAP: Duration = Duration::from_secs(20);
        let inner = self.inner();
        inner.ensure_running(cancel)?;
        let mut exhausted = no_routes();
        let mut attempted = BTreeSet::new();
        let began_at = Instant::now();
        let total_budget = request
            .timeout
            .unwrap_or_else(|| super::node_conn::transfer_timeout(request.total_bytes));
        loop {
            let candidates: Vec<(String, Arc<LiveLink>)> = inner
                .ranked(Some(request.total_bytes), preferred_node)
                .into_iter()
                .filter(|(id, _)| !attempted.contains(id))
                .collect();
            let remaining_candidates = candidates.len();
            let Some((node_id, link)) = candidates.into_iter().next() else {
                break;
            };
            let _lease = inner.lease(&link, cancel).await?;
            if !inner.current_route(&node_id, &link, false) {
                continue;
            }
            attempted.insert(node_id.clone());
            let Some(connection) = link.connection.native() else {
                continue;
            };
            let remaining =
                remaining_budget(Some(total_budget), began_at, "BUNDLE_UPLOAD_TIMEOUT")?
                    .expect("total bundle budget is always bounded");
            let mut attempt_req = request.clone();
            // Preserve the full remaining transfer deadline so healthy slow uploads of large
            // bundles (e.g. 64 MiB @ 250 KiB/s) are never cut in half; fail over quickly from
            // stalled/blackhole nodes via `idle_timeout` across INIT / CHUNK / COMPLETE instead.
            attempt_req.timeout = Some(remaining);
            if remaining_candidates >= 2 {
                let per_node_share = (remaining / (remaining_candidates as u32))
                    .max(Duration::from_millis(1));
                let stall_cap = if request.timeout.is_some() {
                    per_node_share.min(MULTI_NODE_PRIMARY_IDLE_CAP)
                } else {
                    MULTI_NODE_PRIMARY_IDLE_CAP.min(remaining)
                };
                let effective_idle = request
                    .idle_timeout
                    .map_or(stall_cap, |explicit| explicit.min(stall_cap));
                attempt_req.idle_timeout = Some(effective_idle);
                attempt_req.complete_timeout = Some(if request.timeout.is_some() {
                    effective_idle
                } else {
                    let complete_share = per_node_share
                        .clamp(MULTI_NODE_PRIMARY_IDLE_CAP, Duration::from_secs(60))
                        .min(remaining);
                    request
                        .idle_timeout
                        .map_or(complete_share, |explicit| explicit.min(complete_share))
                });
            } else {
                attempt_req.idle_timeout = request
                    .idle_timeout
                    .map(|explicit| explicit.min(remaining));
                attempt_req.complete_timeout = attempt_req.idle_timeout;
            }
            link.selected();
            let started_at = Instant::now();
            match connection.upload_bundle_file(&attempt_req, cancel).await {
                Ok(ack) => {
                    link.outcome(true);
                    if ack["skippedUpload"] != true {
                        link.note_upload(attempt_req.total_bytes, started_at.elapsed());
                    }
                    return Ok(CloudPublishReceipt { node_id, ack });
                }
                Err(error) => {
                    link.outcome(false);
                    link.note_error(&error);
                    if !is_transient_cloud_bundle_error(&error.code)
                        || cancel.is_cancelled()
                        || inner.cancel.is_cancelled()
                    {
                        return Err(error);
                    }
                    exhausted = exhausted_after(error);
                }
            }
        }
        Err(exhausted)
    }

    pub async fn download_bundle(
        &self,
        request: &BundleDownloadRequest,
        preferred_node: Option<&str>,
        cancel: &CancellationToken,
    ) -> RelayResult<BundleDownloadResult> {
        let inner = self.inner();
        inner.ensure_running(cancel)?;
        let mut last_error = no_routes();
        let mut attempted = BTreeSet::new();
        let began_at = Instant::now();
        loop {
            let preferred = preferred_node
                .filter(|id| !attempted.contains(*id))
                .and_then(|id| inner.link_for(id).map(|link| (id.to_owned(), link)));
            let Some((node_id, link)) =
                preferred.or_else(|| inner.next_route(None, None, &attempted))
            else {
                return Err(last_error);
            };
            let _lease = inner.lease(&link, cancel).await?;
            if !inner.current_route(&node_id, &link, preferred_node == Some(node_id.as_str())) {
                continue;
            }
            attempted.insert(node_id);
            let Some(connection) = link.connection.native() else {
                continue;
            };
            let mut request = request.clone();
            request.timeout =
                remaining_budget(request.timeout, began_at, "BUNDLE_DOWNLOAD_TIMEOUT")?;
            match connection.download_bundle_file(&request, cancel).await {
                Ok(bundle) => return Ok(bundle),
                Err(error)
                    if !cancel.is_cancelled()
                        && !inner.cancel.is_cancelled()
                        && (may_try_another(&error) || error.code == "BUNDLE_NOT_FOUND") =>
                {
                    last_error = error;
                }
                Err(error) => return Err(error),
            }
        }
    }

    pub async fn release_bundle(
        &self,
        bundle_id: &str,
        node_id: &str,
        cancel: &CancellationToken,
    ) -> RelayResult<()> {
        let inner = self.inner();
        inner.ensure_running(cancel)?;
        loop {
            let link = inner.link_for(node_id).ok_or_else(no_routes)?;
            let _lease = inner.lease(&link, cancel).await?;
            if !inner.current_route(node_id, &link, true) {
                continue;
            }
            let connection = link.connection.native().ok_or_else(no_routes)?;
            return connection
                .send_bundle_release_ack(bundle_id, &inner.config.auth.peer_id, cancel)
                .await;
        }
    }

    pub async fn close(&self) -> RelayResult<()> {
        let inner = self.inner();
        inner.cancel.cancel();
        let mut tasks = inner.close_gate.lock().await;
        {
            let mut topology = inner.topology()?;
            tasks.append(&mut topology.retired);
            for (_, worker) in std::mem::take(&mut topology.workers) {
                if let Some(link) = worker.link.as_ref() {
                    link.current.store(false, Ordering::Release);
                }
                worker.cancel.cancel();
                tasks.push(worker.work);
            }
        }
        inner.changed.notify_waiters();
        while let Some(task) = tasks.last_mut() {
            let _ = task.await;
            tasks.pop();
        }
        Ok(())
    }
}

fn remaining_budget(
    total: Option<Duration>,
    start: Instant,
    code: &str,
) -> RelayResult<Option<Duration>> {
    match total {
        Some(total) => {
            let remaining = total.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                Err(RelayError::new(
                    code,
                    "bundle deadline expired before selecting another route",
                )
                .before_send())
            } else {
                Ok(Some(remaining))
            }
        }
        None => Ok(None),
    }
}

/// Shared strict transient allowlist for pre-envelope cloud bundle upload failover
/// (`upload_bundle`) and cross-machine retry classification (`messaging.rs`).
/// Because the business envelope is NOT published until `upload_bundle` returns `Ok`,
/// switching to another healthy cloud node on transient node/transport/timeout errors (even when
/// `node_conn/bundles.rs` marks mid-stream or completion-ack timeout `.unknown()`) is idempotent
/// and cannot duplicate business delivery. Local I/O/integrity errors, protocol mismatches, and
/// definitive rejections (`BUNDLE_READ_FAILED`, `BUNDLE_HASH_MISMATCH`, `BUNDLE_CONFLICT`,
/// `BUNDLE_TOO_LARGE`, `INVALID_RESPONSE`, `relay_io`, etc.) are excluded and stop immediately.
pub(crate) fn is_transient_cloud_bundle_error(code: &str) -> bool {
    matches!(
        code,
        "BUNDLE_UPLOAD_TIMEOUT"
            | "BUNDLE_UPLOAD_STALLED"
            | "BUNDLE_INIT_FAILED"
            | "BUNDLE_FINALIZE_FAILED"
            | "BUNDLE_IO_ERROR"
            | "STORAGE_ERROR"
            | "REQUEST_TIMEOUT"
            | "CONNECT_TIMEOUT"
            | "CONNECTION_CLOSED"
            | "NOT_AUTHENTICATED"
            | "NODE_BUSY"
            | "NODE_DRAINING"
            | "NO_ACTIVE_CLOUD_NODES"
            | "transport_closed"
    )
}

fn may_try_another(error: &RelayError) -> bool {
    error.known_unsent()
        && !matches!(
            error.code.as_str(),
            "CANCELLED"
                | "ACCESS_PIN_REQUIRED"
                | "ACCESS_DENIED"
                | "FORBIDDEN"
                | "ENVELOPE_INVALID"
                | "INVALID_ENVELOPE"
                | "STATE_TRACK_STALE"
                | "TOMBSTONED"
                | "MSG_TOMBSTONED"
                | "ENTITY_TOMBSTONED"
                | "BUNDLE_CONFIG_INVALID"
                | "BUNDLE_CONFLICT"
                | "BUNDLE_ACCESS_DENIED"
                | "BUNDLE_HASH_MISMATCH"
                | "BUNDLE_SIZE_MISMATCH"
                | "BUNDLE_TOO_LARGE"
                | "BUNDLE_WRITE_FAILED"
                | "BUNDLE_DEST_EXISTS"
        )
}

fn no_routes() -> RelayError {
    exhausted_after(
        RelayError::new(
            "NO_ACTIVE_CLOUD_NODES",
            "no authenticated active cloud relay route",
        )
        .before_send(),
    )
}

fn exhausted_after(mut error: RelayError) -> RelayError {
    error.cloud_fallback_exhausted = true;
    error
}

fn parse_endpoint(value: &Value) -> Option<Endpoint> {
    let host = text_field(value, "host");
    let port = value
        .get("port")?
        .as_u64()
        .and_then(|port| u16::try_from(port).ok())?;
    let sni = text_field(value, "servername");
    if port == 0
        || host.is_empty()
        || host.trim() != host
        || host.contains(['/', '\\', '@', '#', '?'])
        || host.chars().any(char::is_whitespace)
        || sni.chars().any(char::is_whitespace)
    {
        return None;
    }
    let alpn = value.get("alpn_protocols").or_else(|| value.get("alpn"));
    let alpn_protocols = match alpn {
        None | Some(Value::Null) => None,
        Some(protocols) => Some(
            protocols
                .as_array()?
                .iter()
                .map(|protocol| {
                    protocol
                        .as_str()
                        .filter(|protocol| !protocol.is_empty() && protocol.len() <= 255)
                        .map(str::to_owned)
                })
                .collect::<Option<Vec<_>>>()?,
        ),
    };
    Some(Endpoint {
        host: host.to_owned(),
        port,
        server_name: (!sni.is_empty()).then(|| sni.to_owned()),
        high_bandwidth: value["high_bandwidth"] == true,
        alpn_protocols,
    })
}

fn manifest_specs(
    manifest: &Value,
    overrides: &[Value],
) -> RelayResult<BTreeMap<String, NodeSpec>> {
    let invalid = || RelayError::new("MANIFEST_INVALID", "invalid cloud relay manifest route");
    let descriptions = manifest["nodes"].as_array().ok_or_else(invalid)?;
    let mut nodes = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for item in descriptions {
        let node_id = text_field(item, "node_id");
        let state = text_field(item, "state");
        if node_id.is_empty() || !seen.insert(node_id) {
            return Err(invalid());
        }
        if matches!(state, "IDLE" | "RETIRED") {
            continue;
        }
        let pin = text_field(item, "cert_sha256").to_ascii_lowercase();
        if pin.len() != 64 || !pin.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let mut endpoints = Vec::new();
        let mut addresses = BTreeSet::new();
        let valid_overrides = overrides
            .iter()
            .rev()
            .find(|entry| text_field(entry, "node_id") == node_id)
            .filter(|entry| {
                let override_pin = text_field(entry, "cert_sha256");
                override_pin.is_empty() || override_pin.eq_ignore_ascii_case(&pin)
            })
            .and_then(|entry| entry["endpoints"].as_array());
        for source in valid_overrides
            .into_iter()
            .chain(item["endpoints"].as_array())
        {
            for endpoint in source.iter().filter_map(parse_endpoint) {
                if addresses.insert((
                    endpoint.host.clone(),
                    endpoint.port,
                    endpoint.server_name.clone(),
                    endpoint.alpn_protocols.clone(),
                )) {
                    endpoints.push(endpoint);
                }
            }
        }
        endpoints.sort_by_key(|endpoint| !endpoint.high_bandwidth);
        if endpoints.is_empty() {
            return Err(invalid());
        }
        nodes.insert(
            node_id.to_owned(),
            NodeSpec {
                route: NodeRoute { pin, endpoints },
                state: if state.is_empty() {
                    ACTIVE.to_owned()
                } else {
                    state.to_owned()
                },
                priority: item["priority"].as_i64().unwrap_or(100),
            },
        );
    }
    Ok(nodes)
}

fn same_manifest_signature(before: &Value, after: &Value) -> bool {
    before["signature_hmac"]
        .as_str()
        .zip(after["signature_hmac"].as_str())
        .is_some_and(|(before, after)| before.eq_ignore_ascii_case(after))
}

impl PoolInner {
    fn topology(&self) -> RelayResult<MutexGuard<'_, Topology>> {
        self.topology
            .lock()
            .map_err(|_| RelayError::new("POOL_LOCK", "relay pool lock unavailable"))
    }

    fn emit(&self, event: CloudRelayPoolEvent) {
        let _ = self.events.send(event);
    }

    fn warn(&self, node_id: Option<&str>, code: &str) {
        self.emit(CloudRelayPoolEvent::Warning {
            node_id: node_id.map(str::to_owned),
            code: code.to_owned(),
        });
    }

    fn ensure_running(&self, cancel: &CancellationToken) -> RelayResult<()> {
        if self.cancel.is_cancelled() {
            Err(RelayError::new("POOL_CLOSED", "cloud relay pool is closed").before_send())
        } else if cancel.is_cancelled() {
            Err(RelayError::new("CANCELLED", "cloud relay request cancelled").before_send())
        } else {
            Ok(())
        }
    }

    async fn lease<'link>(
        &self,
        link: &'link LiveLink,
        cancel: &CancellationToken,
    ) -> RelayResult<tokio::sync::RwLockReadGuard<'link, ()>> {
        self.ensure_running(cancel)?;
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(RelayError::new("POOL_CLOSED", "cloud relay pool is closed").before_send()),
            _ = cancel.cancelled() => Err(RelayError::new("CANCELLED", "cloud relay request cancelled").before_send()),
            lease = link.in_flight.read() => Ok(lease),
        }
    }

    fn ranked(
        &self,
        bundle_bytes: Option<u64>,
        preferred: Option<&str>,
    ) -> Vec<(String, Arc<LiveLink>)> {
        if self.cancel.is_cancelled() {
            return Vec::new();
        }
        let Ok(topology) = self.topology() else {
            return Vec::new();
        };
        let mut ranked: Vec<_> = topology
            .workers
            .iter()
            .filter_map(|(id, worker)| {
                let link = worker.link.as_ref()?;
                if worker.spec.state != ACTIVE || !link.routable() {
                    return None;
                }
                let score = link.score(worker.spec.priority, bundle_bytes)?;
                Some((
                    id.as_str() != preferred.unwrap_or_default(),
                    score,
                    id.clone(),
                    Arc::clone(link),
                ))
            })
            .collect();
        ranked.sort_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then_with(|| left.1.total_cmp(&right.1))
                .then_with(|| left.2.cmp(&right.2))
        });
        ranked
            .into_iter()
            .map(|(_, _, node_id, link)| (node_id, link))
            .collect()
    }

    fn next_route(
        &self,
        bundle_bytes: Option<u64>,
        preferred: Option<&str>,
        attempted: &BTreeSet<String>,
    ) -> Option<(String, Arc<LiveLink>)> {
        self.ranked(bundle_bytes, preferred)
            .into_iter()
            .find(|(id, _)| !attempted.contains(id))
    }

    fn link_for(&self, id: &str) -> Option<Arc<LiveLink>> {
        if self.cancel.is_cancelled() {
            return None;
        }
        let topology = self.topology().ok()?;
        topology
            .workers
            .get(id)?
            .link
            .as_ref()
            .filter(|link| link.connection.is_authenticated())
            .cloned()
    }

    fn current_route(&self, id: &str, link: &Arc<LiveLink>, allow_inactive: bool) -> bool {
        !self.cancel.is_cancelled()
            && self.topology().is_ok_and(|topology| {
                topology.workers.get(id).is_some_and(|worker| {
                    worker
                        .link
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, link))
                        && if allow_inactive {
                            link.connection.is_authenticated()
                        } else {
                            worker.spec.state == ACTIVE && link.routable()
                        }
                })
            })
    }

    fn decode(&self, envelope: &Value) -> RelayResult<Value> {
        let bytes =
            decrypt_relay_payload(&self.config.auth.cluster_secret, envelope, MAX_PLAIN_BYTES)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    fn prepare_state(&self, state: &Value) -> RelayResult<(Value, bool)> {
        let mut store = lock_ring(&self.ring)?;
        if store.is_tombstoned(
            text_field(state, "msg_id"),
            text_field(state, "target_entity"),
        )? {
            return Err(RelayError::new(
                "TOMBSTONED",
                "relay state refers to a tombstoned envelope",
            ));
        }
        if let Some(stored) = persist_state_row(&mut store, state)? {
            return Ok((stored, true));
        }
        if let Some(stored) = read_state_row(&store, state)? {
            let equivalent = [
                "msg_id",
                "reporter_peer",
                "target_entity",
                "from_peer",
                "stage",
                "ack_seq",
                "result",
                "note",
            ]
            .iter()
            .all(|field| stored[*field] == state[*field]);
            if equivalent && (state.get("meta").is_none() || stored["meta"] == state["meta"]) {
                return Ok((stored, false));
            }
        }
        Err(RelayError::new(
            "STATE_TRACK_STALE",
            "relay state does not advance the stored record",
        ))
    }

    fn record_cloud_ack(&self, node_id: &str, envelope: &Value, payload: &Value, ack: &Value) {
        let record = || {
            let mut store = lock_ring(&self.ring)?;
            let logical = logical_entity(payload);
            let now = chrono::Utc::now().timestamp_millis();
            store.put_envelope_with_logical_entity(envelope, now, logical)?;
            if logical == Some("sys:transfer_tombstone")
                || envelope["target_entity"] == "L_catlink_owner_sync"
                || store
                    .get_envelope(text_field(envelope, "msg_id"))?
                    .is_none()
            {
                return Ok(None);
            }
            let mut meta = json!({"node_seq": ack["node_seq"], "status": ack["status"]});
            if let Some(logical) =
                logical.filter(|logical| *logical != text_field(envelope, "target_entity"))
            {
                meta["conversation_entity"] = json!(logical);
            }
            let state = json!({
                "msg_id": envelope["msg_id"], "target_entity": envelope["target_entity"],
                "from_peer": self.config.auth.peer_id, "reporter_peer": node_id,
                "stage": delivery_stage::CLOUD_STORED, "ack_seq": 1, "result": null, "note": null,
                "meta": meta, "updated_at_ms": ack["stored_at_ms"].as_i64().unwrap_or(now),
            });
            persist_state_row(&mut store, &state)
        };
        match record() {
            Ok(Some(state)) => self.emit(CloudRelayPoolEvent::State {
                node_id: node_id.to_owned(),
                state,
            }),
            Err(error) => self.warn(Some(node_id), &error.code),
            Ok(None) => {}
        }
    }

    fn adopt_manifest(
        self: &Arc<Self>,
        manifest: &Value,
        origin: Option<(&str, u64, &Arc<LiveLink>)>,
    ) -> RelayResult<bool> {
        if self.cancel.is_cancelled() {
            return Ok(false);
        }
        if !verify_cluster_manifest(&self.config.auth.cluster_secret, manifest) {
            return Err(RelayError::new(
                "MANIFEST_SIGNATURE_INVALID",
                "invalid cloud relay manifest signature",
            ));
        }
        let epoch = manifest["epoch"]
            .as_i64()
            .ok_or_else(|| RelayError::new("MANIFEST_INVALID", "invalid manifest epoch"))?;
        let mut specs = manifest_specs(manifest, &self.config.endpoint_overrides)?;
        let mut topology = self.topology()?;
        if let Some((node_id, generation, source)) = origin {
            if !topology.workers.get(node_id).is_some_and(|worker| {
                worker.generation == generation
                    && source.connection.is_authenticated()
                    && worker
                        .link
                        .as_ref()
                        .is_some_and(|link| Arc::ptr_eq(link, source))
            }) {
                return Ok(false);
            }
        }
        if let Some(current) = &topology.manifest {
            let current_epoch = current["epoch"].as_i64().unwrap_or(-1);
            if current_epoch > epoch {
                return Ok(false);
            }
            if current_epoch == epoch {
                if same_manifest_signature(current, manifest) {
                    return Ok(false);
                }
                return Err(RelayError::new(
                    "MANIFEST_EPOCH_CONFLICT",
                    "conflicting signed cloud relay manifest epoch",
                ));
            }
        }
        {
            let mut store = lock_ring(&self.ring)?;
            if let Some(tombstones) = manifest["tombstones"].as_array() {
                store.merge_tombstones(tombstones)?;
            }
            store.set_meta_json("cluster_manifest", manifest)?;
        }
        topology.manifest = Some(manifest.clone());
        topology.retired.retain(|task| !task.is_finished());
        for (id, mut worker) in std::mem::take(&mut topology.workers) {
            if let Some(spec) = specs
                .get(&id)
                .filter(|spec| spec.route == worker.spec.route)
            {
                worker.spec.state = spec.state.clone();
                worker.spec.priority = spec.priority;
                specs.remove(&id);
                topology.workers.insert(id, worker);
            } else {
                if let Some(link) = worker.link.as_ref() {
                    link.current.store(false, Ordering::Release);
                }
                worker.cancel.cancel();
                topology.retired.push(worker.work);
            }
        }
        for (id, spec) in specs {
            topology.next_generation = topology.next_generation.wrapping_add(1);
            let generation = topology.next_generation;
            let cancel = self.cancel.child_token();
            let work = tokio::spawn(Arc::clone(self).run_node(
                id.clone(),
                generation,
                spec.route.clone(),
                cancel.clone(),
            ));
            topology.workers.insert(
                id,
                Worker {
                    generation,
                    spec,
                    cancel,
                    work,
                    link: None,
                },
            );
        }
        drop(topology);
        self.changed.notify_waiters();
        self.emit(CloudRelayPoolEvent::Topology { epoch });
        Ok(true)
    }

    async fn connect_endpoint(
        &self,
        id: &str,
        route: &NodeRoute,
        index: usize,
        cancel: &CancellationToken,
    ) -> RelayResult<Connected> {
        let endpoint = &route.endpoints[index];
        let native = NodeEndpoint {
            node_id: id.to_owned(),
            host: endpoint.host.clone(),
            port: endpoint.port,
            server_name: endpoint.server_name.clone(),
            cert_sha256: route.pin.clone(),
        };
        let attempt = cancel.child_token();
        let mut auth = self.config.auth.clone();
        auth.ping_interval = Duration::ZERO;
        auth.ping_timeout = self.config.heartbeat_timeout;
        if let Some(alpn) = &endpoint.alpn_protocols {
            auth.alpn_protocols.clone_from(alpn);
        }
        if let Ok(topology) = self.topology() {
            if let Some(epoch) = topology
                .manifest
                .as_ref()
                .and_then(|manifest| manifest["epoch"].as_u64())
            {
                auth.known_epoch = auth.known_epoch.max(epoch);
            }
        }
        let outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(RelayError::new("CANCELLED", "cloud relay connection cancelled").before_send()),
            result = timeout(self.config.connect_timeout, self.connector.connect(&native, &auth, &attempt)) => {
                result.unwrap_or_else(|_| Err(RelayError::new("CONNECT_TIMEOUT", "cloud relay connection timed out").before_send()))
            }
        };
        if outcome.is_err() {
            attempt.cancel();
        }
        let connection = outcome?;
        if !connection.is_authenticated() {
            let _ = connection.close().await;
            return Err(RelayError::new(
                "NOT_AUTHENTICATED",
                "cloud relay connection did not authenticate",
            )
            .before_send());
        }
        let receiver = connection.subscribe();
        let diagnostics = connection.diagnostics();
        if diagnostics
            .get("node_id")
            .and_then(Value::as_str)
            .is_some_and(|claimed| claimed != id)
        {
            let _ = connection.close().await;
            return Err(RelayError::new(
                "NODE_ID_MISMATCH",
                "authenticated cloud endpoint returned a different node ID",
            )
            .before_send());
        }
        let node_state = diagnostics
            .get("state")
            .or_else(|| diagnostics.get("node_state"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let manifest = connection.manifest();
        let manifest = (!manifest.is_null()).then_some(manifest);
        let link = Arc::new(LiveLink {
            connection,
            endpoint: endpoint.clone(),
            index,
            current: AtomicBool::new(true),
            draining: AtomicBool::new(!node_state.is_empty() && node_state != ACTIVE),
            in_flight: RwLock::new(()),
            stats: Mutex::new(LinkStats::default()),
        });
        Ok(Connected {
            link,
            receiver,
            manifest,
        })
    }

    fn install_link(&self, id: &str, generation: u64, link: &Arc<LiveLink>) -> bool {
        let Ok(mut topology) = self.topology() else {
            return false;
        };
        let Some(worker) = topology.workers.get_mut(id) else {
            return false;
        };
        if worker.generation != generation
            || worker.cancel.is_cancelled()
            || !link.connection.is_authenticated()
        {
            return false;
        }
        if let Some(old) = worker.link.replace(Arc::clone(link)) {
            old.current.store(false, Ordering::Release);
        }
        drop(topology);
        self.changed.notify_waiters();
        true
    }

    fn clear_link(&self, id: &str, generation: u64, link: &Arc<LiveLink>) {
        link.current.store(false, Ordering::Release);
        if let Ok(mut topology) = self.topology() {
            if let Some(worker) = topology.workers.get_mut(id) {
                if worker.generation == generation
                    && worker
                        .link
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, link))
                {
                    worker.link = None;
                }
            }
        }
        self.changed.notify_waiters();
    }

    async fn connect_route(
        &self,
        id: &str,
        route: &NodeRoute,
        cancel: &CancellationToken,
    ) -> Option<Connected> {
        for index in 0..route.endpoints.len() {
            if cancel.is_cancelled() {
                return None;
            }
            match self.connect_endpoint(id, route, index, cancel).await {
                Ok(link) => return Some(link),
                Err(error) if !cancel.is_cancelled() => self.warn(Some(id), &error.code),
                Err(_) => return None,
            }
        }
        None
    }

    async fn run_node(
        self: Arc<Self>,
        id: String,
        generation: u64,
        route: NodeRoute,
        cancel: CancellationToken,
    ) {
        let mut retired = JoinSet::new();
        let mut delay = self.config.reconnect_min;
        while !cancel.is_cancelled() {
            while retired.try_join_next().is_some() {}
            let Some(mut connected) = self.connect_route(&id, &route, &cancel).await else {
                if !sleep_until_retry(delay, &cancel).await {
                    break;
                }
                delay = double_up_to(delay, self.config.reconnect_max);
                continue;
            };
            if !self.install_link(&id, generation, &connected.link) {
                let _ = connected.link.connection.close().await;
                break;
            }
            delay = self.config.reconnect_min;
            self.emit(CloudRelayPoolEvent::NodeConnected {
                node_id: id.clone(),
                port: connected.link.endpoint.port,
            });
            loop {
                if let Some(manifest) = connected.manifest.take() {
                    if let Err(error) =
                        self.adopt_manifest(&manifest, Some((&id, generation, &connected.link)))
                    {
                        self.warn(Some(&id), &error.code);
                    }
                }
                let next = self
                    .serve_link(&id, generation, &route, &mut connected, &cancel)
                    .await;
                if let Some(primary) = next {
                    if self.install_link(&id, generation, &primary.link) {
                        self.emit(CloudRelayPoolEvent::EndpointPromoted {
                            node_id: id.clone(),
                            from_port: connected.link.endpoint.port,
                            to_port: primary.link.endpoint.port,
                        });
                        let old = std::mem::replace(&mut connected, primary).link;
                        let grace = self.config.retire_grace;
                        let retire_cancel = cancel.clone();
                        retired.spawn(async move { retire(old, grace, &retire_cancel).await });
                        while retired.try_join_next().is_some() {}
                        continue;
                    }
                    let _ = primary.link.connection.close().await;
                }
                self.clear_link(&id, generation, &connected.link);
                let _ = connected.link.connection.close().await;
                if !cancel.is_cancelled() {
                    self.emit(CloudRelayPoolEvent::NodeDisconnected {
                        node_id: id.clone(),
                    });
                }
                break;
            }
            if !sleep_until_retry(delay, &cancel).await {
                break;
            }
        }
        while retired.join_next().await.is_some() {}
    }

    async fn serve_link(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        route: &NodeRoute,
        connected: &mut Connected,
        cancel: &CancellationToken,
    ) -> Option<Connected> {
        let link = &connected.link;
        let sync_again = Notify::new();
        let (state_tx, state_rx) = mpsc::channel(64);
        let heartbeat = self.heartbeat(link, cancel);
        let promote = self.probe_primary(id, route, link.index, cancel);
        let range = self.synchronize(id, link, &sync_again, cancel);
        let acknowledgements = Self::send_received_states(link, state_rx, cancel);
        tokio::pin!(heartbeat, promote, range, acknowledgements);
        loop {
            if !link.connection.is_authenticated() {
                return None;
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return None,
                _ = &mut heartbeat => return None,
                primary = &mut promote => return primary,
                _ = &mut range => return None,
                _ = &mut acknowledgements => return None,
                frame = connected.receiver.recv() => match frame {
                    Ok(frame) => {
                        if let Some(state) = self.handle_frame(id, generation, link, frame, cancel) {
                            if state_tx.try_send(state).is_err() {
                                self.warn(Some(id), "POOL_RECEIVED_STATE_QUEUE_FULL");
                                sync_again.notify_one();
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        self.warn(Some(id), "POOL_EVENT_LAGGED");
                        sync_again.notify_one();
                    },
                    Err(broadcast::error::RecvError::Closed) => return None,
                },
            }
        }
    }

    async fn heartbeat(&self, link: &LiveLink, cancel: &CancellationToken) {
        let mut strikes = 0;
        loop {
            if cancel.is_cancelled() || !link.connection.is_authenticated() {
                return;
            }
            let ping = cancel.child_token();
            let started = Instant::now();
            let result = timeout(self.config.heartbeat_timeout, link.connection.ping(&ping)).await;
            ping.cancel();
            if let Ok(Ok(pong)) = result {
                strikes = 0;
                link.note_pong(&pong, started.elapsed());
            } else {
                strikes += 1;
                link.outcome(false);
                if strikes >= 2 {
                    return;
                }
            }
            sleep(self.config.heartbeat_interval).await;
        }
    }

    async fn probe_primary(
        &self,
        id: &str,
        route: &NodeRoute,
        active_index: usize,
        cancel: &CancellationToken,
    ) -> Option<Connected> {
        let mut delay = self.config.primary_probe_min;
        if active_index == 0 || delay.is_zero() {
            cancel.cancelled().await;
            return None;
        }
        while sleep_until_retry(delay, cancel).await {
            for index in 0..active_index {
                if cancel.is_cancelled() {
                    return None;
                }
                match self.connect_endpoint(id, route, index, cancel).await {
                    Ok(primary) => return Some(primary),
                    Err(error) if !cancel.is_cancelled() => self.warn(Some(id), &error.code),
                    Err(_) => return None,
                }
            }
            delay = double_up_to(delay, self.config.primary_probe_max);
        }
        None
    }

    async fn synchronize(
        &self,
        id: &str,
        link: &LiveLink,
        sync_again: &Notify,
        cancel: &CancellationToken,
    ) {
        if !self.config.auto_range_sync {
            cancel.cancelled().await;
            return;
        }
        while !cancel.is_cancelled() && link.connection.is_authenticated() {
            let options = self.range_options(id);
            let result = run_range_sync(
                link.connection.as_ref(),
                &self.ring,
                &options,
                cancel,
                &|envelope| self.decode(envelope),
                |event| {
                    if !cancel.is_cancelled() && link.current.load(Ordering::Acquire) {
                        self.emit(match event {
                            RangeSyncEvent::Envelope(message) => CloudRelayPoolEvent::Envelope {
                                node_id: id.to_owned(),
                                message,
                            },
                            RangeSyncEvent::State(state) => CloudRelayPoolEvent::State {
                                node_id: id.to_owned(),
                                state,
                            },
                        });
                    }
                },
            )
            .await;
            if !cancel.is_cancelled() {
                match result {
                    Ok(report) => self.emit(CloudRelayPoolEvent::RangeSync {
                        node_id: id.to_owned(),
                        report,
                    }),
                    Err(error) => self.warn(Some(id), &error.code),
                }
            }
            sync_again.notified().await;
        }
    }

    fn range_options<'scope>(&'scope self, node_id: &'scope str) -> RangeSyncOptions<'scope> {
        RangeSyncOptions::new(
            &self.config.auth.subscribed_entities,
            &self.config.auth.peer_id,
            node_id,
        )
    }

    async fn send_received_states(
        link: &LiveLink,
        mut states: mpsc::Receiver<Value>,
        cancel: &CancellationToken,
    ) {
        while let Some(state) = states.recv().await {
            if cancel.is_cancelled() || !link.connection.is_authenticated() {
                return;
            }
            let _ = link.connection.state(&state, cancel).await;
        }
    }

    fn handle_frame(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        link: &Arc<LiveLink>,
        frame: WireFrame,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        if cancel.is_cancelled()
            || !link.current.load(Ordering::Acquire)
            || !link.connection.is_authenticated()
        {
            return None;
        }
        if !matches!(
            frame.frame_type,
            frame_type::TOPOLOGY_UPDATE
                | frame_type::DRAIN_NOTICE
                | frame_type::PEER_PRESENCE
                | frame_type::RELAY_ENVELOPE
                | frame_type::STATE_TRACK_UPDATE
        ) {
            return None;
        }
        let value = match decode_json_frame_payload(&frame.payload) {
            Ok(value) => value,
            Err(error) => {
                self.warn(Some(id), &error.code);
                return None;
            }
        };
        match frame.frame_type {
            frame_type::TOPOLOGY_UPDATE => {
                if let Err(error) = self.adopt_manifest(&value, Some((id, generation, link))) {
                    self.warn(Some(id), &error.code);
                }
            }
            frame_type::DRAIN_NOTICE => {
                link.draining.store(true, Ordering::Release);
                self.emit(CloudRelayPoolEvent::Control {
                    node_id: id.to_owned(),
                    control: value,
                });
            }
            frame_type::PEER_PRESENCE => {
                self.emit(CloudRelayPoolEvent::PeerPresence {
                    node_id: id.to_owned(),
                    presence: value,
                });
            }
            frame_type::RELAY_ENVELOPE => {
                let options = self.range_options(id);
                match persist_inbound(
                    &self.ring,
                    &value,
                    &|envelope| self.decode(envelope),
                    &options,
                    true,
                ) {
                    Ok(Some(message)) if message.local_cursor_seq == 0 => {
                        self.emit(CloudRelayPoolEvent::Envelope {
                            node_id: id.to_owned(),
                            message,
                        });
                    }
                    Ok(Some(message)) => {
                        let state = record_machine_received(&self.ring, &message, &options);
                        self.emit(CloudRelayPoolEvent::Envelope {
                            node_id: id.to_owned(),
                            message,
                        });
                        match state {
                            Ok(Some(state)) => {
                                self.emit(CloudRelayPoolEvent::State {
                                    node_id: id.to_owned(),
                                    state: state.clone(),
                                });
                                return Some(state);
                            }
                            Err(error) => self.warn(Some(id), &error.code),
                            Ok(None) => {}
                        }
                    }
                    Err(error) => self.warn(Some(id), &error.code),
                    Ok(None) => {}
                }
            }
            frame_type::STATE_TRACK_UPDATE => {
                match persist_state(&self.ring, &value, &self.range_options(id), false) {
                    Ok(Some(state)) => self.emit(CloudRelayPoolEvent::State {
                        node_id: id.to_owned(),
                        state,
                    }),
                    Err(error) => self.warn(Some(id), &error.code),
                    Ok(None) => {}
                }
            }
            _ => {}
        }
        None
    }
}

async fn retire(link: Arc<LiveLink>, grace: Duration, cancel: &CancellationToken) {
    let drained = async {
        if grace.is_zero() {
            Some(link.in_flight.write().await)
        } else {
            timeout(grace, link.in_flight.write()).await.ok()
        }
    };
    let _lease = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        lease = drained => lease,
    };
    let _ = link.connection.close().await;
}

async fn sleep_until_retry(delay: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        _ = sleep(delay) => true,
    }
}

fn double_up_to(delay: Duration, max: Duration) -> Duration {
    delay.saturating_mul(2).min(max)
}
