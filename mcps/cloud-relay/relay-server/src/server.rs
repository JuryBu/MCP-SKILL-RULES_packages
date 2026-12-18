use std::collections::BTreeMap;
use std::future::Future;
use std::io::SeekFrom;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

use crate::cluster::ClusterManager;
use crate::config::ServerConfig;
use crate::crypto::{random_hex, verify_auth_hmac};
use crate::domain_crypto::ensure_node_ed25519_key;
use crate::domain_service::DomainService;
use crate::protocol::{
    decode_hybrid_payload, encode_hybrid_frame, encode_json_frame, now_ms, read_frame,
    read_frame_with_limit, AdminControl, AdminResult, AuthOk, BundleChunkHeader, BundleComplete,
    BundleDownloadReq, BundleDownloadResHeader, BundleMeta, BundleReleaseAck, BundleUploadInit,
    ClientAuth, ClusterManifest, EnvelopeAck, ErrorFrame, NodeState, PingFrame, PongFrame,
    RangeSyncReq, RelayEnvelope, ServerHello, StateTrackUpdate, AUTH_TIMESTAMP_WINDOW_MS,
    BUNDLE_CHUNK_BYTES, FRAME_ADMIN_CONTROL, FRAME_ADMIN_RESULT, FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK,
    FRAME_BUNDLE_COMPLETE, FRAME_BUNDLE_DOWNLOAD_REQ, FRAME_BUNDLE_DOWNLOAD_RES,
    FRAME_BUNDLE_RELEASE_ACK, FRAME_BUNDLE_UPLOAD_INIT, FRAME_CLIENT_AUTH, FRAME_ENVELOPE_ACK,
    FRAME_ERROR_FRAME, FRAME_PING, FRAME_PONG, FRAME_RANGE_SYNC_REQ, FRAME_RANGE_SYNC_RES,
    FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO, FRAME_STATE_TRACK_UPDATE, FRAME_TOPOLOGY_UPDATE,
    MAGIC_PREAMBLE, PROTOCOL_VERSION,
};
use crate::social_protocol::{is_social_entity, MAGIC_PREAMBLE_V2};
use crate::social_service::SocialService;
use crate::social_storage::SocialStorage;
use crate::storage::{BundleInitOutcome, BundleReleaseOutcome, RelayStorage, StoreEnvelopeOutcome};
use crate::tenant_storage::TenantStorage;
use crate::tls_cert::{build_tls_server_config, ensure_certificate, LoadedCert};
use crate::webhook::handle_http_connection;

const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const PREAMBLE_TIMEOUT: Duration = Duration::from_secs(5);
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const GLOBAL_PRE_AUTH_CONNS: usize = 48;
const GLOBAL_OWNER_RANGE_SYNC_CONCURRENCY: usize = 4;
const MAX_CLIENT_TOMBSTONES_PER_SYNC: usize = 256;

async fn shutdown_with_timeout<W: tokio::io::AsyncWrite + Unpin>(writer: &mut W) {
    let _ = timeout(SHUTDOWN_TIMEOUT, writer.shutdown()).await;
}

pub struct ServerState {
    pub config: ServerConfig,
    pub cert: LoadedCert,
    pub tls_acceptor: TlsAcceptor,
    pub storage: Arc<RelayStorage>,
    pub cluster: Arc<ClusterManager>,
    pub social: Arc<SocialService>,
    pub domain: Arc<DomainService>,
    pub global_pre_auth_sem: Arc<tokio::sync::Semaphore>,
    pub owner_range_sync_sem: Arc<tokio::sync::Semaphore>,
}

pub struct RelayServer {
    listener: TcpListener,
    local_addr: SocketAddr,
    state: Arc<ServerState>,
}

impl RelayServer {
    pub async fn bind(config: ServerConfig) -> Result<Self, String> {
        let san_hosts = config.san_hosts();
        let cert = ensure_certificate(&config.data_dir, &config.node_id, &san_hosts)?;
        let tls_cfg = build_tls_server_config(&cert)?;
        let tls_acceptor = TlsAcceptor::from(tls_cfg);

        let listener = TcpListener::bind(config.listen)
            .await
            .map_err(|e| format!("failed to bind {}: {e}", config.listen))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read local_addr: {e}"))?;

        let storage = Arc::new(RelayStorage::open(
            &config.data_dir,
            &config.node_id,
            config.ttl_days,
            config.max_disk_mb,
        )?);
        let cluster = ClusterManager::init(&config, local_addr, &cert, Arc::clone(&storage))?;
        let social_storage = Arc::new(SocialStorage::open(
            &config.data_dir,
            &config.node_id,
            config.social_retention_days,
            config.social_max_disk_mb.saturating_mul(1024 * 1024),
            config.owner_ed25519_pk.as_deref(),
        )?);
        let compact_mutex = Arc::new(std::sync::Mutex::new(()));
        storage.set_compact_mutex(Arc::clone(&compact_mutex));
        social_storage.set_compact_mutex(Arc::clone(&compact_mutex));
        cluster.set_social_storage(Arc::clone(&social_storage));
        let social = SocialService::new(
            social_storage,
            Arc::clone(&cluster),
            config.cluster_secret.clone(),
            config.ttl_days,
            config.mixed_rooms_enabled,
        );
        let node_key = ensure_node_ed25519_key(&config.data_dir)?;
        let tenant_storage = Arc::new(TenantStorage::open(
            &config.data_dir,
            &config.node_id,
            config.social_retention_days,
            config.tenant_default_quota_mb.saturating_mul(1024 * 1024),
            config.guest_pool_quota_mb.saturating_mul(1024 * 1024),
            config.domain_root_pk.as_deref(),
            compact_mutex,
        )?);
        cluster.set_tenant_storage(Arc::clone(&tenant_storage));
        let domain = DomainService::new(
            tenant_storage,
            Arc::clone(&social),
            Arc::clone(&cluster),
            node_key,
            config.cluster_secret.clone(),
            cert.cert_sha256.clone(),
            config.disable_v1_admin_write,
        );

        let state = Arc::new(ServerState {
            config,
            cert,
            tls_acceptor,
            storage,
            cluster,
            social,
            domain,
            global_pre_auth_sem: Arc::new(tokio::sync::Semaphore::new(GLOBAL_PRE_AUTH_CONNS)),
            owner_range_sync_sem: Arc::new(tokio::sync::Semaphore::new(
                GLOBAL_OWNER_RANGE_SYNC_CONCURRENCY,
            )),
        });

        Ok(Self {
            listener,
            local_addr,
            state,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn state(&self) -> Arc<ServerState> {
        Arc::clone(&self.state)
    }

    pub async fn run_until<F>(self, shutdown: F) -> Result<(), String>
    where
        F: Future<Output = ()>,
    {
        self.state.cluster.resume_drain_if_needed().await;

        let (bg_stop_tx, bg_stop_rx) = tokio::sync::watch::channel(false);

        // Task 1: Periodic GC (offloaded to spawn_blocking so Tokio workers never stall)
        let gc_storage = Arc::clone(&self.state.storage);
        let gc_social_storage = Arc::clone(&self.state.social.storage);
        let gc_tenant_storage = Arc::clone(&self.state.domain.storage);
        let gc_interval = Duration::from_secs(self.state.config.gc_interval_secs);
        let mut gc_stop = bg_stop_rx.clone();
        let gc_handle = tokio::spawn(async move {
            // Startup grace so reconnecting bridges settle before initial GC/compaction.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(15)) => {}
                _ = gc_stop.changed() => return,
            }
            let st = Arc::clone(&gc_storage);
            let _ = tokio::task::spawn_blocking(move || st.run_gc(now_ms())).await;
            let ss = Arc::clone(&gc_social_storage);
            let _ = tokio::task::spawn_blocking(move || ss.run_gc_blocking(now_ms())).await;
            let ts = Arc::clone(&gc_tenant_storage);
            let _ = tokio::task::spawn_blocking(move || ts.run_gc_blocking(now_ms())).await;
            let mut ticker = tokio::time::interval(gc_interval);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        let st = Arc::clone(&gc_storage);
                        let _ = tokio::task::spawn_blocking(move || st.run_gc(now_ms())).await;
                        let ss = Arc::clone(&gc_social_storage);
                        let _ = tokio::task::spawn_blocking(move || ss.run_gc_blocking(now_ms())).await;
                        let ts = Arc::clone(&gc_tenant_storage);
                        let _ = tokio::task::spawn_blocking(move || ts.run_gc_blocking(now_ms())).await;
                    }
                    _ = gc_stop.changed() => {
                        break;
                    }
                }
            }
        });

