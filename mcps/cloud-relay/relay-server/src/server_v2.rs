use std::collections::BTreeSet;
use std::io::SeekFrom;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_rustls::server::TlsStream;

use crate::domain_crypto::parse_jcs_lite_strict;
use crate::domain_protocol::{
    is_valid_tenant_private_entity, DomainContextSummary, DomainControlReq, TenantBundleMeta,
    FRAME_DOMAIN_CONTROL, FRAME_DOMAIN_RESULT,
};
use crate::domain_service::{TenantConnHandle, MAX_TENANT_SUBSCRIPTIONS};
use crate::protocol::{
    decode_hybrid_payload, encode_hybrid_frame, encode_json_frame, now_ms,
    read_frame_with_limit, AdminControl, AdminResult, BundleChunkHeader, BundleComplete,
    BundleDownloadReq, BundleDownloadResHeader, BundleReleaseAck, BundleUploadInit, EnvelopeAck,
    ErrorFrame, PingFrame, PongFrame, RangeSyncReq, RelayEnvelope, StateTrackUpdate,
    BUNDLE_CHUNK_BYTES, FRAME_ADMIN_CONTROL, FRAME_ADMIN_RESULT, FRAME_AUTH_OK, FRAME_BUNDLE_CHUNK,
    FRAME_BUNDLE_COMPLETE, FRAME_BUNDLE_DOWNLOAD_REQ, FRAME_BUNDLE_DOWNLOAD_RES,
    FRAME_BUNDLE_RELEASE_ACK, FRAME_BUNDLE_UPLOAD_INIT, FRAME_CLIENT_AUTH, FRAME_ENVELOPE_ACK,
    FRAME_ERROR_FRAME, FRAME_PING, FRAME_PONG, FRAME_RANGE_SYNC_REQ, FRAME_RANGE_SYNC_RES,
    FRAME_RELAY_ENVELOPE, FRAME_SERVER_HELLO, FRAME_STATE_TRACK_UPDATE, MAX_FRAME_PAYLOAD_BYTES,
};
use crate::server::{
    dispatch_owner_frame_from_dual, send_v1_shutdown_error, ServerState, SessionContext,
};
use crate::social_crypto::{random_or_verify_device_cert_match, verify_device_cert};
use crate::social_protocol::{
    is_social_entity, normalize_user_mailbox, AuthOkV2, ClientAuthV2, ServerHelloV2,
    SocialBundleMeta, SocialContextSummary, SocialControlReq, SubscriptionsUpdateReq,
    FRAME_SOCIAL_CONTROL, FRAME_SOCIAL_RESULT, FRAME_SUBSCRIPTIONS_ACK,
    FRAME_SUBSCRIPTIONS_UPDATE, PRE_AUTH_MAX_FRAME_BYTES, PROTOCOL_VERSION_V2,
    SOCIAL_DEFAULT_BUNDLE_TTL_SEC, SOCIAL_MAX_CHUNK_FRAME_BYTES, SOCIAL_MAX_ENVELOPE_BYTES,
    SOCIAL_MAX_FRAME_BYTES,
};
use crate::social_service::{SendBoundedOutcome, SocialService};
use crate::social_storage::{SocialBundleReleaseOutcome, SocialStoreEnvelopeOutcome};
use crate::tenant_storage::{TenantBundleReleaseOutcome, TenantStoreEnvelopeOutcome};

const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const WRITER_FRAME_TIMEOUT: Duration = Duration::from_secs(15);

struct ActiveDlGuard(Arc<std::sync::atomic::AtomicBool>);
impl Drop for ActiveDlGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn sanitize_presence_label(raw: &str, max_len: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > max_len
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn infer_machine_id_from_rpc_entities<'a, I>(entities: I) -> Option<String>
where
    I: IntoIterator<Item = &'a String>,
{
    for ent in entities {
        if let Some(rest) = ent.strip_prefix("L_catlink_rpc:") {
            if let Some(m) = sanitize_presence_label(rest, 64) {
                return Some(m);
            }
        }
    }
    None
}

struct V2Session {
    social_conn_id: u64,
    uid: String,
    device_id: String,
    device_ed25519_pk: String,
    social_peer_id: String,
    social_platform: String,
    is_owner_dual: bool,
    is_tenant_v3: bool,
    owner_ctx: Option<SessionContext>,
    tx: mpsc::Sender<Vec<u8>>,
    queued_bytes: Arc<AtomicUsize>,
    social: Arc<SocialService>,
    range_sync_sem: Arc<tokio::sync::Semaphore>,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
}

impl V2Session {
    async fn send_raw(&self, frame: Vec<u8>) -> bool {
        if self.cancelled.load(Ordering::Acquire) {
            return false;
        }
        let len = frame.len();
        if !self.is_owner_dual {
            let mut reserved = self.social.try_reserve_social_outbound(&self.queued_bytes, len);
            if reserved == SendBoundedOutcome::GlobalPoolFull {
                // Brief grace if another connection caused transient global pool pressure
                for _ in 0..20 {
                    if self.tx.is_closed() {
                        return false;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    reserved = self.social.try_reserve_social_outbound(&self.queued_bytes, len);
                    if reserved != SendBoundedOutcome::GlobalPoolFull {
                        break;
                    }
                }
            }
            match reserved {
                SendBoundedOutcome::Sent => {}
                SendBoundedOutcome::ConnOverLimit => {
                    self.social.kick_conn_id(self.social_conn_id).await;
                    return false;
                }
                SendBoundedOutcome::GlobalPoolFull | SendBoundedOutcome::ChannelClosed => {
                    return false;
                }
            }
            match timeout(Duration::from_secs(2), self.tx.send(frame)).await {
                Ok(Ok(())) => true,
                _ => {
                    self.social.release_social_outbound(&self.queued_bytes, len);
                    self.social.kick_conn_id(self.social_conn_id).await;
                    false
                }
            }
        } else {
            self.queued_bytes.fetch_add(len, Ordering::AcqRel);
            if self.tx.send(frame).await.is_err() {
                let _ = self
                    .queued_bytes
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                        Some(v.saturating_sub(len))
                    });
                return false;
            }
            true
        }
    }

    async fn send_json<T: serde::Serialize>(&self, frame_type: u8, val: &T) -> bool {
        if let Ok(frame) = encode_json_frame(frame_type, val) {
            self.send_raw(frame).await
        } else {
            false
        }
    }

    async fn send_error(&self, req_id: Option<String>, code: &str, msg: impl Into<String>) {
        let _ = self
            .send_json(
                FRAME_ERROR_FRAME,
                &ErrorFrame {
                    req_id,
                    code: code.to_string(),
                    message: msg.into(),
                },
            )
            .await;
    }
}

