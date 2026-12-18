use std::collections::BTreeMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use rustls_pki_types::ServerName;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use cat_relay_server::config::ServerConfig;
use cat_relay_server::crypto::{
    compute_auth_hmac, compute_health_auth_token, compute_item_digest, compute_state_digest,
    decrypt_relay_payload, derive_access_pin_token, derive_pin_verifier_hash,
    encrypt_relay_payload, hmac_sha256_hex, random_hex, sha256_hex, verify_manifest_hmac,
    xor_in_place,
};
use cat_relay_server::protocol::{
    decode_hybrid_payload, encode_hybrid_frame, encode_json_frame, now_ms, read_frame,
    AdminControl, AdminResult, AuthOk, BucketSummary, BundleChunkHeader, BundleComplete,
    BundleDownloadReq, BundleDownloadResHeader, BundleReleaseAck, BundleUploadInit, ClientAuth,
    ClusterManifest, DrainNotice, EndpointDescriptor, EnvelopeAck, ErrorFrame, NodeDescriptor,
    NodeState, PingFrame, PlainPayload, PongFrame, RangeSyncReq, RangeSyncRes, RelayEnvelope,
    SenderDisplay, ServerHello, StateTrackUpdate, TombstoneRecord, BUCKET_DURATION_MS,
    BUNDLE_CHUNK_BYTES, FRAME_ADMIN_CONTROL, FRAME_ADMIN_RESULT, FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK,
    FRAME_BUNDLE_COMPLETE, FRAME_BUNDLE_DOWNLOAD_REQ, FRAME_BUNDLE_DOWNLOAD_RES,
    FRAME_BUNDLE_RELEASE_ACK, FRAME_BUNDLE_UPLOAD_INIT, FRAME_CLIENT_AUTH, FRAME_DRAIN_NOTICE,
    FRAME_ENVELOPE_ACK, FRAME_ERROR_FRAME, FRAME_PEER_PRESENCE, FRAME_PING, FRAME_PONG,
    FRAME_RANGE_SYNC_REQ, FRAME_RANGE_SYNC_RES, FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO,
    FRAME_STATE_TRACK_UPDATE, FRAME_TOPOLOGY_UPDATE, MAGIC_PREAMBLE, PROTOCOL_VERSION,
};
use cat_relay_server::server::RelayServer;
use cat_relay_server::tls_cert::build_pinned_tls_client_config;
use cat_relay_server::webhook::handle_http_connection;

const SECRET: &str = "integration-test-cluster-secret-2026";

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("cat-relay-it-{tag}-{}", random_hex(6)));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct TestNode {
    addr: SocketAddr,
    cert_sha256: String,
    node_id: String,
    state: std::sync::Arc<cat_relay_server::server::ServerState>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<Result<(), String>>>,
    _dir: TempDirGuard,
}

impl TestNode {
    async fn start(node_id: &str) -> Self {
        let dir = TempDirGuard::new(node_id);
        let cfg = ServerConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            data_dir: dir.0.clone(),
            node_id: node_id.to_string(),
            cluster_secret: SECRET.to_string(),
            public_endpoints: vec![],
            ttl_days: 7,
            max_disk_mb: 64,
            print_fingerprint: false,
            priority: 100,
            worker_threads: 2,
            gc_interval_secs: 60,
            owner_ed25519_pk: None,
            social_retention_days: 14,
            social_max_disk_mb: 512,
            mixed_rooms_enabled: false,
            domain_root_pk: None,
            disable_v1_admin_write: false,
            tenant_default_quota_mb: 256,
            guest_pool_quota_mb: 512,
            v2_idle_timeout_ms: 180_000,
        };
        let srv = RelayServer::bind(cfg).await.unwrap();
        let addr = srv.local_addr();
        let state = srv.state();
        let cert_sha256 = state.cert.cert_sha256.clone();
        let (tx, rx) = oneshot::channel();
        let join = tokio::spawn(async move {
            srv.run_until(async move {
                let _ = rx.await;
            })
            .await
        });
        Self {
            addr,
            cert_sha256,
            node_id: node_id.to_string(),
            state,
            shutdown_tx: Some(tx),
            join: Some(join),
            _dir: dir,
        }
    }

    fn descriptor(&self) -> NodeDescriptor {
        NodeDescriptor {
            node_id: self.node_id.clone(),
            endpoints: vec![EndpointDescriptor {
                host: self.addr.ip().to_string(),
                port: self.addr.port(),
                high_bandwidth: true,
                servername: None,
            }],
            cert_sha256: self.cert_sha256.clone(),
            state: NodeState::Active,
            priority: 100,
            remote_relay: None,
        }
    }

    async fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(j) = self.join.take() {
            let _ = timeout(Duration::from_secs(5), j).await;
        }
    }
}

struct TestClient {
    stream: TlsStream<TcpStream>,
}

impl TestClient {
    async fn connect_raw_tls(addr: SocketAddr, cert_sha256: &str) -> Result<TlsStream<TcpStream>, String> {
        let tls_cfg = build_pinned_tls_client_config(cert_sha256)?;
        let connector = TlsConnector::from(tls_cfg);
        let tcp = TcpStream::connect(addr)
            .await
            .map_err(|e| format!("tcp connect: {e}"))?;
        let _ = tcp.set_nodelay(true);
        let sni = ServerName::try_from("127.0.0.1".to_string()).unwrap();
        connector
            .connect(sni, tcp)
            .await
            .map_err(|e| format!("tls connect: {e}"))
    }

    async fn connect_and_auth(
        addr: SocketAddr,
        cert_sha256: &str,
        peer_id: &str,
        role: &str,
        subscribed_entities: Vec<String>,
        access_tokens: BTreeMap<String, String>,
    ) -> Result<(Self, AuthOk), String> {
        let mut tls = Self::connect_raw_tls(addr, cert_sha256).await?;
        tls.write_all(MAGIC_PREAMBLE)
            .await
            .map_err(|e| format!("preamble write: {e}"))?;
        tls.flush().await.map_err(|e| format!("flush: {e}"))?;

        let (ft, payload) = timeout(Duration::from_secs(5), read_frame(&mut tls))
            .await
            .map_err(|_| "hello timeout".to_string())?
            .map_err(|e| format!("hello read: {e}"))?
            .ok_or("eof before hello")?;
        assert_eq!(ft, FRAME_SERVER_HELLO);
        let hello: ServerHello = serde_json::from_slice(&payload).unwrap();
        assert_eq!(hello.cert_sha256, cert_sha256);

        let ts = now_ms();
        let hmac = compute_auth_hmac(SECRET, &hello.challenge, peer_id, peer_id, role, ts);
        let auth = ClientAuth {
            protocol: PROTOCOL_VERSION.to_string(),
            peer_id: peer_id.to_string(),
            machine_id: peer_id.to_string(),
            role: role.to_string(),
            timestamp_ms: ts,
            hmac,
            subscribed_entities,
            access_tokens,
            known_epoch: 0,
        };
        let frame = encode_json_frame(FRAME_CLIENT_AUTH, &auth)?;
        tls.write_all(&frame).await.map_err(|e| format!("auth write: {e}"))?;
        tls.flush().await.map_err(|e| format!("flush: {e}"))?;

        let (ft2, p2) = timeout(Duration::from_secs(5), read_frame(&mut tls))
            .await
            .map_err(|_| "auth_ok timeout".to_string())?
            .map_err(|e| format!("auth_ok read: {e}"))?
            .ok_or("eof before auth_ok")?;
        if ft2 == FRAME_ERROR_FRAME {
            let err: ErrorFrame = serde_json::from_slice(&p2).unwrap();
            return Err(format!("ERROR:{}:{}", err.code, err.message));
        }
        assert_eq!(ft2, FRAME_AUTH_OK);
        let auth_ok: AuthOk = serde_json::from_slice(&p2).unwrap();
        assert!(verify_manifest_hmac(SECRET, &auth_ok.manifest));
        Ok((Self { stream: tls }, auth_ok))
    }

    async fn send_json<T: serde::Serialize>(&mut self, ft: u8, val: &T) {
        let frame = encode_json_frame(ft, val).unwrap();
        self.stream.write_all(&frame).await.unwrap();
        self.stream.flush().await.unwrap();
    }

    async fn send_raw(&mut self, frame: &[u8]) {
        self.stream.write_all(frame).await.unwrap();
        self.stream.flush().await.unwrap();
    }

