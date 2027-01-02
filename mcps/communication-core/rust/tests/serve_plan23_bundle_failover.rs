//! Plan 23 regressions for cross-machine attachment multi-cloud failover, error transparency,
//! transient retry vs. permanent failure boundaries, and `relay_dispatches` CAS anti-duplicate gate.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{Datelike, SecondsFormat, Utc};
use comm_core::serve::config::{BoardsDeploymentConfig, DeploymentConfig, ServiceConfig};
use comm_core::serve::engine::boards::handle_board_tool;
use comm_core::serve::engine::errors::EngineError;
use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
use comm_core::serve::engine::relay_bridge::{
    run_board_sync_pass, BoardPushCooldownMap, M4RelayBridge,
};
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::crypto::{
    compute_auth_hmac, decrypt_relay_payload, sha256_hex, sign_cluster_manifest,
};
use comm_core::serve::relay::lan_direct::{LanAnnouncement, LanDirectMesh, LanDirectOptions};
use comm_core::serve::relay::node_conn::{BundleUploadRequest, NodeAuthConfig};
use comm_core::serve::relay::pool::{CloudRelayPool, CloudRelayPoolConfig};
use comm_core::serve::relay::protocol::{
    decode_hybrid_frame_payload, decode_json_frame_payload, encode_json_frame, frame_type,
    read_wire_frame, PROTOCOL_VERSION, WIRE_PREFACE,
};
use comm_core::serve::relay::ring_store::RelayRingStore;
use comm_core::serve::relay::{
    CloudRelayTransport, CloudRelayTransportOptions, FallbackPolicy, FallbackRelayTransport,
    RelayAttachmentRef, RelayBackend, RelayError, RelayFuture, RelayInboundAttachment,
    RelayInboundEvent, RelayPeerConfig, RelayRouteIdentity, RelaySendRequest,
    RelaySendResult,
};
use comm_core::serve::store::{
    BoardFileLocalStatus, BoardFileSyncPatch, BoardFileSyncStatus, CoreStore, StoreIdentity,
};
use futures_util::future::BoxFuture;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use rustls::crypto::ring::default_provider;
use rustls::{version, ServerConfig};
use rustls_pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const TEST_SECRET: &str = "plan23-synthetic-relay-secret-0123456789";
const LOCAL_PEER: &str = "M_plan23_dev";
const REMOTE_PEER: &str = "M_plan23_train";

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "comm-core-plan23-{label}-{}-{}",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.0) {
            if err.kind() != std::io::ErrorKind::NotFound {
                if std::thread::panicking() {
                    eprintln!(
                        "TempDirGuard cleanup failed while unwinding for {}: {err}",
                        self.0.display()
                    );
                } else {
                    panic!(
                        "TempDirGuard cleanup failed for {}: {err}",
                        self.0.display()
                    );
                }
            }
        }
    }
}

fn der(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let len: usize = parts.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(len + 6);
    out.push(tag);
    if len < 128 {
        out.push(len as u8);
    } else if len < 256 {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xff) as u8);
    }
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

fn der_utc_time(dt: chrono::DateTime<Utc>) -> Vec<u8> {
    let text = format!(
        "{:02}{:02}{:02}000000Z",
        dt.year() % 100,
        dt.month(),
        dt.day()
    );
    der(0x17, &[text.as_bytes()])
}