        // Task 2: Dedicated bidirectional social + domain anti-entropy loop (initial 2s + 30s interval)
        let ae_social = Arc::clone(&self.state.social);
        let ae_domain = Arc::clone(&self.state.domain);
        let mut ae_stop = bg_stop_rx.clone();
        let ae_handle = tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = ae_stop.changed() => return,
            }
            ae_social.run_anti_entropy_tick().await;
            ae_domain.run_domain_anti_entropy_tick().await;
            let mut ticker = tokio::time::interval(Duration::from_secs(30));
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        ae_social.run_anti_entropy_tick().await;
                        ae_domain.run_domain_anti_entropy_tick().await;
                    }
                    _ = ae_stop.changed() => {
                        break;
                    }
                }
            }
        });

        // Task 3: Topology & Drain event forwarding to v2 social clients (recovers cleanly from RecvError::Lagged)
        let ev_social = Arc::clone(&self.state.social);
        let ev_cluster = Arc::clone(&self.state.cluster);
        let mut topo_rx = self.state.cluster.subscribe_topology_events();
        let mut drain_rx = self.state.cluster.subscribe_drain_events();
        let mut ev_stop = bg_stop_rx;
        let ev_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    res = topo_rx.recv() => match res {
                        Ok(manifest) => {
                            ev_social.broadcast_public_topology(&manifest).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let latest = ev_cluster.current_manifest().await;
                            ev_social.broadcast_public_topology(&latest).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    },
                    res = drain_rx.recv() => match res {
                        Ok(notice) => {
                            ev_social.broadcast_sanitized_drain_notice(&notice).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let latest = ev_cluster.current_manifest().await;
                            ev_social.broadcast_public_topology(&latest).await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    },
                    _ = ev_stop.changed() => {
                        break;
                    }
                }
            }
        });

        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => {
                    break;
                }
                accepted = self.listener.accept() => {
                    match accepted {
                        Ok((tcp, peer_addr)) => {
                            let _ = tcp.set_nodelay(true);
                            let st = Arc::clone(&self.state);
                            tokio::spawn(async move {
                                handle_connection(st, tcp, peer_addr).await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }

        let _ = bg_stop_tx.send(true);
        let _ = gc_handle.await;
        let _ = ae_handle.await;
        let _ = ev_handle.await;
        Ok(())
    }
}

async fn handle_connection(state: Arc<ServerState>, tcp: TcpStream, peer_addr: SocketAddr) {
    let Ok(pre_auth_permit) = state.global_pre_auth_sem.clone().try_acquire_owned() else {
        drop(tcp);
        return;
    };

    let mut tls_stream =
        match timeout(TLS_HANDSHAKE_TIMEOUT, state.tls_acceptor.accept(tcp)).await {
            Ok(Ok(s)) => s,
            _ => return, // Silent close on TLS handshake error or non-TLS probe
        };

    let mut prefix = [0u8; 5];
    let read_ok = timeout(PREAMBLE_TIMEOUT, tls_stream.read_exact(&mut prefix))
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    if !read_ok {
        shutdown_with_timeout(&mut tls_stream).await;
        return;
    }

    if &prefix == MAGIC_PREAMBLE {
        handle_binary_session(state, tls_stream, pre_auth_permit).await;
    } else if &prefix == MAGIC_PREAMBLE_V2 {
        crate::server_v2::handle_v2_session(state, tls_stream, pre_auth_permit).await;
    } else if &prefix == b"GET /" || &prefix == b"POST " {
        handle_http_connection(state, tls_stream, peer_addr, prefix).await;
        drop(pre_auth_permit);
    } else {
        shutdown_with_timeout(&mut tls_stream).await;
    }
}

pub(crate) async fn send_v1_shutdown_error(
    stream: &mut TlsStream<TcpStream>,
    code: &str,
    message: &str,
) {
    if let Ok(err_frame) = encode_json_frame(
        FRAME_ERROR_FRAME,
        &ErrorFrame {
            req_id: None,
            code: code.to_string(),
            message: message.to_string(),
        },
    ) {
        let _ = timeout(SHUTDOWN_TIMEOUT, async {
            stream.write_all(&err_frame).await?;
            stream.flush().await
        })
        .await;
    }
    shutdown_with_timeout(stream).await;
}

#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct SessionContext {
    pub(crate) conn_id: u64,
    pub(crate) peer_id: String,
    pub(crate) machine_id: String,
    pub(crate) role: String,
    pub(crate) access_tokens: BTreeMap<String, String>,
    pub(crate) tx: mpsc::Sender<Vec<u8>>,
    pub(crate) range_sync_sem: Arc<tokio::sync::Semaphore>,
    pub(crate) queued_bytes: Option<Arc<AtomicUsize>>,
    pub(crate) cancelled: Arc<AtomicBool>,
}

impl SessionContext {
    fn is_privileged_role(&self) -> bool {
        matches!(self.role.as_str(), "cloud_peer" | "admin")
    }

    async fn send_raw(&self, frame: Vec<u8>) {
        if self.cancelled.load(Ordering::Acquire) {
            return;
        }
        let len = frame.len();
        if let Some(ref qb) = self.queued_bytes {
            qb.fetch_add(len, Ordering::AcqRel);
        }
        if self.tx.send(frame).await.is_err() {
            if let Some(ref qb) = self.queued_bytes {
                let _ = qb.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(len))
                });
            }
        }
    }

    async fn send_json<T: serde::Serialize>(&self, frame_type: u8, val: &T) {
        if let Ok(frame) = encode_json_frame(frame_type, val) {
            self.send_raw(frame).await;
        }
    }

    async fn send_error(&self, req_id: Option<String>, code: &str, message: impl Into<String>) {
        self.send_json(
            FRAME_ERROR_FRAME,
            &ErrorFrame {
                req_id,
                code: code.to_string(),
                message: message.into(),
            },
        )
        .await;
    }
}

