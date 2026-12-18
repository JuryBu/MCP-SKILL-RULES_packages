use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rustls_pki_types::ServerName;
use serde::Serialize;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, RwLock};
use tokio::time::timeout;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use crate::config::{read_rss_kb, ServerConfig};
use crate::crypto::{
    compute_auth_hmac, derive_access_pin_token, derive_pin_verifier_hash, sign_manifest,
    verify_access_token, verify_manifest_hmac,
};
use crate::protocol::{
    encode_hybrid_frame, encode_json_frame, extract_rpc_entities, now_ms, read_frame, AdminControl,
    AdminResult, AuthOk, BundleChunkHeader, BundleComplete, BundleReleaseAck, BundleUploadInit,
    ClientAuth, ClusterManifest, DrainNotice, EntityConfig, EnvelopeAck, NodeDescriptor, NodeState,
    OnlinePeerSummary, PeerPresence, PingFrame, PongFrame, RelayEnvelope, ServerHello,
    StateTrackUpdate, TombstoneRecord, WebhookConfig, BUNDLE_CHUNK_BYTES, FRAME_ADMIN_CONTROL,
    FRAME_ADMIN_RESULT, FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK, FRAME_BUNDLE_COMPLETE,
    FRAME_BUNDLE_RELEASE_ACK, FRAME_BUNDLE_UPLOAD_INIT, FRAME_CLIENT_AUTH, FRAME_DRAIN_NOTICE,
    FRAME_ENVELOPE_ACK, FRAME_ERROR_FRAME, FRAME_PEER_PRESENCE, FRAME_PING, FRAME_PONG,
    FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO, FRAME_STATE_TRACK_UPDATE, FRAME_TOPOLOGY_UPDATE,
    MAGIC_PREAMBLE, PROTOCOL_VERSION,
};
use crate::storage::RelayStorage;
use crate::tls_cert::{build_pinned_tls_client_config, LoadedCert};

const PEER_OUTBOUND_QUEUE: usize = 512;
const PEER_IO_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Serialize)]
pub struct ConnectedPeerInfo {
    pub conn_id: u64,
    pub peer_id: String,
    pub machine_id: String,
    pub role: String,
    pub subscribed_entities: Vec<String>,
    pub connected_at_ms: i64,
}

struct ConnectedPeer {
    info: ConnectedPeerInfo,
    subscribed_set: BTreeSet<String>,
    tx: mpsc::Sender<Vec<u8>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DrainStatus {
    pub target_node_id: String,
    pub envelopes_handed_off: usize,
    pub states_handed_off: usize,
    pub bundles_handed_off: usize,
    pub finished_at_ms: Option<i64>,
    pub error: Option<String>,
}

pub struct ClusterManager {
    node_id: String,
    cert_sha256: String,
    cluster_secret: String,
    storage: Arc<RelayStorage>,
    social_storage: std::sync::OnceLock<Arc<crate::social_storage::SocialStorage>>,
    tenant_storage: std::sync::OnceLock<Arc<crate::tenant_storage::TenantStorage>>,
    manifest: RwLock<ClusterManifest>,
    peers: RwLock<BTreeMap<u64, ConnectedPeer>>,
    next_conn_id: AtomicU64,
    drain_in_progress: AtomicBool,
    last_drain_status: RwLock<Option<DrainStatus>>,
    topology_events: tokio::sync::broadcast::Sender<ClusterManifest>,
    drain_events: tokio::sync::broadcast::Sender<DrainNotice>,
}

impl ClusterManager {
    pub fn init(
        config: &ServerConfig,
        actual_listen: SocketAddr,
        cert: &LoadedCert,
        storage: Arc<RelayStorage>,
    ) -> Result<Arc<Self>, String> {
        let effective_eps = config.effective_endpoints(actual_listen);
        let self_desc = NodeDescriptor {
            node_id: config.node_id.clone(),
            endpoints: effective_eps,
            cert_sha256: cert.cert_sha256.clone(),
            state: NodeState::Active,
            priority: config.priority,
            remote_relay: None,
        };

        let manifest = match storage.load_manifest()? {
            Some(mut existing) => {
                let _ = storage.apply_tombstones(&existing.tombstones)?;
                let mut changed = false;
                let is_single_epoch1 = existing.epoch == 1 && existing.nodes.len() == 1;
                if let Some(node) = existing
                    .nodes
                    .iter_mut()
                    .find(|n| n.node_id == config.node_id)
                {
                    if node.cert_sha256 != cert.cert_sha256 {
                        node.cert_sha256 = cert.cert_sha256.clone();
                        changed = true;
                    }
                    if node.endpoints.is_empty() || is_single_epoch1 {
                        node.endpoints = self_desc.endpoints.clone();
                        changed = true;
                    }
                } else {
                    existing.nodes.push(self_desc);
                    existing.epoch = existing.epoch.saturating_add(1);
                    changed = true;
                }
                if changed || !verify_manifest_hmac(&config.cluster_secret, &existing) {
                    existing.updated_at_ms = now_ms();
                    sign_manifest(&config.cluster_secret, &mut existing);
                    storage.save_manifest(&existing)?;
                }
                existing
            }
            None => {
                let mut fresh = ClusterManifest {
                    epoch: 1,
                    updated_at_ms: now_ms(),
                    nodes: vec![self_desc],
                    entities: BTreeMap::new(),
                    tombstones: storage.list_tombstones()?,
                    signature_hmac: String::new(),
                };
                sign_manifest(&config.cluster_secret, &mut fresh);
                storage.save_manifest(&fresh)?;
                fresh
            }
        };

        let (topology_events, _) = tokio::sync::broadcast::channel(16);
        let (drain_events, _) = tokio::sync::broadcast::channel(16);
        Ok(Arc::new(Self {
            node_id: config.node_id.clone(),
            cert_sha256: cert.cert_sha256.clone(),
            cluster_secret: config.cluster_secret.clone(),
            storage,
            social_storage: std::sync::OnceLock::new(),
            tenant_storage: std::sync::OnceLock::new(),
            manifest: RwLock::new(manifest),
            peers: RwLock::new(BTreeMap::new()),
            next_conn_id: AtomicU64::new(1),
            drain_in_progress: AtomicBool::new(false),
            last_drain_status: RwLock::new(None),
            topology_events,
            drain_events,
        }))
    }

    pub fn set_social_storage(&self, s: Arc<crate::social_storage::SocialStorage>) {
        let _ = self.social_storage.set(s);
    }