fn build_tls_server_config(common_name: &str) -> (Arc<ServerConfig>, String) {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
    let key =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap();
    let sig_alg = der(
        0x30,
        &[&[0x06, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]],
    );
    let ec_alg = der(
        0x30,
        &[
            &[0x06, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
            &[0x06, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
        ],
    );
    let spki = der(
        0x30,
        &[&ec_alg, &der(0x03, &[&[0], key.public_key().as_ref()])],
    );
    let attr = der(
        0x30,
        &[&[0x06, 3, 0x55, 0x04, 0x03], &der(0x0c, &[common_name.as_bytes()])],
    );
    let name = der(0x30, &[&der(0x31, &[&attr])]);
    let now = Utc::now();
    let nb = der_utc_time(now - chrono::Duration::days(1));
    let na = der_utc_time(now + chrono::Duration::days(365));
    let validity = der(0x30, &[&nb, &na]);
    let mut serial = [0u8; 12];
    rng.fill(&mut serial).unwrap();
    serial[0] = (serial[0] & 0x3f) | 0x40;
    let serial_der = der(0x02, &[&serial]);
    let tbs = der(
        0x30,
        &[
            &[0xa0, 3, 0x02, 1, 2],
            &serial_der,
            &sig_alg,
            &name,
            &validity,
            &name,
            &spki,
        ],
    );
    let sig = key.sign(&rng, &tbs).unwrap();
    let cert_der = der(0x30, &[&tbs, &sig_alg, &der(0x03, &[&[0], sig.as_ref()])]);
    let pin = hex::encode(Sha256::digest(&cert_der));
    let cfg = ServerConfig::builder_with_provider(Arc::new(default_provider()))
        .with_protocol_versions(&[&version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert_der)],
            PrivatePkcs8KeyDer::from(pkcs8.as_ref().to_vec()).into(),
        )
        .unwrap();
    (Arc::new(cfg), pin)
}

#[derive(Clone, Debug)]
enum BundleBehavior {
    Normal,
    DropCompleteAckAfterStore,
    CloseOnFirstChunk,
    SlowStream(Duration),
    RejectInit(&'static str),
    RejectComplete(&'static str),
}

#[derive(Clone, Debug)]
enum EnvelopeBehavior {
    Normal,
    DropAck,
}

struct MockCloudNode {
    node_id: String,
    port: u16,
    pin: String,
    bundle_behavior: Arc<Mutex<BundleBehavior>>,
    bundle_inits: Arc<AtomicUsize>,
    stored_bundles: Arc<Mutex<HashMap<String, (String, Vec<u8>)>>>,
    received_envelopes: Arc<Mutex<Vec<(Value, Value)>>>,
    stop: CancellationToken,
    task: JoinHandle<()>,
}

impl MockCloudNode {
    async fn start(
        node_id: &str,
        bundle_behavior: BundleBehavior,
        envelope_behavior: EnvelopeBehavior,
    ) -> Self {
        let (server_cfg, pin) = build_tls_server_config(node_id);
        let acceptor = TlsAcceptor::from(server_cfg);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = CancellationToken::new();
        let bb = Arc::new(Mutex::new(bundle_behavior));
        let eb = Arc::new(Mutex::new(envelope_behavior));
        let bundle_inits = Arc::new(AtomicUsize::new(0));
        let stored_bundles: Arc<Mutex<HashMap<String, (String, Vec<u8>)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let received_envelopes: Arc<Mutex<Vec<(Value, Value)>>> =
            Arc::new(Mutex::new(Vec::new()));

        let nid = node_id.to_string();
        let stop_bg = stop.clone();
        let bb_bg = Arc::clone(&bb);
        let eb_bg = Arc::clone(&eb);
        let inits_bg = Arc::clone(&bundle_inits);
        let stored_bg = Arc::clone(&stored_bundles);
        let envs_bg = Arc::clone(&received_envelopes);

        let task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = stop_bg.cancelled() => break,
                    res = listener.accept() => res,
                };
                let Ok((stream, _)) = accepted else { break };
                let acceptor = acceptor.clone();
                let nid = nid.clone();
                let stop_conn = stop_bg.clone();
                let bb = Arc::clone(&bb_bg);
                let eb = Arc::clone(&eb_bg);
                let inits = Arc::clone(&inits_bg);
                let stored = Arc::clone(&stored_bg);
                let envs = Arc::clone(&envs_bg);
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let mut preface = [0u8; 5];
                    if tls.read_exact(&mut preface).await.is_err() || preface != WIRE_PREFACE {
                        return;
                    }
                    let challenge = "0123456789abcdef0123456789abcdef";
                    let hello = encode_json_frame(
                        frame_type::SERVER_HELLO,
                        &json!({
                            "protocol": PROTOCOL_VERSION,
                            "challenge": challenge,
                            "node_id": nid,
                            "node_state": "ACTIVE",
                            "epoch": 1,
                        }),
                    )
                    .unwrap();
                    if tls.write_all(&hello).await.is_err() {
                        return;
                    }
                    let Ok(auth_frame) = read_wire_frame(&mut tls).await else {
                        return;
                    };
                    if auth_frame.frame_type != frame_type::CLIENT_AUTH {
                        return;
                    }
                    let Ok(auth_body) = decode_json_frame_payload(&auth_frame.payload) else {
                        return;
                    };
                    let expected_hmac = compute_auth_hmac(
                        TEST_SECRET,
                        challenge,
                        auth_body["peer_id"].as_str().unwrap_or(""),
                        auth_body["machine_id"].as_str().unwrap_or(""),
                        auth_body["role"].as_str().unwrap_or("machine"),
                        auth_body["timestamp_ms"].as_i64().unwrap_or(0),
                    );
                    if auth_body["hmac"].as_str() != Some(expected_hmac.as_str()) {
                        return;
                    }
                    let auth_ok = encode_json_frame(
                        frame_type::AUTH_OK,
                        &json!({
                            "ok": true,
                            "node_id": nid,
                            "node_state": "ACTIVE",
                            "epoch": 1,
                        }),
                    )
                    .unwrap();
                    if tls.write_all(&auth_ok).await.is_err() {
                        return;
                    }

                    let mut staged: HashMap<String, (String, u64, Vec<u8>)> = HashMap::new();
                    loop {
                        let frame = tokio::select! {
                            _ = stop_conn.cancelled() => break,
                            res = read_wire_frame(&mut tls) => match res {
                                Ok(f) => f,
                                Err(_) => break,
                            }
                        };
                        match frame.frame_type {
                            frame_type::PING => {
                                let Ok(body) = decode_json_frame_payload(&frame.payload) else {
                                    break;
                                };
                                let pong = encode_json_frame(
                                    frame_type::PONG,
                                    &json!({
                                        "seq": body["seq"],
                                        "client_ts_ms": body["client_ts_ms"],
                                        "server_ts_ms": Utc::now().timestamp_millis(),
                                        "node_state": "ACTIVE",
                                        "free_bytes": 500_000_000u64,
                                    }),
                                )
                                .unwrap();
                                if tls.write_all(&pong).await.is_err() {
                                    break;
                                }
                            }
                            frame_type::BUNDLE_UPLOAD_INIT => {
                                inits.fetch_add(1, Ordering::SeqCst);
                                let Ok(body) = decode_json_frame_payload(&frame.payload) else {
                                    break;
                                };
                                let bid = body["bundle_id"].as_str().unwrap().to_string();
                                let sha = body["bundle_sha256"].as_str().unwrap().to_string();
                                let total = body["total_bytes"].as_u64().unwrap();
                                let req_id = body["req_id"].as_str().unwrap().to_string();
                                let behavior = bb.lock().unwrap().clone();
                                if let BundleBehavior::RejectInit(code) = behavior {
                                    let reply = encode_json_frame(
                                        frame_type::BUNDLE_COMPLETE,
                                        &json!({
                                            "req_id": req_id,
                                            "bundle_id": bid,
                                            "status": "ERROR",
                                            "error_code": code,
                                            "error_message": format!("synthetic reject {code}"),
                                        }),
                                    )
                                    .unwrap();
                                    let _ = tls.write_all(&reply).await;
                                    continue;
                                }
                                staged.insert(bid.clone(), (sha, total, Vec::new()));
                                let ready = encode_json_frame(
                                    frame_type::BUNDLE_COMPLETE,
                                    &json!({
                                        "req_id": req_id,
                                        "bundle_id": bid,
                                        "status": "READY_TO_STREAM",
                                    }),
                                )
                                .unwrap();
                                if tls.write_all(&ready).await.is_err() {
                                    break;
                                }
                            }
                            frame_type::BUNDLE_CHUNK => {
                                let behavior = bb.lock().unwrap().clone();
                                if matches!(behavior, BundleBehavior::CloseOnFirstChunk) {
                                    let _ = tls.shutdown().await;
                                    break;
                                }
                                if let BundleBehavior::SlowStream(pause) = behavior {
                                    sleep(pause).await;
                                }
                                let Ok((hdr, data)) = decode_hybrid_frame_payload(&frame.payload)
                                else {
                                    break;
                                };
                                let bid = hdr["bundle_id"].as_str().unwrap();
                                if let Some((_, _, buf)) = staged.get_mut(bid) {
                                    buf.extend_from_slice(data);
                                }
                            }
                            frame_type::BUNDLE_COMPLETE => {
                                let Ok(body) = decode_json_frame_payload(&frame.payload) else {
                                    break;
                                };
                                let bid = body["bundle_id"].as_str().unwrap().to_string();
                                let req_id = body["req_id"].as_str().unwrap().to_string();
                                let behavior = bb.lock().unwrap().clone();
                                if let Some((expected_sha, expected_bytes, data)) =
                                    staged.remove(&bid)
                                {
                                    let actual_sha = sha256_hex(&data);
                                    assert_eq!(data.len() as u64, expected_bytes);
                                    assert_eq!(actual_sha, expected_sha);
                                    match behavior {
                                        BundleBehavior::RejectComplete(code) => {
                                            let reply = encode_json_frame(
                                                frame_type::BUNDLE_COMPLETE,
                                                &json!({
                                                    "req_id": req_id,
                                                    "bundle_id": bid,
                                                    "status": "ERROR",
                                                    "error_code": code,
                                                    "error_message": format!("synthetic complete reject {code}"),
                                                }),
                                            )
                                            .unwrap();
                                            let _ = tls.write_all(&reply).await;
                                        }
                                        BundleBehavior::DropCompleteAckAfterStore => {
                                            // Simulate server storing the bundle completely,
                                            // while the BUNDLE_COMPLETE ACK is lost in flight!
                                            stored.lock().unwrap().insert(bid, (actual_sha, data));
                                        }
                                        BundleBehavior::Normal
                                        | BundleBehavior::CloseOnFirstChunk
                                        | BundleBehavior::SlowStream(_)
                                        | BundleBehavior::RejectInit(_) => {
                                            stored
                                                .lock()
                                                .unwrap()
                                                .insert(bid.clone(), (actual_sha.clone(), data));
                                            let reply = encode_json_frame(
                                                frame_type::BUNDLE_COMPLETE,
                                                &json!({
                                                    "req_id": req_id,
                                                    "bundle_id": bid,
                                                    "status": "STORED",
                                                    "total_bytes": expected_bytes,
                                                    "bundle_sha256": actual_sha,
                                                }),
                                            )
                                            .unwrap();
                                            if tls.write_all(&reply).await.is_err() {
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                            frame_type::RELAY_ENVELOPE => {
                                let Ok(env) = decode_json_frame_payload(&frame.payload) else {
                                    break;
                                };
                                let plain = decrypt_relay_payload(TEST_SECRET, &env, 64 * 1024 * 1024)
                                    .unwrap();
                                let payload: Value = serde_json::from_slice(&plain).unwrap();
                                envs.lock().unwrap().push((env.clone(), payload));
                                let behavior = eb.lock().unwrap().clone();
                                if matches!(behavior, EnvelopeBehavior::DropAck) {
                                    // Post-send ACK loss: keep socket open without sending ENVELOPE_ACK
                                    continue;
                                }
                                let ack = encode_json_frame(
                                    frame_type::ENVELOPE_ACK,
                                    &json!({
                                        "req_id": env["req_id"],
                                        "status": "CLOUD_STORED",
                                        "msg_id": env["msg_id"],
                                        "dedupe_key": env["dedupe_key"],
                                        "node_seq": 1,
                                        "stored_at_ms": Utc::now().timestamp_millis(),
                                    }),
                                )
                                .unwrap();
                                if tls.write_all(&ack).await.is_err() {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                });
            }
        });

        Self {
            node_id: node_id.to_string(),
            port,
            pin,
            bundle_behavior: bb,
            bundle_inits,
            stored_bundles,
            received_envelopes,
            stop,
            task,
        }
    }

    fn manifest_entry(&self, priority: i64, high_bandwidth: bool) -> Value {
        json!({
            "node_id": self.node_id,
            "state": "ACTIVE",
            "priority": priority,
            "cert_sha256": self.pin,
            "endpoints": [{
                "host": "127.0.0.1",
                "port": self.port,
                "high_bandwidth": high_bandwidth,
            }],
        })
    }

    async fn close(self) {
        self.stop.cancel();
        let _ = timeout(Duration::from_secs(2), self.task).await;
    }
}

fn build_pool_config(nodes: &[Value], request_timeout: Duration) -> CloudRelayPoolConfig {
    let manifest = sign_cluster_manifest(
        TEST_SECRET,
        &json!({
            "epoch": 1,
            "nodes": nodes,
            "entities": {},
            "tombstones": [],
        }),
    )
    .unwrap();
    let mut auth = NodeAuthConfig::new(TEST_SECRET, LOCAL_PEER, "development");
    auth.subscribed_entities = vec![LOCAL_PEER.to_string()];
    auth.request_timeout = request_timeout;
    let mut cfg = CloudRelayPoolConfig::new(auth, Some(manifest));
    cfg.auto_range_sync = false;
    cfg.connect_timeout = Duration::from_secs(3);
    cfg.startup_wait = Duration::from_secs(3);
    cfg.heartbeat_interval = Duration::from_secs(20);
    cfg.heartbeat_timeout = Duration::from_secs(3);
    cfg
}

async fn wait_nodes_authenticated(pool: &CloudRelayPool, expected: usize) {
    timeout(Duration::from_secs(4), async {
        while pool.authenticated_node_ids().len() < expected {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for mock cloud nodes to authenticate");
}

async fn wait_transport_nodes_authenticated(transport: &CloudRelayTransport, expected: usize) {
    timeout(Duration::from_secs(4), async {
        loop {
            let diag = transport.diagnostics();
            let ready = diag
                .pointer("/pool/nodes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|n| n["authenticated"] == true)
                        .count()
                })
                .unwrap_or(0);
            if ready >= expected {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for transport cloud nodes to authenticate");
}

fn peer_config() -> RelayPeerConfig {
    RelayPeerConfig {
        machine_id: "training".to_string(),
        peer_id: REMOTE_PEER.to_string(),
        sender_account: "fixture-sender".to_string(),
        relay_key: "fixture-relay-key".to_string(),
        group_id: "fixture-group".to_string(),
        route_generation: 1,
        channel: "cloud-relay".to_string(),
    }
}

fn build_dev_engine(root: &Path, upload_dir: &Path) -> Arc<CoreEngine> {
    let state_dir = root.join("state-dev");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open_in_memory().unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "adapters": [],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-plan23-dev-0123456789abcdef",
                "identity": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "*"
                },
                "caller_scope": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop"
                },
                "allowed_targets": [],
                "allowed_target_scopes": [
                    { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".to_string()],
            allowed_upload_roots: vec![upload_dir.to_path_buf()],
            peer_machine_ids: vec!["training".to_string()],
            file_bundle_peers: vec!["training".to_string()],
            super_admin_identities: Vec::new(),
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        ..DeploymentConfig::default()
    };
    CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap()
}

fn build_board_peer_engine(machine_id: &str, peer_machine: &str, root: &Path, upload_dir: &Path) -> Arc<CoreEngine> {
    let state_dir = root.join(format!("state-{machine_id}"));
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open_in_memory().unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": machine_id,
        "delivery_timeout_ms": 5000,
        "adapters": [],
        "principals": [
            {
                "id": format!("authorized-ag-{machine_id}"),
                "token": format!("tok-plan23-{machine_id}-0123456789"),
                "identity": { "machine_id": machine_id, "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": machine_id, "host": "antigravity", "surface": "desktop" },
                "allowed_targets": [],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec![format!("authorized-ag-{machine_id}")],
            allowed_upload_roots: vec![upload_dir.to_path_buf()],
            peer_machine_ids: vec![peer_machine.to_string()],
            file_bundle_peers: vec![peer_machine.to_string()],
            super_admin_identities: Vec::new(),
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        ..DeploymentConfig::default()
    };
    CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap()
}

/// 1) Real dual-node TLS pool: node-a stores the bundle then drops BUNDLE_COMPLETE ACK
///    (causing `BUNDLE_UPLOAD_TIMEOUT` `.unknown()`). Under a bounded total deadline (1.8s),
///    node-a must NOT starve node-b; upload_bundle must switch to node-b with the same bundle_id
///    and succeed within the original deadline.
#[tokio::test]
async fn pool_upload_bundle_fails_over_on_complete_ack_loss_and_preserves_budget_for_backup_node() {
    let temp = TempDirGuard::new("pool-failover-budget");
    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::DropCompleteAckAfterStore,
        EnvelopeBehavior::Normal,
    )
    .await;
    let node_b =
        MockCloudNode::start("node-b", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_secs(2),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let pool = CloudRelayPool::start(cfg, ring).await.unwrap();
    wait_nodes_authenticated(&pool, 2).await;

    let payload: Vec<u8> = (0..128_000).map(|i| (i % 251) as u8).collect();
    let bundle_path = temp.path().join("sample.bundle");
    fs::write(&bundle_path, &payload).unwrap();
    let bundle_sha = sha256_hex(&payload);

    let mut req = BundleUploadRequest::new(
        "plan23-budget-failover-bundle",
        &bundle_path,
        &bundle_sha,
        payload.len() as u64,
        REMOTE_PEER,
    );
    req.timeout = Some(Duration::from_millis(2400));

    let cancel = CancellationToken::new();
    let started = Instant::now();
    let receipt = pool
        .upload_bundle(&req, Some("node-a"), &cancel)
        .await
        .expect("upload_bundle must fail over from node-a timeout to healthy node-b");
    let elapsed = started.elapsed();

    assert_eq!(receipt.node_id, "node-b");
    assert!(
        elapsed < Duration::from_millis(2400),
        "failover must finish inside total budget, took {elapsed:?}"
    );
    assert_eq!(node_a.bundle_inits.load(Ordering::SeqCst), 1);
    assert_eq!(node_b.bundle_inits.load(Ordering::SeqCst), 1);
    assert!(node_a
        .stored_bundles
        .lock()
        .unwrap()
        .contains_key("plan23-budget-failover-bundle"));
    assert!(node_b
        .stored_bundles
        .lock()
        .unwrap()
        .contains_key("plan23-budget-failover-bundle"));

    pool.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

/// 2) Full `CloudRelayTransport` send with attachment: node-a drops the TCP/TLS connection during
///    `BUNDLE_CHUNK` (`CONNECTION_CLOSED` `.unknown()`). Transport must transparently upload the
///    same bundle_id to node-b, embed `node-b` in `bundle_ref.node_id`, and emit EXACTLY ONE
///    business envelope across the cluster.
#[tokio::test]
async fn cloud_transport_bundle_failover_writes_backup_node_id_and_emits_exactly_one_envelope() {
    let temp = TempDirGuard::new("transport-chunk-close");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("archive.bin");
    let att_bytes = vec![0x42u8; 300_000];
    let att_sha = sha256_hex(&att_bytes);
    fs::write(&att_file, &att_bytes).unwrap();

    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::CloseOnFirstChunk,
        EnvelopeBehavior::Normal,
    )
    .await;
    let node_b =
        MockCloudNode::start("node-b", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_secs(2),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let mut opts = CloudRelayTransportOptions::new(vec![peer_config()], temp.path().join("staging"));
    opts.allowed_attachment_roots = vec![upload_dir.clone()];
    let transport = CloudRelayTransport::start(cfg, ring, opts, None)
        .await
        .unwrap();

    wait_transport_nodes_authenticated(&transport, 2).await;

    let req = RelaySendRequest {
        target_machine: "training".to_string(),
        op: "message".to_string(),
        dedupe_key: "plan23-chunk-close-1".to_string(),
        source: "antigravity/desktop/dev-1".to_string(),
        recipients: vec![json!("antigravity/desktop/train-1")],
        in_reply_to: None,
        body: "cross-machine attachment after node-a chunk disconnect".to_string(),
        meta: json!({
            "trace": "plan23",
            "__local_expected_attachment_digests": [{
                "name": "archive.bin",
                "bytes": att_bytes.len(),
                "sha256": att_sha,
            }]
        }),
        attachments: vec![RelayAttachmentRef {
            file_path: att_file,
            original_name: "archive.bin".to_string(),
        }],
    };

    let cancel = CancellationToken::new();
    let res = transport
        .send(&req, &cancel)
        .await
        .expect("transport must fail over bundle upload to node-b and succeed");

    assert_eq!(res.transport_mode, "cloud");
    assert_eq!(res.node_id.as_deref(), Some("node-b"));
    assert_eq!(
        node_a.bundle_inits.load(Ordering::SeqCst),
        1,
        "must prove node-a was actually tried first before failing over to node-b"
    );
    assert_eq!(node_b.bundle_inits.load(Ordering::SeqCst), 1);
    assert_eq!(node_a.received_envelopes.lock().unwrap().len(), 0);
    let b_envs = node_b.received_envelopes.lock().unwrap();
    assert_eq!(
        b_envs.len(),
        1,
        "exactly one business envelope must be published across all nodes"
    );
    let (_, payload) = &b_envs[0];
    assert_eq!(payload["bundle_ref"]["node_id"], "node-b");
    assert_eq!(payload["bundle_ref"]["transport"], "cloud");
    assert_eq!(payload["meta"]["trace"], "plan23");
    assert!(
        payload["meta"]
            .get("__local_expected_attachment_digests")
            .is_none(),
        "private local attachment digest metadata must NEVER be sent on the wire"
    );
    drop(b_envs);

    transport.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

/// 3) Definitive rejections (`BUNDLE_CONFLICT` on `BUNDLE_COMPLETE` `.unknown()` and
///    `BUNDLE_TOO_LARGE` on `BUNDLE_UPLOAD_INIT`) must NEVER fail over to node-b, and
///    `FallbackRelayTransport` must preserve them verbatim instead of masking them as
///    `bundle_transport_unavailable`.
#[tokio::test]
async fn pool_upload_bundle_never_fails_over_on_definitive_rejection() {
    let temp = TempDirGuard::new("pool-no-failover-reject");
    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::RejectComplete("BUNDLE_CONFLICT"),
        EnvelopeBehavior::Normal,
    )
    .await;
    let node_b =
        MockCloudNode::start("node-b", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_secs(2),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let pool = CloudRelayPool::start(cfg, ring).await.unwrap();
    wait_nodes_authenticated(&pool, 2).await;

    let payload = b"conflict-bundle-payload";
    let bundle_path = temp.path().join("conflict.bundle");
    fs::write(&bundle_path, payload).unwrap();
    let sha = sha256_hex(payload);

    let req = BundleUploadRequest::new(
        "plan23-conflict-1",
        &bundle_path,
        &sha,
        payload.len() as u64,
        REMOTE_PEER,
    );
    let cancel = CancellationToken::new();
    let err = pool
        .upload_bundle(&req, Some("node-a"), &cancel)
        .await
        .unwrap_err();
    assert_eq!(err.code, "BUNDLE_CONFLICT");
    assert_eq!(
        node_b.bundle_inits.load(Ordering::SeqCst),
        0,
        "definitive BUNDLE_CONFLICT from node-a must NOT fail over to node-b"
    );

    *node_a.bundle_behavior.lock().unwrap() = BundleBehavior::RejectInit("BUNDLE_TOO_LARGE");
    let req2 = BundleUploadRequest::new(
        "plan23-toolarge-1",
        &bundle_path,
        &sha,
        payload.len() as u64,
        REMOTE_PEER,
    );
    let err2 = pool
        .upload_bundle(&req2, Some("node-a"), &cancel)
        .await
        .unwrap_err();
    assert_eq!(err2.code, "BUNDLE_TOO_LARGE");
    assert_eq!(
        node_b.bundle_inits.load(Ordering::SeqCst),
        0,
        "definitive BUNDLE_TOO_LARGE from node-a must NOT fail over to node-b"
    );

    pool.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

/// 4) Strict boundary at `transport.rs:414`: once the attachment upload finishes and the business
///    envelope is published, an ACK loss (`outcome_unknown=true`) must NEVER retry on node-b and
///    must NEVER be reclassified into unsent `bundle_transport_unavailable` by `FallbackRelayTransport`.
#[tokio::test]
async fn post_envelope_publish_unknown_stays_strictly_unknown_and_never_reclassifies_unsent() {
    let temp = TempDirGuard::new("post-publish-unknown");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("doc.txt");
    fs::write(&att_file, b"important-attachment").unwrap();

    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::Normal,
        EnvelopeBehavior::DropAck,
    )
    .await;
    let node_b =
        MockCloudNode::start("node-b", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_millis(600),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let mut opts = CloudRelayTransportOptions::new(vec![peer_config()], temp.path().join("staging"));
    opts.allowed_attachment_roots = vec![upload_dir.clone()];
    let primary = CloudRelayTransport::start(cfg, ring, opts, None)
        .await
        .unwrap();
    wait_transport_nodes_authenticated(&primary, 2).await;

    let qq = Arc::new(DisabledBundlesQqBackend::new());
    let mut policy = FallbackPolicy::default();
    policy.allowed_attachment_roots = vec![upload_dir.clone()];
    let fallback_transport = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );

    let req = RelaySendRequest {
        target_machine: "training".to_string(),
        op: "message".to_string(),
        dedupe_key: "plan23-post-publish-unknown-1".to_string(),
        source: "antigravity/desktop/dev-1".to_string(),
        recipients: vec![json!("antigravity/desktop/train-1")],
        in_reply_to: None,
        body: "post-envelope ack loss must stay unknown".to_string(),
        meta: json!({}),
        attachments: vec![RelayAttachmentRef {
            file_path: att_file,
            original_name: "doc.txt".to_string(),
        }],
    };

    let cancel = CancellationToken::new();
    let err = fallback_transport.send(&req, &cancel).await.unwrap_err();
    assert!(
        err.outcome_unknown && err.request_sent == Some(true),
        "post-envelope ACK loss must stay outcome_unknown, got {err:?}"
    );
    assert_ne!(err.code, "bundle_transport_unavailable");
    assert!(!err.cloud_fallback_exhausted);
    assert_eq!(node_a.received_envelopes.lock().unwrap().len(), 1);
    assert_eq!(
        node_b.received_envelopes.lock().unwrap().len(),
        0,
        "publish_envelope_via must NEVER replay an uncertain envelope on node-b"
    );
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 0);

    fallback_transport.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

struct ScriptedCloudPrimary {
    healthy: AtomicBool,
    bundle_error: Mutex<Option<RelayError>>,
    text_error: Mutex<Option<RelayError>>,
    bundle_calls: AtomicUsize,
    text_calls: AtomicUsize,
}

impl ScriptedCloudPrimary {
    fn new(bundle_error: Option<RelayError>) -> Self {
        Self {
            healthy: AtomicBool::new(true),
            bundle_error: Mutex::new(bundle_error),
            text_error: Mutex::new(None),
            bundle_calls: AtomicUsize::new(0),
            text_calls: AtomicUsize::new(0),
        }
    }
}

impl RelayBackend for ScriptedCloudPrimary {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            self.text_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.text_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(RelaySendResult {
                relay_id: format!("rly-text-{}", request.dedupe_key),
                transport_mode: "cloud".to_string(),
                node_id: Some("node-b".to_string()),
                bundle_id: None,
            })
        })
    }

    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            self.bundle_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.bundle_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(RelaySendResult {
                relay_id: format!("rly-bundle-{}", request.dedupe_key),
                transport_mode: "cloud".to_string(),
                node_id: Some("node-b".to_string()),
                bundle_id: Some(format!("bnd-{}", request.dedupe_key)),
            })
        })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.to_string(),
            peer_id: format!("M_{target_machine}"),
            sender_account: "fixture".to_string(),
            relay_key: "fixture".to_string(),
            group_id: "fixture".to_string(),
            route_generation: 1,
        })
    }

    fn healthy(&self) -> bool {
        self.healthy.load(Ordering::SeqCst)
    }

    fn diagnostics(&self) -> Value {
        json!({ "healthy": self.healthy() })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

struct DisabledBundlesQqBackend {
    send_calls: AtomicUsize,
}

impl DisabledBundlesQqBackend {
    fn new() -> Self {
        Self {
            send_calls: AtomicUsize::new(0),
        }
    }
}

impl RelayBackend for DisabledBundlesQqBackend {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            self.send_calls.fetch_add(1, Ordering::SeqCst);
            Ok(RelaySendResult {
                relay_id: format!("qq-{}", request.dedupe_key),
                transport_mode: "qq_fallback".to_string(),
                node_id: None,
                bundle_id: None,
            })
        })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.to_string(),
            peer_id: format!("M_{target_machine}"),
            sender_account: "fixture".to_string(),
            relay_key: "fixture".to_string(),
            group_id: "fixture".to_string(),
            route_generation: 1,
        })
    }

    fn bundles_enabled(&self) -> bool {
        false
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "onebot_direct_disabled_bundles" })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// 5) Production `OneBotDirect` (`bundles_enabled() == false`) + `FallbackRelayTransport` +
///    `M4RelayBridge` + `CoreEngine`:
///    - Transient cloud upload error preserves `cloud_error_code` through `M4RelayBridge`, keeps
///      delivery in `prepared` for backoff retry (NOT permanent `failed_before_send`), and does
///      NOT poison `cloud_cooldown` for healthy text traffic.
///    - Even while `cloud_cooldown` IS active from an earlier text hiccup, a healthy cloud primary
///      is NEVER skipped for bundle sends (no synthetic `NO_ACTIVE_CLOUD_NODES`).
///    - Recovery delivers the previously `prepared` bundle cleanly on the next pass.
///    - Definitive `BUNDLE_TOO_LARGE` is NOT masked as `bundle_transport_unavailable` and settles
///      immediately as `failed_before_send`.
#[tokio::test]
async fn fallback_disabled_qq_bundles_preserves_cloud_error_retries_prepared_and_skips_cooldown_trap()
{
    let temp = TempDirGuard::new("fallback-transient-retry");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("bundle.zip");
    fs::write(&att_file, vec![0x7Au8; 8192]).unwrap();

    let primary = Arc::new(ScriptedCloudPrimary::new(Some(
        RelayError::new("BUNDLE_UPLOAD_TIMEOUT", "node-a upload timed out").before_send(),
    )));
    let qq = Arc::new(DisabledBundlesQqBackend::new());
    let mut policy = FallbackPolicy::default();
    policy.cloud_cooldown = Duration::from_secs(30);
    policy.allowed_attachment_roots = vec![upload_dir.clone()];
    let transport = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );

    let engine = build_dev_engine(temp.path(), &upload_dir);
    let bridge = M4RelayBridge::new(
        Arc::clone(&transport),
        "development".to_string(),
        vec!["training".to_string()],
        engine.shutdown.clone(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    // 5a) Direct bridge error preserves cloud_error_code in reason_code and details.
    let direct_err = bridge
        .send_frame(RelaySendRequest {
            target_machine: "training".to_string(),
            op: "message".to_string(),
            dedupe_key: "probe-direct-err".to_string(),
            source: "antigravity/desktop/dev-1".to_string(),
            recipients: vec![json!("antigravity/desktop/train-1")],
            in_reply_to: None,
            body: "probe".to_string(),
            meta: json!({}),
            attachments: vec![RelayAttachmentRef {
                file_path: att_file.clone(),
                original_name: "bundle.zip".to_string(),
            }],
        })
        .await
        .unwrap_err();
    assert_eq!(direct_err.code, "bundle_transport_unavailable");
    assert_eq!(
        direct_err.reason_code.as_deref(),
        Some("BUNDLE_UPLOAD_TIMEOUT"),
        "M4RelayBridge must preserve cloud_error_code into EngineError.reason_code"
    );
    assert_eq!(
        direct_err
            .details
            .as_ref()
            .and_then(|d| d.get("cloud_error_code"))
            .and_then(Value::as_str),
        Some("BUNDLE_UPLOAD_TIMEOUT")
    );
    assert!(direct_err.message.contains("BUNDLE_UPLOAD_TIMEOUT"));

    // 5b) Full CoreEngine send: transient bundle error stays `prepared` (NOT `failed_before_send`).
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let send_att = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan23-att-transient-1",
            "text": "transient attachment upload",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let att_did = send_att["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();

    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&att_did).unwrap().unwrap();
        assert_eq!(
            d["status"], "prepared",
            "transient cloud upload failure must retry in prepared, never die immediately as failed_before_send"
        );
        assert_eq!(d["error"]["code"], "bundle_transport_unavailable");
        assert!(d["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("BUNDLE_UPLOAD_TIMEOUT"));
    }

    // 5c) Healthy cloud text right after transient bundle failure must NOT be cooled down to QQ.
    let send_txt = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan23-txt-not-cooled-1",
            "text": "healthy text should stay on cloud",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let txt_did = send_txt["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&txt_did).unwrap().unwrap();
        assert_eq!(d["evidence"]["evidence"]["transport_mode"], "cloud");
    }
    assert_eq!(
        qq.send_calls.load(Ordering::SeqCst),
        0,
        "healthy cloud must not be forced into cooldown by a single bundle upload error"
    );

    // 5d) Arm real `cloud_cooldown` via a text error while primary remains healthy, then clear the
    //     bundle error and retry the prepared attachment -> MUST still hit primary cloud directly
    //     instead of skipping to synthetic NO_ACTIVE_CLOUD_NODES!
    *primary.text_error.lock().unwrap() =
        Some(RelayError::new("CONNECTION_CLOSED", "transient text drop").before_send());
    let cooled_txt = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "44444444-4444-4444-8444-444444444444"
            },
            "dedupe_key": "plan23-arm-cooldown",
            "text": "trigger cloud cooldown via text",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let cooled_did = cooled_txt["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&cooled_did).unwrap().unwrap();
        assert_eq!(d["evidence"]["evidence"]["transport_mode"], "qq_fallback");
    }
    assert_eq!(qq.send_calls.load(Ordering::SeqCst), 1);

    // Now clear bundle error and backoff, retry our prepared attachment while cloud_cooldown is active!
    *primary.bundle_error.lock().unwrap() = None;
    engine.clear_delivery_backoff(&att_did);
    let before_bundle_calls = primary.bundle_calls.load(Ordering::SeqCst);
    dispatch_pending_once(&engine).await;
    assert_eq!(
        primary.bundle_calls.load(Ordering::SeqCst),
        before_bundle_calls + 1,
        "bundle send must NOT skip a healthy cloud primary during text cooldown when QQ bundles are disabled"
    );
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&att_did).unwrap().unwrap();
        assert_eq!(d["status"], "unknown");
        assert_eq!(d["error"]["code"], "awaiting_remote_delivery_ack");
        assert_eq!(d["evidence"]["evidence"]["transport_mode"], "cloud");
    }

    // 5e) Definitive permanent rejection (`BUNDLE_TOO_LARGE`) must NOT be masked as
    //     `bundle_transport_unavailable` and must settle immediately as `failed_before_send`.
    *primary.bundle_error.lock().unwrap() =
        Some(RelayError::new("BUNDLE_TOO_LARGE", "exceeds cluster bundle limit").before_send());
    let send_big = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "55555555-5555-4555-8555-555555555555"
            },
            "dedupe_key": "plan23-att-too-large",
            "text": "too large attachment",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let big_did = send_big["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&big_did).unwrap().unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "BUNDLE_TOO_LARGE");
    }

    transport.close().await.unwrap();
}

struct CountingBridge {
    calls: AtomicUsize,
    next_error: Mutex<Option<EngineError>>,
}

impl RelayBridge for CountingBridge {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let err = self.next_error.lock().unwrap().clone();
        Box::pin(async move {
            if let Some(e) = err {
                return Err(e);
            }
            Ok(RelaySendResult {
                relay_id: format!("rly-{}", req.dedupe_key),
                transport_mode: "cloud".to_string(),
                node_id: Some("node-a".to_string()),
                bundle_id: None,
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "unused")) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _conversation_id: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "unused")) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _last_rounds: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "unused")) })
    }
}