async fn handle_binary_session(
    state: Arc<ServerState>,
    mut stream: TlsStream<TcpStream>,
    pre_auth_permit: tokio::sync::OwnedSemaphorePermit,
) {
    let challenge = random_hex(16);
    let manifest = state.cluster.current_manifest().await;
    let node_state = manifest.node_state(state.cluster.node_id());

    let hello = ServerHello {
        protocol: PROTOCOL_VERSION.to_string(),
        node_id: state.cluster.node_id().to_string(),
        node_state,
        cert_sha256: state.cert.cert_sha256.clone(),
        epoch: manifest.epoch,
        server_time_ms: now_ms(),
        challenge: challenge.clone(),
    };

    let Ok(hello_frame) = encode_json_frame(FRAME_SERVER_HELLO, &hello) else {
        shutdown_with_timeout(&mut stream).await;
        return;
    };
    let hello_sent = timeout(AUTH_TIMEOUT, async {
        stream.write_all(&hello_frame).await?;
        stream.flush().await
    })
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false);
    if !hello_sent {
        shutdown_with_timeout(&mut stream).await;
        return;
    }

    // Wait up to 5s for 0x02 CLIENT_AUTH (bounded pre-auth frame size prevents OOM amplification).
    let auth: ClientAuth =
        match timeout(AUTH_TIMEOUT, read_frame_with_limit(&mut stream, 64 * 1024)).await {
        Ok(Ok(Some((FRAME_CLIENT_AUTH, payload)))) => match serde_json::from_slice(&payload) {
            Ok(a) => a,
            Err(_) => {
                shutdown_with_timeout(&mut stream).await;
                return;
            }
        },
        _ => {
            shutdown_with_timeout(&mut stream).await;
            return;
        }
    };

    if auth.protocol != PROTOCOL_VERSION
        || !matches!(
            auth.role.as_str(),
            "machine" | "owner_app" | "owner" | "guest" | "cloud_peer" | "admin"
        )
        || auth.peer_id.trim().is_empty()
    {
        shutdown_with_timeout(&mut stream).await;
        return;
    }

    let now = now_ms();
    if (now - auth.timestamp_ms).abs() > AUTH_TIMESTAMP_WINDOW_MS {
        shutdown_with_timeout(&mut stream).await;
        return;
    }

    if !verify_auth_hmac(
        &state.config.cluster_secret,
        &challenge,
        &auth.peer_id,
        &auth.machine_id,
        &auth.role,
        auth.timestamp_ms,
        &auth.hmac,
    ) {
        shutdown_with_timeout(&mut stream).await;
        return;
    }

    if auth.role != "cloud_peer" {
        if auth.subscribed_entities.iter().any(|e| e.trim() == "*") {
            if let Ok(err_frame) = encode_json_frame(
                FRAME_ERROR_FRAME,
                &ErrorFrame {
                    req_id: None,
                    code: "WILDCARD_FORBIDDEN".to_string(),
                    message: "wildcard '*' subscription is only allowed for cloud_peer".to_string(),
                },
            ) {
                let _ = timeout(SHUTDOWN_TIMEOUT, async {
                    stream.write_all(&err_frame).await?;
                    stream.flush().await
                })
                .await;
            }
            shutdown_with_timeout(&mut stream).await;
            return;
        }

        for entity in &auth.subscribed_entities {
            if is_social_entity(entity) {
                send_v1_shutdown_error(
                    &mut stream,
                    "NAMESPACE_FORBIDDEN",
                    "legacy v1 sessions cannot subscribe to social entities",
                )
                .await;
                return;
            }
            let tok = auth.access_tokens.get(entity).map(|s| s.as_str());
            if !state.cluster.check_entity_pin(entity, tok).await {
                if let Ok(err_frame) = encode_json_frame(
                    FRAME_ERROR_FRAME,
                    &ErrorFrame {
                        req_id: None,
                        code: "ACCESS_PIN_REQUIRED".to_string(),
                        message: format!("access pin required for subscribed entity '{entity}'"),
                    },
                ) {
                    let _ = timeout(SHUTDOWN_TIMEOUT, async {
                        stream.write_all(&err_frame).await?;
                        stream.flush().await
                    })
                    .await;
                }
                shutdown_with_timeout(&mut stream).await;
                return;
            }
        }
    }

    drop(pre_auth_permit);

    let latest_manifest = state.cluster.current_manifest().await;
    let latest_state = latest_manifest.node_state(state.cluster.node_id());
    let node_id_str = state.cluster.node_id().to_string();
    let (conn_id, tx, rx_opt) = match state
        .cluster
        .register_peer_with_auth_ok(
            auth.peer_id.clone(),
            auth.machine_id.clone(),
            auth.role.clone(),
            auth.subscribed_entities.clone(),
            None,
            |online_peers| {
                encode_json_frame(
                    FRAME_AUTH_OK,
                    &AuthOk {
                        ok: true,
                        node_id: node_id_str,
                        node_state: latest_state,
                        epoch: latest_manifest.epoch,
                        manifest: latest_manifest,
                        server_time_ms: now_ms(),
                        online_peers,
                    },
                )
            },
        )
        .await
    {
        Ok(res) => res,
        Err(_) => {
            shutdown_with_timeout(&mut stream).await;
            return;
        }
    };
    let Some(mut out_rx) = rx_opt else {
        let _ = state.cluster.unregister_peer_and_broadcast_presence(conn_id).await;
        shutdown_with_timeout(&mut stream).await;
        return;
    };

    let session = SessionContext {
        conn_id,
        peer_id: auth.peer_id.clone(),
        machine_id: auth.machine_id.clone(),
        role: auth.role.clone(),
        access_tokens: auth.access_tokens,
        tx,
        range_sync_sem: Arc::new(tokio::sync::Semaphore::new(2)),
        queued_bytes: None,
        cancelled: Arc::new(AtomicBool::new(false)),
    };

    let (mut reader, mut writer) = tokio::io::split(stream);
    let (writer_abort_tx, mut writer_abort_rx) = tokio::sync::oneshot::channel::<()>();
    let writer_task = tokio::spawn(async move {
        loop {
            let frame = tokio::select! {
                biased;
                _ = &mut writer_abort_rx => break,
                maybe = out_rx.recv() => match maybe {
                    Some(f) => f,
                    None => break,
                },
            };
            if writer.write_all(&frame).await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
        shutdown_with_timeout(&mut writer).await;
    });

    // Main binary frame loop.
    loop {
        match read_frame(&mut reader).await {
            Ok(Some((frame_type, payload))) => {
                dispatch_frame(&state, &session, frame_type, payload).await;
            }
            Ok(None) | Err(_) => break,
        }
    }

    // Signal any in-flight detached RangeSync task to abort immediately, then unregister BEFORE awaiting writer.
    session.cancelled.store(true, Ordering::Release);
    let _ = state
        .cluster
        .unregister_peer_and_broadcast_presence(session.conn_id)
        .await;
    drop(session);
    let mut wt = writer_task;
    if timeout(SHUTDOWN_TIMEOUT, &mut wt).await.is_err() {
        let _ = writer_abort_tx.send(());
        let _ = timeout(SHUTDOWN_TIMEOUT, wt).await;
    }
}