pub async fn handle_v2_session(
    state: Arc<ServerState>,
    mut stream: TlsStream<TcpStream>,
    global_pre_auth_permit: tokio::sync::OwnedSemaphorePermit,
) {
    let Ok(social_pre_auth_permit) = state.social.pre_auth_sem.clone().try_acquire_owned() else {
        let _ = timeout(SHUTDOWN_TIMEOUT, stream.shutdown()).await;
        return;
    };

    let challenge = crate::crypto::random_hex(16);
    let manifest = state.cluster.current_manifest().await;
    let node_state = manifest.node_state(state.cluster.node_id());
    let limits = state.social.limits();

    let domain_initialized = state.domain.is_domain_initialized();
    let (domain_id_opt, domain_root_pk_opt, domain_epoch_opt) = if domain_initialized {
        state.domain.current_domain_hello_fields()
    } else {
        (None, None, None)
    };
    let mut caps = vec![
        "social_v2".to_string(),
        "owner_dual_v2".to_string(),
        "rooms_v2_reserved".to_string(),
        "quota_ledger_v2".to_string(),
        "sub_hot_update".to_string(),
        "presence_online_peers_v1".to_string(),
    ];
    if domain_initialized {
        caps.push("logical_array_v3".to_string());
    } else {
        caps.push("domain_init_ready_v3".to_string());
    }

    let hello = ServerHelloV2 {
        protocol: PROTOCOL_VERSION_V2.to_string(),
        node_id: state.cluster.node_id().to_string(),
        node_state,
        cert_sha256: state.cert.cert_sha256.clone(),
        topology_ed25519_pk: state.social.topology_ed25519_pk_hex(),
        epoch: manifest.epoch,
        server_time_ms: now_ms(),
        challenge: challenge.clone(),
        capabilities: caps,
        limits: limits.clone(),
        node_ed25519_pk: Some(state.domain.node_ed25519_pk_hex().to_string()),
        domain_id: domain_id_opt,
        domain_root_pk: domain_root_pk_opt,
        domain_epoch: domain_epoch_opt,
    };
    let Ok(hello_frame) = encode_json_frame(FRAME_SERVER_HELLO, &hello) else {
        let _ = timeout(SHUTDOWN_TIMEOUT, stream.shutdown()).await;
        return;
    };
    let hello_ok = timeout(AUTH_TIMEOUT, async {
        stream.write_all(&hello_frame).await?;
        stream.flush().await
    })
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false);
    if !hello_ok {
        let _ = timeout(SHUTDOWN_TIMEOUT, stream.shutdown()).await;
        return;
    }

    // Strict 16 KiB pre-auth frame cap (prevents pre-auth 16 MiB OOM amplification)
    let (auth, raw_auth_val): (ClientAuthV2, serde_json::Value) =
        match timeout(AUTH_TIMEOUT, read_frame_with_limit(&mut stream, PRE_AUTH_MAX_FRAME_BYTES)).await {
            Ok(Ok(Some((FRAME_CLIENT_AUTH, payload)))) => {
                let raw_val: serde_json::Value = match serde_json::from_slice(&payload) {
                    Ok(v) => v,
                    Err(_) => {
                        send_v1_shutdown_error(&mut stream, "BAD_FRAME", "invalid CLIENT_AUTH v2").await;
                        return;
                    }
                };
                if raw_val.get("auth_mode").and_then(|v| v.as_str()) == Some("tenant_ed25519_v3") {
                    let Ok(s) = std::str::from_utf8(&payload) else {
                        send_v1_shutdown_error(&mut stream, "BAD_FRAME", "non-UTF8 CLIENT_AUTH v3").await;
                        return;
                    };
                    if let Err(e) = parse_jcs_lite_strict(s) {
                        send_v1_shutdown_error(&mut stream, "BAD_FRAME", &format!("non-strict CLIENT_AUTH v3: {e}")).await;
                        return;
                    }
                }
                match serde_json::from_value(raw_val.clone()) {
                    Ok(a) => (a, raw_val),
                    Err(_) => {
                        send_v1_shutdown_error(&mut stream, "BAD_FRAME", "invalid CLIENT_AUTH v2").await;
                        return;
                    }
                }
            }
            _ => {
                let _ = timeout(SHUTDOWN_TIMEOUT, stream.shutdown()).await;
                return;
            }
        };

    let (
        authed_is_owner_dual,
        authed_is_tenant_v3,
        authed_uid,
        authed_device_id,
        authed_device_pk,
        authed_owner_peer_id,
        authed_owner_machine_id,
        authed_owner_role,
        authed_social_peer_id,
        authed_social_platform,
        authed_account_cert,
        authed_authorized_entities,
        authed_authorized_rooms,
        authed_user_record,
        authed_quota_usage,
        authed_domain_ctx,
        authed_tenant_scope,
        authed_tenant_allow_remote,
        authed_admin_role,
        authed_admin_perms,
    ) = if auth.auth_mode == "tenant_ed25519_v3" {
        let raw_grant_val = raw_auth_val.get("tenant_grant_cert");
        match state.domain.authenticate_tenant_v3(&challenge, &auth, raw_grant_val).await {
            Ok(ok) => {
                let dctx = Some(DomainContextSummary {
                    domain_topology: ok.domain_topology_raw,
                    tenant_grant_cert: Some(ok.grant_cert),
                    admin_role: ok.admin_role.clone(),
                    admin_permissions: ok.admin_permissions.clone(),
                    quota_usage: ok.quota_usage.clone(),
                });
                let q_rec = state
                    .social
                    .storage
                    .get_quota_usage(&ok.uid)
                    .unwrap_or_default();
                (
                    false,
                    true,
                    ok.uid,
                    ok.device_id,
                    ok.device_ed25519_pk,
                    String::new(),
                    String::new(),
                    String::new(),
                    ok.social_peer_id,
                    ok.social_platform,
                    ok.account_cert,
                    ok.authorized_entities,
                    ok.authorized_rooms,
                    ok.user_record,
                    q_rec,
                    dctx,
                    ok.tenant_record.scope,
                    ok.tenant_record.allow_remote_relay,
                    ok.admin_role,
                    ok.admin_permissions,
                )
            }
            Err((code, msg)) => {
                eprintln!(
                    "[cat-relay-server] v2_auth_rejected node={} auth_mode=tenant_ed25519_v3 uid={} device_id={} code={} msg={}",
                    state.cluster.node_id(),
                    auth.device_cert.uid,
                    auth.device_cert.device_id,
                    code,
                    msg
                );
                send_v1_shutdown_error(&mut stream, &code, &msg).await;
                return;
            }
        }
    } else {
        match state.social.authenticate_v2(&challenge, &auth).await {
            Ok(ok) => {
                if !ok.is_owner_dual {
                    if let Err((code, msg)) = state.domain.check_user_allowed_in_domain(&ok.uid) {
                        eprintln!(
                            "[cat-relay-server] v2_auth_rejected node={} auth_mode={} uid={} device_id={} code={} msg={}",
                            state.cluster.node_id(),
                            auth.auth_mode,
                            ok.uid,
                            ok.device_id,
                            code,
                            msg
                        );
                        send_v1_shutdown_error(&mut stream, &code, &msg).await;
                        return;
                    }
                }
                let dctx = state.domain.build_domain_context_for_owner_or_guest(
                    &ok.uid,
                    ok.is_owner_dual,
                    &auth.device_cert.device_ed25519_pk,
                    auth.operator_delegation_cert.as_ref(),
                );
                let (arole, aperms) = dctx
                    .as_ref()
                    .map(|c| (c.admin_role.clone(), c.admin_permissions.clone()))
                    .unwrap_or_else(|| ("none".to_string(), Vec::new()));
                (
                    ok.is_owner_dual,
                    false,
                    ok.uid,
                    ok.device_id,
                    auth.device_cert.device_ed25519_pk.clone(),
                    ok.owner_peer_id,
                    ok.owner_machine_id,
                    ok.owner_role,
                    ok.social_peer_id,
                    ok.social_platform,
                    ok.account_cert,
                    ok.authorized_entities,
                    ok.authorized_rooms,
                    ok.user_record,
                    ok.quota_usage,
                    dctx,
                    "chat_only".to_string(),
                    false,
                    arole,
                    aperms,
                )
            }
            Err((code, msg)) => {
                eprintln!(
                    "[cat-relay-server] v2_auth_rejected node={} auth_mode={} uid={} device_id={} code={} msg={}",
                    state.cluster.node_id(),
                    auth.auth_mode,
                    auth.device_cert.uid,
                    auth.device_cert.device_id,
                    code,
                    msg
                );
                send_v1_shutdown_error(&mut stream, &code, &msg).await;
                return;
            }
        }
    };
    drop(social_pre_auth_permit);
    drop(global_pre_auth_permit);

    // Build initial social & tenant private subscriptions
    let mut social_subs: BTreeSet<String> = BTreeSet::new();
    let mut tenant_subs: BTreeSet<String> = BTreeSet::new();
    social_subs.insert(normalize_user_mailbox(&authed_uid));
    if auth.auto_subscribe_authorized || !authed_is_owner_dual {
        for ent in &authed_authorized_entities {
            social_subs.insert(ent.clone());
        }
    }
    for ent in &auth.subscribed_entities {
        if is_social_entity(ent) {
            if state
                .social
                .can_read_social_entity(&authed_uid, ent)
                .unwrap_or(false)
            {
                social_subs.insert(ent.clone());
            }
        } else if authed_is_tenant_v3
            && authed_tenant_scope == "full_tenant"
            && is_valid_tenant_private_entity(ent)
            && tenant_subs.len() < MAX_TENANT_SUBSCRIPTIONS
        {
            tenant_subs.insert(ent.clone());
        }
    }
    if authed_is_tenant_v3 && authed_tenant_scope == "full_tenant" && tenant_subs.is_empty() {
        tenant_subs.insert("P_owner".to_string());
    }

    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let (kick_tx, mut kick_rx) = oneshot::channel::<()>();

    let owner_subs: Vec<String> = if authed_is_owner_dual {
        // OwnerDual: single TLS connection serves BOTH owner cluster & social namespace
        let subs: Vec<String> = auth
            .subscribed_entities
            .iter()
            .filter(|e| !is_social_entity(e))
            .cloned()
            .collect();
        for ent in &subs {
            if authed_owner_role != "cloud_peer" {
                let tok = auth.access_tokens.get(ent).map(|s| s.as_str());
                if !state.cluster.check_entity_pin(ent, tok).await {
                    send_v1_shutdown_error(&mut stream, "ACCESS_PIN_REQUIRED", "owner entity pin required").await;
                    return;
                }
            }
        }
        subs
    } else {
        Vec::new()
    };

    // Allocate channel and register social connection FIRST so failed social registration NEVER
    // exposes a transient ghost peer in cluster.peers or domain.conns.
    let (tx, mut out_rx) = mpsc::channel::<Vec<u8>>(if authed_is_owner_dual { 512 } else { 128 });
    let social_conn_id = match state
        .social
        .register_social_conn(
            authed_uid.clone(),
            authed_device_id.clone(),
            authed_social_peer_id.clone(),
            authed_is_owner_dual,
            social_subs.clone(),
            tx.clone(),
            Arc::clone(&queued_bytes),
            Some(kick_tx),
        )
        .await
    {
        Ok(id) => id,
        Err((code, msg)) => {
            eprintln!(
                "[cat-relay-server] v2_register_rejected node={} auth_mode={} uid={} device_id={} code={} msg={}",
                state.cluster.node_id(),
                auth.auth_mode,
                authed_uid,
                authed_device_id,
                code,
                msg
            );
            send_v1_shutdown_error(&mut stream, &code, &msg).await;
            return;
        }
    };

    let (session_admin_delegation_id, session_admin_delegation_exp_sec) =
        if !authed_is_owner_dual && authed_admin_role != "none" {
            (
                auth.operator_delegation_cert
                    .as_ref()
                    .map(|c| c.delegation_id.clone()),
                auth.operator_delegation_cert.as_ref().map(|c| c.exp_sec),
            )
        } else {
            (None, None)
        };

    let safe_social_platform =
        sanitize_presence_label(&authed_social_platform, 32).unwrap_or_else(|| "unknown".to_string());
    let authed_tenant_machine_id = if authed_is_tenant_v3 {
        sanitize_presence_label(&auth.machine_id, 64)
            .or_else(|| infer_machine_id_from_rpc_entities(&tenant_subs))
            .unwrap_or_else(|| safe_social_platform.clone())
    } else if authed_is_owner_dual && !authed_owner_machine_id.is_empty() {
        authed_owner_machine_id.clone()
    } else {
        safe_social_platform.clone()
    };
    let authed_tenant_role = if authed_is_tenant_v3 {
        sanitize_presence_label(&auth.role, 32)
            .filter(|r| r != "cloud_peer")
            .unwrap_or_else(|| "tenant_device".to_string())
    } else if authed_is_owner_dual && !authed_owner_role.is_empty() {
        authed_owner_role.clone()
    } else {
        "user_device".to_string()
    };

    // Prepare 0x03 AUTH_OK v2 template BEFORE acquiring cluster/domain write lock so AUTH_OK is
    // atomically enqueued ahead of any subsequent 0x08 PEER_PRESENCE frame in linearizable order.
    let latest_manifest = state.cluster.current_manifest().await;
    let latest_state = latest_manifest.node_state(state.cluster.node_id());
    let (manifest_opt, pub_topo_opt) = if authed_is_owner_dual {
        (Some(latest_manifest.clone()), Some(state.social.build_public_topology(&latest_manifest)))
    } else {
        (None, Some(state.social.build_public_topology(&latest_manifest)))
    };
    let node_id_for_auth = state.cluster.node_id().to_string();
    let auth_mode_for_auth = auth.auth_mode.clone();
    let uid_for_auth = authed_uid.clone();
    let device_id_for_auth = authed_device_id.clone();
    let auth_ok_builder = move |online_peers: Vec<crate::protocol::OnlinePeerSummary>| {
        encode_json_frame(
            FRAME_AUTH_OK,
            &AuthOkV2 {
                ok: true,
                protocol: PROTOCOL_VERSION_V2.to_string(),
                auth_mode: auth_mode_for_auth,
                node_id: node_id_for_auth,
                node_state: latest_state,
                epoch: latest_manifest.epoch,
                server_time_ms: now_ms(),
                manifest: manifest_opt,
                public_topology: pub_topo_opt,
                social_context: SocialContextSummary {
                    uid: uid_for_auth,
                    device_id: device_id_for_auth,
                    role: authed_user_record.role,
                    account_cert: authed_account_cert,
                    authorized_entities: authed_authorized_entities,
                    authorized_rooms: authed_authorized_rooms,
                    quota_policy: authed_user_record.quota_policy,
                    quota_usage: authed_quota_usage,
                },
                limits,
                domain_context: authed_domain_ctx,
                online_peers,
            },
        )
    };

    let tenant_handle = TenantConnHandle {
        conn_id: social_conn_id,
        uid: authed_uid.clone(),
        device_id: authed_device_id.clone(),
        peer_id: authed_social_peer_id.clone(),
        machine_id: authed_tenant_machine_id.clone(),
        role: authed_tenant_role.clone(),
        is_owner_dual: authed_is_owner_dual,
        is_tenant_v3: authed_is_tenant_v3,
        scope: authed_tenant_scope,
        allow_remote_relay: authed_tenant_allow_remote,
        subscribed_tenant_entities: tenant_subs,
        tx: tx.clone(),
        queued_bytes: Arc::clone(&queued_bytes),
        admin_role: authed_admin_role,
        admin_permissions: authed_admin_perms,
        admin_delegation_id: session_admin_delegation_id,
        admin_delegation_exp_sec: session_admin_delegation_exp_sec,
        device_ed25519_pk: authed_device_pk.clone(),
    };

    let owner_ctx = if authed_is_owner_dual {
        match state
            .cluster
            .register_peer_with_auth_ok(
                authed_owner_peer_id.clone(),
                authed_owner_machine_id.clone(),
                authed_owner_role.clone(),
                owner_subs,
                Some((tx.clone(), Arc::clone(&queued_bytes))),
                auth_ok_builder,
            )
            .await
        {
            Ok((owner_conn_id, _, _)) => {
                state.domain.register_tenant_conn(tenant_handle).await;
                Some(SessionContext {
                    conn_id: owner_conn_id,
                    peer_id: authed_owner_peer_id.clone(),
                    machine_id: authed_owner_machine_id.clone(),
                    role: authed_owner_role.clone(),
                    access_tokens: auth.access_tokens.clone(),
                    tx: tx.clone(),
                    range_sync_sem: Arc::new(tokio::sync::Semaphore::new(2)),
                    queued_bytes: Some(Arc::clone(&queued_bytes)),
                    cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                })
            }
            Err(e) => {
                state.social.unregister_social_conn(social_conn_id).await;
                send_v1_shutdown_error(&mut stream, "AUTH_ENQUEUE_FAILED", &e).await;
                return;
            }
        }
    } else {
        if let Err(e) = state
            .domain
            .register_tenant_conn_and_enqueue_auth_ok(tenant_handle, auth_ok_builder)
            .await
        {
            state.social.unregister_social_conn(social_conn_id).await;
            send_v1_shutdown_error(&mut stream, "AUTH_ENQUEUE_FAILED", &e).await;
            return;
        }
        None
    };

    let global_outbound_bytes = if authed_is_owner_dual {
        None
    } else {
        Some(Arc::clone(&state.social.social_outbound_bytes))
    };
    let session = Arc::new(V2Session {
        social_conn_id,
        uid: authed_uid.clone(),
        device_id: authed_device_id.clone(),
        device_ed25519_pk: authed_device_pk,
        social_peer_id: authed_social_peer_id.clone(),
        social_platform: authed_social_platform.clone(),
        is_owner_dual: authed_is_owner_dual,
        is_tenant_v3: authed_is_tenant_v3,
        owner_ctx,
        tx,
        queued_bytes: Arc::clone(&queued_bytes),
        social: Arc::clone(&state.social),
        range_sync_sem: Arc::new(tokio::sync::Semaphore::new(2)),
        cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    });

    let (mut reader, mut writer) = tokio::io::split(stream);
    let (writer_abort_tx, mut writer_abort_rx) = oneshot::channel::<()>();
    let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<()>();
    let qb_writer = Arc::clone(&queued_bytes);
    let gq_writer = global_outbound_bytes;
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
            let len = frame.len();
            let write_res = tokio::select! {
                biased;
                _ = &mut writer_abort_rx => Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "kicked")),
                r = timeout(WRITER_FRAME_TIMEOUT, async {
                    writer.write_all(&frame).await?;
                    writer.flush().await
                }) => match r {
                    Ok(inner) => inner,
                    Err(_) => Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "write timeout")),
                },
            };
            let prev = qb_writer
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(len))
                })
                .unwrap_or(0);
            let dec = prev.min(len);
            if let Some(ref gq) = gq_writer {
                let _ = gq.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(dec))
                });
            }
            if write_res.is_err() {
                break;
            }
        }
        out_rx.close();
        while out_rx.try_recv().is_ok() {}
        let rem = qb_writer.swap(0, Ordering::AcqRel);
        if rem > 0 {
            if let Some(ref gq) = gq_writer {
                let _ = gq.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(rem))
                });
            }
        }
        let _ = timeout(SHUTDOWN_TIMEOUT, writer.shutdown()).await;
        let _ = writer_done_tx.send(());
    });

    state
        .social
        .broadcast_social_presence(&session.uid, &session.social_peer_id, &session.social_platform, true)
        .await;

    let frame_cap = if session.is_owner_dual {
        MAX_FRAME_PAYLOAD_BYTES
    } else {
        SOCIAL_MAX_FRAME_BYTES
    };
    let active_dl_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let idle_timeout = Duration::from_millis(state.config.v2_idle_timeout_ms.max(100));
    let mut was_kicked = false;
    let mut writer_exited = false;
    let mut idle_timed_out = false;
    loop {
        tokio::select! {
            biased;
            _ = &mut kick_rx => {
                was_kicked = true;
                break;
            }
            _ = &mut writer_done_rx => {
                writer_exited = true;
                break;
            }
            read_outer = timeout(idle_timeout, read_frame_with_limit(&mut reader, frame_cap)) => {
                match read_outer {
                    Ok(Ok(Some((ft, payload)))) => {
                        dispatch_v2_frame(&state, &session, &active_dl_flag, ft, payload).await;
                    }
                    Ok(Ok(None)) | Ok(Err(_)) => break,
                    Err(_) => {
                        // Do not falsely sever a legitimate slow bundle download; WRITER_FRAME_TIMEOUT guards stalled writers.
                        if active_dl_flag.load(Ordering::Acquire) {
                            continue;
                        }
                        idle_timed_out = true;
                        break;
                    }
                }
            }
        }
    }
    if idle_timed_out || writer_exited {
        let mode_label = if session.is_owner_dual {
            "owner_dual_v2"
        } else if session.is_tenant_v3 {
            "tenant_ed25519_v3"
        } else {
            "user_ed25519_v2"
        };
        if idle_timed_out {
            eprintln!(
                "[cat-relay-server] v2_session_idle_timeout node={} auth_mode={} uid={} device_id={} conn_id={} idle_ms={}",
                state.cluster.node_id(),
                mode_label,
                session.uid,
                session.device_id,
                session.social_conn_id,
                idle_timeout.as_millis(),
            );
        } else {
            eprintln!(
                "[cat-relay-server] v2_session_writer_closed node={} auth_mode={} uid={} device_id={} conn_id={}",
                state.cluster.node_id(),
                mode_label,
                session.uid,
                session.device_id,
                session.social_conn_id,
            );
        }
    }

    session.cancelled.store(true, Ordering::Release);
    state
        .domain
        .unregister_tenant_conn_and_broadcast_presence(session.social_conn_id)
        .await;
    let social_unreg = state
        .social
        .unregister_social_conn_with_remaining(session.social_conn_id)
        .await;
    if let Some(ref octx) = session.owner_ctx {
        octx.cancelled.store(true, Ordering::Release);
        let _ = state
            .cluster
            .unregister_peer_and_broadcast_presence(octx.conn_id)
            .await;
    }
    if !matches!(social_unreg, Some((_, _, _, true))) {
        state
            .social
            .broadcast_social_presence(
                &session.uid,
                &session.social_peer_id,
                &session.social_platform,
                false,
            )
            .await;
    }
    drop(session);

    if was_kicked || writer_exited || idle_timed_out {
        let _ = writer_abort_tx.send(());
        let _ = timeout(SHUTDOWN_TIMEOUT, writer_task).await;
    } else {
        let mut wt = writer_task;
        if timeout(SHUTDOWN_TIMEOUT, &mut wt).await.is_err() {
            let _ = writer_abort_tx.send(());
            let _ = timeout(SHUTDOWN_TIMEOUT, wt).await;
        }
    }
}