/// 6) CAS mismatch anti-duplicate gate:
///    When `relay_dispatches` already holds `submitting`, `relayed`, or `unknown` (including after
///    crash recovery `recover_relay_dispatches()`), `dispatch_pending_once` MUST NOT invoke
///    `bridge.send_frame` (0 outbound calls) and must fail closed into `unknown`.
///    Also verifies bare permanent `bundle_transport_unavailable` (no transient cloud reason_code)
///    still settles as `failed_before_send`.
#[tokio::test]
async fn relay_dispatch_cas_mismatch_blocks_duplicate_outbound_send_with_zero_bridge_calls() {
    let temp = TempDirGuard::new("cas-mismatch-zero-send");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();

    let engine = build_dev_engine(temp.path(), &upload_dir);
    let bridge = Arc::new(CountingBridge {
        calls: AtomicUsize::new(0),
        next_error: Mutex::new(None),
    });
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    let cases = [
        ("submitting", false),
        ("relayed", false),
        ("unknown", false),
        ("submitting", true), // crash recovery -> recover_relay_dispatches() -> unknown
    ];
    let mut delivery_ids = Vec::new();

    for (idx, (phase, run_recover)) in cases.iter().enumerate() {
        let res = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": format!("66666666-6666-4666-8666-{idx:012}")
                },
                "dedupe_key": format!("plan23-cas-{idx}"),
                "text": format!("cas guard case {idx}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
        let req_id = format!("req_{did}");
        {
            let store = engine.lock_store();
            let rec = json!({
                "request_id": req_id,
                "to_machine": "training",
                "members": [],
                "remote": {},
            });
            store.stage_relay_dispatch(&rec).unwrap();
            let claimed = store.claim_relay_dispatch(&req_id).unwrap();
            assert!(claimed.is_some());
            if *phase != "submitting" {
                let mut upd = rec.clone();
                upd["phase"] = json!(*phase);
                let updated = store
                    .update_relay_dispatch(&req_id, "submitting", &upd)
                    .unwrap();
                assert!(updated.is_some());
            }
            if *run_recover {
                store.recover_relay_dispatches().unwrap();
            }
        }
        delivery_ids.push(did);
    }

    dispatch_pending_once(&engine).await;

    assert_eq!(
        bridge.calls.load(Ordering::SeqCst),
        0,
        "CAS mismatch on submitting/relayed/unknown MUST make zero outbound bridge calls"
    );
    {
        let store = engine.lock_store();
        for did in &delivery_ids {
            let d = store.get_delivery(did).unwrap().unwrap();
            assert_eq!(
                d["status"], "unknown",
                "pre-existing non-prepared relay_dispatch must fail closed to unknown, got {d:?}"
            );
            assert_eq!(d["error"]["code"], "relay_dispatch_already_claimed");
        }
    }

    // Bare permanent `bundle_transport_unavailable` (no transient cloud reason_code) keeps
    // existing `failed_before_send` contract.
    *bridge.next_error.lock().unwrap() = Some(
        EngineError::new(
            "bundle_transport_unavailable",
            "permanent attachment route disabled",
        )
        .with_known_unsent(true),
    );
    let perm_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "77777777-7777-4777-8777-777777777777"
            },
            "dedupe_key": "plan23-perm-bundle-unavail",
            "text": "permanent unavailable",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let perm_did = perm_res["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 1);
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&perm_did).unwrap().unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "bundle_transport_unavailable");
    }
}