    pub fn set_tenant_storage(&self, t: Arc<crate::tenant_storage::TenantStorage>) {
        let _ = self.tenant_storage.set(t);
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn cert_sha256(&self) -> &str {
        &self.cert_sha256
    }

    pub async fn current_manifest(&self) -> ClusterManifest {
        self.manifest.read().await.clone()
    }

    pub async fn current_state(&self) -> NodeState {
        self.manifest.read().await.node_state(&self.node_id)
    }

    pub async fn current_epoch(&self) -> u64 {
        self.manifest.read().await.epoch
    }

    pub async fn check_entity_pin(&self, entity_id: &str, provided_token: Option<&str>) -> bool {
        let guard = self.manifest.read().await;
        let Some(cfg) = guard.entities.get(entity_id) else {
            return true;
        };
        let Some(expected_hash) = cfg.pin_verifier_hash.as_deref() else {
            return true;
        };
        if expected_hash.trim().is_empty() {
            return true;
        }
        match provided_token {
            Some(tok) => verify_access_token(tok, expected_hash),
            None => false,
        }
    }

    fn summarize_peer_in_map(
        peers: &BTreeMap<u64, ConnectedPeer>,
        peer_id: &str,
    ) -> Option<OnlinePeerSummary> {
        let mut best_rank: (bool, bool, u64) = (false, false, 0);
        let mut machine_id = String::new();
        let mut role = String::new();
        let mut rpc_set = BTreeSet::new();
        let mut found = false;
        for peer in peers.values() {
            if peer.info.peer_id != peer_id || peer.info.role == "cloud_peer" {
                continue;
            }
            let peer_rpc = extract_rpc_entities(&peer.info.subscribed_entities);
            let rank = (
                !peer.info.machine_id.trim().is_empty(),
                !peer_rpc.is_empty(),
                peer.info.conn_id,
            );
            if !found || rank >= best_rank {
                best_rank = rank;
                machine_id = peer.info.machine_id.clone();
                role = peer.info.role.clone();
            }
            found = true;
            for ent in peer_rpc {
                rpc_set.insert(ent);
            }
        }
        if !found {
            return None;
        }
        Some(OnlinePeerSummary {
            peer_id: peer_id.to_string(),
            machine_id,
            role,
            rpc_entities: rpc_set
                .into_iter()
                .take(crate::protocol::MAX_RPC_ENTITIES_PER_PEER)
                .collect(),
        })
    }

    fn list_online_peer_summaries_in_map(
        peers: &BTreeMap<u64, ConnectedPeer>,
    ) -> Vec<OnlinePeerSummary> {
        let mut by_peer: BTreeMap<String, ((bool, bool, u64), String, String, BTreeSet<String>)> =
            BTreeMap::new();
        for peer in peers.values() {
            if peer.info.role == "cloud_peer" {
                continue;
            }
            let peer_rpc = extract_rpc_entities(&peer.info.subscribed_entities);
            let rank = (
                !peer.info.machine_id.trim().is_empty(),
                !peer_rpc.is_empty(),
                peer.info.conn_id,
            );
            let entry = by_peer.entry(peer.info.peer_id.clone()).or_insert_with(|| {
                ((false, false, 0), String::new(), String::new(), BTreeSet::new())
            });
            if rank >= entry.0 {
                entry.0 = rank;
                entry.1 = peer.info.machine_id.clone();
                entry.2 = peer.info.role.clone();
            }
            for ent in peer_rpc {
                entry.3.insert(ent);
            }
        }
        by_peer
            .into_iter()
            .take(crate::protocol::MAX_ONLINE_PEERS_SUMMARY)
            .map(|(peer_id, (_, machine_id, role, rpc_set))| OnlinePeerSummary {
                peer_id,
                machine_id,
                role,
                rpc_entities: rpc_set
                    .into_iter()
                    .take(crate::protocol::MAX_RPC_ENTITIES_PER_PEER)
                    .collect(),
            })
            .collect()
    }

    fn fanout_presence_in_lock(
        peers: &BTreeMap<u64, ConnectedPeer>,
        peer_id: &str,
        machine_id: &str,
        role: &str,
        rpc_entities: Vec<String>,
        online: bool,
        exclude_conn_id: Option<u64>,
    ) {
        if role == "cloud_peer" {
            return;
        }
        let Ok(frame) = encode_json_frame(
            FRAME_PEER_PRESENCE,
            &PeerPresence {
                peer_id: peer_id.to_string(),
                machine_id: machine_id.to_string(),
                online,
                role: role.to_string(),
                rpc_entities: Some(rpc_entities),
                observed_at_ms: now_ms(),
            },
        ) else {
            return;
        };
        for (cid, peer) in peers.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            let _ = peer.tx.try_send(frame.clone());
        }
    }

    pub async fn register_peer(
        &self,
        peer_id: String,
        machine_id: String,
        role: String,
        subscribed_entities: Vec<String>,
    ) -> (u64, mpsc::Sender<Vec<u8>>, mpsc::Receiver<Vec<u8>>) {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(PEER_OUTBOUND_QUEUE);
        let subscribed_set: BTreeSet<String> = subscribed_entities.iter().cloned().collect();
        let peer = ConnectedPeer {
            info: ConnectedPeerInfo {
                conn_id,
                peer_id,
                machine_id,
                role,
                subscribed_entities,
                connected_at_ms: now_ms(),
            },
            subscribed_set,
            tx: tx.clone(),
        };
        self.peers.write().await.insert(conn_id, peer);
        (conn_id, tx, rx)
    }

    /// Atomically registers a peer, captures the exact linearizable `online_peers` snapshot,
    /// enqueues the caller-built `0x03 AUTH_OK` frame at the head of this connection's outbound
    /// channel, and broadcasts `0x08 PEER_PRESENCE(online: true)` to sibling peers—all under
    /// a single `peers` write-lock critical section so no `0x08` can reorder ahead of `AUTH_OK`
    /// or invert across rapid reconnects.
    pub async fn register_peer_with_auth_ok<F>(
        &self,
        peer_id: String,
        machine_id: String,
        role: String,
        subscribed_entities: Vec<String>,
        existing_tx: Option<(mpsc::Sender<Vec<u8>>, Arc<std::sync::atomic::AtomicUsize>)>,
        build_auth_ok: F,
    ) -> Result<(u64, mpsc::Sender<Vec<u8>>, Option<mpsc::Receiver<Vec<u8>>>), String>
    where
        F: FnOnce(Vec<OnlinePeerSummary>) -> Result<Vec<u8>, String>,
    {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx_opt, qb_opt) = match existing_tx {
            Some((tx, qb)) => (tx, None, Some(qb)),
            None => {
                let (tx, rx) = mpsc::channel(PEER_OUTBOUND_QUEUE);
                (tx, Some(rx), None)
            }
        };
        let subscribed_set: BTreeSet<String> = subscribed_entities.iter().cloned().collect();
        let is_cloud_peer = role == "cloud_peer";
        let peer = ConnectedPeer {
            info: ConnectedPeerInfo {
                conn_id,
                peer_id: peer_id.clone(),
                machine_id: machine_id.clone(),
                role: role.clone(),
                subscribed_entities,
                connected_at_ms: now_ms(),
            },
            subscribed_set,
            tx: tx.clone(),
        };

        let mut guard = self.peers.write().await;
        guard.insert(conn_id, peer);