async fn dispatch_v2_frame(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    active_dl_flag: &Arc<std::sync::atomic::AtomicBool>,
    frame_type: u8,
    payload: Vec<u8>,
) {
    match frame_type {
        FRAME_PING => {
            let Ok(ping) = serde_json::from_slice::<PingFrame>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid PING").await;
                return;
            };
            let node_state = state.cluster.current_state().await;
            let free_bytes = if session.is_owner_dual {
                state.storage.cached_free_bytes()
            } else if session.is_tenant_v3 {
                let tu = state
                    .domain
                    .storage
                    .get_tenant_quota_usage(&session.uid)
                    .unwrap_or_default();
                let t_limit = state
                    .domain
                    .storage
                    .get_tenant(&session.uid)
                    .ok()
                    .flatten()
                    .map(|t| t.quota_bytes)
                    .unwrap_or_else(|| state.domain.storage.get_default_tenant_quota_bytes());
                let t_rem = t_limit.saturating_sub(tu.total_bytes);
                let pool_used = state
                    .domain
                    .storage
                    .get_guest_pool_used_bytes()
                    .unwrap_or(0);
                let pool_rem = state
                    .domain
                    .storage
                    .get_guest_pool_quota_bytes()
                    .saturating_sub(pool_used);
                t_rem.min(pool_rem)
            } else {
                let u = state.social.storage.get_quota_usage(&session.uid).unwrap_or_default();
                let limit = state.social.get_user_quota_limit(&session.uid);
                limit.saturating_sub(u.total_bytes())
            };
            let _ = session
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

        FRAME_DOMAIN_CONTROL => {
            let Ok(raw_str) = std::str::from_utf8(&payload) else {
                session.send_error(None, "BAD_FRAME", "non-UTF8 DOMAIN_CONTROL").await;
                return;
            };
            let strict_val = match parse_jcs_lite_strict(raw_str) {
                Ok(v) => v,
                Err(e) => {
                    session
                        .send_error(None, "BAD_FRAME", format!("invalid strict DOMAIN_CONTROL JSON: {e}"))
                        .await;
                    return;
                }
            };
            let Ok(req) = serde_json::from_value::<DomainControlReq>(strict_val) else {
                session.send_error(None, "BAD_FRAME", "invalid DOMAIN_CONTROL").await;
                return;
            };
            let res = state
                .domain
                .handle_domain_control(
                    session.social_conn_id,
                    &session.uid,
                    &session.device_id,
                    &session.device_ed25519_pk,
                    session.is_owner_dual,
                    req,
                )
                .await;
            let _ = session.send_json(FRAME_DOMAIN_RESULT, &res).await;
        }

        FRAME_SOCIAL_CONTROL => {
            let Ok(req) = serde_json::from_slice::<SocialControlReq>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid SOCIAL_CONTROL").await;
                return;
            };
            let res = state
                .social
                .handle_social_control(session.social_conn_id, &session.uid, &session.device_id, req)
                .await;
            let _ = session.send_json(FRAME_SOCIAL_RESULT, &res).await;
        }

        FRAME_SUBSCRIPTIONS_UPDATE => {
            let Ok(req) = serde_json::from_slice::<SubscriptionsUpdateReq>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid SUBSCRIPTIONS_UPDATE").await;
                return;
            };
            if session.is_tenant_v3 {
                let (soc_add, ten_add): (Vec<String>, Vec<String>) =
                    req.add.into_iter().partition(|e| is_social_entity(e));
                let (soc_rem, ten_rem): (Vec<String>, Vec<String>) =
                    req.remove.into_iter().partition(|e| is_social_entity(e));
                let mut ack = state
                    .social
                    .update_subscriptions(
                        session.social_conn_id,
                        &session.uid,
                        SubscriptionsUpdateReq {
                            req_id: req.req_id,
                            add: soc_add,
                            remove: soc_rem,
                        },
                    )
                    .await;
                let (ten_subs, ten_rej) = state
                    .domain
                    .update_tenant_subscriptions_and_broadcast_presence(
                        session.social_conn_id,
                        &session.uid,
                        &ten_add,
                        &ten_rem,
                    )
                    .await;
                ack.subscribed_entities.extend(ten_subs);
                ack.rejected.extend(ten_rej);
                let _ = session.send_json(FRAME_SUBSCRIPTIONS_ACK, &ack).await;
            } else {
                let ack = state
                    .social
                    .update_subscriptions(session.social_conn_id, &session.uid, req)
                    .await;
                let _ = session.send_json(FRAME_SUBSCRIPTIONS_ACK, &ack).await;
            }
        }

        FRAME_RELAY_ENVELOPE => {
            let Ok(env) = serde_json::from_slice::<RelayEnvelope>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid RELAY_ENVELOPE").await;
                return;
            };
            if is_social_entity(&env.target_entity) {
                handle_social_envelope(state, session, env, payload.len()).await;
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            } else if session.is_tenant_v3 {
                handle_tenant_envelope(state, session, env, payload.len()).await;
            } else {
                let _ = session
                    .send_json(
                        FRAME_ENVELOPE_ACK,
                        &EnvelopeAck {
                            req_id: env.req_id,
                            msg_id: env.msg_id,
                            dedupe_key: env.dedupe_key,
                            status: "REJECTED".to_string(),
                            node_id: state.cluster.node_id().to_string(),
                            node_seq: None,
                            stored_at_ms: now_ms(),
                            error_code: Some("NAMESPACE_FORBIDDEN".to_string()),
                            error_message: Some("user_device cannot write to owner namespace".to_string()),
                        },
                    )
                    .await;
            }
        }

        FRAME_STATE_TRACK_UPDATE => {
            let Ok(mut st) = serde_json::from_slice::<StateTrackUpdate>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid STATE_TRACK_UPDATE").await;
                return;
            };
            if is_social_entity(&st.target_entity) {
                if !(1..=5).contains(&st.stage) || st.msg_id.is_empty() {
                    session.send_error(None, "INVALID_STATE", "invalid state track").await;
                    return;
                }
                // Enforce full send ACL (blocks removed/blocked peers from mutating room state tracks)
                if let Err((code, msg)) = state
                    .social
                    .can_send_social_entity(&session.uid, &st.target_entity)
                {
                    session.send_error(None, &code, msg).await;
                    return;
                }
                // Force reporter_peer to authenticated social_peer_id (<uid>:<device_id>)
                st.reporter_peer = session.social_peer_id.clone();
                match state.social.storage.upsert_state_track(&st) {
                    Ok(true) => {
                        state
                            .social
                            .fanout_social_state_update(&st, Some(session.social_conn_id))
                            .await;
                    }
                    Ok(false) => {}
                    Err(e) => session.send_error(None, "STATE_REJECTED", e).await,
                }
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            } else if session.is_tenant_v3 {
                if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await
                    || !is_valid_tenant_private_entity(&st.target_entity)
                {
                    session.send_error(None, "NAMESPACE_FORBIDDEN", "tenant state track forbidden").await;
                    return;
                }
                let Some(tenant_rec) = state.domain.storage.get_tenant(&session.uid).ok().flatten() else {
                    session.send_error(None, "TENANT_KICKED", "tenant record missing").await;
                    return;
                };
                if tenant_rec.status != "active" {
                    session.send_error(None, "TENANT_KICKED", "tenant is not active").await;
                    return;
                }
                if !(1..=5).contains(&st.stage) || st.msg_id.is_empty() {
                    session.send_error(None, "INVALID_STATE", "invalid state track").await;
                    return;
                }
                st.reporter_peer = session.social_peer_id.clone();
                match state
                    .domain
                    .storage
                    .upsert_tenant_state_track(&session.uid, tenant_rec.quota_bytes, &st)
                {
                    Ok(true) => {
                        state
                            .domain
                            .fanout_tenant_state_update(&session.uid, &st, Some(session.social_conn_id))
                            .await;
                    }
                    Ok(false) => {}
                    Err(e) => session.send_error(None, "STATE_REJECTED", e).await,
                }
            } else {
                session.send_error(None, "NAMESPACE_FORBIDDEN", "forbidden").await;
            }
        }

        FRAME_RANGE_SYNC_REQ => {
            let Ok(req) = serde_json::from_slice::<RangeSyncReq>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid RANGE_SYNC_REQ").await;
                return;
            };
            let any_social = req.entities.iter().any(|e| is_social_entity(e));
            let any_non_social = req.entities.iter().any(|e| !is_social_entity(e));
            let explicit_social_ns = req.namespace.as_deref() == Some("social");
            let explicit_owner_ns = req.namespace.as_deref() == Some("owner");
            let explicit_tenant_ns = req.namespace.as_deref() == Some("tenant");
            if (any_social && any_non_social)
                || (explicit_social_ns && any_non_social)
                || ((explicit_owner_ns || explicit_tenant_ns) && any_social)
            {
                session
                    .send_error(
                        Some(req.req_id),
                        "MIXED_NAMESPACE_FORBIDDEN",
                        "owner, tenant, and social RANGE_SYNC_REQ must be sent separately",
                    )
                    .await;
                return;
            }
            if !session.is_owner_dual && explicit_owner_ns {
                session
                    .send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "cannot range-sync owner entities")
                    .await;
                return;
            }
            if !session.is_tenant_v3 && explicit_tenant_ns {
                session
                    .send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "tenant namespace requires tenant_ed25519_v3")
                    .await;
                return;
            }
            let route_tenant = session.is_tenant_v3 && (explicit_tenant_ns || any_non_social);
            if route_tenant {
                let conn_p = session.range_sync_sem.clone().try_acquire_owned();
                let glob_p = state.domain.range_sync_sem.clone().try_acquire_owned();
                match (conn_p, glob_p) {
                    (Ok(cp), Ok(gp)) => {
                        let st = Arc::clone(state);
                        let sess = Arc::clone(session);
                        tokio::spawn(async move {
                            let _cp = cp;
                            let _gp = gp;
                            handle_tenant_range_sync(&st, &sess, req).await;
                        });
                    }
                    _ => {
                        session
                            .send_error(
                                Some(req.req_id),
                                "RATE_LIMITED",
                                "too many concurrent tenant RANGE_SYNC_REQ",
                            )
                            .await;
                    }
                }
                return;
            }
            let route_social = if !session.is_owner_dual {
                if any_non_social {
                    session
                        .send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "cannot range-sync non-social entities")
                        .await;
                    return;
                }
                true
            } else {
                // OwnerDual routes empty-entities fetch to owner_ctx unless namespace=="social" is specified!
                any_social || explicit_social_ns
            };
            if route_social {
                let Ok(cp) = session.range_sync_sem.clone().try_acquire_owned() else {
                    session
                        .send_error(
                            Some(req.req_id),
                            "RATE_LIMITED",
                            "too many concurrent RANGE_SYNC_REQ on this connection",
                        )
                        .await;
                    return;
                };
                let gp = if session.is_owner_dual {
                    None
                } else {
                    match state.domain.range_sync_sem.clone().try_acquire_owned() {
                        Ok(p) => Some(p),
                        Err(_) => {
                            session
                                .send_error(Some(req.req_id), "RATE_LIMITED", "global guest range_sync concurrency busy")
                                .await;
                            return;
                        }
                    }
                };
                let st = Arc::clone(state);
                let sess = Arc::clone(session);
                tokio::spawn(async move {
                    let _cp = cp;
                    let _gp = gp;
                    handle_social_range_sync(&st, &sess, req).await;
                });
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            }
        }

        FRAME_BUNDLE_UPLOAD_INIT => {
            let Ok(init) = serde_json::from_slice::<BundleUploadInit>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid BUNDLE_UPLOAD_INIT").await;
                return;
            };
            if is_social_entity(&init.target_entity) {
                handle_social_bundle_init(state, session, init).await;
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            } else if session.is_tenant_v3 {
                handle_tenant_bundle_init(state, session, init).await;
            } else {
                let _ = session
                    .send_json(
                        FRAME_BUNDLE_COMPLETE,
                        &BundleComplete {
                            req_id: init.req_id,
                            bundle_id: init.bundle_id,
                            status: Some("ERROR".to_string()),
                            error_code: Some("NAMESPACE_FORBIDDEN".to_string()),
                            error_message: Some("user_device cannot upload to owner namespace".to_string()),
                            ..Default::default()
                        },
                    )
                    .await;
            }
        }

        FRAME_BUNDLE_CHUNK => {
            if !session.is_owner_dual && payload.len() > SOCIAL_MAX_CHUNK_FRAME_BYTES {
                session.send_error(None, "CHUNK_TOO_LARGE", "social chunk exceeds 320 KiB").await;
                return;
            }
            match decode_hybrid_payload::<BundleChunkHeader>(&payload) {
                Ok((hdr, chunk_bytes)) => {
                    if !session.is_tenant_v3 && hdr.namespace.as_deref() == Some("tenant") {
                        session.send_error(None, "NAMESPACE_FORBIDDEN", "tenant bundle namespace requires tenant_ed25519_v3").await;
                        return;
                    }
                    let route_tenant = session.is_tenant_v3
                        && (hdr.namespace.as_deref() == Some("tenant")
                            || (hdr.namespace.as_deref() != Some("social")
                                && state
                                    .domain
                                    .storage
                                    .has_tenant_bundle(&session.uid, &hdr.bundle_id)
                                    .unwrap_or(false)));
                    if route_tenant {
                        if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
                            session.send_error(None, "NAMESPACE_FORBIDDEN", "chat_only tenant cannot upload private bundles").await;
                            return;
                        }
                        let ts = Arc::clone(&state.domain.storage);
                        let tuid = session.uid.clone();
                        let bid = hdr.bundle_id.clone();
                        let upeer = session.social_peer_id.clone();
                        let off = hdr.offset;
                        let bytes_owned = chunk_bytes.to_vec();
                        let res = tokio::task::spawn_blocking(move || {
                            ts.write_tenant_bundle_chunk(&tuid, &bid, &upeer, off, &bytes_owned)
                        })
                        .await
                        .unwrap_or_else(|e| Err(format!("join error: {e}")));
                        if let Err(e) = res {
                            session.send_error(None, "BUNDLE_CHUNK_ERROR", e).await;
                        }
                        return;
                    }
                    let route_social = if !session.is_owner_dual || hdr.namespace.as_deref() == Some("social") {
                        true
                    } else if has_owner_bundle(&state.storage, &hdr.bundle_id).await {
                        false
                    } else {
                        state
                            .social
                            .storage
                            .find_bundle_meta_by_id(&hdr.bundle_id)
                            .ok()
                            .flatten()
                            .map(|m| m.uploader_peer == session.social_peer_id)
                            .unwrap_or(false)
                    };
                    if route_social {
                        let ss = Arc::clone(&state.social.storage);
                        let bid = hdr.bundle_id.clone();
                        let upeer = session.social_peer_id.clone();
                        let off = hdr.offset;
                        let bytes_owned = chunk_bytes.to_vec();
                        let res = tokio::task::spawn_blocking(move || {
                            ss.write_bundle_chunk(&bid, &upeer, off, &bytes_owned)
                        })
                        .await
                        .unwrap_or_else(|e| Err(format!("join error: {e}")));
                        if let Err(e) = res {
                            session.send_error(None, "BUNDLE_CHUNK_ERROR", e).await;
                        }
                    } else if let Some(ref octx) = session.owner_ctx {
                        dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
                    }
                }
                Err(e) => session.send_error(None, "BAD_FRAME", e).await,
            }
        }

        FRAME_BUNDLE_COMPLETE => {
            let Ok(req) = serde_json::from_slice::<BundleComplete>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid BUNDLE_COMPLETE").await;
                return;
            };
            if !session.is_tenant_v3 && req.namespace.as_deref() == Some("tenant") {
                session.send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "tenant bundle namespace requires tenant_ed25519_v3").await;
                return;
            }
            let route_tenant = session.is_tenant_v3
                && (req.namespace.as_deref() == Some("tenant")
                    || (req.namespace.as_deref() != Some("social")
                        && state
                            .domain
                            .storage
                            .has_tenant_bundle(&session.uid, &req.bundle_id)
                            .unwrap_or(false)));
            if route_tenant {
                if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
                    session.send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "chat_only tenant cannot finalize private bundles").await;
                    return;
                }
                let ts = Arc::clone(&state.domain.storage);
                let tuid = session.uid.clone();
                let bid = req.bundle_id.clone();
                let upeer = session.social_peer_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    ts.finalize_tenant_bundle_upload(&tuid, &bid, &upeer)
                })
                .await
                .unwrap_or_else(|e| Err(format!("join error: {e}")));
                match res {
                    Ok(meta) => {
                        let _ = session
                            .send_json(
                                FRAME_BUNDLE_COMPLETE,
                                &BundleComplete {
                                    req_id: req.req_id,
                                    bundle_id: meta.bundle_id,
                                    status: Some("STORED".to_string()),
                                    bundle_sha256: Some(meta.bundle_sha256),
                                    total_bytes: Some(meta.total_bytes),
                                    namespace: Some("tenant".to_string()),
                                    ..Default::default()
                                },
                            )
                            .await;
                    }
                    Err(msg) => {
                        let code = if msg.starts_with("TENANT_BUNDLE_MUST_BE_CBIN_V2") {
                            "TENANT_BUNDLE_MUST_BE_CBIN_V2"
                        } else if msg.starts_with("BUNDLE_HASH_MISMATCH") {
                            "BUNDLE_HASH_MISMATCH"
                        } else if msg.starts_with("BUNDLE_SIZE_MISMATCH") {
                            "BUNDLE_SIZE_MISMATCH"
                        } else if msg.starts_with("FORBIDDEN") {
                            "FORBIDDEN_NOT_UPLOADER"
                        } else {
                            "BUNDLE_FINALIZE_FAILED"
                        };
                        let _ = session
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
                return;
            }
            let route_social = if !session.is_owner_dual || req.namespace.as_deref() == Some("social") {
                true
            } else if has_owner_bundle(&state.storage, &req.bundle_id).await {
                false
            } else {
                state
                    .social
                    .storage
                    .find_bundle_meta_by_id(&req.bundle_id)
                    .ok()
                    .flatten()
                    .map(|m| m.uploader_peer == session.social_peer_id)
                    .unwrap_or(false)
            };
            if route_social {
                let ss = Arc::clone(&state.social.storage);
                let bid = req.bundle_id.clone();
                let upeer = session.social_peer_id.clone();
                let res = tokio::task::spawn_blocking(move || ss.finalize_bundle_upload(&bid, &upeer))
                    .await
                    .unwrap_or_else(|e| Err(format!("join error: {e}")));
                match res {
                    Ok(meta) => {
                        let _ = session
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
                        } else if msg.starts_with("FORBIDDEN") {
                            "FORBIDDEN_NOT_UPLOADER"
                        } else {
                            "BUNDLE_FINALIZE_FAILED"
                        };
                        let _ = session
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
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            }
        }

        FRAME_BUNDLE_DOWNLOAD_REQ => {
            let Ok(req) = serde_json::from_slice::<BundleDownloadReq>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid BUNDLE_DOWNLOAD_REQ").await;
                return;
            };
            if !session.is_tenant_v3 && req.namespace.as_deref() == Some("tenant") {
                session.send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "tenant bundle namespace requires tenant_ed25519_v3").await;
                return;
            }
            let route_tenant = session.is_tenant_v3
                && (req.namespace.as_deref() == Some("tenant")
                    || (req.namespace.as_deref() != Some("social")
                        && state
                            .domain
                            .storage
                            .has_tenant_bundle(&session.uid, &req.bundle_id)
                            .unwrap_or(false)));
            if route_tenant {
                if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
                    session.send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "chat_only tenant cannot download private bundles").await;
                    return;
                }
                handle_tenant_bundle_download(state, session, active_dl_flag, req).await;
                return;
            }
            let route_social = if !session.is_owner_dual || req.namespace.as_deref() == Some("social") {
                true
            } else if has_owner_bundle(&state.storage, &req.bundle_id).await {
                false
            } else {
                state
                    .social
                    .storage
                    .find_bundle_meta_by_id(&req.bundle_id)
                    .ok()
                    .flatten()
                    .map(|m| {
                        state
                            .social
                            .can_read_social_entity(&session.uid, &m.room_id)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false)
            };
            if route_social {
                handle_social_bundle_download(state, session, active_dl_flag, req).await;
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            }
        }

        FRAME_BUNDLE_RELEASE_ACK => {
            let Ok(ack) = serde_json::from_slice::<BundleReleaseAck>(&payload) else {
                session.send_error(None, "BAD_FRAME", "invalid BUNDLE_RELEASE_ACK").await;
                return;
            };
            if !session.is_tenant_v3 && ack.namespace.as_deref() == Some("tenant") {
                session.send_error(ack.req_id, "NAMESPACE_FORBIDDEN", "tenant bundle namespace requires tenant_ed25519_v3").await;
                return;
            }
            let route_tenant = session.is_tenant_v3
                && (ack.namespace.as_deref() == Some("tenant")
                    || (ack.namespace.as_deref() != Some("social")
                        && state
                            .domain
                            .storage
                            .has_tenant_bundle(&session.uid, &ack.bundle_id)
                            .unwrap_or(false)));
            if route_tenant {
                if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
                    session.send_error(ack.req_id, "NAMESPACE_FORBIDDEN", "chat_only tenant cannot release private bundles").await;
                    return;
                }
                let now = now_ms();
                let active_devs: Vec<String> = state
                    .social
                    .storage
                    .list_user_devices(&session.uid)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|d| !d.revoked && now.saturating_sub(d.last_seen_ms) <= crate::social_protocol::SOCIAL_ACTIVE_DEVICE_WINDOW_MS)
                    .map(|d| d.device_id)
                    .collect();
                match state.domain.storage.ack_tenant_bundle_release(
                    &session.uid,
                    &ack.bundle_id,
                    &session.device_id,
                    &active_devs,
                ) {
                    Ok(outcome) => {
                        if let Some(req_id) = ack.req_id {
                            let status = match outcome {
                                TenantBundleReleaseOutcome::Released => "RELEASED",
                                TenantBundleReleaseOutcome::Acked { .. } => "ACKED",
                                TenantBundleReleaseOutcome::NotFound => "NOT_FOUND",
                            };
                            let _ = session
                                .send_json(
                                    FRAME_BUNDLE_COMPLETE,
                                    &BundleComplete {
                                        req_id,
                                        bundle_id: ack.bundle_id,
                                        status: Some(status.to_string()),
                                        namespace: Some("tenant".to_string()),
                                        ..Default::default()
                                    },
                                )
                                .await;
                        }
                    }
                    Err(e) => session.send_error(ack.req_id, "BUNDLE_RELEASE_ERROR", e).await,
                }
                return;
            }
            let route_social = if !session.is_owner_dual || ack.namespace.as_deref() == Some("social") {
                true
            } else if has_owner_bundle(&state.storage, &ack.bundle_id).await {
                false
            } else {
                state
                    .social
                    .storage
                    .find_bundle_meta_by_id(&ack.bundle_id)
                    .ok()
                    .flatten()
                    .map(|m| {
                        state
                            .social
                            .can_read_social_entity(&session.uid, &m.room_id)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false)
            };
            if route_social {
                match state.social.storage.ack_bundle_release(
                    &ack.bundle_id,
                    &session.uid,
                    &session.device_id,
                    now_ms(),
                ) {
                    Ok(outcome) => {
                        if let Some(req_id) = ack.req_id {
                            let status = match outcome {
                                SocialBundleReleaseOutcome::Released => "RELEASED",
                                SocialBundleReleaseOutcome::Acked { .. } => "ACKED",
                                SocialBundleReleaseOutcome::NotFound => "NOT_FOUND",
                            };
                            let _ = session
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
                    Err(e) => session.send_error(ack.req_id, "BUNDLE_RELEASE_ERROR", e).await,
                }
            } else if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            }
        }

        FRAME_ADMIN_CONTROL => {
            if !session.is_owner_dual {
                let req_id = serde_json::from_slice::<AdminControl>(&payload)
                    .map(|c| c.req_id)
                    .unwrap_or_default();
                let _ = session
                    .send_json(
                        FRAME_ADMIN_RESULT,
                        &AdminResult::err(req_id, "admin".to_string(), "FORBIDDEN", "user_device cannot invoke ADMIN_CONTROL"),
                    )
                    .await;
                return;
            }
            if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, frame_type, payload).await;
            }
        }

        other => {
            if let Some(ref octx) = session.owner_ctx {
                dispatch_owner_frame_from_dual(state, octx, other, payload).await;
            } else {
                session
                    .send_error(None, "UNKNOWN_FRAME_TYPE", format!("unsupported frame 0x{other:02x}"))
                    .await;
            }
        }
    }
}

