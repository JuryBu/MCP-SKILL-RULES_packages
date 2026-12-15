use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use serde_json::{json, Value};
use tokio::io::{AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::timeout;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use cat_relay_server::config::ServerConfig;
use cat_relay_server::crypto::{
    compute_auth_hmac, hmac_sha256_hex, random_hex, sha256_bytes, sha256_hex,
};
use cat_relay_server::protocol::{
    decode_hybrid_payload, encode_hybrid_frame, encode_json_frame, now_ms, read_frame,
    AdminControl, AdminResult, AuthOk, BundleChunkHeader, BundleComplete, BundleDownloadReq,
    BundleDownloadResHeader, BundleReleaseAck, BundleUploadInit, ClientAuth, EndpointDescriptor,
    EnvelopeAck, ErrorFrame, NodeDescriptor, NodeState, RangeSyncReq, RangeSyncRes, RelayEnvelope,
    RemoteRelayDescriptor, ServerHello, StateTrackUpdate, TombstoneRecord, FRAME_ADMIN_CONTROL,
    FRAME_ADMIN_RESULT, FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK, FRAME_BUNDLE_COMPLETE,
    FRAME_BUNDLE_DOWNLOAD_REQ, FRAME_BUNDLE_DOWNLOAD_RES, FRAME_BUNDLE_RELEASE_ACK,
    FRAME_BUNDLE_UPLOAD_INIT, FRAME_CLIENT_AUTH, FRAME_ENVELOPE_ACK, FRAME_ERROR_FRAME,
    FRAME_RANGE_SYNC_REQ, FRAME_RANGE_SYNC_RES, FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO,
    FRAME_STATE_TRACK_UPDATE, PROTOCOL_VERSION,
};
use cat_relay_server::server::{RelayServer, ServerState};
use cat_relay_server::social_crypto::{
    build_envelope_v2_aad, build_envelope_v2_sign_digest, canonical_dm_id, canonicalize_json,
    compute_key_id, derive_account_identity, derive_dm_message_key, derive_dm_root_key,
    ed25519_sign, hex_to_array, DerivedAccountIdentity, DeviceCert, DeviceRevocationNotice,
    KeyWrapV2,
};
use cat_relay_server::social_protocol::{
    AuthOkV2, ClientAuthV2, PublicTopology, ServerHelloV2, SocialControlReq, SocialControlRes,
    SocialEventFrame, SubscriptionsUpdateAck, SubscriptionsUpdateReq, FRAME_PUBLIC_TOPOLOGY_UPDATE,
    FRAME_SOCIAL_CONTROL, FRAME_SOCIAL_EVENT, FRAME_SOCIAL_RESULT, FRAME_SUBSCRIPTIONS_ACK,
    FRAME_SUBSCRIPTIONS_UPDATE, PROTOCOL_VERSION_V2,
};
use cat_relay_server::tls_cert::build_pinned_tls_client_config;

const SECRET: &str = "v2-social-integration-secret-20261215-abcdef0123456789";
const PREAMBLE_V1: &[u8; 5] = b"CRLY\x01";
const PREAMBLE_V2: &[u8; 5] = b"CRLY\x02";

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(label: &str) -> Self {
        let p = std::env::temp_dir().join(format!("cat-relay-v2-{label}-{}", random_hex(6)));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestNode {
    node_id: String,
    addr: SocketAddr,
    cert_sha256: String,
    _state: Arc<ServerState>,
    stop_tx: Option<oneshot::Sender<()>>,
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
            node_id: node_id.to_string(),
            addr,
            cert_sha256,
            _state: state,
            stop_tx: Some(tx),
            join: Some(join),
            _dir: dir,
        }
    }

    fn descriptor(&self, with_remote_relay: bool) -> NodeDescriptor {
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
            remote_relay: if with_remote_relay {
                Some(RemoteRelayDescriptor {
                    port: 443,
                    sni: "catremote-v1.internal".to_string(),
                    cert_sha256: "ab".repeat(32),
                })
            } else {
                None
            },
        }
    }

    async fn stop(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        if let Some(j) = self.join.take() {
            let _ = timeout(Duration::from_secs(3), j).await;
        }
    }
}

struct TestAccount {
    id: DerivedAccountIdentity,
    device_id: String,
    device_ed_seed: [u8; 32],
    device_cert: DeviceCert,
}

impl TestAccount {
    fn new(seed_byte: u8, dev_suffix: &str, label: &str, platform: &str) -> Self {
        let mut seed = [0u8; 32];
        for (i, b) in seed.iter_mut().enumerate() {
            *b = seed_byte.wrapping_add(i as u8);
        }
        Self::from_seed(seed, dev_suffix, label, platform)
    }

    fn from_seed(seed: [u8; 32], dev_suffix: &str, label: &str, platform: &str) -> Self {
        let id = derive_account_identity(&seed);
        let ed_pk_hex = hex::encode(id.ed25519_pk);
        let x_pk_hex = hex::encode(id.x25519_pk);
        let mut dev_seed = [0u8; 32];
        let h = sha256_bytes(format!("dev_seed|{}|{dev_suffix}", id.uid).as_bytes());
        dev_seed.copy_from_slice(&h);
        let dev_sk = ed25519_dalek::SigningKey::from_bytes(&dev_seed);
        let dev_pk_hex = hex::encode(dev_sk.verifying_key().to_bytes());
        let device_id = format!("d_{dev_suffix}");
        let issued_at_ms = now_ms();
        let body = json!({
            "v": 2,
            "uid": id.uid,
            "device_id": device_id,
            "device_ed25519_pk": dev_pk_hex,
            "account_ed25519_pk": ed_pk_hex,
            "account_x25519_pk": x_pk_hex,
            "label": label,
            "platform": platform,
            "issued_at_ms": issued_at_ms,
        });
        let canon = serde_json::to_string(&canonicalize_json(&body)).unwrap();
        let sig = ed25519_sign(&id.ed25519_seed, format!("CAT-DEVCERT-V2|{canon}").as_bytes());
        let device_cert = DeviceCert {
            v: 2,
            uid: id.uid.clone(),
            device_id: device_id.clone(),
            device_ed25519_pk: dev_pk_hex,
            account_ed25519_pk: ed_pk_hex.clone(),
            account_x25519_pk: x_pk_hex.clone(),
            label: label.to_string(),
            platform: platform.to_string(),
            issued_at_ms,
            sig_hex: hex::encode(sig),
        };
        Self {
            id,
            device_id,
            device_ed_seed: dev_seed,
            device_cert,
        }
    }

    fn sign_user_auth(&self, challenge: &str, ts: i64) -> String {
        let msg = format!(
            "CAT-AUTH-V2-USER|{challenge}|{}|{}|{ts}",
            self.id.uid, self.device_id
        );
        hex::encode(ed25519_sign(&self.device_ed_seed, msg.as_bytes()))
    }

    fn sign_recovery_enroll(&self, challenge: &str, ts: i64) -> String {
        let msg = format!(
            "CAT-RECOVERY-ENROLL-V2|{challenge}|{}|{}|{ts}",
            self.id.uid, self.device_id
        );
        hex::encode(ed25519_sign(&self.id.ed25519_seed, msg.as_bytes()))
    }

    fn sign_key_wrap_v2(&self, room_id: &str, new_epoch: u64, recipient_uid: &str) -> KeyWrapV2 {
        let eph_x25519_pk = "11".repeat(32);
        let nonce_bytes = [0x22u8; 12];
        let nonce_hex = hex::encode(nonce_bytes);
        let ct = [0x33u8; 48];
        let aad = format!(
            "CAT-KEY-WRAP-AAD-V2|{room_id}|{new_epoch}|{}|{recipient_uid}|{eph_x25519_pk}",
            self.id.uid
        );
        let mut sig_input = b"CAT-KEY-WRAP-SIG-V2|".to_vec();
        sig_input.extend_from_slice(aad.as_bytes());
        sig_input.extend_from_slice(&nonce_bytes);
        sig_input.extend_from_slice(&ct);
        let sig_digest = sha256_bytes(&sig_input);
        let sig = ed25519_sign(&self.device_ed_seed, &sig_digest);
        KeyWrapV2 {
            v: 2,
            room_id: room_id.to_string(),
            new_epoch,
            sender_uid: self.id.uid.clone(),
            recipient_uid: recipient_uid.to_string(),
            eph_x25519_pk,
            nonce_hex,
            wrapped_key_b64: B64_STD.encode(ct),
            wrap_sig_hex: hex::encode(sig),
        }
    }

    fn sign_revocation_notice(&self, target_dev: &str) -> DeviceRevocationNotice {
        let revoked_at_ms = now_ms();
        let body = json!({
            "v": 2,
            "uid": self.id.uid,
            "device_id": target_dev,
            "revoked_at_ms": revoked_at_ms,
        });
        let canon = serde_json::to_string(&canonicalize_json(&body)).unwrap();
        let sig = ed25519_sign(&self.id.ed25519_seed, format!("CAT-DEVREV-V2|{canon}").as_bytes());
        DeviceRevocationNotice {
            v: 2,
            uid: self.id.uid.clone(),
            device_id: target_dev.to_string(),
            revoked_at_ms,
            owner_sig_hex: hex::encode(sig),
        }
    }