pub(crate) async fn dispatch_owner_frame_from_dual(
    state: &Arc<ServerState>,
    session: &SessionContext,
    frame_type: u8,
    payload: Vec<u8>,
) {
    dispatch_frame(state, session, frame_type, payload).await;
}

async fn dispatch_frame(
    state: &Arc<ServerState>,
    session: &SessionContext,
    frame_type: u8,
    payload: Vec<u8>,
) {
    match frame_type {
        FRAME_PING => {
            let Ok(ping) = serde_json::from_slice::<PingFrame>(&payload) else {
                session
                    .send_error(None, "BAD_FRAME", "invalid PING payload")
                    .await;
                return;
            };
            let node_state = state.cluster.current_state().await;
            let free_bytes = state.storage.cached_free_bytes();
            session
                .send_json(
                    FRAME_PONG,
                    &PongFrame {
                        seq: ping.seq,
                        client_ts_ms: ping.client_ts_ms,
                        server_ts_ms: now_ms(),
                        node_state,
                        free_bytes,
                    },
                )
                .await;
        }

        FRAME_TOPOLOGY_UPDATE => {
            if !session.is_privileged_role() {
                session
                    .send_error(None, "FORBIDDEN", "only cloud_peer/admin may push topology")
                    .await;
                return;
            }
            if state.domain.disable_v1_admin_write && session.role != "cloud_peer" {
                session
                    .send_error(
                        None,
                        "ADMIN_SIGNATURE_REQUIRED",
                        "legacy v1 TOPOLOGY_UPDATE is disabled; use signed 0x60 push_domain_topology",
                    )
                    .await;
                return;
            }
            let Ok(manifest) = serde_json::from_slice::<ClusterManifest>(&payload) else {
                session
                    .send_error(None, "BAD_FRAME", "invalid TOPOLOGY_UPDATE payload")
                    .await;
                return;
            };
            if let Err(e) = state.cluster.apply_remote_manifest(manifest).await {
                session.send_error(None, "INVALID_MANIFEST", e).await;
            }
        }

        FRAME_RELAY_ENVELOPE => {
            handle_relay_envelope(state, session, &payload).await;
        }

        FRAME_STATE_TRACK_UPDATE => {
            let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(&payload) else {
                session
                    .send_error(None, "BAD_FRAME", "invalid STATE_TRACK_UPDATE payload")
                    .await;
                return;
            };
            if !(1..=5).contains(&st.stage) || st.msg_id.is_empty() || st.reporter_peer.is_empty() {
                session
                    .send_error(None, "INVALID_STATE", "stage must be 1..=5 with non-empty ids")
                    .await;
                return;
            }
            if session.role != "cloud_peer" {
                let effective_entity = if st.target_entity.trim().is_empty() {
                    let st_lookup = Arc::clone(&state.storage);
                    let mid_lookup = st.msg_id.clone();
                    tokio::task::spawn_blocking(move || st_lookup.get_envelope_target_entity(&mid_lookup))
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .flatten()
                        .unwrap_or_default()
                } else {
                    st.target_entity.clone()
                };
                if !effective_entity.is_empty() {
                    let tok = session
                        .access_tokens
                        .get(&effective_entity)
                        .map(|s| s.as_str());
                    if !state.cluster.check_entity_pin(&effective_entity, tok).await {
                        session
                            .send_error(
                                None,
                                "ACCESS_PIN_REQUIRED",
                                format!("access pin required for target entity '{effective_entity}'"),
                            )
                            .await;
                        return;
                    }
                }
            }
            let st_for_write = st.clone();
            let storage = Arc::clone(&state.storage);
            let upsert_res = tokio::task::spawn_blocking(move || storage.upsert_state_track(&st_for_write))
                .await
                .unwrap_or_else(|e| Err(format!("state track join error: {e}")));
            match upsert_res {
                Ok(true) => {
                    state
                        .cluster
                        .fanout_state_update(&st, Some(session.conn_id))
                        .await;
                }
                Ok(false) => {}
                Err(e) => {
                    session.send_error(None, "STORAGE_ERROR", e).await;
                }
            }
        }

        FRAME_RANGE_SYNC_REQ => {
            // Run owner RangeSync in a bounded per-connection + global task + spawn_blocking so large DB
            // reconciliations NEVER stall this connection's read loop or PING/PONG heartbeat!
            let per_conn_permit = session.range_sync_sem.clone().try_acquire_owned();
            let global_permit = state.owner_range_sync_sem.clone().try_acquire_owned();
            match (per_conn_permit, global_permit) {
                (Ok(conn_p), Ok(glob_p)) => {
                    let st = Arc::clone(state);
                    let sess = session.clone();
                    tokio::spawn(async move {
                        let _conn_p = conn_p;
                        let _glob_p = glob_p;
                        handle_range_sync(&st, &sess, &payload).await;
                    });
                }
                _ => {
                    let req_id = serde_json::from_slice::<RangeSyncReq>(&payload)
                        .ok()
                        .map(|r| r.req_id);
                    session
                        .send_error(
                            req_id,
                            "RATE_LIMITED",
                            "too many concurrent RANGE_SYNC_REQ",
                        )
                        .await;
                }
            }
        }

        FRAME_BUNDLE_UPLOAD_INIT => {
            handle_bundle_upload_init(state, session, &payload).await;
        }

        FRAME_BUNDLE_CHUNK => {
            match decode_hybrid_payload::<BundleChunkHeader>(&payload) {
                Ok((hdr, chunk_bytes)) => {
                    let st_chunk = Arc::clone(&state.storage);
                    let bid = hdr.bundle_id;
                    let off = hdr.offset;
                    let bytes_owned = chunk_bytes.to_vec();
                    let write_res = tokio::task::spawn_blocking(move || {
                        st_chunk.write_bundle_chunk(&bid, off, &bytes_owned)
                    })
                    .await
                    .unwrap_or_else(|e| Err(format!("bundle chunk join error: {e}")));
                    if let Err(e) = write_res {
                        session.send_error(None, "BUNDLE_CHUNK_ERROR", e).await;
                    }
                }
                Err(e) => {
                    session.send_error(None, "BAD_FRAME", e).await;
                }
            }
        }

        FRAME_BUNDLE_COMPLETE => {
            handle_bundle_complete(state, session, &payload).await;
        }

        FRAME_BUNDLE_DOWNLOAD_REQ => {
            handle_bundle_download(state, session, &payload).await;
        }

        FRAME_BUNDLE_RELEASE_ACK => {
            let Ok(ack) = serde_json::from_slice::<BundleReleaseAck>(&payload) else {
                session
                    .send_error(None, "BAD_FRAME", "invalid BUNDLE_RELEASE_ACK payload")
                    .await;
                return;
            };
            // Bind receiver_peer to authenticated session.peer_id to prevent spoofed early deletion;
            // only cloud_peer drain handoff may replay historical acked_receivers.
            let effective_receiver =
                if session.role == "cloud_peer" && !ack.receiver_peer.trim().is_empty() {
                    ack.receiver_peer.clone()
                } else {
                    session.peer_id.clone()
                };
            let st_rel = Arc::clone(&state.storage);
            let bid_rel = ack.bundle_id.clone();
            let rel_res = tokio::task::spawn_blocking(move || {
                st_rel.ack_bundle_release(&bid_rel, &effective_receiver)
            })
            .await
            .unwrap_or_else(|e| Err(format!("bundle release join error: {e}")));
            match rel_res {
                Ok(outcome) => {
                    if let Some(req_id) = ack.req_id {
                        let status = match outcome {
                            BundleReleaseOutcome::Released => "RELEASED",
                            BundleReleaseOutcome::Acked { .. } => "ACKED",
                            BundleReleaseOutcome::NotFound => "NOT_FOUND",
                        };
                        session
                            .send_json(
                                FRAME_BUNDLE_COMPLETE,
                                &BundleComplete {
                                    req_id,
                                    bundle_id: ack.bundle_id,
                                    status: Some(status.to_string()),
                                    ..Default::default()
                                },
                            )
                            .await;
                    }
                }
                Err(e) => {
                    session.send_error(ack.req_id, "BUNDLE_RELEASE_ERROR", e).await;
                }
            }
        }

        FRAME_ADMIN_CONTROL => {
            let Ok(ctrl) = serde_json::from_slice::<AdminControl>(&payload) else {
                session
                    .send_error(None, "BAD_FRAME", "invalid ADMIN_CONTROL payload")
                    .await;
                return;
            };
            if session.role == "guest"
                && !matches!(ctrl.action.as_str(), "inspect_status" | "sync_manifest")
            {
                let res = AdminResult::err(
                    ctrl.req_id,
                    ctrl.action,
                    "FORBIDDEN",
                    "guest role is only allowed inspect_status and sync_manifest",
                );
                session.send_json(FRAME_ADMIN_RESULT, &res).await;
                return;
            }
            // Strict cloud_peer-only gate for all internal inter-cloud replication & CAS actions
            if ctrl.action.starts_with("domain_") {
                if session.role != "cloud_peer" {
                    let res = AdminResult::err(
                        ctrl.req_id,
                        ctrl.action,
                        "FORBIDDEN",
                        "internal domain replication/CAS actions strictly require cloud_peer role",
                    );
                    session.send_json(FRAME_ADMIN_RESULT, &res).await;
                    return;
                }
                let params = ctrl.merged_params();
                let res = match state.domain.handle_domain_peer_admin(&ctrl.action, &params).await {
                    Ok(data) => AdminResult::ok(ctrl.req_id, ctrl.action, Some(data), None),
                    Err((code, msg)) => AdminResult::err(ctrl.req_id, ctrl.action, code, msg),
                };
                session.send_json(FRAME_ADMIN_RESULT, &res).await;
                return;
            }
            if ctrl.action.starts_with("social_") {
                let is_internal_peer_op = matches!(
                    ctrl.action.as_str(),
                    "social_apply_meta_op"
                        | "social_pull_meta_ops"
                        | "social_cas_admission"
                        | "social_cas_enroll"
                        | "social_cas_rekey"
                );
                if is_internal_peer_op {
                    if session.role != "cloud_peer" {
                        let res = AdminResult::err(
                            ctrl.req_id,
                            ctrl.action,
                            "FORBIDDEN",
                            "internal social replication/CAS actions strictly require cloud_peer role",
                        );
                        session.send_json(FRAME_ADMIN_RESULT, &res).await;
                        return;
                    }
                } else {
                    if session.role == "guest" {
                        let res = AdminResult::err(
                            ctrl.req_id,
                            ctrl.action,
                            "FORBIDDEN",
                            "guest role cannot invoke social admin actions",
                        );
                        session.send_json(FRAME_ADMIN_RESULT, &res).await;
                        return;
                    }
                    let is_readonly_social = ctrl.action.starts_with("social_admin_list_")
                        || ctrl.action.starts_with("social_admin_get_")
                        || ctrl.action == "social_admin_stats";
                    if state.domain.disable_v1_admin_write
                        && session.role != "cloud_peer"
                        && !is_readonly_social
                    {
                        let res = AdminResult::err(
                            ctrl.req_id,
                            ctrl.action,
                            "ADMIN_SIGNATURE_REQUIRED",
                            "legacy v1 social admin writes are disabled; use signed 0x60 DOMAIN_CONTROL",
                        );
                        session.send_json(FRAME_ADMIN_RESULT, &res).await;
                        return;
                    }
                }
                let params = ctrl.merged_params();
                let res = match state.social.handle_social_admin(&ctrl.action, &params).await {
                    Ok(data) => AdminResult::ok(ctrl.req_id, ctrl.action, Some(data), None),
                    Err((code, msg)) => AdminResult::err(ctrl.req_id, ctrl.action, code, msg),
                };
                session.send_json(FRAME_ADMIN_RESULT, &res).await;
                return;
            }
            if state.domain.disable_v1_admin_write
                && session.role != "cloud_peer"
                && ctrl.action != "inspect_status"
            {
                let res = AdminResult::err(
                    ctrl.req_id,
                    ctrl.action,
                    "ADMIN_SIGNATURE_REQUIRED",
                    "legacy v1 ADMIN_CONTROL writes are disabled; use signed 0x60 DOMAIN_CONTROL",
                );
                session.send_json(FRAME_ADMIN_RESULT, &res).await;
                return;
            }
            let res = state.cluster.handle_admin_control(ctrl).await;
            session.send_json(FRAME_ADMIN_RESULT, &res).await;
        }

        other => {
            session
                .send_error(
                    None,
                    "UNKNOWN_FRAME_TYPE",
                    format!("unsupported frame type 0x{other:02x}"),
                )
                .await;
        }
    }
}