async fn has_owner_bundle(storage: &Arc<crate::storage::RelayStorage>, bundle_id: &str) -> bool {
    let st = Arc::clone(storage);
    let bid = bundle_id.to_string();
    tokio::task::spawn_blocking(move || st.get_bundle_meta(&bid).ok().flatten().is_some())
        .await
        .unwrap_or(false)
}

async fn handle_social_envelope(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    mut env: RelayEnvelope,
    raw_len: usize,
) {
    let node_id = state.cluster.node_id().to_string();
    let req_id = env.req_id.clone();
    let msg_id = env.msg_id.clone();
    let dedupe_key = env.dedupe_key.clone();

    if raw_len > SOCIAL_MAX_ENVELOPE_BYTES {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "ENVELOPE_TOO_LARGE", "social envelope exceeds 256 KiB").await;
        return;
    }
    if env.msg_id.trim().is_empty()
        || env.msg_id.contains('\0')
        || env.msg_id.contains('|')
        || env.dedupe_key.contains('\0')
        || env.dedupe_key.contains('|')
        || env.nonce_hex.len() != 24
        || env.ciphertext_b64.is_empty()
        || env.plain_sha256.len() != 64
    {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "INVALID_ENVELOPE", "malformed envelope").await;
        return;
    }

    // Require canonical u:<uid> / dm:... / room:... (never silently rewrite target_entity which breaks client AAD)
    if env.target_entity == session.uid {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "NON_CANONICAL_ENTITY",
            "use canonical 'u:<uid>' mailbox entity to preserve signed AAD",
        )
        .await;
        return;
    }

    // Require enc_scheme & 128-hex sender_sig_hex on social envelopes
    let expected_scheme = if env.target_entity.starts_with("dm:") {
        "dm_e2ee_v2"
    } else if env.target_entity.starts_with("u:") {
        "account_sync_v2"
    } else {
        "room_sk_v2"
    };
    let sig_valid_fmt = env
        .sender_sig_hex
        .as_deref()
        .map(|s| s.len() == 128 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or(false);
    if env.enc_scheme.as_deref() != Some(expected_scheme) || !sig_valid_fmt {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "INVALID_ENVELOPE_CRYPTO_META",
            &format!("expected enc_scheme='{expected_scheme}' and 128-hex sender_sig_hex"),
        )
        .await;
        return;
    }

    if let Err((code, msg)) = state
        .social
        .can_send_social_entity(&session.uid, &env.target_entity)
    {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, &code, &msg).await;
        return;
    }

    // Validate optional embedded sender_device_cert matches authenticated session (including device_ed25519_pk!)
    if let Some(ref cert) = env.sender_device_cert {
        if !random_or_verify_device_cert_match(cert, &session.uid, &session.device_id)
            || !cert.device_ed25519_pk.eq_ignore_ascii_case(&session.device_ed25519_pk)
            || !verify_device_cert(cert)
        {
            send_env_reject(
                session,
                req_id,
                msg_id,
                dedupe_key,
                node_id,
                "INVALID_SENDER_DEVICE_CERT",
                "sender_device_cert mismatch or invalid signature",
            )
            .await;
            return;
        }
    }

    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes() {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "NODE_DRAINING", "node is draining").await;
        return;
    }

    // Force-bind sender identity to social_peer_id (<uid>:<device_id>) so OwnerDual never leaks M_xxx or breaks AAD
    env.from_uid = Some(session.uid.clone());
    env.from_peer = session.social_peer_id.clone();
    env.drain_handoff = false;
    if env.target_entity.starts_with("dm:") {
        env.origin_kind = "human_peer".to_string();
    } else if env.target_entity == normalize_user_mailbox(&session.uid) {
        env.origin_kind = "account_sync".to_string();
    }

    let quota_limit = state.social.get_user_quota_limit(&session.uid);
    let ss = Arc::clone(&state.social.storage);
    let uid_owned = session.uid.clone();
    let now = now_ms();
    let store_res = tokio::task::spawn_blocking(move || {
        ss.store_envelope(env, &uid_owned, quota_limit, now)
    })
    .await
    .unwrap_or_else(|e| Err(format!("join error: {e}")));

    match store_res {
        Ok(SocialStoreEnvelopeOutcome::Stored(stored)) => {
            let seq = stored.node_seq;
            let _ = session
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
                .social
                .fanout_social_envelope(&stored, Some(session.social_conn_id))
                .await;
            state
                .social
                .maybe_emit_quota_warning(&session.uid, quota_limit)
                .await;
        }
        Ok(SocialStoreEnvelopeOutcome::Duplicate {
            msg_id: existing,
            node_seq,
        }) => {
            let _ = session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id: existing,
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
        Ok(SocialStoreEnvelopeOutcome::Tombstoned) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "TOMBSTONED", "message tombstoned").await;
        }
        Ok(SocialStoreEnvelopeOutcome::Expired) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "EXPIRED", "envelope past retention ttl").await;
        }
        Ok(SocialStoreEnvelopeOutcome::InvalidTimestamp) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "INVALID_TIMESTAMP", "created_at_ms too far in future").await;
        }
        Ok(SocialStoreEnvelopeOutcome::QuotaExceeded { used, limit }) => {
            send_env_reject(
                session,
                req_id,
                msg_id,
                dedupe_key,
                node_id,
                "QUOTA_EXCEEDED",
                &format!("social quota exceeded ({used}/{limit} bytes)"),
            )
            .await;
        }
        Err(e) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "STORAGE_ERROR", &e).await;
        }
    }
}

