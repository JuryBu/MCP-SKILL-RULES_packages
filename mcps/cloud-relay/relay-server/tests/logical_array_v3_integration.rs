use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use ed25519_dalek::SigningKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::timeout;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use cat_relay_server::config::ServerConfig;
use cat_relay_server::crypto::{compute_auth_hmac, hmac_sha256_hex, random_hex, sha256_bytes, sha256_hex};
use cat_relay_server::domain_crypto::{
    build_auth_v3_sign_payload, build_domain_control_sign_payload, canonical_json_bytes,
    derive_domain_id, encode_operator_compact_116, encode_relays_bin_v3, encrypt_tenant_envelope_v3,
    decrypt_tenant_envelope_v3, unseal_webhook_envelope_v3, AdminDelegationCert,
    A1_FLAG_ALLOW_FULL_TENANT, A1_FLAG_HAS_BOUND_UID, A1_FLAG_HAS_DOMAIN_NAME,
    A1_FLAG_HAS_LABEL, A1_FLAG_SIGNED_BY_OPERATOR, DELEGATION_KIND_OPERATOR, PERM_ISSUE_PASS,
    PERM_KICK_TENANT, PERM_REVOKE_PASS, PERM_SET_QUOTA,
};
use cat_relay_server::domain_protocol::{
    DomainControlReq, DomainControlRes, TenantGrantCert, FRAME_DOMAIN_CONTROL,
    FRAME_DOMAIN_EVENT, FRAME_DOMAIN_RESULT, FRAME_DOMAIN_TOPOLOGY_UPDATE,
};
use cat_relay_server::protocol::{
    decode_hybrid_payload, encode_hybrid_frame, encode_json_frame, now_ms, read_frame,
    AdminControl, AdminResult, AuthOk, BundleChunkHeader, BundleComplete, BundleDownloadReq,
    BundleDownloadResHeader, BundleReleaseAck, BundleUploadInit, ClientAuth, EndpointDescriptor,
    EnvelopeAck, ErrorFrame, NodeDescriptor, NodeState, PingFrame, PongFrame, RangeSyncReq,
    RangeSyncRes, RelayEnvelope, ServerHello, FRAME_ADMIN_CONTROL, FRAME_ADMIN_RESULT,
    FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK, FRAME_BUNDLE_COMPLETE, FRAME_BUNDLE_DOWNLOAD_REQ,
    FRAME_BUNDLE_DOWNLOAD_RES, FRAME_BUNDLE_RELEASE_ACK, FRAME_BUNDLE_UPLOAD_INIT,
    FRAME_CLIENT_AUTH, FRAME_ENVELOPE_ACK, FRAME_ERROR_FRAME, FRAME_PING, FRAME_PONG,
    FRAME_RANGE_SYNC_REQ, FRAME_RANGE_SYNC_RES, FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO,
    PROTOCOL_VERSION,
};
use cat_relay_server::server::{RelayServer, ServerState};
use cat_relay_server::social_crypto::{
    canonicalize_json, derive_account_identity, ed25519_sign, CardRelayEndpoint, CBIN_V2_MAGIC,
    DerivedAccountIdentity, DeviceCert,
};
use cat_relay_server::social_protocol::{
    AuthOkV2, ClientAuthV2, ServerHelloV2, SubscriptionsUpdateAck, SubscriptionsUpdateReq,
    FRAME_SOCIAL_EVENT, FRAME_SUBSCRIPTIONS_ACK, FRAME_SUBSCRIPTIONS_UPDATE, PROTOCOL_VERSION_V2,
};
use cat_relay_server::tls_cert::{build_pinned_tls_client_config, build_tls_server_config, ensure_certificate};

const SECRET: &str = "v3-logical-array-integration-secret-20261215-abcdef0123456789";
const PREAMBLE_V1: &[u8; 5] = b"CRLY\x01";
const PREAMBLE_V2: &[u8; 5] = b"CRLY\x02";

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(label: &str) -> Self {
        let p = std::env::temp_dir().join(format!("cat-relay-v3-{label}-{}", random_hex(6)));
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
    node_ed25519_pk: String,
    state: Arc<ServerState>,
    stop_tx: Option<oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<Result<(), String>>>,
    _dir: TempDirGuard,
}

impl TestNode {
    async fn start(node_id: &str, disable_v1_admin_write: bool) -> Self {
        Self::start_with_idle_timeout(node_id, disable_v1_admin_write, 180_000).await
    }

    async fn start_with_idle_timeout(
        node_id: &str,
        disable_v1_admin_write: bool,
        v2_idle_timeout_ms: u64,
    ) -> Self {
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
            disable_v1_admin_write,
            tenant_default_quota_mb: 64,
            guest_pool_quota_mb: 128,
            v2_idle_timeout_ms,
        };
        let srv = RelayServer::bind(cfg).await.unwrap();
        let addr = srv.local_addr();
        let state = srv.state();
        let cert_sha256 = state.cert.cert_sha256.clone();
        let node_ed25519_pk = state.domain.node_ed25519_pk_hex().to_string();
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
            node_ed25519_pk,
            state,
            stop_tx: Some(tx),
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