        let online_peers = if is_cloud_peer {
            Vec::new()
        } else {
            Self::list_online_peer_summaries_in_map(&guard)
        };
        let auth_frame = match build_auth_ok(online_peers) {
            Ok(f) => f,
            Err(e) => {
                guard.remove(&conn_id);
                return Err(e);
            }
        };
        let frame_len = auth_frame.len();
        if let Some(ref qb) = qb_opt {
            qb.fetch_add(frame_len, Ordering::AcqRel);
        }
        if tx.try_send(auth_frame).is_err() {
            if let Some(ref qb) = qb_opt {
                let _ = qb.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(frame_len))
                });
            }
            guard.remove(&conn_id);
            return Err("AUTH_OK_ENQUEUE_FAILED".to_string());
        }

        if !is_cloud_peer {
            if let Some(summary) = Self::summarize_peer_in_map(&guard, &peer_id) {
                Self::fanout_presence_in_lock(
                    &guard,
                    &summary.peer_id,
                    &summary.machine_id,
                    &summary.role,
                    summary.rpc_entities,
                    true,
                    Some(conn_id),
                );
            }
        }
        Ok((conn_id, tx, rx_opt))
    }

    pub async fn unregister_peer(&self, conn_id: u64) -> Option<ConnectedPeerInfo> {
        self.peers.write().await.remove(&conn_id).map(|p| p.info)
    }

    /// Atomically unregisters `conn_id` and broadcasts the exact resulting `0x08 PEER_PRESENCE`
    /// while still holding the `peers` write lock, preventing any TOCTOU `online: false` inversion
    /// during rapid reconnects or Make-Before-Break endpoint swaps.
    pub async fn unregister_peer_and_broadcast_presence(
        &self,
        conn_id: u64,
    ) -> Option<ConnectedPeerInfo> {
        let mut guard = self.peers.write().await;
        let peer_id_key = guard.get(&conn_id)?.info.peer_id.clone();
        let before = Self::summarize_peer_in_map(&guard, &peer_id_key);
        let removed = guard.remove(&conn_id)?.info;
        if removed.role == "cloud_peer" {
            return Some(removed);
        }
        let after = Self::summarize_peer_in_map(&guard, &removed.peer_id);
        match (before, after) {
            (Some(prev), Some(next)) if prev != next => {
                Self::fanout_presence_in_lock(
                    &guard,
                    &next.peer_id,
                    &next.machine_id,
                    &next.role,
                    next.rpc_entities,
                    true,
                    None,
                );
            }
            (Some(prev), None) => {
                Self::fanout_presence_in_lock(
                    &guard,
                    &prev.peer_id,
                    &prev.machine_id,
                    &prev.role,
                    prev.rpc_entities,
                    false,
                    None,
                );
            }
            _ => {}
        }
        Some(removed)
    }

    pub async fn list_connected_peers(&self) -> Vec<ConnectedPeerInfo> {
        self.peers
            .read()
            .await
            .values()
            .map(|p| p.info.clone())
            .collect()
    }

    /// Returns deduplicated online cluster peers (excluding transient `cloud_peer` links),
    /// merging `rpc_entities` across concurrent sockets of the same `peer_id`.
    pub async fn list_online_peer_summaries(&self) -> Vec<OnlinePeerSummary> {
        let guard = self.peers.read().await;
        Self::list_online_peer_summaries_in_map(&guard)
    }

    pub async fn get_online_peer_summary(&self, peer_id: &str) -> Option<OnlinePeerSummary> {
        let guard = self.peers.read().await;
        Self::summarize_peer_in_map(&guard, peer_id)
    }

    pub async fn broadcast_presence(
        &self,
        peer_id: &str,
        machine_id: &str,
        role: &str,
        rpc_entities: Vec<String>,
        online: bool,
        exclude_conn_id: Option<u64>,
    ) {
        let guard = self.peers.read().await;
        Self::fanout_presence_in_lock(
            &guard,
            peer_id,
            machine_id,
            role,
            rpc_entities,
            online,
            exclude_conn_id,
        );
    }

    pub fn subscribe_topology_events(&self) -> tokio::sync::broadcast::Receiver<ClusterManifest> {
        self.topology_events.subscribe()
    }

    pub fn subscribe_drain_events(&self) -> tokio::sync::broadcast::Receiver<DrainNotice> {
        self.drain_events.subscribe()
    }

    pub async fn broadcast_topology(&self, manifest: &ClusterManifest) {
        let _ = self.topology_events.send(manifest.clone());
        if let Ok(frame) = encode_json_frame(FRAME_TOPOLOGY_UPDATE, manifest) {
            self.broadcast_raw(&frame, None).await;
        }
    }

    pub async fn broadcast_drain_notice(&self, notice: &DrainNotice) {
        let _ = self.drain_events.send(notice.clone());
        if let Ok(frame) = encode_json_frame(FRAME_DRAIN_NOTICE, notice) {
            self.broadcast_raw(&frame, None).await;
        }
    }

    async fn broadcast_raw(&self, frame: &[u8], exclude_conn_id: Option<u64>) {
        let peers = self.peers.read().await;
        for (cid, peer) in peers.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            let _ = peer.tx.try_send(frame.to_vec());
        }
    }

    pub async fn fanout_envelope(&self, env: &RelayEnvelope, exclude_conn_id: Option<u64>) {
        let Ok(frame) = encode_json_frame(FRAME_RELAY_ENVELOPE, env) else {
            return;
        };
        let peers = self.peers.read().await;
        for (cid, peer) in peers.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            let matches = peer.info.peer_id == env.target_entity
                || peer.subscribed_set.contains(&env.target_entity)
                || (peer.info.role == "cloud_peer" && peer.subscribed_set.contains("*"));
            if matches {
                let _ = peer.tx.try_send(frame.clone());
            }
        }
    }

    pub async fn fanout_state_update(&self, st: &StateTrackUpdate, exclude_conn_id: Option<u64>) {
        let Ok(frame) = encode_json_frame(FRAME_STATE_TRACK_UPDATE, st) else {
            return;
        };
        let peers = self.peers.read().await;
        for (cid, peer) in peers.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            let matches = peer.info.peer_id == st.from_peer
                || peer.info.peer_id == st.target_entity
                || peer.subscribed_set.contains(&st.from_peer)
                || peer.subscribed_set.contains(&st.target_entity)
                || (peer.info.role == "cloud_peer" && peer.subscribed_set.contains("*"));
            if matches {
                let _ = peer.tx.try_send(frame.clone());
            }
        }
    }

    /// Resumes drain handoff on startup if the node crashed/restarted while in `DRAINING` state.
    pub async fn resume_drain_if_needed(self: &Arc<Self>) {
        let manifest = self.current_manifest().await;
        if manifest.node_state(&self.node_id) != NodeState::Draining {
            return;
        }
        if let Some(target) = select_drain_target(&manifest.nodes, &self.node_id, None) {
            self.spawn_drain_handoff(target, manifest);
        }
    }

    /// Merges tombstones into the in-memory & persisted ClusterManifest if any new/newer records exist.
    pub async fn sync_tombstones_into_manifest(
        self: &Arc<Self>,
        incoming_tombstones: Vec<TombstoneRecord>,
    ) -> Result<Option<ClusterManifest>, String> {
        if incoming_tombstones.is_empty() {
            return Ok(None);
        }
        // Fast read-lock pre-check so routine unchanged RangeSyncs never take manifest.write().
        {
            let guard = self.manifest.read().await;
            let needs_merge = incoming_tombstones.iter().any(|inc| {
                !guard.tombstones.iter().any(|cur| {
                    cur.kind == inc.kind
                        && cur.target_id == inc.target_id
                        && cur.deleted_at_ms >= inc.deleted_at_ms
                })
            });
            if !needs_merge {
                return Ok(None);
            }
        }
        let updated = {
            let mut guard = self.manifest.write().await;
            let mut merged: BTreeMap<(String, String), i64> = BTreeMap::new();
            for t in &guard.tombstones {
                let entry = merged
                    .entry((t.kind.clone(), t.target_id.clone()))
                    .or_insert(t.deleted_at_ms);
                *entry = (*entry).max(t.deleted_at_ms);
            }
            for t in incoming_tombstones {
                let entry = merged
                    .entry((t.kind, t.target_id))
                    .or_insert(t.deleted_at_ms);
                *entry = (*entry).max(t.deleted_at_ms);
            }
            let next_tombstones: Vec<TombstoneRecord> = merged
                .into_iter()
                .map(|((kind, target_id), deleted_at_ms)| TombstoneRecord {
                    kind,
                    target_id,
                    deleted_at_ms,
                })
                .collect();
            if next_tombstones == guard.tombstones {
                None
            } else {
                let mut candidate = guard.clone();
                candidate.tombstones = next_tombstones;
                candidate.epoch = candidate.epoch.saturating_add(1);
                candidate.updated_at_ms = now_ms();
                sign_manifest(&self.cluster_secret, &mut candidate);
                let st_save = Arc::clone(&self.storage);
                let to_save = candidate.clone();
                tokio::task::spawn_blocking(move || st_save.save_manifest(&to_save))
                    .await
                    .unwrap_or_else(|e| Err(format!("save_manifest join error: {e}")))?;
                *guard = candidate.clone();
                Some(candidate)
            }
        };
        if let Some(ref manifest) = updated {
            self.broadcast_topology(manifest).await;
            self.spawn_sync_manifest_to_peers(manifest.clone());
        }
        Ok(updated)
    }

    pub async fn apply_remote_manifest(
        self: &Arc<Self>,
        mut incoming: ClusterManifest,
    ) -> Result<bool, String> {
        if !verify_manifest_hmac(&self.cluster_secret, &incoming) {
            return Err("INVALID_MANIFEST_SIGNATURE".to_string());
        }
        incoming.sort_canonical();

        let (applied, prev_state, new_state, replacement_nodes) = {
            let mut guard = self.manifest.write().await;
            if incoming.epoch <= guard.epoch {
                return Ok(false);
            }
            let prev = guard.node_state(&self.node_id);
            let next = incoming.node_state(&self.node_id);
            let _ = self.storage.apply_tombstones(&incoming.tombstones)?;
            self.storage.save_manifest(&incoming)?;
            *guard = incoming.clone();
            let replacements: Vec<NodeDescriptor> = incoming
                .nodes
                .iter()
                .filter(|n| n.node_id != self.node_id && n.state == NodeState::Active)
                .cloned()
                .collect();
            (true, prev, next, replacements)
        };

        if applied {
            self.broadcast_topology(&incoming).await;
            if new_state == NodeState::Draining && prev_state != NodeState::Draining {
                let notice = DrainNotice {
                    node_id: self.node_id.clone(),
                    node_state: NodeState::Draining,
                    epoch: incoming.epoch,
                    replacement_nodes: replacement_nodes.clone(),
                    reconnect_jitter_ms: 250,
                };
                self.broadcast_drain_notice(&notice).await;
                if let Some(target) = replacement_nodes.into_iter().max_by_key(|n| n.priority) {
                    self.spawn_drain_handoff(target, incoming);
                }
            }
        }
        Ok(applied)
    }

    pub async fn handle_admin_control(self: &Arc<Self>, ctrl: AdminControl) -> AdminResult {
        let req_id = ctrl.req_id.clone();
        let action = ctrl.action.clone();
        let params = ctrl.merged_params();

        match action.as_str() {
            "inspect_status" => {
                let manifest = self.current_manifest().await;
                let state = manifest.node_state(&self.node_id);
                let st_stats = Arc::clone(&self.storage);
                let stats_res = tokio::task::spawn_blocking(move || st_stats.stats())
                    .await
                    .unwrap_or_else(|e| Err(format!("stats join error: {e}")));
                let stats = match stats_res {
                    Ok(s) => s,
                    Err(e) => return AdminResult::err(req_id, action, "STORAGE_ERROR", e),
                };
                let peers = self.list_connected_peers().await;
                let drain_status = self.last_drain_status.read().await.clone();
                let data = serde_json::json!({
                    "node_id": self.node_id,
                    "state": state.as_str(),
                    "epoch": manifest.epoch,
                    "cert_sha256": self.cert_sha256,
                    "stored_messages": stats.stored_messages,
                    "stored_bundles": stats.stored_bundles,
                    "bundle_bytes": stats.bundle_bytes,
                    "db_bytes": stats.db_bytes,
                    "total_disk_bytes": stats.total_disk_bytes,
                    "free_bytes": stats.free_bytes,
                    "node_seq": stats.node_seq,
                    "rss_kb": read_rss_kb(),
                    "connected_peers": peers,
                    "drain_in_progress": self.drain_in_progress.load(Ordering::SeqCst),
                    "last_drain_status": drain_status,
                });
                AdminResult::ok(req_id, action, Some(data), Some(manifest))
            }

            "sync_manifest" => {
                let Some(val) = params.get("manifest") else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'manifest'",
                    );
                };
                let incoming: ClusterManifest = match serde_json::from_value(val.clone()) {
                    Ok(m) => m,
                    Err(e) => {
                        return AdminResult::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            format!("invalid manifest: {e}"),
                        )
                    }
                };
                match self.apply_remote_manifest(incoming).await {
                    Ok(applied) => {
                        let cur = self.current_manifest().await;
                        AdminResult::ok(
                            req_id,
                            action,
                            Some(serde_json::json!({ "applied": applied, "epoch": cur.epoch })),
                            Some(cur),
                        )
                    }
                    Err(e) => AdminResult::err(req_id, action, "MANIFEST_REJECTED", e),
                }
            }

            "add_node" | "upsert_topology" => {
                let updated = {
                    let mut guard = self.manifest.write().await;

                    if let Some(nodes_val) = params.get("nodes") {
                        let incoming_nodes: Vec<NodeDescriptor> =
                            match serde_json::from_value(nodes_val.clone()) {
                                Ok(n) => n,
                                Err(e) => {
                                    return AdminResult::err(
                                        req_id,
                                        action,
                                        "INVALID_PARAMS",
                                        format!("invalid nodes array: {e}"),
                                    )
                                }
                            };
                        for node in incoming_nodes {
                            if let Err(msg) = validate_node_descriptor(&node) {
                                return AdminResult::err(req_id, action, "INVALID_NODE", msg);
                            }
                            upsert_node_in_list(&mut guard.nodes, node);
                        }
                    } else if let Some(node_val) = params.get("node") {
                        let node: NodeDescriptor = match serde_json::from_value(node_val.clone()) {
                            Ok(n) => n,
                            Err(e) => {
                                return AdminResult::err(
                                    req_id,
                                    action,
                                    "INVALID_PARAMS",
                                    format!("invalid node descriptor: {e}"),
                                )
                            }
                        };
                        if let Err(msg) = validate_node_descriptor(&node) {
                            return AdminResult::err(req_id, action, "INVALID_NODE", msg);
                        }
                        upsert_node_in_list(&mut guard.nodes, node);
                    } else if params.contains_key("node_id") {
                        let node: NodeDescriptor =
                            match serde_json::from_value(serde_json::Value::Object(params.clone()))
                            {
                                Ok(n) => n,
                                Err(e) => {
                                    return AdminResult::err(
                                        req_id,
                                        action,
                                        "INVALID_PARAMS",
                                        format!("invalid flat node descriptor: {e}"),
                                    )
                                }
                            };
                        if let Err(msg) = validate_node_descriptor(&node) {
                            return AdminResult::err(req_id, action, "INVALID_NODE", msg);
                        }
                        upsert_node_in_list(&mut guard.nodes, node);
                    } else if !params.contains_key("entities") && !params.contains_key("tombstones")
                    {
                        return AdminResult::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            "expected 'node', 'nodes', or flat node fields",
                        );
                    }

                    if let Some(entities_val) = params.get("entities") {
                        let entities: BTreeMap<String, EntityConfig> =
                            match serde_json::from_value(entities_val.clone()) {
                                Ok(e) => e,
                                Err(err) => {
                                    return AdminResult::err(
                                        req_id,
                                        action,
                                        "INVALID_PARAMS",
                                        format!("invalid entities map: {err}"),
                                    )
                                }
                            };
                        for (k, v) in entities {
                            guard.entities.insert(k, v);
                        }
                    }

                    if let Some(tombs_val) = params.get("tombstones") {
                        let tombs: Vec<TombstoneRecord> =
                            match serde_json::from_value(tombs_val.clone()) {
                                Ok(t) => t,
                                Err(err) => {
                                    return AdminResult::err(
                                        req_id,
                                        action,
                                        "INVALID_PARAMS",
                                        format!("invalid tombstones: {err}"),
                                    )
                                }
                            };
                        match self.storage.apply_tombstones(&tombs) {
                            Ok(all) => guard.tombstones = all,
                            Err(e) => {
                                return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                            }
                        }
                    }

                    guard.epoch = guard.epoch.saturating_add(1);
                    guard.updated_at_ms = now_ms();
                    sign_manifest(&self.cluster_secret, &mut guard);
                    if let Err(e) = self.storage.save_manifest(&guard) {
                        return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                    }
                    guard.clone()
                };

                self.broadcast_topology(&updated).await;
                self.spawn_sync_manifest_to_peers(updated.clone());
                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({ "epoch": updated.epoch, "nodes_count": updated.nodes.len() })),
                    Some(updated),
                )
            }

            "replace_node" => {
                let old_node_id = params
                    .get("old_node_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| self.node_id.clone());

                let Some(new_node_val) = params.get("new_node") else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'new_node' descriptor",
                    );
                };
                let mut new_node: NodeDescriptor = match serde_json::from_value(new_node_val.clone())
                {
                    Ok(n) => n,
                    Err(e) => {
                        return AdminResult::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            format!("invalid 'new_node': {e}"),
                        )
                    }
                };
                new_node.state = NodeState::Active;
                if let Err(msg) = validate_node_descriptor(&new_node) {
                    return AdminResult::err(req_id, action, "INVALID_NODE", msg);
                }
                if new_node.node_id == old_node_id {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "new_node.node_id must differ from old_node_id",
                    );
                }

                // Step 1: Bump epoch + 1, set new_node = ACTIVE, old_node = DRAINING.
                let draining_manifest = {
                    let mut guard = self.manifest.write().await;
                    let mut found_old = false;
                    for node in guard.nodes.iter_mut() {
                        if node.node_id == old_node_id {
                            node.state = NodeState::Draining;
                            found_old = true;
                        }
                    }
                    if !found_old {
                        return AdminResult::err(
                            req_id,
                            action,
                            "NODE_NOT_FOUND",
                            format!("old_node_id '{old_node_id}' not found in manifest"),
                        );
                    }
                    upsert_node_in_list(&mut guard.nodes, new_node.clone());
                    guard.epoch = guard.epoch.saturating_add(1);
                    guard.updated_at_ms = now_ms();
                    sign_manifest(&self.cluster_secret, &mut guard);
                    if let Err(e) = self.storage.save_manifest(&guard) {
                        return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                    }
                    guard.clone()
                };

                self.broadcast_topology(&draining_manifest).await;
                self.broadcast_drain_notice(&DrainNotice {
                    node_id: old_node_id.clone(),
                    node_state: NodeState::Draining,
                    epoch: draining_manifest.epoch,
                    replacement_nodes: vec![new_node.clone()],
                    reconnect_jitter_ms: 250,
                })
                .await;

                // Step 2 & 3: Always propagate draining_manifest to all active peer clouds,
                // and if self is the node being replaced, launch full drain handoff -> IDLE.
                self.spawn_sync_manifest_to_peers(draining_manifest.clone());
                if old_node_id == self.node_id {
                    self.spawn_drain_handoff(new_node.clone(), draining_manifest.clone());
                }

                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({
                        "phase": "DRAINING",
                        "old_node_id": old_node_id,
                        "new_node_id": new_node.node_id,
                        "epoch": draining_manifest.epoch,
                    })),
                    Some(draining_manifest),
                )
            }

            "drain_node" => {
                let old_node_id = params
                    .get("old_node_id")
                    .or_else(|| params.get("node_id"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| self.node_id.clone());

                let requested_target_id = params
                    .get("target_node_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                let (draining_manifest, target_node) = {
                    let mut guard = self.manifest.write().await;
                    if !guard.nodes.iter().any(|n| n.node_id == old_node_id) {
                        return AdminResult::err(
                            req_id,
                            action,
                            "NODE_NOT_FOUND",
                            format!("old_node_id '{old_node_id}' not found in manifest"),
                        );
                    }
                    let Some(target) = select_drain_target(
                        &guard.nodes,
                        &old_node_id,
                        requested_target_id.as_deref(),
                    ) else {
                        return AdminResult::err(
                            req_id,
                            action,
                            "NO_ACTIVE_TARGET_NODE",
                            "no active target node available to absorb drained workload",
                        );
                    };

                    for node in guard.nodes.iter_mut() {
                        if node.node_id == old_node_id {
                            node.state = NodeState::Draining;
                        }
                    }
                    guard.epoch = guard.epoch.saturating_add(1);
                    guard.updated_at_ms = now_ms();
                    sign_manifest(&self.cluster_secret, &mut guard);
                    if let Err(e) = self.storage.save_manifest(&guard) {
                        return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                    }
                    (guard.clone(), target)
                };

                self.broadcast_topology(&draining_manifest).await;
                self.broadcast_drain_notice(&DrainNotice {
                    node_id: old_node_id.clone(),
                    node_state: NodeState::Draining,
                    epoch: draining_manifest.epoch,
                    replacement_nodes: vec![target_node.clone()],
                    reconnect_jitter_ms: 250,
                })
                .await;

                self.spawn_sync_manifest_to_peers(draining_manifest.clone());
                if old_node_id == self.node_id {
                    self.spawn_drain_handoff(target_node.clone(), draining_manifest.clone());
                }

                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({
                        "phase": "DRAINING",
                        "old_node_id": old_node_id,
                        "target_node_id": target_node.node_id,
                        "new_node_id": target_node.node_id,
                        "epoch": draining_manifest.epoch,
                    })),
                    Some(draining_manifest),
                )
            }

            "register_webhook" => {
                let Some(hook_token) = params.get("hook_token").and_then(|v| v.as_str()) else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'hook_token'",
                    );
                };
                let Some(target_entity) = params.get("target_entity").and_then(|v| v.as_str())
                else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'target_entity'",
                    );
                };
                if hook_token.trim().is_empty() || target_entity.trim().is_empty() {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "hook_token and target_entity cannot be empty",
                    );
                }
                if crate::social_protocol::is_social_entity(target_entity.trim()) {
                    return AdminResult::err(
                        req_id,
                        action,
                        "NAMESPACE_FORBIDDEN",
                        "webhooks cannot target social entities (u:*/dm:*/room:*)",
                    );
                }
                let github_secret = params
                    .get("github_secret")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());

                let cfg = WebhookConfig {
                    hook_token: hook_token.trim().to_string(),
                    target_entity: target_entity.trim().to_string(),
                    github_secret,
                    created_at_ms: now_ms(),
                };
                if let Err(e) = self.storage.register_webhook(&cfg) {
                    return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                }
                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({
                        "hook_token": cfg.hook_token,
                        "target_entity": cfg.target_entity,
                        "has_github_secret": cfg.github_secret.is_some(),
                    })),
                    None,
                )
            }

            "add_tombstone" => {
                let Some(kind) = params.get("kind").and_then(|v| v.as_str()) else {
                    return AdminResult::err(req_id, action, "INVALID_PARAMS", "missing 'kind'");
                };
                let Some(target_id) = params.get("target_id").and_then(|v| v.as_str()) else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'target_id'",
                    );
                };
                if !matches!(kind, "entity" | "message" | "msg") {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "kind must be 'entity' or 'message'",
                    );
                }
                let deleted_at_ms = params
                    .get("deleted_at_ms")
                    .and_then(|v| v.as_i64())
                    .unwrap_or_else(now_ms);
                let rec = TombstoneRecord {
                    kind: kind.to_string(),
                    target_id: target_id.to_string(),
                    deleted_at_ms,
                };
                let all_tombs = match self.storage.apply_tombstones(&[rec.clone()]) {
                    Ok(t) => t,
                    Err(e) => return AdminResult::err(req_id, action, "STORAGE_ERROR", e),
                };
                let updated = {
                    let mut guard = self.manifest.write().await;
                    guard.tombstones = all_tombs;
                    guard.epoch = guard.epoch.saturating_add(1);
                    guard.updated_at_ms = now_ms();
                    sign_manifest(&self.cluster_secret, &mut guard);
                    if let Err(e) = self.storage.save_manifest(&guard) {
                        return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                    }
                    guard.clone()
                };
                self.broadcast_topology(&updated).await;
                self.spawn_sync_manifest_to_peers(updated.clone());
                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({
                        "kind": rec.kind,
                        "target_id": rec.target_id,
                        "epoch": updated.epoch,
                    })),
                    Some(updated),
                )
            }

            "set_entity_pin" => {
                let Some(entity_id) = params.get("entity_id").and_then(|v| v.as_str()) else {
                    return AdminResult::err(
                        req_id,
                        action,
                        "INVALID_PARAMS",
                        "missing 'entity_id'",
                    );
                };
                let pin_verifier_hash = if let Some(v) = params.get("pin_verifier_hash") {
                    v.as_str()
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                } else if let Some(pin) = params.get("access_pin").and_then(|v| v.as_str()) {
                    if pin.is_empty() {
                        None
                    } else {
                        let tok = derive_access_pin_token(entity_id, pin);
                        Some(derive_pin_verifier_hash(&tok))
                    }
                } else {
                    None
                };

                let updated = {
                    let mut guard = self.manifest.write().await;
                    guard.entities.insert(
                        entity_id.to_string(),
                        EntityConfig {
                            pin_verifier_hash: pin_verifier_hash.clone(),
                        },
                    );
                    guard.epoch = guard.epoch.saturating_add(1);
                    guard.updated_at_ms = now_ms();
                    sign_manifest(&self.cluster_secret, &mut guard);
                    if let Err(e) = self.storage.save_manifest(&guard) {
                        return AdminResult::err(req_id, action, "STORAGE_ERROR", e);
                    }
                    guard.clone()
                };
                self.broadcast_topology(&updated).await;
                self.spawn_sync_manifest_to_peers(updated.clone());
                AdminResult::ok(
                    req_id,
                    action,
                    Some(serde_json::json!({
                        "entity_id": entity_id,
                        "pin_enabled": pin_verifier_hash.is_some(),
                        "epoch": updated.epoch,
                    })),
                    Some(updated),
                )
            }

            other => {
                let msg = format!("unsupported admin action '{other}'");
                AdminResult::err(req_id, action, "UNKNOWN_ACTION", msg)
            }
        }
    }

    async fn sync_manifest_to_peers_now(&self, manifest: &ClusterManifest) {
        for node in &manifest.nodes {
            if node.node_id == self.node_id {
                continue;
            }
            if matches!(node.state, NodeState::Idle | NodeState::Retired) {
                continue;
            }
            if let Ok(mut client) = CloudPeerClient::connect(
                node,
                &self.node_id,
                &self.cluster_secret,
                manifest.epoch,
            )
            .await
            {
                let _ = client.sync_manifest(manifest).await;
                let _ = client.close().await;
            }
        }
    }

    fn spawn_sync_manifest_to_peers(self: &Arc<Self>, manifest: ClusterManifest) {
        let cluster = Arc::clone(self);
        tokio::spawn(async move {
            cluster.sync_manifest_to_peers_now(&manifest).await;
        });
    }

    fn spawn_drain_handoff(
        self: &Arc<Self>,
        target_node: NodeDescriptor,
        draining_manifest: ClusterManifest,
    ) {
        if self
            .drain_in_progress
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let cluster = Arc::clone(self);
        tokio::spawn(async move {
            let res = cluster
                .execute_drain_handoff(&target_node, &draining_manifest)
                .await;
            cluster.drain_in_progress.store(false, Ordering::SeqCst);
            if let Err(err) = res {
                let mut guard = cluster.last_drain_status.write().await;
                *guard = Some(DrainStatus {
                    target_node_id: target_node.node_id.clone(),
                    envelopes_handed_off: 0,
                    states_handed_off: 0,
                    bundles_handed_off: 0,
                    finished_at_ms: Some(now_ms()),
                    error: Some(err),
                });
            }
        });
    }

    async fn execute_drain_handoff(
        self: &Arc<Self>,
        target_node: &NodeDescriptor,
        draining_manifest: &ClusterManifest,
    ) -> Result<(), String> {
        let mut last_err = String::new();
        for attempt in 0..5u32 {
            if attempt > 0 {
                let delay_ms = 200u64 << (attempt - 1);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            match self
                .try_drain_handoff_once(target_node, draining_manifest)
                .await
            {
                Ok(status) => {
                    *self.last_drain_status.write().await = Some(status);
                    return Ok(());
                }
                Err(e) => {
                    last_err = e;
                }
            }
        }
        Err(format!(
            "drain handoff to '{}' failed after retries: {last_err}",
            target_node.node_id
        ))
    }

    async fn try_drain_handoff_once(
        self: &Arc<Self>,
        target_node: &NodeDescriptor,
        draining_manifest: &ClusterManifest,
    ) -> Result<DrainStatus, String> {
        let mut client = CloudPeerClient::connect(
            target_node,
            &self.node_id,
            &self.cluster_secret,
            draining_manifest.epoch,
        )
        .await?;

        // 1. Sync draining manifest (epoch + 1) to new_node first.
        client.sync_manifest(draining_manifest).await?;

        // 2. Snapshot unsettled envelopes, state tracks, and unreleased bundles off the Tokio worker.
        let st_drain = Arc::clone(&self.storage);
        let drain_now = now_ms();
        let (envelopes, states, bundles) =
            tokio::task::spawn_blocking(move || st_drain.list_unsettled_for_drain(drain_now))
                .await
                .map_err(|e| format!("drain snapshot join error: {e}"))??;

        let mut env_count = 0usize;
        for mut env in envelopes {
            env.drain_handoff = true;
            env.req_id = format!("drain_{}_{}", self.node_id, env.msg_id);
            let ack = client.handoff_envelope(&env).await?;
            match ack.status.as_str() {
                "CLOUD_STORED" | "DUPLICATE" => {
                    env_count += 1;
                }
                "REJECTED" if ack.error_code.as_deref() == Some("TOMBSTONED") => {
                    // Already tombstoned on target; safe to skip.
                }
                other => {
                    return Err(format!(
                        "handoff envelope '{}' failed with status '{}': {:?}",
                        env.msg_id, other, ack.error_code
                    ));
                }
            }
        }

        let mut state_count = 0usize;
        for st in states {
            client.send_state_update(&st).await?;
            state_count += 1;
        }
        if state_count > 0 {
            // Barrier ensures target processed and committed every preceding state update.
            client.ping_barrier(1).await?;
        }

        let mut bundle_count = 0usize;
        for (meta, bin_path) in bundles {
            client.handoff_bundle(&meta, &bin_path).await?;
            bundle_count += 1;
        }

        // 2.5. Flush local social meta_oplog & pending replications to target_node before flipping IDLE
        if let Some(social_st) = self.social_storage.get() {
            let mut target_supports_v2 = true;
            let mut after_seq = 0u64;
            loop {
                let ss_ops = Arc::clone(social_st);
                let ops = tokio::task::spawn_blocking(move || ss_ops.list_meta_ops_after(after_seq, 128))
                    .await
                    .map_err(|e| format!("social drain ops join error: {e}"))??;
                if ops.is_empty() {
                    break;
                }
                let batch_len = ops.len();
                for op in ops {
                    after_seq = after_seq.max(op.op_seq);
                    let ar = client
                        .call_admin("social_apply_meta_op", serde_json::json!({ "op": op }))
                        .await?;
                    if !ar.ok {
                        if ar.error_code.as_deref() == Some("UNKNOWN_ACTION") {
                            target_supports_v2 = false;
                            break;
                        }
                        return Err(format!(
                            "social meta drain handoff failed: {:?} {:?}",
                            ar.error_code, ar.error_message
                        ));
                    }
                }
                if !target_supports_v2 || batch_len < 128 {
                    break;
                }
            }
            if target_supports_v2 {
                let ss_pend = Arc::clone(social_st);
                let target_nid = target_node.node_id.clone();
                if let Ok(Ok(pending)) = tokio::task::spawn_blocking(move || {
                    ss_pend.list_pending_replications_for_peer(&target_nid, 256)
                })
                .await
                {
                    for (full_key, op) in pending {
                        let ar = client
                            .call_admin("social_apply_meta_op", serde_json::json!({ "op": op }))
                            .await?;
                        if ar.ok {
                            let ss_rm = Arc::clone(social_st);
                            let fk = full_key;
                            let _ = tokio::task::spawn_blocking(move || ss_rm.remove_pending_replication(&fk)).await;
                        }
                    }
                }
            }
        }

        // 2.6. Flush local domain_meta_oplog to target_node before flipping IDLE (tolerates v2 peer UNKNOWN_ACTION)
        if let Some(tenant_st) = self.tenant_storage.get() {
            let mut after_seq = 0u64;
            let mut target_supports_v3 = true;
            loop {
                let ts_pull = Arc::clone(tenant_st);
                let pull_res = tokio::task::spawn_blocking(move || ts_pull.pull_domain_meta_ops(after_seq, 256 * 1024))
                    .await
                    .map_err(|e| format!("domain drain pull join error: {e}"))??;
                match pull_res {
                    crate::tenant_storage::PullDomainMetaOutcome::Ops { ops, has_more, .. } => {
                        if ops.is_empty() {
                            break;
                        }
                        for op in ops {
                            after_seq = after_seq.max(op.seq);
                            let ar = client
                                .call_admin("domain_apply_meta_op", serde_json::json!({ "op": op }))
                                .await?;
                            if !ar.ok {
                                if ar.error_code.as_deref() == Some("UNKNOWN_ACTION") {
                                    target_supports_v3 = false;
                                    break;
                                }
                                return Err(format!(
                                    "domain meta drain handoff failed: {:?} {:?}",
                                    ar.error_code, ar.error_message
                                ));
                            }
                        }
                        if !target_supports_v3 || !has_more {
                            break;
                        }
                    }
                    crate::tenant_storage::PullDomainMetaOutcome::SnapshotRequired {
                        latest_seq,
                        chunks,
                        ..
                    } => {
                        for chunk in chunks {
                            let ar = client
                                .call_admin(
                                    "domain_apply_snapshot_chunk",
                                    serde_json::json!({ "chunk": chunk }),
                                )
                                .await?;
                            if !ar.ok {
                                if ar.error_code.as_deref() == Some("UNKNOWN_ACTION") {
                                    target_supports_v3 = false;
                                    break;
                                }
                                return Err(format!(
                                    "domain snapshot drain handoff failed: {:?} {:?}",
                                    ar.error_code, ar.error_message
                                ));
                            }
                        }
                        if target_supports_v3 {
                            after_seq = latest_seq;
                        }
                        break;
                    }
                }
            }
            if target_supports_v3 && after_seq > 0 {
                let _ = tenant_st.clear_pending_repl(&target_node.node_id, after_seq);
            }
        }

        // 3. 100% verified: build signed IDLE manifest at epoch + 1, push to target_node and all
        //    active peer clouds FIRST, and only flip local state to IDLE once peer sync completes.
        //    When acquiring the write lock, if a concurrent manifest update bumped `guard.epoch`
        //    in the meantime (e.g. add_node/set_entity_pin/add_tombstone), never overwrite `guard`
        //    with the stale snapshot; instead preserve latest `guard`, set self = Idle, bump epoch,
        //    re-sign, save, and schedule a follow-up peer sync.
        let (mut idle_manifest, base_epoch) = {
            let cur = self.manifest.read().await;
            let base_epoch = cur.epoch;
            let mut next = cur.clone();
            for n in next.nodes.iter_mut() {
                if n.node_id == self.node_id {
                    n.state = NodeState::Idle;
                }
            }
            next.epoch = next.epoch.saturating_add(1);
            next.updated_at_ms = now_ms();
            sign_manifest(&self.cluster_secret, &mut next);
            (next, base_epoch)
        };

        client.sync_manifest(&idle_manifest).await?;
        let _ = client.close().await;
        self.sync_manifest_to_peers_now(&idle_manifest).await;

        let mut needs_resync = false;
        {
            let mut guard = self.manifest.write().await;
            if guard.epoch == base_epoch {
                *guard = idle_manifest.clone();
                self.storage.save_manifest(&guard)?;
            } else {
                for n in guard.nodes.iter_mut() {
                    if n.node_id == self.node_id {
                        n.state = NodeState::Idle;
                    }
                }
                guard.epoch = guard.epoch.max(idle_manifest.epoch).saturating_add(1);
                guard.updated_at_ms = now_ms();
                sign_manifest(&self.cluster_secret, &mut guard);
                self.storage.save_manifest(&guard)?;
                idle_manifest = guard.clone();
                needs_resync = true;
            }
        }

        if needs_resync {
            self.spawn_sync_manifest_to_peers(idle_manifest.clone());
        }

        self.broadcast_topology(&idle_manifest).await;
        self.broadcast_drain_notice(&DrainNotice {
            node_id: self.node_id.clone(),
            node_state: NodeState::Idle,
            epoch: idle_manifest.epoch,
            replacement_nodes: vec![target_node.clone()],
            reconnect_jitter_ms: 100,
        })
        .await;

        Ok(DrainStatus {
            target_node_id: target_node.node_id.clone(),
            envelopes_handed_off: env_count,
            states_handed_off: state_count,
            bundles_handed_off: bundle_count,
            finished_at_ms: Some(now_ms()),
            error: None,
        })
    }
}