    fn encode_f1_card_bytes(
        &self,
        display_name: &str,
        node: &TestNode,
        card_ver: u32,
        cid: [u8; 8],
        reusable: bool,
        adm: Option<([u8; 8], &str, u16, u32, &[u8; 32])>,
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.push(1u8); // v=1
        let mut flags = 0u8;
        if adm.is_some() {
            flags |= 0x01;
        }
        if reusable {
            flags |= 0x02;
        }
        buf.push(flags);
        buf.extend_from_slice(&self.id.ed25519_pk);
        buf.extend_from_slice(&self.id.x25519_pk);
        buf.extend_from_slice(&card_ver.to_be_bytes());
        buf.extend_from_slice(&cid);
        let exp_sec = ((now_ms() / 1000) + 86_400) as u32;
        buf.extend_from_slice(&exp_sec.to_be_bytes());
        let name_b = display_name.as_bytes();
        buf.push(name_b.len() as u8);
        buf.extend_from_slice(name_b);
        buf.push(1u8);
        let nid = node.node_id.as_bytes();
        buf.push(nid.len() as u8);
        buf.extend_from_slice(nid);
        buf.push(4u8); // IPv4
        buf.extend_from_slice(&[127, 0, 0, 1]);
        buf.extend_from_slice(&node.addr.port().to_be_bytes());
        let cert_bytes = hex_to_array::<32>(&node.cert_sha256, "cert").unwrap();
        buf.extend_from_slice(&cert_bytes);
        buf.push(0u8); // default sni

        if let Some((tid, issuer_node_id, max_uses, adm_exp_sec, owner_ed_seed)) = adm {
            let mut adm_body = Vec::new();
            adm_body.push(1u8); // adm_ver = 1
            adm_body.extend_from_slice(&tid);
            let iss = issuer_node_id.as_bytes();
            adm_body.push(iss.len() as u8);
            adm_body.extend_from_slice(iss);
            adm_body.extend_from_slice(&adm_exp_sec.to_be_bytes());
            adm_body.extend_from_slice(&max_uses.to_be_bytes());
            let mut to_sign = b"CAT-ADM-V2|".to_vec();
            to_sign.extend_from_slice(&adm_body);
            let adm_sig = ed25519_sign(owner_ed_seed, &to_sign);
            buf.extend_from_slice(&adm_body);
            buf.extend_from_slice(&adm_sig);
        }

        let mut card_to_sign = b"CAT-CARD-V1|".to_vec();
        card_to_sign.extend_from_slice(&buf);
        let card_sig = ed25519_sign(&self.id.ed25519_seed, &card_to_sign);
        buf.extend_from_slice(&card_sig);
        buf
    }

    fn build_dm_envelope(
        &self,
        peer: &TestAccount,
        msg_id: &str,
        dedupe_key: &str,
        plaintext: &str,
        created_at_ms: i64,
        include_cert: bool,
    ) -> RelayEnvelope {
        let dm_id = canonical_dm_id(&self.id.uid, &peer.id.uid).unwrap();
        let dm_root = derive_dm_root_key(
            self.id.x25519_sk,
            peer.id.x25519_pk,
            &self.id.uid,
            &peer.id.uid,
            self.id.x25519_pk,
        )
        .unwrap();
        let key_id = compute_key_id(&dm_root);
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&sha256_bytes(format!("salt|{msg_id}").as_bytes())[..16]);
        let msg_salt_hex = hex::encode(salt);
        let msg_key = derive_dm_message_key(&dm_root, &salt, &dm_id, msg_id, 1);

        let mut nonce12 = [0u8; 12];
        nonce12.copy_from_slice(&sha256_bytes(format!("nonce|{msg_id}").as_bytes())[..12]);
        let nonce_hex = hex::encode(nonce12);
        let from_peer = format!("{}:{}", self.id.uid, self.device_id);
        let aad = build_envelope_v2_aad(
            "dm_e2ee_v2",
            1,
            &key_id,
            msg_id,
            &self.id.uid,
            &from_peer,
            &dm_id,
            "human_peer",
            "none",
            created_at_ms,
            &msg_salt_hex,
        )
        .unwrap();
        let cipher = ChaCha20Poly1305::new((&msg_key).into());
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce12),
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: &aad,
                },
            )
            .unwrap();
        let mut n_ct = Vec::with_capacity(12 + ct.len());
        n_ct.extend_from_slice(&nonce12);
        n_ct.extend_from_slice(&ct);
        let cipher_sha256 = sha256_hex(&n_ct);
        let sig_digest = build_envelope_v2_sign_digest(&aad, &nonce12, &ct);
        let sender_sig_hex = hex::encode(ed25519_sign(&self.device_ed_seed, &sig_digest));

        RelayEnvelope {
            req_id: format!("req_{msg_id}"),
            msg_id: msg_id.to_string(),
            dedupe_key: dedupe_key.to_string(),
            from_peer,
            from_machine: "test_client".to_string(),
            target_entity: dm_id,
            origin_kind: "human_peer".to_string(),
            external_event_id: None,
            created_at_ms,
            ttl_sec: 1_209_600,
            compression: "none".to_string(),
            nonce_hex,
            ciphertext_b64: B64_STD.encode(&ct),
            plain_sha256: cipher_sha256,
            backfill: false,
            drain_handoff: false,
            node_id: None,
            node_seq: 0,
            access_token: None,
            from_uid: Some(self.id.uid.clone()),
            enc_scheme: Some("dm_e2ee_v2".to_string()),
            key_epoch: Some(1),
            key_id: Some(key_id),
            msg_salt_hex: Some(msg_salt_hex),
            sender_device_cert: if include_cert {
                Some(self.device_cert.clone())
            } else {
                None
            },
            sender_sig_hex: Some(sender_sig_hex),
            eph_x25519_pk: None,
        }
    }
}

struct WireClient {
    reader: ReadHalf<TlsStream<TcpStream>>,
    writer: WriteHalf<TlsStream<TcpStream>>,
}

impl WireClient {
    async fn connect_raw(addr: SocketAddr, cert_sha256: &str) -> TlsStream<TcpStream> {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let cfg = build_pinned_tls_client_config(cert_sha256).unwrap();
        let connector = TlsConnector::from(cfg);
        let sni = rustls::pki_types::ServerName::try_from("localhost").unwrap();
        connector.connect(sni, tcp).await.unwrap()
    }

    async fn connect_v1(
        node: &TestNode,
        peer_id: &str,
        role: &str,
        subs: Vec<String>,
    ) -> (Self, AuthOk) {
        let mut tls = Self::connect_raw(node.addr, &node.cert_sha256).await;
        tls.write_all(PREAMBLE_V1).await.unwrap();
        tls.flush().await.unwrap();
        let (ft, pl) = read_frame(&mut tls).await.unwrap().unwrap();
        assert_eq!(ft, FRAME_SERVER_HELLO);
        let hello: ServerHello = serde_json::from_slice(&pl).unwrap();
        assert_eq!(hello.protocol, PROTOCOL_VERSION);
        let ts = now_ms();
        let sig = compute_auth_hmac(SECRET, &hello.challenge, peer_id, peer_id, role, ts);
        let auth = ClientAuth {
            protocol: PROTOCOL_VERSION.to_string(),
            peer_id: peer_id.to_string(),
            machine_id: peer_id.to_string(),
            role: role.to_string(),
            timestamp_ms: ts,
            hmac: sig,
            subscribed_entities: subs,
            known_epoch: 0,
            access_tokens: Default::default(),
        };
        tls.write_all(&encode_json_frame(FRAME_CLIENT_AUTH, &auth).unwrap())
            .await
            .unwrap();
        tls.flush().await.unwrap();
        let (ft, pl) = read_frame(&mut tls).await.unwrap().unwrap();
        assert_eq!(
            ft,
            FRAME_AUTH_OK,
            "v1 auth failed: {}",
            String::from_utf8_lossy(&pl)
        );
        let ok: AuthOk = serde_json::from_slice(&pl).unwrap();
        let (reader, writer) = tokio::io::split(tls);
        (Self { reader, writer }, ok)
    }

    async fn connect_v2_attempt(
        node: &TestNode,
        auth_builder: impl FnOnce(&ServerHelloV2) -> ClientAuthV2,
    ) -> Result<(Self, ServerHelloV2, AuthOkV2), ErrorFrame> {
        let mut tls = Self::connect_raw(node.addr, &node.cert_sha256).await;
        tls.write_all(PREAMBLE_V2).await.unwrap();
        tls.flush().await.unwrap();
        let (ft, pl) = read_frame(&mut tls).await.unwrap().unwrap();
        assert_eq!(ft, FRAME_SERVER_HELLO);
        let hello: ServerHelloV2 = serde_json::from_slice(&pl).unwrap();
        assert_eq!(hello.protocol, PROTOCOL_VERSION_V2);
        let auth = auth_builder(&hello);
        tls.write_all(&encode_json_frame(FRAME_CLIENT_AUTH, &auth).unwrap())
            .await
            .unwrap();
        tls.flush().await.unwrap();
        let (ft, pl) = read_frame(&mut tls).await.unwrap().unwrap();
        if ft == FRAME_ERROR_FRAME {
            let err: ErrorFrame = serde_json::from_slice(&pl).unwrap();
            return Err(err);
        }
        assert_eq!(ft, FRAME_AUTH_OK);
        let ok: AuthOkV2 = serde_json::from_slice(&pl).unwrap();
        let (reader, writer) = tokio::io::split(tls);
        Ok((Self { reader, writer }, hello, ok))
    }