    async fn read_next_skip_presence(&mut self) -> (u8, Vec<u8>) {
        loop {
            let (ft, payload) = timeout(Duration::from_secs(5), read_frame(&mut self.stream))
                .await
                .expect("read frame timeout")
                .expect("read frame io err")
                .expect("unexpected EOF");
            if ft == FRAME_PEER_PRESENCE {
                continue;
            }
            return (ft, payload);
        }
    }

    async fn read_expected<T: serde::de::DeserializeOwned>(&mut self, expected_ft: u8) -> T {
        loop {
            let (ft, payload) = self.read_next_skip_presence().await;
            if ft == expected_ft {
                return serde_json::from_slice(&payload).unwrap();
            }
            if expected_ft != FRAME_TOPOLOGY_UPDATE
                && expected_ft != FRAME_DRAIN_NOTICE
                && matches!(ft, FRAME_TOPOLOGY_UPDATE | FRAME_DRAIN_NOTICE)
            {
                continue;
            }
            panic!(
                "expected frame 0x{expected_ft:02x}, got 0x{ft:02x}: {}",
                String::from_utf8_lossy(&payload)
            );
        }
    }

    async fn admin(&mut self, req_id: &str, action: &str, params: serde_json::Value) -> AdminResult {
        self.send_json(
            FRAME_ADMIN_CONTROL,
            &AdminControl {
                req_id: req_id.to_string(),
                action: action.to_string(),
                params: Some(params),
                payload: None,
                extra: serde_json::Map::new(),
            },
        )
        .await;
        self.read_expected(FRAME_ADMIN_RESULT).await
    }
}

fn make_encrypted_envelope(
    msg_id: &str,
    dedupe_key: &str,
    from_peer: &str,
    target_entity: &str,
    body: &str,
    compression: &str,
    created_at_ms: i64,
) -> RelayEnvelope {
    let plain = PlainPayload {
        op: "message".to_string(),
        source: format!("{from_peer}/cid-1"),
        recipients: vec![target_entity.to_string()],
        in_reply_to: None,
        body: body.to_string(),
        meta: serde_json::json!({ "test": true }),
        bundle_ref: None,
        sender_display: SenderDisplay {
            title: "Test Chat".to_string(),
            host: "antigravity".to_string(),
            machine_id: from_peer.to_string(),
        },
    };
    let plain_bytes = serde_json::to_vec(&plain).unwrap();
    let enc = encrypt_relay_payload(
        SECRET,
        msg_id,
        from_peer,
        target_entity,
        "agent_peer",
        created_at_ms,
        compression,
        &plain_bytes,
    )
    .unwrap();
    RelayEnvelope {
        req_id: format!("req_{msg_id}"),
        msg_id: msg_id.to_string(),
        dedupe_key: dedupe_key.to_string(),
        from_peer: from_peer.to_string(),
        from_machine: from_peer.to_string(),
        target_entity: target_entity.to_string(),
        origin_kind: "agent_peer".to_string(),
        external_event_id: None,
        created_at_ms,
        ttl_sec: 604_800,
        compression: compression.to_string(),
        nonce_hex: enc.nonce_hex,
        ciphertext_b64: enc.ciphertext_b64,
        plain_sha256: enc.plain_sha256,
        backfill: false,
        drain_handoff: false,
        node_id: None,
        node_seq: 0,
        access_token: None,
        from_uid: None,
        enc_scheme: None,
        key_epoch: None,
        key_id: None,
        msg_salt_hex: None,
        sender_device_cert: None,
        sender_sig_hex: None,
        eph_x25519_pk: None,
    }
}