fn select_drain_target(
    nodes: &[NodeDescriptor],
    old_node_id: &str,
    requested_target_id: Option<&str>,
) -> Option<NodeDescriptor> {
    if let Some(tid) = requested_target_id {
        return nodes
            .iter()
            .find(|n| n.node_id == tid && n.node_id != old_node_id && n.state == NodeState::Active)
            .cloned();
    }
    nodes
        .iter()
        .filter(|n| n.node_id != old_node_id && n.state == NodeState::Active)
        .max_by_key(|n| n.priority)
        .cloned()
}

fn format_endpoint_addr(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{trimmed}]:{port}")
    } else {
        format!("{trimmed}:{port}")
    }
}

fn validate_node_descriptor(node: &NodeDescriptor) -> Result<(), String> {
    if node.node_id.trim().is_empty() {
        return Err("node_id cannot be empty".to_string());
    }
    if node.endpoints.is_empty() {
        return Err(format!("node '{}' must have at least one endpoint", node.node_id));
    }
    let sha = node.cert_sha256.trim();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!(
            "node '{}' cert_sha256 must be 64 hex chars",
            node.node_id
        ));
    }
    for ep in &node.endpoints {
        if ep.host.trim().is_empty() || ep.port == 0 {
            return Err(format!(
                "node '{}' endpoint host must be non-empty and port > 0",
                node.node_id
            ));
        }
        if let Some(ref sni) = ep.servername {
            if sni.trim().is_empty() {
                return Err(format!(
                    "node '{}' endpoint servername cannot be empty when specified",
                    node.node_id
                ));
            }
        }
    }
    if let Some(ref rr) = node.remote_relay {
        if rr.port == 0 {
            return Err(format!(
                "node '{}' remote_relay.port must be > 0",
                node.node_id
            ));
        }
        if rr.sni.trim().is_empty() {
            return Err(format!(
                "node '{}' remote_relay.sni cannot be empty",
                node.node_id
            ));
        }
        let rr_sha = rr.cert_sha256.trim();
        if rr_sha.len() != 64 || !rr_sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!(
                "node '{}' remote_relay.cert_sha256 must be 64 hex chars",
                node.node_id
            ));
        }
    }
    Ok(())
}