    async fn connect_owner_dual(
        node: &TestNode,
        acct: &TestAccount,
        peer_id: &str,
        subs: Vec<String>,
    ) -> (Self, AuthOkV2) {
        let (c, _, ok) = Self::connect_v2_attempt(node, |hello| {
            let ts = now_ms();
            let cluster_hmac = hmac_sha256_hex(
                SECRET.as_bytes(),
                format!("CAT-AUTH-V2-CLUSTER|{}|{peer_id}|dev|admin|{ts}", hello.challenge)
                    .as_bytes(),
            );
            ClientAuthV2 {
                protocol: PROTOCOL_VERSION_V2.to_string(),
                auth_mode: "owner_dual_v2".to_string(),
                device_cert: acct.device_cert.clone(),
                timestamp_ms: ts,
                device_sig_hex: acct.sign_user_auth(&hello.challenge, ts),
                peer_id: peer_id.to_string(),
                machine_id: "dev".to_string(),
                role: "admin".to_string(),
                cluster_hmac: Some(cluster_hmac),
                subscribed_entities: subs,
                known_epoch: 0,
                access_tokens: Default::default(),
                admission_card_b64: None,
                account_cert: None,
                device_enroll_token: None,
                recovery_enroll: false,
                recovery_sig_hex: None,
                auto_subscribe_authorized: true,
                auth_sig_version: None,
                domain_id: None,
                access_pass_a1: None,
                tenant_grant_cert: None,
                operator_delegation_cert: None,
            }
        })
        .await
        .expect("owner_dual_v2 login must succeed");
        (c, ok)
    }

    async fn connect_user(
        node: &TestNode,
        acct: &TestAccount,
        admission_card_b64: Option<String>,
        account_cert: Option<cat_relay_server::social_protocol::AccountAdmissionCert>,
        device_enroll_token: Option<String>,
        recovery_enroll: bool,
    ) -> Result<(Self, ServerHelloV2, AuthOkV2), ErrorFrame> {
        Self::connect_v2_attempt(node, |hello| {
            let ts = now_ms();
            ClientAuthV2 {
                protocol: PROTOCOL_VERSION_V2.to_string(),
                auth_mode: "user_ed25519_v2".to_string(),
                device_cert: acct.device_cert.clone(),
                timestamp_ms: ts,
                device_sig_hex: acct.sign_user_auth(&hello.challenge, ts),
                peer_id: String::new(),
                machine_id: acct.device_cert.platform.clone(),
                role: "user_device".to_string(),
                cluster_hmac: None,
                subscribed_entities: vec![],
                known_epoch: 0,
                access_tokens: Default::default(),
                admission_card_b64,
                account_cert,
                device_enroll_token,
                recovery_enroll,
                recovery_sig_hex: if recovery_enroll {
                    Some(acct.sign_recovery_enroll(&hello.challenge, ts))
                } else {
                    None
                },
                auto_subscribe_authorized: true,
                auth_sig_version: None,
                domain_id: None,
                access_pass_a1: None,
                tenant_grant_cert: None,
                operator_delegation_cert: None,
            }
        })
        .await
    }