/// 7) LAN direct failure falls back cleanly to cloud upload and emits exactly one cloud envelope
///    with `transport: "cloud"` and `node_id: "node-a"` (never treating LAN file upload/failure as
///    envelope delivery).
#[tokio::test]
async fn lan_push_failure_falls_back_to_cloud_and_emits_single_cloud_envelope() {
    let temp = TempDirGuard::new("lan-fallback-cloud");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("lan-fallback.bin");
    fs::write(&att_file, vec![0x33u8; 65_536]).unwrap();

    // Start a real LanDirectMesh on loopback configured with an unreachable peer port so
    // `push_bundle_file` fails cleanly and triggers cloud fallback.
    let mut lan_opts = LanDirectOptions::new(
        "development",
        LOCAL_PEER,
        TEST_SECRET,
        temp.path().join("lan-cache"),
    );
    lan_opts.allow_loopback = true;
    lan_opts.bind_addr = std::net::SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, 0);
    lan_opts.advertised_addrs = vec![std::net::Ipv4Addr::LOCALHOST];
    lan_opts
        .allowed_peers
        .insert("training".to_string(), REMOTE_PEER.to_string());
    lan_opts.connect_timeout = Duration::from_millis(150);
    lan_opts.handshake_timeout = Duration::from_millis(250);
    let lan = Arc::new(LanDirectMesh::start(lan_opts).await.unwrap());

    // Bind and immediately drop a port so TCP connect to peer fails fast.
    let dead_port = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };
    assert!(lan.update_peer_announcement(
        "training",
        &serde_json::to_value(&LanAnnouncement {
            v: 1,
            machine_id: "training".to_string(),
            peer_id: REMOTE_PEER.to_string(),
            addrs: vec![std::net::Ipv4Addr::LOCALHOST],
            port: dead_port,
            cert_sha256: "a".repeat(64),
            ts_ms: Utc::now().timestamp_millis(),
        })
        .unwrap(),
        false,
    ));

    let node_a =
        MockCloudNode::start("node-a", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;
    let cfg = build_pool_config(&[node_a.manifest_entry(100, true)], Duration::from_secs(2));
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let mut opts = CloudRelayTransportOptions::new(vec![peer_config()], temp.path().join("staging"));
    opts.allowed_attachment_roots = vec![upload_dir.clone()];
    let transport = CloudRelayTransport::start(cfg, ring, opts, Some(Arc::clone(&lan)))
        .await
        .unwrap();
    wait_transport_nodes_authenticated(&transport, 1).await;

    let req = RelaySendRequest {
        target_machine: "training".to_string(),
        op: "message".to_string(),
        dedupe_key: "plan23-lan-fallback-1".to_string(),
        source: "antigravity/desktop/dev-1".to_string(),
        recipients: vec![json!("antigravity/desktop/train-1")],
        in_reply_to: None,
        body: "lan fallback to cloud".to_string(),
        meta: json!({}),
        attachments: vec![RelayAttachmentRef {
            file_path: att_file,
            original_name: "lan-fallback.bin".to_string(),
        }],
    };
    let res = transport
        .send(&req, &CancellationToken::new())
        .await
        .expect("LAN failure must fall back to cloud bundle upload and succeed");
    assert_eq!(res.transport_mode, "cloud");
    assert_eq!(res.node_id.as_deref(), Some("node-a"));
    assert_eq!(
        lan.diagnostics()["stats"]["lan_fallback_count"],
        1,
        "must verify LAN path was actually attempted and recorded fallback before cloud upload"
    );
    let envs = node_a.received_envelopes.lock().unwrap();
    let msg_envs: Vec<&(Value, Value)> = envs
        .iter()
        .filter(|(_, payload)| payload["op"] == "message")
        .collect();
    assert_eq!(msg_envs.len(), 1);
    assert_eq!(msg_envs[0].1["bundle_ref"]["transport"], "cloud");
    assert_eq!(msg_envs[0].1["bundle_ref"]["node_id"], "node-a");
    drop(envs);

    transport.close().await.unwrap();
    lan.close().await;
    node_a.close().await;
}

