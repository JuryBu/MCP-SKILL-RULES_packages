use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify, RwLock, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::bundle::BundleLimits;
use super::lan_direct::{LanDirectMesh, LAN_ANNOUNCE_OP};
use super::node_conn::NodeAuthConfig;
use super::outbound_ledger::{forget_cloud_origin, read_cloud_origin, record_cloud_origin};
use super::pool::{CloudRelayPool, CloudRelayPoolConfig};
use super::range_sync::{lock_ring, state_reporter_base};
use super::ring_store::SharedRelayRingStore;
use super::transport_inbound::{run_ingress, InboundQueue};
use super::transport_projection::{
    build_envelope, create_state_update, deterministic_relay_id, outgoing_payload, valid_op,
    valid_tag, verified_sender, PayloadEnvelope,
};
use super::transport_spool::{pack_attachments, transmit_attachment, BundleRoute};
use super::{
    RelayBackend, RelayDeliveryObservation, RelayError, RelayFuture, RelayInboundEvent,
    RelayPeerConfig, RelayPollKind, RelayResult, RelayRouteIdentity, RelaySendRequest,
    RelaySendResult,
};

const MAX_PEERS: usize = 32;
const ENVELOPE_TTL_SEC: u64 = 7 * 24 * 60 * 60;
const MIB: u64 = 1024 * 1024;

pub struct CloudRelayTransportOptions {
    pub peers: Vec<RelayPeerConfig>,
    pub staging_root: PathBuf,
    pub allowed_attachment_roots: Vec<PathBuf>,
    pub attachments_denied: bool,
    pub limits: BundleLimits,
}

impl CloudRelayTransportOptions {
    pub fn new(peers: Vec<RelayPeerConfig>, staging_root: PathBuf) -> Self {
        Self {
            peers,
            staging_root,
            allowed_attachment_roots: Vec::new(),
            attachments_denied: false,
            limits: BundleLimits {
                max_file_bytes: 64 * MIB,
                max_extracted_bytes: 128 * MIB,
                max_bundle_bytes: 132 * MIB,
                max_files: super::MAX_RELAY_ATTACHMENTS,
                ..BundleLimits::default()
            },
        }
    }

    fn check(&self, auth: &NodeAuthConfig) -> RelayResult<()> {
        let mut machines = BTreeSet::new();
        let mut peers = BTreeSet::new();
        if self.peers.is_empty()
            || self.peers.len() > MAX_PEERS
            || auth.cluster_secret.is_empty()
            || !valid_tag(&auth.machine_id, 64)
            || !valid_tag(&auth.peer_id, 128)
            || !self.staging_root.is_absolute()
            || self
                .allowed_attachment_roots
                .iter()
                .any(|root| !root.is_absolute())
            || self.peers.iter().any(|peer| {
                !valid_tag(&peer.machine_id, 64)
                    || !valid_tag(&peer.peer_id, 128)
                    || peer.machine_id == auth.machine_id
                    || peer.peer_id == auth.peer_id
                    || !valid_tag(&peer.relay_key, 128)
                    || !valid_tag(&peer.group_id, 128)
                    || !valid_tag(&peer.sender_account, 128)
                    || peer.route_generation < 1
                    || !machines.insert(&peer.machine_id)
                    || !peers.insert(&peer.peer_id)
            })
        {
            return Err(RelayError::new(
                "relay_config_invalid",
                "cloud relay peer or staging configuration is invalid",
            )
            .before_send());
        }
        Ok(())
    }
}

pub struct CloudRelayTransport {
    pub(super) auth: NodeAuthConfig,
    pub(super) pool: Arc<CloudRelayPool>,
    pub(super) options: CloudRelayTransportOptions,
    pub(super) lan: Option<Arc<LanDirectMesh>>,
    pub(super) incoming: InboundQueue,
    pub(super) signal: Arc<Notify>,
    pub(super) shutdown: CancellationToken,
    pub(super) published: broadcast::Sender<RelayInboundEvent>,
    worker: Mutex<Option<JoinHandle<()>>>,
    active_calls: RwLock<()>,
    close_gate: tokio::sync::Mutex<()>,
    sending_bundles: Semaphore,
    announcement: Mutex<BTreeMap<(String, bool), i64>>,
}