    async fn send_json<T: serde::Serialize>(&mut self, ft: u8, val: &T) {
        let frame = encode_json_frame(ft, val).unwrap();
        self.writer.write_all(&frame).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn send_hybrid<T: serde::Serialize>(&mut self, ft: u8, hdr: &T, bin: &[u8]) {
        let frame = encode_hybrid_frame(ft, hdr, bin).unwrap();
        self.writer.write_all(&frame).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn next_frame(&mut self) -> Option<(u8, Vec<u8>)> {
        timeout(Duration::from_secs(4), read_frame(&mut self.reader))
            .await
            .expect("frame timeout")
            .expect("read error")
    }

    async fn wait_frame_type(&mut self, target_ft: u8) -> Vec<u8> {
        for _ in 0..32 {
            let (ft, pl) = self.next_frame().await.expect("unexpected EOF");
            if ft == target_ft {
                return pl;
            }
        }
        panic!("did not receive expected frame type 0x{target_ft:02x}");
    }

    async fn social_call(&mut self, action: &str, params: Value) -> SocialControlRes {
        let req_id = format!("sc_{}", random_hex(6));
        self.send_json(
            FRAME_SOCIAL_CONTROL,
            &SocialControlReq {
                req_id: req_id.clone(),
                action: action.to_string(),
                params,
            },
        )
        .await;
        loop {
            let pl = self.wait_frame_type(FRAME_SOCIAL_RESULT).await;
            let res: SocialControlRes = serde_json::from_slice(&pl).unwrap();
            if res.req_id == req_id {
                return res;
            }
        }
    }

    async fn admin_call(&mut self, action: &str, params: Value) -> AdminResult {
        let req_id = format!("adm_{}", random_hex(6));
        self.send_json(
            FRAME_ADMIN_CONTROL,
            &AdminControl {
                req_id: req_id.clone(),
                action: action.to_string(),
                params: Some(params),
                payload: None,
                extra: Default::default(),
            },
        )
        .await;
        loop {
            let pl = self.wait_frame_type(FRAME_ADMIN_RESULT).await;
            let res: AdminResult = serde_json::from_slice(&pl).unwrap();
            if res.req_id == req_id {
                return res;
            }
        }
    }
}

#[tokio::test]
async fn v1_compat_namespace_isolation_and_sanitized_topology() {
    let node = TestNode::start("node-iso").await;
    let owner = TestAccount::new(1, "0001", "Owner PC", "windows");
    let alice = TestAccount::new(2, "0002", "Alice Phone", "android");

    // 1. Legacy v1 client works cleanly on owner namespace
    let (mut v1_dev, v1_ok) =
        WireClient::connect_v1(&node, "M_dev", "admin", vec!["P_owner".to_string()]).await;
    assert!(v1_ok.ok);

    // 2. Legacy v1 client CANNOT write to dm:*, u:*, or room:*
    for forbidden_target in [
        format!("dm:{}:{}", alice.id.uid, owner.id.uid),
        format!("u:{}", owner.id.uid),
        "room:r_001".to_string(),
    ] {
        let mut bad_env = owner.build_dm_envelope(
            &alice,
            &format!("msg_v1_{}", random_hex(4)),
            &format!("dk_v1_{}", random_hex(4)),
            "sneak",
            now_ms(),
            false,
        );
        bad_env.target_entity = forbidden_target;
        v1_dev.send_json(FRAME_RELAY_ENVELOPE, &bad_env).await;
        let pl = v1_dev.wait_frame_type(FRAME_ENVELOPE_ACK).await;
        let ack: EnvelopeAck = serde_json::from_slice(&pl).unwrap();
        assert_eq!(ack.status, "REJECTED");
        assert_eq!(ack.error_code.as_deref(), Some("NAMESPACE_FORBIDDEN"));
    }

    // 3. register_webhook MUST reject social namespaces
    let hook_res = v1_dev
        .admin_call(
            "register_webhook",
            json!({
                "hook_id": "hk_social_bad",
                "target_entity": format!("dm:{}:{}", alice.id.uid, owner.id.uid),
                "source_label": "attacker"
            }),
        )
        .await;
    assert!(!hook_res.ok, "webhook must reject social targets");

    // 4. Owner dual v2 login binds owner_ed25519_pk and configures topology with remote_relay
    let (mut owner_c, owner_ok) =
        WireClient::connect_owner_dual(&node, &owner, "P_owner", vec!["P_owner".to_string()]).await;
    assert!(owner_ok.manifest.is_some());
    assert_eq!(owner_ok.social_context.role, "owner");

    let desc_with_remote = node.descriptor(true);
    let up_res = owner_c
        .admin_call("upsert_topology", json!({ "node": desc_with_remote }))
        .await;
    assert!(up_res.ok);

    // 5. Alice onboards via f1 card with 1-use admission ticket (NO cluster_secret)
    let card_bytes = owner.encode_f1_card_bytes(
        "Owner",
        &node,
        1,
        [1, 2, 3, 4, 5, 6, 7, 8],
        false,
        Some((
            [9, 8, 7, 6, 5, 4, 3, 2],
            &node.node_id,
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let (mut alice_c, _, alice_ok) =
        WireClient::connect_user(&node, &alice, Some(B64_STD.encode(&card_bytes)), None, None, false)
            .await
            .expect("Alice admission must succeed");

    // Verify zero manifest / zero remote_relay leak to external user_device
    assert!(alice_ok.manifest.is_none(), "user_device must NEVER receive ClusterManifest");
    let pub_topo = alice_ok.public_topology.expect("must have public_topology");
    let topo_json = serde_json::to_string(&pub_topo).unwrap();
    assert!(!topo_json.contains("remote_relay"), "public_topology leaked remote_relay!");
    assert!(!topo_json.contains("catremote-v1.internal"));

    // 6. Red-Team: user_device tries to send to P_owner, subscribe to P_owner, invoke ADMIN_CONTROL
    let mut sneak_owner =
        alice.build_dm_envelope(&owner, "m_sneak", "dk_sneak", "hack", now_ms(), false);
    sneak_owner.target_entity = "P_owner".to_string();
    alice_c.send_json(FRAME_RELAY_ENVELOPE, &sneak_owner).await;
    let ack: EnvelopeAck =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack.status, "REJECTED");
    assert_eq!(ack.error_code.as_deref(), Some("NAMESPACE_FORBIDDEN"));

    alice_c
        .send_json(
            FRAME_SUBSCRIPTIONS_UPDATE,
            &SubscriptionsUpdateReq {
                req_id: "sub_bad".to_string(),
                add: vec![
                    "P_owner".to_string(),
                    "M_dev".to_string(),
                    "L_catlink_rpc".to_string(),
                ],
                remove: vec![],
            },
        )
        .await;
    let sub_ack: SubscriptionsUpdateAck =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_SUBSCRIPTIONS_ACK).await).unwrap();
    assert_eq!(sub_ack.rejected.len(), 3);
    assert!(!sub_ack.subscribed_entities.contains(&"P_owner".to_string()));

    let bad_admin = alice_c.admin_call("inspect_status", json!({})).await;
    assert!(!bad_admin.ok);
    assert_eq!(bad_admin.error_code.as_deref(), Some("FORBIDDEN"));

    // 7. Topology update broadcasts 0x54 PUBLIC_TOPOLOGY_UPDATE (sanitized) to Alice
    let mut node_desc2 = node.descriptor(true);
    node_desc2.priority = 120;
    let res2 = owner_c
        .admin_call("upsert_topology", json!({ "node": node_desc2 }))
        .await;
    assert!(res2.ok);
    let topo_pl = alice_c.wait_frame_type(FRAME_PUBLIC_TOPOLOGY_UPDATE).await;
    let pushed_topo: PublicTopology = serde_json::from_slice(&topo_pl).unwrap();
    assert!(!serde_json::to_string(&pushed_topo)
        .unwrap()
        .contains("remote_relay"));

    node.stop().await;
}

#[tokio::test]
async fn e2ee_dm_bundle_multidevice_grace_rangesync_and_rekey_cas() {
    let node = TestNode::start("node-dm").await;
    let owner_d1 = TestAccount::new(10, "dev1", "Owner DevPC", "windows");
    let owner_d2 = TestAccount::from_seed(
        {
            let mut s = [0u8; 32];
            for (i, b) in s.iter_mut().enumerate() {
                *b = 10u8.wrapping_add(i as u8);
            }
            s
        },
        "dev2",
        "Owner RedMagic",
        "android",
    );
    let alice = TestAccount::new(20, "ali1", "Alice", "android");

    let (mut owner1_c, _) =
        WireClient::connect_owner_dual(&node, &owner_d1, "M_dev", vec!["P_owner".into()]).await;
    let (mut owner2_c, _) =
        WireClient::connect_owner_dual(&node, &owner_d2, "P_owner", vec!["P_owner".into()]).await;

    let card_bytes = owner_d1.encode_f1_card_bytes(
        "Stardust",
        &node,
        1,
        [10, 11, 12, 13, 14, 15, 16, 17],
        false,
        Some((
            [21, 22, 23, 24, 25, 26, 27, 28],
            &node.node_id,
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner_d1.id.ed25519_seed,
        )),
    );
    let (mut alice_c, _, _alice_ok) =
        WireClient::connect_user(&node, &alice, Some(B64_STD.encode(&card_bytes)), None, None, false)
            .await
            .unwrap();

    // 1. Alice calls open_dm with Owner's card -> canonical dm:<min>:<max> + live dm_opened event
    let open_res = alice_c
        .social_call("open_dm", json!({ "card_bytes_b64": B64_STD.encode(&card_bytes) }))
        .await;
    assert!(open_res.ok, "open_dm failed: {open_res:?}");
    let dm_id = open_res.data.as_ref().unwrap()["room_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(dm_id, canonical_dm_id(&owner_d1.id.uid, &alice.id.uid).unwrap());
    assert!(open_res.data.as_ref().unwrap()["dm_grant_cert"].is_object());

    // Owner receives real-time 0x55 dm_opened
    let ev_pl = owner1_c.wait_frame_type(FRAME_SOCIAL_EVENT).await;
    let ev: SocialEventFrame = serde_json::from_slice(&ev_pl).unwrap();
    assert_eq!(ev.event, "dm_opened");
    assert_eq!(ev.data["room_id"].as_str().unwrap(), dm_id);

    // 2. Alice sends E2EE DM (spoofing from_uid/from_peer/origin_kind -> server must override)
    let mut dm_env =
        alice.build_dm_envelope(&owner_d1, "msg_hi_1", "dk_hi_1", "你好猫娘～", now_ms(), true);
    dm_env.from_uid = Some("u_spoofed_000000000000".to_string());
    dm_env.from_peer = "P_owner".to_string();
    dm_env.origin_kind = "system_control".to_string();
    alice_c.send_json(FRAME_RELAY_ENVELOPE, &dm_env).await;
    let ack: EnvelopeAck =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack.status, "CLOUD_STORED");

    let recv_env: RelayEnvelope =
        serde_json::from_slice(&owner1_c.wait_frame_type(FRAME_RELAY_ENVELOPE).await).unwrap();
    assert_eq!(recv_env.from_uid.as_deref(), Some(alice.id.uid.as_str()));
    assert_eq!(recv_env.from_peer, format!("{}:{}", alice.id.uid, alice.device_id));
    assert_eq!(recv_env.origin_kind, "human_peer");

    // 3. Alice uploads CBIN-V2 bundle -> quota charged to ALICE, multi-device release grace for Owner (2 active devices!)
    let blob = vec![0x5Au8; 64 * 1024];
    let blob_sha = sha256_hex(&blob);
    let bundle_id = format!("bnd_{}", random_hex(8));
    alice_c
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "up_1".to_string(),
                bundle_id: bundle_id.clone(),
                bundle_sha256: blob_sha.clone(),
                total_bytes: blob.len() as u64,
                target_entity: dm_id.clone(),
                expected_receivers: vec![],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let up_ack: BundleComplete =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(up_ack.status.as_deref(), Some("READY_TO_STREAM"));

    alice_c
        .send_hybrid(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader {
                bundle_id: bundle_id.clone(),
                offset: 0,
                namespace: None,
            },
            &blob,
        )
        .await;
    alice_c
        .send_json(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete {
                req_id: "fin_1".to_string(),
                bundle_id: bundle_id.clone(),
                finish: Some(true),
                ..Default::default()
            },
        )
        .await;
    let fin: BundleComplete =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(fin.status.as_deref(), Some("STORED"));

    // Verify Alice's quota increased by blob.len() while Owner's bundle_bytes == 0
    let ali_q = alice_c.social_call("get_quota", json!({})).await;
    assert_eq!(
        ali_q.data.as_ref().unwrap()["bundle_bytes"].as_u64().unwrap(),
        blob.len() as u64
    );
    let own_q = owner1_c.social_call("get_quota", json!({})).await;
    assert_eq!(own_q.data.as_ref().unwrap()["bundle_bytes"].as_u64().unwrap(), 0);

    // Owner Device 1 downloads and ACKs release -> MUST STAY ALIVE for Owner Device 2!
    owner1_c
        .send_json(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: "dl_1".to_string(),
                bundle_id: bundle_id.clone(),
                offset: 0,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let dl_pl = owner1_c.wait_frame_type(FRAME_BUNDLE_DOWNLOAD_RES).await;
    let (dl_hdr, dl_bytes): (BundleDownloadResHeader, &[u8]) =
        decode_hybrid_payload(&dl_pl).unwrap();
    assert!(dl_hdr.eof);
    assert_eq!(dl_bytes, blob.as_slice());

    owner1_c
        .send_json(
            FRAME_BUNDLE_RELEASE_ACK,
            &BundleReleaseAck {
                req_id: Some("rel_1".to_string()),
                bundle_id: bundle_id.clone(),
                receiver_peer: format!("{}:{}", owner_d1.id.uid, owner_d1.device_id),
                namespace: None,
            },
        )
        .await;
    let rel1: BundleComplete =
        serde_json::from_slice(&owner1_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(
        rel1.status.as_deref(),
        Some("ACKED"),
        "must NOT delete while Owner device 2 hasn't acked!"
    );

    // Owner Device 2 still downloads intact bytes, then ACKs -> NOW RELEASED & Alice quota drops to 0!
    owner2_c
        .send_json(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: "dl_2".to_string(),
                bundle_id: bundle_id.clone(),
                offset: 0,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let dl2_pl = owner2_c.wait_frame_type(FRAME_BUNDLE_DOWNLOAD_RES).await;
    let (_, dl2_bytes): (BundleDownloadResHeader, &[u8]) = decode_hybrid_payload(&dl2_pl).unwrap();
    assert_eq!(dl2_bytes, blob.as_slice());

    owner2_c
        .send_json(
            FRAME_BUNDLE_RELEASE_ACK,
            &BundleReleaseAck {
                req_id: Some("rel_2".to_string()),
                bundle_id: bundle_id.clone(),
                receiver_peer: format!("{}:{}", owner_d2.id.uid, owner_d2.device_id),
                namespace: None,
            },
        )
        .await;
    let rel2: BundleComplete =
        serde_json::from_slice(&owner2_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(rel2.status.as_deref(), Some("RELEASED"));
    let ali_q2 = alice_c.social_call("get_quota", json!({})).await;
    assert_eq!(ali_q2.data.as_ref().unwrap()["bundle_bytes"].as_u64().unwrap(), 0);

    // 4. RangeSync summary -> fetch (dedup) + user_device rate limit (3rd req in 5s -> RATE_LIMITED)
    // Also verify owner_dual rejects mixed owner+social RangeSync
    owner1_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_mixed".to_string(),
                phase: "summary".to_string(),
                entities: vec!["P_owner".to_string(), dm_id.clone()],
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
    let mix_err: ErrorFrame =
        serde_json::from_slice(&owner1_c.wait_frame_type(FRAME_ERROR_FRAME).await).unwrap();
    assert_eq!(mix_err.code, "MIXED_NAMESPACE_FORBIDDEN");

    alice_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_1".to_string(),
                phase: "summary".to_string(),
                entities: vec![dm_id.clone()],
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
    let rs1: RangeSyncRes =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_RANGE_SYNC_RES).await).unwrap();
    assert!(!rs1.in_sync);
    let diff = rs1.diff_buckets.expect("diff_buckets must be present");
    assert!(diff.values().any(|ids| ids.contains(&"msg_hi_1".to_string())));

    alice_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_2".to_string(),
                phase: "fetch".to_string(),
                entities: vec![dm_id.clone()],
                tombstones: vec![],
                total_count: 0,
                total_xor_hex: "0".repeat(64),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec!["msg_hi_1".to_string(), "msg_hi_1".to_string()],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let rs2: RangeSyncRes =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_RANGE_SYNC_RES).await).unwrap();
    assert_eq!(rs2.envelopes.len(), 1);
    assert_eq!(rs2.envelopes[0].msg_id, "msg_hi_1");

    // 3rd request within 5s from external user_device must hit RATE_LIMITED
    alice_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_3".to_string(),
                phase: "summary".to_string(),
                entities: vec![dm_id.clone()],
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
    let rl_err: ErrorFrame =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_ERROR_FRAME).await).unwrap();
    assert_eq!(rl_err.code, "RATE_LIMITED");