async fn handle_relay_envelope(
    state: &Arc<ServerState>,
    session: &SessionContext,
    payload: &[u8],
) {
    let Ok(mut env) = serde_json::from_slice::<RelayEnvelope>(payload) else {
        session
            .send_error(None, "BAD_FRAME", "invalid RELAY_ENVELOPE payload")
            .await;
        return;
    };

    let node_id = state.cluster.node_id().to_string();
    let req_id = env.req_id.clone();
    let msg_id = env.msg_id.clone();
    let dedupe_key = env.dedupe_key.clone();

    if env.msg_id.trim().is_empty()
        || env.target_entity.trim().is_empty()
        || env.nonce_hex.len() != 24
        || env.ciphertext_b64.is_empty()
        || env.plain_sha256.len() != 64
    {
        session
            .send_json(
                FRAME_ENVELOPE_ACK,
                &EnvelopeAck {
                    req_id,
                    msg_id,
                    dedupe_key,
                    status: "REJECTED".to_string(),
                    node_id,
                    node_seq: None,
                    stored_at_ms: now_ms(),
                    error_code: Some("INVALID_ENVELOPE".to_string()),
                    error_message: Some("missing or malformed required envelope fields".to_string()),
                },
            )
            .await;
        return;
    }

    if session.role != "cloud_peer" && is_social_entity(&env.target_entity) {
        session
            .send_json(
                FRAME_ENVELOPE_ACK,
                &EnvelopeAck {
                    req_id,
                    msg_id,
                    dedupe_key,
                    status: "REJECTED".to_string(),
                    node_id,
                    node_seq: None,
                    stored_at_ms: now_ms(),
                    error_code: Some("NAMESPACE_FORBIDDEN".to_string()),
                    error_message: Some("legacy v1 cannot write to social namespace".to_string()),
                },
            )
            .await;
        return;
    }

    // Check optional entity access PIN (cloud_peer exempt for cluster drain handoff).
    if session.role != "cloud_peer" {
        let tok = env
            .access_token
            .as_deref()
            .or_else(|| session.access_tokens.get(&env.target_entity).map(|s| s.as_str()));
        if !state.cluster.check_entity_pin(&env.target_entity, tok).await {
            session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id,
                        dedupe_key,
                        status: "REJECTED".to_string(),
                        node_id,
                        node_seq: None,
                        stored_at_ms: now_ms(),
                        error_code: Some("ACCESS_PIN_REQUIRED".to_string()),
                        error_message: Some(format!(
                            "access pin required for target entity '{}'",
                            env.target_entity
                        )),
                    },
                )
                .await;
            return;
        }
    }

    // While DRAINING / IDLE / RETIRED, reject all writes except genuine cloud_peer drain_handoff
    // targeting a DRAINING node (never allow spoofed drain_handoff or backfill from non-cloud_peer).
    let node_state = state.cluster.current_state().await;
    let allow_draining_handoff =
        node_state == NodeState::Draining && session.role == "cloud_peer" && env.drain_handoff;
    if node_state.rejects_new_writes() && !allow_draining_handoff {
        session
            .send_json(
                FRAME_ENVELOPE_ACK,
                &EnvelopeAck {
                    req_id,
                    msg_id,
                    dedupe_key,
                    status: "REJECTED".to_string(),
                    node_id,
                    node_seq: None,
                    stored_at_ms: now_ms(),
                    error_code: Some("NODE_DRAINING".to_string()),
                    error_message: Some(format!(
                        "node is {}, redirect new writes to an ACTIVE node",
                        node_state.as_str()
                    )),
                },
            )
            .await;
        return;
    }

    if session.role != "cloud_peer" {
        env.drain_handoff = false;
    }

    let storage = Arc::clone(&state.storage);
    let store_res = tokio::task::spawn_blocking(move || storage.store_envelope(env))
        .await
        .unwrap_or_else(|e| Err(format!("store envelope join error: {e}")));
    match store_res {
        Ok(StoreEnvelopeOutcome::Stored(stored)) => {
            let seq = stored.node_seq;
            session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id: stored.msg_id.clone(),
                        dedupe_key,
                        status: "CLOUD_STORED".to_string(),
                        node_id,
                        node_seq: Some(seq),
                        stored_at_ms: now_ms(),
                        error_code: None,
                        error_message: None,
                    },
                )
                .await;
            state
                .cluster
                .fanout_envelope(&stored, Some(session.conn_id))
                .await;
        }
        Ok(StoreEnvelopeOutcome::Duplicate {
            msg_id: existing_id,
            node_seq,
        }) => {
            session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id: existing_id,
                        dedupe_key,
                        status: "DUPLICATE".to_string(),
                        node_id,
                        node_seq: Some(node_seq),
                        stored_at_ms: now_ms(),
                        error_code: None,
                        error_message: None,
                    },
                )
                .await;
        }
        Ok(StoreEnvelopeOutcome::Tombstoned) => {
            session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id,
                        dedupe_key,
                        status: "REJECTED".to_string(),
                        node_id,
                        node_seq: None,
                        stored_at_ms: now_ms(),
                        error_code: Some("TOMBSTONED".to_string()),
                        error_message: Some("entity or message is tombstoned".to_string()),
                    },
                )
                .await;
        }
        Err(e) => {
            session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id,
                        dedupe_key,
                        status: "REJECTED".to_string(),
                        node_id,
                        node_seq: None,
                        stored_at_ms: now_ms(),
                        error_code: Some("STORAGE_ERROR".to_string()),
                        error_message: Some(e),
                    },
                )
                .await;
        }
    }
}

