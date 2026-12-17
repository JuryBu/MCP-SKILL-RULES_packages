use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, RwLock, Semaphore};
use tokio::time::timeout;

use crate::cluster::{CloudPeerClient, ClusterManager};
use crate::crypto::{random_hex};
use crate::protocol::{
    encode_json_frame, now_ms, ClusterManifest, DrainNotice, NodeDescriptor, NodeState,
    PeerPresence, RelayEnvelope, StateTrackUpdate, AUTH_TIMESTAMP_WINDOW_MS, FRAME_DRAIN_NOTICE,
    FRAME_PEER_PRESENCE, FRAME_RELAY_ENVELOPE, FRAME_STATE_TRACK_UPDATE,
};
use crate::social_crypto::{
    canonical_dm_id, canonicalize_json, decode_friend_card_f1_bytes,
    derive_cluster_authority_keys, ed25519_sign, ed25519_verify,
    hex_to_array, verify_auth_v2_cluster_hmac, verify_auth_v2_user_sig, verify_device_cert,
    verify_device_revocation_notice, verify_key_wrap_v2_sig, verify_recovery_enroll_sig,
    ClusterAuthorityKeys, DeviceCert, DeviceRevocationNotice, KeyWrapV2,
};
use crate::social_protocol::{
    is_social_entity, normalize_user_mailbox, AccountAdmissionCert, AdmissionTicketState,
    BlockRecord, CardUsageState, ClientAuthV2, DeviceRecord, DmGrantCert, EnrollTokenRecord,
    MetaOpRecord, PublicNodeDescriptor, PublicTopology, RejectedSubscription, RoomMemberRecord,
    RoomRecord, RoomSummary, ServerLimitsV2, SocialControlReq,
    SocialControlRes, SocialEventFrame, SubscriptionsUpdateAck, SubscriptionsUpdateReq,
    UserAccountRecord, UserQuotaPolicy, FRAME_PUBLIC_TOPOLOGY_UPDATE, FRAME_SOCIAL_EVENT,
    PROTOCOL_VERSION_V2, OWNER_MAX_CONNS_PER_UID, SOCIAL_DOWNLOAD_CONCURRENCY,
    SOCIAL_MAX_CONNS_PER_UID, SOCIAL_MAX_CONNS_TOTAL, SOCIAL_MAX_ENVELOPE_BYTES,
    SOCIAL_OUTBOUND_POOL_BYTES, SOCIAL_PRE_AUTH_CONNS, SOCIAL_SINGLE_CONN_OUTBOUND_BYTES,
};
use crate::social_storage::SocialStorage;

const SYNC_REPL_TIMEOUT: Duration = Duration::from_millis(1500);
const RANGE_SYNC_RATE_WINDOW: Duration = Duration::from_secs(5);
const RANGE_SYNC_RATE_MAX: usize = 2;
const DM_GRANT_FRESHNESS_MS: i64 = 24 * 3600 * 1000;

fn decode_b64_flexible(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    B64_STD
        .decode(trimmed)
        .or_else(|_| B64_URL.decode(trimmed.trim_end_matches('=')))
        .map_err(|_| "invalid base64 payload".to_string())
}