async fn send_env_reject(
    session: &V2Session,
    req_id: String,
    msg_id: String,
    dedupe_key: String,
    node_id: String,
    code: &str,
    msg: &str,
) {
    let _ = session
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
                error_code: Some(code.to_string()),
                error_message: Some(msg.to_string()),
            },
        )
        .await;
}

async fn handle_social_range_sync(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    req: RangeSyncReq,
) {
    if !state
        .social
        .check_range_sync_rate_limit(session.social_conn_id)
        .await
    {
        session
            .send_error(Some(req.req_id), "RATE_LIMITED", "range_sync rate limit exceeded")
            .await;
        return;
    }

    let (all_auth, _) = state
        .social
        .list_authorized_rooms_for_uid(&session.uid, true)
        .unwrap_or_default();
    let auth_set: BTreeSet<String> = all_auth.into_iter().collect();
    // Deduplicate requested entities with BTreeSet to prevent CPU/output amplification attacks
    let requested: Vec<String> = if req.entities.is_empty() {
        auth_set.iter().cloned().collect()
    } else {
        let mut dedup = BTreeSet::new();
        for e in &req.entities {
            let norm = if e == &session.uid {
                normalize_user_mailbox(&session.uid)
            } else {
                e.clone()
            };
            if auth_set.contains(&norm) {
                dedup.insert(norm);
            }
        }
        dedup.into_iter().collect()
    };

    let ss = Arc::clone(&state.social.storage);
    let uid_owned = session.uid.clone();
    match req.phase.as_str() {
        "summary" => {
            let req_id_err = req.req_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                let now = now_ms();
                // Social users may only recall their OWN existing messages (bounded to 64 tombstones per summary)
                for tomb in req.tombstones.iter().take(64) {
                    if tomb.kind == "message" || tomb.kind == "msg" {
                        for rid in &requested {
                            let _ = ss.recall_own_message(rid, &tomb.target_id, &uid_owned, now);
                        }
                    }
                }
                ss.reconcile_summary(&req, &requested, now)
            })
            .await
            .unwrap_or_else(|e| Err(format!("join error: {e}")));
            match res {
                Ok(r) => {
                    let _ = session.send_json(FRAME_RANGE_SYNC_RES, &r).await;
                }
                Err(e) => session.send_error(Some(req_id_err), "RANGE_SYNC_ERROR", e).await,
            }
        }
        "fetch" => {
            let req_id_err = req.req_id.clone();
            let res = tokio::task::spawn_blocking(move || ss.fetch_items(&req, &requested))
                .await
                .unwrap_or_else(|e| Err(format!("join error: {e}")));
            match res {
                Ok(r) => {
                    let _ = session.send_json(FRAME_RANGE_SYNC_RES, &r).await;
                }
                Err(e) => session.send_error(Some(req_id_err), "RANGE_SYNC_ERROR", e).await,
            }
        }
        other => {
            session
                .send_error(
                    Some(req.req_id),
                    "INVALID_RANGE_PHASE",
                    format!("unsupported phase '{other}'"),
                )
                .await;
        }
    }
}