    // 5. propose_rekey CAS: epoch 1 -> 2 succeeds with real signed KeyWrapV2, stale expected_epoch=1 returns EPOCH_CONFLICT
    let real_wrap = owner_d1.sign_key_wrap_v2(&dm_id, 2, &alice.id.uid);
    let rk1 = owner1_c
        .social_call(
            "propose_rekey",
            json!({ "room_id": dm_id, "expected_epoch": 1, "wrapped_keys": [real_wrap.clone()] }),
        )
        .await;
    assert!(rk1.ok, "propose_rekey failed: {rk1:?}");
    assert_eq!(rk1.data.as_ref().unwrap()["new_epoch"].as_u64(), Some(2));
    let rk_stale = owner1_c
        .social_call(
            "propose_rekey",
            json!({ "room_id": dm_id, "expected_epoch": 1, "wrapped_keys": [real_wrap] }),
        )
        .await;
    assert!(!rk_stale.ok);
    assert_eq!(rk_stale.error_code.as_deref(), Some("EPOCH_CONFLICT"));

    // 6. Phase 2 mixed_group disabled by default
    let rm_res = owner1_c.social_call("room_manage", json!({ "op": "create" })).await;
    assert!(!rm_res.ok);
    assert_eq!(rm_res.error_code.as_deref(), Some("FEATURE_DISABLED"));

    node.stop().await;
}