fn upsert_node_in_list(nodes: &mut Vec<NodeDescriptor>, incoming: NodeDescriptor) {
    if let Some(existing) = nodes.iter_mut().find(|n| n.node_id == incoming.node_id) {
        *existing = incoming;
    } else {
        nodes.push(incoming);
    }
}

/// Pinned-TLS `role="cloud_peer"` client for node-to-node topology sync and drain handoff.
pub struct CloudPeerClient {
    stream: TlsStream<TcpStream>,
}

impl CloudPeerClient {
    pub async fn connect(
        target: &NodeDescriptor,
        self_node_id: &str,
        cluster_secret: &str,
        known_epoch: u64,
    ) -> Result<Self, String> {
        let tls_cfg = build_pinned_tls_client_config(&target.cert_sha256)?;
        let connector = TlsConnector::from(tls_cfg);

        let mut last_err = String::from("no endpoints available");
        for ep in &target.endpoints {
            let addr = format_endpoint_addr(&ep.host, ep.port);
            let tcp = match timeout(PEER_IO_TIMEOUT, TcpStream::connect(&addr)).await {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => {
                    last_err = format!("tcp connect {addr} failed: {e}");
                    continue;
                }
                Err(_) => {
                    last_err = format!("tcp connect {addr} timed out");
                    continue;
                }
            };
            let _ = tcp.set_nodelay(true);

            let trimmed_host = ep.host.trim();
            let fallback_host = trimmed_host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(trimmed_host);
            let sni_host = ep
                .servername
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_host);
            let server_name = ServerName::try_from(sni_host.to_string())
                .map_err(|e| format!("invalid endpoint servername/host '{}': {e}", sni_host))?;

            let mut tls = match timeout(PEER_IO_TIMEOUT, connector.connect(server_name, tcp)).await {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => {
                    last_err = format!("tls handshake {addr} failed: {e}");
                    continue;
                }
                Err(_) => {
                    last_err = format!("tls handshake {addr} timed out");
                    continue;
                }
            };

            timeout(PEER_IO_TIMEOUT, async {
                tls.write_all(MAGIC_PREAMBLE).await?;
                tls.flush().await
            })
            .await
            .map_err(|_| "preamble write timed out".to_string())?
            .map_err(|e| format!("preamble write error: {e}"))?;

            let mut client = Self { stream: tls };

            let hello: ServerHello = client.read_expected_json(FRAME_SERVER_HELLO).await?;
            let ts = now_ms();
            let hmac = compute_auth_hmac(
                cluster_secret,
                &hello.challenge,
                self_node_id,
                self_node_id,
                "cloud_peer",
                ts,
            );
            let auth = ClientAuth {
                protocol: PROTOCOL_VERSION.to_string(),
                peer_id: self_node_id.to_string(),
                machine_id: self_node_id.to_string(),
                role: "cloud_peer".to_string(),
                timestamp_ms: ts,
                hmac,
                subscribed_entities: Vec::new(),
                access_tokens: BTreeMap::new(),
                known_epoch,
            };
            client.write_json(FRAME_CLIENT_AUTH, &auth).await?;

            let auth_ok: AuthOk = client.read_expected_json(FRAME_AUTH_OK).await?;
            if !auth_ok.ok {
                return Err("peer rejected cloud_peer auth".to_string());
            }
            return Ok(client);
        }