struct BoardLoopbackCloudPrimary {
    peer_engine: std::sync::Weak<CoreEngine>,
    spool_dir: PathBuf,
    fail_bundles: AtomicBool,
    seq: AtomicUsize,
}

impl RelayBackend for BoardLoopbackCloudPrimary {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        self.deliver_loopback(request, false)
    }

    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        self.deliver_loopback(request, true)
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        Some(RelayRouteIdentity {
            machine_id: target_machine.to_string(),
            peer_id: format!("M_{target_machine}"),
            sender_account: "fixture".to_string(),
            relay_key: "fixture".to_string(),
            group_id: "fixture".to_string(),
            route_generation: 1,
        })
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "board_loopback_primary" })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl BoardLoopbackCloudPrimary {
    fn deliver_loopback<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        is_bundle: bool,
    ) -> RelayFuture<'call, RelaySendResult> {
        let peer_weak = self.peer_engine.clone();
        let spool = self.spool_dir.clone();
        let fail_bundles = self.fail_bundles.load(Ordering::SeqCst);
        let seq_no = self.seq.fetch_add(1, Ordering::SeqCst) as u64 + 1;
        let req = request.clone();
        Box::pin(async move {
            if is_bundle && !req.attachments.is_empty() && fail_bundles {
                sleep(Duration::from_millis(200)).await;
                return Err(
                    RelayError::new("BUNDLE_UPLOAD_TIMEOUT", "transient cloud upload timeout")
                        .before_send(),
                );
            }
            let mut inbound_atts = Vec::new();
            for (idx, att) in req.attachments.iter().enumerate() {
                let bytes = fs::read(&att.file_path).unwrap();
                let sha = sha256_hex(&bytes);
                let copied = spool.join(format!("in-{seq_no}-{idx}-{}", att.original_name));
                fs::write(&copied, &bytes).unwrap();
                inbound_atts.push(RelayInboundAttachment {
                    local_path: copied,
                    original_name: att.original_name.clone(),
                    bytes: bytes.len() as u64,
                    sha256: sha,
                });
            }
            let event = RelayInboundEvent {
                seq: seq_no,
                relay_id: format!("rly-board-{seq_no}"),
                from_machine: "development".to_string(),
                transport_mode: "cloud".to_string(),
                op: req.op.clone(),
                frame: json!({
                    "source": req.source,
                    "recipients": req.recipients,
                    "in_reply_to": req.in_reply_to,
                    "body": req.body,
                    "meta": req.meta,
                }),
                attachments: inbound_atts,
                received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            };
            if let Some(peer) = peer_weak.upgrade() {
                ingest_relay_inbound_event(&peer, event).await;
            }
            Ok(RelaySendResult {
                relay_id: format!("rly-board-{seq_no}"),
                transport_mode: "cloud".to_string(),
                node_id: Some("node-b".to_string()),
                bundle_id: None,
            })
        })
    }
}