impl CloudRelayTransport {
    pub async fn start(
        config: CloudRelayPoolConfig,
        ring: SharedRelayRingStore,
        options: CloudRelayTransportOptions,
        lan: Option<Arc<LanDirectMesh>>,
    ) -> RelayResult<Arc<Self>> {
        options.check(&config.auth)?;
        let auth = config.auth.clone();
        let pool = Arc::new(CloudRelayPool::start(config, ring).await?);
        match Self::attach(auth, pool.clone(), options, lan) {
            Ok(result) => Ok(result),
            Err(error) => {
                let _ = pool.close().await;
                Err(error)
            }
        }
    }

    pub fn attach(
        auth: NodeAuthConfig,
        pool: Arc<CloudRelayPool>,
        mut options: CloudRelayTransportOptions,
        lan: Option<Arc<LanDirectMesh>>,
    ) -> RelayResult<Arc<Self>> {
        options.check(&auth)?;
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| {
            RelayError::new(
                "relay_runtime_missing",
                "cloud relay requires an async runtime",
            )
        })?;
        std::fs::create_dir_all(&options.staging_root)?;
        let entry = std::fs::symlink_metadata(&options.staging_root)?;
        if !entry.is_dir() || entry.file_type().is_symlink() {
            return Err(RelayError::new(
                "relay_config_invalid",
                "cloud relay staging root is not a direct directory",
            )
            .before_send());
        }
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&entry) & 0x400 != 0 {
            return Err(RelayError::new(
                "relay_config_invalid",
                "cloud relay staging root is a reparse point",
            )
            .before_send());
        }
        options.staging_root = options.staging_root.canonicalize()?;
        let incoming = InboundQueue::open(pool.ring_store(), &auth.machine_id)?;
        let events = pool.subscribe();
        let (published, _) = broadcast::channel(32);
        let transport = Arc::new(Self {
            auth,
            pool,
            options,
            lan,
            incoming,
            signal: Arc::new(Notify::new()),
            shutdown: CancellationToken::new(),
            published,
            worker: Mutex::new(None),
            active_calls: RwLock::new(()),
            close_gate: tokio::sync::Mutex::new(()),
            sending_bundles: Semaphore::new(2),
            announcement: Mutex::new(BTreeMap::new()),
        });
        let worker = runtime.spawn(run_ingress(
            Arc::downgrade(&transport),
            transport.shutdown.clone(),
            transport.signal.clone(),
            events,
        ));
        *transport.worker.lock().expect("initial cloud worker lock") = Some(worker);
        Ok(transport)
    }

    fn peer(&self, machine: &str) -> RelayResult<&RelayPeerConfig> {
        self.options
            .peers
            .iter()
            .find(|peer| peer.machine_id == machine)
            .ok_or_else(|| {
                RelayError::new(
                    "relay_route_not_found",
                    "target machine is not configured for cloud relay",
                )
                .before_send()
            })
    }

    fn check_open(&self, cancel: &CancellationToken) -> RelayResult<()> {
        if self.shutdown.is_cancelled() {
            Err(RelayError::new("transport_closed", "cloud relay is closed").before_send())
        } else if cancel.is_cancelled() {
            Err(RelayError::new("ABORT_ERR", "cloud relay operation cancelled").before_send())
        } else {
            Ok(())
        }
    }

    fn peer_access(&self, peer_id: &str) -> Option<&str> {
        self.auth.access_tokens.get(peer_id).map(String::as_str)
    }

    fn envelope(
        &self,
        peer: &RelayPeerConfig,
        relay_id: &str,
        dedupe: &str,
        payload: &Value,
        origin: &str,
        ttl_sec: u64,
    ) -> RelayResult<Value> {
        build_envelope(PayloadEnvelope {
            local_machine: &self.auth.machine_id,
            local_peer: &self.auth.peer_id,
            target_peer: &peer.peer_id,
            secret: &self.auth.cluster_secret,
            id: relay_id,
            dedupe_key: dedupe,
            payload,
            origin,
            ttl_sec,
            created_at_ms: Utc::now().timestamp_millis(),
            access_token: self.peer_access(&peer.peer_id),
        })
        .map_err(RelayError::before_send)
    }

    pub async fn send(
        &self,
        request: &RelaySendRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.send_inner(request, !request.attachments.is_empty(), cancel)
            .await
    }

    pub async fn send_bundle(
        &self,
        request: &RelaySendRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.send_inner(request, true, cancel).await
    }

    async fn send_inner(
        &self,
        request: &RelaySendRequest,
        via_bundle: bool,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.check_open(cancel)?;
        let _call = self.active_calls.read().await;
        self.check_open(cancel)?;
        let peer = self.peer(&request.target_machine)?;
        if request.attachments.len() > self.options.limits.max_files {
            return Err(RelayError::new(
                "relay_invalid_request",
                format!(
                    "cloud relay attachment count {} exceeds limit ({})",
                    request.attachments.len(),
                    self.options.limits.max_files
                ),
            )
            .before_send());
        }
        if request.recipients.len() > 16 {
            return Err(RelayError::new(
                "relay_invalid_request",
                format!(
                    "cloud relay recipient count {} exceeds limit (16)",
                    request.recipients.len()
                ),
            )
            .before_send());
        }
        if request.body.len() > 256 * 1024 {
            return Err(RelayError::new(
                "relay_invalid_request",
                format!(
                    "cloud relay body ({} bytes) exceeds 256 KiB limit",
                    request.body.len()
                ),
            )
            .before_send());
        }
        if request.dedupe_key.is_empty()
            || request.dedupe_key.len() > 256
            || request.dedupe_key.chars().any(char::is_control)
            || !valid_op(&request.op)
            || request.source.is_empty()
            || request.source.len() > 2048
            || request.source.chars().any(char::is_control)
            || !matches!(request.meta, Value::Null | Value::Object(_))
        {
            return Err(RelayError::new(
                "relay_invalid_request",
                "cloud relay request metadata or routing field is invalid",
            )
            .before_send());
        }
        let relay_id =
            deterministic_relay_id(&self.auth.machine_id, &peer.machine_id, &request.dedupe_key);
        if matches!(request.op.as_str(), "delivery_ack" | "processing_ack") && !via_bundle {
            let original_id = request
                .meta
                .get("origin_relay_id")
                .and_then(Value::as_str)
                .or(request.in_reply_to.as_deref());
            if let Some(original_id) = original_id {
                let original = lock_ring(self.pool.ring_store())?.get_envelope(original_id)?;
                if let Some(original) = original {
                    if !verified_sender(&self.options.peers, &self.auth.peer_id, &original)
                        .is_some_and(|original_peer| original_peer.machine_id == peer.machine_id)
                    {
                        return Err(RelayError::new(
                            "relay_route_changed",
                            "the receipt does not match its original relay sender",
                        )
                        .before_send());
                    }
                    let state = create_state_update(request, &self.auth.peer_id, peer, &original)
                        .ok_or_else(|| {
                        RelayError::new(
                            "STATE_TRACK_INVALID",
                            "receipt lacks its structured state update",
                        )
                        .before_send()
                    })?;
                    self.pool.send_state_update(&state, cancel).await?;
                    return Ok(RelaySendResult {
                        relay_id,
                        transport_mode: "cloud".into(),
                        node_id: None,
                        bundle_id: None,
                    });
                }
            }
        }
        if !request.attachments.is_empty() && self.options.attachments_denied {
            return Err(RelayError::new(
                "relay_attachment_path_not_allowed",
                "configured allowed attachment roots are unavailable; relay attachments are denied while text remains enabled",
            )
            .before_send());
        }
        let mut attachment_ref = Value::Null;
        let mut preferred_node = None;
        let mut transport_mode = "cloud";
        let bundle_id = via_bundle.then(|| relay_id.clone());
        if let Some(bundle_id) = bundle_id
            .as_deref()
            .filter(|_| !request.attachments.is_empty())
        {
            let _permit = tokio::select! {
                _ = cancel.cancelled() => return Err(RelayError::new("ABORT_ERR", "cloud relay attachment cancelled").before_send()),
                _ = self.shutdown.cancelled() => return Err(RelayError::new("transport_closed", "cloud relay is closed").before_send()),
                acquired = tokio::time::timeout(Duration::from_secs(15), self.sending_bundles.acquire()) => match acquired {
                    Ok(Ok(permit)) => permit,
                    Ok(Err(_)) => return Err(RelayError::new("transport_closed", "cloud relay is closed").before_send()),
                    Err(_) => return Err(RelayError::new("relay_transport_busy", "cloud relay attachment concurrency limit reached").before_send()),
                },
            };
            let archive = pack_attachments(
                &self.options.staging_root,
                &self.options.allowed_attachment_roots,
                &request.attachments,
                self.options.limits.clone(),
            )
            .await
            .map_err(RelayError::before_send)?;
            if let Some(expected_list) = request
                .meta
                .get("__local_expected_attachment_digests")
                .and_then(Value::as_array)
            {
                let entries_match = expected_list.len() == archive.packed.entries.len()
                    && expected_list
                        .iter()
                        .zip(archive.packed.entries.iter())
                        .all(|(exp, actual)| {
                            exp.get("bytes").and_then(Value::as_u64) == Some(actual.raw_bytes)
                                && exp
                                    .get("sha256")
                                    .and_then(Value::as_str)
                                    .is_some_and(|h| h.eq_ignore_ascii_case(&actual.sha256))
                        });
                if !entries_match {
                    return Err(RelayError::new(
                        "relay_attachment_modified",
                        "attachment content changed between pre-dispatch digest check and bundle packing",
                    )
                    .before_send());
                }
            }
            self.check_open(cancel)?;
            (attachment_ref, transport_mode, preferred_node) = transmit_attachment(
                &archive,
                BundleRoute {
                    peer_id: &peer.peer_id,
                    target_machine: &peer.machine_id,
                    bundle_id,
                    access_token: self.peer_access(&peer.peer_id),
                },
                &self.pool,
                self.lan.as_deref(),
                cancel,
            )
            .await?;
        }
        let lan_hint = self
            .lan
            .as_deref()
            .and_then(LanDirectMesh::local_announcement)
            .and_then(|info| serde_json::to_value(info).ok());
        let payload = outgoing_payload(request, via_bundle, attachment_ref, lan_hint);
        let envelope = self.envelope(
            peer,
            &relay_id,
            &request.dedupe_key,
            &payload,
            "agent_peer",
            ENVELOPE_TTL_SEC,
        )?;
        self.check_open(cancel)?;
        record_cloud_origin(&mut *lock_ring(self.pool.ring_store())?, &envelope)
            .map_err(RelayError::before_send)?;
        let sent = self
            .pool
            .publish_envelope_via(&envelope, preferred_node.as_deref(), cancel)
            .await;
        let receipt = match sent {
            Ok(receipt) if receipt.ack["msg_id"] == relay_id => {
                if let Ok(mut ring) = lock_ring(self.pool.ring_store()) {
                    if ring
                        .get_envelope(&relay_id)
                        .is_ok_and(|value| value.is_some())
                    {
                        let _ = forget_cloud_origin(&mut ring, &relay_id);
                    }
                }
                receipt
            }
            Ok(_) => {
                return Err(RelayError::new(
                    "relay_duplicate_identity_changed",
                    "the cloud receipt names a different original relay id",
                )
                .unknown())
            }
            Err(error) if error.known_unsent() => {
                forget_cloud_origin(
                    &mut *lock_ring(self.pool.ring_store()).map_err(RelayError::unknown)?,
                    &relay_id,
                )
                .map_err(RelayError::unknown)?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        Ok(RelaySendResult {
            relay_id,
            transport_mode: transport_mode.into(),
            node_id: Some(receipt.node_id),
            bundle_id,
        })
    }

    pub(super) async fn announce(&self, machine: &str, reply: bool, node: Option<&str>) {
        let Some(lan) = self
            .lan
            .as_deref()
            .and_then(LanDirectMesh::local_announcement)
        else {
            return;
        };
        let Ok(peer) = self.peer(machine) else { return };
        let now = Utc::now().timestamp_millis();
        let guard_key = (machine.to_owned(), reply);
        if let Ok(mut guard) = self.announcement.lock() {
            if guard
                .get(&guard_key)
                .is_some_and(|last| now.saturating_sub(*last) < 5_000)
            {
                return;
            }
            guard.insert(guard_key.clone(), now);
        }
        let key = format!("lan-announce:{now}:{}", uuid::Uuid::new_v4());
        let id = deterministic_relay_id(&self.auth.machine_id, machine, &key);
        let payload = json!({"op":LAN_ANNOUNCE_OP,"lan":lan,"reply":reply});
        let Ok(envelope) = self.envelope(peer, &id, &key, &payload, "system_control", 60) else {
            return;
        };
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            self.pool
                .publish_envelope_via(&envelope, node, &self.shutdown),
        )
        .await;
        if !matches!(result, Ok(Ok(_))) {
            if let Ok(mut guard) = self.announcement.lock() {
                if guard.get(&guard_key) == Some(&now) {
                    guard.remove(&guard_key);
                }
            }
        }
    }

    pub async fn verify(
        &self,
        target_machine: &str,
        dedupe_key: &str,
        relay_id: Option<&str>,
        cancel: &CancellationToken,
    ) -> RelayResult<RelayDeliveryObservation> {
        self.check_open(cancel)?;
        let expected_peer = self.peer(target_machine)?;
        let generated = deterministic_relay_id(&self.auth.machine_id, target_machine, dedupe_key);
        let relay_id = relay_id.unwrap_or(&generated);
        let store = lock_ring(self.pool.ring_store())?;
        let Some(original) = read_cloud_origin(&store, relay_id)? else {
            return Ok(RelayDeliveryObservation::Unknown);
        };
        if original["from_peer"] != self.auth.peer_id
            || original["target_entity"] != expected_peer.peer_id
            || original["dedupe_key"] != dedupe_key
        {
            return Ok(RelayDeliveryObservation::Unknown);
        }
        let states = store.get_states_for_message(relay_id)?;
        let accepted = states.iter().any(|state| {
            state["from_peer"] == self.auth.peer_id
                && state["target_entity"] == expected_peer.peer_id
                && match state["stage"].as_u64() {
                    Some(1) => state["reporter_peer"]
                        .as_str()
                        .is_some_and(|value| !value.is_empty()),
                    Some(2..=5) => {
                        state_reporter_base(state) == Some(expected_peer.peer_id.as_str())
                    }
                    _ => false,
                }
        });
        Ok(if accepted {
            RelayDeliveryObservation::Accepted
        } else {
            RelayDeliveryObservation::Unknown
        })
    }

    pub async fn poll(
        &self,
        kind: RelayPollKind,
        cancel: &CancellationToken,
    ) -> RelayResult<Vec<RelayInboundEvent>> {
        self.check_open(cancel)?;
        self.signal.notify_one();
        Ok(self.incoming.ready(kind))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<RelayInboundEvent> {
        self.published.subscribe()
    }

    /// Call only after the corresponding inbound message or state was durably consumed by M5.
    pub async fn acknowledge(&self, event: &RelayInboundEvent) -> RelayResult<()> {
        let _call = self.active_calls.read().await;
        self.check_open(&self.shutdown)?;
        if let Some((bundle, node)) =
            self.incoming
                .acknowledge(event, self.pool.ring_store(), &self.auth.peer_id)?
        {
            let _ = self
                .pool
                .release_bundle(&bundle, &node, &self.shutdown)
                .await;
        }
        self.signal.notify_one();
        Ok(())
    }

    pub fn diagnostics(&self) -> Value {
        json!({
            "healthy": self.healthy(),"pool": self.pool.status(),
            "inbound": self.incoming.diagnostics(),
            "lan": self.lan.as_deref().map(LanDirectMesh::diagnostics),
        })
    }

    pub async fn close(&self) -> RelayResult<()> {
        let _close = self.close_gate.lock().await;
        self.shutdown.cancel();
        self.sending_bundles.close();
        let worker = self
            .worker
            .lock()
            .map_err(|_| {
                RelayError::new("relay_worker_failed", "cloud relay worker lock unavailable")
            })?
            .take();
        if let Some(worker) = worker {
            let _ = worker.await;
        }
        if let Some(lan) = &self.lan {
            lan.close().await;
        }
        let closed = self.pool.close().await;
        let _quiescent = self.active_calls.write().await;
        self.incoming.discard_memory();
        closed
    }
}

impl Drop for CloudRelayTransport {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

impl RelayBackend for CloudRelayTransport {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(CloudRelayTransport::send(self, request, cancel))
    }
    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(CloudRelayTransport::send_bundle(self, request, cancel))
    }
    fn verify<'call>(
        &'call self,
        target: &'call str,
        dedupe: &'call str,
        relay_id: Option<&'call str>,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelayDeliveryObservation> {
        Box::pin(CloudRelayTransport::verify(
            self, target, dedupe, relay_id, cancel,
        ))
    }
    fn poll<'call>(
        &'call self,
        kind: RelayPollKind,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(CloudRelayTransport::poll(self, kind, cancel))
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
        Some(CloudRelayTransport::subscribe(self))
    }
    fn acknowledge<'call>(&'call self, event: &'call RelayInboundEvent) -> RelayFuture<'call, ()> {
        Box::pin(CloudRelayTransport::acknowledge(self, event))
    }
    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        self.peer(target_machine).ok().map(RelayRouteIdentity::from)
    }
    fn receipt_store(&self) -> Option<SharedRelayRingStore> {
        Some(self.pool.ring_store().clone())
    }
    fn healthy(&self) -> bool {
        !self.shutdown.is_cancelled() && self.pool.healthy()
    }
    fn diagnostics(&self) -> Value {
        CloudRelayTransport::diagnostics(self)
    }
    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(CloudRelayTransport::close(self))
    }
}