async fn handle_range_sync(state: &Arc<ServerState>, session: &SessionContext, payload: &[u8]) {
    let Ok(mut req) = serde_json::from_slice::<RangeSyncReq>(payload) else {
        session
            .send_error(None, "BAD_FRAME", "invalid RANGE_SYNC_REQ payload")
            .await;
        return;
    };

    match req.phase.as_str() {
        "summary" => {
            if session.role != "cloud_peer" {
                if req.entities.iter().any(|e| e.trim() == "*") {
                    session
                        .send_error(
                            Some(req.req_id),
                            "WILDCARD_FORBIDDEN",
                            "wildcard '*' in RANGE_SYNC_REQ.entities is only allowed for cloud_peer",
                        )
                        .await;
                    return;
                }

                let mut authorized_entities = Vec::with_capacity(req.entities.len());
                for entity in &req.entities {
                    let tok = session.access_tokens.get(entity).map(|s| s.as_str());
                    if state.cluster.check_entity_pin(entity, tok).await {
                        authorized_entities.push(entity.clone());
                    }
                }
                req.entities = authorized_entities;

                if !req.tombstones.is_empty() {
                    if req.tombstones.len() > MAX_CLIENT_TOMBSTONES_PER_SYNC {
                        req.tombstones.truncate(MAX_CLIENT_TOMBSTONES_PER_SYNC);
                    }
                    let mut authorized_tombstones = Vec::with_capacity(req.tombstones.len());
                    for tomb in &req.tombstones {
                        match tomb.kind.as_str() {
                            "entity" => {
                                if session.role == "guest" {
                                    continue;
                                }
                                let tok = session
                                    .access_tokens
                                    .get(&tomb.target_id)
                                    .map(|s| s.as_str());
                                if state.cluster.check_entity_pin(&tomb.target_id, tok).await {
                                    authorized_tombstones.push(tomb.clone());
                                }
                            }
                            "message" | "msg" => {
                                let st_lookup = Arc::clone(&state.storage);
                                let tid = tomb.target_id.clone();
                                let target_entity = tokio::task::spawn_blocking(move || {
                                    st_lookup.get_envelope_target_entity(&tid)
                                })
                                .await
                                .ok()
                                .and_then(|r| r.ok())
                                .flatten();
                                let allowed = match target_entity {
                                    Some(ent) => {
                                        let tok = session.access_tokens.get(&ent).map(|s| s.as_str());
                                        state.cluster.check_entity_pin(&ent, tok).await
                                    }
                                    // Deny blind message tombstones for restricted `guest` role or sessions
                                    // with zero authorized entities; trusted cluster members with authorized
                                    // entities retain offline-delete anti-resurrection sync across wiped nodes.
                                    None => {
                                        session.role != "guest"
                                            && !req.entities.is_empty()
                                            && !tomb.target_id.trim().is_empty()
                                            && tomb.target_id.len() <= 128
                                            && !tomb.target_id.chars().any(|c| c.is_control())
                                    }
                                };
                                if allowed {
                                    authorized_tombstones.push(tomb.clone());
                                }
                            }
                            _ => {}
                        }
                    }
                    req.tombstones = authorized_tombstones;
                }
            }
            let st_sync = Arc::clone(&state.storage);
            let req_for_sync = req.clone();
            let sync_now = now_ms();
            let cancel_flag = Arc::clone(&session.cancelled);
            let reconcile_res = tokio::task::spawn_blocking(move || {
                st_sync.reconcile_summary_cancellable(
                    &req_for_sync,
                    sync_now,
                    Some(cancel_flag.as_ref()),
                )
            })
            .await
            .unwrap_or_else(|e| Err(format!("range sync summary join error: {e}")));
            if session.cancelled.load(Ordering::Acquire) || session.tx.is_closed() {
                return;
            }
            match reconcile_res {
                Ok((res, tombstones_changed)) => {
                    if tombstones_changed {
                        let _ = state
                            .cluster
                            .sync_tombstones_into_manifest(res.tombstones.clone())
                            .await;
                    }
                    session.send_json(FRAME_RANGE_SYNC_RES, &res).await;
                }
                Err(e) if e == "RANGE_SYNC_CANCELLED" => {}
                Err(e) => {
                    session
                        .send_error(Some(req.req_id), "RANGE_SYNC_ERROR", e)
                        .await;
                }
            }
        }
        "fetch" => {
            let st_fetch = Arc::clone(&state.storage);
            let req_for_fetch = req.clone();
            let fetch_res =
                tokio::task::spawn_blocking(move || st_fetch.fetch_items(&req_for_fetch, None))
                    .await
                    .unwrap_or_else(|e| Err(format!("range sync fetch join error: {e}")));
            match fetch_res {
            Ok(mut res) => {
                if session.role != "cloud_peer" {
                    let mut filtered_envs = Vec::with_capacity(res.envelopes.len());
                    for env in res.envelopes {
                        let tok = session
                            .access_tokens
                            .get(&env.target_entity)
                            .map(|s| s.as_str());
                        if state.cluster.check_entity_pin(&env.target_entity, tok).await {
                            filtered_envs.push(env);
                        }
                    }
                    res.envelopes = filtered_envs;

                    let mut filtered_states = Vec::with_capacity(res.state_updates.len());
                    for st in res.state_updates {
                        let tok = session
                            .access_tokens
                            .get(&st.target_entity)
                            .map(|s| s.as_str());
                        if state.cluster.check_entity_pin(&st.target_entity, tok).await {
                            filtered_states.push(st);
                        }
                    }
                    res.state_updates = filtered_states;
                }
                session.send_json(FRAME_RANGE_SYNC_RES, &res).await;
            }
            Err(e) => {
                session
                    .send_error(Some(req.req_id), "RANGE_SYNC_ERROR", e)
                    .await;
            }
        }}
        other => {
            session
                .send_error(
                    Some(req.req_id),
                    "INVALID_RANGE_PHASE",
                    format!("unsupported range sync phase '{other}'"),
                )
                .await;
        }
    }
}