async fn handle_social_bundle_init(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    init: BundleUploadInit,
) {
    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes() {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("NODE_DRAINING".to_string()),
                    error_message: Some("node is draining".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    if init.target_entity == session.uid {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("NON_CANONICAL_ENTITY".to_string()),
                    error_message: Some("use canonical 'u:<uid>' entity".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    if let Err((code, msg)) = state
        .social
        .can_send_social_entity(&session.uid, &init.target_entity)
    {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some(code),
                    error_message: Some(msg),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    let expected_uids = state
        .social
        .expected_uids_for_room(&init.target_entity, &session.uid)
        .unwrap_or_else(|_| vec![session.uid.clone()]);
    let ttl_sec = if init.ttl_sec == 0 {
        SOCIAL_DEFAULT_BUNDLE_TTL_SEC
    } else {
        init.ttl_sec.min(14 * 86_400)
    };
    let mut acked_by_uid = std::collections::BTreeMap::new();
    acked_by_uid.insert(session.uid.clone(), vec![session.device_id.clone()]);
    let meta = SocialBundleMeta {
        room_id: init.target_entity,
        bundle_id: init.bundle_id.clone(),
        bundle_sha256: init.bundle_sha256.trim().to_ascii_lowercase(),
        total_bytes: init.total_bytes,
        uploader_uid: session.uid.clone(),
        uploader_peer: session.social_peer_id.clone(),
        expected_uids,
        acked_by_uid,
        created_at_ms: now_ms(),
        ttl_sec,
        completed: false,
    };
    let quota_limit = state.social.get_user_quota_limit(&session.uid);
    let ss = Arc::clone(&state.social.storage);
    let init_res = tokio::task::spawn_blocking(move || ss.init_bundle_upload(meta, quota_limit))
        .await
        .unwrap_or_else(|e| Err(format!("join error: {e}")));
    match init_res {
        Ok(true) => {
            let _ = session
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
        Ok(false) => {
            let _ = session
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
            state
                .social
                .maybe_emit_quota_warning(&session.uid, quota_limit)
                .await;
        }
        Err(e) => {
            let code = if e.starts_with("QUOTA_EXCEEDED") {
                "QUOTA_EXCEEDED"
            } else if e.starts_with("BUNDLE_TOO_LARGE") {
                "BUNDLE_TOO_LARGE"
            } else if e.starts_with("BUNDLE_CONFLICT") {
                "BUNDLE_CONFLICT"
            } else {
                "BUNDLE_INIT_FAILED"
            };
            let _ = session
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

async fn handle_social_bundle_download(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    active_dl_flag: &Arc<std::sync::atomic::AtomicBool>,
    req: BundleDownloadReq,
) {
    let (meta, bin_path) = match state.social.storage.get_completed_bundle(&req.bundle_id) {
        Ok(Some(found)) => found,
        Ok(None) => {
            session
                .send_error(Some(req.req_id), "BUNDLE_NOT_FOUND", "bundle not found")
                .await;
            return;
        }
        Err(e) => {
            session.send_error(Some(req.req_id), "STORAGE_ERROR", e).await;
            return;
        }
    };
    if !state
        .social
        .can_read_social_entity(&session.uid, &meta.room_id)
        .unwrap_or(false)
    {
        session
            .send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "not authorized to download bundle")
            .await;
        return;
    }
    if req.offset > meta.total_bytes {
        session
            .send_error(Some(req.req_id), "INVALID_OFFSET", "offset exceeds bundle size")
            .await;
        return;
    }
    // Single concurrent download per connection; external users also bounded by global download_sem (4)
    // OwnerDual bypasses external download_sem so slow friends can never starve Owner downloads.
    if active_dl_flag
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        session
            .send_error(Some(req.req_id), "DOWNLOAD_BUSY", "only 1 concurrent bundle download per connection")
            .await;
        return;
    }
    let dl_guard = ActiveDlGuard(Arc::clone(active_dl_flag));
    let dl_permit = if session.is_owner_dual {
        None
    } else {
        match state.social.download_sem.clone().try_acquire_owned() {
            Ok(p) => Some(p),
            Err(_) => {
                drop(dl_guard);
                session
                    .send_error(Some(req.req_id), "SERVER_DOWNLOAD_BUSY", "server social download concurrency busy")
                    .await;
                return;
            }
        }
    };

    let sess = Arc::clone(session);
    tokio::spawn(async move {
        let _guard = dl_guard;
        let _permit = dl_permit;
        let mut file = match File::open(&bin_path).await {
            Ok(f) => f,
            Err(e) => {
                sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", format!("{e}")).await;
                return;
            }
        };
        if req.offset > 0 && file.seek(SeekFrom::Start(req.offset)).await.is_err() {
            sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", "seek failed").await;
            return;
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
                let _ = sess.send_raw(frame).await;
            }
            return;
        }
        let mut buf = vec![0u8; BUNDLE_CHUNK_BYTES];
        loop {
            // Bounded in-flight window (<= 256 KiB queued, max 30s stall before aborting slow consumer)
            let wait_start = std::time::Instant::now();
            while sess.queued_bytes.load(Ordering::Relaxed) > 256 * 1024 {
                if sess.tx.is_closed() || wait_start.elapsed() > Duration::from_secs(30) {
                    if !sess.is_owner_dual {
                        sess.social.kick_conn_id(sess.social_conn_id).await;
                    }
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let n = match file.read(&mut buf).await {
                Ok(n) => n,
                Err(e) => {
                    sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", format!("{e}")).await;
                    break;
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
                    let _ = sess.send_raw(frame).await;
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
                if !sess.send_raw(frame).await {
                    break;
                }
            }
            offset = next_offset;
            if eof {
                break;
            }
        }
    });
}

async fn handle_tenant_envelope(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    mut env: RelayEnvelope,
    raw_len: usize,
) {
    let node_id = state.cluster.node_id().to_string();
    let req_id = env.req_id.clone();
    let msg_id = env.msg_id.clone();
    let dedupe_key = env.dedupe_key.clone();

    if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "NAMESPACE_FORBIDDEN",
            "chat_only tenant cannot write to private workspace entities",
        )
        .await;
        return;
    }
    if !is_valid_tenant_private_entity(&env.target_entity) {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "DOMAIN_FIELD_INVALID",
            "invalid tenant private entity name",
        )
        .await;
        return;
    }
    if raw_len > SOCIAL_MAX_ENVELOPE_BYTES {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "ENVELOPE_TOO_LARGE",
            "tenant envelope exceeds 256 KiB",
        )
        .await;
        return;
    }
    let Some(tenant_rec) = state.domain.storage.get_tenant(&session.uid).ok().flatten() else {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "TENANT_KICKED", "tenant record missing").await;
        return;
    };
    if tenant_rec.status != "active" {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "TENANT_KICKED", "tenant is not active").await;
        return;
    }
    if env.msg_id.trim().is_empty()
        || env.msg_id.contains('\0')
        || env.msg_id.contains('|')
        || env.dedupe_key.contains('\0')
        || env.dedupe_key.contains('|')
        || env.origin_kind.contains('\0')
        || env.origin_kind.contains('|')
        || env.compression.contains('\0')
        || env.compression.contains('|')
        || env.nonce_hex.len() != 24
        || env.ciphertext_b64.is_empty()
        || env.plain_sha256.len() != 64
    {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "INVALID_ENVELOPE", "malformed envelope").await;
        return;
    }

    // Tenant private envelopes MUST use zero-knowledge v3_tenant_aead + inline sender_device_cert + 128-hex sender_sig_hex
    let sig_valid_fmt = env
        .sender_sig_hex
        .as_deref()
        .map(|s| s.len() == 128 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or(false);
    let salt_valid_fmt = env
        .msg_salt_hex
        .as_deref()
        .map(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or(false);
    if env.enc_scheme.as_deref() != Some("v3_tenant_aead") || !sig_valid_fmt || !salt_valid_fmt {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "INVALID_ENVELOPE_CRYPTO_META",
            "tenant private envelopes must use enc_scheme='v3_tenant_aead', 32-hex msg_salt_hex, and 128-hex sender_sig_hex",
        )
        .await;
        return;
    }
    let Some(ref cert) = env.sender_device_cert else {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "INVALID_SENDER_DEVICE_CERT",
            "v3_tenant_aead requires inline sender_device_cert",
        )
        .await;
        return;
    };
    if !random_or_verify_device_cert_match(cert, &session.uid, &session.device_id)
        || !cert.device_ed25519_pk.eq_ignore_ascii_case(&session.device_ed25519_pk)
        || !verify_device_cert(cert)
    {
        send_env_reject(
            session,
            req_id,
            msg_id,
            dedupe_key,
            node_id,
            "INVALID_SENDER_DEVICE_CERT",
            "sender_device_cert mismatch or invalid signature",
        )
        .await;
        return;
    }

    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes() {
        send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "NODE_DRAINING", "node is draining").await;
        return;
    }

    // Bind sender strictly to authenticated tenant uid:device_id
    env.from_uid = Some(session.uid.clone());
    env.from_peer = session.social_peer_id.clone();
    env.drain_handoff = false;

    let quota_limit = tenant_rec.quota_bytes;
    let ts = Arc::clone(&state.domain.storage);
    let uid_owned = session.uid.clone();
    let now = now_ms();
    let store_res = tokio::task::spawn_blocking(move || {
        ts.store_tenant_envelope(env, &uid_owned, quota_limit, now)
    })
    .await
    .unwrap_or_else(|e| Err(format!("join error: {e}")));

    match store_res {
        Ok(TenantStoreEnvelopeOutcome::Stored(stored)) => {
            let seq = stored.node_seq;
            let _ = session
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
                .domain
                .fanout_tenant_envelope(&session.uid, &stored, Some(session.social_conn_id))
                .await;
        }
        Ok(TenantStoreEnvelopeOutcome::Duplicate {
            msg_id: existing,
            node_seq,
        }) => {
            let _ = session
                .send_json(
                    FRAME_ENVELOPE_ACK,
                    &EnvelopeAck {
                        req_id,
                        msg_id: existing,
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
        Ok(TenantStoreEnvelopeOutcome::Tombstoned) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "TOMBSTONED", "message tombstoned").await;
        }
        Ok(TenantStoreEnvelopeOutcome::Expired) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "EXPIRED", "envelope past retention ttl").await;
        }
        Ok(TenantStoreEnvelopeOutcome::InvalidTimestamp) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "INVALID_TIMESTAMP", "created_at_ms too far in future").await;
        }
        Ok(TenantStoreEnvelopeOutcome::QuotaExceeded { used, limit }) => {
            send_env_reject(
                session,
                req_id,
                msg_id,
                dedupe_key,
                node_id,
                "QUOTA_EXCEEDED",
                &format!("tenant quota exceeded ({used}/{limit} bytes)"),
            )
            .await;
        }
        Ok(TenantStoreEnvelopeOutcome::GuestPoolQuotaExceeded { used, limit }) => {
            send_env_reject(
                session,
                req_id,
                msg_id,
                dedupe_key,
                node_id,
                "QUOTA_EXCEEDED",
                &format!("guest pool quota exceeded ({used}/{limit} bytes)"),
            )
            .await;
        }
        Err(e) => {
            send_env_reject(session, req_id, msg_id, dedupe_key, node_id, "STORAGE_ERROR", &e).await;
        }
    }
}