#[tokio::test]
async fn antitheft_enroll_recovery_revoke_block_and_redteam_guards() {
    let node = TestNode::start("node-red").await;
    let owner = TestAccount::new(30, "own1", "Owner", "windows");
    let alice1 = TestAccount::new(40, "a001", "Alice Old", "android");
    let alice_seed = {
        let mut s = [0u8; 32];
        for (i, b) in s.iter_mut().enumerate() {
            *b = 40u8.wrapping_add(i as u8);
        }
        s
    };
    let alice2 = TestAccount::from_seed(alice_seed, "a002", "Alice New", "desktop");
    let alice3 = TestAccount::from_seed(alice_seed, "a003", "Alice Recovery", "android");
    let bob = TestAccount::new(50, "b001", "Bob", "android");

    let (mut owner_c, _) =
        WireClient::connect_owner_dual(&node, &owner, "M_dev", vec!["P_owner".into()]).await;

    let card_alice = owner.encode_f1_card_bytes(
        "Owner",
        &node,
        1,
        [31, 32, 33, 34, 35, 36, 37, 38],
        false,
        Some((
            [41, 42, 43, 44, 45, 46, 47, 48],
            &node.node_id,
            2,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let (mut alice1_c, _, _) =
        WireClient::connect_user(&node, &alice1, Some(B64_STD.encode(&card_alice)), None, None, false)
            .await
            .unwrap();

    // 1. Pre-Auth > 16 KiB frame MUST be closed immediately
    {
        let mut raw = WireClient::connect_raw(node.addr, &node.cert_sha256).await;
        raw.write_all(PREAMBLE_V2).await.unwrap();
        raw.flush().await.unwrap();
        let _ = read_frame(&mut raw).await.unwrap().unwrap();
        let huge_payload = vec![b'A'; 20 * 1024];
        let mut hdr = [0u8; 5];
        hdr[0] = FRAME_CLIENT_AUTH;
        hdr[1..5].copy_from_slice(&(huge_payload.len() as u32).to_be_bytes());
        let _ = raw.write_all(&hdr).await;
        let _ = raw.write_all(&huge_payload).await;
        let _ = raw.flush().await;
        let r = timeout(Duration::from_secs(2), read_frame(&mut raw)).await;
        assert!(
            matches!(r, Ok(Ok(None)) | Ok(Err(_))),
            "oversized pre-auth frame must be closed"
        );
    }

    // 2. Anti-theft: unknown device alice2 WITHOUT enroll_token MUST be rejected
    let err_no_enr = WireClient::connect_user(&node, &alice2, None, None, None, false)
        .await
        .err()
        .expect("silent unknown device auto-enroll must be rejected");
    assert_eq!(err_no_enr.code, "DEVICE_ENROLL_REQUIRED");

    // 3. Single-use device_enroll_token works once and rejects replay
    let enr_res = alice1_c
        .social_call("authorize_new_device", json!({ "ttl_sec": 120 }))
        .await;
    assert!(enr_res.ok);
    let enr_tok = enr_res.data.as_ref().unwrap()["device_enroll_token"]
        .as_str()
        .unwrap()
        .to_string();

    let (mut alice2_c, _, _) =
        WireClient::connect_user(&node, &alice2, None, None, Some(enr_tok.clone()), false)
            .await
            .expect("valid enroll token must work");

    let err_replay = WireClient::connect_user(&node, &alice3, None, None, Some(enr_tok), false)
        .await
        .err()
        .expect("replayed enroll token must fail");
    assert_eq!(err_replay.code, "ENROLL_TOKEN_INVALID");

    // 4. recovery_enroll succeeds and immediately fires recovery_enroll_alert to alice1_c
    let (_alice3_c, _, _) = WireClient::connect_user(&node, &alice3, None, None, None, true)
        .await
        .expect("recovery_enroll must succeed");

    let alert: SocialEventFrame =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_SOCIAL_EVENT).await).unwrap();
    assert_eq!(alert.event, "recovery_enroll_alert");
    assert_eq!(alert.data["new_device_id"].as_str(), Some(alice3.device_id.as_str()));

    // 5. Open DM Alice<->Owner, test revoke_device instant kick + peer broadcast
    let open_res = alice1_c
        .social_call("open_dm", json!({ "card_bytes_b64": B64_STD.encode(&card_alice) }))
        .await;
    assert!(open_res.ok);
    let dm_id = open_res.data.as_ref().unwrap()["room_id"]
        .as_str()
        .unwrap()
        .to_string();

    let rev_notice = alice1.sign_revocation_notice(&alice2.device_id);
    let rev_res = alice1_c
        .social_call(
            "revoke_device",
            json!({ "device_id": alice2.device_id, "revocation_notice": rev_notice }),
        )
        .await;
    assert!(rev_res.ok);

    // Drain any queued prior events until EOF and assert alice2_c is kicked promptly + reconnect denied
    let mut kicked = false;
    for _ in 0..8 {
        match timeout(Duration::from_secs(2), read_frame(&mut alice2_c.reader)).await {
            Ok(Ok(None)) | Ok(Err(_)) => {
                kicked = true;
                break;
            }
            Ok(Ok(Some(_))) => continue,
            Err(_) => break,
        }
    }
    assert!(kicked, "revoked device must be kicked");
    let err_rev = WireClient::connect_user(&node, &alice2, None, None, None, false)
        .await
        .err()
        .expect("revoked device must not reconnect");
    assert_eq!(err_rev.code, "DEVICE_REVOKED");

    let mut got_revoked = false;
    for _ in 0..8 {
        let pl = owner_c.wait_frame_type(FRAME_SOCIAL_EVENT).await;
        let ev: SocialEventFrame = serde_json::from_slice(&pl).unwrap();
        if ev.event == "device_revoked"
            && ev.data["device_id"].as_str() == Some(alice2.device_id.as_str())
        {
            got_revoked = true;
            break;
        }
    }
    assert!(got_revoked, "owner peer must receive device_revoked broadcast");

    // 6. Future timestamp, expired backfill, blind tombstone, entity tombstone, cross-room msg_id isolation
    let future_env =
        alice1.build_dm_envelope(&owner, "msg_future", "dk_fut", "future", now_ms() + 600_000, false);
    alice1_c.send_json(FRAME_RELAY_ENVELOPE, &future_env).await;
    let ack_f: EnvelopeAck =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack_f.error_code.as_deref(), Some("INVALID_TIMESTAMP"));

    let mut expired_env = alice1.build_dm_envelope(
        &owner,
        "msg_old",
        "dk_old",
        "expired",
        now_ms() - 15 * 86_400_000,
        false,
    );
    expired_env.backfill = true;
    alice1_c.send_json(FRAME_RELAY_ENVELOPE, &expired_env).await;
    let ack_e: EnvelopeAck =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack_e.error_code.as_deref(), Some("EXPIRED"));

    // Blind message tombstone & forbidden entity tombstone via RangeSync summary MUST NOT be recorded
    alice1_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_blind_tomb".to_string(),
                phase: "summary".to_string(),
                entities: vec![dm_id.clone()],
                tombstones: vec![
                    TombstoneRecord {
                        kind: "message".to_string(),
                        target_id: "msg_does_not_exist".to_string(),
                        deleted_at_ms: now_ms(),
                    },
                    TombstoneRecord {
                        kind: "entity".to_string(),
                        target_id: dm_id.clone(),
                        deleted_at_ms: now_ms(),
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
    let rs_tomb: RangeSyncRes =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_RANGE_SYNC_RES).await).unwrap();
    assert!(
        rs_tomb.tombstones.is_empty(),
        "blind & entity tombstones must NOT be stored: {:?}",
        rs_tomb.tombstones
    );

    // Cross-room same msg_id collision test: store "same_id" in dm_id AND u:<alice> independently
    let e_dm = alice1.build_dm_envelope(&owner, "same_id", "dk_same_1", "in dm", now_ms(), false);
    alice1_c.send_json(FRAME_RELAY_ENVELOPE, &e_dm).await;
    let ack1: EnvelopeAck =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack1.status, "CLOUD_STORED");
    let mut e_self =
        alice1.build_dm_envelope(&owner, "same_id", "dk_same_2", "in self", now_ms(), false);
    e_self.target_entity = format!("u:{}", alice1.id.uid);
    e_self.enc_scheme = Some("account_sync_v2".to_string());
    alice1_c.send_json(FRAME_RELAY_ENVELOPE, &e_self).await;
    let ack2: EnvelopeAck =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(
        ack2.status, "CLOUD_STORED",
        "same msg_id in different room must NOT collide"
    );

    // 7. Bob onboards using 2nd slot of admission ticket and tries to hijack Alice's bundle
    let (mut bob_c, _, _) =
        WireClient::connect_user(&node, &bob, Some(B64_STD.encode(&card_alice)), None, None, false)
            .await
            .unwrap();

    let secret_blob = b"alice private photo bytes".to_vec();
    let bnd_id = format!("bnd_priv_{}", random_hex(6));
    alice1_c
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "u_priv".to_string(),
                bundle_id: bnd_id.clone(),
                bundle_sha256: sha256_hex(&secret_blob),
                total_bytes: secret_blob.len() as u64,
                target_entity: dm_id.clone(),
                expected_receivers: vec![],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let _ = alice1_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await;

    // Bob attempts chunk injection into Alice's in-progress bundle -> MUST BE REJECTED
    bob_c
        .send_hybrid(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader {
                bundle_id: bnd_id.clone(),
                offset: 0,
                namespace: None,
            },
            &secret_blob,
        )
        .await;
    let hij_err: ErrorFrame =
        serde_json::from_slice(&bob_c.wait_frame_type(FRAME_ERROR_FRAME).await).unwrap();
    assert_eq!(hij_err.code, "BUNDLE_CHUNK_ERROR");
    assert!(hij_err.message.contains("FORBIDDEN"));

    // Alice completes upload; Bob tries to finalize & download -> BOTH MUST BE REJECTED
    bob_c
        .send_json(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete {
                req_id: "hij_fin".to_string(),
                bundle_id: bnd_id.clone(),
                finish: Some(true),
                ..Default::default()
            },
        )
        .await;
    let hij_fin: BundleComplete =
        serde_json::from_slice(&bob_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(hij_fin.error_code.as_deref(), Some("FORBIDDEN_NOT_UPLOADER"));

    alice1_c
        .send_hybrid(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader {
                bundle_id: bnd_id.clone(),
                offset: 0,
                namespace: None,
            },
            &secret_blob,
        )
        .await;
    alice1_c
        .send_json(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete {
                req_id: "a_fin".to_string(),
                bundle_id: bnd_id.clone(),
                finish: Some(true),
                ..Default::default()
            },
        )
        .await;
    let a_fin: BundleComplete =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(a_fin.status.as_deref(), Some("STORED"));

    bob_c
        .send_json(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: "hijack_dl".to_string(),
                bundle_id: bnd_id,
                offset: 0,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let dl_err: ErrorFrame =
        serde_json::from_slice(&bob_c.wait_frame_type(FRAME_ERROR_FRAME).await).unwrap();
    assert_eq!(dl_err.code, "NAMESPACE_FORBIDDEN");

    // 8. Block + Remove friend revokes single-use cid -> Alice cannot send or re-open with old card
    let blk = owner_c
        .social_call("block_user", json!({ "target_uid": alice1.id.uid, "blocked": true }))
        .await;
    assert!(blk.ok);
    let blocked_env =
        alice1.build_dm_envelope(&owner, "msg_blk", "dk_blk", "blocked", now_ms(), false);
    alice1_c.send_json(FRAME_RELAY_ENVELOPE, &blocked_env).await;
    let ack_b: EnvelopeAck =
        serde_json::from_slice(&alice1_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack_b.status, "REJECTED");
    assert_eq!(ack_b.error_code.as_deref(), Some("BLOCKED_BY_RECIPIENT"));

    let _ = owner_c
        .social_call("block_user", json!({ "target_uid": alice1.id.uid, "blocked": false }))
        .await;
    let rem = owner_c
        .social_call("remove_friend", json!({ "target_uid": alice1.id.uid }))
        .await;
    assert!(rem.ok);
    let reopen = alice1_c
        .social_call("open_dm", json!({ "card_bytes_b64": B64_STD.encode(&card_alice) }))
        .await;
    assert!(
        !reopen.ok,
        "old single-use card cid must be revoked after remove_friend"
    );
    assert_eq!(reopen.error_code.as_deref(), Some("CARD_REVOKED"));

    // 9. Owner ADMIN_CONTROL(social_admin_revoke_user) instantly kicks Bob and blocks reconnect
    let ban = owner_c
        .admin_call("social_admin_revoke_user", json!({ "target_uid": bob.id.uid }))
        .await;
    assert!(ban.ok);
    let mut bob_kicked = false;
    for _ in 0..8 {
        match timeout(Duration::from_secs(2), read_frame(&mut bob_c.reader)).await {
            Ok(Ok(None)) | Ok(Err(_)) => {
                bob_kicked = true;
                break;
            }
            Ok(Ok(Some(_))) => continue,
            Err(_) => break,
        }
    }
    assert!(bob_kicked, "revoked user must be kicked");
    let bob_re = WireClient::connect_user(&node, &bob, None, None, None, false)
        .await
        .err()
        .expect("revoked user must be blocked from reconnecting");
    assert_eq!(bob_re.code, "ACCOUNT_REVOKED");

    node.stop().await;
}

#[tokio::test]
async fn two_node_dual_cloud_sync_cas_anti_double_spend_and_cert_switch() {
    let node_sh = TestNode::start("node-sh").await;
    let node_hz = TestNode::start("node-hz").await;
    let owner = TestAccount::new(60, "own1", "Owner", "windows");
    let alice = TestAccount::new(70, "ali1", "Alice", "android");
    let bob = TestAccount::new(80, "bob1", "Bob", "android");
    let charlie = TestAccount::new(90, "cha1", "Charlie", "android");

    // 1. Form 2-node cluster topology (node-sh + node-hz)
    let (mut owner_sh, _) =
        WireClient::connect_owner_dual(&node_sh, &owner, "M_dev", vec!["P_owner".into()]).await;
    let add_res = owner_sh
        .admin_call("add_node", json!({ "node": node_hz.descriptor(false) }))
        .await;
    assert!(add_res.ok);
    let manifest_2 = add_res.manifest.unwrap();
    let (mut owner_hz, _) =
        WireClient::connect_owner_dual(&node_hz, &owner, "M_dev_hz", vec!["P_owner".into()]).await;
    let sync_hz = owner_hz
        .admin_call("sync_manifest", json!({ "manifest": manifest_2 }))
        .await;
    assert!(sync_hz.ok);

    // 2. Concurrent cross-cloud single-use admission ticket CAS (max_uses=1, issuer="node-sh")
    let single_use_card = owner.encode_f1_card_bytes(
        "Owner",
        &node_sh,
        1,
        [61, 62, 63, 64, 65, 66, 67, 68],
        false,
        Some((
            [71, 72, 73, 74, 75, 76, 77, 78],
            "node-sh",
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let card_b64 = B64_STD.encode(&single_use_card);

    let f_alice =
        WireClient::connect_user(&node_hz, &alice, Some(card_b64.clone()), None, None, false);
    let f_bob = WireClient::connect_user(&node_sh, &bob, Some(card_b64.clone()), None, None, false);

    let (res_alice, res_bob) = tokio::join!(f_alice, f_bob);
    let ok_count = usize::from(res_alice.is_ok()) + usize::from(res_bob.is_ok());
    assert_eq!(
        ok_count, 1,
        "single-use admission ticket MUST NOT double-spend across clouds!"
    );

    let (winner, mut winner_c, winner_ok, other_node, winner_on_sh) = match (res_alice, res_bob) {
        (Ok((c, _, ok)), Err(err)) => {
            assert_eq!(err.code, "ADMISSION_EXHAUSTED");
            (&alice, c, ok, &node_sh, false)
        }
        (Err(err), Ok((c, _, ok))) => {
            assert_eq!(err.code, "ADMISSION_EXHAUSTED");
            (&bob, c, ok, &node_hz, true)
        }
        _ => unreachable!(),
    };

    // Winner opens DM -> synced immediately to other cloud
    let open_res = winner_c
        .social_call("open_dm", json!({ "card_bytes_b64": card_b64 }))
        .await;
    assert!(open_res.ok);
    let dm_grant = open_res.data.as_ref().unwrap()["dm_grant_cert"].clone();

    // Switch to the OTHER cloud using AccountAdmissionCert -> zero cold 403!
    let (mut winner_other_c, _, other_ok) = WireClient::connect_user(
        other_node,
        winner,
        None,
        Some(winner_ok.social_context.account_cert.clone()),
        None,
        false,
    )
    .await
    .expect("cloud-switch with AccountAdmissionCert must succeed");
    assert_eq!(other_ok.social_context.uid, winner.id.uid);

    // Self-verified DmGrantCert idempotent open_dm on other cloud
    let grant_res = winner_other_c
        .social_call("open_dm", json!({ "dm_grant_cert": dm_grant }))
        .await;
    assert!(grant_res.ok);

    // Owner blocks winner on initial cloud -> synchronously replicated to other cloud, immediately rejected!
    let blk_owner = if winner_on_sh {
        &mut owner_sh
    } else {
        &mut owner_hz
    };
    let blk_res = blk_owner
        .social_call(
            "block_user",
            json!({ "target_uid": winner.id.uid, "blocked": true }),
        )
        .await;
    assert!(blk_res.ok);

    let env_after_blk = winner.build_dm_envelope(
        &owner,
        "m_blk_2c",
        "dk_blk_2c",
        "should fail",
        now_ms(),
        false,
    );
    winner_other_c
        .send_json(FRAME_RELAY_ENVELOPE, &env_after_blk)
        .await;
    let ack_blk: EnvelopeAck =
        serde_json::from_slice(&winner_other_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack_blk.status, "REJECTED");
    assert_eq!(ack_blk.error_code.as_deref(), Some("BLOCKED_BY_RECIPIENT"));

    // 3. Stop issuer node-sh -> secondary node-hz MUST refuse 1-use admission ticket (authority unavailable)
    drop(owner_sh);
    drop(winner_c);
    drop(winner_other_c);
    node_sh.stop().await;

    let charlie_card = owner.encode_f1_card_bytes(
        "Owner",
        &node_hz,
        1,
        [81, 82, 83, 84, 85, 86, 87, 88],
        false,
        Some((
            [91, 92, 93, 94, 95, 96, 97, 98],
            "node-sh",
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let err_unavail = WireClient::connect_user(
        &node_hz,
        &charlie,
        Some(B64_STD.encode(&charlie_card)),
        None,
        None,
        false,
    )
    .await
    .err()
    .expect("1-use ticket MUST NOT fallback when issuer node is offline");
    assert_eq!(err_unavail.code, "ADMISSION_AUTHORITY_UNAVAILABLE");

    node_hz.stop().await;
}

#[tokio::test]
async fn r2_redteam_owner_dual_identity_dm_grant_rekey_bundle_state_and_webhook_oom() {
    let node = TestNode::start("node-r2a").await;
    let owner = TestAccount::new(101, "own1", "Owner Dev", "windows");
    let alice = TestAccount::new(102, "ali1", "Alice", "android");

    let (mut owner_c, _) =
        WireClient::connect_owner_dual(&node, &owner, "M_dev_secret_host", vec!["P_owner".into()])
            .await;

    let card_bytes = owner.encode_f1_card_bytes(
        "Owner",
        &node,
        1,
        [101, 102, 103, 104, 105, 106, 107, 108],
        false,
        Some((
            [111, 112, 113, 114, 115, 116, 117, 118],
            &node.node_id,
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let (mut alice_c, _, _) =
        WireClient::connect_user(&node, &alice, Some(B64_STD.encode(&card_bytes)), None, None, false)
            .await
            .unwrap();

    let open_res = alice_c
        .social_call("open_dm", json!({ "card_bytes_b64": B64_STD.encode(&card_bytes) }))
        .await;
    assert!(open_res.ok);
    let dm_id = open_res.data.as_ref().unwrap()["room_id"]
        .as_str()
        .unwrap()
        .to_string();
    let dm_grant = open_res.data.as_ref().unwrap()["dm_grant_cert"].clone();

    // 1. OwnerDual sends DM -> from_peer MUST be <uid>:<device_id> (zero M_dev leak) & Alice decrypts + verifies sig!
    let msg_ts = now_ms();
    let owner_dm = owner.build_dm_envelope(&alice, "m_own_e2ee", "dk_own_e2ee", "hello alice from owner!", msg_ts, true);
    owner_c.send_json(FRAME_RELAY_ENVELOPE, &owner_dm).await;
    let ack: EnvelopeAck =
        serde_json::from_slice(&owner_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(ack.status, "CLOUD_STORED");

    let recv: RelayEnvelope =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_RELAY_ENVELOPE).await).unwrap();
    assert_eq!(recv.from_peer, format!("{}:{}", owner.id.uid, owner.device_id));
    assert!(!recv.from_peer.contains("M_dev"), "OwnerDual leaked cluster peer_id into social DM!");
    let dm_root = derive_dm_root_key(
        alice.id.x25519_sk,
        owner.id.x25519_pk,
        &alice.id.uid,
        &owner.id.uid,
        alice.id.x25519_pk,
    )
    .unwrap();
    let salt: [u8; 16] = hex_to_array::<16>(recv.msg_salt_hex.as_deref().unwrap(), "salt").unwrap();
    let nonce: [u8; 12] = hex_to_array::<12>(&recv.nonce_hex, "nonce").unwrap();
    let ct = B64_STD.decode(&recv.ciphertext_b64).unwrap();
    let aad = build_envelope_v2_aad(
        recv.enc_scheme.as_deref().unwrap(),
        recv.key_epoch.unwrap(),
        recv.key_id.as_deref().unwrap(),
        &recv.msg_id,
        recv.from_uid.as_deref().unwrap(),
        &recv.from_peer,
        &recv.target_entity,
        &recv.origin_kind,
        &recv.compression,
        recv.created_at_ms,
        recv.msg_salt_hex.as_deref().unwrap(),
    )
    .unwrap();
    let msg_key = derive_dm_message_key(&dm_root, &salt, &dm_id, &recv.msg_id, 1);
    let pt = ChaCha20Poly1305::new((&msg_key).into())
        .decrypt(Nonce::from_slice(&nonce), Payload { msg: &ct, aad: &aad })
        .expect("Alice MUST decrypt OwnerDual DM cleanly using recv.from_peer");
    assert_eq!(String::from_utf8(pt).unwrap(), "hello alice from owner!");

    // 2. OwnerDual RangeSync(fetch) with empty entities MUST route to owner relay.redb!
    let mut v1_owner_env = owner.build_dm_envelope(&alice, "m_owner_v1_1", "dk_owner_v1_1", "owner", now_ms(), false);
    v1_owner_env.target_entity = "P_owner".to_string();
    v1_owner_env.from_peer = "M_dev_secret_host".to_string();
    owner_c.send_json(FRAME_RELAY_ENVELOPE, &v1_owner_env).await;
    let v1_ack: EnvelopeAck =
        serde_json::from_slice(&owner_c.wait_frame_type(FRAME_ENVELOPE_ACK).await).unwrap();
    assert_eq!(v1_ack.status, "CLOUD_STORED");

    owner_c
        .send_json(
            FRAME_RANGE_SYNC_REQ,
            &RangeSyncReq {
                req_id: "rs_owner_empty_fetch".to_string(),
                phase: "fetch".to_string(),
                entities: vec![],
                tombstones: vec![],
                total_count: 0,
                total_xor_hex: String::new(),
                state_xor_hex: None,
                buckets: vec![],
                want_msg_ids: vec!["m_owner_v1_1".to_string()],
                want_states_for: vec![],
                namespace: None,
            },
        )
        .await;
    let rs_own: RangeSyncRes =
        serde_json::from_slice(&owner_c.wait_frame_type(FRAME_RANGE_SYNC_RES).await).unwrap();
    assert_eq!(rs_own.envelopes.len(), 1);
    assert_eq!(rs_own.envelopes[0].msg_id, "m_owner_v1_1");

    // 3. Cross-tenant & cross-room bundle_id shadowing blocked
    let owner_blob = b"owner confidential backup".to_vec();
    let shared_bid = format!("bnd_collide_{}", random_hex(6));
    owner_c
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "own_b_init".to_string(),
                bundle_id: shared_bid.clone(),
                bundle_sha256: sha256_hex(&owner_blob),
                total_bytes: owner_blob.len() as u64,
                target_entity: "P_owner".to_string(),
                expected_receivers: vec!["M_dev_secret_host".to_string()],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let _ = owner_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await;
    owner_c
        .send_hybrid(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader { bundle_id: shared_bid.clone(), offset: 0,
    namespace: None,
},
            &owner_blob,
        )
        .await;
    owner_c
        .send_json(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete { req_id: "own_b_fin".to_string(), bundle_id: shared_bid.clone(), finish: Some(true), ..Default::default() },
        )
        .await;
    let own_fin: BundleComplete =
        serde_json::from_slice(&owner_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(own_fin.status.as_deref(), Some("STORED"));

    // Alice uploads same bundle_id in social DM -> Owner download MUST still receive Owner's blob (zero hijack!)
    let alice_blob = b"alice decoy bytes".to_vec();
    alice_c
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "ali_b_init".to_string(),
                bundle_id: shared_bid.clone(),
                bundle_sha256: sha256_hex(&alice_blob),
                total_bytes: alice_blob.len() as u64,
                target_entity: dm_id.clone(),
                expected_receivers: vec![],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let _ = alice_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await;
    alice_c
        .send_hybrid(
            FRAME_BUNDLE_CHUNK,
            &BundleChunkHeader { bundle_id: shared_bid.clone(), offset: 0,
    namespace: None,
},
            &alice_blob,
        )
        .await;
    alice_c
        .send_json(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete { req_id: "ali_b_fin".to_string(), bundle_id: shared_bid.clone(), finish: Some(true), ..Default::default() },
        )
        .await;
    let _ = alice_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await;

    // Cross-room social reuse of same bundle_id MUST be rejected with BUNDLE_CONFLICT
    alice_c
        .send_json(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: "ali_b_dup".to_string(),
                bundle_id: shared_bid.clone(),
                bundle_sha256: sha256_hex(&alice_blob),
                total_bytes: alice_blob.len() as u64,
                target_entity: format!("u:{}", alice.id.uid),
                expected_receivers: vec![],
                ttl_sec: 3600,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let dup_res: BundleComplete =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_BUNDLE_COMPLETE).await).unwrap();
    assert_eq!(dup_res.error_code.as_deref(), Some("BUNDLE_CONFLICT"));

    owner_c
        .send_json(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: "own_b_dl".to_string(),
                bundle_id: shared_bid.clone(),
                offset: 0,
                access_token: None,
                namespace: None,
            },
        )
        .await;
    let dl_pl = owner_c.wait_frame_type(FRAME_BUNDLE_DOWNLOAD_RES).await;
    let (_, dl_bytes): (BundleDownloadResHeader, &[u8]) = decode_hybrid_payload(&dl_pl).unwrap();
    assert_eq!(dl_bytes, owner_blob.as_slice(), "Owner bundle must NEVER be shadowed by social user!");

    // 4. STATE_TRACK_UPDATE rejects non-existent msg_id
    alice_c
        .send_json(
            FRAME_STATE_TRACK_UPDATE,
            &StateTrackUpdate {
                msg_id: "ghost_msg_does_not_exist".to_string(),
                target_entity: dm_id.clone(),
                from_peer: format!("{}:{}", alice.id.uid, alice.device_id),
                reporter_peer: "fake_peer".to_string(),
                stage: 4,
                ack_seq: 1,
                result: None,
                note: None,
                meta: json!({}),
                updated_at_ms: now_ms(),
            },
        )
        .await;
    let st_err: ErrorFrame =
        serde_json::from_slice(&alice_c.wait_frame_type(FRAME_ERROR_FRAME).await).unwrap();
    assert_eq!(st_err.code, "STATE_REJECTED");

    // 5. propose_rekey rejects empty wrapped_keys & invalid signature
    let rk_empty = owner_c
        .social_call("propose_rekey", json!({ "room_id": dm_id, "expected_epoch": 1, "wrapped_keys": [] }))
        .await;
    assert!(!rk_empty.ok);
    assert_eq!(rk_empty.error_code.as_deref(), Some("INVALID_WRAPPED_KEYS"));

    let mut bad_wrap = owner.sign_key_wrap_v2(&dm_id, 2, &alice.id.uid);
    bad_wrap.wrap_sig_hex = "00".repeat(64);
    let rk_badsig = owner_c
        .social_call("propose_rekey", json!({ "room_id": dm_id, "expected_epoch": 1, "wrapped_keys": [bad_wrap] }))
        .await;
    assert!(!rk_badsig.ok);
    assert_eq!(rk_badsig.error_code.as_deref(), Some("INVALID_KEY_WRAP_SIG"));

    // 6. DmGrantCert replay MUST NOT resurrect removed friend!
    let rem = owner_c
        .social_call("remove_friend", json!({ "target_uid": alice.id.uid }))
        .await;
    assert!(rem.ok);
    let res_resurrect = alice_c
        .social_call("open_dm", json!({ "dm_grant_cert": dm_grant }))
        .await;
    assert!(!res_resurrect.ok);
    assert_eq!(res_resurrect.error_code.as_deref(), Some("FRIEND_REMOVED"));

    // 7. Unauthenticated webhook POST with declared 1 MiB Content-Length & 0 body returns 404 immediately (no OOM/timeout)
    {
        use tokio::io::AsyncReadExt;
        let mut raw = WireClient::connect_raw(node.addr, &node.cert_sha256).await;
        let http_req = b"POST /hook/unknown_attacker_token HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000000\r\n\r\n";
        raw.write_all(http_req).await.unwrap();
        raw.flush().await.unwrap();
        let mut resp = vec![0u8; 512];
        let n = timeout(Duration::from_secs(2), raw.read(&mut resp))
            .await
            .expect("unknown webhook must respond immediately without waiting for 1 MiB body")
            .unwrap();
        let s = String::from_utf8_lossy(&resp[..n]);
        assert!(s.contains("404") || n == 0);
    }

    // 8. run_gc_blocking purges expired social messages & bundles with exact quota conservation
    let gc_rep = node
        ._state
        .social
        .storage
        .run_gc_blocking(now_ms() + 15 * 86_400_000)
        .unwrap();
    assert!(gc_rep.expired_messages >= 1);
    assert!(gc_rep.expired_bundles >= 1);
    assert_eq!(
        node._state
            .social
            .storage
            .get_quota_usage(&alice.id.uid)
            .unwrap()
            .total_bytes(),
        0
    );

    node.stop().await;
}

#[tokio::test]
async fn r2_dual_cloud_pull_anti_entropy_cert_device_binding_and_quota_isolation() {
    let node_sh = TestNode::start("node-r2-sh").await;
    let node_hz = TestNode::start("node-r2-hz").await;
    let owner = TestAccount::new(120, "own1", "Owner", "windows");
    let alice_seed = {
        let mut s = [0u8; 32];
        for (i, b) in s.iter_mut().enumerate() {
            *b = 121u8.wrapping_add(i as u8);
        }
        s
    };
    let alice1 = TestAccount::from_seed(alice_seed, "a001", "Alice Phone", "android");
    let alice2 = TestAccount::from_seed(alice_seed, "a002", "Alice Unknown", "desktop");

    // 1. Register Owner + Alice1 on node_sh BEFORE node_hz joins the cluster (simulates new/rebuilt cloud)
    let (mut owner_sh, _) =
        WireClient::connect_owner_dual(&node_sh, &owner, "M_dev", vec!["P_owner".into()]).await;
    let card_bytes = owner.encode_f1_card_bytes(
        "Owner",
        &node_sh,
        1,
        [121, 122, 123, 124, 125, 126, 127, 128],
        false,
        Some((
            [131, 132, 133, 134, 135, 136, 137, 138],
            &node_sh.node_id,
            1,
            ((now_ms() / 1000) + 3600) as u32,
            &owner.id.ed25519_seed,
        )),
    );
    let (mut alice1_sh, _, alice1_ok) = WireClient::connect_user(
        &node_sh,
        &alice1,
        Some(B64_STD.encode(&card_bytes)),
        None,
        None,
        false,
    )
    .await
    .unwrap();
    let open_res = alice1_sh
        .social_call("open_dm", json!({ "card_bytes_b64": B64_STD.encode(&card_bytes) }))
        .await;
    assert!(open_res.ok);

    // 2. AccountAdmissionCert issued for alice1 (d_a001) MUST NOT allow unknown device alice2 (d_a002) on lagging node_hz!
    let err_bypass = WireClient::connect_user(
        &node_hz,
        &alice2,
        None,
        Some(alice1_ok.social_context.account_cert.clone()),
        None,
        false,
    )
    .await
    .err()
    .expect("AccountAdmissionCert must NOT bypass enroll_token for mismatched device_id");
    assert_eq!(err_bypass.code, "DEVICE_ENROLL_REQUIRED");

    // 3. Per-user social_admin_set_quota(target_uid) MUST NOT overwrite global default_user_quota_bytes!
    let orig_default = node_sh._state.social.storage.default_user_quota_bytes();
    let sq_res = owner_sh
        .admin_call(
            "social_admin_set_quota",
            json!({ "target_uid": alice1.id.uid, "user_bytes": 4 * 1024 * 1024 }),
        )
        .await;
    assert!(sq_res.ok);
    assert_eq!(
        node_sh._state.social.storage.default_user_quota_bytes(),
        orig_default,
        "per-user quota override must NOT mutate global default!"
    );
    assert_eq!(
        node_sh._state.social.get_user_quota_limit(&alice1.id.uid),
        4 * 1024 * 1024
    );

    // 4. Now add node_hz into cluster and run bidirectional pull anti-entropy -> node_hz heals missed ops!
    let add_res = owner_sh
        .admin_call("add_node", json!({ "node": node_hz.descriptor(false) }))
        .await;
    assert!(add_res.ok);
    let manifest_2 = add_res.manifest.unwrap();
    let (mut owner_hz, _) =
        WireClient::connect_owner_dual(&node_hz, &owner, "M_dev_hz", vec!["P_owner".into()]).await;
    let sync_hz = owner_hz
        .admin_call("sync_manifest", json!({ "manifest": manifest_2 }))
        .await;
    assert!(sync_hz.ok);

    node_hz._state.social.run_anti_entropy_tick().await;
    let hz_rooms = node_hz
        ._state
        .social
        .list_authorized_rooms_for_uid(&alice1.id.uid, false)
        .unwrap();
    assert!(
        hz_rooms.0.iter().any(|e| e.starts_with("dm:")),
        "pull anti-entropy must converge missed DM room to newly joined node_hz"
    );
    assert_eq!(
        node_hz._state.social.get_user_quota_limit(&alice1.id.uid),
        4 * 1024 * 1024
    );

    node_sh.stop().await;
    node_hz.stop().await;
}