#[tokio::test]
async fn single_port_tls_pin_healthz_scanner_immunity_and_webhook() {
    let node = TestNode::start("node-web").await;

    // 1. Wrong cert pin must fail TLS handshake
    let bad_pin = TestClient::connect_raw_tls(node.addr, &"0".repeat(64)).await;
    assert!(bad_pin.is_err());

    // 2. Garbage preamble must silently close with 0 bytes
    {
        let mut s = TestClient::connect_raw_tls(node.addr, &node.cert_sha256)
            .await
            .unwrap();
        s.write_all(b"HELLO").await.unwrap();
        s.flush().await.unwrap();
        let mut out = Vec::new();
        let _ = timeout(Duration::from_secs(3), s.read_to_end(&mut out)).await;
        assert!(out.is_empty());
    }

    // 3. Invalid HMAC auth must silently close with 0 bytes after SERVER_HELLO
    {
        let mut s = TestClient::connect_raw_tls(node.addr, &node.cert_sha256)
            .await
            .unwrap();
        s.write_all(MAGIC_PREAMBLE).await.unwrap();
        s.flush().await.unwrap();
        let (ft, _) = read_frame(&mut s).await.unwrap().unwrap();
        assert_eq!(ft, FRAME_SERVER_HELLO);
        let bad_auth = ClientAuth {
            protocol: PROTOCOL_VERSION.to_string(),
            peer_id: "M_evil".to_string(),
            machine_id: "evil".to_string(),
            role: "machine".to_string(),
            timestamp_ms: now_ms(),
            hmac: "0".repeat(64),
            subscribed_entities: vec![],
            access_tokens: BTreeMap::new(),
            known_epoch: 0,
        };
        s.write_all(&encode_json_frame(FRAME_CLIENT_AUTH, &bad_auth).unwrap())
            .await
            .unwrap();
        s.flush().await.unwrap();
        let mut out = Vec::new();
        let _ = timeout(Duration::from_secs(3), s.read_to_end(&mut out)).await;
        assert!(out.is_empty());
    }

    // 4. Loopback GET /healthz returns 200 OK JSON with rss_kb
    {
        let mut s = TestClient::connect_raw_tls(node.addr, &node.cert_sha256)
            .await
            .unwrap();
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        s.flush().await.unwrap();
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await.unwrap();
        let resp_str = String::from_utf8(resp).unwrap();
        assert!(resp_str.starts_with("HTTP/1.1 200 OK\r\n"));
        let body_str = resp_str.split("\r\n\r\n").nth(1).unwrap();
        let body: serde_json::Value = serde_json::from_str(body_str).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["node_id"], "node-web");
        assert_eq!(body["state"], "ACTIVE");
        assert_eq!(body["epoch"], 1);
        assert!(body["rss_kb"].as_u64().unwrap() > 0);
    }

    // 5. Public IP scanner guardrail (#18): non-loopback unauthenticated GET /healthz & GET / -> 0 bytes!
    let public_peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99)), 54321);
    {
        let (mut client_end, server_end) = tokio::io::duplex(4096);
        let st = node.state.clone();
        let srv_task = tokio::spawn(async move {
            handle_http_connection(st, server_end, public_peer, *b"GET /").await;
        });
        client_end
            .write_all(b"healthz HTTP/1.1\r\nHost: 198.51.100.88\r\n\r\n")
            .await
            .unwrap();
        let mut resp = Vec::new();
        client_end.read_to_end(&mut resp).await.unwrap();
        srv_task.await.unwrap();
        assert!(
            resp.is_empty(),
            "public unauthenticated GET /healthz must silently drop without HTTP headers"
        );
    }
    {
        let (mut client_end, server_end) = tokio::io::duplex(4096);
        let st = node.state.clone();
        let srv_task = tokio::spawn(async move {
            handle_http_connection(st, server_end, public_peer, *b"GET /").await;
        });
        let auth_tok = compute_health_auth_token(SECRET);
        let req_tail = format!(
            "healthz HTTP/1.1\r\nHost: 198.51.100.88\r\nX-Relay-Auth: {auth_tok}\r\n\r\n"
        );
        client_end.write_all(req_tail.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        client_end.read_to_end(&mut resp).await.unwrap();
        srv_task.await.unwrap();
        let resp_str = String::from_utf8(resp).unwrap();
        assert!(resp_str.starts_with("HTTP/1.1 200 OK\r\n"));
    }

    // 6. Webhook registration + GitHub HMAC verification + real-time encrypted push to subscriber
    let (mut sub_client, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_dev",
        "admin",
        vec!["L_events".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    let reg = sub_client
        .admin(
            "adm_wh_1",
            "register_webhook",
            serde_json::json!({
                "hook_token": "tok_gh_ci_01",
                "target_entity": "L_events",
                "github_secret": "gh_super_secret"
            }),
        )
        .await;
    assert!(reg.ok);

    // Invalid signature -> 401
    {
        let mut s = TestClient::connect_raw_tls(node.addr, &node.cert_sha256)
            .await
            .unwrap();
        let body = r#"{"action":"opened","issue":{"number":42}}"#;
        let http = format!(
            "POST /hook/tok_gh_ci_01 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nX-Hub-Signature-256: sha256={}\r\n\r\n{}",
            body.len(),
            "0".repeat(64),
            body
        );
        s.write_all(http.as_bytes()).await.unwrap();
        s.flush().await.unwrap();
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await.unwrap();
        assert!(String::from_utf8(resp)
            .unwrap()
            .starts_with("HTTP/1.1 401 Unauthorized"));
    }

    // Valid signature -> 202 Accepted + subscriber receives encrypted external_event envelope
    {
        let mut s = TestClient::connect_raw_tls(node.addr, &node.cert_sha256)
            .await
            .unwrap();
        let body = r#"{"action":"opened","issue":{"number":42,"title":"Hello Cloud Relay"}}"#;
        let sig = hmac_sha256_hex(b"gh_super_secret", body.as_bytes());
        let http = format!(
            "POST /hook/tok_gh_ci_01 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-GitHub-Event: issues\r\nX-GitHub-Delivery: deliv-42\r\nX-Hub-Signature-256: sha256={}\r\n\r\n{}",
            body.len(),
            sig,
            body
        );
        s.write_all(http.as_bytes()).await.unwrap();
        s.flush().await.unwrap();
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await.unwrap();
        let resp_str = String::from_utf8(resp).unwrap();
        assert!(resp_str.starts_with("HTTP/1.1 202 Accepted"));
        let json_body: serde_json::Value =
            serde_json::from_str(resp_str.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(json_body["ok"], true);
        assert_eq!(json_body["node_seq"], 1);

        let pushed: RelayEnvelope = sub_client.read_expected(FRAME_RELAY_ENVELOPE).await;
        assert_eq!(pushed.origin_kind, "external_event");
        assert_eq!(pushed.target_entity, "L_events");
        assert_eq!(pushed.external_event_id.as_deref(), Some("deliv-42"));

        let dec = decrypt_relay_payload(
            SECRET,
            &pushed.msg_id,
            &pushed.from_peer,
            &pushed.target_entity,
            &pushed.origin_kind,
            pushed.created_at_ms,
            &pushed.compression,
            &pushed.nonce_hex,
            &pushed.ciphertext_b64,
            Some(&pushed.plain_sha256),
        )
        .unwrap();
        let plain: PlainPayload = serde_json::from_slice(&dec).unwrap();
        assert_eq!(plain.op, "external_event");
        assert_eq!(plain.body, body);
    }

    node.stop().await;
}

#[tokio::test]
async fn p2l_fanout_pin_state_track_and_bidirectional_range_sync() {
    let node = TestNode::start("node-sync").await;

    let (mut admin_cli, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_admin",
        "admin",
        vec![],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // Set PIN on L_secret_room
    let tok = derive_access_pin_token("L_secret_room", "meow-999");
    let verifier = derive_pin_verifier_hash(&tok);
    let pin_res = admin_cli
        .admin(
            "adm_pin",
            "set_entity_pin",
            serde_json::json!({
                "entity_id": "L_secret_room",
                "pin_verifier_hash": verifier,
            }),
        )
        .await;
    assert!(pin_res.ok);

    // Subscribing without PIN fails with ACCESS_PIN_REQUIRED
    let denied = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_guest",
        "machine",
        vec!["L_secret_room".to_string()],
        BTreeMap::new(),
    )
    .await;
    assert!(denied.err().unwrap().contains("ACCESS_PIN_REQUIRED"));

    // Connect M_dev & M_train with valid PIN token
    let mut tokens = BTreeMap::new();
    tokens.insert("L_secret_room".to_string(), tok.clone());

    let (mut dev, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_dev",
        "machine",
        vec!["L_secret_room".to_string(), "M_dev".to_string()],
        tokens.clone(),
    )
    .await
    .unwrap();

    let (mut train, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_train",
        "machine",
        vec!["L_secret_room".to_string(), "M_train".to_string()],
        tokens,
    )
    .await
    .unwrap();

    let now = now_ms();
    let e1 = make_encrypted_envelope(
        "msg_lz4_1",
        "dk_lz4_1",
        "M_dev",
        "L_secret_room",
        "payload compressed with lz4! payload compressed with lz4!",
        "lz4",
        now - 10_000,
    );
    dev.send_json(FRAME_RELAY_ENVELOPE, &e1).await;
    let ack1: EnvelopeAck = dev.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(ack1.status, "CLOUD_STORED");
    assert_eq!(ack1.node_seq, Some(1));

    // Train receives real-time fanout and decrypts
    let pushed1: RelayEnvelope = train.read_expected(FRAME_RELAY_ENVELOPE).await;
    assert_eq!(pushed1.msg_id, "msg_lz4_1");
    let dec1 = decrypt_relay_payload(
        SECRET,
        &pushed1.msg_id,
        &pushed1.from_peer,
        &pushed1.target_entity,
        &pushed1.origin_kind,
        pushed1.created_at_ms,
        &pushed1.compression,
        &pushed1.nonce_hex,
        &pushed1.ciphertext_b64,
        Some(&pushed1.plain_sha256),
    )
    .unwrap();
    let plain1: PlainPayload = serde_json::from_slice(&dec1).unwrap();
    assert!(plain1.body.contains("lz4"));

    // Duplicate dedupe_key returns DUPLICATE
    dev.send_json(FRAME_RELAY_ENVELOPE, &e1).await;
    let ack_dup: EnvelopeAck = dev.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(ack_dup.status, "DUPLICATE");
    assert_eq!(ack_dup.node_seq, Some(1));

    // StateTrackUpdate monotonic fanout
    let st4 = StateTrackUpdate {
        msg_id: "msg_lz4_1".to_string(),
        target_entity: "L_secret_room".to_string(),
        from_peer: "M_dev".to_string(),
        reporter_peer: "M_train".to_string(),
        stage: 4,
        ack_seq: 1,
        result: None,
        note: Some("injected".to_string()),
        meta: serde_json::json!({}),
        updated_at_ms: now,
    };
    train.send_json(FRAME_STATE_TRACK_UPDATE, &st4).await;
    let recv_st: StateTrackUpdate = dev.read_expected(FRAME_STATE_TRACK_UPDATE).await;
    assert_eq!(recv_st.stage, 4);
    assert_eq!(recv_st.reporter_peer, "M_train");

    // Bidirectional RangeSync: client claims empty + has extra local msg in another bucket
    let extra_ts = now - BUCKET_DURATION_MS * 2;
    let extra_env = make_encrypted_envelope(
        "msg_backfill_1",
        "dk_bf_1",
        "M_dev",
        "L_secret_room",
        "backfilled from client ring store",
        "deflate",
        extra_ts,
    );
    let extra_bid = extra_ts.div_euclid(BUCKET_DURATION_MS);
    let extra_digest = compute_item_digest(&extra_env.msg_id, &extra_env.plain_sha256);

    dev.send_json(
        FRAME_RANGE_SYNC_REQ,
        &RangeSyncReq {
            req_id: "rs_diff".to_string(),
            phase: "summary".to_string(),
            entities: vec!["L_secret_room".to_string()],
            tombstones: vec![],
            total_count: 1,
            total_xor_hex: hex::encode(extra_digest),
            state_xor_hex: None,
            buckets: vec![BucketSummary {
                bucket_id: extra_bid,
                count: 1,
                xor_hex: hex::encode(extra_digest),
            }],
            want_msg_ids: vec![],
            want_states_for: vec![],
            namespace: None,
        },
    )
    .await;
    let diff_res: RangeSyncRes = dev.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert!(!diff_res.in_sync);
    assert_eq!(diff_res.phase, "diff");
    let diffs = diff_res.diff_buckets.unwrap();
    let e1_bid = (now - 10_000).div_euclid(BUCKET_DURATION_MS);
    assert_eq!(
        diffs.get(&e1_bid.to_string()).unwrap(),
        &vec!["msg_lz4_1".to_string()]
    );
    // Cloud lacks extra_bid so it reports empty vec -> client knows to backfill!
    assert_eq!(diffs.get(&extra_bid.to_string()).unwrap(), &Vec::<String>::new());

    // Fetch missing server msg + state
    dev.send_json(
        FRAME_RANGE_SYNC_REQ,
        &RangeSyncReq {
            req_id: "rs_fetch".to_string(),
            phase: "fetch".to_string(),
            entities: vec![],
            tombstones: vec![],
            total_count: 0,
            total_xor_hex: String::new(),
            state_xor_hex: None,
            buckets: vec![],
            want_msg_ids: vec!["msg_lz4_1".to_string()],
            want_states_for: vec!["msg_lz4_1".to_string()],
            namespace: None,
        },
    )
    .await;
    let fetch_res: RangeSyncRes = dev.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert_eq!(fetch_res.envelopes.len(), 1);
    assert_eq!(fetch_res.state_updates.len(), 1);
    assert_eq!(fetch_res.state_updates[0].stage, 4);

    // Backfill client's extra msg to cloud
    let mut bf_env = extra_env.clone();
    bf_env.backfill = true;
    dev.send_json(FRAME_RELAY_ENVELOPE, &bf_env).await;
    let bf_ack: EnvelopeAck = dev.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(bf_ack.status, "CLOUD_STORED");

    // Re-sync summary now matches 100%
    let d1 = compute_item_digest(&e1.msg_id, &e1.plain_sha256);
    let mut total_xor = [0u8; 32];
    xor_in_place(&mut total_xor, &d1);
    xor_in_place(&mut total_xor, &extra_digest);

    dev.send_json(
        FRAME_RANGE_SYNC_REQ,
        &RangeSyncReq {
            req_id: "rs_done".to_string(),
            phase: "summary".to_string(),
            entities: vec!["L_secret_room".to_string()],
            tombstones: vec![],
            total_count: 2,
            total_xor_hex: hex::encode(total_xor),
            state_xor_hex: None,
            buckets: vec![
                BucketSummary {
                    bucket_id: extra_bid,
                    count: 1,
                    xor_hex: hex::encode(extra_digest),
                },
                BucketSummary {
                    bucket_id: e1_bid,
                    count: 1,
                    xor_hex: hex::encode(d1),
                },
            ],
            want_msg_ids: vec![],
            want_states_for: vec![],
            namespace: None,
        },
    )
    .await;
    let done_res: RangeSyncRes = dev.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert!(done_res.in_sync);
    assert_eq!(done_res.phase, "done");

    // Tombstone via RANGE_SYNC_REQ wipes message permanently
    dev.send_json(
        FRAME_RANGE_SYNC_REQ,
        &RangeSyncReq {
            req_id: "rs_tomb".to_string(),
            phase: "summary".to_string(),
            entities: vec!["L_secret_room".to_string()],
            tombstones: vec![TombstoneRecord {
                kind: "entity".to_string(),
                target_id: "L_secret_room".to_string(),
                deleted_at_ms: now,
            }],
            total_count: 0,
            total_xor_hex: "0".repeat(64),
            state_xor_hex: None,
            buckets: vec![],
            want_msg_ids: vec![],
            want_states_for: vec![],
            namespace: None,
        },
    )
    .await;
    let tomb_res: RangeSyncRes = dev.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert!(tomb_res.in_sync);
    assert_eq!(node.state.storage.stats().unwrap().stored_messages, 0);

    node.stop().await;
}

#[tokio::test]
async fn bundle_streaming_resume_and_auto_release() {
    let node = TestNode::start("node-bundle").await;
    let (mut cli, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_dev",
        "machine",
        vec!["L_files".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // Build a 180 KiB deterministic payload
    let mut payload = vec![0u8; 180 * 1024];
    for (i, b) in payload.iter_mut().enumerate() {
        *b = (i.wrapping_mul(31) ^ (i >> 8)) as u8;
    }
    let sha = sha256_hex(&payload);

    cli.send_json(
        FRAME_BUNDLE_UPLOAD_INIT,
        &BundleUploadInit {
            req_id: "b_init".to_string(),
            bundle_id: "bnd_stream_01".to_string(),
            bundle_sha256: sha.clone(),
            total_bytes: payload.len() as u64,
            target_entity: "L_files".to_string(),
            expected_receivers: vec!["M_a".to_string(), "M_b".to_string()],
            ttl_sec: 172_800,
            access_token: None,
            namespace: None,
        },
    )
    .await;
    let init_res: BundleComplete = cli.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(init_res.status.as_deref(), Some("READY_TO_STREAM"));

    let mut offset = 0usize;
    while offset < payload.len() {
        let end = (offset + BUNDLE_CHUNK_BYTES).min(payload.len());
        let frame = encode_hybrid_frame(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader {
                bundle_id: "bnd_stream_01".to_string(),
                offset: offset as u64,
                namespace: None,
            },
            &payload[offset..end],
        )
        .unwrap();
        cli.send_raw(&frame).await;
        offset = end;
    }

    cli.send_json(
        FRAME_BUNDLE_COMPLETE,
        &BundleComplete {
            req_id: "b_fin".to_string(),
            bundle_id: "bnd_stream_01".to_string(),
            finish: Some(true),
            ..Default::default()
        },
    )
    .await;
    let fin_res: BundleComplete = cli.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(fin_res.status.as_deref(), Some("STORED"));
    assert_eq!(fin_res.bundle_sha256.as_deref(), Some(sha.as_str()));

    // Resume download from offset 70_000
    let resume_offset = 70_000usize;
    cli.send_json(
        FRAME_BUNDLE_DOWNLOAD_REQ,
        &BundleDownloadReq {
            req_id: "b_dl_1".to_string(),
            bundle_id: "bnd_stream_01".to_string(),
            offset: resume_offset as u64,
            access_token: None,
            namespace: None,
        },
    )
    .await;

    let mut downloaded = Vec::new();
    loop {
        let (ft, raw) = cli.read_next_skip_presence().await;
        assert_eq!(ft, FRAME_BUNDLE_DOWNLOAD_RES);
        let (hdr, chunk): (BundleDownloadResHeader, &[u8]) = decode_hybrid_payload(&raw).unwrap();
        assert_eq!(hdr.offset, (resume_offset + downloaded.len()) as u64);
        downloaded.extend_from_slice(chunk);
        if hdr.eof {
            break;
        }
    }
    assert_eq!(downloaded, payload[resume_offset..]);

    // Spoofed release ACK from M_dev pretending to be M_a or M_b must NOT delete or credit M_a/M_b
    cli.send_json(
        FRAME_BUNDLE_RELEASE_ACK,
        &BundleReleaseAck {
            req_id: Some("rel_spoof_a".to_string()),
            bundle_id: "bnd_stream_01".to_string(),
            receiver_peer: "M_a".to_string(),
            namespace: None,
        },
    )
    .await;
    let spoof_res: BundleComplete = cli.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(spoof_res.status.as_deref(), Some("ACKED"));
    assert_eq!(node.state.storage.stats().unwrap().stored_bundles, 1);

    // Authenticated receivers M_a and M_b send release ACKs: first keeps file, second deletes immediately
    let (mut cli_a, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_a",
        "machine",
        vec!["L_files".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let (mut cli_b, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_b",
        "machine",
        vec!["L_files".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    cli_a
        .send_json(
            FRAME_BUNDLE_RELEASE_ACK,
            &BundleReleaseAck {
                req_id: Some("rel_1".to_string()),
                bundle_id: "bnd_stream_01".to_string(),
                receiver_peer: "M_wrong_ignored".to_string(),
                namespace: None,
            },
        )
        .await;
    let r1: BundleComplete = cli_a.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(r1.status.as_deref(), Some("ACKED"));
    assert_eq!(node.state.storage.stats().unwrap().stored_bundles, 1);

    cli_b
        .send_json(
            FRAME_BUNDLE_RELEASE_ACK,
            &BundleReleaseAck {
                req_id: Some("rel_2".to_string()),
                bundle_id: "bnd_stream_01".to_string(),
                receiver_peer: "M_b".to_string(),
                namespace: None,
            },
        )
        .await;
    let r2: BundleComplete = cli_b.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(r2.status.as_deref(), Some("RELEASED"));
    assert_eq!(node.state.storage.stats().unwrap().stored_bundles, 0);

    // Download after release must return BUNDLE_NOT_FOUND
    cli.send_json(
        FRAME_BUNDLE_DOWNLOAD_REQ,
        &BundleDownloadReq {
            req_id: "b_dl_gone".to_string(),
            bundle_id: "bnd_stream_01".to_string(),
            offset: 0,
            access_token: None,
            namespace: None,
        },
    )
    .await;
    let err: ErrorFrame = cli.read_expected(FRAME_ERROR_FRAME).await;
    assert_eq!(err.code, "BUNDLE_NOT_FOUND");

    node.stop().await;
}

#[tokio::test]
async fn two_node_real_tls_replace_node_drain_handoff_to_idle() {
    let old_node = TestNode::start("cloud-old").await;
    let new_node = TestNode::start("cloud-new").await;

    let (mut cli, _) = TestClient::connect_and_auth(
        old_node.addr,
        &old_node.cert_sha256,
        "M_dev",
        "admin",
        vec!["L_board".to_string(), "M_dev".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    let now = now_ms();
    // 1. Unsettled DM to offline peer
    let e_unsettled = make_encrypted_envelope(
        "msg_unsettled_1",
        "dk_u1",
        "M_dev",
        "M_offline",
        "waiting for offline machine",
        "none",
        now - 5000,
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_unsettled).await;
    assert_eq!(
        cli.read_expected::<EnvelopeAck>(FRAME_ENVELOPE_ACK)
            .await
            .status,
        "CLOUD_STORED"
    );

    // 2. Group message (always handed off)
    let e_group = make_encrypted_envelope(
        "msg_group_1",
        "dk_g1",
        "M_dev",
        "L_board",
        "group board floor",
        "lz4",
        now - 4000,
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_group).await;
    assert_eq!(
        cli.read_expected::<EnvelopeAck>(FRAME_ENVELOPE_ACK)
            .await
            .status,
        "CLOUD_STORED"
    );

    // 3. Settled DM (stage 5 done by target_entity -> should NOT be handed off)
    let e_settled = make_encrypted_envelope(
        "msg_settled_1",
        "dk_s1",
        "M_dev",
        "M_train",
        "already completed",
        "none",
        now - 3000,
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_settled).await;
    assert_eq!(
        cli.read_expected::<EnvelopeAck>(FRAME_ENVELOPE_ACK)
            .await
            .status,
        "CLOUD_STORED"
    );

    // State tracks
    cli.send_json(
        FRAME_STATE_TRACK_UPDATE,
        &StateTrackUpdate {
            msg_id: "msg_unsettled_1".to_string(),
            target_entity: "M_offline".to_string(),
            from_peer: "M_dev".to_string(),
            reporter_peer: "M_offline".to_string(),
            stage: 2,
            ack_seq: 1,
            result: None,
            note: None,
            meta: serde_json::json!({}),
            updated_at_ms: now,
        },
    )
    .await;
    cli.send_json(
        FRAME_STATE_TRACK_UPDATE,
        &StateTrackUpdate {
            msg_id: "msg_settled_1".to_string(),
            target_entity: "M_train".to_string(),
            from_peer: "M_dev".to_string(),
            reporter_peer: "M_train".to_string(),
            stage: 5,
            ack_seq: 1,
            result: Some("done".to_string()),
            note: None,
            meta: serde_json::json!({}),
            updated_at_ms: now,
        },
    )
    .await;

    // 4. Unreleased 150 KiB bundle on old_node
    let bundle_bytes: Vec<u8> = (0..(150 * 1024)).map(|i| (i % 251) as u8).collect();
    let bundle_sha = sha256_hex(&bundle_bytes);
    cli.send_json(
        FRAME_BUNDLE_UPLOAD_INIT,
        &BundleUploadInit {
            req_id: "b_init".to_string(),
            bundle_id: "bundle_drain_1".to_string(),
            bundle_sha256: bundle_sha.clone(),
            total_bytes: bundle_bytes.len() as u64,
            target_entity: "M_offline".to_string(),
            expected_receivers: vec!["M_offline".to_string()],
            ttl_sec: 172_800,
            access_token: None,
            namespace: None,
        },
    )
    .await;
    assert_eq!(
        cli.read_expected::<BundleComplete>(FRAME_BUNDLE_COMPLETE)
            .await
            .status
            .as_deref(),
        Some("READY_TO_STREAM")
    );
    let mut off = 0;
    while off < bundle_bytes.len() {
        let end = (off + BUNDLE_CHUNK_BYTES).min(bundle_bytes.len());
        let f = encode_hybrid_frame(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader {
                bundle_id: "bundle_drain_1".to_string(),
                offset: off as u64,
                namespace: None,
            },
            &bundle_bytes[off..end],
        )
        .unwrap();
        cli.send_raw(&f).await;
        off = end;
    }
    cli.send_json(
        FRAME_BUNDLE_COMPLETE,
        &BundleComplete {
            req_id: "b_fin".to_string(),
            bundle_id: "bundle_drain_1".to_string(),
            finish: Some(true),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        cli.read_expected::<BundleComplete>(FRAME_BUNDLE_COMPLETE)
            .await
            .status
            .as_deref(),
        Some("STORED")
    );

    // Ping barrier to guarantee state tracks committed before replace_node
    cli.send_json(
        FRAME_PING,
        &PingFrame {
            seq: 1,
            client_ts_ms: now_ms(),
        },
    )
    .await;
    let _: PongFrame = cli.read_expected(FRAME_PONG).await;

    // Trigger replace_node(cloud-old -> cloud-new)!
    cli.send_json(
        FRAME_ADMIN_CONTROL,
        &AdminControl {
            req_id: "adm_replace_1".to_string(),
            action: "replace_node".to_string(),
            params: Some(serde_json::json!({
                "old_node_id": "cloud-old",
                "new_node": new_node.descriptor(),
            })),
            payload: None,
            extra: serde_json::Map::new(),
        },
    )
    .await;

    // Client receives TOPOLOGY_UPDATE (epoch 2), DRAIN_NOTICE (DRAINING), ADMIN_RESULT,
    // and then asynchronously TOPOLOGY_UPDATE (epoch 3, IDLE) + DRAIN_NOTICE (IDLE)!
    let mut got_admin_ok = false;
    let mut got_draining_notice = false;
    let mut got_idle_topology = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !(got_admin_ok && got_draining_notice && got_idle_topology) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for drain lifecycle: admin={got_admin_ok}, drain={got_draining_notice}, idle={got_idle_topology}"
        );
        let (ft, raw) = cli.read_next_skip_presence().await;
        match ft {
            FRAME_ADMIN_RESULT => {
                let r: AdminResult = serde_json::from_slice(&raw).unwrap();
                assert!(r.ok);
                assert_eq!(r.manifest.unwrap().epoch, 2);
                got_admin_ok = true;
            }
            FRAME_DRAIN_NOTICE => {
                let dn: DrainNotice = serde_json::from_slice(&raw).unwrap();
                if dn.node_state == NodeState::Draining {
                    assert_eq!(dn.node_id, "cloud-old");
                    assert_eq!(dn.replacement_nodes[0].node_id, "cloud-new");
                    got_draining_notice = true;
                }
            }
            FRAME_TOPOLOGY_UPDATE => {
                let m: ClusterManifest = serde_json::from_slice(&raw).unwrap();
                assert!(verify_manifest_hmac(SECRET, &m));
                if m.epoch >= 3 && m.node_state("cloud-old") == NodeState::Idle {
                    got_idle_topology = true;
                }
            }
            _ => {}
        }
    }

    // Verify regular new writes to old_node are rejected with NODE_DRAINING
    let e_late = make_encrypted_envelope(
        "msg_late_1",
        "dk_late",
        "M_dev",
        "M_offline",
        "should be rejected",
        "none",
        now_ms(),
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_late).await;
    loop {
        let (ft, raw) = cli.read_next_skip_presence().await;
        if ft == FRAME_ENVELOPE_ACK {
            let ack: EnvelopeAck = serde_json::from_slice(&raw).unwrap();
            assert_eq!(ack.status, "REJECTED");
            assert_eq!(ack.error_code.as_deref(), Some("NODE_DRAINING"));
            break;
        }
    }

    // Verify old_node state is IDLE & drain stats are clean
    assert_eq!(old_node.state.cluster.current_state().await, NodeState::Idle);
    assert_eq!(old_node.state.cluster.current_epoch().await, 3);

    // Wait briefly for new_node manifest to reflect epoch 3
    for _ in 0..20 {
        if new_node.state.cluster.current_epoch().await >= 3 {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(new_node.state.cluster.current_epoch().await, 3);
    let new_manifest = new_node.state.cluster.current_manifest().await;
    assert_eq!(new_manifest.node_state("cloud-old"), NodeState::Idle);
    assert_eq!(new_manifest.node_state("cloud-new"), NodeState::Active);

    // Verify new_node holds the 2 unsettled envelopes, state tracks, and 150 KiB bundle!
    let new_stats = new_node.state.storage.stats().unwrap();
    assert_eq!(new_stats.stored_messages, 2);
    assert_eq!(new_stats.stored_bundles, 1);

    let (mut new_cli, auth_ok) = TestClient::connect_and_auth(
        new_node.addr,
        &new_node.cert_sha256,
        "M_offline",
        "machine",
        vec!["M_offline".to_string(), "L_board".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();
    assert_eq!(auth_ok.epoch, 3);

    // Fetch handed-off envelopes & state tracks from new_node
    new_cli
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_new_fetch".to_string(),
                phase: "fetch".to_string(),
                entities: vec![],
                tombstones: vec![],
                total_count: 0,
                total_xor_hex: String::new(),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec!["msg_unsettled_1".to_string(), "msg_group_1".to_string()],
                want_states_for: vec!["msg_unsettled_1".to_string()],
                namespace: None,
            },
        )
        .await;
    let fetched: RangeSyncRes = new_cli.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert_eq!(fetched.envelopes.len(), 2);
    assert!(fetched.envelopes.iter().all(|e| e.drain_handoff));
    assert!(fetched
        .state_updates
        .iter()
        .any(|s| s.msg_id == "msg_unsettled_1" && s.stage == 2));

    // Download handed-off 150 KiB bundle from new_node and verify exact SHA-256
    new_cli
        .send_json(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: "dl_handed_off".to_string(),
                bundle_id: "bundle_drain_1".to_string(),
                offset: 0,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let mut got_bundle = Vec::new();
    loop {
        let (ft, raw) = new_cli.read_next_skip_presence().await;
        assert_eq!(ft, FRAME_BUNDLE_DOWNLOAD_RES);
        let (hdr, chunk): (BundleDownloadResHeader, &[u8]) = decode_hybrid_payload(&raw).unwrap();
        got_bundle.extend_from_slice(chunk);
        if hdr.eof {
            break;
        }
    }
    assert_eq!(got_bundle.len(), bundle_bytes.len());
    assert_eq!(sha256_hex(&got_bundle), bundle_sha);

    old_node.stop().await;
    new_node.stop().await;
}

#[test]
fn gc_expires_old_messages_and_prunes_disk_watermark() {
    let dir = TempDirGuard::new("gc");
    let store = cat_relay_server::storage::RelayStorage::open(&dir.0, "node-gc", 7, 16).unwrap();
    let now = now_ms();

    let mut expired = make_encrypted_envelope(
        "msg_old",
        "dk_old",
        "M_dev",
        "M_train",
        "expired body",
        "none",
        now - 10 * 86_400_000, // 10 days ago > 7 days TTL
    );
    expired.ttl_sec = 604_800;
    store.store_envelope(expired).unwrap();

    let fresh = make_encrypted_envelope(
        "msg_fresh",
        "dk_fresh",
        "M_dev",
        "M_train",
        "fresh body",
        "none",
        now - 1000,
    );
    store.store_envelope(fresh).unwrap();

    assert_eq!(store.stats().unwrap().stored_messages, 2);
    let report = store.run_gc(now).unwrap();
    assert_eq!(report.expired_messages, 1);
    assert_eq!(store.stats().unwrap().stored_messages, 1);

    // Also test deterministic disk-watermark pruning with a tight 2 MiB budget and 2 MiB of bundles
    let dir2 = TempDirGuard::new("gc-watermark");
    let tight = cat_relay_server::storage::RelayStorage::open(&dir2.0, "node-gc2", 7, 2).unwrap();
    let chunk_data = vec![0x5Au8; 1_200_000];
    let sha = sha256_hex(&chunk_data);
    for (idx, age_ms) in [(1, 20_000i64), (2, 1_000i64)] {
        let bid = format!("bnd_wm_{idx}");
        let meta = cat_relay_server::protocol::BundleMeta {
            bundle_id: bid.clone(),
            bundle_sha256: sha.clone(),
            total_bytes: chunk_data.len() as u64,
            target_entity: "L_wm".to_string(),
            expected_receivers: vec!["M_a".to_string()],
            acked_receivers: vec![],
            created_at_ms: now - age_ms,
            ttl_sec: 172_800,
            completed: false,
        };
        tight.init_bundle_upload(meta).unwrap();
        tight.write_bundle_chunk(&bid, 0, &chunk_data).unwrap();
        tight.finalize_bundle_upload(&bid).unwrap();
    }
    assert_eq!(tight.stats().unwrap().stored_bundles, 2);
    let wm_report = tight.run_gc(now).unwrap();
    assert!(
        wm_report.pruned_bundles >= 1,
        "expected oldest bundle to be pruned when disk exceeds max_disk_mb"
    );
    // Oldest bundle (bnd_wm_1) must be evicted first, newest (bnd_wm_2) retained if under watermark
    assert!(tight.get_completed_bundle("bnd_wm_1").unwrap().is_none());
}

#[tokio::test]
async fn state_xor_mismatch_returns_states_and_pin_wildcard_tombstone_guest_hardening() {
    let node = TestNode::start("node-sec").await;

    let (mut owner_cli, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_owner",
        "owner",
        vec![],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // 1. Protect L_pin_room with PIN
    let tok = derive_access_pin_token("L_pin_room", "cat-pin-777");
    let verifier = derive_pin_verifier_hash(&tok);
    let pin_res = owner_cli
        .admin(
            "adm_pin_1",
            "set_entity_pin",
            serde_json::json!({
                "entity_id": "L_pin_room",
                "pin_verifier_hash": verifier,
            }),
        )
        .await;
    assert!(pin_res.ok);

    // 2. Non-cloud_peer wildcard "*" in subscribed_entities must be rejected with WILDCARD_FORBIDDEN
    let wild_sub = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_snooper",
        "machine",
        vec!["*".to_string()],
        BTreeMap::new(),
    )
    .await;
    assert!(
        wild_sub.err().unwrap().contains("WILDCARD_FORBIDDEN"),
        "machine role wildcard subscription must fail with WILDCARD_FORBIDDEN"
    );

    // 3. Connect authorized client and unauthorized client
    let mut good_tokens = BTreeMap::new();
    good_tokens.insert("L_pin_room".to_string(), tok);
    let (mut authed, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_authed",
        "machine",
        vec!["L_pin_room".to_string()],
        good_tokens,
    )
    .await
    .unwrap();

    let (mut unauthed, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_unauthed",
        "machine",
        vec!["M_unauthed".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // 4. Authorized client writes envelope + state track into L_pin_room
    let now = now_ms();
    let env = make_encrypted_envelope(
        "msg_pin_1",
        "dk_pin_1",
        "M_authed",
        "L_pin_room",
        "secret room payload",
        "none",
        now - 2000,
    );
    authed.send_json(FRAME_RELAY_ENVELOPE, &env).await;
    let ack: EnvelopeAck = authed.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(ack.status, "CLOUD_STORED");

    let st = StateTrackUpdate {
        msg_id: "msg_pin_1".to_string(),
        target_entity: "L_pin_room".to_string(),
        from_peer: "M_authed".to_string(),
        reporter_peer: "M_authed".to_string(),
        stage: 4,
        ack_seq: 1,
        result: None,
        note: Some("delivered".to_string()),
        meta: serde_json::json!({}),
        updated_at_ms: now,
    };
    authed.send_json(FRAME_STATE_TRACK_UPDATE, &st).await;
    authed
        .send_json(
            FRAME_PING,
            &PingFrame {
                seq: 1,
                client_ts_ms: now,
            },
        )
        .await;
    let _: PongFrame = authed.read_expected(FRAME_PONG).await;

    // 5. state_xor_hex mismatch with identical envelopes returns state_updates + server_state_xor_hex
    let bid = (now - 2000).div_euclid(BUCKET_DURATION_MS);
    let d1 = compute_item_digest(&env.msg_id, &env.plain_sha256);
    let expected_state_xor = hex::encode(compute_state_digest(
        "msg_pin_1",
        "M_authed",
        4,
        1,
        None,
    ));

    authed
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_state_mismatch".to_string(),
                phase: "summary".to_string(),
                entities: vec!["L_pin_room".to_string()],
                tombstones: vec![],
                total_count: 1,
                total_xor_hex: hex::encode(d1),
                state_xor_hex: Some("0".repeat(64)),
                buckets: vec![BucketSummary {
                    bucket_id: bid,
                    count: 1,
                    xor_hex: hex::encode(d1),
                }],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let res_mismatch: RangeSyncRes = authed.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert!(res_mismatch.in_sync);
    assert_eq!(res_mismatch.phase, "done");
    assert_eq!(
        res_mismatch.server_state_xor_hex.as_deref(),
        Some(expected_state_xor.as_str())
    );
    assert_eq!(res_mismatch.state_updates.len(), 1);
    assert_eq!(res_mismatch.state_updates[0].msg_id, "msg_pin_1");
    assert_eq!(res_mismatch.state_updates[0].stage, 4);

    // Matching state_xor_hex omits redundant state_updates while still returning server_state_xor_hex
    authed
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_state_match".to_string(),
                phase: "summary".to_string(),
                entities: vec!["L_pin_room".to_string()],
                tombstones: vec![],
                total_count: 1,
                total_xor_hex: hex::encode(d1),
                state_xor_hex: Some(expected_state_xor.clone()),
                buckets: vec![BucketSummary {
                    bucket_id: bid,
                    count: 1,
                    xor_hex: hex::encode(d1),
                }],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let res_match: RangeSyncRes = authed.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert!(res_match.in_sync);
    assert_eq!(
        res_match.server_state_xor_hex.as_deref(),
        Some(expected_state_xor.as_str())
    );
    assert!(res_match.state_updates.is_empty());

    // 6. Unauthorized RANGE_SYNC_REQ wildcard "*" -> WILDCARD_FORBIDDEN
    unauthed
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_wild".to_string(),
                phase: "summary".to_string(),
                entities: vec!["*".to_string()],
                tombstones: vec![],
                total_count: 0,
                total_xor_hex: "0".repeat(64),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let wild_err: ErrorFrame = unauthed.read_expected(FRAME_ERROR_FRAME).await;
    assert_eq!(wild_err.code, "WILDCARD_FORBIDDEN");

    // 7. Unauthorized STATE_TRACK_UPDATE & BUNDLE_UPLOAD_INIT targeting L_pin_room -> ACCESS_PIN_REQUIRED
    unauthed
        .send_json(
            FRAME_STATE_TRACK_UPDATE,
            &StateTrackUpdate {
                msg_id: "msg_pin_1".to_string(),
                target_entity: "L_pin_room".to_string(),
                from_peer: "M_authed".to_string(),
                reporter_peer: "M_unauthed".to_string(),
                stage: 5,
                ack_seq: 1,
                result: Some("done".to_string()),
                note: None,
                meta: serde_json::json!({}),
                updated_at_ms: now + 1,
            },
        )
        .await;
    let st_err: ErrorFrame = unauthed.read_expected(FRAME_ERROR_FRAME).await;
    assert_eq!(st_err.code, "ACCESS_PIN_REQUIRED");

    unauthed
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "b_unauth".to_string(),
                bundle_id: "bnd_unauth_1".to_string(),
                bundle_sha256: sha256_hex(b"abc"),
                total_bytes: 3,
                target_entity: "L_pin_room".to_string(),
                expected_receivers: vec!["M_authed".to_string()],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let b_err: BundleComplete = unauthed.read_expected(FRAME_BUNDLE_COMPLETE).await;
    assert_eq!(b_err.error_code.as_deref(), Some("ACCESS_PIN_REQUIRED"));

    // 8. Unauthorized RANGE_SYNC_REQ tombstones targeting PIN-protected entity/message must be filtered out
    unauthed
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_bad_tomb".to_string(),
                phase: "summary".to_string(),
                entities: vec!["M_unauthed".to_string()],
                tombstones: vec![
                    TombstoneRecord {
                        kind: "entity".to_string(),
                        target_id: "L_pin_room".to_string(),
                        deleted_at_ms: now + 10,
                    },
                    TombstoneRecord {
                        kind: "message".to_string(),
                        target_id: "msg_pin_1".to_string(),
                        deleted_at_ms: now + 10,
                    },
                ],
                total_count: 0,
                total_xor_hex: "0".repeat(64),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let _: RangeSyncRes = unauthed.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert_eq!(node.state.storage.stats().unwrap().stored_messages, 1);
    assert!(node
        .state
        .cluster
        .current_manifest()
        .await
        .tombstones
        .is_empty());

    // 9. Authorized RANGE_SYNC_REQ tombstone merges into both storage and in-memory cluster manifest
    authed
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_good_tomb".to_string(),
                phase: "summary".to_string(),
                entities: vec!["L_pin_room".to_string()],
                tombstones: vec![TombstoneRecord {
                    kind: "message".to_string(),
                    target_id: "msg_pin_1".to_string(),
                    deleted_at_ms: now + 20,
                }],
                total_count: 0,
                total_xor_hex: "0".repeat(64),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let _: RangeSyncRes = authed.read_expected(FRAME_RANGE_SYNC_RES).await;
    assert_eq!(node.state.storage.stats().unwrap().stored_messages, 0);
    let manifest_after = node.state.cluster.current_manifest().await;
    assert!(manifest_after
        .tombstones
        .iter()
        .any(|t| t.kind == "message" && t.target_id == "msg_pin_1"));

    // 10. Guest role ADMIN_CONTROL restriction: inspect_status allowed, mutating admin actions FORBIDDEN
    let (mut guest, _) = TestClient::connect_and_auth(
        node.addr,
        &node.cert_sha256,
        "M_guest_viewer",
        "guest",
        vec![],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // 10a. Guest role must NEVER inject blind message tombstones or entity tombstones into storage/manifest
    guest
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_guest_blind_tomb".to_string(),
                phase: "summary".to_string(),
                entities: vec!["M_guest_viewer".to_string()],
                tombstones: vec![
                    TombstoneRecord {
                        kind: "message".to_string(),
                        target_id: "msg_blind_guest_future_id".to_string(),
                        deleted_at_ms: now + 30,
                    },
                    TombstoneRecord {
                        kind: "entity".to_string(),
                        target_id: "M_guest_viewer".to_string(),
                        deleted_at_ms: now + 30,
                    },
                ],
                total_count: 0,
                total_xor_hex: "0".repeat(64),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec![],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let _: RangeSyncRes = guest.read_expected(FRAME_RANGE_SYNC_RES).await;
    let manifest_after_guest = node.state.cluster.current_manifest().await;
    assert!(!manifest_after_guest
        .tombstones
        .iter()
        .any(|t| t.target_id == "msg_blind_guest_future_id" || t.target_id == "M_guest_viewer"));
    assert!(!node
        .state
        .storage
        .list_tombstones()
        .unwrap()
        .iter()
        .any(|t| t.target_id == "msg_blind_guest_future_id" || t.target_id == "M_guest_viewer"));

    let g_status = guest
        .admin("g_inspect", "inspect_status", serde_json::json!({}))
        .await;
    assert!(g_status.ok);

    let g_denied = guest
        .admin(
            "g_pin",
            "set_entity_pin",
            serde_json::json!({ "entity_id": "L_pin_room", "access_pin": "hacked" }),
        )
        .await;
    assert!(!g_denied.ok);
    assert_eq!(g_denied.error_code.as_deref(), Some("FORBIDDEN"));

    node.stop().await;
}

#[tokio::test]
async fn drain_node_auto_target_write_guards_and_restart_resume() {
    // Helper to start a node with custom priority and reusable data directory
    async fn start_custom(node_id: &str, priority: u32, dir: PathBuf) -> (SocketAddr, String, std::sync::Arc<cat_relay_server::server::ServerState>, oneshot::Sender<()>, tokio::task::JoinHandle<Result<(), String>>) {
        let cfg = ServerConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            data_dir: dir,
            node_id: node_id.to_string(),
            cluster_secret: SECRET.to_string(),
            public_endpoints: vec![],
            ttl_days: 7,
            max_disk_mb: 64,
            print_fingerprint: false,
            priority,
            worker_threads: 2,
            gc_interval_secs: 60,
            owner_ed25519_pk: None,
            social_retention_days: 14,
            social_max_disk_mb: 512,
            mixed_rooms_enabled: false,
            domain_root_pk: None,
            disable_v1_admin_write: false,
            tenant_default_quota_mb: 256,
            guest_pool_quota_mb: 512,
            v2_idle_timeout_ms: 180_000,
        };
        let srv = RelayServer::bind(cfg).await.unwrap();
        let addr = srv.local_addr();
        let state = srv.state();
        let cert = state.cert.cert_sha256.clone();
        let (tx, rx) = oneshot::channel();
        let join = tokio::spawn(async move {
            srv.run_until(async move {
                let _ = rx.await;
            })
            .await
        });
        (addr, cert, state, tx, join)
    }

    let dir_a = TempDirGuard::new("drain-a");
    let dir_low = TempDirGuard::new("drain-low");
    let dir_high = TempDirGuard::new("drain-high");

    let (addr_a, cert_a, state_a, stop_a, join_a) = start_custom("cloud-a", 100, dir_a.0.clone()).await;
    let (addr_low, cert_low, state_low, stop_low, join_low) =
        start_custom("cloud-low", 80, dir_low.0.clone()).await;
    let (addr_high, cert_high, state_high, stop_high, join_high) =
        start_custom("cloud-high", 250, dir_high.0.clone()).await;

    let (mut cli, _) = TestClient::connect_and_auth(
        addr_a,
        &cert_a,
        "M_ops",
        "machine",
        vec!["M_ops".to_string()],
        BTreeMap::new(),
    )
    .await
    .unwrap();

    // 1. Calling drain_node with no other Active nodes returns NO_ACTIVE_TARGET_NODE
    let no_target = cli
        .admin("adm_drain_fail", "drain_node", serde_json::json!({}))
        .await;
    assert!(!no_target.ok);
    assert_eq!(no_target.error_code.as_deref(), Some("NO_ACTIVE_TARGET_NODE"));

    // 2. Register cloud-low (priority 80) and cloud-high (priority 250) via add_node
    let desc_low = NodeDescriptor {
        node_id: "cloud-low".to_string(),
        endpoints: vec![EndpointDescriptor {
            host: addr_low.ip().to_string(),
            port: addr_low.port(),
            high_bandwidth: false,
            servername: None,
        }],
        cert_sha256: cert_low.clone(),
        state: NodeState::Active,
        priority: 80,
        remote_relay: None,
    };
    let desc_high = NodeDescriptor {
        node_id: "cloud-high".to_string(),
        endpoints: vec![EndpointDescriptor {
            host: addr_high.ip().to_string(),
            port: addr_high.port(),
            high_bandwidth: true,
            servername: None,
        }],
        cert_sha256: cert_high.clone(),
        state: NodeState::Active,
        priority: 250,
        remote_relay: None,
    };
    let add_res = cli
        .admin(
            "adm_add",
            "add_node",
            serde_json::json!({ "nodes": [desc_low, desc_high] }),
        )
        .await;
    assert!(add_res.ok);

    // Store 1 unsettled DM and 1 DM settled via "#local_9" reporter suffix
    let now = now_ms();
    let e_unsettled = make_encrypted_envelope(
        "msg_dn_1",
        "dk_dn_1",
        "M_ops",
        "M_peer_x",
        "pending handoff",
        "none",
        now - 1000,
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_unsettled).await;
    assert_eq!(
        cli.read_expected::<EnvelopeAck>(FRAME_ENVELOPE_ACK)
            .await
            .status,
        "CLOUD_STORED"
    );

    let e_settled_suffix = make_encrypted_envelope(
        "msg_dn_settled",
        "dk_dn_settled",
        "M_ops",
        "M_peer_y",
        "settled by sub-message reporter",
        "none",
        now - 900,
    );
    cli.send_json(FRAME_RELAY_ENVELOPE, &e_settled_suffix).await;
    assert_eq!(
        cli.read_expected::<EnvelopeAck>(FRAME_ENVELOPE_ACK)
            .await
            .status,
        "CLOUD_STORED"
    );
    cli.send_json(
        FRAME_STATE_TRACK_UPDATE,
        &StateTrackUpdate {
            msg_id: "msg_dn_settled".to_string(),
            target_entity: "M_peer_y".to_string(),
            from_peer: "M_ops".to_string(),
            reporter_peer: "M_peer_y#local_9".to_string(),
            stage: 5,
            ack_seq: 1,
            result: Some("done".to_string()),
            note: None,
            meta: serde_json::json!({}),
            updated_at_ms: now,
        },
    )
    .await;
    cli.send_json(
        FRAME_PING,
        &PingFrame {
            seq: 2,
            client_ts_ms: now,
        },
    )
    .await;
    let _: PongFrame = cli.read_expected(FRAME_PONG).await;

    // 3. Invoke drain_node without target_node_id -> must auto-pick highest-priority cloud-high and transition to IDLE
    let drain_res = cli
        .admin("adm_drain_ok", "drain_node", serde_json::json!({}))
        .await;
    assert!(drain_res.ok);
    assert_eq!(
        drain_res.result.as_ref().unwrap()["target_node_id"],
        "cloud-high"
    );

    for _ in 0..100 {
        if state_a.cluster.current_state().await == NodeState::Idle {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(state_a.cluster.current_state().await, NodeState::Idle);
    assert_eq!(state_high.storage.stats().unwrap().stored_messages, 1);
    assert_eq!(state_low.storage.stats().unwrap().stored_messages, 0);

    // 4. Non-cloud_peer spoofing drain_handoff=true or backfill=true against IDLE node -> NODE_DRAINING
    let mut spoof_handoff = make_encrypted_envelope(
        "msg_spoof_dh",
        "dk_spoof_dh",
        "M_ops",
        "M_peer_x",
        "spoofed handoff",
        "none",
        now_ms(),
    );
    spoof_handoff.drain_handoff = true;
    cli.send_json(FRAME_RELAY_ENVELOPE, &spoof_handoff).await;
    let ack_dh: EnvelopeAck = cli.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(ack_dh.status, "REJECTED");
    assert_eq!(ack_dh.error_code.as_deref(), Some("NODE_DRAINING"));

    let mut spoof_bf = make_encrypted_envelope(
        "msg_spoof_bf",
        "dk_spoof_bf",
        "M_ops",
        "M_peer_x",
        "spoofed backfill",
        "none",
        now_ms(),
    );
    spoof_bf.backfill = true;
    cli.send_json(FRAME_RELAY_ENVELOPE, &spoof_bf).await;
    let ack_bf: EnvelopeAck = cli.read_expected(FRAME_ENVELOPE_ACK).await;
    assert_eq!(ack_bf.status, "REJECTED");
    assert_eq!(ack_bf.error_code.as_deref(), Some("NODE_DRAINING"));

    // 5. Startup resume drain: persist a DRAINING manifest on a fresh dir, boot server, verify auto-drain -> IDLE!
    let dir_resume = TempDirGuard::new("drain-resume");
    {
        let store = cat_relay_server::storage::RelayStorage::open(&dir_resume.0, "cloud-res", 7, 64).unwrap();
        let e_res = make_encrypted_envelope(
            "msg_resume_1",
            "dk_resume_1",
            "M_ops",
            "M_peer_z",
            "survives crash during draining",
            "none",
            now_ms() - 500,
        );
        store.store_envelope(e_res).unwrap();
        let mut m = ClusterManifest {
            epoch: 10,
            updated_at_ms: now_ms(),
            nodes: vec![
                NodeDescriptor {
                    node_id: "cloud-res".to_string(),
                    endpoints: vec![EndpointDescriptor {
                        host: "127.0.0.1".to_string(),
                        port: 19499,
                        high_bandwidth: false,
                        servername: None,
                    }],
                    cert_sha256: "c".repeat(64),
                    state: NodeState::Draining,
                    priority: 100,
                    remote_relay: None,
                },
                NodeDescriptor {
                    node_id: "cloud-high".to_string(),
                    endpoints: vec![EndpointDescriptor {
                        host: addr_high.ip().to_string(),
                        port: addr_high.port(),
                        high_bandwidth: true,
                        servername: None,
                    }],
                    cert_sha256: cert_high.clone(),
                    state: NodeState::Active,
                    priority: 250,
                    remote_relay: None,
                },
            ],
            entities: BTreeMap::new(),
            tombstones: vec![],
            signature_hmac: String::new(),
        };
        cat_relay_server::crypto::sign_manifest(SECRET, &mut m);
        store.save_manifest(&m).unwrap();
    }
    let (_addr_res, _cert_res, state_res, stop_res, join_res) =
        start_custom("cloud-res", 100, dir_resume.0.clone()).await;

    for _ in 0..100 {
        if state_res.cluster.current_state().await == NodeState::Idle {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(state_res.cluster.current_state().await, NodeState::Idle);
    assert_eq!(
        state_high.storage.stats().unwrap().stored_messages,
        2,
        "cloud-high must have received msg_resume_1 from restarted DRAINING node"
    );

    let _ = stop_res.send(());
    let _ = timeout(Duration::from_secs(5), join_res).await;
    let _ = stop_a.send(());
    let _ = timeout(Duration::from_secs(5), join_a).await;
    let _ = stop_low.send(());
    let _ = timeout(Duration::from_secs(5), join_low).await;
    let _ = stop_high.send(());
    let _ = timeout(Duration::from_secs(5), join_high).await;
}