async fn handle_tenant_range_sync(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    req: RangeSyncReq,
) {
    if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await {
        session
            .send_error(Some(req.req_id), "NAMESPACE_FORBIDDEN", "chat_only tenant cannot range-sync private workspace")
            .await;
        return;
    }
    let Some(tenant_rec) = state.domain.storage.get_tenant(&session.uid).ok().flatten() else {
        session
            .send_error(Some(req.req_id), "TENANT_KICKED", "tenant record missing")
            .await;
        return;
    };
    if tenant_rec.status != "active" {
        session
            .send_error(Some(req.req_id), "TENANT_KICKED", "tenant is not active")
            .await;
        return;
    }
    if req.entities.len() > 64 {
        session
            .send_error(Some(req.req_id), "DOMAIN_FIELD_INVALID", "range_sync entities exceeds 64 cap")
            .await;
        return;
    }
    if !state
        .social
        .check_range_sync_rate_limit(session.social_conn_id)
        .await
    {
        session
            .send_error(Some(req.req_id), "RATE_LIMITED", "range_sync rate limit exceeded")
            .await;
        return;
    }

    let mut dedup = BTreeSet::new();
    for e in &req.entities {
        if is_valid_tenant_private_entity(e) {
            dedup.insert(e.clone());
        }
    }
    if req.entities.is_empty() && req.phase == "summary" {
        for sub in state
            .domain
            .get_tenant_subscribed_entities(session.social_conn_id, &session.uid)
            .await
        {
            dedup.insert(sub);
        }
        if dedup.is_empty() {
            dedup.insert("P_owner".to_string());
        }
    }
    let requested: Vec<String> = dedup.into_iter().collect();

    let ts = Arc::clone(&state.domain.storage);
    let uid_owned = session.uid.clone();
    match req.phase.as_str() {
        "summary" => {
            let req_id_err = req.req_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                let now = now_ms();
                for tomb in req.tombstones.iter().take(64) {
                    if tomb.kind == "message" || tomb.kind == "msg" {
                        for ent in &requested {
                            let _ = ts.recall_tenant_message(&uid_owned, ent, &tomb.target_id, now);
                        }
                    }
                }
                ts.reconcile_tenant_summary(&uid_owned, &req, &requested, now)
            })
            .await
            .unwrap_or_else(|e| Err(format!("join error: {e}")));
            match res {
                Ok(r) => {
                    let _ = session.send_json(FRAME_RANGE_SYNC_RES, &r).await;
                }
                Err(e) => session.send_error(Some(req_id_err), "RANGE_SYNC_ERROR", e).await,
            }
        }
        "fetch" => {
            let req_id_err = req.req_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                ts.fetch_tenant_items(&uid_owned, &req, &requested)
            })
            .await
            .unwrap_or_else(|e| Err(format!("join error: {e}")));
            match res {
                Ok(r) => {
                    let _ = session.send_json(FRAME_RANGE_SYNC_RES, &r).await;
                }
                Err(e) => session.send_error(Some(req_id_err), "RANGE_SYNC_ERROR", e).await,
            }
        }
        other => {
            session
                .send_error(Some(req.req_id), "INVALID_RANGE_PHASE", format!("unsupported phase '{other}'"))
                .await;
        }
    }
}