fn is_valid_uid(uid: &str) -> bool {
    uid.len() == 22
        && uid.starts_with("u_")
        && uid[2..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SendBoundedOutcome {
    Sent,
    ConnOverLimit,
    GlobalPoolFull,
    ChannelClosed,
}

pub struct SocialConnHandle {
    pub conn_id: u64,
    pub uid: String,
    pub device_id: String,
    pub peer_id: String,
    pub is_owner_dual: bool,
    pub subscribed: BTreeSet<String>,
    pub tx: mpsc::Sender<Vec<u8>>,
    pub queued_bytes: Arc<AtomicUsize>,
    pub kick_tx: Option<oneshot::Sender<()>>,
    pub range_sync_hits: Vec<Instant>,
}

pub struct AuthV2Success {
    pub is_owner_dual: bool,
    pub uid: String,
    pub device_id: String,
    pub owner_peer_id: String,
    pub owner_machine_id: String,
    pub owner_role: String,
    pub social_peer_id: String,
    pub social_platform: String,
    pub account_cert: AccountAdmissionCert,
    pub authorized_entities: Vec<String>,
    pub authorized_rooms: Vec<RoomSummary>,
    pub user_record: UserAccountRecord,
    pub quota_usage: crate::social_protocol::QuotaUsageRecord,
}

pub struct SocialService {
    pub storage: Arc<SocialStorage>,
    pub cluster: Arc<ClusterManager>,
    cluster_secret: String,
    authority: ClusterAuthorityKeys,
    mixed_rooms_enabled: bool,
    owner_retention_ms: i64,
    pub pre_auth_sem: Arc<Semaphore>,
    pub download_sem: Arc<Semaphore>,
    pub social_outbound_bytes: Arc<AtomicUsize>,
    conns: RwLock<BTreeMap<u64, SocialConnHandle>>,
    next_social_conn_id: std::sync::atomic::AtomicU64,
}

impl SocialService {
    pub fn new(
        storage: Arc<SocialStorage>,
        cluster: Arc<ClusterManager>,
        cluster_secret: String,
        owner_retention_days: u64,
        mixed_rooms_enabled: bool,
    ) -> Arc<Self> {
        let authority = derive_cluster_authority_keys(&cluster_secret);
        Arc::new(Self {
            storage,
            cluster,
            cluster_secret,
            authority,
            mixed_rooms_enabled,
            owner_retention_ms: (owner_retention_days as i64).saturating_mul(86_400_000),
            pre_auth_sem: Arc::new(Semaphore::new(SOCIAL_PRE_AUTH_CONNS)),
            download_sem: Arc::new(Semaphore::new(SOCIAL_DOWNLOAD_CONCURRENCY)),
            social_outbound_bytes: Arc::new(AtomicUsize::new(0)),
            conns: RwLock::new(BTreeMap::new()),
            next_social_conn_id: std::sync::atomic::AtomicU64::new(100_000),
        })
    }

    pub fn topology_ed25519_pk_hex(&self) -> String {
        hex::encode(self.authority.topology_ed_pk)
    }

    pub fn limits(&self) -> ServerLimitsV2 {
        let max_wire = self.storage.max_bundle_wire_bytes();
        ServerLimitsV2 {
            owner_retention_ms: self.owner_retention_ms,
            social_retention_ms: self.storage.retention_ms(),
            social_max_bundle_plain_bytes: max_wire.saturating_sub(64 * 1024),
            social_max_bundle_wire_bytes: max_wire,
            social_user_quota_bytes: self.storage.default_user_quota_bytes(),
            social_max_envelope_bytes: SOCIAL_MAX_ENVELOPE_BYTES,
            range_sync_max_fetch_ids: crate::social_protocol::SOCIAL_MAX_FETCH_IDS,
            range_sync_max_fetch_bytes: crate::social_protocol::SOCIAL_MAX_FETCH_BYTES,
        }
    }

    pub fn build_public_topology(&self, manifest: &ClusterManifest) -> PublicTopology {
        let mut nodes: Vec<PublicNodeDescriptor> = manifest
            .nodes
            .iter()
            .map(PublicNodeDescriptor::from)
            .collect();
        nodes.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        let body = json!({
            "epoch": manifest.epoch,
            "updated_at_ms": manifest.updated_at_ms,
            "nodes": nodes,
        });
        let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
        let msg = format!("CAT-PUB-TOPO-V2|{canonical}");
        let sig = ed25519_sign(&self.authority.topology_ed_seed, msg.as_bytes());
        PublicTopology {
            epoch: manifest.epoch,
            updated_at_ms: manifest.updated_at_ms,
            nodes,
            topology_sig_hex: hex::encode(sig),
        }
    }

    pub fn sign_account_admission_cert(
        &self,
        user: &UserAccountRecord,
        issued_device_id: &str,
    ) -> AccountAdmissionCert {
        let issued = user.created_at_ms;
        let body = json!({
            "v": 2,
            "uid": user.uid,
            "account_ed25519_pk": user.account_ed25519_pk,
            "account_x25519_pk": user.account_x25519_pk,
            "role": user.role,
            "issued_device_id": issued_device_id,
            "issued_at_ms": issued,
        });
        let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
        let sig = ed25519_sign(
            &self.authority.issuer_ed_seed,
            format!("CAT-ACCT-CERT-V2|{canonical}").as_bytes(),
        );
        AccountAdmissionCert {
            v: 2,
            uid: user.uid.clone(),
            account_ed25519_pk: user.account_ed25519_pk.clone(),
            account_x25519_pk: user.account_x25519_pk.clone(),
            role: user.role.clone(),
            issued_device_id: issued_device_id.to_string(),
            issued_at_ms: issued,
            issuer_sig_hex: hex::encode(sig),
        }
    }

    pub fn verify_account_admission_cert(&self, cert: &AccountAdmissionCert) -> bool {
        if cert.v != 2 || cert.issued_device_id.trim().is_empty() {
            return false;
        }
        let Ok(sig) = hex_to_array::<64>(&cert.issuer_sig_hex, "issuer_sig_hex") else {
            return false;
        };
        let body = json!({
            "v": cert.v,
            "uid": cert.uid,
            "account_ed25519_pk": cert.account_ed25519_pk,
            "account_x25519_pk": cert.account_x25519_pk,
            "role": cert.role,
            "issued_device_id": cert.issued_device_id,
            "issued_at_ms": cert.issued_at_ms,
        });
        let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
        ed25519_verify(
            &self.authority.issuer_ed_pk,
            format!("CAT-ACCT-CERT-V2|{canonical}").as_bytes(),
            &sig,
        )
    }

    pub fn sign_dm_grant_cert(&self, room_id: &str, u_min: &str, u_max: &str, now: i64) -> DmGrantCert {
        let body = json!({
            "v": 2,
            "room_id": room_id,
            "u_min": u_min,
            "u_max": u_max,
            "issued_at_ms": now,
        });
        let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
        let sig = ed25519_sign(
            &self.authority.issuer_ed_seed,
            format!("CAT-DM-GRANT-V2|{canonical}").as_bytes(),
        );
        DmGrantCert {
            v: 2,
            room_id: room_id.to_string(),
            u_min: u_min.to_string(),
            u_max: u_max.to_string(),
            issued_at_ms: now,
            issuer_sig_hex: hex::encode(sig),
        }
    }

    pub fn verify_dm_grant_cert(&self, cert: &DmGrantCert, now: i64) -> bool {
        if cert.v != 2 {
            return false;
        }
        if canonical_dm_id(&cert.u_min, &cert.u_max).as_deref() != Ok(cert.room_id.as_str()) {
            return false;
        }
        if now.saturating_sub(cert.issued_at_ms) > DM_GRANT_FRESHNESS_MS
            || cert.issued_at_ms > now.saturating_add(AUTH_TIMESTAMP_WINDOW_MS)
        {
            return false;
        }
        let Ok(sig) = hex_to_array::<64>(&cert.issuer_sig_hex, "dm_grant_sig") else {
            return false;
        };
        let body = json!({
            "v": cert.v,
            "room_id": cert.room_id,
            "u_min": cert.u_min,
            "u_max": cert.u_max,
            "issued_at_ms": cert.issued_at_ms,
        });
        let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
        ed25519_verify(
            &self.authority.issuer_ed_pk,
            format!("CAT-DM-GRANT-V2|{canonical}").as_bytes(),
            &sig,
        )
    }

    // ---- Authentication ----

    pub async fn authenticate_v2(
        self: &Arc<Self>,
        challenge: &str,
        auth: &ClientAuthV2,
    ) -> Result<AuthV2Success, (String, String)> {
        if auth.protocol != PROTOCOL_VERSION_V2 {
            return Err(("INVALID_PROTOCOL".into(), "expected CAT-RELAY-V2".into()));
        }
        let now = now_ms();
        if (now - auth.timestamp_ms).abs() > AUTH_TIMESTAMP_WINDOW_MS {
            return Err(("AUTH_TIMESTAMP_SKEW".into(), "timestamp outside ±300s window".into()));
        }
        if !verify_device_cert(&auth.device_cert) {
            return Err(("INVALID_DEVICE_CERT".into(), "device_cert verification failed".into()));
        }
        if !verify_auth_v2_user_sig(
            &auth.device_cert.device_ed25519_pk,
            challenge,
            &auth.device_cert.uid,
            &auth.device_cert.device_id,
            auth.timestamp_ms,
            &auth.device_sig_hex,
        ) {
            return Err(("INVALID_DEVICE_SIG".into(), "Ed25519 challenge signature failed".into()));
        }

        let uid = auth.device_cert.uid.clone();
        let device_id = auth.device_cert.device_id.clone();

        // Verify auth_mode credentials BEFORE exempting owner_dual_v2 from guest connection limits,
        // and enforce limits BEFORE mutating storage.
        let is_owner_dual = match auth.auth_mode.as_str() {
            "owner_dual_v2" => {
                if !matches!(auth.role.as_str(), "machine" | "owner_app" | "admin" | "cloud_peer") {
                    return Err(("INVALID_ROLE".into(), "invalid owner_dual_v2 role".into()));
                }
                let Some(hmac) = auth.cluster_hmac.as_deref() else {
                    return Err(("CLUSTER_HMAC_REQUIRED".into(), "missing cluster_hmac".into()));
                };
                if auth.peer_id.trim().is_empty() {
                    return Err(("INVALID_PEER_ID".into(), "peer_id required for owner_dual_v2".into()));
                }
                if !verify_auth_v2_cluster_hmac(
                    &self.cluster_secret,
                    challenge,
                    &auth.peer_id,
                    &auth.machine_id,
                    &auth.role,
                    auth.timestamp_ms,
                    hmac,
                ) {
                    return Err(("INVALID_CLUSTER_HMAC".into(), "cluster_hmac verification failed".into()));
                }
                true
            }
            "user_ed25519_v2" => false,
            other => {
                return Err((
                    "UNSUPPORTED_AUTH_MODE".into(),
                    format!("unsupported auth_mode '{other}'"),
                ));
            }
        };

        // Check connection limits symmetrically with register_social_conn:
        // - owner_dual_v2 is exempt from guest SOCIAL_MAX_CONNS_TOTAL/SOCIAL_MAX_CONNS_PER_UID
        //   (capped separately at OWNER_MAX_CONNS_PER_UID so multi-PC + Make-Before-Break never hits 6);
        // - guest/user_ed25519_v2 counts only non-owner connections against guest pool caps.
        {
            let guard = self.conns.read().await;
            if is_owner_dual {
                let owner_uid_conns = guard
                    .values()
                    .filter(|c| c.is_owner_dual && c.uid == uid)
                    .count();
                if owner_uid_conns >= OWNER_MAX_CONNS_PER_UID {
                    return Err(("UID_CONN_LIMIT".into(), "owner per-user connection limit reached".into()));
                }
            } else {
                let total_social = guard.values().filter(|c| !c.is_owner_dual).count();
                let guest_uid_conns = guard
                    .values()
                    .filter(|c| !c.is_owner_dual && c.uid == uid)
                    .count();
                if total_social >= SOCIAL_MAX_CONNS_TOTAL {
                    return Err(("SOCIAL_CONN_LIMIT".into(), "server social connection limit reached".into()));
                }
                if guest_uid_conns >= SOCIAL_MAX_CONNS_PER_UID {
                    return Err(("UID_CONN_LIMIT".into(), "per-user connection limit reached".into()));
                }
            }
        }

        if is_owner_dual {
            // Atomically bind owner_ed25519_pk on first owner_dual_v2 login
            let was_unset = self.storage.get_owner_ed25519_pk().ok().flatten().is_none();
            let bound = self
                .storage
                .bind_owner_identity_if_unset(&uid, &auth.device_cert.account_ed25519_pk)
                .map_err(|e| ("STORAGE_ERROR".into(), e))?;
            if !bound {
                return Err((
                    "OWNER_KEY_MISMATCH".into(),
                    "owner_dual_v2 account key does not match bound owner_ed25519_pk".into(),
                ));
            }
            if was_unset {
                self.record_and_replicate_op(
                    "bind_owner_pk",
                    json!({
                        "owner_uid": uid,
                        "owner_ed25519_pk": auth.device_cert.account_ed25519_pk,
                    }),
                    now,
                )
                .await;
            }
        }

        // Resolve or register user account
        let mut rebuilt_via_account_cert_for_device: Option<String> = None;
        let mut user_rec = match self.storage.get_user(&uid).map_err(|e| ("STORAGE_ERROR".into(), e))? {
            Some(u) => {
                if u.status != "active" {
                    return Err(("ACCOUNT_REVOKED".into(), format!("account status is {}", u.status)));
                }
                if !u.account_ed25519_pk.eq_ignore_ascii_case(&auth.device_cert.account_ed25519_pk) {
                    return Err(("ACCOUNT_KEY_MISMATCH".into(), "account public key mismatch".into()));
                }
                u
            }
            None => {
                if is_owner_dual {
                    let rec = UserAccountRecord {
                        uid: uid.clone(),
                        account_ed25519_pk: auth.device_cert.account_ed25519_pk.clone(),
                        account_x25519_pk: auth.device_cert.account_x25519_pk.clone(),
                        role: "owner".to_string(),
                        status: "active".to_string(),
                        allow_direct_add: true,
                        min_card_ver: 1,
                        show_online_presence: true,
                        send_read_receipts: true,
                        quota_policy: UserQuotaPolicy {
                            max_disk_bytes: self.storage.global_quota_bytes(),
                            max_bundle_plain_bytes: self
                                .storage
                                .max_bundle_wire_bytes()
                                .saturating_sub(64 * 1024),
                            max_bundle_wire_bytes: self.storage.max_bundle_wire_bytes(),
                            retention_days: crate::social_protocol::SOCIAL_DEFAULT_RETENTION_DAYS,
                        },
                        invited_by_tid: None,
                        created_at_ms: now,
                        updated_at_ms: now,
                    };
                    self.storage.upsert_user(&rec).map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    self.record_and_replicate_op("upsert_user", serde_json::to_value(&rec).unwrap(), now)
                        .await;
                    rec
                } else if let Some(ac) = &auth.account_cert {
                    // Self-verified AccountAdmissionCert idempotent rebuild after cloud switch:
                    // strictly binds account_x25519_pk AND issued_device_id (never allows arbitrary unknown device!)
                    if !self.verify_account_admission_cert(ac)
                        || ac.uid != uid
                        || !ac.account_ed25519_pk.eq_ignore_ascii_case(&auth.device_cert.account_ed25519_pk)
                        || !ac.account_x25519_pk.eq_ignore_ascii_case(&auth.device_cert.account_x25519_pk)
                    {
                        return Err(("INVALID_ACCOUNT_CERT".into(), "account_cert invalid".into()));
                    }
                    rebuilt_via_account_cert_for_device = Some(ac.issued_device_id.clone());
                    let rec = UserAccountRecord {
                        uid: uid.clone(),
                        account_ed25519_pk: ac.account_ed25519_pk.clone(),
                        account_x25519_pk: ac.account_x25519_pk.clone(),
                        role: ac.role.clone(),
                        status: "active".to_string(),
                        allow_direct_add: true,
                        min_card_ver: 1,
                        show_online_presence: true,
                        send_read_receipts: true,
                        quota_policy: UserQuotaPolicy {
                            max_disk_bytes: self.storage.default_user_quota_bytes(),
                            max_bundle_plain_bytes: self
                                .storage
                                .max_bundle_wire_bytes()
                                .saturating_sub(64 * 1024),
                            max_bundle_wire_bytes: self.storage.max_bundle_wire_bytes(),
                            retention_days: crate::social_protocol::SOCIAL_DEFAULT_RETENTION_DAYS,
                        },
                        invited_by_tid: None,
                        created_at_ms: ac.issued_at_ms,
                        updated_at_ms: now,
                    };
                    self.storage.upsert_user(&rec).map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    rec
                } else {
                    // First-time friend onboarding via admission ticket embedded in f1 card
                    if !self.storage.allow_new_friends().unwrap_or(true) {
                        return Err(("ADMISSION_PAUSED".into(), "new friend onboarding is paused".into()));
                    }
                    let Some(card_b64) = auth.admission_card_b64.as_deref() else {
                        return Err(("ADMISSION_REQUIRED".into(), "admission ticket required for new user".into()));
                    };
                    let owner_pk_hex = self
                        .storage
                        .get_owner_ed25519_pk()
                        .map_err(|e| ("STORAGE_ERROR".into(), e))?
                        .ok_or_else(|| ("OWNER_NOT_BOUND".into(), "owner identity not yet bound on relay".into()))?;
                    let owner_pk = hex_to_array::<32>(&owner_pk_hex, "owner_pk")
                        .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    let card_bytes = decode_b64_flexible(card_b64)
                        .map_err(|_| ("INVALID_ADMISSION_CARD".into(), "bad base64 admission_card_b64".into()))?;
                    let decoded = decode_friend_card_f1_bytes(&card_bytes, Some(&owner_pk))
                        .map_err(|e| ("INVALID_ADMISSION_CARD".into(), e))?;
                    let adm = decoded
                        .admission
                        .ok_or_else(|| ("ADMISSION_REQUIRED".into(), "card contains no admission ticket".into()))?;

                    // Anti-double-spend CAS against issuer_node_id
                    let adm_state = self
                        .cas_consume_admission(
                            &adm.tid,
                            &adm.issuer_node_id,
                            adm.max_uses,
                            adm.exp_sec,
                            &uid,
                            now,
                        )
                        .await?;

                    let rec = UserAccountRecord {
                        uid: uid.clone(),
                        account_ed25519_pk: auth.device_cert.account_ed25519_pk.clone(),
                        account_x25519_pk: auth.device_cert.account_x25519_pk.clone(),
                        role: "friend".to_string(),
                        status: "active".to_string(),
                        allow_direct_add: true,
                        min_card_ver: 1,
                        show_online_presence: true,
                        send_read_receipts: true,
                        quota_policy: UserQuotaPolicy {
                            max_disk_bytes: self.storage.default_user_quota_bytes(),
                            max_bundle_plain_bytes: self
                                .storage
                                .max_bundle_wire_bytes()
                                .saturating_sub(64 * 1024),
                            max_bundle_wire_bytes: self.storage.max_bundle_wire_bytes(),
                            retention_days: crate::social_protocol::SOCIAL_DEFAULT_RETENTION_DAYS,
                        },
                        invited_by_tid: Some(adm_state.tid.clone()),
                        created_at_ms: now,
                        updated_at_ms: now,
                    };
                    self.storage.upsert_user(&rec).map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    self.record_and_replicate_op("upsert_user", serde_json::to_value(&rec).unwrap(), now)
                        .await;
                    rec
                }
            }
        };

        // Device registration & revocation enforcement (block stolen-seed silent auto-enroll!)
        let existing_devices = self
            .storage
            .list_user_devices(&uid)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let mut recovery_alert_needed = false;
        match existing_devices.iter().find(|d| d.device_id == device_id) {
            Some(dev) => {
                if dev.revoked {
                    return Err(("DEVICE_REVOKED".into(), "device has been revoked".into()));
                }
                if !dev.cert.device_ed25519_pk.eq_ignore_ascii_case(&auth.device_cert.device_ed25519_pk) {
                    return Err(("DEVICE_KEY_MISMATCH".into(), "device public key mismatch".into()));
                }
                let _ = self.storage.touch_device_seen(&uid, &device_id, now);
            }
            None => {
                // Only truly brand-new admission (not AccountAdmissionCert cloud-switch) OR matching issued_device_id
                // may bypass enroll_token; AccountAdmissionCert with mismatched device_id MUST still enroll!
                let cert_matches_device = rebuilt_via_account_cert_for_device
                    .as_deref()
                    .map(|d| d == device_id)
                    .unwrap_or(false);
                let allow_first_device_bootstrap =
                    existing_devices.is_empty() && rebuilt_via_account_cert_for_device.is_none();
                if !allow_first_device_bootstrap && !cert_matches_device && !is_owner_dual {
                    if let Some(tok) = auth.device_enroll_token.as_deref() {
                        self.cas_consume_enroll_token(&uid, tok, now).await?;
                    } else if auth.recovery_enroll {
                        let Some(rsig) = auth.recovery_sig_hex.as_deref() else {
                            return Err(("RECOVERY_SIG_REQUIRED".into(), "missing recovery_sig_hex".into()));
                        };
                        if !verify_recovery_enroll_sig(
                            &user_rec.account_ed25519_pk,
                            challenge,
                            &uid,
                            &device_id,
                            auth.timestamp_ms,
                            rsig,
                        ) {
                            return Err(("RECOVERY_SIG_INVALID".into(), "invalid recovery_sig_hex".into()));
                        }
                        recovery_alert_needed = true;
                    } else {
                        return Err((
                            "DEVICE_ENROLL_REQUIRED".into(),
                            "unknown device requires device_enroll_token from an existing device or recovery_enroll".into(),
                        ));
                    }
                }
                let dev_rec = DeviceRecord {
                    uid: uid.clone(),
                    device_id: device_id.clone(),
                    cert: auth.device_cert.clone(),
                    revoked: false,
                    revoked_at_ms: None,
                    revocation_notice: None,
                    created_at_ms: now,
                    last_seen_ms: now,
                };
                self.storage
                    .upsert_device(&dev_rec)
                    .map_err(|e| ("DEVICE_ENROLL_FAILED".into(), e))?;
                // If rebuilt via AccountAdmissionCert only, don't broadcast a potentially stale device
                // record back over a revoked record on peer (monotonic merge also protects peers).
                if !cert_matches_device {
                    self.record_and_replicate_op(
                        "upsert_device",
                        serde_json::to_value(&dev_rec).unwrap(),
                        now,
                    )
                    .await;
                }
            }
        }

        if recovery_alert_needed {
            self.push_social_event_to_uid(
                &uid,
                "recovery_enroll_alert",
                json!({
                    "uid": uid,
                    "new_device_id": device_id,
                    "label": auth.device_cert.label,
                    "platform": auth.device_cert.platform,
                    "enrolled_at_ms": now,
                }),
                None,
            )
            .await;
        }

        // Refresh user record & authorized entities/rooms
        if let Ok(Some(fresh)) = self.storage.get_user(&uid) {
            user_rec = fresh;
        }
        let (authorized_entities, authorized_rooms) = self
            .list_authorized_rooms_for_uid(&uid, false)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let quota_usage = self.storage.get_quota_usage(&uid).unwrap_or_default();
        let account_cert = self.sign_account_admission_cert(&user_rec, &device_id);
        let social_peer_id = format!("{uid}:{device_id}");
        let social_platform = auth.device_cert.platform.clone();
        let (owner_peer_id, owner_machine_id, owner_role) = if is_owner_dual {
            (auth.peer_id.clone(), auth.machine_id.clone(), auth.role.clone())
        } else {
            (social_peer_id.clone(), social_platform.clone(), "user_device".to_string())
        };

        Ok(AuthV2Success {
            is_owner_dual,
            uid,
            device_id,
            owner_peer_id,
            owner_machine_id,
            owner_role,
            social_peer_id,
            social_platform,
            account_cert,
            authorized_entities,
            authorized_rooms,
            user_record: user_rec,
            quota_usage,
        })
    }

    pub async fn register_social_conn(
        &self,
        uid: String,
        device_id: String,
        peer_id: String,
        is_owner_dual: bool,
        subscribed: BTreeSet<String>,
        tx: mpsc::Sender<Vec<u8>>,
        queued_bytes: Arc<AtomicUsize>,
        kick_tx: Option<oneshot::Sender<()>>,
    ) -> Result<u64, (String, String)> {
        let mut guard = self.conns.write().await;
        if is_owner_dual {
            let owner_uid_conns = guard
                .values()
                .filter(|c| c.is_owner_dual && c.uid == uid)
                .count();
            if owner_uid_conns >= OWNER_MAX_CONNS_PER_UID {
                return Err((
                    "UID_CONN_LIMIT".into(),
                    "owner per-user connection limit reached".into(),
                ));
            }
        } else {
            let total_social = guard.values().filter(|c| !c.is_owner_dual).count();
            if total_social >= SOCIAL_MAX_CONNS_TOTAL {
                return Err((
                    "SOCIAL_CONN_LIMIT".into(),
                    "server social connection limit reached".into(),
                ));
            }
            let uid_conns = guard
                .values()
                .filter(|c| !c.is_owner_dual && c.uid == uid)
                .count();
            if uid_conns >= SOCIAL_MAX_CONNS_PER_UID {
                return Err((
                    "UID_CONN_LIMIT".into(),
                    "per-user connection limit reached".into(),
                ));
            }
        }
        let conn_id = self
            .next_social_conn_id
            .fetch_add(1, Ordering::Relaxed);
        let handle = SocialConnHandle {
            conn_id,
            uid,
            device_id,
            peer_id,
            is_owner_dual,
            subscribed,
            tx,
            queued_bytes,
            kick_tx,
            range_sync_hits: Vec::new(),
        };
        guard.insert(conn_id, handle);
        Ok(conn_id)
    }

    pub async fn unregister_social_conn(&self, conn_id: u64) -> Option<(String, String, String)> {
        self.conns
            .write()
            .await
            .remove(&conn_id)
            .map(|c| (c.uid, c.device_id, c.peer_id))
    }

    /// Atomically removes `conn_id` and returns whether another live social connection for the same
    /// `(uid, peer_id)` still exists, preventing Make-Before-Break offline flaps toward external friends.
    pub async fn unregister_social_conn_with_remaining(
        &self,
        conn_id: u64,
    ) -> Option<(String, String, String, bool)> {
        let mut guard = self.conns.write().await;
        let removed = guard.remove(&conn_id)?;
        let has_remaining = guard
            .values()
            .any(|c| c.uid == removed.uid && c.peer_id == removed.peer_id);
        Some((removed.uid, removed.device_id, removed.peer_id, has_remaining))
    }

    pub async fn check_range_sync_rate_limit(&self, conn_id: u64) -> bool {
        let mut guard = self.conns.write().await;
        let Some(conn) = guard.get_mut(&conn_id) else {
            return false;
        };
        if conn.is_owner_dual {
            return true;
        }
        let now = Instant::now();
        conn.range_sync_hits
            .retain(|t| now.duration_since(*t) < RANGE_SYNC_RATE_WINDOW);
        if conn.range_sync_hits.len() >= RANGE_SYNC_RATE_MAX {
            return false;
        }
        conn.range_sync_hits.push(now);
        true
    }

    pub async fn update_subscriptions(
        &self,
        conn_id: u64,
        uid: &str,
        req: SubscriptionsUpdateReq,
    ) -> SubscriptionsUpdateAck {
        let mut rejected = Vec::new();
        let mut added = Vec::new();
        for ent in req.add {
            if !is_social_entity(&ent) {
                rejected.push(RejectedSubscription {
                    entity: ent,
                    code: "NAMESPACE_FORBIDDEN".to_string(),
                });
                continue;
            }
            if self.can_read_social_entity(uid, &ent).unwrap_or(false) {
                added.push(ent);
            } else {
                rejected.push(RejectedSubscription {
                    entity: ent,
                    code: "FORBIDDEN".to_string(),
                });
            }
        }
        let mut guard = self.conns.write().await;
        let mut current = Vec::new();
        if let Some(c) = guard.get_mut(&conn_id) {
            for a in added {
                c.subscribed.insert(a);
            }
            for r in req.remove {
                if r != normalize_user_mailbox(uid) {
                    c.subscribed.remove(&r);
                }
            }
            current = c.subscribed.iter().cloned().collect();
        }
        SubscriptionsUpdateAck {
            req_id: req.req_id,
            subscribed_entities: current,
            rejected,
        }
    }

    // ---- ACL Helpers ----

    pub fn can_read_social_entity(&self, uid: &str, entity: &str) -> Result<bool, String> {
        if entity == normalize_user_mailbox(uid) || entity == uid {
            return Ok(true);
        }
        if entity.starts_with("dm:") || entity.starts_with("room:") {
            if let Some(mem) = self.storage.get_room_member(entity, uid)? {
                return Ok(mem.status == "active" && mem.can_read);
            }
        }
        Ok(false)
    }

    pub fn can_send_social_entity(&self, uid: &str, entity: &str) -> Result<(), (String, String)> {
        if entity == normalize_user_mailbox(uid) || entity == uid {
            return Ok(());
        }
        if !entity.starts_with("dm:") && !entity.starts_with("room:") {
            return Err(("NAMESPACE_FORBIDDEN".into(), "entity not in social namespace".into()));
        }
        let Some(room) = self
            .storage
            .get_room(entity)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?
        else {
            return Err(("NAMESPACE_FORBIDDEN".into(), "room not found".into()));
        };
        let Some(mem) = self
            .storage
            .get_room_member(entity, uid)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?
        else {
            return Err(("NAMESPACE_FORBIDDEN".into(), "not a member of room".into()));
        };
        if mem.status != "active" || !mem.can_send {
            return Err(("FORBIDDEN".into(), "member cannot send to room".into()));
        }
        if room.room_kind == "dm" {
            let members = self
                .storage
                .list_room_members(entity)
                .map_err(|e| ("STORAGE_ERROR".into(), e))?;
            for m in members {
                if m.member_id != uid {
                    if m.status != "active" {
                        return Err(("FRIEND_REMOVED".into(), "peer removed friendship".into()));
                    }
                    if self
                        .storage
                        .is_blocked(&m.member_id, uid)
                        .unwrap_or(false)
                    {
                        return Err((
                            "BLOCKED_BY_RECIPIENT".into(),
                            "recipient has blocked sender".into(),
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    pub fn list_authorized_rooms_for_uid(
        &self,
        uid: &str,
        include_blocked: bool,
    ) -> Result<(Vec<String>, Vec<RoomSummary>), String> {
        let mut entities = vec![normalize_user_mailbox(uid)];
        let mut summaries = Vec::new();
        let pairs = self.storage.list_rooms_for_uid(uid)?;
        for (room, my_mem) in pairs {
            if my_mem.status != "active" || !my_mem.can_read {
                continue;
            }
            let members = self.storage.list_room_members(&room.room_id)?;
            let mut peer_uid = None;
            let mut peer_ed = None;
            let mut peer_x = None;
            let mut blocked = false;
            if room.room_kind == "dm" {
                if let Some(other) = members.iter().find(|m| m.member_id != uid) {
                    peer_uid = Some(other.member_id.clone());
                    blocked = self.storage.is_blocked(uid, &other.member_id).unwrap_or(false);
                    if let Ok(Some(u)) = self.storage.get_user(&other.member_id) {
                        peer_ed = Some(u.account_ed25519_pk);
                        peer_x = Some(u.account_x25519_pk);
                    }
                }
            }
            if blocked && !include_blocked {
                continue;
            }
            entities.push(room.room_id.clone());
            summaries.push(RoomSummary {
                room_id: room.room_id,
                room_kind: room.room_kind,
                peer_uid,
                peer_ed25519_pk: peer_ed,
                peer_x25519_pk: peer_x,
                members_count: members.iter().filter(|m| m.status == "active").count(),
                key_epoch: room.key_epoch,
                blocked,
                status: my_mem.status,
                updated_at_ms: room.updated_at_ms,
            });
        }
        Ok((entities, summaries))
    }

    pub fn expected_uids_for_room(&self, room_id: &str, uploader_uid: &str) -> Result<Vec<String>, String> {
        if room_id == normalize_user_mailbox(uploader_uid) || room_id == uploader_uid {
            return Ok(vec![uploader_uid.to_string()]);
        }
        let members = self.storage.list_room_members(room_id)?;
        let mut uids: Vec<String> = members
            .into_iter()
            .filter(|m| m.status == "active" && m.member_kind == "human")
            .map(|m| m.owner_uid)
            .collect();
        if !uids.iter().any(|u| u == uploader_uid) {
            uids.push(uploader_uid.to_string());
        }
        uids.sort();
        uids.dedup();
        Ok(uids)
    }

    pub fn get_user_quota_limit(&self, uid: &str) -> u64 {
        self.storage
            .get_user(uid)
            .ok()
            .flatten()
            .map(|u| u.quota_policy.max_disk_bytes)
            .unwrap_or_else(|| self.storage.default_user_quota_bytes())
    }

    pub async fn maybe_emit_quota_warning(&self, uid: &str, quota_limit: u64) {
        if quota_limit == 0 {
            return;
        }
        let Ok(usage) = self.storage.get_quota_usage(uid) else {
            return;
        };
        let used = usage.total_bytes();
        if used.saturating_mul(100) >= quota_limit.saturating_mul(80) {
            let percent = ((used as u128).saturating_mul(100) / (quota_limit as u128)).min(100) as u64;
            self.push_social_event_to_uid(
                uid,
                "quota_warning",
                json!({
                    "uid": uid,
                    "used_bytes": used,
                    "limit_bytes": quota_limit,
                    "percent": percent,
                }),
                None,
            )
            .await;
        }
    }

    pub async fn count_guest_connections(&self, uid: &str) -> (usize, usize) {
        let guard = self.conns.read().await;
        let total = guard.values().filter(|c| !c.is_owner_dual).count();
        let per_uid = guard
            .values()
            .filter(|c| !c.is_owner_dual && c.uid == uid)
            .count();
        (total, per_uid)
    }

    pub async fn send_bounded_to_guest(
        &self,
        conn_id: u64,
        tx: &mpsc::Sender<Vec<u8>>,
        conn_qb: &AtomicUsize,
        frame: Vec<u8>,
    ) -> bool {
        let len = frame.len();
        match self.try_reserve_social_outbound(conn_qb, len) {
            SendBoundedOutcome::Sent => {}
            SendBoundedOutcome::ConnOverLimit => {
                self.kick_conn_id(conn_id).await;
                return false;
            }
            SendBoundedOutcome::GlobalPoolFull | SendBoundedOutcome::ChannelClosed => {
                return false;
            }
        }
        match tx.try_send(frame) {
            Ok(()) => true,
            Err(_) => {
                self.release_social_outbound(conn_qb, len);
                self.kick_conn_id(conn_id).await;
                false
            }
        }
    }

    pub fn try_reserve_social_outbound(&self, conn_qb: &AtomicUsize, len: usize) -> SendBoundedOutcome {
        if conn_qb
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                let next = cur.saturating_add(len);
                (next <= SOCIAL_SINGLE_CONN_OUTBOUND_BYTES).then_some(next)
            })
            .is_err()
        {
            return SendBoundedOutcome::ConnOverLimit;
        }
        if self
            .social_outbound_bytes
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |g| {
                let next = g.saturating_add(len);
                (next <= SOCIAL_OUTBOUND_POOL_BYTES).then_some(next)
            })
            .is_err()
        {
            let _ = conn_qb.fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                Some(cur.saturating_sub(len))
            });
            return SendBoundedOutcome::GlobalPoolFull;
        }
        SendBoundedOutcome::Sent
    }

    pub fn release_social_outbound(&self, conn_qb: &AtomicUsize, len: usize) {
        let _ = conn_qb.fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
            Some(cur.saturating_sub(len))
        });
        let _ = self
            .social_outbound_bytes
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |g| {
                Some(g.saturating_sub(len))
            });
    }

    // ---- 0x50 SOCIAL_CONTROL (All 12 Actions) ----

    pub async fn handle_social_control(
        self: &Arc<Self>,
        conn_id: u64,
        uid: &str,
        device_id: &str,
        req: SocialControlReq,
    ) -> SocialControlRes {
        let req_id = req.req_id;
        let action = req.action;
        let params = req.params;
        let now = now_ms();

        match action.as_str() {
            "list_rooms" => {
                let include_blocked = params
                    .get("include_blocked")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                match self.list_authorized_rooms_for_uid(uid, include_blocked) {
                    Ok((_, rooms)) => SocialControlRes::ok(req_id, action, json!({ "rooms": rooms })),
                    Err(e) => SocialControlRes::err(req_id, action, "STORAGE_ERROR", e),
                }
            }

            "open_dm" => {
                // Fast self-verified DmGrantCert path for seamless cloud-switch before anti-entropy catches up.
                // Enforces 24h freshness, active peer check, block check, and strictly forbids resurrecting removed DMs!
                if let Some(grant_val) = params.get("dm_grant_cert") {
                    if let Ok(grant) = serde_json::from_value::<DmGrantCert>(grant_val.clone()) {
                        if self.verify_dm_grant_cert(&grant, now)
                            && (grant.u_min == uid || grant.u_max == uid)
                        {
                            let peer_uid = if grant.u_min == uid {
                                grant.u_max.clone()
                            } else {
                                grant.u_min.clone()
                            };
                            let peer_user = self.storage.get_user(&peer_uid).ok().flatten();
                            if let Some(ref pu) = peer_user {
                                if pu.status != "active" {
                                    return SocialControlRes::err(
                                        req_id,
                                        action,
                                        "TARGET_REVOKED",
                                        "target user account is not active",
                                    );
                                }
                            }
                            if self.storage.is_blocked(&peer_uid, uid).unwrap_or(false) {
                                return SocialControlRes::err(
                                    req_id,
                                    action,
                                    "BLOCKED_BY_RECIPIENT",
                                    "target user blocked you",
                                );
                            }
                            let existing_room = self.storage.get_room(&grant.room_id).ok().flatten();
                            let room = if let Some(existing) = existing_room {
                                let existing_members =
                                    self.storage.list_room_members(&grant.room_id).unwrap_or_default();
                                if existing_members.iter().any(|m| m.status != "active") {
                                    return SocialControlRes::err(
                                        req_id,
                                        action,
                                        "FRIEND_REMOVED",
                                        "cannot resurrect removed dm via cached dm_grant_cert",
                                    );
                                }
                                existing
                            } else {
                                let room = RoomRecord {
                                    room_id: grant.room_id.clone(),
                                    room_kind: "dm".to_string(),
                                    owner_uid: grant.u_min.clone(),
                                    key_epoch: 1,
                                    max_members: 2,
                                    created_at_ms: grant.issued_at_ms,
                                    updated_at_ms: grant.issued_at_ms,
                                };
                                let members = vec![
                                    RoomMemberRecord {
                                        room_id: grant.room_id.clone(),
                                        member_id: grant.u_min.clone(),
                                        member_kind: "human".to_string(),
                                        owner_uid: grant.u_min.clone(),
                                        role: "member".to_string(),
                                        can_send: true,
                                        can_read: true,
                                        status: "active".to_string(),
                                        joined_at_ms: grant.issued_at_ms,
                                        updated_at_ms: grant.issued_at_ms,
                                    },
                                    RoomMemberRecord {
                                        room_id: grant.room_id.clone(),
                                        member_id: grant.u_max.clone(),
                                        member_kind: "human".to_string(),
                                        owner_uid: grant.u_max.clone(),
                                        role: "member".to_string(),
                                        can_send: true,
                                        can_read: true,
                                        status: "active".to_string(),
                                        joined_at_ms: grant.issued_at_ms,
                                        updated_at_ms: grant.issued_at_ms,
                                    },
                                ];
                                if let Err(e) = self.storage.upsert_room_with_members(&room, &members) {
                                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                                }
                                room
                            };
                            self.auto_subscribe_uid_to_entity(uid, &grant.room_id).await;
                            return SocialControlRes::ok(
                                req_id,
                                action,
                                json!({
                                    "room_id": grant.room_id,
                                    "peer_uid": peer_uid,
                                    "peer_ed_pk": peer_user.as_ref().map(|u| u.account_ed25519_pk.clone()).unwrap_or_default(),
                                    "peer_x_pk": peer_user.as_ref().map(|u| u.account_x25519_pk.clone()).unwrap_or_default(),
                                    "key_epoch": room.key_epoch,
                                    "dm_grant_cert": grant,
                                }),
                            );
                        }
                    }
                }
                let Some(card_b64) = params.get("card_bytes_b64").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing card_bytes_b64");
                };
                let Ok(card_bytes) = decode_b64_flexible(card_b64) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "bad base64 card_bytes_b64");
                };
                let decoded = match decode_friend_card_f1_bytes(&card_bytes, None) {
                    Ok(d) => d,
                    Err(e) => return SocialControlRes::err(req_id, action, "CARD_INVALID", e),
                };
                let target_uid = decoded.uid.clone();
                if let Some(explicit) = params.get("target_uid").and_then(|v| v.as_str()) {
                    if explicit != target_uid {
                        return SocialControlRes::err(req_id, action, "TARGET_MISMATCH", "target_uid does not match card");
                    }
                }
                if target_uid == uid {
                    return SocialControlRes::err(req_id, action, "SELF_DM_FORBIDDEN", "cannot open dm with self");
                }
                if !decoded.reusable && decoded.card_exp_sec == 0 {
                    return SocialControlRes::err(
                        req_id,
                        action,
                        "CARD_INVALID",
                        "single-use friend card must carry non-zero expiration",
                    );
                }
                if decoded.card_exp_sec > 0 && (now / 1000) > (decoded.card_exp_sec as i64) {
                    return SocialControlRes::err(req_id, action, "CARD_EXPIRED", "friend card expired");
                }
                // Check target user exists, active, and card pubkey matches registered account
                let target_user = match self.storage.get_user(&target_uid) {
                    Ok(Some(u)) if u.status == "active" => u,
                    Ok(_) => {
                        return SocialControlRes::err(req_id, action, "TARGET_NOT_FOUND", "target user not registered");
                    }
                    Err(e) => return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e),
                };
                if !decoded
                    .account_ed25519_pk
                    .eq_ignore_ascii_case(&target_user.account_ed25519_pk)
                {
                    return SocialControlRes::err(
                        req_id,
                        action,
                        "CARD_KEY_MISMATCH",
                        "friend card public key does not match target user",
                    );
                }
                // Mandatory order: 1. block check -> 2. cid check (read-only) -> 3. card_ver -> 4. allow_direct_add -> consume
                if self.storage.is_blocked(&target_uid, uid).unwrap_or(false) {
                    return SocialControlRes::err(req_id, action, "BLOCKED_BY_RECIPIENT", "target user blocked you");
                }
                if let Err(e) = self.storage.check_card_usage_status(
                    &target_uid,
                    &decoded.cid,
                    decoded.reusable,
                    uid,
                ) {
                    return SocialControlRes::err(req_id, action, e.clone(), e);
                }
                if decoded.card_ver < target_user.min_card_ver {
                    return SocialControlRes::err(req_id, action, "CARD_VERSION_REVOKED", "card_ver older than min_card_ver");
                }
                if !target_user.allow_direct_add && decoded.reusable {
                    return SocialControlRes::err(req_id, action, "DIRECT_ADD_DISABLED", "target disabled reusable direct add");
                }
                let card_st = match self.storage.consume_card_usage(
                    &target_uid,
                    &decoded.cid,
                    decoded.reusable,
                    uid,
                    now,
                ) {
                    Ok(s) => s,
                    Err(e) => return SocialControlRes::err(req_id, action, e.clone(), e),
                };
                self.record_and_replicate_op("upsert_card_usage", serde_json::to_value(&card_st).unwrap(), now)
                    .await;

                let room_id = match canonical_dm_id(uid, &target_uid) {
                    Ok(r) => r,
                    Err(e) => return SocialControlRes::err(req_id, action, "INVALID_DM_PAIR", e),
                };
                let (u_min, u_max) = if uid < target_uid.as_str() {
                    (uid.to_string(), target_uid.clone())
                } else {
                    (target_uid.clone(), uid.to_string())
                };
                let existing_room = self.storage.get_room(&room_id).ok().flatten();
                let prev_member_ts = self
                    .storage
                    .list_room_members(&room_id)
                    .unwrap_or_default()
                    .iter()
                    .map(|m| m.updated_at_ms)
                    .max()
                    .unwrap_or(0);
                let member_ts = now.max(prev_member_ts.saturating_add(1));
                let room = existing_room.unwrap_or(RoomRecord {
                    room_id: room_id.clone(),
                    room_kind: "dm".to_string(),
                    owner_uid: u_min.clone(),
                    key_epoch: 1,
                    max_members: 2,
                    created_at_ms: now,
                    updated_at_ms: member_ts,
                });
                let members = vec![
                    RoomMemberRecord {
                        room_id: room_id.clone(),
                        member_id: u_min.clone(),
                        member_kind: "human".to_string(),
                        owner_uid: u_min.clone(),
                        role: "member".to_string(),
                        can_send: true,
                        can_read: true,
                        status: "active".to_string(),
                        joined_at_ms: now,
                        updated_at_ms: member_ts,
                    },
                    RoomMemberRecord {
                        room_id: room_id.clone(),
                        member_id: u_max.clone(),
                        member_kind: "human".to_string(),
                        owner_uid: u_max.clone(),
                        role: "member".to_string(),
                        can_send: true,
                        can_read: true,
                        status: "active".to_string(),
                        joined_at_ms: now,
                        updated_at_ms: member_ts,
                    },
                ];
                if let Err(e) = self.storage.upsert_room_with_members(&room, &members) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.record_and_replicate_op(
                    "upsert_room",
                    json!({ "room": room, "members": members }),
                    now,
                )
                .await;

                // Auto-subscribe all live connections of both users & push dm_opened event
                self.auto_subscribe_uid_to_entity(uid, &room_id).await;
                self.auto_subscribe_uid_to_entity(&target_uid, &room_id).await;
                let caller_user = self.storage.get_user(uid).ok().flatten();
                self.push_social_event_to_uid(
                    &target_uid,
                    "dm_opened",
                    json!({
                        "room_id": room_id,
                        "peer_uid": uid,
                        "peer_ed_pk": caller_user.as_ref().map(|u| u.account_ed25519_pk.clone()).unwrap_or_default(),
                        "peer_x_pk": caller_user.as_ref().map(|u| u.account_x25519_pk.clone()).unwrap_or_default(),
                        "key_epoch": room.key_epoch,
                        "opened_at_ms": now,
                    }),
                    None,
                )
                .await;
                self.push_social_event_to_uid(
                    uid,
                    "dm_opened",
                    json!({
                        "room_id": room_id,
                        "peer_uid": target_uid,
                        "peer_ed_pk": target_user.account_ed25519_pk,
                        "peer_x_pk": target_user.account_x25519_pk,
                        "peer_name": decoded.display_name,
                        "key_epoch": room.key_epoch,
                        "opened_at_ms": now,
                    }),
                    Some(conn_id),
                )
                .await;

                let dm_grant = self.sign_dm_grant_cert(&room_id, &u_min, &u_max, now);
                SocialControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "room_id": room_id,
                        "peer_uid": target_uid,
                        "peer_ed_pk": target_user.account_ed25519_pk,
                        "peer_x_pk": target_user.account_x25519_pk,
                        "peer_name": decoded.display_name,
                        "key_epoch": room.key_epoch,
                        "dm_grant_cert": dm_grant,
                    }),
                )
            }

            "block_user" => {
                let Some(target_uid) = params.get("target_uid").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing target_uid");
                };
                if !is_valid_uid(target_uid) || target_uid == uid {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "invalid target_uid");
                }
                let blocked = params.get("blocked").and_then(|v| v.as_bool()).unwrap_or(true);
                let rec = BlockRecord {
                    blocker_uid: uid.to_string(),
                    blocked_uid: target_uid.to_string(),
                    blocked,
                    updated_at_ms: now,
                };
                if let Err(e) = self.storage.set_block(&rec) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                if blocked {
                    if let Ok(room_id) = canonical_dm_id(uid, target_uid) {
                        self.unsubscribe_uid_from_entity(uid, &room_id).await;
                    }
                }
                self.record_and_replicate_op("set_block", serde_json::to_value(&rec).unwrap(), now)
                    .await;
                SocialControlRes::ok(req_id, action, json!({ "target_uid": target_uid, "blocked": blocked }))
            }

            "remove_friend" => {
                let Some(target_uid) = params.get("target_uid").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing target_uid");
                };
                if !is_valid_uid(target_uid) || target_uid == uid {
                    return SocialControlRes::err(req_id, action, "INVALID_DM_PAIR", "invalid target_uid");
                }
                let Ok(room_id) = canonical_dm_id(uid, target_uid) else {
                    return SocialControlRes::err(req_id, action, "INVALID_DM_PAIR", "invalid target_uid");
                };
                let Some(room) = self.storage.get_room(&room_id).ok().flatten() else {
                    return SocialControlRes::err(req_id, action, "ROOM_NOT_FOUND", "dm not found");
                };
                let mut members = self.storage.list_room_members(&room_id).unwrap_or_default();
                let mut prev_ts = now;
                for m in &members {
                    prev_ts = prev_ts.max(m.updated_at_ms);
                }
                let leave_ts = now.max(prev_ts);
                for m in &mut members {
                    if m.member_id == uid {
                        m.status = "left".to_string();
                        m.can_send = false;
                        m.can_read = false;
                        m.updated_at_ms = leave_ts;
                    }
                }
                if let Err(e) = self.storage.upsert_room_with_members(&room, &members) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.unsubscribe_uid_from_entity(uid, &room_id).await;
                // Revoke single-use cards in BOTH directions so neither side can replay the old card
                for (card_owner, card_caller) in [(uid, target_uid), (target_uid, uid)] {
                    if let Ok(revoked_cards) =
                        self.storage.revoke_single_use_cards_between(card_owner, card_caller, now)
                    {
                        for cst in revoked_cards {
                            self.record_and_replicate_op(
                                "upsert_card_usage",
                                serde_json::to_value(&cst).unwrap(),
                                now,
                            )
                            .await;
                        }
                    }
                }
                self.record_and_replicate_op(
                    "upsert_room",
                    json!({ "room": room, "members": members }),
                    now,
                )
                .await;
                SocialControlRes::ok(req_id, action, json!({ "room_id": room_id, "target_uid": target_uid, "status": "left" }))
            }

            "get_peer_devices" => {
                let Some(target_uid) = params.get("target_uid").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing target_uid");
                };
                if !self.storage.shares_active_unblocked_room(uid, target_uid).unwrap_or(false) {
                    return SocialControlRes::err(req_id, action, "FORBIDDEN", "not sharing an active unblocked room");
                }
                match self.storage.list_user_devices(target_uid) {
                    Ok(devs) => {
                        let active: Vec<DeviceCert> = devs
                            .iter()
                            .filter(|d| !d.revoked)
                            .map(|d| d.cert.clone())
                            .collect();
                        let revoked: Vec<serde_json::Value> = devs
                            .iter()
                            .filter(|d| d.revoked)
                            .map(|d| {
                                json!({
                                    "device_id": d.device_id,
                                    "revoked_at_ms": d.revoked_at_ms.unwrap_or(d.last_seen_ms),
                                    "owner_sig_hex": d.revocation_notice.as_ref().map(|n| n.owner_sig_hex.clone()),
                                })
                            })
                            .collect();
                        SocialControlRes::ok(
                            req_id,
                            action,
                            json!({ "target_uid": target_uid, "devices": active, "revoked_devices": revoked }),
                        )
                    }
                    Err(e) => SocialControlRes::err(req_id, action, "STORAGE_ERROR", e),
                }
            }

            "authorize_new_device" => {
                let ttl_sec = params
                    .get("ttl_sec")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(300)
                    .clamp(30, 600);
                let label_hint = params
                    .get("label_hint")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if let Some(ref lh) = label_hint {
                    if lh.len() > 128 {
                        return SocialControlRes::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            "label_hint exceeds 128 bytes",
                        );
                    }
                }
                let token = format!("enr_{}", random_hex(16));
                let rec = EnrollTokenRecord {
                    token: token.clone(),
                    uid: uid.to_string(),
                    created_by_device: device_id.to_string(),
                    issuer_node_id: self.cluster.node_id().to_string(),
                    label_hint,
                    expires_at_ms: now.saturating_add((ttl_sec as i64) * 1000),
                    consumed: false,
                    created_at_ms: now,
                };
                if let Err(e) = self.storage.save_enroll_token(&rec) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.record_and_replicate_op("save_enroll_token", serde_json::to_value(&rec).unwrap(), now)
                    .await;
                SocialControlRes::ok(
                    req_id,
                    action,
                    json!({ "device_enroll_token": token, "expires_at_ms": rec.expires_at_ms }),
                )
            }

            "list_devices" => match self.storage.list_user_devices(uid) {
                Ok(devs) => {
                    let online_ids: BTreeSet<String> = {
                        let guard = self.conns.read().await;
                        guard
                            .values()
                            .filter(|c| c.uid == uid)
                            .map(|c| c.device_id.clone())
                            .collect()
                    };
                    let list: Vec<serde_json::Value> = devs
                        .into_iter()
                        .map(|d| {
                            json!({
                                "device_id": d.device_id,
                                "device_ed25519_pk": d.cert.device_ed25519_pk,
                                "label": d.cert.label,
                                "platform": d.cert.platform,
                                "issued_at_ms": d.cert.issued_at_ms,
                                "last_seen_ms": d.last_seen_ms,
                                "online": online_ids.contains(&d.device_id),
                                "revoked": d.revoked,
                                "cert": d.cert,
                            })
                        })
                        .collect();
                    SocialControlRes::ok(req_id, action, json!({ "devices": list }))
                }
                Err(e) => SocialControlRes::err(req_id, action, "STORAGE_ERROR", e),
            },

            "revoke_device" => {
                let Some(target_dev) = params.get("device_id").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing device_id");
                };
                let notice: DeviceRevocationNotice = match params
                    .get("revocation_notice")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                {
                    Some(n) => n,
                    None => {
                        return SocialControlRes::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            "missing valid revocation_notice",
                        );
                    }
                };
                let Ok(Some(user)) = self.storage.get_user(uid) else {
                    return SocialControlRes::err(req_id, action, "USER_NOT_FOUND", "user not found");
                };
                if notice.uid != uid
                    || notice.device_id != target_dev
                    || !verify_device_revocation_notice(&notice, &user.account_ed25519_pk)
                {
                    return SocialControlRes::err(
                        req_id,
                        action,
                        "INVALID_REVOCATION_SIG",
                        "revocation_notice signature invalid",
                    );
                }
                let Ok(Some(mut dev_rec)) = self.storage.get_device(uid, target_dev) else {
                    return SocialControlRes::err(req_id, action, "DEVICE_NOT_FOUND", "device not found");
                };
                dev_rec.revoked = true;
                dev_rec.revoked_at_ms = Some(notice.revoked_at_ms);
                dev_rec.revocation_notice = Some(notice.clone());
                if let Err(e) = self.storage.upsert_device(&dev_rec) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.record_and_replicate_op(
                    "upsert_device",
                    serde_json::to_value(&dev_rec).unwrap(),
                    now,
                )
                .await;
                self.kick_device(uid, target_dev).await;
                self.broadcast_device_revoked_to_peers(&notice).await;
                SocialControlRes::ok(req_id, action, json!({ "device_id": target_dev, "revoked": true }))
            }

            "update_privacy" => {
                let Ok(Some(mut user)) = self.storage.get_user(uid) else {
                    return SocialControlRes::err(req_id, action, "USER_NOT_FOUND", "user not found");
                };
                let prev_show_presence = user.show_online_presence;
                if let Some(v) = params.get("allow_direct_add").and_then(|v| v.as_bool()) {
                    user.allow_direct_add = v;
                }
                if let Some(v) = params.get("min_card_ver") {
                    let Some(vu) = v.as_u64() else {
                        return SocialControlRes::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            "min_card_ver must be a positive integer",
                        );
                    };
                    let Ok(v32) = u32::try_from(vu) else {
                        return SocialControlRes::err(
                            req_id,
                            action,
                            "INVALID_PARAMS",
                            "min_card_ver exceeds u32::MAX",
                        );
                    };
                    user.min_card_ver = v32.max(user.min_card_ver);
                }
                if let Some(v) = params.get("show_online_presence").and_then(|v| v.as_bool()) {
                    user.show_online_presence = v;
                }
                if let Some(v) = params.get("send_read_receipts").and_then(|v| v.as_bool()) {
                    user.send_read_receipts = v;
                }
                user.updated_at_ms = now;
                if let Err(e) = self.storage.upsert_user(&user) {
                    return SocialControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.record_and_replicate_op("upsert_user", serde_json::to_value(&user).unwrap(), now)
                    .await;
                if prev_show_presence && !user.show_online_presence {
                    let dev_platform = self
                        .storage
                        .get_device(uid, device_id)
                        .ok()
                        .flatten()
                        .map(|d| d.cert.platform)
                        .unwrap_or_else(|| "unknown".to_string());
                    self.broadcast_social_presence_inner(
                        uid,
                        &format!("{uid}:{device_id}"),
                        &dev_platform,
                        false,
                        true,
                    )
                    .await;
                }
                SocialControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "allow_direct_add": user.allow_direct_add,
                        "min_card_ver": user.min_card_ver,
                        "show_online_presence": user.show_online_presence,
                        "send_read_receipts": user.send_read_receipts,
                    }),
                )
            }

            "propose_rekey" => {
                let Some(room_id) = params.get("room_id").and_then(|v| v.as_str()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing room_id");
                };
                let Some(expected_epoch) = params.get("expected_epoch").and_then(|v| v.as_u64()) else {
                    return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "missing expected_epoch");
                };
                let wrapped_keys: Vec<KeyWrapV2> = match params
                    .get("wrapped_keys")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                {
                    Some(list) => list,
                    None => {
                        return SocialControlRes::err(req_id, action, "INVALID_PARAMS", "invalid wrapped_keys");
                    }
                };
                if let Err((code, msg)) = self.can_send_social_entity(uid, room_id) {
                    return SocialControlRes::err(req_id, action, code, msg);
                }
                let active_uids: BTreeSet<String> = self
                    .storage
                    .list_room_members(room_id)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|m| m.status == "active" && m.member_kind == "human")
                    .map(|m| m.owner_uid)
                    .collect();
                if wrapped_keys.is_empty() || wrapped_keys.len() > active_uids.len() {
                    return SocialControlRes::err(
                        req_id,
                        action,
                        "INVALID_WRAPPED_KEYS",
                        "wrapped_keys must be non-empty and bounded by active human room members",
                    );
                }
                let Some(caller_dev) = self.storage.get_device(uid, device_id).ok().flatten() else {
                    return SocialControlRes::err(req_id, action, "DEVICE_NOT_FOUND", "caller device not found");
                };
                let Ok(caller_dev_pk) =
                    hex_to_array::<32>(&caller_dev.cert.device_ed25519_pk, "device_ed25519_pk")
                else {
                    return SocialControlRes::err(req_id, action, "DEVICE_KEY_INVALID", "invalid device pubkey");
                };
                let next_epoch = expected_epoch.saturating_add(1);
                let mut seen_recipients = BTreeSet::new();
                for wk in &wrapped_keys {
                    if wk.v != 2
                        || wk.room_id != room_id
                        || wk.sender_uid != uid
                        || wk.new_epoch != next_epoch
                        || !active_uids.contains(&wk.recipient_uid)
                        || !seen_recipients.insert(wk.recipient_uid.clone())
                    {
                        return SocialControlRes::err(
                            req_id,
                            action,
                            "INVALID_WRAPPED_KEYS",
                            "wrapped_key room/sender/epoch/recipient mismatch or duplicate",
                        );
                    }
                    if let Err(e) = verify_key_wrap_v2_sig(wk, &caller_dev_pk) {
                        return SocialControlRes::err(req_id, action, "INVALID_KEY_WRAP_SIG", e);
                    }
                }
                let updated = match self
                    .cas_rekey_room(room_id, expected_epoch, uid, &wrapped_keys, now)
                    .await
                {
                    Ok(r) => r,
                    Err((code, msg)) => return SocialControlRes::err(req_id, action, code, msg),
                };
                for wk in &wrapped_keys {
                    self.push_social_event_to_uid(
                        &wk.recipient_uid,
                        "rekey_committed",
                        json!({
                            "room_id": room_id,
                            "new_epoch": updated.key_epoch,
                            "sender_uid": uid,
                            "wrapped_key": wk,
                            "committed_at_ms": now,
                        }),
                        None,
                    )
                    .await;
                }
                SocialControlRes::ok(
                    req_id,
                    action,
                    json!({ "room_id": room_id, "new_epoch": updated.key_epoch }),
                )
            }

            "get_quota" => {
                let usage = self.storage.get_quota_usage(uid).unwrap_or_default();
                let policy = self
                    .storage
                    .get_user(uid)
                    .ok()
                    .flatten()
                    .map(|u| u.quota_policy)
                    .unwrap_or_default();
                SocialControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "user_used_bytes": usage.total_bytes(),
                        "msg_bytes": usage.msg_bytes,
                        "bundle_bytes": usage.bundle_bytes,
                        "user_quota_bytes": policy.max_disk_bytes,
                        "max_bundle_plain_bytes": policy.max_bundle_plain_bytes,
                        "max_bundle_wire_bytes": policy.max_bundle_wire_bytes,
                        "retention_ms": self.storage.retention_ms(),
                    }),
                )
            }

            "room_manage" => {
                if !self.mixed_rooms_enabled {
                    return SocialControlRes::err(
                        req_id,
                        action,
                        "FEATURE_DISABLED",
                        "mixed_group rooms are reserved for Phase 2 and disabled in v2.0.0",
                    );
                }
                SocialControlRes::err(req_id, action, "NOT_IMPLEMENTED", "phase 2 mixed_group hook")
            }

            other => {
                let msg = format!("unsupported social action '{other}'");
                SocialControlRes::err(req_id, action, "UNKNOWN_SOCIAL_ACTION", msg)
            }
        }
    }

    // ---- Fanout, Presence, Topology & Kicking ----

    pub async fn fanout_social_envelope(&self, env: &RelayEnvelope, exclude_conn_id: Option<u64>) {
        let Ok(frame) = encode_json_frame(FRAME_RELAY_ENVELOPE, env) else {
            return;
        };
        let mut to_kick = Vec::new();
        {
            let guard = self.conns.read().await;
            for (cid, conn) in guard.iter() {
                if Some(*cid) == exclude_conn_id {
                    continue;
                }
                if conn.subscribed.contains(&env.target_entity) {
                    let res = self.try_send_bounded(conn, frame.clone());
                    // Never kick OwnerDual or healthy connections when only the global pool is momentarily full
                    if !conn.is_owner_dual
                        && matches!(
                            res,
                            SendBoundedOutcome::ConnOverLimit | SendBoundedOutcome::ChannelClosed
                        )
                    {
                        to_kick.push(*cid);
                    }
                }
            }
        }
        for cid in to_kick {
            self.kick_conn_id(cid).await;
        }
    }

    pub async fn fanout_social_state_update(
        &self,
        st: &StateTrackUpdate,
        exclude_conn_id: Option<u64>,
    ) {
        let Ok(frame) = encode_json_frame(FRAME_STATE_TRACK_UPDATE, st) else {
            return;
        };
        let guard = self.conns.read().await;
        for (cid, conn) in guard.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            if conn.subscribed.contains(&st.target_entity) {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    pub async fn broadcast_social_presence(
        &self,
        uid: &str,
        peer_id: &str,
        platform: &str,
        online: bool,
    ) {
        self.broadcast_social_presence_inner(uid, peer_id, platform, online, false)
            .await;
    }

    async fn broadcast_social_presence_inner(
        &self,
        uid: &str,
        peer_id: &str,
        platform: &str,
        online: bool,
        force: bool,
    ) {
        if !force {
            if let Ok(Some(u)) = self.storage.get_user(uid) {
                if !u.show_online_presence {
                    return;
                }
            }
        }
        let Ok(frame) = encode_json_frame(
            FRAME_PEER_PRESENCE,
            &PeerPresence {
                peer_id: peer_id.to_string(),
                machine_id: platform.to_string(),
                online,
                role: String::new(),
                rpc_entities: None,
                observed_at_ms: now_ms(),
            },
        ) else {
            return;
        };
        // Snapshot candidate UIDs without doing storage I/O while holding self.conns lock
        let candidate_uids: BTreeSet<String> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| c.uid != uid)
                .map(|c| c.uid.clone())
                .collect()
        };
        let mut allowed_uids = BTreeSet::new();
        for cand in candidate_uids {
            if self
                .storage
                .shares_active_unblocked_room(&cand, uid)
                .unwrap_or(false)
            {
                allowed_uids.insert(cand);
            }
        }
        if allowed_uids.is_empty() {
            return;
        }
        let guard = self.conns.read().await;
        for conn in guard.values() {
            if allowed_uids.contains(&conn.uid) {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    pub async fn broadcast_public_topology(&self, manifest: &ClusterManifest) {
        let pub_topo = self.build_public_topology(manifest);
        let Ok(frame) = encode_json_frame(FRAME_PUBLIC_TOPOLOGY_UPDATE, &pub_topo) else {
            return;
        };
        let guard = self.conns.read().await;
        for conn in guard.values() {
            if !conn.is_owner_dual {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    pub async fn broadcast_sanitized_drain_notice(&self, notice: &DrainNotice) {
        let mut sanitized = notice.clone();
        for node in &mut sanitized.replacement_nodes {
            node.remote_relay = None;
        }
        let Ok(frame) = encode_json_frame(FRAME_DRAIN_NOTICE, &sanitized) else {
            return;
        };
        let guard = self.conns.read().await;
        for conn in guard.values() {
            if !conn.is_owner_dual {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    pub async fn push_social_event_to_uid(
        &self,
        uid: &str,
        event: &str,
        data: serde_json::Value,
        exclude_conn_id: Option<u64>,
    ) {
        let Ok(frame) = encode_json_frame(
            FRAME_SOCIAL_EVENT,
            &SocialEventFrame {
                event: event.to_string(),
                data,
            },
        ) else {
            return;
        };
        let guard = self.conns.read().await;
        for (cid, conn) in guard.iter() {
            if Some(*cid) == exclude_conn_id {
                continue;
            }
            if conn.uid == uid {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    async fn broadcast_device_revoked_to_peers(&self, notice: &DeviceRevocationNotice) {
        let data = json!({
            "uid": notice.uid,
            "device_id": notice.device_id,
            "revoked_at_ms": notice.revoked_at_ms,
            "owner_sig_hex": notice.owner_sig_hex,
        });
        let Ok(frame) = encode_json_frame(
            FRAME_SOCIAL_EVENT,
            &SocialEventFrame {
                event: "device_revoked".to_string(),
                data,
            },
        ) else {
            return;
        };
        let candidate_uids: BTreeSet<String> = {
            let guard = self.conns.read().await;
            guard.values().map(|c| c.uid.clone()).collect()
        };
        let mut allowed_uids = BTreeSet::new();
        for cand in candidate_uids {
            if cand == notice.uid
                || self
                    .storage
                    .shares_active_unblocked_room(&cand, &notice.uid)
                    .unwrap_or(false)
            {
                allowed_uids.insert(cand);
            }
        }
        if allowed_uids.is_empty() {
            return;
        }
        let guard = self.conns.read().await;
        for conn in guard.values() {
            if allowed_uids.contains(&conn.uid) {
                let _ = self.try_send_bounded(conn, frame.clone());
            }
        }
    }

    async fn auto_subscribe_uid_to_entity(&self, uid: &str, entity: &str) {
        let mut guard = self.conns.write().await;
        for conn in guard.values_mut() {
            if conn.uid == uid {
                conn.subscribed.insert(entity.to_string());
            }
        }
    }

    async fn unsubscribe_uid_from_entity(&self, uid: &str, entity: &str) {
        let mut guard = self.conns.write().await;
        for conn in guard.values_mut() {
            if conn.uid == uid {
                conn.subscribed.remove(entity);
            }
        }
    }

    pub async fn kick_device(&self, uid: &str, device_id: &str) {
        let mut guard = self.conns.write().await;
        for conn in guard.values_mut() {
            if conn.uid == uid && conn.device_id == device_id {
                if let Some(tx) = conn.kick_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    }

    pub async fn kick_user(&self, uid: &str) {
        let mut guard = self.conns.write().await;
        for conn in guard.values_mut() {
            if conn.uid == uid {
                if let Some(tx) = conn.kick_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    }

    pub async fn kick_conn_id(&self, conn_id: u64) {
        let mut guard = self.conns.write().await;
        if let Some(conn) = guard.get_mut(&conn_id) {
            if let Some(tx) = conn.kick_tx.take() {
                let _ = tx.send(());
            }
        }
    }

    fn try_send_bounded(&self, conn: &SocialConnHandle, frame: Vec<u8>) -> SendBoundedOutcome {
        let len = frame.len();
        if !conn.is_owner_dual {
            let reserved = self.try_reserve_social_outbound(&conn.queued_bytes, len);
            if reserved != SendBoundedOutcome::Sent {
                return reserved;
            }
            match conn.tx.try_send(frame) {
                Ok(()) => SendBoundedOutcome::Sent,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    self.release_social_outbound(&conn.queued_bytes, len);
                    SendBoundedOutcome::ConnOverLimit
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    self.release_social_outbound(&conn.queued_bytes, len);
                    SendBoundedOutcome::ChannelClosed
                }
            }
        } else {
            conn.queued_bytes.fetch_add(len, Ordering::AcqRel);
            match conn.tx.try_send(frame) {
                Ok(()) => SendBoundedOutcome::Sent,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    let _ = conn.queued_bytes.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                        Some(v.saturating_sub(len))
                    });
                    SendBoundedOutcome::ConnOverLimit
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    let _ = conn.queued_bytes.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                        Some(v.saturating_sub(len))
                    });
                    SendBoundedOutcome::ChannelClosed
                }
            }
        }
    }

    // ---- Dual-Cloud Synchronous Replication + Anti-Entropy + CAS Authorities ----

    async fn cas_consume_admission(
        self: &Arc<Self>,
        tid: &str,
        issuer_node_id: &str,
        max_uses: u16,
        exp_sec: u32,
        applicant_uid: &str,
        now: i64,
    ) -> Result<AdmissionTicketState, (String, String)> {
        let self_node = self.cluster.node_id();
        if issuer_node_id == self_node {
            let st = self
                .storage
                .consume_admission_ticket(tid, issuer_node_id, max_uses, exp_sec, applicant_uid, now)
                .map_err(|e| (e.clone(), e))?;
            self.record_and_replicate_op(
                "upsert_admission_ticket",
                serde_json::to_value(&st).unwrap(),
                now,
            )
            .await;
            return Ok(st);
        }

        let manifest = self.cluster.current_manifest().await;
        let Some(target_node) = manifest
            .nodes
            .iter()
            .find(|n| n.node_id == issuer_node_id && n.state == NodeState::Active)
            .cloned()
        else {
            return Err((
                "ADMISSION_AUTHORITY_UNAVAILABLE".into(),
                format!("issuer node '{issuer_node_id}' not active"),
            ));
        };
        let cas_res = timeout(SYNC_REPL_TIMEOUT, async {
            let mut client = CloudPeerClient::connect(
                &target_node,
                self_node,
                &self.cluster_secret,
                manifest.epoch,
            )
            .await?;
            let res = client
                .call_admin(
                    "social_cas_admission",
                    json!({
                        "tid": tid,
                        "issuer_node_id": issuer_node_id,
                        "max_uses": max_uses,
                        "exp_sec": exp_sec,
                        "applicant_uid": applicant_uid,
                    }),
                )
                .await?;
            let _ = client.close().await;
            Ok::<_, String>(res)
        })
        .await;

        match cas_res {
            Ok(Ok(admin_res)) if admin_res.ok => {
                let st: AdmissionTicketState = admin_res
                    .data
                    .and_then(|d| d.get("state").cloned())
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ("ADMISSION_CAS_MALFORMED".into(), "missing state".into()))?;
                let _ = self.storage.upsert_admission_ticket_state(&st);
                Ok(st)
            }
            Ok(Ok(admin_res)) => {
                let code = admin_res
                    .error_code
                    .unwrap_or_else(|| "ADMISSION_REJECTED".into());
                if code == "UNKNOWN_ACTION" {
                    return Err((
                        "ADMISSION_AUTHORITY_UNAVAILABLE".into(),
                        format!("issuer node '{issuer_node_id}' has not upgraded to v2 yet"),
                    ));
                }
                Err((
                    code,
                    admin_res
                        .error_message
                        .unwrap_or_else(|| "admission rejected".into()),
                ))
            }
            _ => Err((
                "ADMISSION_AUTHORITY_UNAVAILABLE".into(),
                format!("failed to reach issuer node '{issuer_node_id}' for admission CAS"),
            )),
        }
    }

    pub async fn cas_consume_enroll_token(
        self: &Arc<Self>,
        uid: &str,
        token: &str,
        now: i64,
    ) -> Result<EnrollTokenRecord, (String, String)> {
        let self_node = self.cluster.node_id();
        let local_rec = self
            .storage
            .get_enroll_token(token)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let issuer_opt = local_rec
            .as_ref()
            .map(|r| r.issuer_node_id.clone())
            .filter(|s| !s.is_empty());

        if let Some(ref issuer) = issuer_opt {
            if issuer == self_node {
                let consumed = self
                    .storage
                    .consume_enroll_token(uid, token, now)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?
                    .ok_or_else(|| {
                        (
                            "ENROLL_TOKEN_INVALID".into(),
                            "device_enroll_token invalid, expired, or already used".into(),
                        )
                    })?;
                self.record_and_replicate_op(
                    "save_enroll_token",
                    serde_json::to_value(&consumed).unwrap(),
                    now,
                )
                .await;
                return Ok(consumed);
            }
        } else if local_rec.is_some() {
            // Legacy token without issuer_node_id -> consume locally
            let consumed = self
                .storage
                .consume_enroll_token(uid, token, now)
                .map_err(|e| ("STORAGE_ERROR".into(), e))?
                .ok_or_else(|| {
                    (
                        "ENROLL_TOKEN_INVALID".into(),
                        "device_enroll_token invalid, expired, or already used".into(),
                    )
                })?;
            self.record_and_replicate_op(
                "save_enroll_token",
                serde_json::to_value(&consumed).unwrap(),
                now,
            )
            .await;
            return Ok(consumed);
        }

        // Delegate CAS to issuer_node_id (or query active peer clouds if token not replicated locally yet)
        let manifest = self.cluster.current_manifest().await;
        let targets: Vec<NodeDescriptor> = if let Some(ref issuer) = issuer_opt {
            manifest
                .nodes
                .iter()
                .filter(|n| n.node_id == *issuer && n.state == NodeState::Active)
                .cloned()
                .collect()
        } else {
            manifest
                .nodes
                .iter()
                .filter(|n| n.node_id != self_node && n.state == NodeState::Active)
                .cloned()
                .collect()
        };
        if targets.is_empty() {
            if issuer_opt.is_some() {
                return Err((
                    "ENROLL_AUTHORITY_UNAVAILABLE".into(),
                    "enroll token issuer node is not active".into(),
                ));
            }
            return Err((
                "ENROLL_TOKEN_INVALID".into(),
                "device_enroll_token invalid, expired, or already used".into(),
            ));
        }
        let mut saw_unreachable = false;
        for target in targets {
            let cas_res = timeout(SYNC_REPL_TIMEOUT, async {
                let mut client = CloudPeerClient::connect(
                    &target,
                    self_node,
                    &self.cluster_secret,
                    manifest.epoch,
                )
                .await?;
                let res = client
                    .call_admin(
                        "social_cas_enroll",
                        json!({ "uid": uid, "token": token }),
                    )
                    .await?;
                let _ = client.close().await;
                Ok::<_, String>(res)
            })
            .await;
            match cas_res {
                Ok(Ok(admin_res)) if admin_res.ok => {
                    let rec: EnrollTokenRecord = admin_res
                        .data
                        .and_then(|d| d.get("record").cloned())
                        .and_then(|v| serde_json::from_value(v).ok())
                        .ok_or_else(|| ("ENROLL_CAS_MALFORMED".into(), "missing record".into()))?;
                    let _ = self.storage.save_enroll_token(&rec);
                    return Ok(rec);
                }
                Ok(Ok(admin_res)) => {
                    let code = admin_res
                        .error_code
                        .unwrap_or_else(|| "ENROLL_TOKEN_INVALID".into());
                    if code == "UNKNOWN_ACTION" {
                        saw_unreachable = true;
                        continue;
                    }
                    if issuer_opt.is_some() {
                        return Err((
                            code,
                            admin_res
                                .error_message
                                .unwrap_or_else(|| "enroll token rejected".into()),
                        ));
                    }
                }
                _ => {
                    saw_unreachable = true;
                }
            }
        }
        if saw_unreachable && issuer_opt.is_some() {
            Err((
                "ENROLL_AUTHORITY_UNAVAILABLE".into(),
                "failed to reach enroll token issuer node".into(),
            ))
        } else {
            Err((
                "ENROLL_TOKEN_INVALID".into(),
                "device_enroll_token invalid, expired, or already used".into(),
            ))
        }
    }

    async fn cas_rekey_room(
        self: &Arc<Self>,
        room_id: &str,
        expected_epoch: u64,
        sender_uid: &str,
        wrapped_keys: &[KeyWrapV2],
        now: i64,
    ) -> Result<RoomRecord, (String, String)> {
        let self_node = self.cluster.node_id();
        let manifest = self.cluster.current_manifest().await;
        let authority = manifest
            .nodes
            .iter()
            .filter(|n| n.state == NodeState::Active)
            .min_by(|a, b| a.node_id.cmp(&b.node_id))
            .cloned();
        let is_self_authority = authority
            .as_ref()
            .map(|n| n.node_id == self_node)
            .unwrap_or(true);
        if is_self_authority {
            let updated = self
                .storage
                .cas_bump_room_epoch(room_id, expected_epoch, now)
                .map_err(|e| (e.clone(), e))?;
            self.record_and_replicate_op(
                "rekey_room",
                json!({
                    "room": updated,
                    "sender_uid": sender_uid,
                    "wrapped_keys": wrapped_keys,
                    "committed_at_ms": now,
                }),
                now,
            )
            .await;
            return Ok(updated);
        }
        let target_node = authority.unwrap();
        let cas_res = timeout(SYNC_REPL_TIMEOUT, async {
            let mut client = CloudPeerClient::connect(
                &target_node,
                self_node,
                &self.cluster_secret,
                manifest.epoch,
            )
            .await?;
            let res = client
                .call_admin(
                    "social_cas_rekey",
                    json!({
                        "room_id": room_id,
                        "expected_epoch": expected_epoch,
                        "sender_uid": sender_uid,
                        "wrapped_keys": wrapped_keys,
                    }),
                )
                .await?;
            let _ = client.close().await;
            Ok::<_, String>(res)
        })
        .await;
        match cas_res {
            Ok(Ok(admin_res)) if admin_res.ok => {
                let updated: RoomRecord = admin_res
                    .data
                    .and_then(|d| d.get("room").cloned())
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ("REKEY_CAS_MALFORMED".into(), "missing room".into()))?;
                let members = self.storage.list_room_members(room_id).unwrap_or_default();
                let _ = self.storage.upsert_room_with_members(&updated, &members);
                Ok(updated)
            }
            Ok(Ok(admin_res)) => {
                let code = admin_res
                    .error_code
                    .unwrap_or_else(|| "REKEY_REJECTED".into());
                if code == "UNKNOWN_ACTION" {
                    return Err((
                        "REKEY_AUTHORITY_UNAVAILABLE".into(),
                        format!("rekey authority '{}' has not upgraded to v2 yet", target_node.node_id),
                    ));
                }
                Err((
                    code,
                    admin_res
                        .error_message
                        .unwrap_or_else(|| "rekey rejected".into()),
                ))
            }
            _ => Err((
                "REKEY_AUTHORITY_UNAVAILABLE".into(),
                format!("failed to reach rekey authority '{}'", target_node.node_id),
            )),
        }
    }

    pub async fn record_and_replicate_op(
        self: &Arc<Self>,
        op_kind: &str,
        payload: serde_json::Value,
        now: i64,
    ) {
        let op_id = format!("op_{}_{}", self.cluster.node_id(), random_hex(8));
        let Ok(op) = self.storage.append_meta_op(
            op_id,
            self.cluster.node_id().to_string(),
            op_kind.to_string(),
            payload,
            now,
        ) else {
            return;
        };
        self.replicate_op_to_peers(&op).await;
    }

    pub fn record_and_spawn_replicate_op(
        self: &Arc<Self>,
        op_kind: &str,
        payload: serde_json::Value,
        now: i64,
    ) {
        let op_id = format!("op_{}_{}", self.cluster.node_id(), random_hex(8));
        let Ok(op) = self.storage.append_meta_op(
            op_id,
            self.cluster.node_id().to_string(),
            op_kind.to_string(),
            payload,
            now,
        ) else {
            return;
        };
        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.replicate_op_to_peers(&op).await;
        });
    }

    async fn replicate_op_to_peers(&self, op: &MetaOpRecord) {
        let manifest = self.cluster.current_manifest().await;
        let peers: Vec<NodeDescriptor> = manifest
            .nodes
            .iter()
            .filter(|n| n.node_id != self.cluster.node_id() && n.state == NodeState::Active)
            .cloned()
            .collect();
        for peer in peers {
            let ok = self.push_meta_op_to_peer(&peer, manifest.epoch, op).await;
            if !ok {
                let _ = self.storage.enqueue_pending_replication(&peer.node_id, op);
            }
        }
    }

    async fn push_meta_op_to_peer(
        &self,
        peer: &NodeDescriptor,
        epoch: u64,
        op: &MetaOpRecord,
    ) -> bool {
        let fut = async {
            let mut client = CloudPeerClient::connect(
                peer,
                self.cluster.node_id(),
                &self.cluster_secret,
                epoch,
            )
            .await?;
            let res = client
                .call_admin("social_apply_meta_op", json!({ "op": op }))
                .await?;
            let _ = client.close().await;
            Ok::<bool, String>(res.ok)
        };
        matches!(timeout(SYNC_REPL_TIMEOUT, fut).await, Ok(Ok(true)))
    }

    pub async fn apply_replicated_meta_op(&self, op: &MetaOpRecord) -> Result<(), String> {
        match op.op_kind.as_str() {
            "bind_owner_pk" => {
                if let (Some(ouid), Some(opk)) = (
                    op.payload.get("owner_uid").and_then(|v| v.as_str()),
                    op.payload.get("owner_ed25519_pk").and_then(|v| v.as_str()),
                ) {
                    let _ = self.storage.bind_owner_identity_if_unset(ouid, opk)?;
                }
            }
            "upsert_user" => {
                let rec: UserAccountRecord =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.upsert_user(&rec)?;
                if rec.status != "active" {
                    self.kick_user(&rec.uid).await;
                }
            }
            "upsert_device" => {
                let rec: DeviceRecord =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.upsert_device(&rec)?;
                if rec.revoked {
                    self.kick_device(&rec.uid, &rec.device_id).await;
                    if let Some(ref notice) = rec.revocation_notice {
                        self.broadcast_device_revoked_to_peers(notice).await;
                    }
                }
            }
            "save_enroll_token" => {
                let rec: EnrollTokenRecord =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.save_enroll_token(&rec)?;
            }
            "upsert_admission_ticket" => {
                let st: AdmissionTicketState =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.upsert_admission_ticket_state(&st)?;
            }
            "upsert_card_usage" => {
                let st: CardUsageState =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.upsert_card_usage(&st)?;
            }
            "set_block" => {
                let rec: BlockRecord =
                    serde_json::from_value(op.payload.clone()).map_err(|e| format!("{e}"))?;
                self.storage.set_block(&rec)?;
                if rec.blocked {
                    if let Ok(room_id) = canonical_dm_id(&rec.blocker_uid, &rec.blocked_uid) {
                        self.unsubscribe_uid_from_entity(&rec.blocker_uid, &room_id)
                            .await;
                    }
                }
            }
            "upsert_room" => {
                let room: RoomRecord = serde_json::from_value(
                    op.payload.get("room").cloned().ok_or("missing room")?,
                )
                .map_err(|e| format!("{e}"))?;
                let members: Vec<RoomMemberRecord> = serde_json::from_value(
                    op.payload.get("members").cloned().ok_or("missing members")?,
                )
                .map_err(|e| format!("{e}"))?;
                let was_new = self.storage.get_room(&room.room_id).ok().flatten().is_none();
                self.storage.upsert_room_with_members(&room, &members)?;
                let merged_members = self.storage.list_room_members(&room.room_id).unwrap_or(members);
                for m in &merged_members {
                    if m.status == "active" && m.can_read {
                        self.auto_subscribe_uid_to_entity(&m.owner_uid, &room.room_id)
                            .await;
                    } else {
                        self.unsubscribe_uid_from_entity(&m.owner_uid, &room.room_id)
                            .await;
                    }
                }
                if was_new && room.room_kind == "dm" {
                    let active_humans: Vec<&RoomMemberRecord> = merged_members
                        .iter()
                        .filter(|m| m.status == "active" && m.member_kind == "human")
                        .collect();
                    if active_humans.len() == 2 {
                        let a = &active_humans[0].owner_uid;
                        let b = &active_humans[1].owner_uid;
                        let ua = self.storage.get_user(a).ok().flatten();
                        let ub = self.storage.get_user(b).ok().flatten();
                        self.push_social_event_to_uid(
                            a,
                            "dm_opened",
                            json!({
                                "room_id": room.room_id,
                                "peer_uid": b,
                                "peer_ed_pk": ub.as_ref().map(|u| u.account_ed25519_pk.clone()).unwrap_or_default(),
                                "peer_x_pk": ub.as_ref().map(|u| u.account_x25519_pk.clone()).unwrap_or_default(),
                                "key_epoch": room.key_epoch,
                                "opened_at_ms": room.created_at_ms,
                            }),
                            None,
                        )
                        .await;
                        self.push_social_event_to_uid(
                            b,
                            "dm_opened",
                            json!({
                                "room_id": room.room_id,
                                "peer_uid": a,
                                "peer_ed_pk": ua.as_ref().map(|u| u.account_ed25519_pk.clone()).unwrap_or_default(),
                                "peer_x_pk": ua.as_ref().map(|u| u.account_x25519_pk.clone()).unwrap_or_default(),
                                "key_epoch": room.key_epoch,
                                "opened_at_ms": room.created_at_ms,
                            }),
                            None,
                        )
                        .await;
                    }
                }
            }
            "rekey_room" => {
                let room: RoomRecord = serde_json::from_value(
                    op.payload.get("room").cloned().ok_or("missing room")?,
                )
                .map_err(|e| format!("{e}"))?;
                let members = self.storage.list_room_members(&room.room_id)?;
                self.storage.upsert_room_with_members(&room, &members)?;
                if let Some(wks) = op
                    .payload
                    .get("wrapped_keys")
                    .cloned()
                    .and_then(|v| serde_json::from_value::<Vec<KeyWrapV2>>(v).ok())
                {
                    let sender_uid = op
                        .payload
                        .get("sender_uid")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let committed_at_ms = op
                        .payload
                        .get("committed_at_ms")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(op.created_at_ms);
                    for wk in &wks {
                        self.push_social_event_to_uid(
                            &wk.recipient_uid,
                            "rekey_committed",
                            json!({
                                "room_id": room.room_id,
                                "new_epoch": room.key_epoch,
                                "sender_uid": sender_uid,
                                "wrapped_key": wk,
                                "committed_at_ms": committed_at_ms,
                            }),
                            None,
                        )
                        .await;
                    }
                }
            }
            "set_quota_defaults" => {
                let g = op.payload.get("global_bytes").and_then(|v| v.as_u64());
                let u = op.payload.get("user_bytes").and_then(|v| v.as_u64());
                let b = op.payload.get("max_bundle_wire_bytes").and_then(|v| v.as_u64());
                self.storage.set_quota_policy_defaults(g, u, b)?;
                if let Some(allow) = op.payload.get("allow_new_friends").and_then(|v| v.as_bool()) {
                    self.storage.set_allow_new_friends(allow)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Bidirectional anti-entropy:
    /// 1) Batched push of pending outbound ops per active peer (single reused TLS conn, abort peer on 1st failure).
    /// 2) Incremental pull of missed peer oplog ops via `social_pull_meta_ops` (heals brand-new/rebuilt nodes & restarts).
    pub async fn run_anti_entropy_tick(&self) {
        let manifest = self.cluster.current_manifest().await;
        let self_node = self.cluster.node_id();
        let active_peers: Vec<NodeDescriptor> = manifest
            .nodes
            .iter()
            .filter(|n| n.node_id != self_node && n.state == NodeState::Active)
            .cloned()
            .collect();
        let active_ids: BTreeSet<String> = active_peers.iter().map(|n| n.node_id.clone()).collect();
        let _ = self
            .storage
            .purge_pending_replications_for_inactive_peers(&active_ids, now_ms());

        for peer in &active_peers {
            let pending = self
                .storage
                .list_pending_replications_for_peer(&peer.node_id, 64)
                .unwrap_or_default();
            let mut after_seq = self
                .storage
                .get_peer_oplog_watermark(&peer.node_id)
                .unwrap_or(0);

            let Ok(Ok(mut client)) = timeout(
                SYNC_REPL_TIMEOUT,
                CloudPeerClient::connect(peer, self_node, &self.cluster_secret, manifest.epoch),
            )
            .await
            else {
                continue;
            };

            // Step A: Push pending ops over the single reused connection
            let mut peer_supports_v2 = true;
            for (full_key, op) in pending {
                let res = timeout(
                    SYNC_REPL_TIMEOUT,
                    client.call_admin("social_apply_meta_op", json!({ "op": op })),
                )
                .await;
                match res {
                    Ok(Ok(ar)) if ar.ok => {
                        let _ = self.storage.remove_pending_replication(&full_key);
                    }
                    Ok(Ok(ar)) if ar.error_code.as_deref() == Some("UNKNOWN_ACTION") => {
                        // Mixed v1 cloud during rolling upgrade: stop gracefully & retry later
                        peer_supports_v2 = false;
                        break;
                    }
                    _ => {
                        peer_supports_v2 = false;
                        break;
                    }
                }
            }

            // Step B: Pull missed oplog ops from peer (bounded to 4 pages = 512 ops per tick)
            if peer_supports_v2 {
                for _ in 0..4 {
                    let res = timeout(
                        SYNC_REPL_TIMEOUT,
                        client.call_admin("social_pull_meta_ops", json!({ "after_seq": after_seq })),
                    )
                    .await;
                    let Ok(Ok(ar)) = res else {
                        break;
                    };
                    if !ar.ok {
                        break;
                    }
                    let ops: Vec<MetaOpRecord> = ar
                        .data
                        .as_ref()
                        .and_then(|d| d.get("ops").cloned())
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    if ops.is_empty() {
                        break;
                    }
                    let count = ops.len();
                    let mut max_seq = after_seq;
                    for op in ops {
                        if self.apply_replicated_meta_op(&op).await.is_ok() {
                            max_seq = max_seq.max(op.op_seq);
                        }
                    }
                    if max_seq > after_seq {
                        let _ = self.storage.set_peer_oplog_watermark(&peer.node_id, max_seq);
                        after_seq = max_seq;
                    }
                    if count < 128 {
                        break;
                    }
                }
            }

            let _ = client.close().await;
        }
    }

    // ---- Admin Control Extensions (0x30 ADMIN_CONTROL, Owner/CloudPeer only) ----

    pub async fn handle_social_admin(
        self: &Arc<Self>,
        action: &str,
        params: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<serde_json::Value, (String, String)> {
        let now = now_ms();
        match action {
            "social_apply_meta_op" => {
                let op: MetaOpRecord = params
                    .get("op")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing op".into()))?;
                self.apply_replicated_meta_op(&op)
                    .await
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                Ok(json!({ "applied": op.op_id }))
            }
            "social_pull_meta_ops" => {
                let after = params.get("after_seq").and_then(|v| v.as_u64()).unwrap_or(0);
                let ops = self
                    .storage
                    .list_meta_ops_after(after, 128)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                let latest = self.storage.latest_oplog_seq().unwrap_or(0);
                Ok(json!({ "ops": ops, "latest_seq": latest }))
            }
            "social_cas_admission" => {
                let tid = params
                    .get("tid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing tid".into()))?;
                let issuer = params
                    .get("issuer_node_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or(self.cluster.node_id());
                let max_uses = params.get("max_uses").and_then(|v| v.as_u64()).unwrap_or(1) as u16;
                let exp_sec = params.get("exp_sec").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let applicant = params
                    .get("applicant_uid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing applicant_uid".into()))?;
                let st = self
                    .storage
                    .consume_admission_ticket(tid, issuer, max_uses, exp_sec, applicant, now)
                    .map_err(|e| (e.clone(), e))?;
                // Spawn replication asynchronously so nested CAS never hits 1.5s timeout if a 3rd node is down
                self.record_and_spawn_replicate_op(
                    "upsert_admission_ticket",
                    serde_json::to_value(&st).unwrap(),
                    now,
                );
                Ok(json!({ "state": st }))
            }
            "social_cas_enroll" => {
                let uid = params
                    .get("uid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing uid".into()))?;
                let token = params
                    .get("token")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing token".into()))?;
                let rec = self
                    .storage
                    .consume_enroll_token(uid, token, now)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?
                    .ok_or_else(|| {
                        (
                            "ENROLL_TOKEN_INVALID".into(),
                            "device_enroll_token invalid, expired, or already used".into(),
                        )
                    })?;
                self.record_and_spawn_replicate_op(
                    "save_enroll_token",
                    serde_json::to_value(&rec).unwrap(),
                    now,
                );
                Ok(json!({ "record": rec }))
            }
            "social_cas_rekey" => {
                let room_id = params
                    .get("room_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing room_id".into()))?;
                let expected_epoch = params
                    .get("expected_epoch")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing expected_epoch".into()))?;
                let sender_uid = params
                    .get("sender_uid")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let wrapped_keys: Vec<KeyWrapV2> = params
                    .get("wrapped_keys")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or_default();
                let updated = self
                    .storage
                    .cas_bump_room_epoch(room_id, expected_epoch, now)
                    .map_err(|e| (e.clone(), e))?;
                for wk in &wrapped_keys {
                    self.push_social_event_to_uid(
                        &wk.recipient_uid,
                        "rekey_committed",
                        json!({
                            "room_id": room_id,
                            "new_epoch": updated.key_epoch,
                            "sender_uid": sender_uid,
                            "wrapped_key": wk,
                            "committed_at_ms": now,
                        }),
                        None,
                    )
                    .await;
                }
                self.record_and_spawn_replicate_op(
                    "rekey_room",
                    json!({
                        "room": updated,
                        "sender_uid": sender_uid,
                        "wrapped_keys": wrapped_keys,
                        "committed_at_ms": now,
                    }),
                    now,
                );
                Ok(json!({ "room": updated }))
            }
            "social_admin_set_quota" => {
                let g = params.get("global_bytes").and_then(|v| v.as_u64());
                let u = params.get("user_bytes").and_then(|v| v.as_u64());
                let b = params.get("max_bundle_wire_bytes").and_then(|v| v.as_u64());
                if let Some(target_uid) = params.get("target_uid").and_then(|v| v.as_str()) {
                    let mut user = self
                        .storage
                        .get_user(target_uid)
                        .map_err(|e| ("STORAGE_ERROR".into(), e))?
                        .ok_or_else(|| ("USER_NOT_FOUND".into(), "target_uid not found".into()))?;
                    if let Some(ub) = u {
                        user.quota_policy.max_disk_bytes = ub;
                    }
                    if let Some(bw) = b {
                        user.quota_policy.max_bundle_wire_bytes = bw;
                        user.quota_policy.max_bundle_plain_bytes = bw.saturating_sub(64 * 1024);
                    }
                    user.updated_at_ms = now;
                    self.storage
                        .upsert_user(&user)
                        .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    self.record_and_replicate_op(
                        "upsert_user",
                        serde_json::to_value(&user).unwrap(),
                        now,
                    )
                    .await;
                    Ok(json!({
                        "target_uid": target_uid,
                        "quota_policy": user.quota_policy,
                    }))
                } else {
                    self.storage
                        .set_quota_policy_defaults(g, u, b)
                        .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    if let Some(allow) = params.get("allow_new_friends").and_then(|v| v.as_bool()) {
                        self.storage
                            .set_allow_new_friends(allow)
                            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                    }
                    self.record_and_replicate_op(
                        "set_quota_defaults",
                        serde_json::Value::Object(params.clone()),
                        now,
                    )
                    .await;
                    Ok(json!({
                        "global_bytes": self.storage.global_quota_bytes(),
                        "user_bytes": self.storage.default_user_quota_bytes(),
                        "max_bundle_wire_bytes": self.storage.max_bundle_wire_bytes(),
                        "allow_new_friends": self.storage.allow_new_friends().unwrap_or(true),
                    }))
                }
            }
            "social_admin_revoke_user" => {
                let target_uid = params
                    .get("target_uid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing target_uid".into()))?;
                let mut user = self
                    .storage
                    .get_user(target_uid)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?
                    .ok_or_else(|| ("USER_NOT_FOUND".into(), "user not found".into()))?;
                if user.role == "owner" {
                    return Err(("FORBIDDEN".into(), "cannot revoke owner account".into()));
                }
                user.status = "revoked".to_string();
                user.updated_at_ms = now;
                self.storage
                    .upsert_user(&user)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                self.record_and_replicate_op("upsert_user", serde_json::to_value(&user).unwrap(), now)
                    .await;
                self.kick_user(target_uid).await;
                Ok(json!({ "target_uid": target_uid, "status": "revoked" }))
            }
            "social_admin_revoke_admission" => {
                let tid = params
                    .get("tid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing tid".into()))?;
                let st = self
                    .storage
                    .revoke_admission_ticket(tid, now)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                self.record_and_replicate_op(
                    "upsert_admission_ticket",
                    serde_json::to_value(&st).unwrap(),
                    now,
                )
                .await;
                Ok(json!({ "tid": tid, "revoked": true }))
            }
            _ => Err(("UNKNOWN_ACTION".into(), format!("unknown social admin action '{action}'"))),
        }
    }
}