    fn card_relay(&self) -> CardRelayEndpoint {
        CardRelayEndpoint {
            node_id: self.node_id.clone(),
            host: self.addr.ip().to_string(),
            port: self.addr.port(),
            cert_sha256: self.cert_sha256.clone(),
            sni: "catrelay-v1.internal".to_string(),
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

struct DomainRoot {
    seed: [u8; 32],
    pk: [u8; 32],
    pk_hex: String,
    domain_id: String,
}

impl DomainRoot {
    fn new(seed_byte: u8) -> Self {
        let mut seed = [0u8; 32];
        for (i, b) in seed.iter_mut().enumerate() {
            *b = seed_byte.wrapping_add(i as u8);
        }
        let sk = SigningKey::from_bytes(&seed);
        let pk = sk.verifying_key().to_bytes();
        let pk_hex = hex::encode(pk);
        let domain_id = derive_domain_id(&pk);
        Self {
            seed,
            pk,
            pk_hex,
            domain_id,
        }
    }

    fn sign_topology(
        &self,
        epoch: u64,
        nodes: &[&TestNode],
        revoked_delegations: Vec<String>,
        revoked_passes: Vec<String>,
        revoked_tenants: Vec<String>,
    ) -> Value {
        let now = now_ms();
        let node_objs: Vec<Value> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| {
                json!({
                    "node_id": n.node_id,
                    "node_ed25519_pk": n.node_ed25519_pk,
                    "endpoints": [{
                        "host": n.addr.ip().to_string(),
                        "port": n.addr.port(),
                        "high_bandwidth": true,
                        "servername": "catrelay-v1.internal"
                    }],
                    "cert_sha256": n.cert_sha256,
                    "state": "ACTIVE",
                    "priority": 100 - (i as u32) * 10
                })
            })
            .collect();
        let mut body = json!({
            "v": 1,
            "domain_id": self.domain_id,
            "domain_root_pk": self.pk_hex,
            "display_name": "Stardust Test Array",
            "epoch": epoch,
            "updated_at_ms": now,
            "expires_at_ms": now + 30 * 86_400_000i64,
            "default_routing_policy": "home_first_failover",
            "nodes": node_objs,
            "compromised_node_pks": [],
            "default_tenant_quota_bytes": 64 * 1024 * 1024u64,
            "guest_pool_quota_bytes": 128 * 1024 * 1024u64,
            "revoked_delegations": revoked_delegations,
            "revoked_passes": revoked_passes,
            "revoked_tenants": revoked_tenants,
            "local_blocked_uids": [],
            "federation_links": [],
        });
        let canon = canonical_json_bytes(&body).unwrap();
        let mut msg = b"CAT-DOMAIN-TOPO-V3|".to_vec();
        msg.extend_from_slice(&canon);
        let sig = ed25519_sign(&self.seed, &msg);
        body.as_object_mut()
            .unwrap()
            .insert("root_sig_hex".into(), Value::String(hex::encode(sig)));
        body
    }

    fn sign_operator_cert(
        &self,
        delegation_id_hex16: &str,
        delegatee_pk: &[u8; 32],
        perm_mask: u16,
        issued_at_sec: u32,
        exp_sec: u32,
    ) -> AdminDelegationCert {
        let id_raw8: [u8; 8] = hex::decode(delegation_id_hex16).unwrap().try_into().unwrap();
        let mut core52 = [0u8; 52];
        core52[0] = 1;
        core52[1] = DELEGATION_KIND_OPERATOR;
        core52[2..10].copy_from_slice(&id_raw8);
        core52[10..42].copy_from_slice(delegatee_pk);
        core52[42..44].copy_from_slice(&perm_mask.to_be_bytes());
        core52[44..48].copy_from_slice(&issued_at_sec.to_be_bytes());
        core52[48..52].copy_from_slice(&exp_sec.to_be_bytes());
        let scope_nodes = vec!["*".to_string()];
        let scope_hash = Sha256::digest(canonical_json_bytes(&json!(scope_nodes)).unwrap());
        let mut msg = b"CAT-DELEGATION-V3|".to_vec();
        msg.extend_from_slice(&self.pk);
        msg.extend_from_slice(&core52);
        msg.extend_from_slice(&scope_hash);
        let sig = ed25519_sign(&self.seed, &msg);
        let perms = cat_relay_server::domain_crypto::mask_to_permissions(perm_mask, "domain_operator").unwrap();
        AdminDelegationCert {
            v: 1,
            delegation_id: format!("dlg_{delegation_id_hex16}"),
            domain_id: self.domain_id.clone(),
            delegator_root_pk: self.pk_hex.clone(),
            delegatee_pk: hex::encode(delegatee_pk),
            kind: "domain_operator".into(),
            label: "Owner Mobile".into(),
            scope_nodes,
            perm_mask,
            permissions: perms,
            issued_at_sec,
            exp_sec,
            root_sig_hex: hex::encode(sig),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_a1_pass(
        &self,
        signer_seed: &[u8; 32],
        operator_cert: Option<&AdminDelegationCert>,
        pass_id_hex32: &str,
        issued_at_sec: u32,
        exp_sec: u32,
        max_uses: u16,
        quota_mb: u32,
        allow_full_tenant: bool,
        bound_uid: Option<&str>,
        label: &str,
        domain_name: &str,
        nodes: &[&TestNode],
    ) -> String {
        let mut flags = 0u8;
        if bound_uid.is_some() {
            flags |= A1_FLAG_HAS_BOUND_UID;
        }
        if allow_full_tenant {
            flags |= A1_FLAG_ALLOW_FULL_TENANT;
        }
        if !label.is_empty() {
            flags |= A1_FLAG_HAS_LABEL;
        }
        if !domain_name.is_empty() {
            flags |= A1_FLAG_HAS_DOMAIN_NAME;
        }
        if operator_cert.is_some() {
            flags |= A1_FLAG_SIGNED_BY_OPERATOR;
        }
        let mut body = Vec::new();
        body.push(1u8);
        body.push(flags);
        body.extend_from_slice(&self.pk);
        let pid_raw: [u8; 16] = hex::decode(pass_id_hex32).unwrap().try_into().unwrap();
        body.extend_from_slice(&pid_raw);
        body.extend_from_slice(&issued_at_sec.to_be_bytes());
        body.extend_from_slice(&exp_sec.to_be_bytes());
        body.extend_from_slice(&max_uses.to_be_bytes());
        body.extend_from_slice(&quota_mb.to_be_bytes());
        if let Some(buid) = bound_uid {
            body.push(buid.len() as u8);
            body.extend_from_slice(buid.as_bytes());
        }
        if !label.is_empty() {
            body.push(label.len() as u8);
            body.extend_from_slice(label.as_bytes());
        }
        if !domain_name.is_empty() {
            body.push(domain_name.len() as u8);
            body.extend_from_slice(domain_name.as_bytes());
        }
        if let Some(op) = operator_cert {
            let compact = encode_operator_compact_116(op).unwrap();
            body.extend_from_slice(&compact);
        }
        let relays: Vec<CardRelayEndpoint> = nodes.iter().map(|n| n.card_relay()).collect();
        body.extend_from_slice(&encode_relays_bin_v3(&relays).unwrap());

        let mut sig_msg = b"CAT-ARRAY-PASS-V3|".to_vec();
        sig_msg.extend_from_slice(&body);
        let sig = ed25519_sign(signer_seed, &sig_msg);
        body.extend_from_slice(&sig);
        format!("catlink://a1#{}", B64_URL.encode(&body))
    }
}

struct TestAccount {
    master_seed: [u8; 32],
    id: DerivedAccountIdentity,
    device_id: String,
    device_ed_seed: [u8; 32],
    device_ed_pk: [u8; 32],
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
        let dev_sk = SigningKey::from_bytes(&dev_seed);
        let dev_pk = dev_sk.verifying_key().to_bytes();
        let dev_pk_hex = hex::encode(dev_pk);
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
            account_ed25519_pk: ed_pk_hex,
            account_x25519_pk: x_pk_hex,
            label: label.to_string(),
            platform: platform.to_string(),
            issued_at_ms,
            sig_hex: hex::encode(sig),
        };
        Self {
            master_seed: seed,
            id,
            device_id,
            device_ed_seed: dev_seed,
            device_ed_pk: dev_pk,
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

    fn sign_tenant_auth_v3(
        &self,
        challenge: &str,
        node: &TestNode,
        domain_id: &str,
        pass_or_grant_id: &str,
        enroll_token: Option<&str>,
        ts: i64,
    ) -> String {
        let enroll_sha = enroll_token
            .filter(|s| !s.is_empty())
            .map(|t| hex::encode(Sha256::digest(t.as_bytes())))
            .unwrap_or_default();
        let msg = build_auth_v3_sign_payload(
            challenge,
            &node.node_id,
            &node.cert_sha256,
            domain_id,
            &self.id.uid,
            &self.device_id,
            "tenant_ed25519_v3",
            pass_or_grant_id,
            &enroll_sha,
            ts,
        )
        .unwrap();
        hex::encode(ed25519_sign(&self.device_ed_seed, &msg))
    }

    fn sign_recovery_enroll(&self, challenge: &str, ts: i64) -> String {
        let msg = format!(
            "CAT-RECOVERY-ENROLL-V2|{challenge}|{}|{}|{ts}",
            self.id.uid, self.device_id
        );
        hex::encode(ed25519_sign(&self.id.ed25519_seed, msg.as_bytes()))
    }
}

fn sign_domain_ctl_params(
    domain_id: &str,
    node_id: &str,
    action: &str,
    signer_seed: &[u8; 32],
    delegation_cert: Option<&AdminDelegationCert>,
    mut params: Value,
) -> Value {
    let sk = SigningKey::from_bytes(signer_seed);
    let signer_pk = hex::encode(sk.verifying_key().to_bytes());
    let nonce_hex = random_hex(16);
    let ts = now_ms();
    let msg = build_domain_control_sign_payload(
        domain_id,
        node_id,
        action,
        &nonce_hex,
        ts,
        &params,
    )
    .unwrap();
    let sig_hex = hex::encode(ed25519_sign(signer_seed, &msg));
    let mut auth_sig = json!({
        "signer_pk": signer_pk,
        "target_node_id": node_id,
        "nonce_hex": nonce_hex,
        "timestamp_ms": ts,
        "sig_hex": sig_hex,
    });
    if let Some(dc) = delegation_cert {
        auth_sig
            .as_object_mut()
            .unwrap()
            .insert("delegation_cert".into(), serde_json::to_value(dc).unwrap());
    }
    params
        .as_object_mut()
        .unwrap()
        .insert("auth_sig".into(), auth_sig);
    params
}

fn sign_kick_notice(
    domain_id: &str,
    target_uid: &str,
    rejoin_epoch: u32,
    purge_cloud_data: bool,
    signer_seed: &[u8; 32],
    delegation_cert: Option<&AdminDelegationCert>,
) -> Value {
    let sk = SigningKey::from_bytes(signer_seed);
    let signer_pk = hex::encode(sk.verifying_key().to_bytes());
    let mut body = json!({
        "v": 1,
        "domain_id": domain_id,
        "target_uid": target_uid,
        "rejoin_epoch": rejoin_epoch,
        "kicked_at_ms": now_ms(),
        "purge_cloud_data": purge_cloud_data,
        "signer_pk": signer_pk,
    });
    if let Some(dc) = delegation_cert {
        body.as_object_mut()
            .unwrap()
            .insert("delegation_cert".into(), serde_json::to_value(dc).unwrap());
    }
    let canon = canonical_json_bytes(&body).unwrap();
    let mut msg = b"CAT-TENANT-KICK-V3|".to_vec();
    msg.extend_from_slice(&canon);
    let sig = ed25519_sign(signer_seed, &msg);
    body.as_object_mut()
        .unwrap()
        .insert("sig_hex".into(), Value::String(hex::encode(sig)));
    body
}

struct V2Client {
    reader: ReadHalf<TlsStream<TcpStream>>,
    writer: WriteHalf<TlsStream<TcpStream>>,
    hello: ServerHelloV2,
}

impl V2Client {
    async fn connect(node: &TestNode) -> Self {
        let cfg = build_pinned_tls_client_config(&node.cert_sha256).unwrap();
        let connector = TlsConnector::from(cfg);
        let tcp = TcpStream::connect(node.addr).await.unwrap();
        let sn = rustls_pki_types::ServerName::try_from("localhost").unwrap();
        let mut tls = connector.connect(sn, tcp).await.unwrap();
        tls.write_all(PREAMBLE_V2).await.unwrap();
        tls.flush().await.unwrap();
        let (mut reader, writer) = tokio::io::split(tls);
        let (ft, payload) = timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(ft, FRAME_SERVER_HELLO);
        let hello: ServerHelloV2 = serde_json::from_slice(&payload).unwrap();
        Self {
            reader,
            writer,
            hello,
        }
    }

    async fn send_json<T: serde::Serialize>(&mut self, ft: u8, val: &T) {
        let frame = encode_json_frame(ft, val).unwrap();
        self.writer.write_all(&frame).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn send_raw(&mut self, bytes: &[u8]) {
        self.writer.write_all(bytes).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn recv_frame(&mut self) -> Option<(u8, Vec<u8>)> {
        timeout(Duration::from_secs(5), read_frame(&mut self.reader))
            .await
            .unwrap()
            .unwrap()
    }

    async fn auth_owner_dual(&mut self, owner: &TestAccount, peer_id: &str) -> AuthOkV2 {
        let ts = now_ms();
        let cluster_payload = format!(
            "CAT-AUTH-V2-CLUSTER|{}|{peer_id}|dev|machine|{ts}",
            self.hello.challenge
        );
        let cluster_hmac = hmac_sha256_hex(SECRET.as_bytes(), cluster_payload.as_bytes());
        let auth = ClientAuthV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "owner_dual_v2".to_string(),
            timestamp_ms: ts,
            device_cert: owner.device_cert.clone(),
            device_sig_hex: owner.sign_user_auth(&self.hello.challenge, ts),
            admission_card_b64: None,
            account_cert: None,
            device_enroll_token: None,
            recovery_enroll: false,
            recovery_sig_hex: None,
            subscribed_entities: vec![],
            auto_subscribe_authorized: true,
            peer_id: peer_id.to_string(),
            machine_id: "dev".to_string(),
            role: "machine".to_string(),
            cluster_hmac: Some(cluster_hmac),
            known_epoch: 0,
            access_tokens: Default::default(),
            auth_sig_version: None,
            domain_id: None,
            access_pass_a1: None,
            tenant_grant_cert: None,
            operator_delegation_cert: None,
        };
        self.send_json(FRAME_CLIENT_AUTH, &auth).await;
        let (ft, payload) = self.recv_frame().await.unwrap();
        assert_eq!(ft, FRAME_AUTH_OK, "expected AUTH_OK, got 0x{ft:02x}: {}", String::from_utf8_lossy(&payload));
        serde_json::from_slice(&payload).unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    async fn try_auth_tenant_v3(
        &mut self,
        node: &TestNode,
        acct: &TestAccount,
        domain_id: &str,
        access_pass_a1: Option<String>,
        pass_id_for_sig: &str,
        tenant_grant_cert: Option<TenantGrantCert>,
        device_enroll_token: Option<String>,
        recovery_enroll: bool,
        operator_delegation_cert: Option<AdminDelegationCert>,
        subscribed_entities: Vec<String>,
    ) -> Result<AuthOkV2, ErrorFrame> {
        let ts = now_ms();
        let rec_sig = if recovery_enroll {
            Some(acct.sign_recovery_enroll(&self.hello.challenge, ts))
        } else {
            None
        };
        let sig = acct.sign_tenant_auth_v3(
            &self.hello.challenge,
            node,
            domain_id,
            pass_id_for_sig,
            device_enroll_token.as_deref(),
            ts,
        );
        let auth = ClientAuthV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "tenant_ed25519_v3".to_string(),
            timestamp_ms: ts,
            device_cert: acct.device_cert.clone(),
            device_sig_hex: sig,
            admission_card_b64: None,
            account_cert: None,
            device_enroll_token,
            recovery_enroll,
            recovery_sig_hex: rec_sig,
            subscribed_entities,
            auto_subscribe_authorized: true,
            peer_id: String::new(),
            machine_id: String::new(),
            role: String::new(),
            cluster_hmac: None,
            known_epoch: 0,
            access_tokens: Default::default(),
            auth_sig_version: Some(3),
            domain_id: Some(domain_id.to_string()),
            access_pass_a1,
            tenant_grant_cert,
            operator_delegation_cert,
        };
        self.send_json(FRAME_CLIENT_AUTH, &auth).await;
        let (ft, payload) = self.recv_frame().await.unwrap();
        if ft == FRAME_AUTH_OK {
            Ok(serde_json::from_slice(&payload).unwrap())
        } else {
            assert_eq!(ft, FRAME_ERROR_FRAME);
            Err(serde_json::from_slice(&payload).unwrap())
        }
    }

    async fn domain_ctl(&mut self, action: &str, params: Value) -> DomainControlRes {
        let req_id = format!("dctl_{}", random_hex(6));
        let req = DomainControlReq {
            req_id: req_id.clone(),
            action: action.to_string(),
            params,
        };
        self.send_json(FRAME_DOMAIN_CONTROL, &req).await;
        loop {
            let (ft, payload) = self.recv_frame().await.unwrap();
            if ft == FRAME_DOMAIN_RESULT {
                let res: DomainControlRes = serde_json::from_slice(&payload).unwrap();
                if res.req_id == req_id {
                    return res;
                }
            } else if matches!(
                ft,
                FRAME_DOMAIN_TOPOLOGY_UPDATE
                    | FRAME_DOMAIN_EVENT
                    | FRAME_SOCIAL_EVENT
                    | FRAME_RELAY_ENVELOPE
                    | 0x05
                    | 0x08
                    | 0x32
                    | 0x54
            ) {
                continue;
            } else {
                panic!("unexpected frame 0x{ft:02x} waiting for DOMAIN_RESULT: {}", String::from_utf8_lossy(&payload));
            }
        }
    }
}

async fn wire_dual_cloud_manifest(node_a: &TestNode, node_b: &TestNode) {
    let mut owner_a = V2Client::connect(node_a).await;
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    owner_a.auth_owner_dual(&owner, "machine:dev").await;
    let ctrl = AdminControl {
        req_id: "add_b".into(),
        action: "add_node".into(),
        params: Some(json!({ "node": node_b.descriptor() })),
        payload: None,
        extra: Default::default(),
    };
    owner_a.send_json(FRAME_ADMIN_CONTROL, &ctrl).await;
    loop {
        let (ft, p) = owner_a.recv_frame().await.unwrap();
        if ft == FRAME_ADMIN_RESULT {
            let ar: AdminResult = serde_json::from_slice(&p).unwrap();
            assert!(ar.ok, "add_node failed: {:?}", ar.error_message);
            break;
        }
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
}

/// Test 1: Cold-start anti-hijack, init_domain via owner_dual_v2, duplicate rejection, and dual-cloud replication.
#[tokio::test]
async fn v3_cold_start_anti_hijack_and_dual_cloud_init() {
    let node_a = TestNode::start("node-a", false).await;
    let node_b = TestNode::start("node-b", false).await;
    wire_dual_cloud_manifest(&node_a, &node_b).await;

    // 1. Cold-start ServerHelloV2 omits domain_* and advertises domain_init_ready_v3 + node_ed25519_pk
    let probe = V2Client::connect(&node_a).await;
    assert!(probe.hello.domain_id.is_none());
    assert!(probe.hello.domain_root_pk.is_none());
    assert!(probe.hello.domain_epoch.is_none());
    assert!(probe.hello.capabilities.contains(&"domain_init_ready_v3".to_string()));
    assert!(!probe.hello.capabilities.contains(&"logical_array_v3".to_string()));
    assert_eq!(probe.hello.node_ed25519_pk.as_deref(), Some(node_a.node_ed25519_pk.as_str()));
    drop(probe);

    // 2. Owner initializes domain with root-signed topology on Node A
    let root = DomainRoot::new(0xA1);
    let topo = root.sign_topology(1, &[&node_a, &node_b], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;

    let init_params = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "init_domain",
        &root.seed,
        None,
        json!({ "domain_topology": topo }),
    );
    let init_res = owner_conn.domain_ctl("init_domain", init_params).await;
    assert!(init_res.ok, "init_domain failed: {:?}", init_res.error_message);

    // 3. Duplicate init_domain rejected with DOMAIN_ALREADY_INITIALIZED
    let dup_params = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "init_domain",
        &root.seed,
        None,
        json!({ "domain_topology": topo }),
    );
    let dup_res = owner_conn.domain_ctl("init_domain", dup_params).await;
    assert!(!dup_res.ok);
    assert_eq!(dup_res.error_code.as_deref(), Some("DOMAIN_ALREADY_INITIALIZED"));

    // 4. Wait for replication to Node B; both nodes now advertise logical_array_v3 & domain_id
    tokio::time::sleep(Duration::from_millis(350)).await;
    for n in [&node_a, &node_b] {
        let c = V2Client::connect(n).await;
        assert_eq!(c.hello.domain_id.as_deref(), Some(root.domain_id.as_str()));
        assert_eq!(c.hello.domain_root_pk.as_deref(), Some(root.pk_hex.as_str()));
        assert_eq!(c.hello.domain_epoch, Some(1));
        assert!(c.hello.capabilities.contains(&"logical_array_v3".to_string()));
    }

    node_a.stop().await;
    node_b.stop().await;
}

/// Test 2: Dual-cloud deterministic CAS anti-double-spend for open a1# pass + bound pass idempotency.
#[tokio::test]
async fn v3_dual_cloud_cas_anti_double_spend_and_bound_pass() {
    let node_a = TestNode::start("node-a", false).await;
    let node_b = TestNode::start("node-b", false).await;
    wire_dual_cloud_manifest(&node_a, &node_b).await;

    let root = DomainRoot::new(0xB2);
    let topo = root.sign_topology(1, &[&node_a, &node_b], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(&root.domain_id, &node_a.node_id, "init_domain", &root.seed, None, json!({ "domain_topology": topo }));
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);
    tokio::time::sleep(Duration::from_millis(350)).await;

    // Issue max_uses=1 OPEN a1# pass (node-a has priority 100 -> CAS authority)
    let now_sec = (now_ms() / 1000) as u32;
    let pid_hex = "11223344556677889900aabbccddeeff";
    let pass_id = format!("ap_{pid_hex}");
    let open_a1 = root.encode_a1_pass(
        &root.seed,
        None,
        pid_hex,
        now_sec,
        now_sec + 3600,
        1,
        64,
        true,
        None,
        "OneShot",
        "Stardust",
        &[&node_a, &node_b],
    );

    // Friend 1 redeems on Node B (non-authority) -> forwards CAS to Node A -> succeeds!
    let f1 = TestAccount::new(0x11, "f1dev1", "Friend1PC", "windows");
    let mut c1 = V2Client::connect(&node_b).await;
    let ok1 = c1
        .try_auth_tenant_v3(&node_b, &f1, &root.domain_id, Some(open_a1.clone()), &pass_id, None, None, false, None, vec![])
        .await
        .expect("Friend 1 redeem via Node B CAS should succeed");
    assert!(ok1.ok);
    assert!(ok1.domain_context.as_ref().unwrap().tenant_grant_cert.is_some());

    // Friend 2 tries same 1-use open a1# on Node A -> MUST fail PASS_EXHAUSTED!
    let f2 = TestAccount::new(0x22, "f2dev1", "Friend2Phone", "android");
    let mut c2 = V2Client::connect(&node_a).await;
    let err2 = c2
        .try_auth_tenant_v3(&node_a, &f2, &root.domain_id, Some(open_a1.clone()), &pass_id, None, None, false, None, vec![])
        .await
        .expect_err("Friend 2 double-spend MUST be rejected");
    assert_eq!(err2.code, "PASS_EXHAUSTED");

    // Friend 3 bound pass: wrong uid rejected with PASS_BOUND_UID_MISMATCH, right uid succeeds
    let f3 = TestAccount::new(0x33, "f3dev1", "Friend3PC", "windows");
    let bpid_hex = "aabbccddeeff00112233445566778899";
    let bpass_id = format!("ap_{bpid_hex}");
    let bound_a1 = root.encode_a1_pass(
        &root.seed,
        None,
        bpid_hex,
        now_sec,
        now_sec + 86_400 * 30,
        1,
        64,
        false,
        Some(&f3.id.uid),
        "BoundF3",
        "Stardust",
        &[&node_a, &node_b],
    );
    let mut c_wrong = V2Client::connect(&node_b).await;
    let err_wrong = c_wrong
        .try_auth_tenant_v3(&node_b, &f2, &root.domain_id, Some(bound_a1.clone()), &bpass_id, None, None, false, None, vec![])
        .await
        .expect_err("wrong bound_uid must fail");
    assert_eq!(err_wrong.code, "PASS_BOUND_UID_MISMATCH");

    let mut c3 = V2Client::connect(&node_b).await;
    assert!(c3
        .try_auth_tenant_v3(&node_b, &f3, &root.domain_id, Some(bound_a1), &bpass_id, None, None, false, None, vec![])
        .await
        .is_ok());

    node_a.stop().await;
    node_b.stop().await;
}

/// Test 3: Mobile operator 116B a1# issuance, instant revoke_delegation across clouds, kick_tenant + TenantKickNotice + TENANT_PASS_PREDATES_KICK + rejoin.
#[tokio::test]
async fn v3_operator_116b_pass_instant_revocation_kick_and_rejoin() {
    let node_a = TestNode::start("node-a", false).await;
    let node_b = TestNode::start("node-b", false).await;
    wire_dual_cloud_manifest(&node_a, &node_b).await;

    let root = DomainRoot::new(0xC3);
    let topo = root.sign_topology(1, &[&node_a, &node_b], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(&root.domain_id, &node_a.node_id, "init_domain", &root.seed, None, json!({ "domain_topology": topo }));
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);
    tokio::time::sleep(Duration::from_millis(350)).await;

    // Issue domain_operator delegation cert to owner's mobile device
    let now_sec = (now_ms() / 1000) as u32;
    let mobile = TestAccount::new(0x02, "mob01", "RedMagic", "android");
    let op_cert = root.sign_operator_cert(
        "deadbeef01020304",
        &mobile.device_ed_pk,
        PERM_ISSUE_PASS | PERM_REVOKE_PASS | PERM_SET_QUOTA | PERM_KICK_TENANT,
        now_sec - 5,
        now_sec + 86_400,
    );

    // Operator signs compact 116B a1# pass for itself & a friend
    let mob_pid = "00001111222233334444555566667777";
    let mob_a1 = root.encode_a1_pass(
        &mobile.device_ed_seed,
        Some(&op_cert),
        mob_pid,
        now_sec,
        now_sec + 3600,
        1,
        64,
        true,
        Some(&mobile.id.uid),
        "OpMob",
        "Stardust",
        &[&node_a, &node_b],
    );
    let mut mob_conn = V2Client::connect(&node_a).await;
    let mob_ok = mob_conn
        .try_auth_tenant_v3(
            &node_a,
            &mobile,
            &root.domain_id,
            Some(mob_a1),
            &format!("ap_{mob_pid}"),
            None,
            None,
            false,
            Some(op_cert.clone()),
            vec![],
        )
        .await
        .expect("mobile operator auth should succeed");
    assert_eq!(mob_ok.domain_context.as_ref().unwrap().admin_role, "domain_operator");

    let friend = TestAccount::new(0x44, "fr01", "FriendPhone", "android");
    let fr_pid = "12345678123456781234567812345678";
    let fr_a1_old = root.encode_a1_pass(
        &mobile.device_ed_seed,
        Some(&op_cert),
        fr_pid,
        now_sec,
        now_sec + 3600,
        1,
        64,
        true,
        None,
        "FriendOld",
        "Stardust",
        &[&node_a, &node_b],
    );
    let mut fr_conn = V2Client::connect(&node_b).await;
    assert!(fr_conn
        .try_auth_tenant_v3(
            &node_b,
            &friend,
            &root.domain_id,
            Some(fr_a1_old.clone()),
            &format!("ap_{fr_pid}"),
            None,
            None,
            false,
            None,
            vec!["P_owner".into()],
        )
        .await
        .is_ok());

    // Mobile operator kicks friend from Node A with TenantKickNotice -> replicates to Node B within 1s!
    tokio::time::sleep(Duration::from_millis(15)).await;
    let kick_notice = sign_kick_notice(&root.domain_id, &friend.id.uid, 0, true, &mobile.device_ed_seed, Some(&op_cert));
    let kick_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "kick_tenant",
        &mobile.device_ed_seed,
        Some(&op_cert),
        json!({
            "target_uid": friend.id.uid,
            "purge_cloud_data": true,
            "kick_notice": kick_notice,
        }),
    );
    // Replay protection test: reuse exact same signed kick_p -> MUST fail!
    let kick_res = mob_conn.domain_ctl("kick_tenant", kick_p.clone()).await;
    assert!(kick_res.ok, "operator kick_tenant failed: {:?}", kick_res.error_message);
    let replay_res = mob_conn.domain_ctl("kick_tenant", kick_p).await;
    assert!(!replay_res.ok);
    assert_eq!(replay_res.error_code.as_deref(), Some("ADMIN_SIGNATURE_REQUIRED"));

    tokio::time::sleep(Duration::from_millis(400)).await;

    // R2 Red-Team: Kicked tenant attempting bypass via legacy user_ed25519_v2 on Node B MUST be rejected!
    {
        let mut fr_v2 = V2Client::connect(&node_b).await;
        let ts_v2 = now_ms();
        let auth_v2 = ClientAuthV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "user_ed25519_v2".to_string(),
            timestamp_ms: ts_v2,
            device_cert: friend.device_cert.clone(),
            device_sig_hex: friend.sign_user_auth(&fr_v2.hello.challenge, ts_v2),
            admission_card_b64: None,
            account_cert: None,
            device_enroll_token: None,
            recovery_enroll: false,
            recovery_sig_hex: None,
            subscribed_entities: vec![],
            auto_subscribe_authorized: true,
            peer_id: String::new(),
            machine_id: String::new(),
            role: String::new(),
            cluster_hmac: None,
            known_epoch: 0,
            access_tokens: Default::default(),
            auth_sig_version: None,
            domain_id: None,
            access_pass_a1: None,
            tenant_grant_cert: None,
            operator_delegation_cert: None,
        };
        fr_v2.send_json(FRAME_CLIENT_AUTH, &auth_v2).await;
        let (ft_v2, p_v2) = fr_v2.recv_frame().await.unwrap();
        assert_eq!(ft_v2, FRAME_ERROR_FRAME);
        let ef: ErrorFrame = serde_json::from_slice(&p_v2).unwrap();
        assert!(
            ef.code == "TENANT_KICKED" || ef.code == "ACCOUNT_REVOKED",
            "kicked tenant must be blocked under user_ed25519_v2, got {}",
            ef.code
        );
    }

    // Friend tries to rejoin on Node B with OLD a1# predating kick -> MUST fail TENANT_PASS_PREDATES_KICK!
    let mut fr_re_old = V2Client::connect(&node_b).await;
    let err_old = fr_re_old
        .try_auth_tenant_v3(
            &node_b,
            &friend,
            &root.domain_id,
            Some(fr_a1_old),
            &format!("ap_{fr_pid}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect_err("stale pass predating kick must fail");
    assert_eq!(err_old.code, "TENANT_PASS_PREDATES_KICK");

    // Root revokes mobile operator delegation WITHOUT pushing a new topology -> persists & replicates!
    let rev_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "revoke_delegation",
        &root.seed,
        None,
        json!({
            "delegation_id": op_cert.delegation_id,
            "delegatee_pk": op_cert.delegatee_pk,
        }),
    );
    assert!(owner_conn.domain_ctl("revoke_delegation", rev_p).await.ok);
    tokio::time::sleep(Duration::from_millis(350)).await;

    // Mobile operator tries list_tenants on Node A -> MUST be rejected (session admin_role stripped!)
    let denied_read = mob_conn.domain_ctl("list_tenants", json!({})).await;
    assert!(!denied_read.ok);

    // New friend tries to redeem an a1# signed by the REVOKED operator on Node B -> MUST fail DELEGATION_REVOKED!
    let fr2 = TestAccount::new(0x55, "fr02", "Friend2", "android");
    let pid2 = "87654321876543218765432187654321";
    let revoked_op_a1 = root.encode_a1_pass(
        &mobile.device_ed_seed,
        Some(&op_cert),
        pid2,
        now_sec + 5,
        now_sec + 3600,
        1,
        64,
        false,
        None,
        "RevokedOpPass",
        "Stardust",
        &[&node_a, &node_b],
    );
    let mut fr2_conn = V2Client::connect(&node_b).await;
    let err_rev = fr2_conn
        .try_auth_tenant_v3(
            &node_b,
            &fr2,
            &root.domain_id,
            Some(revoked_op_a1),
            &format!("ap_{pid2}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect_err("revoked operator pass must be rejected on Node B");
    assert_eq!(err_rev.code, "DELEGATION_REVOKED");

    // Root issues a FRESH a1# (issued_at_sec > kicked_at) for kicked friend -> rejoin succeeds with rejoin_epoch=1!
    let fresh_sec = (now_ms() / 1000) as u32 + 5;
    let fr_pid_new = "fedcba9876543210fedcba9876543210";
    let fr_a1_new = root.encode_a1_pass(
        &root.seed,
        None,
        fr_pid_new,
        fresh_sec,
        fresh_sec + 3600,
        1,
        64,
        true,
        Some(&friend.id.uid),
        "FreshRejoin",
        "Stardust",
        &[&node_a, &node_b],
    );
    let mut fr_rejoin = V2Client::connect(&node_b).await;
    let ok_rejoin = fr_rejoin
        .try_auth_tenant_v3(
            &node_b,
            &friend,
            &root.domain_id,
            Some(fr_a1_new),
            &format!("ap_{fr_pid_new}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect("fresh pass after kick must rejoin cleanly");
    assert_eq!(
        ok_rejoin
            .domain_context
            .as_ref()
            .unwrap()
            .tenant_grant_cert
            .as_ref()
            .unwrap()
            .rejoin_epoch,
        1
    );

    node_a.stop().await;
    node_b.stop().await;
}

/// Test 4: full_tenant E2EE private fanout, unknown-device enroll guard, CBIN-V2 bundle & plaintext rejection,
/// sealed thk_ webhook (200 + 192KiB 413), chat_only NAMESPACE_FORBIDDEN, and cross-tenant zero visibility.
#[tokio::test]
async fn v3_full_tenant_e2ee_cbinv2_webhook_and_isolation() {
    let node_a = TestNode::start("node-a", false).await;
    let root = DomainRoot::new(0xD4);
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(&root.domain_id, &node_a.node_id, "init_domain", &root.seed, None, json!({ "domain_topology": topo }));
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);

    let now_sec = (now_ms() / 1000) as u32;
    let t_seed = [0x77u8; 32];
    let t_dev1 = TestAccount::from_seed(t_seed, "dev1", "TenantPC", "windows");
    let t_dev2 = TestAccount::from_seed(t_seed, "dev2", "TenantPhone", "android");
    let pid_full = "11111111222222223333333344444444";
    let a1_full = root.encode_a1_pass(
        &root.seed,
        None,
        pid_full,
        now_sec,
        now_sec + 3600,
        1,
        64,
        true,
        Some(&t_dev1.id.uid),
        "FullTenant",
        "Stardust",
        &[&node_a],
    );

    let a1_full_for_rejoin_test = a1_full.clone();
    // Device 1 onboards via a1# and subscribes to private P_owner
    let mut c_d1 = V2Client::connect(&node_a).await;
    let ok_d1 = c_d1
        .try_auth_tenant_v3(
            &node_a,
            &t_dev1,
            &root.domain_id,
            Some(a1_full),
            &format!("ap_{pid_full}"),
            None,
            None,
            false,
            None,
            vec!["P_owner".into()],
        )
        .await
        .unwrap();
    let grant = ok_d1.domain_context.unwrap().tenant_grant_cert.unwrap();

    // Unknown Device 2 with VALID TenantGrantCert but WITHOUT device_enroll_token/recovery_enroll -> MUST fail DEVICE_ENROLL_REQUIRED!
    let mut c_d2_bad = V2Client::connect(&node_a).await;
    let err_d2 = c_d2_bad
        .try_auth_tenant_v3(
            &node_a,
            &t_dev2,
            &root.domain_id,
            None,
            &grant.grant_id,
            Some(grant.clone()),
            None,
            false,
            None,
            vec!["P_owner".into()],
        )
        .await
        .expect_err("unknown device MUST NOT bypass enroll guard via TenantGrantCert");
    assert_eq!(err_d2.code, "DEVICE_ENROLL_REQUIRED");

    // Device 2 enrolls legitimately with recovery_enroll=true & subscribes to P_owner
    let mut c_d2 = V2Client::connect(&node_a).await;
    assert!(c_d2
        .try_auth_tenant_v3(
            &node_a,
            &t_dev2,
            &root.domain_id,
            None,
            &grant.grant_id,
            Some(grant.clone()),
            None,
            true,
            None,
            vec!["P_owner".into()],
        )
        .await
        .is_ok());

    // Another chat_only tenant tries to subscribe to P_owner -> NAMESPACE_FORBIDDEN
    let chat_user = TestAccount::new(0x88, "chat1", "ChatPhone", "android");
    let pid_chat = "55555555666666667777777788888888";
    let a1_chat = root.encode_a1_pass(
        &root.seed,
        None,
        pid_chat,
        now_sec,
        now_sec + 3600,
        1,
        64,
        false,
        None,
        "ChatOnly",
        "Stardust",
        &[&node_a],
    );
    let mut c_chat = V2Client::connect(&node_a).await;
    assert!(c_chat
        .try_auth_tenant_v3(
            &node_a,
            &chat_user,
            &root.domain_id,
            Some(a1_chat),
            &format!("ap_{pid_chat}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .is_ok());
    let sub_req = SubscriptionsUpdateReq {
        req_id: "sub_chat".into(),
        add: vec!["P_owner".into()],
        remove: vec![],
    };
    c_chat.send_json(FRAME_SUBSCRIPTIONS_UPDATE, &sub_req).await;
    loop {
        let (ft, p) = c_chat.recv_frame().await.unwrap();
        if ft == FRAME_SUBSCRIPTIONS_ACK {
            let ack: SubscriptionsUpdateAck = serde_json::from_slice(&p).unwrap();
            assert_eq!(ack.rejected.len(), 1);
            assert_eq!(ack.rejected[0].code, "NAMESPACE_FORBIDDEN");
            break;
        }
    }

    // Device 1 sends v3_tenant_aead encrypted private envelope to P_owner -> Device 2 receives & decrypts, chat_user gets NOTHING!
    let msg_id = format!("msg_t_{}", random_hex(6));
    let created_ms = now_ms();
    let salt16 = [0x31u8; 16];
    let nonce12 = [0x42u8; 12];
    let from_peer = format!("{}:{}", t_dev1.id.uid, t_dev1.device_id);
    let plaintext = b"{\"body\":\"hello tenant zero-knowledge\"}";
    let enc = encrypt_tenant_envelope_v3(
        &t_dev1.master_seed,
        &t_dev1.device_ed_seed,
        &root.domain_id,
        &t_dev1.id.uid,
        "P_owner",
        &msg_id,
        &from_peer,
        "human_message",
        "none",
        created_ms,
        plaintext,
        &salt16,
        &nonce12,
    )
    .unwrap();
    let env = RelayEnvelope {
        req_id: "r_env1".into(),
        msg_id: msg_id.clone(),
        dedupe_key: format!("dk_{msg_id}"),
        from_peer: from_peer.clone(),
        from_machine: "tenant-pc".into(),
        target_entity: "P_owner".into(),
        origin_kind: "human_message".into(),
        external_event_id: None,
        created_at_ms: created_ms,
        ttl_sec: 14 * 86_400,
        compression: "none".into(),
        nonce_hex: enc.nonce_hex,
        ciphertext_b64: enc.ciphertext_b64,
        plain_sha256: enc.plain_sha256,
        node_id: None,
        node_seq: 0,
        drain_handoff: false,
        backfill: false,
        access_token: None,
        enc_scheme: Some("v3_tenant_aead".into()),
        key_epoch: None,
        key_id: None,
        msg_salt_hex: Some(enc.msg_salt_hex),
        from_uid: Some(t_dev1.id.uid.clone()),
        sender_device_cert: Some(t_dev1.device_cert.clone()),
        sender_sig_hex: Some(enc.sender_sig_hex),
        eph_x25519_pk: None,
    };
    c_d1.send_json(FRAME_RELAY_ENVELOPE, &env).await;
    loop {
        let (ft, p) = c_d1.recv_frame().await.unwrap();
        if ft == FRAME_ENVELOPE_ACK {
            let ack: EnvelopeAck = serde_json::from_slice(&p).unwrap();
            assert_eq!(ack.status, "CLOUD_STORED");
            break;
        }
    }
    // Device 2 receives fanout & decrypts with tenant_root_key
    loop {
        let (ft, p) = c_d2.recv_frame().await.unwrap();
        if ft == FRAME_RELAY_ENVELOPE {
            let got: RelayEnvelope = serde_json::from_slice(&p).unwrap();
            assert_eq!(got.msg_id, msg_id);
            let dec = decrypt_tenant_envelope_v3(
                &t_dev2.master_seed,
                &t_dev1.device_ed_pk,
                &root.domain_id,
                &t_dev2.id.uid,
                &got.target_entity,
                &got.msg_id,
                &got.from_peer,
                &got.origin_kind,
                &got.compression,
                got.created_at_ms,
                got.msg_salt_hex.as_deref().unwrap(),
                &got.nonce_hex,
                &got.ciphertext_b64,
                &got.plain_sha256,
                got.sender_sig_hex.as_deref().unwrap(),
            )
            .unwrap();
            assert_eq!(dec, plaintext);
            break;
        }
    }

    // RangeSync(namespace="tenant") sees msg_id for t_dev2, and returns empty/forbidden for chat_user
    let rs_req = RangeSyncReq {
        req_id: "rs_t1".into(),
        phase: "summary".into(),
        entities: vec!["P_owner".into()],
        total_count: 0,
        total_xor_hex: "00".repeat(32),
        state_xor_hex: None,
        buckets: vec![],
        tombstones: vec![],
        want_msg_ids: vec![],
        want_states_for: vec![],
        namespace: Some("tenant".into()),
    };
    c_d2.send_json(FRAME_RANGE_SYNC_REQ, &rs_req).await;
    loop {
        let (ft, p) = c_d2.recv_frame().await.unwrap();
        if ft == FRAME_RANGE_SYNC_RES {
            let res: RangeSyncRes = serde_json::from_slice(&p).unwrap();
            let all_ids: Vec<String> = res
                .diff_buckets
                .unwrap_or_default()
                .values()
                .flatten()
                .cloned()
                .collect();
            assert!(all_ids.contains(&msg_id));
            break;
        }
    }

    // R2 Red-Team: Send to non-P_owner entity M_dev1 & verify RangeSync(phase="fetch", entities=[], namespace="tenant") fetches it!
    {
        let msg_m = format!("msg_m_{}", random_hex(6));
        let cm = now_ms();
        let enc_m = encrypt_tenant_envelope_v3(
            &t_dev1.master_seed,
            &t_dev1.device_ed_seed,
            &root.domain_id,
            &t_dev1.id.uid,
            "M_dev1",
            &msg_m,
            &from_peer,
            "human_message",
            "none",
            cm,
            b"{\"m\":\"dev1_private\"}",
            &[0x51u8; 16],
            &[0x62u8; 12],
        )
        .unwrap();
        let env_m = RelayEnvelope {
            req_id: "r_env_m".into(),
            msg_id: msg_m.clone(),
            dedupe_key: format!("dk_{msg_m}"),
            from_peer: from_peer.clone(),
            from_machine: "tenant-pc".into(),
            target_entity: "M_dev1".into(),
            origin_kind: "human_message".into(),
            external_event_id: None,
            created_at_ms: cm,
            ttl_sec: 14 * 86_400,
            compression: "none".into(),
            nonce_hex: enc_m.nonce_hex,
            ciphertext_b64: enc_m.ciphertext_b64,
            plain_sha256: enc_m.plain_sha256,
            node_id: None,
            node_seq: 0,
            drain_handoff: false,
            backfill: false,
            access_token: None,
            enc_scheme: Some("v3_tenant_aead".into()),
            key_epoch: None,
            key_id: None,
            msg_salt_hex: Some(enc_m.msg_salt_hex),
            from_uid: Some(t_dev1.id.uid.clone()),
            sender_device_cert: Some(t_dev1.device_cert.clone()),
            sender_sig_hex: Some(enc_m.sender_sig_hex),
            eph_x25519_pk: None,
        };
        c_d1.send_json(FRAME_RELAY_ENVELOPE, &env_m).await;
        loop {
            let (ft, p) = c_d1.recv_frame().await.unwrap();
            if ft == FRAME_ENVELOPE_ACK {
                let ack: EnvelopeAck = serde_json::from_slice(&p).unwrap();
                assert_eq!(ack.status, "CLOUD_STORED");
                break;
            }
        }
        let fetch_req = RangeSyncReq {
            req_id: "rs_fetch_m".into(),
            phase: "fetch".into(),
            entities: vec![],
            total_count: 0,
            total_xor_hex: "00".repeat(32),
            state_xor_hex: None,
            buckets: vec![],
            tombstones: vec![],
            want_msg_ids: vec![msg_m.clone()],
            want_states_for: vec![],
            namespace: Some("tenant".into()),
        };
        c_d2.send_json(FRAME_RANGE_SYNC_REQ, &fetch_req).await;
        loop {
            let (ft, p) = c_d2.recv_frame().await.unwrap();
            if ft == FRAME_RANGE_SYNC_RES {
                let res: RangeSyncRes = serde_json::from_slice(&p).unwrap();
                assert_eq!(res.envelopes.len(), 1, "fetch with empty entities must find M_dev1 msg");
                assert_eq!(res.envelopes[0].msg_id, msg_m);
                break;
            }
        }
    }

    // CBIN-V2 bundle upload/download/release + plaintext bundle rejection
    let mut cbin_good = vec![0u8; 30 + 64 + 20];
    cbin_good[0..5].copy_from_slice(CBIN_V2_MAGIC);
    cbin_good[5] = 0;
    cbin_good[6..10].copy_from_slice(&4096u32.to_be_bytes());
    cbin_good[10..18].copy_from_slice(&64u64.to_be_bytes());
    let bid_good = format!("tbnd_{}", random_hex(6));
    let init_b = BundleUploadInit {
        req_id: "b_init".into(),
        bundle_id: bid_good.clone(),
        bundle_sha256: sha256_hex(&cbin_good),
        total_bytes: cbin_good.len() as u64,
        target_entity: "P_owner".into(),
        expected_receivers: vec![],
        ttl_sec: 3600,
        access_token: None,
        namespace: Some("tenant".into()),
    };
    c_d1.send_json(FRAME_BUNDLE_UPLOAD_INIT, &init_b).await;
    let (_, p) = c_d1.recv_frame().await.unwrap();
    assert_eq!(serde_json::from_slice::<BundleComplete>(&p).unwrap().status.as_deref(), Some("READY_TO_STREAM"));
    let ch = encode_hybrid_frame(
        FRAME_BUNDLE_CHUNK,
        &BundleChunkHeader {
            bundle_id: bid_good.clone(),
            offset: 0,
            namespace: Some("tenant".into()),
        },
        &cbin_good,
    )
    .unwrap();
    c_d1.send_raw(&ch).await;
    c_d1.send_json(
        FRAME_BUNDLE_COMPLETE,
        &BundleComplete {
            req_id: "b_fin".into(),
            bundle_id: bid_good.clone(),
            finish: Some(true),
            namespace: Some("tenant".into()),
            ..Default::default()
        },
    )
    .await;
    let (_, p) = c_d1.recv_frame().await.unwrap();
    assert_eq!(serde_json::from_slice::<BundleComplete>(&p).unwrap().status.as_deref(), Some("STORED"));

    // Device 2 downloads bundle cleanly
    c_d2.send_json(
        FRAME_BUNDLE_DOWNLOAD_REQ,
        &BundleDownloadReq {
            req_id: "b_dl".into(),
            bundle_id: bid_good.clone(),
            offset: 0,
            access_token: None,
            namespace: Some("tenant".into()),
        },
    )
    .await;
    let mut got_bytes = Vec::new();
    loop {
        let (ft, p) = c_d2.recv_frame().await.unwrap();
        if ft == FRAME_BUNDLE_DOWNLOAD_RES {
            let (hdr, bin): (BundleDownloadResHeader, &[u8]) = decode_hybrid_payload(&p).unwrap();
            got_bytes.extend_from_slice(bin);
            if hdr.eof {
                break;
            }
        }
    }
    assert_eq!(got_bytes, cbin_good);
    // Release ACK deletes bundle once all devices ACKed
    c_d2.send_json(
        FRAME_BUNDLE_RELEASE_ACK,
        &BundleReleaseAck {
            req_id: Some("b_rel".into()),
            bundle_id: bid_good.clone(),
            receiver_peer: t_dev2.device_id.clone(),
            namespace: Some("tenant".into()),
        },
    )
    .await;

    // Plaintext bundle upload MUST be rejected with TENANT_BUNDLE_MUST_BE_CBIN_V2
    let plain_bad = b"NOT_A_CBIN_V2_FILE_PLAINTEXT_PAYLOAD_0000000000".to_vec();
    let bid_bad = format!("tbnd_bad_{}", random_hex(4));
    c_d1.send_json(
        FRAME_BUNDLE_UPLOAD_INIT,
        &BundleUploadInit {
            req_id: "b_bad_init".into(),
            bundle_id: bid_bad.clone(),
            bundle_sha256: sha256_hex(&plain_bad),
            total_bytes: plain_bad.len() as u64,
            target_entity: "P_owner".into(),
            expected_receivers: vec![],
            ttl_sec: 3600,
            access_token: None,
            namespace: Some("tenant".into()),
        },
    )
    .await;
    let (_, _) = c_d1.recv_frame().await.unwrap();
    let ch_bad = encode_hybrid_frame(
        FRAME_BUNDLE_CHUNK,
        &BundleChunkHeader {
            bundle_id: bid_bad.clone(),
            offset: 0,
            namespace: Some("tenant".into()),
        },
        &plain_bad,
    )
    .unwrap();
    c_d1.send_raw(&ch_bad).await;
    c_d1.send_json(
        FRAME_BUNDLE_COMPLETE,
        &BundleComplete {
            req_id: "b_bad_fin".into(),
            bundle_id: bid_bad,
            finish: Some(true),
            namespace: Some("tenant".into()),
            ..Default::default()
        },
    )
    .await;
    let (_, p) = c_d1.recv_frame().await.unwrap();
    let bad_fin: BundleComplete = serde_json::from_slice(&p).unwrap();
    assert_eq!(bad_fin.error_code.as_deref(), Some("TENANT_BUNDLE_MUST_BE_CBIN_V2"));

    // Tenant sealed webhook (thk_*) -> HTTP POST delivers v3_webhook_sealed envelope to Device 2; >192KiB returns 413!
    let wh_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "register_tenant_webhook",
        &t_dev1.device_ed_seed,
        None,
        json!({ "target_entity": "P_owner" }),
    );
    let wh_res = c_d1.domain_ctl("register_tenant_webhook", wh_p).await;
    assert!(wh_res.ok, "register_tenant_webhook failed: {:?}", wh_res.error_message);
    let hook_path = wh_res.data.unwrap().get("hook_path").unwrap().as_str().unwrap().to_string();
    assert!(hook_path.starts_with("/hook/thk_"));

    // Real TLS HTTP POST to /hook/thk_*
    let http_post = |path: String, body: Vec<u8>| {
        let cert_sha = node_a.cert_sha256.clone();
        let addr = node_a.addr;
        async move {
            let cfg = build_pinned_tls_client_config(&cert_sha).unwrap();
            let connector = TlsConnector::from(cfg);
            let tcp = TcpStream::connect(addr).await.unwrap();
            let sn = rustls_pki_types::ServerName::try_from("localhost").unwrap();
            let mut tls = connector.connect(sn, tcp).await.unwrap();
            let req_str = format!(
                "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            tls.write_all(req_str.as_bytes()).await.unwrap();
            tls.write_all(&body).await.unwrap();
            tls.flush().await.unwrap();
            let mut resp = Vec::new();
            let _ = tls.read_to_end(&mut resp).await;
            String::from_utf8_lossy(&resp).into_owned()
        }
    };

    let resp_ok = http_post(hook_path.clone(), b"{\"alert\":\"ci_green\"}".to_vec()).await;
    assert!(
        resp_ok.starts_with("HTTP/1.1 202 Accepted") || resp_ok.starts_with("HTTP/1.1 200 OK"),
        "unexpected webhook resp: {resp_ok}"
    );

    // Device 2 receives v3_webhook_sealed and unseals plaintext with account_x25519_sk!
    loop {
        let (ft, p) = c_d2.recv_frame().await.unwrap();
        if ft == FRAME_RELAY_ENVELOPE {
            let env: RelayEnvelope = serde_json::from_slice(&p).unwrap();
            assert_eq!(env.enc_scheme.as_deref(), Some("v3_webhook_sealed"));
            let unsealed = unseal_webhook_envelope_v3(
                t_dev2.id.x25519_sk,
                &root.domain_id,
                &t_dev2.id.uid,
                &env.target_entity,
                &env.msg_id,
                env.eph_x25519_pk.as_deref().unwrap(),
                env.created_at_ms,
                env.msg_salt_hex.as_deref().unwrap(),
                &env.nonce_hex,
                &env.ciphertext_b64,
                &env.plain_sha256,
            )
            .unwrap();
            let text = String::from_utf8(unsealed).unwrap();
            assert!(text.contains("ci_green"));
            break;
        }
    }

    // Oversized > 192 KiB body AND control-char JSON expansion (100 KiB \x01 -> >600 KiB escaped) rejected with 413!
    let resp_413 = http_post(hook_path.clone(), vec![b'X'; 200 * 1024]).await;
    assert!(resp_413.starts_with("HTTP/1.1 413"), "expected 413, got: {resp_413}");
    let resp_413_exp = http_post(hook_path, vec![0x01u8; 64 * 1024]).await;
    assert!(
        resp_413_exp.starts_with("HTTP/1.1 413"),
        "expected 413 on control-char expansion, got: {resp_413_exp}"
    );

    // Self-service leave_tenant purges cloud data & prevents rejoin_epoch pumping with the same old a1#
    tokio::time::sleep(Duration::from_millis(15)).await;
    let leave_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "leave_tenant",
        &t_dev1.device_ed_seed,
        None,
        json!({}),
    );
    let leave_res = c_d1.domain_ctl("leave_tenant", leave_p).await;
    assert!(leave_res.ok, "leave_tenant failed: {:?}", leave_res.error_message);
    assert_eq!(node_a.state.domain.storage.get_tenant(&t_dev1.id.uid).unwrap().unwrap().status, "left");

    // Reusing the SAME old a1# after leave_tenant MUST be rejected (cannot self-pump rejoin_epoch)!
    let mut c_pump = V2Client::connect(&node_a).await;
    let err_pump = c_pump
        .try_auth_tenant_v3(
            &node_a,
            &t_dev1,
            &root.domain_id,
            Some(a1_full_for_rejoin_test),
            &format!("ap_{pid_full}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect_err("reusing same old pass after leave_tenant MUST fail");
    assert_eq!(err_pump.code, "TENANT_PASS_PREDATES_KICK");

    node_a.stop().await;
}

/// Test 5: --disable-v1-admin-write blocks non-cloud_peer v1 writes while exempting cloud_peer,
/// and guest PING.free_bytes is clamped to tenant remaining quota (zero host disk leak).
#[tokio::test]
async fn v3_disable_v1_admin_write_exemption_and_clamped_ping() {
    let node_a = TestNode::start("node-a", true).await;
    let root = DomainRoot::new(0xE5);
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(&root.domain_id, &node_a.node_id, "init_domain", &root.seed, None, json!({ "domain_topology": topo }));
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);

    // 1. Connect over CRLY\x01 as regular admin -> write action rejected, read action allowed
    let connect_v1 = |role: &'static str| {
        let cert_sha = node_a.cert_sha256.clone();
        let addr = node_a.addr;
        async move {
            let cfg = build_pinned_tls_client_config(&cert_sha).unwrap();
            let connector = TlsConnector::from(cfg);
            let tcp = TcpStream::connect(addr).await.unwrap();
            let sn = rustls_pki_types::ServerName::try_from("localhost").unwrap();
            let mut tls = connector.connect(sn, tcp).await.unwrap();
            tls.write_all(PREAMBLE_V1).await.unwrap();
            tls.flush().await.unwrap();
            let (ft, hp) = read_frame(&mut tls).await.unwrap().unwrap();
            assert_eq!(ft, FRAME_SERVER_HELLO);
            let hello: ServerHello = serde_json::from_slice(&hp).unwrap();
            let ts = now_ms();
            let hmac = compute_auth_hmac(SECRET, &hello.challenge, "adm1", "m1", role, ts);
            let auth = ClientAuth {
                protocol: PROTOCOL_VERSION.into(),
                peer_id: "adm1".into(),
                machine_id: "m1".into(),
                role: role.into(),
                timestamp_ms: ts,
                hmac,
                subscribed_entities: vec![],
                access_tokens: Default::default(),
                known_epoch: 0,
            };
            tls.write_all(&encode_json_frame(FRAME_CLIENT_AUTH, &auth).unwrap()).await.unwrap();
            tls.flush().await.unwrap();
            let (ft2, ap) = read_frame(&mut tls).await.unwrap().unwrap();
            assert_eq!(ft2, FRAME_AUTH_OK);
            let aok: AuthOk = serde_json::from_slice(&ap).unwrap();
            assert!(aok.ok);
            tls
        }
    };

    let mut admin_v1 = connect_v1("admin").await;
    let write_req = AdminControl {
        req_id: "w1".into(),
        action: "register_webhook".into(),
        params: Some(json!({ "target_entity": "P_owner" })),
        payload: None,
        extra: Default::default(),
    };
    admin_v1.write_all(&encode_json_frame(FRAME_ADMIN_CONTROL, &write_req).unwrap()).await.unwrap();
    admin_v1.flush().await.unwrap();
    let ar: AdminResult = loop {
        let (ft, rp) = read_frame(&mut admin_v1).await.unwrap().unwrap();
        if ft == FRAME_ADMIN_RESULT {
            break serde_json::from_slice(&rp).unwrap();
        }
    };
    assert!(!ar.ok);
    assert_eq!(ar.error_code.as_deref(), Some("ADMIN_SIGNATURE_REQUIRED"));

    // R2 Red-Team: v1 role="admin" MUST be blocked from calling internal domain_apply_meta_op!
    let evil_op = AdminControl {
        req_id: "w_dom".into(),
        action: "domain_apply_meta_op".into(),
        params: Some(json!({ "op": { "seq": 1, "op_id": "x", "op_type": "revoke_pass", "origin_node_id": "evil", "created_at_ms": now_ms(), "payload": {} } })),
        payload: None,
        extra: Default::default(),
    };
    admin_v1.write_all(&encode_json_frame(FRAME_ADMIN_CONTROL, &evil_op).unwrap()).await.unwrap();
    admin_v1.flush().await.unwrap();
    let ar_evil: AdminResult = loop {
        let (ft, rp) = read_frame(&mut admin_v1).await.unwrap().unwrap();
        if ft == FRAME_ADMIN_RESULT {
            break serde_json::from_slice(&rp).unwrap();
        }
    };
    assert!(!ar_evil.ok);
    assert_eq!(ar_evil.error_code.as_deref(), Some("FORBIDDEN"));

    // cloud_peer role IS exempted so inter-cloud replication continues working!
    let mut peer_v1 = connect_v1("cloud_peer").await;
    let peer_req = AdminControl {
        req_id: "p1".into(),
        action: "domain_check_tenant_status".into(),
        params: Some(json!({ "uid": "u_00000000000000000000" })),
        payload: None,
        extra: Default::default(),
    };
    peer_v1.write_all(&encode_json_frame(FRAME_ADMIN_CONTROL, &peer_req).unwrap()).await.unwrap();
    peer_v1.flush().await.unwrap();
    let par: AdminResult = loop {
        let (ft, pp) = read_frame(&mut peer_v1).await.unwrap().unwrap();
        if ft == FRAME_ADMIN_RESULT {
            break serde_json::from_slice(&pp).unwrap();
        }
    };
    assert!(par.ok, "cloud_peer MUST be exempted from --disable-v1-admin-write");

    // 2. Guest PING free_bytes is strictly clamped to tenant quota (<= 64 MiB), NOT host free disk!
    let now_sec = (now_ms() / 1000) as u32;
    let guest = TestAccount::new(0x99, "g1", "Guest", "android");
    let pid = "99998888777766665555444433332222";
    let a1 = root.encode_a1_pass(&root.seed, None, pid, now_sec, now_sec + 3600, 1, 32, false, None, "G", "S", &[&node_a]);
    let mut g_conn = V2Client::connect(&node_a).await;
    assert!(g_conn.try_auth_tenant_v3(&node_a, &guest, &root.domain_id, Some(a1), &format!("ap_{pid}"), None, None, false, None, vec![]).await.is_ok());
    g_conn.send_json(FRAME_PING, &PingFrame { seq: 42, client_ts_ms: now_ms() }).await;
    loop {
        let (ft, p) = g_conn.recv_frame().await.unwrap();
        if ft == FRAME_PONG {
            let pong: PongFrame = serde_json::from_slice(&p).unwrap();
            assert_eq!(pong.seq, 42);
            assert!(pong.free_bytes <= 32 * 1024 * 1024, "guest free_bytes leaked host disk: {}", pong.free_bytes);
            break;
        }
    }

    node_a.stop().await;
}

/// Test 6: Unified guest connection pool cap (6/uid UID_CONN_LIMIT shared across tenant_ed25519_v3 & user_ed25519_v2).
#[tokio::test]
async fn v3_unified_guest_per_uid_6_conn_limit() {
    let node_a = TestNode::start("node-a", false).await;
    let root = DomainRoot::new(0xF6);
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(&root.domain_id, &node_a.node_id, "init_domain", &root.seed, None, json!({ "domain_topology": topo }));
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);

    let now_sec = (now_ms() / 1000) as u32;
    let seed = [0xAAu8; 32];
    let dev0 = TestAccount::from_seed(seed, "cap0", "Cap0", "android");
    let pid = "abababababababababababababababab";
    let a1 = root.encode_a1_pass(&root.seed, None, pid, now_sec, now_sec + 3600, 1, 64, false, Some(&dev0.id.uid), "Cap", "S", &[&node_a]);

    let mut held_conns = Vec::new();
    let mut c0 = V2Client::connect(&node_a).await;
    let ok0 = c0
        .try_auth_tenant_v3(&node_a, &dev0, &root.domain_id, Some(a1), &format!("ap_{pid}"), None, None, false, None, vec![])
        .await
        .unwrap();
    let grant = ok0.domain_context.unwrap().tenant_grant_cert.unwrap();
    held_conns.push(c0);

    // Open 5 more connections (total 6 = SOCIAL_MAX_CONNS_PER_UID)
    for i in 1..6 {
        let mut c = V2Client::connect(&node_a).await;
        assert!(
            c.try_auth_tenant_v3(&node_a, &dev0, &root.domain_id, None, &grant.grant_id, Some(grant.clone()), None, false, None, vec![])
                .await
                .is_ok(),
            "conn #{i} within 6/uid limit should succeed"
        );
        held_conns.push(c);
    }

    // 7th connection for the same uid MUST be rejected with UID_CONN_LIMIT!
    let mut c7 = V2Client::connect(&node_a).await;
    let grant_id_c = grant.grant_id.clone();
    let err7 = c7
        .try_auth_tenant_v3(&node_a, &dev0, &root.domain_id, None, &grant_id_c, Some(grant), None, false, None, vec![])
        .await
        .expect_err("7th conn for same uid MUST be rejected");
    assert_eq!(err7.code, "UID_CONN_LIMIT");

    drop(held_conns);
    node_a.stop().await;
}

/// Test 7: Rolling mixed-version window (Shanghai v3.0 + Hangzhou legacy v2.0 returning UNKNOWN_ACTION
/// for domain_* peer actions) queues ops in `pending_replication` without blocking v3 writes,
/// then automatically catches up & clears pending queue after Hangzhou upgrades to v3.0.
#[tokio::test]
async fn v3_mixed_rolling_window_sh_v3_hz_v2_pending_repl_catchup() {
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    let node_sh = TestNode::start("aliyun-sh-1", false).await;
    let hz_dir = TempDirGuard::new("aliyun-hz-1-mixed");
    let hz_cert = ensure_certificate(&hz_dir.0, "aliyun-hz-1", &["127.0.0.1".into()]).unwrap();
    let hz_tls_cfg = build_tls_server_config(&hz_cert).unwrap();
    let hz_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hz_addr = hz_listener.local_addr().unwrap();
    let hz_cert_sha = hz_cert.cert_sha256.clone();

    // Legacy v2 peer simulator: handles CRLY\x01 cloud_peer handshake and sync_manifest,
    // but returns UNKNOWN_ACTION for v3-only domain_* peer replication actions (exact v2.0.0 behavior).
    let (v2_stop_tx, mut v2_stop_rx) = oneshot::channel::<()>();
    let unknown_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let unknown_hits_bg = unknown_hits.clone();
    let hz_cert_sha_bg = hz_cert_sha.clone();
    let v2_task = tokio::spawn(async move {
        let acceptor = TlsAcceptor::from(hz_tls_cfg);
        loop {
            tokio::select! {
                _ = &mut v2_stop_rx => break,
                accepted = hz_listener.accept() => {
                    let Ok((tcp, _)) = accepted else { break };
                    let acc = acceptor.clone();
                    let hits = unknown_hits_bg.clone();
                    let csha = hz_cert_sha_bg.clone();
                    tokio::spawn(async move {
                        let Ok(mut tls) = acc.accept(tcp).await else { return };
                        let mut pre = [0u8; 5];
                        if tls.read_exact(&mut pre).await.is_err() || &pre != PREAMBLE_V1 {
                            return;
                        }
                        let hello = ServerHello {
                            protocol: PROTOCOL_VERSION.into(),
                            node_id: "aliyun-hz-1".into(),
                            node_state: NodeState::Active,
                            cert_sha256: csha,
                            epoch: 1,
                            server_time_ms: now_ms(),
                            challenge: random_hex(16),
                        };
                        let _ = tls.write_all(&encode_json_frame(FRAME_SERVER_HELLO, &hello).unwrap()).await;
                        let _ = tls.flush().await;
                        let Ok(Some((ft, _))) = read_frame(&mut tls).await else { return };
                        if ft != FRAME_CLIENT_AUTH { return; }
                        let aok = AuthOk {
                            ok: true,
                            node_id: "aliyun-hz-1".into(),
                            node_state: NodeState::Active,
                            epoch: 1,
                            manifest: cat_relay_server::protocol::ClusterManifest {
                                epoch: 1,
                                updated_at_ms: now_ms(),
                                nodes: vec![],
                                entities: Default::default(),
                                tombstones: vec![],
                                signature_hmac: String::new(),
                            },
                            server_time_ms: now_ms(),
                            online_peers: Vec::new(),
                        };
                        let _ = tls.write_all(&encode_json_frame(FRAME_AUTH_OK, &aok).unwrap()).await;
                        let _ = tls.flush().await;
                        while let Ok(Some((aft, ap))) = read_frame(&mut tls).await {
                            if aft == FRAME_ADMIN_CONTROL {
                                let req: AdminControl = match serde_json::from_slice(&ap) {
                                    Ok(r) => r,
                                    Err(_) => break,
                                };
                                let resp = if req.action == "sync_manifest" {
                                    AdminResult {
                                        req_id: req.req_id,
                                        action: req.action,
                                        ok: true,
                                        error_code: None,
                                        error_message: None,
                                        data: Some(json!({ "synced": true })),
                                        result: None,
                                        manifest: None,
                                    }
                                } else {
                                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                    AdminResult {
                                        req_id: req.req_id,
                                        action: req.action.clone(),
                                        ok: false,
                                        error_code: Some("UNKNOWN_ACTION".into()),
                                        error_message: Some(format!("v2 peer does not support {}", req.action)),
                                        data: None,
                                        result: None,
                                        manifest: None,
                                    }
                                };
                                let _ = tls.write_all(&encode_json_frame(FRAME_ADMIN_RESULT, &resp).unwrap()).await;
                                let _ = tls.flush().await;
                            }
                        }
                    });
                }
            }
        }
    });

    // Register legacy Hangzhou v2 node into Shanghai's ClusterManifest
    let hz_desc = NodeDescriptor {
        node_id: "aliyun-hz-1".into(),
        endpoints: vec![EndpointDescriptor {
            host: hz_addr.ip().to_string(),
            port: hz_addr.port(),
            high_bandwidth: true,
            servername: None,
        }],
        cert_sha256: hz_cert_sha.clone(),
        state: NodeState::Active,
        priority: 100,
        remote_relay: None,
    };
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_sh = V2Client::connect(&node_sh).await;
    owner_sh.auth_owner_dual(&owner, "machine:dev").await;
    owner_sh
        .send_json(
            FRAME_ADMIN_CONTROL,
            &AdminControl {
                req_id: "add_hz_v2".into(),
                action: "add_node".into(),
                params: Some(json!({ "node": hz_desc })),
                payload: None,
                extra: Default::default(),
            },
        )
        .await;
    loop {
        let (ft, p) = owner_sh.recv_frame().await.unwrap();
        if ft == FRAME_ADMIN_RESULT {
            let ar: AdminResult = serde_json::from_slice(&p).unwrap();
            assert!(ar.ok, "add_node failed: {:?}", ar.error_message);
            break;
        }
    }

    // Initialize domain & register a pass on Shanghai v3 while Hangzhou is still legacy v2!
    let root = DomainRoot::new(0xC7);
    let topo = root.sign_topology(1, &[&node_sh], vec![], vec![], vec![]);
    let init_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_sh.node_id,
        "init_domain",
        &root.seed,
        None,
        json!({ "domain_topology": topo }),
    );
    let init_res = owner_sh.domain_ctl("init_domain", init_p).await;
    assert!(init_res.ok, "init_domain during mixed v3/v2 window must succeed: {:?}", init_res.error_message);

    let now_sec = (now_ms() / 1000) as u32;
    let pid = "77776666555544443333222211110000";
    let a1 = root.encode_a1_pass(&root.seed, None, pid, now_sec, now_sec + 3600, 1, 64, true, None, "Mixed", "Array", &[&node_sh]);
    let reg_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_sh.node_id,
        "register_access_pass",
        &root.seed,
        None,
        json!({ "access_pass_a1": a1 }),
    );
    assert!(owner_sh.domain_ctl("register_access_pass", reg_p).await.ok);

    // Wait for background push to hit v2 peer UNKNOWN_ACTION and enqueue pending_replication
    tokio::time::sleep(Duration::from_millis(350)).await;
    let pending_during_v2 = node_sh.state.domain.storage.list_pending_repl("aliyun-hz-1").unwrap();
    assert!(
        !pending_during_v2.is_empty(),
        "Shanghai v3 MUST queue pending_replication when Hangzhou v2 replies UNKNOWN_ACTION"
    );
    assert!(unknown_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1);

    // Upgrade Hangzhou from v2 -> real v3.0 on the EXACT same port & TLS cert!
    let _ = v2_stop_tx.send(());
    let _ = timeout(Duration::from_secs(3), v2_task).await;
    let hz_cfg = ServerConfig {
        listen: hz_addr,
        data_dir: hz_dir.0.clone(),
        node_id: "aliyun-hz-1".into(),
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
        tenant_default_quota_mb: 64,
        guest_pool_quota_mb: 128,
        v2_idle_timeout_ms: 180_000,
    };
    let hz_srv = RelayServer::bind(hz_cfg).await.unwrap();
    let hz_state = hz_srv.state();
    assert_eq!(hz_state.cert.cert_sha256, hz_cert_sha);
    let (hz_stop_tx, hz_stop_rx) = oneshot::channel();
    let hz_join = tokio::spawn(async move {
        hz_srv.run_until(async move { let _ = hz_stop_rx.await; }).await
    });

    // Run anti-entropy tick on Shanghai -> pending_replication drains cleanly to newly upgraded Hangzhou v3!
    node_sh.state.domain.run_domain_anti_entropy_tick().await;
    let pending_after_v3 = node_sh.state.domain.storage.list_pending_repl("aliyun-hz-1").unwrap();
    assert!(
        pending_after_v3.is_empty(),
        "pending_replication MUST drain after Hangzhou upgrades to v3.0; left={pending_after_v3:?}"
    );
    let hz_topo = hz_state.domain.storage.get_domain_topology().unwrap().expect("Hangzhou v3 must receive replicated DomainTopology");
    assert_eq!(hz_topo.domain_id, root.domain_id);
    assert!(
        hz_state.domain.storage.get_access_pass(&format!("ap_{pid}")).unwrap().is_some(),
        "Hangzhou v3 must receive replicated access pass"
    );

    let _ = hz_stop_tx.send(());
    let _ = timeout(Duration::from_secs(3), hz_join).await;
    node_sh.stop().await;
}

/// Test 8: Three-DB (relay.redb + social.redb + tenants.redb) full 64-connection guest pool cap,
/// 65th rejection with SOCIAL_CONN_LIMIT, concurrent PING/AEAD stability, and leak-free slot reclaim.
#[tokio::test]
async fn v3_three_db_64_concurrent_guests_cap_and_stability() {
    let node_a = TestNode::start("node-stress", false).await;
    let root = DomainRoot::new(0xD8);
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let owner = TestAccount::new(0x01, "owner01", "DevPC", "windows");
    let mut owner_conn = V2Client::connect(&node_a).await;
    owner_conn.auth_owner_dual(&owner, "machine:dev").await;
    let init_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "init_domain",
        &root.seed,
        None,
        json!({ "domain_topology": topo }),
    );
    assert!(owner_conn.domain_ctl("init_domain", init_p).await.ok);

    let now_sec = (now_ms() / 1000) as u32;
    let mut conns: Vec<V2Client> = Vec::with_capacity(64);
    let mut first_tenant: Option<TestAccount> = None;

    // 16 distinct tenants x 4 concurrent connections each = 64 active guest connections (SOCIAL_MAX_CONNS_TOTAL)
    for u in 0u8..16 {
        let acct = TestAccount::new(0x20 + u, &format!("sdev{u:02x}"), &format!("Guest{u}"), "android");
        let pid = format!("{:032x}", 0x1000u128 + u as u128);
        let a1 = root.encode_a1_pass(
            &root.seed,
            None,
            &pid,
            now_sec,
            now_sec + 3600,
            1,
            32,
            u == 0,
            Some(&acct.id.uid),
            &format!("U{u}"),
            "StressArray",
            &[&node_a],
        );
        let mut c0 = V2Client::connect(&node_a).await;
        let ok0 = c0
            .try_auth_tenant_v3(
                &node_a,
                &acct,
                &root.domain_id,
                Some(a1),
                &format!("ap_{pid}"),
                None,
                None,
                false,
                None,
                if u == 0 { vec!["P_owner".into()] } else { vec![] },
            )
            .await
            .unwrap();
        let grant = ok0.domain_context.unwrap().tenant_grant_cert.unwrap();
        conns.push(c0);

        for _ in 1..4 {
            let mut c = V2Client::connect(&node_a).await;
            let gid = grant.grant_id.clone();
            assert!(
                c.try_auth_tenant_v3(
                    &node_a,
                    &acct,
                    &root.domain_id,
                    None,
                    &gid,
                    Some(grant.clone()),
                    None,
                    false,
                    None,
                    if u == 0 { vec!["P_owner".into()] } else { vec![] },
                )
                .await
                .is_ok()
            );
            conns.push(c);
        }
        if u == 0 {
            first_tenant = Some(acct);
        }
    }
    assert_eq!(conns.len(), 64);

    // 65th guest connection MUST be rejected with SOCIAL_CONN_LIMIT
    let acct65 = TestAccount::new(0x90, "sdev65", "Guest65", "android");
    let pid65 = format!("{:032x}", 0x9999u128);
    let a1_65 = root.encode_a1_pass(
        &root.seed,
        None,
        &pid65,
        now_sec,
        now_sec + 3600,
        1,
        32,
        false,
        Some(&acct65.id.uid),
        "U65",
        "StressArray",
        &[&node_a],
    );
    let mut c65 = V2Client::connect(&node_a).await;
    let err65 = c65
        .try_auth_tenant_v3(&node_a, &acct65, &root.domain_id, Some(a1_65.clone()), &format!("ap_{pid65}"), None, None, false, None, vec![])
        .await
        .expect_err("65th guest connection MUST be rejected");
    assert_eq!(err65.code, "SOCIAL_CONN_LIMIT");

    // Verify liveness across active pool (PING + v3_tenant_aead delivery under 64-conn load)
    for idx in [0usize, 15, 31, 47, 63] {
        conns[idx].send_json(FRAME_PING, &PingFrame { seq: 100 + idx as u64, client_ts_ms: now_ms() }).await;
        loop {
            let (ft, p) = conns[idx].recv_frame().await.unwrap();
            if ft == FRAME_PONG {
                let pong: PongFrame = serde_json::from_slice(&p).unwrap();
                assert_eq!(pong.seq, 100 + idx as u64);
                assert!(pong.free_bytes <= 32 * 1024 * 1024);
                break;
            }
        }
    }
    let t0 = first_tenant.unwrap();
    let msg_id = format!("stress_msg_{}", random_hex(6));
    let cm = now_ms();
    let fp = format!("{}:{}", t0.id.uid, t0.device_id);
    let enc = encrypt_tenant_envelope_v3(
        &t0.master_seed,
        &t0.device_ed_seed,
        &root.domain_id,
        &t0.id.uid,
        "P_owner",
        &msg_id,
        &fp,
        "human_message",
        "none",
        cm,
        b"{\"ok\":64}",
        &[0x12u8; 16],
        &[0x34u8; 12],
    )
    .unwrap();
    conns[0]
        .send_json(
            FRAME_RELAY_ENVELOPE,
            &RelayEnvelope {
                req_id: "r_s1".into(),
                msg_id: msg_id.clone(),
                dedupe_key: format!("dk_{msg_id}"),
                from_peer: fp,
                from_machine: "android".into(),
                target_entity: "P_owner".into(),
                origin_kind: "human_message".into(),
                external_event_id: None,
                created_at_ms: cm,
                ttl_sec: 3600,
                compression: "none".into(),
                nonce_hex: enc.nonce_hex,
                ciphertext_b64: enc.ciphertext_b64,
                plain_sha256: enc.plain_sha256,
                node_id: None,
                node_seq: 0,
                drain_handoff: false,
                backfill: false,
                access_token: None,
                enc_scheme: Some("v3_tenant_aead".into()),
                key_epoch: None,
                key_id: None,
                msg_salt_hex: Some(enc.msg_salt_hex),
                from_uid: Some(t0.id.uid.clone()),
                sender_device_cert: Some(t0.device_cert.clone()),
                sender_sig_hex: Some(enc.sender_sig_hex),
                eph_x25519_pk: None,
            },
        )
        .await;
    loop {
        let (ft, p) = conns[0].recv_frame().await.unwrap();
        if ft == FRAME_ENVELOPE_ACK {
            let ack: EnvelopeAck = serde_json::from_slice(&p).unwrap();
            assert_eq!(ack.status, "CLOUD_STORED");
            break;
        }
    }

    // Close 1 connection -> slot reclaims cleanly and 65th guest succeeds!
    drop(conns.pop());
    tokio::time::sleep(Duration::from_millis(120)).await;
    let mut c65_retry = V2Client::connect(&node_a).await;
    assert!(
        c65_retry
            .try_auth_tenant_v3(&node_a, &acct65, &root.domain_id, Some(a1_65), &format!("ap_{pid65}"), None, None, false, None, vec![])
            .await
            .is_ok(),
        "slot must be deterministically reclaimed after disconnect"
    );

    drop(c65_retry);
    drop(conns);
    node_a.stop().await;
}

/// Test 9 (v3.0.1 regression):
/// 1) `owner_dual_v2` is exempt from guest 6/uid `UID_CONN_LIMIT` (multi-PC + Make-Before-Break + WAN flap),
///    and never eats into the owner's own non-owner `user_ed25519_v2` mobile device cap.
/// 2) Half-open silent v2/v3 connections (e.g. behind a `:443` SNI proxy) are deterministically reaped by
///    `v2_idle_timeout_ms`, freeing `social.conns` slots without waiting for 2h OS TCP keepalive.
/// 3) Active connections sending periodic `FRAME_PING` survive indefinitely beyond `v2_idle_timeout_ms`.
#[tokio::test]
async fn v3_owner_dual_exempt_from_6_limit_and_idle_timeout_reclaims_half_open() {
    let node_a = TestNode::start_with_idle_timeout("node-idle-reap", false, 1200).await;
    let root = DomainRoot::new(0xF9);
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let owner_seed = [0x91u8; 32];
    let owner_pc = TestAccount::from_seed(owner_seed, "ownerpc1", "DevPC", "windows");
    let owner_phone = TestAccount::from_seed(owner_seed, "ownerph1", "Phone", "android");

    // 1. Open 7 simultaneous owner_dual_v2 connections (exceeds guest SOCIAL_MAX_CONNS_PER_UID=6!)
    //    All 7 MUST succeed cleanly without UID_CONN_LIMIT.
    let mut owner_conns = Vec::new();
    for i in 0..7 {
        let mut c = V2Client::connect(&node_a).await;
        c.auth_owner_dual(&owner_pc, &format!("machine:dev-{i}")).await;
        owner_conns.push(c);
    }

    // Initialize domain and enroll owner_phone via recovery/owner_dual so we can also test user_ed25519_v2
    let init_p = sign_domain_ctl_params(
        &root.domain_id,
        &node_a.node_id,
        "init_domain",
        &root.seed,
        None,
        json!({ "domain_topology": topo }),
    );
    assert!(owner_conns[0].domain_ctl("init_domain", init_p).await.ok);
    {
        let mut reg_ph = V2Client::connect(&node_a).await;
        reg_ph.auth_owner_dual(&owner_phone, "phone:owner-reg").await;
        drop(reg_ph);
    }

    // Owner's non-owner user_ed25519_v2 connection MUST still succeed even while 7 owner_dual_v2 conns are open!
    let mut owner_mobile = V2Client::connect(&node_a).await;
    let ts_m = now_ms();
    let mobile_auth = ClientAuthV2 {
        protocol: PROTOCOL_VERSION_V2.to_string(),
        auth_mode: "user_ed25519_v2".to_string(),
        timestamp_ms: ts_m,
        device_cert: owner_phone.device_cert.clone(),
        device_sig_hex: owner_phone.sign_user_auth(&owner_mobile.hello.challenge, ts_m),
        admission_card_b64: None,
        account_cert: None,
        device_enroll_token: None,
        recovery_enroll: false,
        recovery_sig_hex: None,
        subscribed_entities: vec![],
        auto_subscribe_authorized: true,
        peer_id: String::new(),
        machine_id: String::new(),
        role: String::new(),
        cluster_hmac: None,
        known_epoch: 0,
        access_tokens: Default::default(),
        auth_sig_version: None,
        domain_id: None,
        access_pass_a1: None,
        tenant_grant_cert: None,
        operator_delegation_cert: None,
    };
    owner_mobile.send_json(FRAME_CLIENT_AUTH, &mobile_auth).await;
    let (mft, mpayload) = owner_mobile.recv_frame().await.unwrap();
    assert_eq!(
        mft,
        FRAME_AUTH_OK,
        "owner user_ed25519_v2 must not be crowded out by owner_dual_v2 conns: {}",
        String::from_utf8_lossy(&mpayload)
    );

    // 2. Active connection with periodic PING survives > 1600ms (> 1200ms idle timeout)
    for seq in 1..=5u64 {
        tokio::time::sleep(Duration::from_millis(320)).await;
        owner_mobile
            .send_json(
                FRAME_PING,
                &PingFrame {
                    seq,
                    client_ts_ms: now_ms(),
                },
            )
            .await;
        loop {
            let (ft, p) = owner_mobile
                .recv_frame()
                .await
                .expect("active pinging connection must stay alive past idle timeout");
            if ft == FRAME_PONG {
                let pong: PongFrame = serde_json::from_slice(&p).unwrap();
                assert_eq!(pong.seq, seq);
                break;
            }
        }
    }
    drop(owner_conns);

    // 3. Guest half-open silent connections fill 6/uid -> 7th gets UID_CONN_LIMIT -> after idle timeout
    //    (without client ever sending FIN!), server automatically reaps all 6 half-open sockets and 7th succeeds!
    let now_sec = (now_ms() / 1000) as u32;
    let guest_seed = [0x92u8; 32];
    let guest = TestAccount::from_seed(guest_seed, "guest01", "GuestPhone", "android");
    let pid = "92929292929292929292929292929292";
    let a1 = root.encode_a1_pass(
        &root.seed,
        None,
        pid,
        now_sec,
        now_sec + 3600,
        1,
        64,
        false,
        Some(&guest.id.uid),
        "IdleReapGuest",
        "S",
        &[&node_a],
    );

    let mut half_open_conns = Vec::new();
    let mut g0 = V2Client::connect(&node_a).await;
    let ok0 = g0
        .try_auth_tenant_v3(
            &node_a,
            &guest,
            &root.domain_id,
            Some(a1),
            &format!("ap_{pid}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .unwrap();
    let grant = ok0.domain_context.unwrap().tenant_grant_cert.unwrap();
    half_open_conns.push(g0);
    for _ in 1..6 {
        let mut gc = V2Client::connect(&node_a).await;
        gc.try_auth_tenant_v3(
            &node_a,
            &guest,
            &root.domain_id,
            None,
            &grant.grant_id,
            Some(grant.clone()),
            None,
            false,
            None,
            vec![],
        )
        .await
        .unwrap();
        half_open_conns.push(gc);
    }

    // Immediate 7th connection hits UID_CONN_LIMIT
    let mut g7_blocked = V2Client::connect(&node_a).await;
    let err7 = g7_blocked
        .try_auth_tenant_v3(
            &node_a,
            &guest,
            &root.domain_id,
            None,
            &grant.grant_id,
            Some(grant.clone()),
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect_err("7th guest conn must hit UID_CONN_LIMIT while 6 are open");
    assert_eq!(err7.code, "UID_CONN_LIMIT");

    // Keep all 6 half-open client sockets held open WITHOUT closing or sending PING, wait past 1200ms idle timeout
    tokio::time::sleep(Duration::from_millis(1500)).await;

    // Now server MUST have reaped all 6 silent half-open connections; 7th connects immediately!
    let mut g7_ok = V2Client::connect(&node_a).await;
    let grant_id_ok = grant.grant_id.clone();
    assert!(
        g7_ok
            .try_auth_tenant_v3(
                &node_a,
                &guest,
                &root.domain_id,
                None,
                &grant_id_ok,
                Some(grant),
                None,
                false,
                None,
                vec![],
            )
            .await
            .is_ok(),
        "7th guest conn MUST succeed after v2_idle_timeout_ms reaps silent half-open conns"
    );

    // Ensure half_open_conns stay in scope until after g7_ok succeeded (proving server reaped them, not client Drop)
    drop(half_open_conns);
    drop(g7_ok);
    drop(owner_mobile);
    node_a.stop().await;
}

#[tokio::test]
async fn v31_online_peers_presence_reconnect_guard_and_tenant_isolation() {
    use cat_relay_server::protocol::{PeerPresence, FRAME_PEER_PRESENCE};
    use cat_relay_server::social_protocol::{
        SubscriptionsUpdateAck, SubscriptionsUpdateReq, FRAME_SUBSCRIPTIONS_ACK,
        FRAME_SUBSCRIPTIONS_UPDATE,
    };

    let node_a = TestNode::start("node-v31-a", true).await;
    let root = DomainRoot::new(0x91);
    let owner = TestAccount::new(0x92, "owner_dev", "DevPC", "windows");
    let owner_train = TestAccount::new(0x92, "owner_train", "TrainPC", "windows");
    let owner_phone = TestAccount::new(0x92, "owner_phone", "RedMagic", "android");
    let alice_pc = TestAccount::new(0x93, "alice_pc", "AlicePC", "windows");
    let alice_phone = TestAccount::new(0x93, "alice_phone", "AlicePhone", "android");
    let bob_chat = TestAccount::new(0x94, "bob_phone", "BobPhone", "android");

    let send_owner_dual_custom = |client: &mut V2Client,
                                  acct: &TestAccount,
                                  peer_id: &str,
                                  machine_id: &str,
                                  role: &str,
                                  subs: Vec<String>| {
        let ts = now_ms();
        let cluster_payload = format!(
            "CAT-AUTH-V2-CLUSTER|{}|{peer_id}|{machine_id}|{role}|{ts}",
            client.hello.challenge
        );
        let cluster_hmac = hmac_sha256_hex(SECRET.as_bytes(), cluster_payload.as_bytes());
        ClientAuthV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "owner_dual_v2".to_string(),
            timestamp_ms: ts,
            device_cert: acct.device_cert.clone(),
            device_sig_hex: acct.sign_user_auth(&client.hello.challenge, ts),
            admission_card_b64: None,
            account_cert: None,
            device_enroll_token: None,
            recovery_enroll: false,
            recovery_sig_hex: None,
            subscribed_entities: subs,
            auto_subscribe_authorized: true,
            peer_id: peer_id.to_string(),
            machine_id: machine_id.to_string(),
            role: role.to_string(),
            cluster_hmac: Some(cluster_hmac),
            known_epoch: 0,
            access_tokens: Default::default(),
            auth_sig_version: None,
            domain_id: None,
            access_pass_a1: None,
            tenant_grant_cert: None,
            operator_delegation_cert: None,
        }
    };

    // 1. Owner Dev + Training connect with explicit RPC subscriptions; ServerHelloV2 advertises presence_online_peers_v1
    let mut c_dev = V2Client::connect(&node_a).await;
    assert!(
        c_dev.hello.capabilities.iter().any(|c| c == "presence_online_peers_v1"),
        "ServerHelloV2 must advertise presence_online_peers_v1"
    );
    let dev_auth = send_owner_dual_custom(
        &mut c_dev,
        &owner,
        "P_development_catlink_bridge",
        "development",
        "machine",
        vec![
            "P_owner".into(),
            "L_catlink_rpc".into(),
            "L_catlink_rpc:development".into(),
        ],
    );
    c_dev.send_json(FRAME_CLIENT_AUTH, &dev_auth).await;
    let (ft, p) = c_dev.recv_frame().await.unwrap();
    assert_eq!(ft, FRAME_AUTH_OK);
    let dev_ok: AuthOkV2 = serde_json::from_slice(&p).unwrap();
    assert!(dev_ok
        .online_peers
        .iter()
        .any(|x| x.peer_id == "P_development_catlink_bridge"
            && x.machine_id == "development"
            && x.rpc_entities == vec!["L_catlink_rpc", "L_catlink_rpc:development"]));

    // Initialize domain so tenant_ed25519_v3 works
    let topo = root.sign_topology(1, &[&node_a], vec![], vec![], vec![]);
    let init_res = c_dev
        .domain_ctl(
            "init_domain",
            sign_domain_ctl_params(
                &root.domain_id,
                &node_a.node_id,
                "init_domain",
                &root.seed,
                None,
                json!({ "domain_topology": topo }),
            ),
        )
        .await;
    assert!(init_res.ok, "init_domain failed: {:?}", init_res.error_message);

    let mut c_train = V2Client::connect(&node_a).await;
    let train_auth = send_owner_dual_custom(
        &mut c_train,
        &owner_train,
        "P_training_catlink_bridge",
        "training",
        "machine",
        vec!["P_owner".into(), "L_catlink_rpc:training".into()],
    );
    c_train.send_json(FRAME_CLIENT_AUTH, &train_auth).await;
    let (ft, p) = c_train.recv_frame().await.unwrap();
    assert_eq!(ft, FRAME_AUTH_OK);
    let train_ok: AuthOkV2 = serde_json::from_slice(&p).unwrap();
    assert!(train_ok.online_peers.iter().any(|x| x.machine_id == "development"));
    assert!(train_ok.online_peers.iter().any(|x| x.machine_id == "training"));

    // 2. Cold-start Owner Mobile receives BOTH Dev & Training immediately in 0x03 AUTH_OK.online_peers
    let mut c_phone = V2Client::connect(&node_a).await;
    let phone_auth = send_owner_dual_custom(
        &mut c_phone,
        &owner_phone,
        "P_mobile_owner",
        "redmagic",
        "owner_app",
        vec!["P_owner".into()],
    );
    c_phone.send_json(FRAME_CLIENT_AUTH, &phone_auth).await;
    let (ft, p) = c_phone.recv_frame().await.unwrap();
    assert_eq!(ft, FRAME_AUTH_OK);
    let phone_ok: AuthOkV2 = serde_json::from_slice(&p).unwrap();
    let dev_p = phone_ok
        .online_peers
        .iter()
        .find(|x| x.peer_id == "P_development_catlink_bridge")
        .expect("dev must be in cold-start online_peers");
    assert_eq!(dev_p.role, "machine");
    assert_eq!(dev_p.rpc_entities, vec!["L_catlink_rpc", "L_catlink_rpc:development"]);
    let train_p = phone_ok
        .online_peers
        .iter()
        .find(|x| x.peer_id == "P_training_catlink_bridge")
        .expect("training must be in cold-start online_peers");
    assert_eq!(train_p.rpc_entities, vec!["L_catlink_rpc:training"]);

    // 3. Reconnect-overlap guard on owner_dual_v2: 2nd socket with SAME peer_id closes -> NO false online:false!
    let mut c_train_dup = V2Client::connect(&node_a).await;
    let train_dup_auth = send_owner_dual_custom(
        &mut c_train_dup,
        &owner_train,
        "P_training_catlink_bridge",
        "training",
        "machine",
        vec!["P_owner".into(), "L_catlink_rpc:training".into()],
    );
    c_train_dup.send_json(FRAME_CLIENT_AUTH, &train_dup_auth).await;
    let (ft, _) = c_train_dup.recv_frame().await.unwrap();
    assert_eq!(ft, FRAME_AUTH_OK);
    // Drain any queued online presence frames on phone
    while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(80), c_phone.recv_frame()).await {}
    drop(c_train_dup);
    // Wait briefly and verify NO offline event arrives while c_train is still open
    while let Ok(Some((ft, payload))) =
        tokio::time::timeout(Duration::from_millis(200), c_phone.recv_frame()).await
    {
        if ft == FRAME_PEER_PRESENCE {
            let pp: PeerPresence = serde_json::from_slice(&payload).unwrap();
            assert!(
                !(pp.peer_id == "P_training_catlink_bridge" && !pp.online),
                "overlapping socket close must NEVER emit online:false"
            );
        }
    }

    // Closing the LAST training socket MUST emit online:false with role + rpc_entities
    drop(c_train);
    let mut saw_train_off = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some((ft, payload))) =
            tokio::time::timeout(Duration::from_millis(300), c_phone.recv_frame()).await
        {
            if ft == FRAME_PEER_PRESENCE {
                let pp: PeerPresence = serde_json::from_slice(&payload).unwrap();
                if pp.peer_id == "P_training_catlink_bridge" && !pp.online {
                    assert_eq!(pp.machine_id, "training");
                    assert_eq!(pp.role, "machine");
                    assert_eq!(
                        pp.rpc_entities.as_deref(),
                        Some(["L_catlink_rpc:training".to_string()].as_slice())
                    );
                    saw_train_off = true;
                    break;
                }
            }
        }
    }
    assert!(saw_train_off, "closing last training socket must broadcast 0x08 offline with role & rpc_entities");

    // 4. tenant_ed25519_v3 (full_tenant) isolation + unprefixed logical rpc_entities + machine_id/role + 0x52 live refresh
    let now_s = (now_ms() / 1000) as u32;
    let pass_full_id = "22223333444455556666777788889999";
    let a1_full = root.encode_a1_pass(
        &root.seed,
        None,
        pass_full_id,
        now_s - 5,
        now_s + 3600,
        2,
        64,
        true,
        None,
        "alice-full",
        "Stardust",
        &[&node_a],
    );
    let pass_chat_id = "33334444555566667777888899990000";
    let a1_chat = root.encode_a1_pass(
        &root.seed,
        None,
        pass_chat_id,
        now_s - 5,
        now_s + 3600,
        1,
        64,
        false,
        None,
        "bob-chat",
        "Stardust",
        &[&node_a],
    );

    let mut c_alice_pc = V2Client::connect(&node_a).await;
    let ts_a = now_ms();
    let alice_pc_auth = ClientAuthV2 {
        protocol: PROTOCOL_VERSION_V2.to_string(),
        auth_mode: "tenant_ed25519_v3".to_string(),
        timestamp_ms: ts_a,
        device_cert: alice_pc.device_cert.clone(),
        device_sig_hex: alice_pc.sign_tenant_auth_v3(
            &c_alice_pc.hello.challenge,
            &node_a,
            &root.domain_id,
            &format!("ap_{pass_full_id}"),
            None,
            ts_a,
        ),
        admission_card_b64: None,
        account_cert: None,
        device_enroll_token: None,
        recovery_enroll: false,
        recovery_sig_hex: None,
        subscribed_entities: vec![
            "P_owner".into(),
            "L_catlink_rpc".into(),
            "L_catlink_rpc:alice-workstation".into(),
        ],
        auto_subscribe_authorized: true,
        peer_id: String::new(),
        machine_id: "alice-workstation".into(),
        role: "machine".into(),
        cluster_hmac: None,
        known_epoch: 0,
        access_tokens: Default::default(),
        auth_sig_version: Some(3),
        domain_id: Some(root.domain_id.clone()),
        access_pass_a1: Some(a1_full),
        tenant_grant_cert: None,
        operator_delegation_cert: None,
    };
    c_alice_pc.send_json(FRAME_CLIENT_AUTH, &alice_pc_auth).await;
    let (ft, p) = c_alice_pc.recv_frame().await.unwrap();
    assert_eq!(ft, FRAME_AUTH_OK, "alice_pc auth failed: {}", String::from_utf8_lossy(&p));
    let alice_pc_ok: AuthOkV2 = serde_json::from_slice(&p).unwrap();
    let alice_grant = alice_pc_ok.domain_context.unwrap().tenant_grant_cert.unwrap();
    // Alice MUST NOT see owner machines!
    assert!(
        !alice_pc_ok.online_peers.iter().any(|x| x.machine_id == "development"),
        "tenant must NEVER see owner machines in online_peers"
    );

    // Alice's second device (mobile) joins via recovery_enroll + TenantGrantCert
    let mut c_alice_phone = V2Client::connect(&node_a).await;
    let alice_phone_ok = c_alice_phone
        .try_auth_tenant_v3(
            &node_a,
            &alice_phone,
            &root.domain_id,
            None,
            &alice_grant.grant_id,
            Some(alice_grant.clone()),
            None,
            true,
            None,
            vec!["P_owner".into()],
        )
        .await
        .expect("alice_phone auth failed");
    let expected_alice_pc_peer = format!("{}:{}", alice_pc.id.uid, alice_pc.device_id);
    let found_alice_pc = alice_phone_ok
        .online_peers
        .iter()
        .find(|x| x.peer_id == expected_alice_pc_peer)
        .expect("alice_phone must see alice_pc in cold-start online_peers");
    assert_eq!(found_alice_pc.machine_id, "alice-workstation");
    assert_eq!(found_alice_pc.role, "machine");
    assert_eq!(
        found_alice_pc.rpc_entities,
        vec!["L_catlink_rpc", "L_catlink_rpc:alice-workstation"]
    );
    assert!(
        found_alice_pc.rpc_entities.iter().all(|e| !e.starts_with("t:")),
        "tenant rpc_entities must be unprefixed logical names"
    );
    assert!(
        !alice_phone_ok.online_peers.iter().any(|x| x.machine_id == "development"),
        "alice_phone must never see owner machines"
    );

    // 0x52 SUBSCRIPTIONS_UPDATE removing L_catlink_rpc on alice_pc broadcasts refreshed 0x08 to alice_phone
    c_alice_pc
        .send_json(
            FRAME_SUBSCRIPTIONS_UPDATE,
            &SubscriptionsUpdateReq {
                req_id: "sub_upd_1".into(),
                add: vec![],
                remove: vec!["L_catlink_rpc".into()],
            },
        )
        .await;
    let sub_ack: SubscriptionsUpdateAck = loop {
        let (ft_ack, p_ack) = c_alice_pc.recv_frame().await.unwrap();
        if ft_ack == FRAME_SUBSCRIPTIONS_ACK {
            break serde_json::from_slice(&p_ack).unwrap();
        }
    };
    assert_eq!(sub_ack.req_id, "sub_upd_1");

    let mut saw_sub_refresh = false;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline2 {
        if let Ok(Some((ft, payload))) =
            tokio::time::timeout(Duration::from_millis(300), c_alice_phone.recv_frame()).await
        {
            if ft == FRAME_PEER_PRESENCE {
                let pp: PeerPresence = serde_json::from_slice(&payload).unwrap();
                if pp.peer_id == expected_alice_pc_peer
                    && pp.online
                    && pp.rpc_entities.as_deref()
                        == Some(["L_catlink_rpc:alice-workstation".to_string()].as_slice())
                {
                    assert_eq!(pp.machine_id, "alice-workstation");
                    assert_eq!(pp.role, "machine");
                    saw_sub_refresh = true;
                    break;
                }
            }
        }
    }
    assert!(saw_sub_refresh, "0x52 subscription change on tenant must push refreshed 0x08 rpc_entities");

    // 4b. Clearing ALL L_catlink_rpc* via 0x52 MUST explicitly emit rpc_entities: Some([]) (never omit key!)
    c_alice_pc
        .send_json(
            FRAME_SUBSCRIPTIONS_UPDATE,
            &SubscriptionsUpdateReq {
                req_id: "sub_clear_rpc".into(),
                add: vec![],
                remove: vec!["L_catlink_rpc:alice-workstation".into()],
            },
        )
        .await;
    let _ = loop {
        let (ft_ack, p_ack) = c_alice_pc.recv_frame().await.unwrap();
        if ft_ack == FRAME_SUBSCRIPTIONS_ACK {
            break serde_json::from_slice::<SubscriptionsUpdateAck>(&p_ack).unwrap();
        }
    };
    let mut saw_empty_rpc_explicit = false;
    let deadline_empty = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline_empty {
        if let Ok(Some((ft, payload))) =
            tokio::time::timeout(Duration::from_millis(300), c_alice_phone.recv_frame()).await
        {
            if ft == FRAME_PEER_PRESENCE {
                let raw_json: Value = serde_json::from_slice(&payload).unwrap();
                if raw_json.get("peer_id").and_then(|v| v.as_str()) == Some(expected_alice_pc_peer.as_str())
                    && raw_json.get("online").and_then(|v| v.as_bool()) == Some(true)
                {
                    // Key "rpc_entities" MUST be present as explicit empty array []!
                    assert_eq!(raw_json.get("rpc_entities"), Some(&json!([])));
                    saw_empty_rpc_explicit = true;
                    break;
                }
            }
        }
    }
    assert!(saw_empty_rpc_explicit, "clearing all RPC entities must explicitly serialize rpc_entities:[]");

    // 4c. 0x52 subscription cap (> 64 entities) MUST reject excess with SUBSCRIPTION_LIMIT_EXCEEDED
    let flood_ents: Vec<String> = (0..70).map(|i| format!("L_catlink_rpc:m{i:03}")).collect();
    c_alice_pc
        .send_json(
            FRAME_SUBSCRIPTIONS_UPDATE,
            &SubscriptionsUpdateReq {
                req_id: "sub_flood".into(),
                add: flood_ents,
                remove: vec![],
            },
        )
        .await;
    let flood_ack: SubscriptionsUpdateAck = loop {
        let (ft_ack, p_ack) = c_alice_pc.recv_frame().await.unwrap();
        if ft_ack == FRAME_SUBSCRIPTIONS_ACK {
            break serde_json::from_slice(&p_ack).unwrap();
        }
    };
    assert!(
        flood_ack.rejected.iter().any(|r| r.code == "SUBSCRIPTION_LIMIT_EXCEEDED"),
        "excess tenant subscriptions must be rejected with SUBSCRIPTION_LIMIT_EXCEEDED"
    );

    // 4d. Tenant reconnect-overlap guard: 2nd socket of alice_pc closes -> NO false online:false to alice_phone!
    let mut c_alice_pc_dup = V2Client::connect(&node_a).await;
    let _ = c_alice_pc_dup
        .try_auth_tenant_v3(
            &node_a,
            &alice_pc,
            &root.domain_id,
            None,
            &alice_grant.grant_id,
            Some(alice_grant.clone()),
            None,
            false,
            None,
            vec!["P_owner".into(), "L_catlink_rpc:alice-workstation".into()],
        )
        .await
        .expect("alice_pc dup auth failed");
    while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(80), c_alice_phone.recv_frame()).await {}
    drop(c_alice_pc_dup);
    while let Ok(Some((ft, payload))) =
        tokio::time::timeout(Duration::from_millis(200), c_alice_phone.recv_frame()).await
    {
        if ft == FRAME_PEER_PRESENCE {
            let pp: PeerPresence = serde_json::from_slice(&payload).unwrap();
            assert!(
                !(pp.peer_id == expected_alice_pc_peer && !pp.online),
                "tenant overlapping socket close must NEVER emit false online:false"
            );
        }
    }

    // 4e. Second full_tenant (Carol) MUST NOT see Alice or Owner in online_peers!
    let carol = TestAccount::new(0x95, "carol_pc", "CarolPC", "windows");
    let pass_carol_id = "44445555666677778888999900001111";
    let a1_carol = root.encode_a1_pass(
        &root.seed,
        None,
        pass_carol_id,
        now_s - 5,
        now_s + 3600,
        1,
        64,
        true,
        None,
        "carol-full",
        "Stardust",
        &[&node_a],
    );
    let mut c_carol = V2Client::connect(&node_a).await;
    let carol_ok = c_carol
        .try_auth_tenant_v3(
            &node_a,
            &carol,
            &root.domain_id,
            Some(a1_carol),
            &format!("ap_{pass_carol_id}"),
            None,
            None,
            false,
            None,
            vec!["P_owner".into(), "L_catlink_rpc:carol-pc".into()],
        )
        .await
        .expect("carol full_tenant auth failed");
    assert!(
        carol_ok.online_peers.iter().all(|p| p.peer_id.starts_with(&format!("{}:", carol.id.uid))),
        "Carol full_tenant must ONLY see her own UID peers, never Alice or Owner: {:?}",
        carol_ok.online_peers
    );
    drop(c_carol);

    // 4f. Malicious DeviceCert with control chars in platform MUST fail verify_device_cert
    let bad_acct = TestAccount::new(0x96, "bad_dev", "Bad", "win\r\nInject");
    assert!(
        !cat_relay_server::social_crypto::verify_device_cert(&bad_acct.device_cert),
        "DeviceCert with control characters in platform must be rejected"
    );

    // 5. chat_only tenant (Bob) MUST receive EMPTY online_peers (zero exposure of owner or Alice!)
    let mut c_bob = V2Client::connect(&node_a).await;
    let bob_ok = c_bob
        .try_auth_tenant_v3(
            &node_a,
            &bob_chat,
            &root.domain_id,
            Some(a1_chat),
            &format!("ap_{pass_chat_id}"),
            None,
            None,
            false,
            None,
            vec![],
        )
        .await
        .expect("bob chat_only auth failed");
    assert!(
        bob_ok.online_peers.is_empty(),
        "chat_only tenant MUST NOT receive online_peers"
    );

    // 6. Legacy user_ed25519_v2 (external friend / non-owner-dual) MUST also receive EMPTY online_peers
    // and MUST NEVER receive owner/tenant machine_id or L_catlink_rpc* in live 0x08 frames!
    let mut c_bob_v2 = V2Client::connect(&node_a).await;
    let ts_b = now_ms();
    let bob_v2_auth = ClientAuthV2 {
        protocol: PROTOCOL_VERSION_V2.to_string(),
        auth_mode: "user_ed25519_v2".to_string(),
        timestamp_ms: ts_b,
        device_cert: bob_chat.device_cert.clone(),
        device_sig_hex: bob_chat.sign_user_auth(&c_bob_v2.hello.challenge, ts_b),
        admission_card_b64: None,
        account_cert: None,
        device_enroll_token: None,
        recovery_enroll: false,
        recovery_sig_hex: None,
        subscribed_entities: vec![],
        auto_subscribe_authorized: true,
        peer_id: String::new(),
        machine_id: String::new(),
        role: String::new(),
        cluster_hmac: None,
        known_epoch: 0,
        access_tokens: Default::default(),
        auth_sig_version: None,
        domain_id: None,
        access_pass_a1: None,
        tenant_grant_cert: None,
        operator_delegation_cert: None,
    };
    c_bob_v2.send_json(FRAME_CLIENT_AUTH, &bob_v2_auth).await;
    let (ft_b2, p_b2) = c_bob_v2.recv_frame().await.unwrap();
    assert_eq!(ft_b2, FRAME_AUTH_OK, "bob user_ed25519_v2 auth failed: {}", String::from_utf8_lossy(&p_b2));
    let bob_v2_ok: AuthOkV2 = serde_json::from_slice(&p_b2).unwrap();
    assert!(
        bob_v2_ok.online_peers.is_empty(),
        "user_ed25519_v2 external friend MUST NEVER receive online_peers"
    );

    // Trigger live Alice 0x52 RPC subscription update + Owner PC disconnect while Bob (chat_only + user_ed25519_v2) is connected
    c_alice_pc
        .send_json(
            FRAME_SUBSCRIPTIONS_UPDATE,
            &SubscriptionsUpdateReq {
                req_id: "sub_bob_iso".into(),
                add: vec!["L_catlink_rpc:alice-secret-host".into()],
                remove: vec![],
            },
        )
        .await;
    drop(c_dev);
    for (label, client) in [("bob_chat", &mut c_bob), ("bob_v2", &mut c_bob_v2)] {
        while let Ok(Some((ft, payload))) =
            tokio::time::timeout(Duration::from_millis(160), client.recv_frame()).await
        {
            if ft == FRAME_PEER_PRESENCE {
                let raw_txt = String::from_utf8_lossy(&payload);
                assert!(
                    !raw_txt.contains("L_catlink_rpc")
                        && !raw_txt.contains("P_development_catlink_bridge")
                        && !raw_txt.contains("alice-workstation")
                        && !raw_txt.contains("alice-secret-host"),
                    "{label} MUST NOT receive any owner/tenant RPC presence leak: {raw_txt}"
                );
            }
        }
    }

    drop(c_bob_v2);
    drop(c_bob);
    drop(c_alice_phone);
    drop(c_alice_pc);
    drop(c_phone);
    node_a.stop().await;
}