/// 8) Board file sync queue resilience:
///    When `board_delta` with attachment hits transient `bundle_transport_unavailable` (backed by
///    `BUNDLE_UPLOAD_TIMEOUT`), the post text still delivers once, the file queue enters backoff
///    relative to the actual failure timestamp (NOT permanent `failed`), and once cloud recovers,
///    the next pass uploads ONLY the missing file without creating any duplicate board post.
#[tokio::test]
async fn board_file_sync_transient_bundle_error_backs_off_and_recovers_without_duplicate_posts() {
    let temp = TempDirGuard::new("board-transient-recover");
    let upload_dir = temp.path().join("uploads");
    let spool_dir = temp.path().join("spool");
    fs::create_dir_all(&upload_dir).unwrap();
    fs::create_dir_all(&spool_dir).unwrap();

    let payload_file = upload_dir.join("report.txt");
    fs::write(&payload_file, b"board-file-sync-transient-recovery-body").unwrap();

    let dev_engine = build_board_peer_engine("development", "training", temp.path(), &upload_dir);
    let train_engine = build_board_peer_engine("training", "development", temp.path(), &upload_dir);

    let primary = Arc::new(BoardLoopbackCloudPrimary {
        peer_engine: Arc::downgrade(&train_engine),
        spool_dir: spool_dir.clone(),
        fail_bundles: AtomicBool::new(true),
        seq: AtomicUsize::new(0),
    });
    let qq = Arc::new(DisabledBundlesQqBackend::new());
    let mut policy = FallbackPolicy::default();
    policy.allowed_attachment_roots = vec![
        upload_dir.clone(),
        dev_engine.state_dir.clone(),
    ];
    let fallback_transport = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );
    let bridge = M4RelayBridge::new_with_board_storage_roots(
        Arc::clone(&fallback_transport),
        "development".to_string(),
        vec!["training".to_string()],
        vec![dev_engine.state_dir.join("boards")],
        dev_engine.shutdown.clone(),
    );
    dev_engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let dev_principal = dev_engine.config.principals[0].clone();
    let dev_caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "aaaaaaaa-1111-4111-8111-111111111111".to_string(),
    };
    let created = handle_board_tool(
        &dev_engine,
        &dev_principal,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Plan23 Board Sync",
            "members": [
                {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "bbbbbbbb-2222-4222-8222-222222222222"
                }
            ]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    let posted = handle_board_tool(
        &dev_engine,
        &dev_principal,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "post with attachment under cloud blip",
            "files": [{ "path": payload_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let file_id = posted["post"]["files"][0]["file_id"]
        .as_str()
        .unwrap()
        .to_string();

    let cooldown: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(
        &dev_engine,
        bridge.as_ref(),
        &["training".to_string()],
        &cooldown,
    )
    .await;
    let fail_returned_ms = Utc::now().timestamp_millis();

    // 1) Post text arrived on training (count == 1), file is pending retry (NOT permanent failed).
    {
        let train_store = train_engine.lock_store();
        let posts = train_store
            .read_board_posts(&board_id, 0, 20, None)
            .unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].files.len(), 1);
        assert_ne!(posts[0].files[0].local_status, BoardFileLocalStatus::Ready);
    }
    {
        let mut dev_store = dev_engine.lock_store();
        let due_later = dev_store
            .list_due_board_file_sync_items("training", Utc::now().timestamp_millis() + 600_000, 16)
            .unwrap();
        let qitem = due_later
            .iter()
            .find(|i| i.board_id == board_id && i.file_id == file_id)
            .expect("transient board file failure must remain scheduled in sync queue, not failed");
        assert_eq!(qitem.status, BoardFileSyncStatus::Pending);
        assert_eq!(qitem.retry_count, 1);
        // Must schedule 15s relative to actual failure return time (not pass-start time, which
        // lagged by the 200ms simulated upload failure!).
        assert!(
            qitem.next_retry_at >= fail_returned_ms + 14_850,
            "board file backoff must be scheduled >=15s from failure return time (got delta={}ms)",
            qitem.next_retry_at - fail_returned_ms
        );
        // Make it immediately due for the recovery pass.
        dev_store
            .patch_board_file_sync_status(
                &board_id,
                &file_id,
                "training",
                BoardFileSyncPatch {
                    expected_status: BoardFileSyncStatus::Pending,
                    status: BoardFileSyncStatus::Pending,
                    retry_count: Some(qitem.retry_count),
                    next_retry_at: Some(0),
                    last_error: None,
                    now_iso: &Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                },
            )
            .unwrap();
    }

    // 2) Cloud recovers -> next sync pass transfers ONLY the file, post count remains 1.
    primary.fail_bundles.store(false, Ordering::SeqCst);
    run_board_sync_pass(
        &dev_engine,
        bridge.as_ref(),
        &["training".to_string()],
        &cooldown,
    )
    .await;

    {
        let train_store = train_engine.lock_store();
        let posts = train_store
            .read_board_posts(&board_id, 0, 20, None)
            .unwrap();
        assert_eq!(
            posts.len(),
            1,
            "file-only recovery pass must NEVER create a duplicate board post"
        );
        assert_eq!(posts[0].files[0].local_status, BoardFileLocalStatus::Ready);
        let ready_path = train_engine.state_dir.join(&posts[0].files[0].rel_path);
        assert_eq!(
            fs::read(&ready_path).unwrap(),
            b"board-file-sync-transient-recovery-body"
        );
    }

    fallback_transport.close().await.unwrap();
    drop(bridge);
    drop(dev_engine);
    drop(train_engine);
}

/// 9) Slow-but-steady large upload positive case:
///    With 2 equally slow nodes and an explicit 3.0s total deadline, a continuous multi-chunk
///    backpressured upload exceeding 1.5s (> 3.0s / 2) must complete cleanly on node-a instead
///    of being prematurely cut in half and killed on both nodes.
#[tokio::test]
async fn pool_upload_bundle_preserves_full_streaming_budget_for_slow_steady_uploads() {
    let temp = TempDirGuard::new("pool-slow-steady");
    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::SlowStream(Duration::from_millis(55)),
        EnvelopeBehavior::Normal,
    )
    .await;
    let node_b = MockCloudNode::start(
        "node-b",
        BundleBehavior::SlowStream(Duration::from_millis(55)),
        EnvelopeBehavior::Normal,
    )
    .await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_secs(4),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let pool = CloudRelayPool::start(cfg, ring).await.unwrap();
    wait_nodes_authenticated(&pool, 2).await;

    // 32 chunks of 256 KiB (8 MiB) at 55ms/chunk -> ~1.8s total continuous upload (> 3.0s / 2),
    // large enough to engage real loopback TCP backpressure while completing well inside 3.0s.
    let payload: Vec<u8> = (0..(32 * 256 * 1024)).map(|i| (i % 251) as u8).collect();
    let bundle_path = temp.path().join("slow-steady.bundle");
    fs::write(&bundle_path, &payload).unwrap();
    let bundle_sha = sha256_hex(&payload);

    let mut req = BundleUploadRequest::new(
        "plan23-slow-steady-1",
        &bundle_path,
        &bundle_sha,
        payload.len() as u64,
        REMOTE_PEER,
    );
    req.timeout = Some(Duration::from_millis(3000));

    let started = Instant::now();
    let receipt = pool
        .upload_bundle(&req, Some("node-a"), &CancellationToken::new())
        .await
        .expect("continuous slow upload within full budget must succeed without being halved");
    assert_eq!(receipt.node_id, "node-a");
    assert!(
        started.elapsed() >= Duration::from_millis(1500),
        "positive test must genuinely run past half the total deadline (took {:?})",
        started.elapsed()
    );
    assert_eq!(node_a.bundle_inits.load(Ordering::SeqCst), 1);
    assert_eq!(node_b.bundle_inits.load(Ordering::SeqCst), 0);

    pool.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

/// 10) Real server transient storage codes (`BUNDLE_INIT_FAILED` / `BUNDLE_FINALIZE_FAILED`):
///     - Single-node `BUNDLE_INIT_FAILED` or `BUNDLE_FINALIZE_FAILED` fails over to node-b.
///     - When ALL nodes return `BUNDLE_FINALIZE_FAILED` under disabled QQ bundles, `CoreEngine`
///       keeps the delivery in `prepared` for backoff retry instead of `failed_before_send`.
#[tokio::test]
async fn pool_and_engine_handle_server_transient_init_and_finalize_failures() {
    let temp = TempDirGuard::new("pool-init-finalize-fail");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("payload.bin");
    fs::write(&att_file, vec![0x55u8; 32_768]).unwrap();

    let node_a = MockCloudNode::start(
        "node-a",
        BundleBehavior::RejectInit("BUNDLE_INIT_FAILED"),
        EnvelopeBehavior::Normal,
    )
    .await;
    let node_b =
        MockCloudNode::start("node-b", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;

    let cfg = build_pool_config(
        &[
            node_a.manifest_entry(100, true),
            node_b.manifest_entry(80, false),
        ],
        Duration::from_secs(2),
    );
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let pool = CloudRelayPool::start(cfg, ring).await.unwrap();
    wait_nodes_authenticated(&pool, 2).await;

    let payload = b"transient-node-storage-failure-check";
    let bpath = temp.path().join("check.bundle");
    fs::write(&bpath, payload).unwrap();
    let bsha = sha256_hex(payload);

    let r1 = pool
        .upload_bundle(
            &BundleUploadRequest::new("plan23-init-fail-1", &bpath, &bsha, payload.len() as u64, REMOTE_PEER),
            Some("node-a"),
            &CancellationToken::new(),
        )
        .await
        .expect("BUNDLE_INIT_FAILED on node-a must fail over to node-b");
    assert_eq!(r1.node_id, "node-b");
    assert_eq!(node_a.bundle_inits.load(Ordering::SeqCst), 1);
    assert_eq!(node_b.bundle_inits.load(Ordering::SeqCst), 1);

    *node_a.bundle_behavior.lock().unwrap() = BundleBehavior::RejectComplete("BUNDLE_FINALIZE_FAILED");
    let r2 = pool
        .upload_bundle(
            &BundleUploadRequest::new("plan23-fin-fail-1", &bpath, &bsha, payload.len() as u64, REMOTE_PEER),
            Some("node-a"),
            &CancellationToken::new(),
        )
        .await
        .expect("BUNDLE_FINALIZE_FAILED on node-a must fail over to node-b");
    assert_eq!(r2.node_id, "node-b");
    assert_eq!(node_a.bundle_inits.load(Ordering::SeqCst), 2);
    assert_eq!(node_b.bundle_inits.load(Ordering::SeqCst), 2);

    // Now make BOTH nodes fail with BUNDLE_FINALIZE_FAILED through full CloudRelayTransport +
    // FallbackRelayTransport (QQ bundles disabled) + CoreEngine -> must stay `prepared`!
    *node_b.bundle_behavior.lock().unwrap() = BundleBehavior::RejectComplete("BUNDLE_FINALIZE_FAILED");
    let mut opts = CloudRelayTransportOptions::new(vec![peer_config()], temp.path().join("staging"));
    opts.allowed_attachment_roots = vec![upload_dir.clone()];
    let primary = CloudRelayTransport::attach(
        NodeAuthConfig::new(TEST_SECRET, LOCAL_PEER, "development"),
        Arc::new(pool.clone()),
        opts,
        None,
    )
    .unwrap();
    let qq = Arc::new(DisabledBundlesQqBackend::new());
    let mut policy = FallbackPolicy::default();
    policy.allowed_attachment_roots = vec![upload_dir.clone()];
    let fb = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );

    let engine = build_dev_engine(temp.path(), &upload_dir);
    let bridge = M4RelayBridge::new(
        Arc::clone(&fb),
        "development".to_string(),
        vec!["training".to_string()],
        engine.shutdown.clone(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "88888888-8888-4888-8888-888888888888"
            },
            "dedupe_key": "plan23-both-fin-fail",
            "text": "both nodes finalize failed",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(
            d["status"], "prepared",
            "dual-node BUNDLE_FINALIZE_FAILED must stay prepared for retry, got {d:?}"
        );
        assert!(d["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("BUNDLE_FINALIZE_FAILED"));
    }

    fb.close().await.unwrap();
    pool.close().await.unwrap();
    node_a.close().await;
    node_b.close().await;
}

/// 11) Atomic SQLite transaction guard for `claim_relay_dispatch` + `update_message`:
///     Inject a SQLite BEFORE UPDATE trigger that aborts writing `relay_request_id` on `messages`.
///     Verify first pass makes 0 outbound calls and rolls back `relay_dispatches` (NO orphan
///     `submitting` row!), and removing the trigger allows the original delivery to send once.
#[tokio::test]
async fn relay_dispatch_claim_rolls_back_atomically_when_update_message_aborts() {
    let temp = TempDirGuard::new("atomic-claim-rollback");
    let state_dir = temp.path().join("state-dev");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&upload_dir).unwrap();
    let db_path = state_dir.join("core.sqlite");
    let store = CoreStore::open(&db_path).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "adapters": [],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-plan23-tx-0123456789abcdef",
                "identity": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "*"
                },
                "caller_scope": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop"
                },
                "allowed_targets": [],
                "allowed_target_scopes": [
                    { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    let bridge = Arc::new(CountingBridge {
        calls: AtomicUsize::new(0),
        next_error: Mutex::new(None),
    });
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "99999999-9999-4999-8999-999999999999"
            },
            "dedupe_key": "plan23-tx-rollback-1",
            "text": "atomic claim rollback check",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let req_id = format!("req_{did}");

    // Install trigger via a separate rusqlite connection on the same SQLite file to abort
    // `update_message` when `relay_request_id` is written.
    {
        let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
        raw_conn
            .execute_batch(
                "CREATE TRIGGER fail_relay_req_id_update
                 BEFORE UPDATE ON messages
                 WHEN json_extract(NEW.record_json, '$.relay_request_id') IS NOT NULL
                 BEGIN
                     SELECT RAISE(ABORT, 'injected_relay_request_id_failure');
                 END;",
            )
            .unwrap();
    }

    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 0);
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(d["status"], "prepared");
        assert!(
            store.read_relay_dispatch(&req_id).unwrap().is_none(),
            "failed update_message must roll back relay_dispatches instead of leaving orphan submitting"
        );
    }

    // Remove the trigger, clear delivery + target backoff, and verify the original delivery sends cleanly once.
    {
        let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
        raw_conn
            .execute_batch("DROP TRIGGER fail_relay_req_id_update;")
            .unwrap();
    }
    let target_key = res["delivery"]["target_key"].as_str().unwrap().to_string();
    engine.clear_delivery_backoff(&did);
    engine.clear_target_unavailable_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 1);
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(d["status"], "unknown");
        assert_eq!(d["error"]["code"], "awaiting_remote_delivery_ack");
    }

    drop(bridge);
    drop(engine);
}