async fn handle_bundle_upload_init(
    state: &Arc<ServerState>,
    session: &SessionContext,
    payload: &[u8],
) {
    let Ok(init) = serde_json::from_slice::<BundleUploadInit>(payload) else {
        session
            .send_error(None, "BAD_FRAME", "invalid BUNDLE_UPLOAD_INIT payload")
            .await;
        return;
    };

    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes()
        && !(node_state == NodeState::Draining && session.role == "cloud_peer")
    {
        session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("NODE_DRAINING".to_string()),
                    error_message: Some("node is draining/idle".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }

    if session.role != "cloud_peer" {
        let tok = init
            .access_token
            .as_deref()
            .or_else(|| session.access_tokens.get(&init.target_entity).map(|s| s.as_str()));
        if !state.cluster.check_entity_pin(&init.target_entity, tok).await {
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("ERROR".to_string()),
                        error_code: Some("ACCESS_PIN_REQUIRED".to_string()),
                        error_message: Some("access pin required for bundle entity".to_string()),
                        ..Default::default()
                    },
                )
                .await;
            return;
        }
    }

    if init.total_bytes > state.storage.max_disk_bytes() {
        session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("BUNDLE_TOO_LARGE".to_string()),
                    error_message: Some("bundle exceeds node max_disk_mb".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }

    let meta = BundleMeta {
        bundle_id: init.bundle_id.clone(),
        bundle_sha256: init.bundle_sha256.trim().to_ascii_lowercase(),
        total_bytes: init.total_bytes,
        target_entity: init.target_entity,
        expected_receivers: init.expected_receivers,
        acked_receivers: Vec::new(),
        created_at_ms: now_ms(),
        ttl_sec: init.ttl_sec,
        completed: false,
    };

    let st_init = Arc::clone(&state.storage);
    let init_res = tokio::task::spawn_blocking(move || st_init.init_bundle_upload(meta))
        .await
        .unwrap_or_else(|e| Err(format!("bundle init join error: {e}")));
    match init_res {
        Ok(BundleInitOutcome::ReadyToStream) => {
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("READY_TO_STREAM".to_string()),
                        ..Default::default()
                    },
                )
                .await;
        }
        Ok(BundleInitOutcome::AlreadyExists) => {
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("ALREADY_EXISTS".to_string()),
                        ..Default::default()
                    },
                )
                .await;
        }
        Err(e) => {
            let code = if e.starts_with("BUNDLE_CONFLICT") {
                "BUNDLE_CONFLICT"
            } else {
                "BUNDLE_INIT_FAILED"
            };
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("ERROR".to_string()),
                        error_code: Some(code.to_string()),
                        error_message: Some(e),
                        ..Default::default()
                    },
                )
                .await;
        }
    }
}