async fn handle_tenant_bundle_init(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    init: BundleUploadInit,
) {
    if !state.domain.is_conn_full_tenant(session.social_conn_id, &session.uid).await
        || !is_valid_tenant_private_entity(&init.target_entity)
    {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("NAMESPACE_FORBIDDEN".to_string()),
                    error_message: Some("tenant bundle upload forbidden".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes() {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("NODE_DRAINING".to_string()),
                    error_message: Some("node is draining".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    let ttl_sec = if init.ttl_sec == 0 {
        SOCIAL_DEFAULT_BUNDLE_TTL_SEC
    } else {
        init.ttl_sec.min(14 * 86_400)
    };
    let meta = TenantBundleMeta {
        tenant_uid: session.uid.clone(),
        target_entity: init.target_entity,
        bundle_id: init.bundle_id.clone(),
        bundle_sha256: init.bundle_sha256.trim().to_ascii_lowercase(),
        total_bytes: init.total_bytes,
        written_bytes: 0,
        uploader_peer: session.social_peer_id.clone(),
        acked_devices: vec![session.device_id.clone()],
        created_at_ms: now_ms(),
        ttl_sec,
        completed: false,
    };
    let Some(tenant_rec) = state.domain.storage.get_tenant(&session.uid).ok().flatten() else {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("TENANT_KICKED".to_string()),
                    error_message: Some("tenant record missing".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    };
    if tenant_rec.status != "active" {
        let _ = session
            .send_json(
                FRAME_BUNDLE_COMPLETE,
                &BundleComplete {
                    req_id: init.req_id,
                    bundle_id: init.bundle_id,
                    status: Some("ERROR".to_string()),
                    error_code: Some("TENANT_KICKED".to_string()),
                    error_message: Some("tenant is not active".to_string()),
                    ..Default::default()
                },
            )
            .await;
        return;
    }
    let quota_limit = tenant_rec.quota_bytes;
    let ts = Arc::clone(&state.domain.storage);
    let init_res = tokio::task::spawn_blocking(move || ts.init_tenant_bundle_upload(meta, quota_limit))
        .await
        .unwrap_or_else(|e| Err(format!("join error: {e}")));
    match init_res {
        Ok(true) => {
            let _ = session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("ALREADY_EXISTS".to_string()),
                        namespace: Some("tenant".to_string()),
                        ..Default::default()
                    },
                )
                .await;
        }
        Ok(false) => {
            let _ = session
                .send_json(
                    FRAME_BUNDLE_COMPLETE,
                    &BundleComplete {
                        req_id: init.req_id,
                        bundle_id: init.bundle_id,
                        status: Some("READY_TO_STREAM".to_string()),
                        namespace: Some("tenant".to_string()),
                        ..Default::default()
                    },
                )
                .await;
        }
        Err(e) => {
            let code = if e.starts_with("QUOTA_EXCEEDED") {
                "QUOTA_EXCEEDED"
            } else if e.starts_with("BUNDLE_TOO_LARGE") {
                "BUNDLE_TOO_LARGE"
            } else if e.starts_with("BUNDLE_CONFLICT") {
                "BUNDLE_CONFLICT"
            } else {
                "BUNDLE_INIT_FAILED"
            };
            let _ = session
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

async fn handle_tenant_bundle_download(
    state: &Arc<ServerState>,
    session: &Arc<V2Session>,
    active_dl_flag: &Arc<std::sync::atomic::AtomicBool>,
    req: BundleDownloadReq,
) {
    let (meta, bin_path) = match state
        .domain
        .storage
        .get_tenant_completed_bundle(&session.uid, &req.bundle_id)
    {
        Ok(Some(found)) => found,
        Ok(None) => {
            session
                .send_error(Some(req.req_id), "BUNDLE_NOT_FOUND", "tenant bundle not found")
                .await;
            return;
        }
        Err(e) => {
            session.send_error(Some(req.req_id), "STORAGE_ERROR", e).await;
            return;
        }
    };
    if req.offset > meta.total_bytes {
        session
            .send_error(Some(req.req_id), "INVALID_OFFSET", "offset exceeds bundle size")
            .await;
        return;
    }
    if active_dl_flag
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        session
            .send_error(Some(req.req_id), "DOWNLOAD_BUSY", "only 1 concurrent bundle download per connection")
            .await;
        return;
    }
    let dl_guard = ActiveDlGuard(Arc::clone(active_dl_flag));
    let dl_permit = match state.social.download_sem.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => {
            drop(dl_guard);
            session
                .send_error(Some(req.req_id), "SERVER_DOWNLOAD_BUSY", "server guest download concurrency busy")
                .await;
            return;
        }
    };

    let sess = Arc::clone(session);
    tokio::spawn(async move {
        let _guard = dl_guard;
        let _permit = dl_permit;
        let mut file = match File::open(&bin_path).await {
            Ok(f) => f,
            Err(e) => {
                sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", format!("{e}")).await;
                return;
            }
        };
        if req.offset > 0 && file.seek(SeekFrom::Start(req.offset)).await.is_err() {
            sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", "seek failed").await;
            return;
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
                let _ = sess.send_raw(frame).await;
            }
            return;
        }
        let mut buf = vec![0u8; BUNDLE_CHUNK_BYTES];
        loop {
            let wait_start = std::time::Instant::now();
            while sess.queued_bytes.load(Ordering::Relaxed) > 256 * 1024 {
                if sess.tx.is_closed() || wait_start.elapsed() > Duration::from_secs(30) {
                    sess.social.kick_conn_id(sess.social_conn_id).await;
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let n = match file.read(&mut buf).await {
                Ok(n) => n,
                Err(e) => {
                    sess.send_error(Some(req.req_id), "BUNDLE_IO_ERROR", format!("{e}")).await;
                    break;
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
                    let _ = sess.send_raw(frame).await;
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
                if !sess.send_raw(frame).await {
                    break;
                }
            }
            offset = next_offset;
            if eof {
                break;
            }
        }
    });
}