/// 12) Cross-round retry content integrity + graceful shutdown `ABORT_ERR` + offline cloud short-circuit:
///     - Overwriting attachment A with same-name same-size file B during backoff aborts retry as
///       `failed_before_send (relay_attachment_modified)` with 0 second send and leaves file B intact.
///     - Pre-send `ABORT_ERR` (`known_unsent=true`) stays `prepared`; `FORBIDDEN` (`known_unsent=true`)
///       settles as `failed_before_send`.
///     - When cloud primary is completely offline (`healthy == false`) and QQ bundles are disabled,
///       `FallbackRelayTransport` short-circuits immediately without invoking `primary.send_bundle`.
#[tokio::test]
async fn retry_blocks_overwritten_attachment_preserves_shutdown_abort_and_short_circuits_offline_cloud()
{
    let temp = TempDirGuard::new("att-integrity-and-edges");
    let upload_dir = temp.path().join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let att_file = upload_dir.join("same-name.bin");
    let content_a = vec![0x11u8; 4096];
    let content_b = vec![0x22u8; 4096]; // exact same length, different content!
    fs::write(&att_file, &content_a).unwrap();

    let primary = Arc::new(ScriptedCloudPrimary::new(Some(
        RelayError::new("BUNDLE_UPLOAD_TIMEOUT", "transient timeout").before_send(),
    )));
    let qq = Arc::new(DisabledBundlesQqBackend::new());
    let mut policy = FallbackPolicy::default();
    policy.allowed_attachment_roots = vec![upload_dir.clone()];
    let transport = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::clone(&primary) as Arc<dyn RelayBackend>,
            Some(Arc::clone(&qq) as Arc<dyn RelayBackend>),
            policy,
        )
        .unwrap(),
    );

    // Offline cloud short-circuit check before engine runs:
    primary.healthy.store(false, Ordering::SeqCst);
    let offline_err = transport
        .send(
            &RelaySendRequest {
                target_machine: "training".to_string(),
                op: "message".to_string(),
                dedupe_key: "plan23-offline-short-circuit".to_string(),
                source: "antigravity/desktop/dev-1".to_string(),
                recipients: vec![json!("antigravity/desktop/train-1")],
                in_reply_to: None,
                body: "offline cloud should short-circuit".to_string(),
                meta: json!({}),
                attachments: vec![RelayAttachmentRef {
                    file_path: att_file.clone(),
                    original_name: "same-name.bin".to_string(),
                }],
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(offline_err.code, "bundle_transport_unavailable");
    assert_eq!(
        offline_err.cloud_error_code.as_deref(),
        Some("NO_ACTIVE_CLOUD_NODES")
    );
    assert_eq!(
        primary.bundle_calls.load(Ordering::SeqCst),
        0,
        "offline primary with disabled QQ bundles must short-circuit without re-packing"
    );
    primary.healthy.store(true, Ordering::SeqCst);

    let engine = build_dev_engine(temp.path(), &upload_dir);
    let bridge = M4RelayBridge::new(
        Arc::clone(&transport),
        "development".to_string(),
        vec!["training".to_string()],
        engine.shutdown.clone(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };

    // 1) First attempt fails transiently -> returns to `prepared` with content A's digest pinned.
    let res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "abababab-1111-4111-8111-111111111111"
            },
            "dedupe_key": "plan23-overwrite-check",
            "text": "attachment overwrite protection",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    assert_eq!(primary.bundle_calls.load(Ordering::SeqCst), 1);
    {
        let store = engine.lock_store();
        assert_eq!(store.get_delivery(&did).unwrap().unwrap()["status"], "prepared");
    }

    // Overwrite file A with same-length file B during backoff, restore cloud, retry!
    fs::write(&att_file, &content_b).unwrap();
    *primary.bundle_error.lock().unwrap() = None;
    engine.clear_delivery_backoff(&did);
    dispatch_pending_once(&engine).await;
    assert_eq!(
        primary.bundle_calls.load(Ordering::SeqCst),
        1,
        "overwritten same-name same-size attachment MUST NOT be sent on retry"
    );
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "relay_attachment_modified");
    }
    assert_eq!(
        fs::read(&att_file).unwrap(),
        content_b,
        "newer user file B must remain untouched on disk"
    );

    // 2) Graceful shutdown pre-send ABORT_ERR stays `prepared`; uppercase FORBIDDEN fails before send.
    *primary.bundle_error.lock().unwrap() =
        Some(RelayError::new("ABORT_ERR", "shutdown before send").before_send());
    let abort_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "cdcdcdcd-2222-4222-8222-222222222222"
            },
            "dedupe_key": "plan23-abort-presend",
            "text": "shutdown pre-send abort",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let abort_did = abort_res["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&abort_did).unwrap().unwrap();
        assert_eq!(d["status"], "prepared");
        assert_eq!(d["error"]["code"], "ABORT_ERR");
    }

    *primary.bundle_error.lock().unwrap() =
        Some(RelayError::new("FORBIDDEN", "cluster denied upload").before_send());
    let forb_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "efefefef-3333-4333-8333-333333333333"
            },
            "dedupe_key": "plan23-forbidden-presend",
            "text": "uppercase forbidden",
            "attachment_refs": [att_file.to_string_lossy()],
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let forb_did = forb_res["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&forb_did).unwrap().unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "FORBIDDEN");
    }

    transport.close().await.unwrap();
    drop(bridge);
    drop(engine);

    // 3) Same-attempt race window between digest check and `pack_attachments` (up to 15s wait):
    //    `CloudRelayTransport` must verify `archive.packed.entries` against the internal digest
    //    BEFORE `transmit_attachment`, abort with `relay_attachment_modified.before_send`, keep
    //    0 cloud uploads and 0 QQ fallback calls, and leave file B untouched.
    let node_a =
        MockCloudNode::start("node-a", BundleBehavior::Normal, EnvelopeBehavior::Normal).await;
    let cfg = build_pool_config(&[node_a.manifest_entry(100, true)], Duration::from_secs(2));
    let ring = RelayRingStore::open_in_memory().unwrap().into_shared();
    let mut opts = CloudRelayTransportOptions::new(vec![peer_config()], temp.path().join("staging-race"));
    opts.allowed_attachment_roots = vec![upload_dir.clone()];
    let real_primary = CloudRelayTransport::start(cfg, ring, opts, None)
        .await
        .unwrap();
    wait_transport_nodes_authenticated(&real_primary, 1).await;
    let qq2 = Arc::new(DisabledBundlesQqBackend::new());
    let mut pol2 = FallbackPolicy::default();
    pol2.allowed_attachment_roots = vec![upload_dir.clone()];
    let fb2 = FallbackRelayTransport::with_policy(
        Arc::clone(&real_primary) as Arc<dyn RelayBackend>,
        Some(Arc::clone(&qq2) as Arc<dyn RelayBackend>),
        pol2,
    )
    .unwrap();

    // Request carries content_a's digest while disk now holds same-size content_b.
    let race_err = fb2
        .send(
            &RelaySendRequest {
                target_machine: "training".to_string(),
                op: "message".to_string(),
                dedupe_key: "plan23-pack-race-1".to_string(),
                source: "antigravity/desktop/dev-1".to_string(),
                recipients: vec![json!("antigravity/desktop/train-1")],
                in_reply_to: None,
                body: "mid-pack overwrite race".to_string(),
                meta: json!({
                    "__local_expected_attachment_digests": [{
                        "name": "same-name.bin",
                        "bytes": content_a.len(),
                        "sha256": sha256_hex(&content_a),
                    }]
                }),
                attachments: vec![RelayAttachmentRef {
                    file_path: att_file.clone(),
                    original_name: "same-name.bin".to_string(),
                }],
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(race_err.code, "relay_attachment_modified");
    assert!(race_err.known_unsent());
    assert!(!race_err.via_cloud_fallback);
    assert_eq!(
        node_a.bundle_inits.load(Ordering::SeqCst),
        0,
        "mismatched packed bundle must abort BEFORE uploading to cloud"
    );
    assert_eq!(
        qq2.send_calls.load(Ordering::SeqCst),
        0,
        "relay_attachment_modified must never fall back to QQ"
    );
    assert_eq!(fs::read(&att_file).unwrap(), content_b);

    fb2.close().await.unwrap();
    node_a.close().await;
}