async fn handle_bundle_complete(
    state: &Arc<ServerState>,
    session: &SessionContext,
    payload: &[u8],
) {
    let Ok(req) = serde_json::from_slice::<BundleComplete>(payload) else {
        session
            .send_error(None, "BAD_FRAME", "invalid BUNDLE_COMPLETE payload")
            .await;
        return;
    };

    let st_fin = Arc::clone(&state.storage);
    let bid_fin = req.bundle_id.clone();
    let fin_res = tokio::task::spawn_blocking(move || st_fin.finalize_bundle_upload(&bid_fin))
        .await
        .unwrap_or_else(|e| Err(format!("bundle finalize join error: {e}")));
    match fin_res {
        Ok(meta) => {
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: req.req_id,
                        bundle_id: meta.bundle_id,
                        status: Some("STORED".to_string()),
                        bundle_sha256: Some(meta.bundle_sha256),
                        total_bytes: Some(meta.total_bytes),
                        ..Default::default()
                    },
                )
                .await;
        }
        Err(msg) => {
            let code = if msg.starts_with("BUNDLE_HASH_MISMATCH") {
                "BUNDLE_HASH_MISMATCH"
            } else if msg.starts_with("BUNDLE_SIZE_MISMATCH") {
                "BUNDLE_SIZE_MISMATCH"
            } else {
                "BUNDLE_FINALIZE_FAILED"
            };
            session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: req.req_id,
                        bundle_id: req.bundle_id,
                        status: Some("ERROR".to_string()),
                        error_code: Some(code.to_string()),
                        error_message: Some(msg),
                        ..Default::default()
                    },
                )
                .await;
        }
    }
}

async fn handle_bundle_download(
    state: &Arc<ServerState>,
    session: &SessionContext,
    payload: &[u8],
) {
    let Ok(req) = serde_json::from_slice::<BundleDownloadReq>(payload) else {
        session
            .send_error(None, "BAD_FRAME", "invalid BUNDLE_DOWNLOAD_REQ payload")
            .await;
        return;
    };

    let st_dl = Arc::clone(&state.storage);
    let bid_dl = req.bundle_id.clone();
    let dl_res = tokio::task::spawn_blocking(move || st_dl.get_completed_bundle(&bid_dl))
        .await
        .unwrap_or_else(|e| Err(format!("bundle lookup join error: {e}")));
    let (meta, bin_path) = match dl_res {
        Ok(Some(found)) => found,
        Ok(None) => {
            session
                .send_error(
                    Some(req.req_id),
                    "BUNDLE_NOT_FOUND",
                    format!("bundle '{}' not found", req.bundle_id),
                )
                .await;
            return;
        }
        Err(e) => {
            session
                .send_error(Some(req.req_id), "STORAGE_ERROR", e)
                .await;
            return;
        }
    };

    if session.role != "cloud_peer" {
        let tok = req
            .access_token
            .as_deref()
            .or_else(|| session.access_tokens.get(&meta.target_entity).map(|s| s.as_str()));
        if !state.cluster.check_entity_pin(&meta.target_entity, tok).await {
            session
                .send_error(
                    Some(req.req_id),
                    "ACCESS_PIN_REQUIRED",
                    "access pin required to download bundle",
                )
                .await;
            return;
        }
    }

    if req.offset > meta.total_bytes {
        session
            .send_error(
                Some(req.req_id),
                "INVALID_OFFSET",
                format!("offset {} exceeds total_bytes {}", req.offset, meta.total_bytes),
            )
            .await;
        return;
    }

    let mut file = match File::open(&bin_path).await {
        Ok(f) => f,
        Err(e) => {
            session
                .send_error(
                    Some(req.req_id),
                    "BUNDLE_IO_ERROR",
                    format!("failed to open bundle: {e}"),
                )
                .await;
            return;
        }
    };

    if req.offset > 0 {
        if let Err(e) = file.seek(SeekFrom::Start(req.offset)).await {
            session
                .send_error(
                    Some(req.req_id),
                    "BUNDLE_IO_ERROR",
                    format!("seek failed: {e}"),
                )
                .await;
            return;
        }
    }

    let mut offset = req.offset;
    let total = meta.total_bytes;

    if offset == total {
        let hdr = BundleDownloadResHeader {
            req_id: req.req_id,
            bundle_id: req.bundle_id,
            offset,
            total_bytes: total,
            eof: true,
        };
        if let Ok(frame) = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &hdr, &[]) {
            session.send_raw(frame).await;
        }
        return;
    }

    let mut buf = vec![0u8; BUNDLE_CHUNK_BYTES];
    loop {
        let n = match file.read(&mut buf).await {
            Ok(n) => n,
            Err(e) => {
                session
                    .send_error(
                        Some(req.req_id),
                        "BUNDLE_IO_ERROR",
                        format!("read failed: {e}"),
                    )
                    .await;
                return;
            }
        };
        if n == 0 {
            let hdr = BundleDownloadResHeader {
                req_id: req.req_id,
                bundle_id: req.bundle_id,
                offset,
                total_bytes: total,
                eof: true,
            };
            if let Ok(frame) = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &hdr, &[]) {
                session.send_raw(frame).await;
            }
            break;
        }

        let next_offset = offset + n as u64;
        let eof = next_offset >= total;
        let hdr = BundleDownloadResHeader {
            req_id: req.req_id.clone(),
            bundle_id: req.bundle_id.clone(),
            offset,
            total_bytes: total,
            eof,
        };
        if let Ok(frame) = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &hdr, &buf[..n]) {
            session.send_raw(frame).await;
        }
        offset = next_offset;
        if eof {
            break;
        }
    }
}