        Err(last_err)
    }

    pub async fn sync_manifest(&mut self, manifest: &ClusterManifest) -> Result<(), String> {
        let res = self
            .call_admin("sync_manifest", serde_json::json!({ "manifest": manifest }))
            .await?;
        if !res.ok {
            return Err(format!(
                "sync_manifest rejected: {:?} {:?}",
                res.error_code, res.error_message
            ));
        }
        Ok(())
    }

    pub async fn call_admin(
        &mut self,
        action: &str,
        params: serde_json::Value,
    ) -> Result<AdminResult, String> {
        let req_id = format!("peer_admin_{}_{}", action, crate::crypto::random_hex(6));
        let ctrl = AdminControl {
            req_id,
            action: action.to_string(),
            params: Some(params),
            payload: None,
            extra: serde_json::Map::new(),
        };
        self.write_json(FRAME_ADMIN_CONTROL, &ctrl).await?;
        self.read_expected_json(FRAME_ADMIN_RESULT).await
    }

    pub async fn handoff_envelope(&mut self, env: &RelayEnvelope) -> Result<EnvelopeAck, String> {
        self.write_json(FRAME_RELAY_ENVELOPE, env).await?;
        self.read_expected_json(FRAME_ENVELOPE_ACK).await
    }

    pub async fn send_state_update(&mut self, st: &StateTrackUpdate) -> Result<(), String> {
        self.write_json(FRAME_STATE_TRACK_UPDATE, st).await
    }

    pub async fn ping_barrier(&mut self, seq: u64) -> Result<PongFrame, String> {
        let ping = PingFrame {
            seq,
            client_ts_ms: now_ms(),
        };
        self.write_json(FRAME_PING, &ping).await?;
        self.read_expected_json(FRAME_PONG).await
    }

    pub async fn handoff_bundle(
        &mut self,
        meta: &crate::protocol::BundleMeta,
        bin_path: &std::path::Path,
    ) -> Result<(), String> {
        let init = BundleUploadInit {
            req_id: format!("drain_bundle_init_{}", meta.bundle_id),
            bundle_id: meta.bundle_id.clone(),
            bundle_sha256: meta.bundle_sha256.clone(),
            total_bytes: meta.total_bytes,
            target_entity: meta.target_entity.clone(),
            expected_receivers: meta.expected_receivers.clone(),
            ttl_sec: meta.ttl_sec,
            access_token: None,
            namespace: None,
        };
        self.write_json(FRAME_BUNDLE_UPLOAD_INIT, &init).await?;
        let init_res: BundleComplete = self.read_expected_json(FRAME_BUNDLE_COMPLETE).await?;

        match init_res.status.as_deref() {
            Some("ALREADY_EXISTS") => {}
            Some("READY_TO_STREAM") => {
                let mut file = File::open(bin_path)
                    .await
                    .map_err(|e| format!("open bundle '{}' failed: {e}", bin_path.display()))?;
                let mut buf = vec![0u8; BUNDLE_CHUNK_BYTES];
                let mut offset = 0u64;
                loop {
                    let n = file
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("read bundle '{}' failed: {e}", bin_path.display()))?;
                    if n == 0 {
                        break;
                    }
                    let hdr = BundleChunkHeader {
                        bundle_id: meta.bundle_id.clone(),
                        offset,
                        namespace: None,
                    };
                    let frame = encode_hybrid_frame(FRAME_BUNDLE_CHUNK, &hdr, &buf[..n])?;
                    self.write_raw(&frame).await?;
                    offset += n as u64;
                }
                let finish = BundleComplete {
                    req_id: format!("drain_bundle_fin_{}", meta.bundle_id),
                    bundle_id: meta.bundle_id.clone(),
                    finish: Some(true),
                    ..Default::default()
                };
                self.write_json(FRAME_BUNDLE_COMPLETE, &finish).await?;
                let done: BundleComplete = self.read_expected_json(FRAME_BUNDLE_COMPLETE).await?;
                if done.status.as_deref() != Some("STORED") {
                    return Err(format!(
                        "bundle '{}' handoff failed: {:?} {:?}",
                        meta.bundle_id, done.error_code, done.error_message
                    ));
                }
            }
            other => {
                return Err(format!(
                    "unexpected bundle init status for '{}': {:?} {:?}",
                    meta.bundle_id, other, init_res.error_message
                ));
            }
        }

        // Preserve any partial release ACKs already recorded on old node.
        for acked in &meta.acked_receivers {
            let rel = BundleReleaseAck {
                req_id: None,
                bundle_id: meta.bundle_id.clone(),
                receiver_peer: acked.clone(),
                namespace: None,
            };
            self.write_json(FRAME_BUNDLE_RELEASE_ACK, &rel).await?;
        }
        Ok(())
    }

    pub async fn close(mut self) -> Result<(), String> {
        let _ = timeout(Duration::from_secs(2), self.stream.shutdown()).await;
        Ok(())
    }

    async fn write_raw(&mut self, bytes: &[u8]) -> Result<(), String> {
        timeout(PEER_IO_TIMEOUT, async {
            self.stream.write_all(bytes).await?;
            self.stream.flush().await
        })
        .await
        .map_err(|_| "peer write timed out".to_string())?
        .map_err(|e| format!("peer write error: {e}"))
    }

    async fn write_json<T: Serialize>(&mut self, frame_type: u8, val: &T) -> Result<(), String> {
        let frame = encode_json_frame(frame_type, val)?;
        self.write_raw(&frame).await
    }

    async fn read_expected_json<T: serde::de::DeserializeOwned>(
        &mut self,
        expected_type: u8,
    ) -> Result<T, String> {
        loop {
            let maybe = timeout(PEER_IO_TIMEOUT, read_frame(&mut self.stream))
                .await
                .map_err(|_| format!("timeout waiting for frame 0x{expected_type:02x}"))?
                .map_err(|e| format!("peer read error: {e}"))?;
            let Some((ft, payload)) = maybe else {
                return Err(format!(
                    "peer closed connection before frame 0x{expected_type:02x}"
                ));
            };
            if ft == expected_type {
                return serde_json::from_slice(&payload).map_err(|e| {
                    format!("invalid JSON for frame 0x{expected_type:02x}: {e}")
                });
            }
            if ft == FRAME_ERROR_FRAME {
                let text = String::from_utf8_lossy(&payload);
                return Err(format!("peer error frame: {text}"));
            }
            // Ignore unsolicited async broadcasts (presence/topology/drain) during peer RPC.
            if matches!(
                ft,
                FRAME_PEER_PRESENCE | FRAME_TOPOLOGY_UPDATE | FRAME_DRAIN_NOTICE
            ) {
                continue;
            }
            return Err(format!(
                "unexpected frame 0x{ft:02x} while expecting 0x{expected_type:02x}"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::EndpointDescriptor;

    #[test]
    fn formats_ipv4_and_ipv6_endpoint_addrs() {
        assert_eq!(format_endpoint_addr("127.0.0.1", 19443), "127.0.0.1:19443");
        assert_eq!(format_endpoint_addr("::1", 19443), "[::1]:19443");
        assert_eq!(format_endpoint_addr("[::1]", 19443), "[::1]:19443");
        assert_eq!(
            format_endpoint_addr("2001:db8::1", 443),
            "[2001:db8::1]:443"
        );
    }

    #[test]
    fn selects_highest_priority_active_drain_target() {
        let mk = |id: &str, state: NodeState, priority: u32| NodeDescriptor {
            node_id: id.to_string(),
            endpoints: vec![EndpointDescriptor {
                host: "127.0.0.1".to_string(),
                port: 19443,
                high_bandwidth: false,
                servername: None,
            }],
            cert_sha256: "a".repeat(64),
            state,
            priority,
            remote_relay: None,
        };
        let nodes = vec![
            mk("n1", NodeState::Active, 100),
            mk("n2", NodeState::Active, 50),
            mk("n3", NodeState::Active, 200),
            mk("n4", NodeState::Idle, 999),
        ];
        assert_eq!(
            select_drain_target(&nodes, "n1", None).unwrap().node_id,
            "n3"
        );
        assert_eq!(
            select_drain_target(&nodes, "n1", Some("n2")).unwrap().node_id,
            "n2"
        );
        assert!(select_drain_target(&nodes, "n1", Some("n4")).is_none());
        assert!(select_drain_target(&nodes, "n1", Some("n1")).is_none());
        let only_self = vec![mk("n1", NodeState::Active, 100), mk("n4", NodeState::Idle, 200)];
        assert!(select_drain_target(&only_self, "n1", None).is_none());
    }
}
