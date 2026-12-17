use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, Mutex, RwLock, Semaphore};
use tokio::time::timeout;

use crate::cluster::{CloudPeerClient, ClusterManager};
use crate::crypto::random_hex;
use crate::domain_crypto::{
    decode_array_access_pass_a1, derive_domain_id, is_valid_delegation_id_strict,
    is_valid_uid_strict, mask_to_permissions, sign_tenant_grant_cert_raw, verify_auth_v3_sig,
    verify_delegation_cert, verify_domain_control_raw, verify_domain_topology_raw,
    verify_tenant_grant_cert_raw, verify_tenant_kick_notice_raw, AdminDelegationCert,
    NodeEd25519Key, PERM_ISSUE_PASS, PERM_KICK_TENANT, PERM_MANAGE_NODES, PERM_REVOKE_PASS,
    PERM_SET_QUOTA,
};
use crate::domain_protocol::{
    is_valid_tenant_private_entity, AccessPassRecord, DomainContextSummary, DomainControlReq,
    DomainControlRes, DomainEventFrame, DomainMetaOpRecord, DomainSnapshotChunk, DomainTopology,
    TenantGrantCert, TenantKickNotice, TenantQuotaUsage, TenantRecord, TenantWebhookRecord,
    DOMAIN_CTL_TIMESTAMP_WINDOW_MS, DOMAIN_DEFAULT_GRANT_TTL_MS, DOMAIN_MAX_TOPOLOGY_BYTES,
    DOMAIN_MAX_WEBHOOKS_PER_TENANT, DOMAIN_NONCE_CACHE_MAX, DOMAIN_NONCE_TTL_MS,
    DOMAIN_OPLOG_MAX_PULL_BYTES, FRAME_DOMAIN_EVENT, FRAME_DOMAIN_TOPOLOGY_UPDATE,
    GUEST_RANGE_SYNC_CONCURRENCY, GUEST_WEBHOOK_CONCURRENCY,
};
use crate::protocol::{
    encode_json_frame, extract_rpc_entities, now_ms, NodeDescriptor, NodeState, OnlinePeerSummary,
    PeerPresence, RelayEnvelope, StateTrackUpdate, AUTH_TIMESTAMP_WINDOW_MS, FRAME_PEER_PRESENCE,
    FRAME_RELAY_ENVELOPE, FRAME_STATE_TRACK_UPDATE,
};
use crate::social_crypto::{verify_device_cert, verify_recovery_enroll_sig};
use crate::social_protocol::{
    ClientAuthV2, DeviceRecord, UserAccountRecord, UserQuotaPolicy, PROTOCOL_VERSION_V2,
    SOCIAL_DEFAULT_RETENTION_DAYS, SOCIAL_MAX_CONNS_PER_UID, SOCIAL_MAX_CONNS_TOTAL,
};
use crate::social_service::SocialService;
use crate::tenant_storage::{PullDomainMetaOutcome, TenantStorage};

const DOMAIN_SYNC_TIMEOUT: Duration = Duration::from_millis(1500);
pub const MAX_TENANT_SUBSCRIPTIONS: usize = 64;

pub struct TenantConnHandle {
    pub conn_id: u64,
    pub uid: String,
    pub device_id: String,
    pub peer_id: String,
    pub machine_id: String,
    pub role: String,
    pub is_owner_dual: bool,
    pub is_tenant_v3: bool,
    pub scope: String, // "chat_only" | "full_tenant"
    pub allow_remote_relay: bool,
    pub subscribed_tenant_entities: BTreeSet<String>,
    pub tx: mpsc::Sender<Vec<u8>>,
    pub queued_bytes: Arc<AtomicUsize>,
    pub admin_role: String,
    pub admin_permissions: Vec<String>,
    pub admin_delegation_id: Option<String>,
    pub admin_delegation_exp_sec: Option<u32>,
    pub device_ed25519_pk: String,
}

pub struct AuthTenantV3Success {
    pub uid: String,
    pub device_id: String,
    pub social_peer_id: String,
    pub social_platform: String,
    pub device_ed25519_pk: String,
    pub tenant_record: TenantRecord,
    pub grant_cert: TenantGrantCert,
    pub admin_role: String,
    pub admin_permissions: Vec<String>,
    pub domain_topology_raw: serde_json::Value,
    pub quota_usage: TenantQuotaUsage,
    pub user_record: UserAccountRecord,
    pub account_cert: crate::social_protocol::AccountAdmissionCert,
    pub authorized_entities: Vec<String>,
    pub authorized_rooms: Vec<crate::social_protocol::RoomSummary>,
}

pub struct DomainService {
    pub storage: Arc<TenantStorage>,
    pub social: Arc<SocialService>,
    pub cluster: Arc<ClusterManager>,
    pub node_key: NodeEd25519Key,
    cluster_secret: String,
    cert_sha256: String,
    pub disable_v1_admin_write: bool,
    pub range_sync_sem: Arc<Semaphore>,
    pub webhook_sem: Arc<Semaphore>,
    /// Physically isolated anti-replay nonce caches so low-privilege guests can NEVER evict admin nonces.
    admin_nonce_cache: Mutex<BTreeMap<(String, String, String), i64>>,
    tenant_self_nonce_cache: Mutex<BTreeMap<(String, String, String), i64>>,
    /// Active tenant private-space & domain-control connections (indexed by social_conn_id)
    conns: RwLock<BTreeMap<u64, TenantConnHandle>>,
}

impl DomainService {
    pub fn new(
        storage: Arc<TenantStorage>,
        social: Arc<SocialService>,
        cluster: Arc<ClusterManager>,
        node_key: NodeEd25519Key,
        cluster_secret: String,
        cert_sha256: String,
        disable_v1_admin_write: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            storage,
            social,
            cluster,
            node_key,
            cluster_secret,
            cert_sha256,
            disable_v1_admin_write,
            range_sync_sem: Arc::new(Semaphore::new(GUEST_RANGE_SYNC_CONCURRENCY)),
            webhook_sem: Arc::new(Semaphore::new(GUEST_WEBHOOK_CONCURRENCY)),
            admin_nonce_cache: Mutex::new(BTreeMap::new()),
            tenant_self_nonce_cache: Mutex::new(BTreeMap::new()),
            conns: RwLock::new(BTreeMap::new()),
        })
    }

    pub fn node_ed25519_pk_hex(&self) -> &str {
        &self.node_key.pk_hex
    }

    pub fn current_domain_hello_fields(&self) -> (Option<String>, Option<String>, Option<u64>) {
        if let Ok(Some(topo)) = self.storage.get_domain_topology() {
            return (
                Some(topo.domain_id),
                Some(topo.domain_root_pk),
                Some(topo.epoch),
            );
        }
        if let Ok(Some(rpk)) = self.storage.get_domain_root_pk() {
            if let Ok(arr) = crate::social_crypto::hex_to_array::<32>(&rpk, "domain_root_pk") {
                return (Some(derive_domain_id(&arr)), Some(rpk), Some(0));
            }
        }
        (None, None, None)
    }

    pub fn is_domain_initialized(&self) -> bool {
        self.storage.get_domain_topology().ok().flatten().is_some()
    }

    /// Blocks kicked/revoked/blocked tenants from re-entering via legacy `user_ed25519_v2` auth mode.
    pub fn check_user_allowed_in_domain(&self, uid: &str) -> Result<(), (String, String)> {
        if let Ok(Some(topo)) = self.storage.get_domain_topology() {
            if topo.revoked_tenants.iter().any(|u| u == uid)
                || topo.local_blocked_uids.iter().any(|u| u == uid)
            {
                return Err(("TENANT_KICKED".into(), "user is revoked or blocked in domain topology".into()));
            }
        }
        if let Ok(Some(t)) = self.storage.get_tenant(uid) {
            if t.status == "kicked" {
                return Err(("TENANT_KICKED".into(), "tenant has been kicked from this logical array".into()));
            }
        }
        Ok(())
    }

    pub fn is_delegation_revoked_anywhere(&self, topo: &DomainTopology, delegation_id: &str) -> bool {
        topo.revoked_delegations.iter().any(|r| r == delegation_id)
            || self.storage.is_delegation_revoked_local(delegation_id)
    }

    pub fn merged_revoked_delegations(&self, topo: &DomainTopology) -> Vec<String> {
        let mut set: BTreeSet<String> = topo.revoked_delegations.iter().cloned().collect();
        if let Ok(local) = self.storage.list_revoked_delegations_local() {
            for id in local {
                set.insert(id);
            }
        }
        set.into_iter().collect()
    }

    async fn clear_revoked_delegation_sessions(
        &self,
        domain_id: &str,
        delegation_id: &str,
        delegatee_pk: Option<&str>,
    ) {
        let mut affected_uids = BTreeSet::new();
        {
            let mut guard = self.conns.write().await;
            for c in guard.values_mut() {
                let id_match = c.admin_delegation_id.as_deref() == Some(delegation_id);
                let pk_match = delegatee_pk
                    .map(|dpk| c.device_ed25519_pk.eq_ignore_ascii_case(dpk))
                    .unwrap_or(false);
                if id_match || pk_match {
                    c.admin_role = "none".to_string();
                    c.admin_permissions.clear();
                    c.admin_delegation_id = None;
                    c.admin_delegation_exp_sec = None;
                    affected_uids.insert(c.uid.clone());
                }
            }
        }
        for auid in affected_uids {
            self.push_domain_event_to_uid(
                &auid,
                domain_id,
                "delegation_revoked",
                json!({ "delegation_id": delegation_id, "delegatee_pk": delegatee_pk }),
            )
            .await;
        }
    }

    /// Computes admin role and permissions for a connection (owner_dual or operator-delegated session).
    pub fn resolve_session_admin_role(
        &self,
        is_owner_dual: bool,
        device_ed25519_pk: &str,
        operator_cert: Option<&AdminDelegationCert>,
    ) -> (String, Vec<String>) {
        if let Ok(Some(topo)) = self.storage.get_domain_topology() {
            if is_owner_dual {
                return (
                    "domain_root".to_string(),
                    vec![
                        "issue_pass".into(),
                        "kick_tenant".into(),
                        "manage_delegations".into(),
                        "manage_federation".into(),
                        "manage_nodes".into(),
                        "revoke_pass".into(),
                        "set_quota".into(),
                    ],
                );
            }
            if let Some(cert) = operator_cert {
                let now_sec = (now_ms() / 1000).max(0) as u32;
                let revoked = self.is_delegation_revoked_anywhere(&topo, &cert.delegation_id);
                if !revoked
                    && cert
                        .delegatee_pk
                        .eq_ignore_ascii_case(device_ed25519_pk)
                    && verify_delegation_cert(
                        cert,
                        &topo.domain_root_pk,
                        Some(now_sec),
                        None,
                        Some(self.cluster.node_id()),
                    )
                    .is_ok()
                {
                    let role = if cert.kind == "cross_domain_delegate" {
                        "delegated_admin".to_string()
                    } else {
                        "domain_operator".to_string()
                    };
                    let perms = mask_to_permissions(cert.perm_mask, &cert.kind).unwrap_or_default();
                    return (role, perms);
                }
            }
        }
        ("none".to_string(), Vec::new())
    }

    pub fn build_domain_context_for_owner_or_guest(
        &self,
        uid: &str,
        is_owner_dual: bool,
        device_ed25519_pk: &str,
        operator_cert: Option<&AdminDelegationCert>,
    ) -> Option<DomainContextSummary> {
        let topo_raw = self.storage.get_domain_topology_raw().ok().flatten()?;
        let (admin_role, admin_permissions) =
            self.resolve_session_admin_role(is_owner_dual, device_ed25519_pk, operator_cert);
        let tenant = self.storage.get_tenant(uid).ok().flatten();
        // Plain external social friends (non-owner, non-operator, non-active tenant) must NOT receive full DomainTopology
        let has_domain_access = is_owner_dual
            || admin_role != "none"
            || tenant.as_ref().map(|t| t.status == "active").unwrap_or(false);
        if !has_domain_access {
            return None;
        }
        let mut quota_usage = self.storage.get_tenant_quota_usage(uid).unwrap_or_default();
        if let Some(t) = tenant {
            quota_usage.quota_bytes = t.quota_bytes;
        } else {
            quota_usage.quota_bytes = self.storage.get_default_tenant_quota_bytes();
        }
        Some(DomainContextSummary {
            domain_topology: topo_raw,
            tenant_grant_cert: None,
            admin_role,
            admin_permissions,
            quota_usage,
        })
    }

    pub fn sign_grant_for_tenant(
        &self,
        topo: &DomainTopology,
        tenant: &TenantRecord,
        now: i64,
    ) -> Result<TenantGrantCert, String> {
        let grant_id = format!("tg_{}", random_hex(12));
        let exp_ms = now.saturating_add(DOMAIN_DEFAULT_GRANT_TTL_MS);
        let raw = json!({
            "v": 1,
            "grant_id": grant_id,
            "domain_id": topo.domain_id,
            "domain_root_pk": topo.domain_root_pk,
            "uid": tenant.uid,
            "pass_id": tenant.pass_id,
            "scope": tenant.scope,
            "allow_remote_relay": tenant.allow_remote_relay,
            "quota_bytes": tenant.quota_bytes,
            "rejoin_epoch": tenant.rejoin_epoch,
            "issued_at_ms": now,
            "exp_ms": exp_ms,
            "issuer_node_id": self.cluster.node_id(),
        });
        let signed = sign_tenant_grant_cert_raw(&self.node_key.seed, raw)?;
        serde_json::from_value(signed).map_err(|e| format!("serialize grant error: {e}"))
    }

    async fn check_and_record_nonce(
        &self,
        is_admin_tier: bool,
        domain_id: &str,
        signer_pk: &str,
        nonce_hex: &str,
        now: i64,
    ) -> Result<(), (String, String)> {
        let mut cache = if is_admin_tier {
            self.admin_nonce_cache.lock().await
        } else {
            self.tenant_self_nonce_cache.lock().await
        };
        cache.retain(|_, seen_at| now.saturating_sub(*seen_at) <= DOMAIN_NONCE_TTL_MS);
        let key = (
            domain_id.to_string(),
            signer_pk.to_ascii_lowercase(),
            nonce_hex.to_ascii_lowercase(),
        );
        if cache.contains_key(&key) {
            return Err((
                "ADMIN_SIGNATURE_REQUIRED".into(),
                "replayed domain control nonce_hex".into(),
            ));
        }
        if cache.len() >= DOMAIN_NONCE_CACHE_MAX {
            if let Some(oldest_k) = cache
                .iter()
                .min_by_key(|(_, ts)| **ts)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest_k);
            }
        }
        cache.insert(key, now);
        Ok(())
    }

    /// Verifies `tenant_ed25519_v3` authentication handshake strictly per Plan_v11 v1 + R2 red-team hardening:
    /// - Enforces auth_sig_version == 3 when supplied, CAT-AUTH-V3 sig, unified 64/6 guest pool cap
    /// - Validates unknown-device enrollment BEFORE consuming a1# or mutating tenants.redb/social.redb!
    /// - Verifies raw JSON TenantGrantCert without struct re-serialization; NEVER blindly inserts active on authority miss/error
    /// - Prevents leave_tenant + stale a1# rejoin_epoch resurrection via pass_issued_at_ms & CAS authority check
    pub async fn authenticate_tenant_v3(
        self: &Arc<Self>,
        challenge: &str,
        auth: &ClientAuthV2,
        raw_grant_val: Option<&serde_json::Value>,
    ) -> Result<AuthTenantV3Success, (String, String)> {
        if auth.protocol != PROTOCOL_VERSION_V2 {
            return Err(("INVALID_PROTOCOL".into(), "expected CAT-RELAY-V2".into()));
        }
        if let Some(v) = auth.auth_sig_version {
            if v != 3 {
                return Err(("DOMAIN_FIELD_INVALID".into(), format!("unsupported auth_sig_version {v}")));
            }
        }
        let now = now_ms();
        let now_sec = (now / 1000).max(0) as u32;
        if (now - auth.timestamp_ms).abs() > AUTH_TIMESTAMP_WINDOW_MS {
            return Err(("AUTH_TIMESTAMP_SKEW".into(), "timestamp outside ±300s window".into()));
        }
        let topo = self
            .storage
            .get_domain_topology()
            .map_err(|e| ("STORAGE_ERROR".into(), e))?
            .ok_or_else(|| {
                (
                    "DOMAIN_NOT_INITIALIZED".into(),
                    "logical array domain is not initialized on this node".into(),
                )
            })?;
        let topo_raw = self
            .storage
            .get_domain_topology_raw()
            .map_err(|e| ("STORAGE_ERROR".into(), e))?
            .ok_or_else(|| ("DOMAIN_NOT_INITIALIZED".into(), "missing topology raw".into()))?;

        if let Some(ref req_did) = auth.domain_id {
            if req_did != &topo.domain_id {
                return Err(("DOMAIN_FIELD_INVALID".into(), "domain_id mismatch".into()));
            }
        }

        if !verify_device_cert(&auth.device_cert) {
            return Err(("INVALID_DEVICE_CERT".into(), "device_cert verification failed".into()));
        }
        let uid = auth.device_cert.uid.clone();
        let device_id = auth.device_cert.device_id.clone();
        if !is_valid_uid_strict(&uid) {
            return Err(("DOMAIN_FIELD_INVALID".into(), "invalid uid".into()));
        }

        // Check unified guest pool connection limits (shared with user_ed25519_v2)
        {
            let (total_guest, uid_conns) = self.social.count_guest_connections(&uid).await;
            if total_guest >= SOCIAL_MAX_CONNS_TOTAL {
                return Err(("SOCIAL_CONN_LIMIT".into(), "server guest connection limit reached".into()));
            }
            if uid_conns >= SOCIAL_MAX_CONNS_PER_UID {
                return Err(("UID_CONN_LIMIT".into(), "per-user connection limit reached".into()));
            }
        }

        // Compute pass_or_grant_id and enroll_token_sha256 for CAT-AUTH-V3 signature verification
        let decoded_a1 = if let Some(ref a1_str) = auth.access_pass_a1 {
            Some(decode_array_access_pass_a1(a1_str).map_err(|e| {
                let code = if e.starts_with("UNSUPPORTED_A1_FLAGS") {
                    "UNSUPPORTED_A1_FLAGS"
                } else {
                    "A1_INVALID"
                };
                (code.to_string(), e)
            })?)
        } else {
            None
        };

        let pass_or_grant_id = if let Some(ref a1) = decoded_a1 {
            a1.pass_id.clone()
        } else if let Some(ref gc) = auth.tenant_grant_cert {
            gc.grant_id.clone()
        } else {
            String::new()
        };
        let enroll_sha = auth
            .device_enroll_token
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|t| hex::encode(Sha256::digest(t.as_bytes())))
            .unwrap_or_default();

        if !verify_auth_v3_sig(
            &auth.device_cert.device_ed25519_pk,
            challenge,
            self.cluster.node_id(),
            &self.cert_sha256,
            &topo.domain_id,
            &uid,
            &device_id,
            &auth.auth_mode,
            &pass_or_grant_id,
            &enroll_sha,
            auth.timestamp_ms,
            &auth.device_sig_hex,
        ) {
            return Err(("INVALID_DEVICE_SIG".into(), "CAT-AUTH-V3 signature failed".into()));
        }

        // Global domain block/revocation checks
        if topo.revoked_tenants.iter().any(|u| u == &uid)
            || topo.local_blocked_uids.iter().any(|u| u == &uid)
        {
            return Err(("TENANT_KICKED".into(), "tenant is revoked or blocked in domain topology".into()));
        }

        // Pre-flight checks BEFORE mutating tenants.redb or consuming any a1# pass!
        let existing_tenant = self
            .storage
            .get_tenant(&uid)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let existing_user = self
            .social
            .storage
            .get_user(&uid)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        if let Some(ref u) = existing_user {
            if !u
                .account_ed25519_pk
                .eq_ignore_ascii_case(&auth.device_cert.account_ed25519_pk)
            {
                return Err(("ACCOUNT_KEY_MISMATCH".into(), "account public key mismatch".into()));
            }
            // If user was explicitly suspended/revoked by social admin without a fresh a1# rejoin, block early
            if u.status != "active" && decoded_a1.is_none() {
                return Err(("ACCOUNT_REVOKED".into(), format!("account status is {}", u.status)));
            }
        }

        let existing_devices = self
            .social
            .storage
            .list_user_devices(&uid)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let existing_dev = existing_devices.iter().find(|d| d.device_id == device_id);
        let mut needs_device_insert = false;
        let mut consume_enroll_token: Option<&str> = None;
        let mut emit_recovery_alert = false;

        match existing_dev {
            Some(d) => {
                if d.revoked {
                    return Err(("DEVICE_REVOKED".into(), "this device has been revoked".into()));
                }
                if !d
                    .cert
                    .device_ed25519_pk
                    .eq_ignore_ascii_case(&auth.device_cert.device_ed25519_pk)
                {
                    return Err(("DEVICE_KEY_MISMATCH".into(), "device_id public key mismatch".into()));
                }
            }
            None => {
                needs_device_insert = true;
                // First-device onboard is ONLY allowed via a1# when BOTH local and authority show 0 prior enrollment
                let maybe_first_onboard = decoded_a1.is_some()
                    && existing_tenant.is_none()
                    && existing_devices.is_empty();
                let mut confirmed_first_onboard = false;
                if maybe_first_onboard {
                    // Check authority tenant status so replication lag cannot allow silent 2nd-device seeding on Node B
                    let auth_t = self.query_authority_tenant_status(&topo, &uid).await?;
                    if auth_t.is_none() {
                        confirmed_first_onboard = true;
                    }
                }
                if !confirmed_first_onboard {
                    if let Some(token) = auth.device_enroll_token.as_deref() {
                        // Validate token presence now; CAS consume right after tenant admission passes
                        if token.trim().is_empty() {
                            return Err(("DEVICE_ENROLL_REQUIRED".into(), "empty device_enroll_token".into()));
                        }
                        consume_enroll_token = Some(token);
                    } else if auth.recovery_enroll {
                        let Some(rsig) = auth.recovery_sig_hex.as_deref() else {
                            return Err(("RECOVERY_SIG_REQUIRED".into(), "missing recovery_sig_hex".into()));
                        };
                        let acct_pk = existing_user
                            .as_ref()
                            .map(|u| u.account_ed25519_pk.as_str())
                            .unwrap_or(auth.device_cert.account_ed25519_pk.as_str());
                        if !verify_recovery_enroll_sig(
                            acct_pk,
                            challenge,
                            &uid,
                            &device_id,
                            auth.timestamp_ms,
                            rsig,
                        ) {
                            return Err(("INVALID_RECOVERY_SIG".into(), "recovery_sig_hex verification failed".into()));
                        }
                        emit_recovery_alert = true;
                    } else {
                        return Err((
                            "DEVICE_ENROLL_REQUIRED".into(),
                            "unknown device must present device_enroll_token or recovery_enroll".into(),
                        ));
                    }
                }
            }
        }

        // Now resolve tenant admission / roaming strictly
        let mut is_valid_rejoin = false;
        let effective_tenant: TenantRecord = if let Some(ref a1) = decoded_a1 {
            if !a1.domain_root_pk.eq_ignore_ascii_case(&topo.domain_root_pk)
                || a1.domain_id != topo.domain_id
            {
                return Err(("A1_INVALID".into(), "a1# domain_root_pk does not match this array".into()));
            }
            if a1.issued_at_sec > now_sec.saturating_add(300) {
                return Err(("A1_INVALID".into(), "a1# issued_at_sec is in the future".into()));
            }
            if now_sec > a1.exp_sec {
                return Err(("PASS_EXPIRED".into(), "a1# access pass has expired".into()));
            }
            if let Some(ref op) = a1.operator_cert {
                if self.is_delegation_revoked_anywhere(&topo, &op.delegation_id) {
                    return Err(("DELEGATION_REVOKED".into(), "operator delegation revoked".into()));
                }
                if now_sec > op.exp_sec {
                    return Err(("DELEGATION_REVOKED".into(), "operator delegation expired".into()));
                }
            }
            if topo.revoked_passes.iter().any(|p| p == &a1.pass_id) {
                return Err(("PASS_REVOKED".into(), "access pass is revoked in topology".into()));
            }
            if let Some(ref b_uid) = a1.bound_uid {
                if b_uid != &uid {
                    return Err(("PASS_BOUND_UID_MISMATCH".into(), "pass is bound to another uid".into()));
                }
            }
            let pass_issued_ms = (a1.issued_at_sec as i64).saturating_mul(1000);

            // Check authority tenant record whenever rejoining or on non-authority node to block leave+old-pass rejoin_epoch abuse
            let auth_tenant = if existing_tenant.as_ref().map(|t| t.status != "active").unwrap_or(true) {
                self.query_authority_tenant_status(&topo, &uid).await?
            } else {
                None
            };
            let merged_prior = match (&existing_tenant, &auth_tenant) {
                (Some(l), Some(r)) => {
                    if r.lattice_key() >= l.lattice_key() {
                        Some(r.clone())
                    } else {
                        Some(l.clone())
                    }
                }
                (Some(l), None) => Some(l.clone()),
                (None, Some(r)) => Some(r.clone()),
                (None, None) => None,
            };
            let prev_kicked_ms = merged_prior
                .as_ref()
                .map(|t| t.kicked_at_ms)
                .unwrap_or(0)
                .max(existing_tenant.as_ref().map(|t| t.kicked_at_ms).unwrap_or(0))
                .max(auth_tenant.as_ref().map(|t| t.kicked_at_ms).unwrap_or(0));

            if prev_kicked_ms > 0 && pass_issued_ms <= prev_kicked_ms {
                return Err((
                    "TENANT_PASS_PREDATES_KICK".into(),
                    "access pass was issued before tenant kick; a fresh pass is required".into(),
                ));
            }
            // Prevent self-pumping rejoin_epoch via leave_tenant + reusing the same old pass!
            if let Some(ref prior) = merged_prior {
                if prior.status == "left" && prior.pass_id == a1.pass_id && pass_issued_ms <= prior.updated_at_ms {
                    return Err((
                        "TENANT_PASS_PREDATES_KICK".into(),
                        "cannot rejoin after leaving using the same old pass; a newly issued pass is required".into(),
                    ));
                }
            }
            if topo.expires_at_ms > 0 && now > topo.expires_at_ms && merged_prior.is_none() {
                return Err(("DOMAIN_FIELD_INVALID".into(), "domain topology expired for new onboarding".into()));
            }

            // Consume enroll token BEFORE consuming pass if unknown device used enroll token
            if let Some(tok) = consume_enroll_token.take() {
                self.social.cas_consume_enroll_token(&uid, tok, now).await?;
            }

            // Anti-double-spend CAS: open passes AND all rejoins MUST hit deterministic CAS authority!
            let force_cas = merged_prior.as_ref().map(|t| t.status != "active").unwrap_or(false);
            let redeemed_pass = self.cas_redeem_access_pass(&topo, a1, &uid, now, force_cas).await?;
            let quota_bytes = if a1.quota_mb > 0 {
                (a1.quota_mb as u64)
                    .saturating_mul(1024 * 1024)
                    .min(topo.guest_pool_quota_bytes)
            } else {
                topo.default_tenant_quota_bytes
            };
            let next_rejoin = match &merged_prior {
                Some(t) if t.status != "active" => {
                    is_valid_rejoin = true;
                    t.rejoin_epoch.saturating_add(1)
                }
                Some(t) => t.rejoin_epoch,
                None => 0,
            };
            let next_policy_ver = merged_prior
                .as_ref()
                .map(|t| t.policy_ver.saturating_add(1))
                .unwrap_or(1);
            let rec = TenantRecord {
                uid: uid.clone(),
                status: "active".to_string(),
                scope: a1.scope.clone(),
                allow_remote_relay: a1.allow_remote_relay,
                quota_bytes,
                pass_id: redeemed_pass.pass_id.clone(),
                rejoin_epoch: next_rejoin,
                policy_ver: next_policy_ver,
                joined_at_ms: merged_prior.as_ref().map(|t| t.joined_at_ms).unwrap_or(now),
                updated_at_ms: now.max(merged_prior.as_ref().map(|t| t.updated_at_ms + 1).unwrap_or(now)),
                pass_issued_at_ms: pass_issued_ms,
                kicked_at_ms: prev_kicked_ms,
                kick_notice: None,
            };
            let (eff, _) = self
                .storage
                .upsert_tenant_monotonic(rec)
                .map_err(|e| ("STORAGE_ERROR".into(), e))?;
            self.record_and_spawn_domain_op(
                "upsert_tenant",
                serde_json::to_value(&eff).unwrap(),
                now,
            );
            eff
        } else if let Some(ref gc) = auth.tenant_grant_cert {
            // Check local active record first unless grant carries a strictly newer rejoin_epoch (post-kick rejoin roaming)
            let local_rejoin_ok = existing_tenant
                .as_ref()
                .map(|t| t.status == "active" && gc.rejoin_epoch <= t.rejoin_epoch)
                .unwrap_or(false);
            if local_rejoin_ok {
                if let Some(tok) = consume_enroll_token.take() {
                    self.social.cas_consume_enroll_token(&uid, tok, now).await?;
                }
                existing_tenant.unwrap()
            } else {
                // Verify raw TenantGrantCert JSON directly (zero unknown-field stripping!)
                if gc.uid != uid
                    || gc.domain_id != topo.domain_id
                    || !gc.domain_root_pk.eq_ignore_ascii_case(&topo.domain_root_pk)
                {
                    return Err(("A1_INVALID".into(), "tenant_grant_cert identity/domain mismatch".into()));
                }
                if now > gc.exp_ms {
                    return Err(("GRANT_EXPIRED".into(), "tenant_grant_cert has expired".into()));
                }
                let allowed_pks = topo.allowed_node_pks();
                let owned_fallback;
                let verify_target = if let Some(rv) = raw_grant_val {
                    rv
                } else {
                    owned_fallback = serde_json::to_value(gc).map_err(|e| ("A1_INVALID".into(), format!("{e}")))?;
                    &owned_fallback
                };
                verify_tenant_grant_cert_raw(verify_target, Some(&allowed_pks))
                    .map_err(|e| ("ADMIN_SIGNATURE_REQUIRED".into(), e))?;

                // Strictly verify against CAS authority; NEVER blindly insert permanent active if authority is unreachable or returns None!
                let remote_status = self.query_authority_tenant_status(&topo, &uid).await?;
                match remote_status {
                    Some(rt) if rt.status == "kicked" => {
                        let _ = self.storage.upsert_tenant_monotonic(rt);
                        return Err(("TENANT_KICKED".into(), "tenant was kicked on authority node".into()));
                    }
                    Some(rt) if rt.status == "active" => {
                        if let Some(tok) = consume_enroll_token.take() {
                            self.social.cas_consume_enroll_token(&uid, tok, now).await?;
                        }
                        let (eff, _) = self
                            .storage
                            .upsert_tenant_monotonic(rt)
                            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                        eff
                    }
                    Some(rt) => {
                        let _ = self.storage.upsert_tenant_monotonic(rt);
                        return Err(("TENANT_KICKED".into(), "tenant left array".into()));
                    }
                    None => {
                        return Err((
                            "ADMISSION_REQUIRED".into(),
                            "authority node has no active tenant record; a1# access pass is required".into(),
                        ));
                    }
                }
            }
        } else if let Some(t) = existing_tenant {
            if t.status == "kicked" {
                return Err(("TENANT_KICKED".into(), "tenant has been kicked from this array".into()));
            }
            if t.status != "active" {
                return Err(("TENANT_KICKED".into(), format!("tenant status is {}", t.status)));
            }
            if let Some(tok) = consume_enroll_token.take() {
                self.social.cas_consume_enroll_token(&uid, tok, now).await?;
            }
            t
        } else {
            return Err((
                "ADMISSION_REQUIRED".into(),
                "tenant_ed25519_v3 requires a1# access pass or valid TenantGrantCert".into(),
            ));
        };

        // Ensure Social user record exists (reactivate if this was a legitimate post-kick rejoin with a fresh pass)
        let user_rec = match existing_user {
            Some(mut u) => {
                if u.status != "active" {
                    if is_valid_rejoin {
                        if let Ok(Some(reactivated)) = self.social.storage.set_user_status_and_quota(
                            &uid,
                            Some("active"),
                            Some(effective_tenant.quota_bytes),
                            now,
                        ) {
                            u = reactivated;
                            self.social.record_and_spawn_replicate_op(
                                "upsert_user",
                                serde_json::to_value(&u).unwrap(),
                                now,
                            );
                        }
                    } else {
                        return Err(("ACCOUNT_REVOKED".into(), format!("account status is {}", u.status)));
                    }
                }
                u
            }
            None => {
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
                        max_disk_bytes: effective_tenant.quota_bytes,
                        max_bundle_plain_bytes: self
                            .social
                            .storage
                            .max_bundle_wire_bytes()
                            .saturating_sub(64 * 1024),
                        max_bundle_wire_bytes: self.social.storage.max_bundle_wire_bytes(),
                        retention_days: SOCIAL_DEFAULT_RETENTION_DAYS,
                    },
                    invited_by_tid: Some(effective_tenant.pass_id.clone()),
                    created_at_ms: now,
                    updated_at_ms: now,
                };
                self.social
                    .storage
                    .upsert_user(&rec)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                self.social
                    .record_and_spawn_replicate_op("upsert_user", serde_json::to_value(&rec).unwrap(), now);
                rec
            }
        };

        if needs_device_insert {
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
            self.social
                .storage
                .upsert_device(&dev_rec)
                .map_err(|e| ("STORAGE_ERROR".into(), e))?;
            self.social.record_and_spawn_replicate_op(
                "upsert_device",
                serde_json::to_value(&dev_rec).unwrap(),
                now,
            );
        } else {
            let _ = self.social.storage.touch_device_seen(&uid, &device_id, now);
        }

        if emit_recovery_alert {
            self.social
                .push_social_event_to_uid(
                    &uid,
                    "recovery_enroll_alert",
                    json!({
                        "uid": uid,
                        "device_id": device_id,
                        "label": auth.device_cert.label,
                        "platform": auth.device_cert.platform,
                        "enrolled_at_ms": now,
                    }),
                    None,
                )
                .await;
        }

        let grant_cert = self
            .sign_grant_for_tenant(&topo, &effective_tenant, now)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;
        let (admin_role, admin_permissions) = self.resolve_session_admin_role(
            false,
            &auth.device_cert.device_ed25519_pk,
            auth.operator_delegation_cert.as_ref(),
        );
        let mut quota_usage = self.storage.get_tenant_quota_usage(&uid).unwrap_or_default();
        quota_usage.quota_bytes = effective_tenant.quota_bytes;

        let account_cert = self
            .social
            .sign_account_admission_cert(&user_rec, &device_id);
        let (authorized_entities, authorized_rooms) = self
            .social
            .list_authorized_rooms_for_uid(&uid, false)
            .unwrap_or_default();

        Ok(AuthTenantV3Success {
            uid: uid.clone(),
            device_id: device_id.clone(),
            social_peer_id: format!("{uid}:{device_id}"),
            social_platform: auth.device_cert.platform.clone(),
            device_ed25519_pk: auth.device_cert.device_ed25519_pk.clone(),
            tenant_record: effective_tenant,
            grant_cert,
            admin_role,
            admin_permissions,
            domain_topology_raw: topo_raw,
            quota_usage,
            user_record: user_rec,
            account_cert,
            authorized_entities,
            authorized_rooms,
        })
    }

    // ---- Connection Registry & Tenant Private Fanout ----

    fn summarize_full_tenant_in_map(
        conns: &BTreeMap<u64, TenantConnHandle>,
        tenant_uid: &str,
        peer_id: &str,
    ) -> Option<OnlinePeerSummary> {
        let mut best_rank: (bool, bool, u64) = (false, false, 0);
        let mut machine_id = String::new();
        let mut role = String::new();
        let mut rpc_set = BTreeSet::new();
        let mut found = false;
        for c in conns.values() {
            if c.uid != tenant_uid
                || !c.is_tenant_v3
                || c.scope != "full_tenant"
                || c.peer_id != peer_id
            {
                continue;
            }
            let conn_rpc = extract_rpc_entities(&c.subscribed_tenant_entities);
            let rank = (
                !c.machine_id.trim().is_empty(),
                !conn_rpc.is_empty(),
                c.conn_id,
            );
            if !found || rank >= best_rank {
                best_rank = rank;
                machine_id = c.machine_id.clone();
                role = c.role.clone();
            }
            found = true;
            for ent in conn_rpc {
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

    fn list_full_tenant_summaries_in_map(
        conns: &BTreeMap<u64, TenantConnHandle>,
        tenant_uid: &str,
    ) -> Vec<OnlinePeerSummary> {
        let mut by_peer: BTreeMap<String, ((bool, bool, u64), String, String, BTreeSet<String>)> =
            BTreeMap::new();
        for c in conns.values() {
            if c.uid != tenant_uid || !c.is_tenant_v3 || c.scope != "full_tenant" {
                continue;
            }
            let conn_rpc = extract_rpc_entities(&c.subscribed_tenant_entities);
            let rank = (
                !c.machine_id.trim().is_empty(),
                !conn_rpc.is_empty(),
                c.conn_id,
            );
            let entry = by_peer.entry(c.peer_id.clone()).or_insert_with(|| {
                ((false, false, 0), String::new(), String::new(), BTreeSet::new())
            });
            if rank >= entry.0 {
                entry.0 = rank;
                entry.1 = c.machine_id.clone();
                entry.2 = c.role.clone();
            }
            for ent in conn_rpc {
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

    /// Non-blocking bounded frame enqueue safe to invoke while holding `self.conns` lock.
    /// Returns `(sent, kick_conn_id_if_over_limit)` so callers kick overflowing slow readers
    /// immediately AFTER dropping the lock without sacrificing presence frame ordering.
    fn try_send_frame_in_lock(&self, c: &TenantConnHandle, frame: Vec<u8>) -> (bool, Option<u64>) {
        let len = frame.len();
        if c.is_owner_dual {
            c.queued_bytes
                .fetch_add(len, std::sync::atomic::Ordering::AcqRel);
            if c.tx.try_send(frame).is_err() {
                let _ = c.queued_bytes.fetch_update(
                    std::sync::atomic::Ordering::AcqRel,
                    std::sync::atomic::Ordering::Acquire,
                    |v| Some(v.saturating_sub(len)),
                );
                return (false, None);
            }
            return (true, None);
        }
        match self.social.try_reserve_social_outbound(&c.queued_bytes, len) {
            crate::social_service::SendBoundedOutcome::Sent => {}
            crate::social_service::SendBoundedOutcome::ConnOverLimit => {
                return (false, Some(c.conn_id));
            }
            crate::social_service::SendBoundedOutcome::GlobalPoolFull
            | crate::social_service::SendBoundedOutcome::ChannelClosed => {
                return (false, None);
            }
        }
        match c.tx.try_send(frame) {
            Ok(()) => (true, None),
            Err(_) => {
                self.social.release_social_outbound(&c.queued_bytes, len);
                (false, Some(c.conn_id))
            }
        }
    }

    fn fanout_tenant_presence_in_lock(
        &self,
        conns: &BTreeMap<u64, TenantConnHandle>,
        tenant_uid: &str,
        peer_id: &str,
        machine_id: &str,
        role: &str,
        rpc_entities: Vec<String>,
        online: bool,
        to_kick: &mut Vec<u64>,
    ) {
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
        for c in conns.values() {
            if c.uid != tenant_uid
                || !c.is_tenant_v3
                || c.scope != "full_tenant"
                || c.peer_id == peer_id
            {
                continue;
            }
            let (_, kick_opt) = self.try_send_frame_in_lock(c, frame.clone());
            if let Some(kid) = kick_opt {
                to_kick.push(kid);
            }
        }
    }

    pub async fn register_tenant_conn(&self, handle: TenantConnHandle) {
        self.conns.write().await.insert(handle.conn_id, handle);
    }

    /// Atomically registers a non-owner_dual connection, computes its strictly isolated
    /// `online_peers` snapshot (non-empty ONLY for `full_tenant`), enqueues `0x03 AUTH_OK` at
    /// the head of its outbound channel, and notifies same-UID `full_tenant` siblings—all inside
    /// a single `conns` write lock so `0x08` frames can never reorder ahead of `AUTH_OK` or invert.
    pub async fn register_tenant_conn_and_enqueue_auth_ok<F>(
        &self,
        handle: TenantConnHandle,
        build_auth_ok: F,
    ) -> Result<(), String>
    where
        F: FnOnce(Vec<OnlinePeerSummary>) -> Result<Vec<u8>, String>,
    {
        let conn_id = handle.conn_id;
        let uid = handle.uid.clone();
        let peer_id = handle.peer_id.clone();
        let is_full_tenant_v3 = handle.is_tenant_v3 && handle.scope == "full_tenant";
        let mut to_kick = Vec::new();
        {
            let mut guard = self.conns.write().await;
            guard.insert(conn_id, handle);
            let online_peers = if is_full_tenant_v3 {
                Self::list_full_tenant_summaries_in_map(&guard, &uid)
            } else {
                Vec::new()
            };
            let auth_frame = match build_auth_ok(online_peers) {
                Ok(f) => f,
                Err(e) => {
                    guard.remove(&conn_id);
                    return Err(e);
                }
            };
            let sent = if let Some(self_conn) = guard.get(&conn_id) {
                self.try_send_frame_in_lock(self_conn, auth_frame).0
            } else {
                false
            };
            if !sent {
                guard.remove(&conn_id);
                return Err("AUTH_OK_ENQUEUE_FAILED".to_string());
            }
            if is_full_tenant_v3 {
                if let Some(summary) = Self::summarize_full_tenant_in_map(&guard, &uid, &peer_id) {
                    self.fanout_tenant_presence_in_lock(
                        &guard,
                        &uid,
                        &summary.peer_id,
                        &summary.machine_id,
                        &summary.role,
                        summary.rpc_entities,
                        true,
                        &mut to_kick,
                    );
                }
            }
        }
        for kid in to_kick {
            self.social.kick_conn_id(kid).await;
        }
        Ok(())
    }

    pub async fn unregister_tenant_conn(&self, conn_id: u64) {
        self.conns.write().await.remove(&conn_id);
    }

    /// Atomically unregisters `conn_id` and broadcasts the resulting `full_tenant` `0x08 PEER_PRESENCE`
    /// while still holding the `conns` write lock (strictly filtering `scope == "full_tenant"`).
    pub async fn unregister_tenant_conn_and_broadcast_presence(&self, conn_id: u64) {
        let mut to_kick = Vec::new();
        {
            let mut guard = self.conns.write().await;
            let Some((uid_key, peer_id_key)) = guard
                .get(&conn_id)
                .map(|c| (c.uid.clone(), c.peer_id.clone()))
            else {
                return;
            };
            let before = Self::summarize_full_tenant_in_map(&guard, &uid_key, &peer_id_key);
            let Some(removed) = guard.remove(&conn_id) else {
                return;
            };
            if removed.is_tenant_v3 && removed.scope == "full_tenant" {
                let after = Self::summarize_full_tenant_in_map(&guard, &removed.uid, &removed.peer_id);
                match (before, after) {
                    (Some(prev), Some(next)) if prev != next => {
                        self.fanout_tenant_presence_in_lock(
                            &guard,
                            &removed.uid,
                            &next.peer_id,
                            &next.machine_id,
                            &next.role,
                            next.rpc_entities,
                            true,
                            &mut to_kick,
                        );
                    }
                    (Some(prev), None) => {
                        self.fanout_tenant_presence_in_lock(
                            &guard,
                            &removed.uid,
                            &prev.peer_id,
                            &prev.machine_id,
                            &prev.role,
                            prev.rpc_entities,
                            false,
                            &mut to_kick,
                        );
                    }
                    _ => {}
                }
            }
        }
        for kid in to_kick {
            self.social.kick_conn_id(kid).await;
        }
    }

    /// Lists online peers strictly within the same `full_tenant` UID (zero cross-tenant leakage).
    /// All returned `rpc_entities` are unprefixed logical names (`L_catlink_rpc`, `L_catlink_rpc:<m>`).
    pub async fn list_online_tenant_peer_summaries(&self, tenant_uid: &str) -> Vec<OnlinePeerSummary> {
        let guard = self.conns.read().await;
        Self::list_full_tenant_summaries_in_map(&guard, tenant_uid)
    }

    pub async fn get_online_tenant_peer_summary(
        &self,
        tenant_uid: &str,
        peer_id: &str,
    ) -> Option<OnlinePeerSummary> {
        let guard = self.conns.read().await;
        Self::summarize_full_tenant_in_map(&guard, tenant_uid, peer_id)
    }

    /// Atomically updates a tenant connection's private subscriptions and, if its `full_tenant`
    /// `rpc_entities` changed, broadcasts the updated `0x08 PEER_PRESENCE` under the same write lock.
    pub async fn update_tenant_subscriptions_and_broadcast_presence(
        &self,
        conn_id: u64,
        uid: &str,
        add: &[String],
        remove: &[String],
    ) -> (Vec<String>, Vec<crate::social_protocol::RejectedSubscription>) {
        let mut to_kick = Vec::new();
        let (subs, rejected) = {
            let mut guard = self.conns.write().await;
            let (before_rpc, after_rpc, peer_id, is_full_tenant_v3, subs, rejected) = {
                let Some(conn) = guard.get_mut(&conn_id) else {
                    return (Vec::new(), Vec::new());
                };
                if conn.uid != uid {
                    return (Vec::new(), Vec::new());
                }
                let before_rpc = extract_rpc_entities(&conn.subscribed_tenant_entities);
                let mut rejected = Vec::new();
                for r in remove {
                    conn.subscribed_tenant_entities.remove(r);
                }
                for a in add {
                    if conn.scope != "full_tenant" {
                        rejected.push(crate::social_protocol::RejectedSubscription {
                            entity: a.clone(),
                            code: "NAMESPACE_FORBIDDEN".to_string(),
                        });
                        continue;
                    }
                    if !is_valid_tenant_private_entity(a) {
                        rejected.push(crate::social_protocol::RejectedSubscription {
                            entity: a.clone(),
                            code: "DOMAIN_FIELD_INVALID".to_string(),
                        });
                        continue;
                    }
                    if !conn.subscribed_tenant_entities.contains(a)
                        && conn.subscribed_tenant_entities.len() >= MAX_TENANT_SUBSCRIPTIONS
                    {
                        rejected.push(crate::social_protocol::RejectedSubscription {
                            entity: a.clone(),
                            code: "SUBSCRIPTION_LIMIT_EXCEEDED".to_string(),
                        });
                        continue;
                    }
                    conn.subscribed_tenant_entities.insert(a.clone());
                }
                let after_rpc = extract_rpc_entities(&conn.subscribed_tenant_entities);
                let peer_id = conn.peer_id.clone();
                let is_full = conn.is_tenant_v3 && conn.scope == "full_tenant";
                let subs: Vec<String> = conn.subscribed_tenant_entities.iter().cloned().collect();
                (before_rpc, after_rpc, peer_id, is_full, subs, rejected)
            };

            if is_full_tenant_v3 && after_rpc != before_rpc {
                if let Some(summary) = Self::summarize_full_tenant_in_map(&guard, uid, &peer_id) {
                    self.fanout_tenant_presence_in_lock(
                        &guard,
                        uid,
                        &summary.peer_id,
                        &summary.machine_id,
                        &summary.role,
                        summary.rpc_entities,
                        true,
                        &mut to_kick,
                    );
                }
            }
            (subs, rejected)
        };
        for kid in to_kick {
            self.social.kick_conn_id(kid).await;
        }
        (subs, rejected)
    }

    async fn send_frame_to_target(
        &self,
        conn_id: u64,
        is_owner_dual: bool,
        tx: &mpsc::Sender<Vec<u8>>,
        queued_bytes: &Arc<AtomicUsize>,
        frame: Vec<u8>,
    ) {
        if is_owner_dual {
            // OwnerDual connections NEVER touch the 24 MiB guest pool or get kicked by guest 1 MiB bounds!
            let len = frame.len();
            queued_bytes.fetch_add(len, std::sync::atomic::Ordering::AcqRel);
            if tx.try_send(frame).is_err() {
                let _ = queued_bytes.fetch_update(
                    std::sync::atomic::Ordering::AcqRel,
                    std::sync::atomic::Ordering::Acquire,
                    |v| Some(v.saturating_sub(len)),
                );
            }
        } else {
            let _ = self
                .social
                .send_bounded_to_guest(conn_id, tx, queued_bytes, frame)
                .await;
        }
    }

    pub async fn get_tenant_subscribed_entities(&self, conn_id: u64, uid: &str) -> Vec<String> {
        let guard = self.conns.read().await;
        guard
            .get(&conn_id)
            .filter(|c| c.uid == uid && c.is_tenant_v3 && c.scope == "full_tenant")
            .map(|c| c.subscribed_tenant_entities.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn fanout_tenant_envelope(
        &self,
        tenant_uid: &str,
        env: &RelayEnvelope,
        exclude_conn_id: Option<u64>,
    ) {
        let Ok(frame) = encode_json_frame(FRAME_RELAY_ENVELOPE, env) else {
            return;
        };
        let targets: Vec<(u64, bool, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| {
                    c.uid == tenant_uid
                        && c.is_tenant_v3
                        && c.scope == "full_tenant"
                        && Some(c.conn_id) != exclude_conn_id
                        && c.subscribed_tenant_entities.contains(&env.target_entity)
                })
                .map(|c| (c.conn_id, c.is_owner_dual, c.tx.clone(), Arc::clone(&c.queued_bytes)))
                .collect()
        };
        for (cid, is_owner, tx, qb) in targets {
            self.send_frame_to_target(cid, is_owner, &tx, &qb, frame.clone()).await;
        }
    }

    pub async fn fanout_tenant_state_update(
        &self,
        tenant_uid: &str,
        st: &StateTrackUpdate,
        exclude_conn_id: Option<u64>,
    ) {
        let Ok(frame) = encode_json_frame(FRAME_STATE_TRACK_UPDATE, st) else {
            return;
        };
        let targets: Vec<(u64, bool, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| {
                    c.uid == tenant_uid
                        && c.is_tenant_v3
                        && c.scope == "full_tenant"
                        && Some(c.conn_id) != exclude_conn_id
                        && (c.subscribed_tenant_entities.contains(&st.target_entity)
                            || c.peer_id == st.from_peer
                            || c.subscribed_tenant_entities.contains(&st.from_peer))
                })
                .map(|c| (c.conn_id, c.is_owner_dual, c.tx.clone(), Arc::clone(&c.queued_bytes)))
                .collect()
        };
        for (cid, is_owner, tx, qb) in targets {
            self.send_frame_to_target(cid, is_owner, &tx, &qb, frame.clone()).await;
        }
    }

    /// Broadcasts PEER_PRESENCE strictly within the same full_tenant uid (zero cross-tenant or chat_only visibility!).
    pub async fn broadcast_tenant_presence(
        &self,
        tenant_uid: &str,
        peer_id: &str,
        machine_id: &str,
        role: &str,
        rpc_entities: Vec<String>,
        online: bool,
    ) {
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
        let targets: Vec<(u64, bool, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| {
                    c.uid == tenant_uid
                        && c.is_tenant_v3
                        && c.scope == "full_tenant"
                        && c.peer_id != peer_id
                })
                .map(|c| (c.conn_id, c.is_owner_dual, c.tx.clone(), Arc::clone(&c.queued_bytes)))
                .collect()
        };
        for (cid, is_owner, tx, qb) in targets {
            self.send_frame_to_target(cid, is_owner, &tx, &qb, frame.clone()).await;
        }
    }

    /// Updates active connections' scope/allow_remote_relay and, if downgraded from `full_tenant`
    /// to `chat_only`, strips tenant subscriptions and atomically notifies sibling connections
    /// inside the same write-lock critical section.
    async fn update_live_tenant_scope(
        &self,
        target_uid: &str,
        new_scope: &str,
        new_allow_remote: bool,
    ) {
        let mut to_kick = Vec::new();
        {
            let mut guard = self.conns.write().await;
            let mut downgraded_peers: BTreeMap<String, (String, String)> = BTreeMap::new();
            let mut target_conn_ids: Vec<u64> = Vec::new();
            for c in guard.values_mut() {
                if c.uid != target_uid {
                    continue;
                }
                let was_full = c.is_tenant_v3 && c.scope == "full_tenant";
                if was_full && new_scope != "full_tenant" {
                    let had_rpc = !extract_rpc_entities(&c.subscribed_tenant_entities).is_empty();
                    if had_rpc {
                        downgraded_peers.insert(
                            c.peer_id.clone(),
                            (c.machine_id.clone(), c.role.clone()),
                        );
                    }
                    target_conn_ids.push(c.conn_id);
                }
                c.scope = new_scope.to_string();
                c.allow_remote_relay = new_allow_remote;
                if new_scope != "full_tenant" {
                    c.subscribed_tenant_entities.clear();
                }
            }
            for (peer_id, (machine_id, role)) in downgraded_peers {
                let Ok(frame) = encode_json_frame(
                    FRAME_PEER_PRESENCE,
                    &PeerPresence {
                        peer_id,
                        machine_id,
                        online: false,
                        role,
                        rpc_entities: Some(Vec::new()),
                        observed_at_ms: now_ms(),
                    },
                ) else {
                    continue;
                };
                for cid in &target_conn_ids {
                    if let Some(c) = guard.get(cid) {
                        let (_, kick_opt) = self.try_send_frame_in_lock(c, frame.clone());
                        if let Some(kid) = kick_opt {
                            to_kick.push(kid);
                        }
                    }
                }
            }
        }
        for kid in to_kick {
            self.social.kick_conn_id(kid).await;
        }
    }

    pub async fn broadcast_domain_topology(&self, topo_raw: &serde_json::Value) {
        let Ok(frame) = encode_json_frame(FRAME_DOMAIN_TOPOLOGY_UPDATE, topo_raw) else {
            return;
        };
        // Only broadcast full DomainTopology to owner_dual, tenant_v3, or delegated operators (never plain social friends!)
        let targets: Vec<(u64, bool, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| c.is_owner_dual || c.is_tenant_v3 || c.admin_role != "none")
                .map(|c| (c.conn_id, c.is_owner_dual, c.tx.clone(), Arc::clone(&c.queued_bytes)))
                .collect()
        };
        for (cid, is_owner, tx, qb) in targets {
            self.send_frame_to_target(cid, is_owner, &tx, &qb, frame.clone()).await;
        }
    }

    pub async fn push_domain_event_to_uid(
        &self,
        uid: &str,
        domain_id: &str,
        event: &str,
        payload: serde_json::Value,
    ) {
        let Ok(frame) = encode_json_frame(
            FRAME_DOMAIN_EVENT,
            &DomainEventFrame {
                event: event.to_string(),
                domain_id: domain_id.to_string(),
                payload,
                created_at_ms: now_ms(),
            },
        ) else {
            return;
        };
        let targets: Vec<(u64, bool, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)> = {
            let guard = self.conns.read().await;
            guard
                .values()
                .filter(|c| c.uid == uid)
                .map(|c| (c.conn_id, c.is_owner_dual, c.tx.clone(), Arc::clone(&c.queued_bytes)))
                .collect()
        };
        for (cid, is_owner, tx, qb) in targets {
            self.send_frame_to_target(cid, is_owner, &tx, &qb, frame.clone()).await;
        }
    }

    pub async fn kick_tenant_connections(&self, uid: &str) {
        self.social.kick_user(uid).await;
    }

    pub async fn is_conn_full_tenant(&self, conn_id: u64, uid: &str) -> bool {
        self.conns
            .read()
            .await
            .get(&conn_id)
            .map(|c| c.uid == uid && c.scope == "full_tenant")
            .unwrap_or(false)
    }
}

impl DomainService {
    // ---- 0x60 DOMAIN_CONTROL (Complete 14 Actions) ----

    #[allow(clippy::too_many_arguments)]
    pub async fn handle_domain_control(
        self: &Arc<Self>,
        conn_id: u64,
        uid: &str,
        device_id: &str,
        device_ed25519_pk: &str,
        is_owner_dual: bool,
        req: DomainControlReq,
    ) -> DomainControlRes {
        let now = now_ms();
        let now_sec = (now / 1000).max(0) as u32;
        let req_id = req.req_id.clone();
        let action = req.action.clone();

        match action.as_str() {
            // === Tenant Read / Self-Management Actions (4) ===
            "get_array_status" => {
                let Some(topo_raw) = self.storage.get_domain_topology_raw().ok().flatten() else {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_NOT_INITIALIZED",
                        "domain is not initialized",
                    );
                };
                let Some(topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_NOT_INITIALIZED",
                        "domain is not initialized",
                    );
                };
                let tenant = self.storage.get_tenant(uid).ok().flatten();
                let (conn_is_tenant_v3, mut admin_role, mut admin_permissions) = {
                    let mut guard = self.conns.write().await;
                    if let Some(c) = guard.get_mut(&conn_id) {
                        if is_owner_dual {
                            let (r, p) = self.resolve_session_admin_role(true, device_ed25519_pk, None);
                            c.admin_role = r.clone();
                            c.admin_permissions = p.clone();
                            (c.is_tenant_v3, r, p)
                        } else {
                            let exp_stale = c
                                .admin_delegation_exp_sec
                                .map(|e| now_sec > e)
                                .unwrap_or(false);
                            let revoked = c
                                .admin_delegation_id
                                .as_deref()
                                .map(|did| self.is_delegation_revoked_anywhere(&topo, did))
                                .unwrap_or(false);
                            if c.admin_role != "none" && (exp_stale || revoked) {
                                c.admin_role = "none".to_string();
                                c.admin_permissions.clear();
                                c.admin_delegation_id = None;
                                c.admin_delegation_exp_sec = None;
                            }
                            (c.is_tenant_v3, c.admin_role.clone(), c.admin_permissions.clone())
                        }
                    } else {
                        let (r, p) = self.resolve_session_admin_role(is_owner_dual, device_ed25519_pk, None);
                        (false, r, p)
                    }
                };
                if is_owner_dual && admin_role == "none" {
                    let (r, p) = self.resolve_session_admin_role(true, device_ed25519_pk, None);
                    admin_role = r;
                    admin_permissions = p;
                }
                let is_active_tenant = tenant.as_ref().map(|t| t.status == "active").unwrap_or(false);
                if !is_owner_dual && !conn_is_tenant_v3 && admin_role == "none" && !is_active_tenant {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "NAMESPACE_FORBIDDEN",
                        "plain social friend cannot read full domain topology",
                    );
                }
                let mut usage = self.storage.get_tenant_quota_usage(uid).unwrap_or_default();
                usage.quota_bytes = tenant
                    .as_ref()
                    .map(|t| t.quota_bytes)
                    .unwrap_or_else(|| self.storage.get_default_tenant_quota_bytes());
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "domain_topology": topo_raw,
                        "tenant": tenant,
                        "quota_usage": usage,
                        "admin_role": admin_role,
                        "admin_permissions": admin_permissions,
                        "node_id": self.cluster.node_id(),
                        "node_ed25519_pk": self.node_key.pk_hex,
                    }),
                )
            }

            "refresh_tenant_grant" => {
                let Some(topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                if topo.revoked_tenants.iter().any(|u| u == uid)
                    || topo.local_blocked_uids.iter().any(|u| u == uid)
                {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "tenant is revoked or blocked");
                }
                let Some(tenant) = self.storage.get_tenant(uid).ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "no active tenant record");
                };
                if tenant.status != "active" {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "tenant is not active");
                }
                match self.sign_grant_for_tenant(&topo, &tenant, now) {
                    Ok(grant) => DomainControlRes::ok(req_id, action, json!({ "tenant_grant_cert": grant })),
                    Err(e) => DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                }
            }

            "leave_tenant" => {
                if is_owner_dual {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_FIELD_INVALID",
                        "owner_dual_v2 cannot call leave_tenant",
                    );
                }
                let Some(topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                let Some(existing) = self.storage.get_tenant(uid).ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "no active tenant record");
                };
                if existing.status != "active" {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "tenant is not active");
                }
                // Must be self-signed by current authenticated device_ed25519_pk with anti-replay nonce!
                let (signer_pk, nonce, ts, _) = match verify_domain_control_raw(
                    &topo.domain_id,
                    self.cluster.node_id(),
                    &action,
                    &req.params,
                ) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", e),
                };
                if !signer_pk.eq_ignore_ascii_case(device_ed25519_pk) {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "ADMIN_SIGNATURE_REQUIRED",
                        "leave_tenant must be signed by current device key",
                    );
                }
                if (now - ts).abs() > DOMAIN_CTL_TIMESTAMP_WINDOW_MS {
                    return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", "timestamp skew");
                }
                if ts <= existing.updated_at_ms {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "EPOCH_CONFLICT",
                        "timestamp_ms must be strictly greater than tenant.updated_at_ms",
                    );
                }
                if let Err((c, m)) = self.check_and_record_nonce(false, &topo.domain_id, &signer_pk, &nonce, now).await {
                    return DomainControlRes::err(req_id, action, c, m);
                }

                let left_rec = TenantRecord {
                    uid: uid.to_string(),
                    status: "left".to_string(),
                    scope: existing.scope.clone(),
                    allow_remote_relay: false,
                    quota_bytes: existing.quota_bytes,
                    pass_id: existing.pass_id.clone(),
                    rejoin_epoch: existing.rejoin_epoch,
                    policy_ver: existing.policy_ver.saturating_add(1),
                    joined_at_ms: existing.joined_at_ms,
                    updated_at_ms: ts,
                    pass_issued_at_ms: existing.pass_issued_at_ms,
                    kicked_at_ms: existing.kicked_at_ms,
                    kick_notice: None,
                };
                let (eff, _) = match self.storage.upsert_tenant_monotonic(left_rec) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                };
                let _ = self.storage.delete_tenant_webhooks(uid);
                let purged_tenant = self.storage.purge_tenant_data(uid).unwrap_or(0);
                let purged_social = self.social.storage.purge_user_personal_mailbox(uid).unwrap_or(0);
                let purged = purged_tenant.saturating_add(purged_social);
                self.record_and_spawn_domain_op(
                    "leave_tenant",
                    json!({ "tenant": eff, "purge_cloud_data": true }),
                    now,
                );
                // Immediately mark all active connections of this tenant non-full_tenant, then disconnect shortly after response flushes
                {
                    let mut guard = self.conns.write().await;
                    for c in guard.values_mut() {
                        if c.uid == uid {
                            c.scope = "chat_only".to_string();
                            c.allow_remote_relay = false;
                            c.subscribed_tenant_entities.clear();
                        }
                    }
                }
                let other_uid = uid.to_string();
                let svc = Arc::clone(self);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    svc.kick_tenant_connections(&other_uid).await;
                });
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({ "uid": uid, "status": "left", "purged_bytes": purged }),
                )
            }

            "register_tenant_webhook" => {
                let Some(topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                if topo.revoked_tenants.iter().any(|u| u == uid)
                    || topo.local_blocked_uids.iter().any(|u| u == uid)
                {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "tenant is revoked or blocked");
                }
                let Some(tenant) = self.storage.get_tenant(uid).ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "tenant record missing");
                };
                if tenant.status != "active" || tenant.scope != "full_tenant" {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "NAMESPACE_FORBIDDEN",
                        "register_tenant_webhook requires active full_tenant scope",
                    );
                }
                let existing_hooks = self.storage.list_tenant_webhooks(uid).unwrap_or_default();
                if existing_hooks.len() >= DOMAIN_MAX_WEBHOOKS_PER_TENANT {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "QUOTA_EXCEEDED",
                        format!("max {DOMAIN_MAX_WEBHOOKS_PER_TENANT} webhooks per tenant reached"),
                    );
                }
                let (signer_pk, nonce, ts, _) = match verify_domain_control_raw(
                    &topo.domain_id,
                    self.cluster.node_id(),
                    &action,
                    &req.params,
                ) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", e),
                };
                if !signer_pk.eq_ignore_ascii_case(device_ed25519_pk) {
                    return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", "must sign with device key");
                }
                if (now - ts).abs() > DOMAIN_CTL_TIMESTAMP_WINDOW_MS {
                    return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", "timestamp skew");
                }
                if let Err((c, m)) = self.check_and_record_nonce(false, &topo.domain_id, &signer_pk, &nonce, now).await {
                    return DomainControlRes::err(req_id, action, c, m);
                }
                let target_entity = req
                    .params
                    .get("target_entity")
                    .and_then(|v| v.as_str())
                    .unwrap_or("P_owner");
                if !is_valid_tenant_private_entity(target_entity) {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "invalid target_entity");
                }
                let user_rec = match self.social.storage.get_user(uid) {
                    Ok(Some(u)) => u,
                    _ => return DomainControlRes::err(req_id, action, "STORAGE_ERROR", "user record missing"),
                };
                let github_secret = req
                    .params
                    .get("github_secret")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let hook_token = format!("thk_{}", random_hex(16));
                let rec = TenantWebhookRecord {
                    hook_token: hook_token.clone(),
                    domain_id: topo.domain_id.clone(),
                    tenant_uid: uid.to_string(),
                    target_entity: target_entity.to_string(),
                    account_x25519_pk: user_rec.account_x25519_pk,
                    github_secret,
                    created_at_ms: now,
                };
                if let Err(e) = self.storage.register_tenant_webhook(rec.clone()) {
                    return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                self.record_and_spawn_domain_op(
                    "register_tenant_webhook",
                    serde_json::to_value(&rec).unwrap(),
                    now,
                );
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "hook_token": hook_token,
                        "hook_path": format!("/hook/{hook_token}"),
                        "target_entity": target_entity,
                    }),
                )
            }

            // === Admin Read Actions (4) ===
            "get_domain_overview" | "list_passes" | "list_tenants" | "list_delegations" => {
                if let Err((code, msg)) = self
                    .authorize_admin_read(conn_id, is_owner_dual, device_ed25519_pk, &req.params, now_sec)
                    .await
                {
                    return DomainControlRes::err(req_id, action, code, msg);
                }
                match action.as_str() {
                    "get_domain_overview" => {
                        let topo = self.storage.get_domain_topology_raw().ok().flatten();
                        let stats = self.storage.stats().unwrap_or_default();
                        let online_guests = self
                            .conns
                            .read()
                            .await
                            .values()
                            .filter(|c| c.is_tenant_v3)
                            .count();
                        DomainControlRes::ok(
                            req_id,
                            action,
                            json!({
                                "domain_topology": topo,
                                "stats": stats,
                                "online_tenant_conns": online_guests,
                                "node_id": self.cluster.node_id(),
                                "node_ed25519_pk": self.node_key.pk_hex,
                            }),
                        )
                    }
                    "list_passes" => {
                        let passes = self.storage.list_access_passes().unwrap_or_default();
                        DomainControlRes::ok(req_id, action, json!({ "passes": passes }))
                    }
                    "list_tenants" => {
                        let tenants = self.storage.list_tenants().unwrap_or_default();
                        let mut enriched = Vec::with_capacity(tenants.len());
                        for t in tenants {
                            let mut u = self.storage.get_tenant_quota_usage(&t.uid).unwrap_or_default();
                            u.quota_bytes = t.quota_bytes;
                            enriched.push(json!({
                                "tenant": t,
                                "quota_usage": u,
                            }));
                        }
                        DomainControlRes::ok(req_id, action, json!({ "tenants": enriched }))
                    }
                    "list_delegations" => {
                        let topo = self.storage.get_domain_topology().ok().flatten();
                        let revoked = topo
                            .as_ref()
                            .map(|t| self.merged_revoked_delegations(t))
                            .unwrap_or_default();
                        DomainControlRes::ok(req_id, action, json!({ "revoked_delegations": revoked }))
                    }
                    _ => unreachable!(),
                }
            }

            // === Admin Write Actions (7) ===
            "init_domain" => {
                // Cold-start anti-hijack: ONLY allowed while domain_root_pk is None AND session is authenticated owner_dual_v2!
                if !is_owner_dual {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "ADMIN_SIGNATURE_REQUIRED",
                        "init_domain strictly requires authenticated owner_dual_v2 session",
                    );
                }
                if self.storage.get_domain_topology().ok().flatten().is_some() {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_ALREADY_INITIALIZED",
                        "logical array domain is already initialized",
                    );
                }
                let Some(topo_val) = req.params.get("domain_topology") else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing domain_topology");
                };
                let topo_bytes = serde_json::to_vec(topo_val).unwrap_or_default();
                if topo_bytes.len() > DOMAIN_MAX_TOPOLOGY_BYTES {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "topology exceeds 64 KiB");
                }
                let pre_anchored = self.storage.get_domain_root_pk().ok().flatten();
                let (domain_id, root_pk_hex, _epoch, _updated, _hash) = match verify_domain_topology_raw(
                    topo_val,
                    pre_anchored.as_deref(),
                ) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", e),
                };
                // Also verify anti-replay auth_sig signed by domain_root_sk!
                let (signer_pk, nonce, ts, delegation) = match verify_domain_control_raw(
                    &domain_id,
                    self.cluster.node_id(),
                    &action,
                    &req.params,
                ) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", e),
                };
                if delegation.is_some() || !signer_pk.eq_ignore_ascii_case(&root_pk_hex) {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "ADMIN_SIGNATURE_REQUIRED",
                        "init_domain must be signed directly by domain_root_sk",
                    );
                }
                if (now - ts).abs() > DOMAIN_CTL_TIMESTAMP_WINDOW_MS {
                    return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", "timestamp skew");
                }
                if let Err((c, m)) = self.check_and_record_nonce(true, &domain_id, &signer_pk, &nonce, now).await {
                    return DomainControlRes::err(req_id, action, c, m);
                }
                let parsed: DomainTopology = match serde_json::from_value(topo_val.clone()) {
                    Ok(t) => t,
                    Err(e) => return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", format!("{e}")),
                };
                if let Err(e) = self.storage.save_domain_topology(topo_val, &parsed) {
                    return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                // Upgrade live owner_dual_v2 sessions immediately so get_array_status never sees stale "none"
                {
                    let (r, p) = self.resolve_session_admin_role(true, device_ed25519_pk, None);
                    let mut guard = self.conns.write().await;
                    for c in guard.values_mut() {
                        if c.is_owner_dual {
                            c.admin_role = r.clone();
                            c.admin_permissions = p.clone();
                        }
                    }
                }
                self.record_and_spawn_domain_op("upsert_topology", topo_val.clone(), now);
                self.broadcast_domain_topology(topo_val).await;
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "domain_id": domain_id,
                        "domain_root_pk": root_pk_hex,
                        "epoch": parsed.epoch,
                        "node_ed25519_pk": self.node_key.pk_hex,
                    }),
                )
            }

            "push_domain_topology" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                let Some(topo_val) = req.params.get("domain_topology") else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing domain_topology");
                };
                let topo_bytes = serde_json::to_vec(topo_val).unwrap_or_default();
                if topo_bytes.len() > DOMAIN_MAX_TOPOLOGY_BYTES {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "topology exceeds 64 KiB");
                }
                if let Err((c, m)) = self
                    .authorize_admin_write(
                        &cur_topo,
                        &action,
                        &req.params,
                        Some(PERM_MANAGE_NODES),
                        true, // Root-signed topology update
                        now,
                        now_sec,
                    )
                    .await
                {
                    return DomainControlRes::err(req_id, action, c, m);
                }
                match self.apply_incoming_topology(topo_val, now).await {
                    Ok(applied) => DomainControlRes::ok(
                        req_id,
                        action,
                        json!({ "applied": applied, "domain_topology": self.storage.get_domain_topology_raw().ok().flatten() }),
                    ),
                    Err((c, m)) if c == "EPOCH_CONFLICT" => DomainControlRes {
                        req_id,
                        ok: false,
                        action,
                        data: Some(json!({ "domain_topology": self.storage.get_domain_topology_raw().ok().flatten() })),
                        error_code: Some(c),
                        error_message: Some(m),
                    },
                    Err((c, m)) => DomainControlRes::err(req_id, action, c, m),
                }
            }

            "register_access_pass" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                if let Err((c, m)) = self
                    .authorize_admin_write(&cur_topo, &action, &req.params, Some(PERM_ISSUE_PASS), false, now, now_sec)
                    .await
                {
                    return DomainControlRes::err(req_id, action, c, m);
                }
                let Some(a1_str) = req.params.get("access_pass_a1").and_then(|v| v.as_str()) else {
                    return DomainControlRes::err(req_id, action, "A1_INVALID", "missing access_pass_a1");
                };
                let dec = match decode_array_access_pass_a1(a1_str) {
                    Ok(d) => d,
                    Err(e) => {
                        let code = if e.starts_with("UNSUPPORTED_A1_FLAGS") {
                            "UNSUPPORTED_A1_FLAGS"
                        } else {
                            "A1_INVALID"
                        };
                        return DomainControlRes::err(req_id, action, code, e);
                    }
                };
                if !dec.domain_root_pk.eq_ignore_ascii_case(&cur_topo.domain_root_pk) {
                    return DomainControlRes::err(req_id, action, "A1_INVALID", "a1# root pk mismatch");
                }
                if dec.issued_at_sec > now_sec.saturating_add(300) {
                    return DomainControlRes::err(req_id, action, "A1_INVALID", "a1# issued_at_sec in future");
                }
                if now_sec > dec.exp_sec {
                    return DomainControlRes::err(req_id, action, "PASS_EXPIRED", "a1# access pass already expired");
                }
                if cur_topo.revoked_passes.iter().any(|p| p == &dec.pass_id) {
                    return DomainControlRes::err(req_id, action, "PASS_REVOKED", "a1# pass_id is revoked in topology");
                }
                if let Some(ref op) = dec.operator_cert {
                    if self.is_delegation_revoked_anywhere(&cur_topo, &op.delegation_id)
                        || now_sec > op.exp_sec
                    {
                        return DomainControlRes::err(
                            req_id,
                            action,
                            "DELEGATION_REVOKED",
                            "operator delegation revoked or expired",
                        );
                    }
                }
                let rec = AccessPassRecord {
                    pass_id: dec.pass_id.clone(),
                    domain_id: dec.domain_id.clone(),
                    issued_at_sec: dec.issued_at_sec,
                    exp_sec: dec.exp_sec,
                    max_uses: dec.max_uses,
                    used_count: 0,
                    redeemed_uids: Vec::new(),
                    scope: dec.scope.clone(),
                    allow_remote_relay: dec.allow_remote_relay,
                    quota_mb: dec.quota_mb,
                    bound_uid: dec.bound_uid.clone(),
                    label: dec.label.clone(),
                    revoked: false,
                    updated_at_ms: now,
                };
                match self.storage.upsert_access_pass(rec) {
                    Ok(saved) => {
                        self.record_and_spawn_domain_op(
                            "upsert_pass",
                            serde_json::to_value(&saved).unwrap(),
                            now,
                        );
                        DomainControlRes::ok(req_id, action, json!({ "pass": saved }))
                    }
                    Err(e) => DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                }
            }

            "revoke_access_pass" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                let auth_ts = match self
                    .authorize_admin_write(&cur_topo, &action, &req.params, Some(PERM_REVOKE_PASS), false, now, now_sec)
                    .await
                {
                    Ok(ts) => ts,
                    Err((c, m)) => return DomainControlRes::err(req_id, action, c, m),
                };
                let Some(pass_id) = req.params.get("pass_id").and_then(|v| v.as_str()) else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing pass_id");
                };
                if let Ok(Some(ex)) = self.storage.get_access_pass(pass_id) {
                    if auth_ts <= ex.updated_at_ms {
                        return DomainControlRes::err(
                            req_id,
                            action,
                            "EPOCH_CONFLICT",
                            "timestamp_ms must be strictly greater than pass.updated_at_ms",
                        );
                    }
                }
                match self.storage.revoke_access_pass(pass_id, auth_ts) {
                    Ok(_) => {
                        self.record_and_spawn_domain_op(
                            "revoke_pass",
                            json!({ "pass_id": pass_id, "updated_at_ms": auth_ts }),
                            now,
                        );
                        DomainControlRes::ok(req_id, action, json!({ "pass_id": pass_id, "revoked": true }))
                    }
                    Err(e) => DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                }
            }

            "update_tenant_policy" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                let auth_ts = match self
                    .authorize_admin_write(&cur_topo, &action, &req.params, Some(PERM_SET_QUOTA), false, now, now_sec)
                    .await
                {
                    Ok(ts) => ts,
                    Err((c, m)) => return DomainControlRes::err(req_id, action, c, m),
                };
                let Some(target_uid) = req.params.get("target_uid").and_then(|v| v.as_str()) else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing target_uid");
                };
                let Some(mut tenant) = self.storage.get_tenant(target_uid).ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "target tenant not found");
                };
                if tenant.status != "active" {
                    return DomainControlRes::err(req_id, action, "TENANT_KICKED", "cannot update policy of non-active tenant");
                }
                if auth_ts <= tenant.updated_at_ms {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "EPOCH_CONFLICT",
                        "timestamp_ms must be strictly greater than tenant.updated_at_ms",
                    );
                }
                if let Some(qb) = req.params.get("quota_bytes").and_then(|v| v.as_u64()) {
                    tenant.quota_bytes = qb.clamp(32 * 1024 * 1024, cur_topo.guest_pool_quota_bytes);
                } else if let Some(qmb) = req.params.get("quota_mb").and_then(|v| v.as_u64()) {
                    tenant.quota_bytes = (qmb.clamp(32, 8192) * 1024 * 1024).min(cur_topo.guest_pool_quota_bytes);
                }
                if let Some(sc_val) = req.params.get("scope") {
                    if !sc_val.is_null() {
                        match sc_val.as_str() {
                            Some("chat_only") | Some("full_tenant") => {
                                tenant.scope = sc_val.as_str().unwrap().to_string();
                            }
                            _ => {
                                return DomainControlRes::err(
                                    req_id,
                                    action,
                                    "DOMAIN_FIELD_INVALID",
                                    "scope must be 'chat_only' or 'full_tenant'",
                                );
                            }
                        }
                    }
                }
                if let Some(arr) = req.params.get("allow_remote_relay").and_then(|v| v.as_bool()) {
                    tenant.allow_remote_relay = arr;
                }
                tenant.policy_ver = tenant.policy_ver.saturating_add(1);
                tenant.updated_at_ms = auth_ts;

                let (eff, _) = match self.storage.upsert_tenant_monotonic(tenant) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                };
                if let Ok(Some(updated_u)) = self.social.storage.set_user_status_and_quota(
                    target_uid,
                    None,
                    Some(eff.quota_bytes),
                    now,
                ) {
                    self.social.record_and_spawn_replicate_op(
                        "upsert_user",
                        serde_json::to_value(&updated_u).unwrap(),
                        now,
                    );
                }
                // Update active connections' scope immediately (strip tenant subs & revoke presence if downgraded!)
                self.update_live_tenant_scope(target_uid, &eff.scope, eff.allow_remote_relay)
                    .await;
                if let Ok(new_grant) = self.sign_grant_for_tenant(&cur_topo, &eff, now) {
                    self.push_domain_event_to_uid(
                        target_uid,
                        &cur_topo.domain_id,
                        "tenant_grant_updated",
                        json!({ "tenant": eff, "tenant_grant_cert": new_grant }),
                    )
                    .await;
                }
                self.record_and_spawn_domain_op(
                    "upsert_tenant",
                    serde_json::to_value(&eff).unwrap(),
                    now,
                );
                DomainControlRes::ok(req_id, action, json!({ "tenant": eff }))
            }

            "kick_tenant" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                let auth_ts = match self
                    .authorize_admin_write(&cur_topo, &action, &req.params, Some(PERM_KICK_TENANT), false, now, now_sec)
                    .await
                {
                    Ok(ts) => ts,
                    Err((c, m)) => return DomainControlRes::err(req_id, action, c, m),
                };
                let Some(target_uid) = req.params.get("target_uid").and_then(|v| v.as_str()) else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing target_uid");
                };
                if !is_valid_uid_strict(target_uid) {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "invalid target_uid");
                }
                if self.social.storage.get_owner_uid().ok().flatten().as_deref() == Some(target_uid) {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_FIELD_INVALID",
                        "cannot kick array owner uid",
                    );
                }
                let purge_cloud_data = req
                    .params
                    .get("purge_cloud_data")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let existing = self.storage.get_tenant(target_uid).ok().flatten();
                if let Some(ref ex) = existing {
                    if auth_ts <= ex.updated_at_ms {
                        return DomainControlRes::err(
                            req_id,
                            action,
                            "EPOCH_CONFLICT",
                            "timestamp_ms must be strictly greater than tenant.updated_at_ms",
                        );
                    }
                }
                let next_rejoin = existing.as_ref().map(|t| t.rejoin_epoch).unwrap_or(0);
                // Optional signed TenantKickNotice for cryptographic portability across clouds
                let mut parsed_notice: Option<TenantKickNotice> = None;
                if let Some(kn_val) = req.params.get("kick_notice") {
                    if !kn_val.is_null() {
                        let merged_revoked = self.merged_revoked_delegations(&cur_topo);
                        if let Err(e) = verify_tenant_kick_notice_raw(
                            kn_val,
                            &cur_topo.domain_root_pk,
                            Some(now_sec),
                            &merged_revoked,
                        ) {
                            return DomainControlRes::err(req_id, action, "ADMIN_SIGNATURE_REQUIRED", e);
                        }
                        let kn: TenantKickNotice = match serde_json::from_value(kn_val.clone()) {
                            Ok(v) => v,
                            Err(e) => return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", format!("invalid kick_notice: {e}")),
                        };
                        if kn.target_uid != target_uid
                            || kn.purge_cloud_data != purge_cloud_data
                            || kn.rejoin_epoch != next_rejoin
                        {
                            return DomainControlRes::err(
                                req_id,
                                action,
                                "DOMAIN_FIELD_INVALID",
                                "kick_notice fields mismatch request (target_uid/purge_cloud_data/rejoin_epoch)",
                            );
                        }
                        parsed_notice = Some(kn);
                    }
                }
                let kicked_at = auth_ts;
                let kicked_rec = TenantRecord {
                    uid: target_uid.to_string(),
                    status: "kicked".to_string(),
                    scope: existing.as_ref().map(|t| t.scope.clone()).unwrap_or_else(|| "chat_only".into()),
                    allow_remote_relay: false,
                    quota_bytes: existing.as_ref().map(|t| t.quota_bytes).unwrap_or(0),
                    pass_id: existing.as_ref().map(|t| t.pass_id.clone()).unwrap_or_default(),
                    rejoin_epoch: next_rejoin,
                    policy_ver: existing.as_ref().map(|t| t.policy_ver.saturating_add(1)).unwrap_or(1),
                    joined_at_ms: existing.as_ref().map(|t| t.joined_at_ms).unwrap_or(now),
                    updated_at_ms: kicked_at,
                    pass_issued_at_ms: existing.as_ref().map(|t| t.pass_issued_at_ms).unwrap_or(0),
                    kicked_at_ms: kicked_at,
                    kick_notice: parsed_notice,
                };
                let (eff, _) = match self.storage.upsert_tenant_monotonic(kicked_rec) {
                    Ok(v) => v,
                    Err(e) => return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e),
                };
                // Strict kick ordering: delete webhooks ALWAYS -> revoke in social.redb -> push event & kick conns -> purge data
                let _ = self.storage.delete_tenant_webhooks(target_uid);
                if let Ok(Some(revoked_u)) = self.social.storage.set_user_status_and_quota(
                    target_uid,
                    Some("revoked"),
                    None,
                    now,
                ) {
                    self.social.record_and_spawn_replicate_op(
                        "upsert_user",
                        serde_json::to_value(&revoked_u).unwrap(),
                        now,
                    );
                }
                self.push_domain_event_to_uid(
                    target_uid,
                    &cur_topo.domain_id,
                    "tenant_kicked",
                    json!({
                        "uid": target_uid,
                        "kicked_at_ms": kicked_at,
                        "purge_cloud_data": purge_cloud_data,
                        "kick_notice": eff.kick_notice,
                    }),
                )
                .await;
                self.kick_tenant_connections(target_uid).await;
                let purged_bytes = if purge_cloud_data {
                    let pt = self.storage.purge_tenant_data(target_uid).unwrap_or(0);
                    let ps = self.social.storage.purge_user_personal_mailbox(target_uid).unwrap_or(0);
                    pt.saturating_add(ps)
                } else {
                    0
                };
                self.record_and_spawn_domain_op(
                    "kick_tenant",
                    json!({ "tenant": eff, "purge_cloud_data": purge_cloud_data }),
                    now,
                );
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({
                        "target_uid": target_uid,
                        "status": "kicked",
                        "kicked_at_ms": kicked_at,
                        "purged_bytes": purged_bytes,
                    }),
                )
            }

            "revoke_delegation" => {
                let Some(cur_topo) = self.storage.get_domain_topology().ok().flatten() else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_NOT_INITIALIZED", "not initialized");
                };
                // Only domain_root_sk can revoke delegations (operators never hold manage_delegations)!
                if let Err((c, m)) = self
                    .authorize_admin_write(&cur_topo, &action, &req.params, None, true, now, now_sec)
                    .await
                {
                    return DomainControlRes::err(req_id, action, c, m);
                }
                let Some(delegation_id) = req.params.get("delegation_id").and_then(|v| v.as_str()) else {
                    return DomainControlRes::err(req_id, action, "DOMAIN_FIELD_INVALID", "missing delegation_id");
                };
                if !is_valid_delegation_id_strict(delegation_id) {
                    return DomainControlRes::err(
                        req_id,
                        action,
                        "DOMAIN_FIELD_INVALID",
                        "delegation_id must match dlg_<16 lowercase hex>",
                    );
                }
                // Pre-validate optional domain_topology BEFORE mutating local state to prevent partial commits!
                let validated_topo_opt = if let Some(topo_val) = req.params.get("domain_topology") {
                    if !topo_val.is_null() {
                        if let Err((c, m)) = self.validate_incoming_topology(topo_val) {
                            return DomainControlRes::err(req_id, action, c, m);
                        }
                        Some(topo_val)
                    } else {
                        None
                    }
                } else {
                    None
                };
                let delegatee_pk = req
                    .params
                    .get("delegatee_pk")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_ascii_lowercase());
                if let Err(e) = self
                    .storage
                    .revoke_delegation_local(delegation_id, delegatee_pk.as_deref(), now)
                {
                    return DomainControlRes::err(req_id, action, "STORAGE_ERROR", e);
                }
                if let Some(topo_val) = validated_topo_opt {
                    let _ = self.apply_incoming_topology(topo_val, now).await;
                }
                self.record_and_spawn_domain_op(
                    "revoke_delegation",
                    json!({
                        "delegation_id": delegation_id,
                        "delegatee_pk": delegatee_pk,
                        "revoked_at_ms": now,
                    }),
                    now,
                );
                self.clear_revoked_delegation_sessions(
                    &cur_topo.domain_id,
                    delegation_id,
                    delegatee_pk.as_deref(),
                )
                .await;
                DomainControlRes::ok(
                    req_id,
                    action,
                    json!({ "delegation_id": delegation_id, "revoked": true, "by_device": device_id }),
                )
            }

            other => {
                let msg = format!("unsupported domain control action '{other}'");
                DomainControlRes::err(req_id, action, "UNKNOWN_ACTION", msg)
            }
        }
    }

    async fn authorize_admin_read(
        &self,
        conn_id: u64,
        is_owner_dual: bool,
        device_ed25519_pk: &str,
        params: &serde_json::Value,
        now_sec: u32,
    ) -> Result<(), (String, String)> {
        let topo = self
            .storage
            .get_domain_topology()
            .map_err(|e| ("STORAGE_ERROR".into(), e))?
            .ok_or_else(|| ("DOMAIN_NOT_INITIALIZED".into(), "domain not initialized".into()))?;
        if is_owner_dual {
            return Ok(());
        }
        // Check either session-cached operator role (re-checking revocation & expiry live!) or explicit delegation_cert
        let session_admin_check = {
            let guard = self.conns.read().await;
            guard.get(&conn_id).map(|c| {
                (
                    c.admin_role.clone(),
                    c.admin_delegation_id.clone(),
                    c.admin_delegation_exp_sec,
                )
            })
        };
        if let Some((role, del_id_opt, del_exp_opt)) = session_admin_check {
            if role != "none" {
                let expired = del_exp_opt.map(|e| now_sec > e).unwrap_or(false);
                let revoked = del_id_opt
                    .as_deref()
                    .map(|did| self.is_delegation_revoked_anywhere(&topo, did))
                    .unwrap_or(false);
                if expired || revoked {
                    let mut guard = self.conns.write().await;
                    if let Some(c) = guard.get_mut(&conn_id) {
                        c.admin_role = "none".to_string();
                        c.admin_permissions.clear();
                        c.admin_delegation_id = None;
                        c.admin_delegation_exp_sec = None;
                    }
                    return Err((
                        "DELEGATION_REVOKED".into(),
                        if expired {
                            "session operator delegation has expired".into()
                        } else {
                            "session operator delegation has been revoked".into()
                        },
                    ));
                }
                return Ok(());
            }
        }
        if let Some(dc_val) = params.get("delegation_cert") {
            let cert: AdminDelegationCert = serde_json::from_value(dc_val.clone())
                .map_err(|_| ("ADMIN_SIGNATURE_REQUIRED".into(), "invalid delegation_cert".into()))?;
            if self.is_delegation_revoked_anywhere(&topo, &cert.delegation_id) {
                return Err(("DELEGATION_REVOKED".into(), "delegation has been revoked".into()));
            }
            if !cert.delegatee_pk.eq_ignore_ascii_case(device_ed25519_pk) {
                return Err(("ADMIN_SIGNATURE_REQUIRED".into(), "delegation_cert does not match connection device key".into()));
            }
            verify_delegation_cert(&cert, &topo.domain_root_pk, Some(now_sec), None, Some(self.cluster.node_id()))
                .map_err(|e| ("DELEGATION_PERMISSION_DENIED".into(), e))?;
            return Ok(());
        }
        Err(("ADMIN_SIGNATURE_REQUIRED".into(), "admin privilege required".into()))
    }

    #[allow(clippy::too_many_arguments)]
    async fn authorize_admin_write(
        &self,
        topo: &DomainTopology,
        action: &str,
        params: &serde_json::Value,
        required_perm_bit: Option<u16>,
        require_root_only: bool,
        now: i64,
        now_sec: u32,
    ) -> Result<i64, (String, String)> {
        let (signer_pk, nonce_hex, ts, delegation) =
            verify_domain_control_raw(&topo.domain_id, self.cluster.node_id(), action, params)
                .map_err(|e| ("ADMIN_SIGNATURE_REQUIRED".into(), e))?;
        if (now - ts).abs() > DOMAIN_CTL_TIMESTAMP_WINDOW_MS {
            return Err(("ADMIN_SIGNATURE_REQUIRED".into(), "auth_sig timestamp outside ±60s window".into()));
        }
        let is_root = signer_pk.eq_ignore_ascii_case(&topo.domain_root_pk);
        if require_root_only && !is_root {
            return Err(("ADMIN_SIGNATURE_REQUIRED".into(), "action requires direct domain_root_sk signature".into()));
        }
        if !is_root {
            let cert = delegation.ok_or_else(|| {
                (
                    "ADMIN_SIGNATURE_REQUIRED".into(),
                    "non-root admin write requires delegation_cert".into(),
                )
            })?;
            if self.is_delegation_revoked_anywhere(topo, &cert.delegation_id) {
                return Err(("DELEGATION_REVOKED".into(), "delegation is revoked".into()));
            }
            if !cert.delegatee_pk.eq_ignore_ascii_case(&signer_pk) {
                return Err(("ADMIN_SIGNATURE_REQUIRED".into(), "signer_pk != delegation_cert.delegatee_pk".into()));
            }
            verify_delegation_cert(
                &cert,
                &topo.domain_root_pk,
                Some(now_sec),
                None,
                Some(self.cluster.node_id()),
            )
            .map_err(|e| ("DELEGATION_PERMISSION_DENIED".into(), e))?;
            if let Some(bit) = required_perm_bit {
                if (cert.perm_mask & bit) == 0 {
                    return Err((
                        "DELEGATION_PERMISSION_DENIED".into(),
                        format!("delegation lacks required permission bit 0x{bit:04x}"),
                    ));
                }
            }
        }
        // Only AFTER cryptographic verification succeeds, record nonce in isolated admin tier!
        self.check_and_record_nonce(true, &topo.domain_id, &signer_pk, &nonce_hex, now)
            .await?;
        Ok(ts)
    }

    fn validate_incoming_topology(&self, topo_val: &serde_json::Value) -> Result<(DomainTopology, bool), (String, String)> {
        let topo_bytes = serde_json::to_vec(topo_val).unwrap_or_default();
        if topo_bytes.len() > DOMAIN_MAX_TOPOLOGY_BYTES {
            return Err(("DOMAIN_FIELD_INVALID".into(), "topology exceeds 64 KiB".into()));
        }
        let cur_raw = self.storage.get_domain_topology_raw().ok().flatten();
        let expected_root = self.storage.get_domain_root_pk().ok().flatten();
        let (_, _, inc_epoch, inc_updated, inc_hash) =
            verify_domain_topology_raw(topo_val, expected_root.as_deref())
                .map_err(|e| ("ADMIN_SIGNATURE_REQUIRED".into(), e))?;
        let mut is_equal = false;
        if let Some(ref cur) = cur_raw {
            let (_, _, cur_epoch, cur_updated, cur_hash) =
                verify_domain_topology_raw(cur, expected_root.as_deref())
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
            if (inc_epoch, inc_updated, inc_hash.as_str()) < (cur_epoch, cur_updated, cur_hash.as_str()) {
                return Err(("EPOCH_CONFLICT".into(), format!("incoming topology epoch {inc_epoch} < current {cur_epoch}")));
            }
            if (inc_epoch, inc_updated, inc_hash.as_str()) == (cur_epoch, cur_updated, cur_hash.as_str()) {
                is_equal = true;
            }
        }
        let parsed: DomainTopology = serde_json::from_value(topo_val.clone())
            .map_err(|e| ("DOMAIN_FIELD_INVALID".into(), format!("{e}")))?;
        Ok((parsed, !is_equal))
    }

    async fn apply_incoming_topology(
        self: &Arc<Self>,
        topo_val: &serde_json::Value,
        now: i64,
    ) -> Result<bool, (String, String)> {
        let (parsed, should_apply) = self.validate_incoming_topology(topo_val)?;
        if !should_apply {
            return Ok(false);
        }
        self.storage
            .save_domain_topology(topo_val, &parsed)
            .map_err(|e| ("STORAGE_ERROR".into(), e))?;

        let owner_uid = self.social.storage.get_owner_uid().ok().flatten();
        // Kick any newly revoked/blocked tenants immediately & revoke in social.redb (never touching owner_uid)
        for uid in parsed.revoked_tenants.iter().chain(parsed.local_blocked_uids.iter()) {
            if owner_uid.as_deref() != Some(uid.as_str()) {
                let _ = self.storage.delete_tenant_webhooks(uid);
                let _ = self
                    .social
                    .storage
                    .set_user_status_and_quota(uid, Some("revoked"), None, now);
                self.kick_tenant_connections(uid).await;
            }
        }
        for did in &parsed.revoked_delegations {
            self.clear_revoked_delegation_sessions(&parsed.domain_id, did, None).await;
        }
        self.record_and_spawn_domain_op("upsert_topology", topo_val.clone(), now);
        self.broadcast_domain_topology(topo_val).await;
        Ok(true)
    }

    // ---- Anti-Double-Spend CAS & Cross-Cloud Replication ----

    async fn cas_redeem_access_pass(
        self: &Arc<Self>,
        topo: &DomainTopology,
        a1: &crate::domain_crypto::DecodedArrayAccessPassA1,
        uid: &str,
        now: i64,
        force_cas: bool,
    ) -> Result<AccessPassRecord, (String, String)> {
        // Bound passes can be redeemed idempotently on any ACTIVE node ONLY for initial onboarding;
        // Unbound open passes AND all rejoins (force_cas) MUST execute deterministic single-authority CAS!
        let authority_id = topo
            .cas_authority_node_id()
            .unwrap_or_else(|| self.cluster.node_id());
        let must_use_remote_cas = (a1.bound_uid.is_none() || force_cas) && authority_id != self.cluster.node_id();
        if must_use_remote_cas {
            let manifest = self.cluster.current_manifest().await;
            let peer = manifest
                .nodes
                .iter()
                .find(|n| n.node_id == authority_id && n.state == NodeState::Active)
                .ok_or_else(|| {
                    (
                        "DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(),
                        format!("CAS authority '{authority_id}' unavailable"),
                    )
                })?;
            let mut client = timeout(
                DOMAIN_SYNC_TIMEOUT,
                CloudPeerClient::connect(peer, self.cluster.node_id(), &self.cluster_secret, manifest.epoch),
            )
            .await
            .map_err(|_| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), "CAS connect timeout".into()))?
            .map_err(|e| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), e))?;
            let ar = timeout(
                DOMAIN_SYNC_TIMEOUT,
                client.call_admin(
                    "domain_cas_redeem_pass",
                    json!({
                        "pass_id": a1.pass_id,
                        "domain_id": a1.domain_id,
                        "uid": uid,
                        "issued_at_sec": a1.issued_at_sec,
                        "exp_sec": a1.exp_sec,
                        "max_uses": a1.max_uses,
                        "scope": a1.scope,
                        "allow_remote_relay": a1.allow_remote_relay,
                        "quota_mb": a1.quota_mb,
                        "bound_uid": a1.bound_uid,
                        "label": a1.label,
                    }),
                ),
            )
            .await
            .map_err(|_| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), "CAS call timeout".into()))?
            .map_err(|e| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), e))?;
            let _ = client.close().await;
            if !ar.ok {
                let raw_code = ar.error_code.unwrap_or_else(|| "DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into());
                let code = if raw_code == "UNKNOWN_ACTION" {
                    "DOMAIN_CAS_AUTHORITY_UNAVAILABLE".to_string()
                } else {
                    raw_code
                };
                let msg = ar.error_message.unwrap_or_else(|| "remote CAS rejected".into());
                return Err((code, msg));
            }
            let rec: AccessPassRecord = ar
                .data
                .and_then(|d| d.get("pass").cloned())
                .and_then(|v| serde_json::from_value(v).ok())
                .ok_or_else(|| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), "malformed CAS response".into()))?;
            let _ = self.storage.upsert_access_pass(rec.clone());
            return Ok(rec);
        }

        let rec = self
            .storage
            .redeem_access_pass_atomic(
                &a1.pass_id,
                &a1.domain_id,
                uid,
                a1.issued_at_sec,
                a1.exp_sec,
                a1.max_uses,
                &a1.scope,
                a1.allow_remote_relay,
                a1.quota_mb,
                a1.bound_uid.clone(),
                &a1.label,
                now,
            )
            .map_err(|e| {
                let code = if e.starts_with("PASS_REVOKED") {
                    "PASS_REVOKED"
                } else if e.starts_with("PASS_EXHAUSTED") {
                    "PASS_EXHAUSTED"
                } else {
                    "STORAGE_ERROR"
                };
                (code.to_string(), e)
            })?;
        self.record_and_spawn_domain_op("upsert_pass", serde_json::to_value(&rec).unwrap(), now);
        Ok(rec)
    }

    async fn query_authority_tenant_status(
        &self,
        topo: &DomainTopology,
        uid: &str,
    ) -> Result<Option<TenantRecord>, (String, String)> {
        let authority_id = topo
            .cas_authority_node_id()
            .unwrap_or_else(|| self.cluster.node_id());
        if authority_id == self.cluster.node_id() {
            return self
                .storage
                .get_tenant(uid)
                .map_err(|e| ("STORAGE_ERROR".into(), e));
        }
        let manifest = self.cluster.current_manifest().await;
        let Some(peer) = manifest
            .nodes
            .iter()
            .find(|n| n.node_id == authority_id && n.state == NodeState::Active)
        else {
            return Err((
                "DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(),
                format!("authority node '{authority_id}' unavailable in manifest"),
            ));
        };
        let mut client = timeout(
            DOMAIN_SYNC_TIMEOUT,
            CloudPeerClient::connect(peer, self.cluster.node_id(), &self.cluster_secret, manifest.epoch),
        )
        .await
        .map_err(|_| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), "authority connect timeout".into()))?
        .map_err(|e| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), e))?;
        let res = timeout(
            DOMAIN_SYNC_TIMEOUT,
            client.call_admin("domain_check_tenant_status", json!({ "uid": uid })),
        )
        .await;
        let _ = client.close().await;
        let ar = res
            .map_err(|_| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), "authority query timeout".into()))?
            .map_err(|e| ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), e))?;
        if !ar.ok {
            let msg = ar.error_message.unwrap_or_else(|| "authority rejected status query".into());
            return Err(("DOMAIN_CAS_AUTHORITY_UNAVAILABLE".into(), msg));
        }
        let tenant = ar
            .data
            .and_then(|d| d.get("tenant").cloned())
            .and_then(|v| if v.is_null() { None } else { serde_json::from_value(v).ok() });
        Ok(tenant)
    }

    pub fn record_and_spawn_domain_op(
        self: &Arc<Self>,
        op_type: &str,
        payload: serde_json::Value,
        now: i64,
    ) {
        let op_id = format!("dop_{}", random_hex(12));
        let Ok(op) = self.storage.append_domain_meta_op(
            op_id,
            op_type.to_string(),
            self.cluster.node_id().to_string(),
            payload,
            now,
        ) else {
            return;
        };
        let svc = Arc::clone(self);
        tokio::spawn(async move {
            svc.replicate_domain_op_to_peers(&op).await;
        });
    }

    async fn replicate_domain_op_to_peers(&self, op: &DomainMetaOpRecord) {
        let manifest = self.cluster.current_manifest().await;
        let self_id = self.cluster.node_id();
        for peer in manifest
            .nodes
            .iter()
            .filter(|n| n.node_id != self_id && n.state == NodeState::Active)
        {
            let ok = match timeout(
                DOMAIN_SYNC_TIMEOUT,
                CloudPeerClient::connect(peer, self_id, &self.cluster_secret, manifest.epoch),
            )
            .await
            {
                Ok(Ok(mut client)) => {
                    let res = timeout(
                        DOMAIN_SYNC_TIMEOUT,
                        client.call_admin("domain_apply_meta_op", json!({ "op": op })),
                    )
                    .await;
                    let _ = client.close().await;
                    matches!(res, Ok(Ok(ar)) if ar.ok)
                }
                _ => false,
            };
            if !ok {
                let _ = self.storage.enqueue_pending_repl(&peer.node_id, op.seq);
            }
        }
    }

    pub async fn apply_replicated_domain_op(
        &self,
        op: &DomainMetaOpRecord,
    ) -> Result<(), String> {
        let now = now_ms();
        match op.op_type.as_str() {
            "upsert_topology" => {
                let topo_bytes = serde_json::to_vec(&op.payload).unwrap_or_default();
                if topo_bytes.len() > DOMAIN_MAX_TOPOLOGY_BYTES {
                    return Err("topology op exceeds 64 KiB".to_string());
                }
                let expected_root = self.storage.get_domain_root_pk().ok().flatten();
                let (_, _, inc_epoch, inc_updated, inc_hash) =
                    verify_domain_topology_raw(&op.payload, expected_root.as_deref())?;
                if let Ok(Some(cur)) = self.storage.get_domain_topology_raw() {
                    if let Ok((_, _, cur_epoch, cur_updated, cur_hash)) =
                        verify_domain_topology_raw(&cur, expected_root.as_deref())
                    {
                        if (inc_epoch, inc_updated, inc_hash.as_str())
                            <= (cur_epoch, cur_updated, cur_hash.as_str())
                        {
                            return Ok(());
                        }
                    }
                }
                let parsed: DomainTopology = serde_json::from_value(op.payload.clone())
                    .map_err(|e| format!("bad topology op: {e}"))?;
                self.storage.save_domain_topology(&op.payload, &parsed)?;
                let owner_uid = self.social.storage.get_owner_uid().ok().flatten();
                for uid in parsed.revoked_tenants.iter().chain(parsed.local_blocked_uids.iter()) {
                    if owner_uid.as_deref() != Some(uid.as_str()) {
                        let _ = self.storage.delete_tenant_webhooks(uid);
                        let _ = self
                            .social
                            .storage
                            .set_user_status_and_quota(uid, Some("revoked"), None, now);
                        self.kick_tenant_connections(uid).await;
                    }
                }
                for did in &parsed.revoked_delegations {
                    self.clear_revoked_delegation_sessions(&parsed.domain_id, did, None).await;
                }
                self.broadcast_domain_topology(&op.payload).await;
            }
            "revoke_delegation" => {
                let did = op.payload.get("delegation_id").and_then(|v| v.as_str()).unwrap_or("");
                let dpk = op.payload.get("delegatee_pk").and_then(|v| v.as_str());
                let ts = op.payload.get("revoked_at_ms").and_then(|v| v.as_i64()).unwrap_or(now);
                if !did.is_empty() && is_valid_delegation_id_strict(did) {
                    self.storage.revoke_delegation_local(did, dpk, ts)?;
                    let domain_id = self
                        .storage
                        .get_domain_topology()
                        .ok()
                        .flatten()
                        .map(|t| t.domain_id)
                        .unwrap_or_default();
                    self.clear_revoked_delegation_sessions(&domain_id, did, dpk).await;
                }
            }
            "upsert_pass" => {
                let rec: AccessPassRecord = serde_json::from_value(op.payload.clone())
                    .map_err(|e| format!("bad pass op: {e}"))?;
                let _ = self.storage.upsert_access_pass(rec)?;
            }
            "revoke_pass" => {
                let pid = op.payload.get("pass_id").and_then(|v| v.as_str()).unwrap_or("");
                let ts = op.payload.get("updated_at_ms").and_then(|v| v.as_i64()).unwrap_or(now);
                if !pid.is_empty() {
                    let _ = self.storage.revoke_access_pass(pid, ts)?;
                }
            }
            "upsert_tenant" => {
                let rec: TenantRecord = serde_json::from_value(op.payload.clone())
                    .map_err(|e| format!("bad tenant op: {e}"))?;
                let (eff, changed) = self.storage.upsert_tenant_monotonic(rec)?;
                if eff.status != "active" {
                    let _ = self.storage.delete_tenant_webhooks(&eff.uid);
                    self.kick_tenant_connections(&eff.uid).await;
                } else if changed {
                    let _ = self.social.storage.set_user_status_and_quota(
                        &eff.uid,
                        None,
                        Some(eff.quota_bytes),
                        now,
                    );
                    self.update_live_tenant_scope(&eff.uid, &eff.scope, eff.allow_remote_relay)
                        .await;
                    if let Ok(Some(topo)) = self.storage.get_domain_topology() {
                        if let Ok(new_grant) = self.sign_grant_for_tenant(&topo, &eff, now) {
                            self.push_domain_event_to_uid(
                                &eff.uid,
                                &topo.domain_id,
                                "tenant_grant_updated",
                                json!({ "tenant": eff, "tenant_grant_cert": new_grant }),
                            )
                            .await;
                        }
                    }
                }
            }
            "kick_tenant" | "leave_tenant" => {
                let t_val = op.payload.get("tenant").cloned().ok_or("missing tenant")?;
                let rec: TenantRecord = serde_json::from_value(t_val).map_err(|e| format!("{e}"))?;
                let purge = op
                    .payload
                    .get("purge_cloud_data")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let (eff, changed) = self.storage.upsert_tenant_monotonic(rec)?;
                // Only execute destructive side-effects when this op actually won monotonic state & left tenant non-active!
                if changed && eff.status != "active" {
                    let _ = self.storage.delete_tenant_webhooks(&eff.uid);
                    if op.op_type == "kick_tenant" {
                        let owner_uid = self.social.storage.get_owner_uid().ok().flatten();
                        if owner_uid.as_deref() != Some(eff.uid.as_str()) {
                            let _ = self.social.storage.set_user_status_and_quota(
                                &eff.uid,
                                Some("revoked"),
                                None,
                                now,
                            );
                        }
                    }
                    self.kick_tenant_connections(&eff.uid).await;
                    if purge {
                        let _ = self.storage.purge_tenant_data(&eff.uid);
                        let _ = self.social.storage.purge_user_personal_mailbox(&eff.uid);
                    }
                }
            }
            "register_tenant_webhook" => {
                let rec: TenantWebhookRecord = serde_json::from_value(op.payload.clone())
                    .map_err(|e| format!("bad webhook op: {e}"))?;
                if let Ok(Some(t)) = self.storage.get_tenant(&rec.tenant_uid) {
                    if t.status == "active" && rec.created_at_ms > t.kicked_at_ms {
                        self.storage.register_tenant_webhook(rec)?;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Cryptographically verifies any topology in a snapshot chunk before applying records & live session side-effects.
    pub async fn apply_verified_snapshot_chunk(&self, chunk: &DomainSnapshotChunk) -> Result<(), String> {
        let now = now_ms();
        let owner_uid = self.social.storage.get_owner_uid().ok().flatten();
        if let Some(topos) = chunk.records.get("topology") {
            for tv in topos {
                let topo_bytes = serde_json::to_vec(tv).unwrap_or_default();
                if topo_bytes.len() > DOMAIN_MAX_TOPOLOGY_BYTES {
                    return Err("snapshot topology exceeds 64 KiB".to_string());
                }
                let expected_root = self.storage.get_domain_root_pk().ok().flatten();
                let (_, _, inc_epoch, inc_updated, inc_hash) =
                    verify_domain_topology_raw(tv, expected_root.as_deref())?;
                let mut should_write = true;
                if let Ok(Some(cur)) = self.storage.get_domain_topology_raw() {
                    if let Ok((_, _, cur_epoch, cur_updated, cur_hash)) =
                        verify_domain_topology_raw(&cur, expected_root.as_deref())
                    {
                        if (inc_epoch, inc_updated, inc_hash.as_str())
                            <= (cur_epoch, cur_updated, cur_hash.as_str())
                        {
                            should_write = false;
                        }
                    }
                }
                if should_write {
                    let parsed: DomainTopology = serde_json::from_value(tv.clone())
                        .map_err(|e| format!("bad snapshot topology: {e}"))?;
                    self.storage.save_domain_topology(tv, &parsed)?;
                    for uid in parsed.revoked_tenants.iter().chain(parsed.local_blocked_uids.iter()) {
                        if owner_uid.as_deref() != Some(uid.as_str()) {
                            let _ = self.storage.delete_tenant_webhooks(uid);
                            let _ = self
                                .social
                                .storage
                                .set_user_status_and_quota(uid, Some("revoked"), None, now);
                            self.kick_tenant_connections(uid).await;
                        }
                    }
                    for did in &parsed.revoked_delegations {
                        self.clear_revoked_delegation_sessions(&parsed.domain_id, did, None).await;
                    }
                    self.broadcast_domain_topology(tv).await;
                }
            }
        }
        let (updated_tenants, revoked_dels) = self.storage.apply_snapshot_records(chunk)?;
        let domain_id = self
            .storage
            .get_domain_topology()
            .ok()
            .flatten()
            .map(|t| t.domain_id)
            .unwrap_or_default();
        for eff in updated_tenants {
            if eff.status != "active" {
                let _ = self.storage.delete_tenant_webhooks(&eff.uid);
                if eff.status == "kicked" && owner_uid.as_deref() != Some(eff.uid.as_str()) {
                    let _ = self
                        .social
                        .storage
                        .set_user_status_and_quota(&eff.uid, Some("revoked"), None, now);
                }
                self.kick_tenant_connections(&eff.uid).await;
            } else {
                let _ = self.social.storage.set_user_status_and_quota(
                    &eff.uid,
                    None,
                    Some(eff.quota_bytes),
                    now,
                );
                self.update_live_tenant_scope(&eff.uid, &eff.scope, eff.allow_remote_relay)
                    .await;
            }
        }
        for (did, dpk) in revoked_dels {
            self.clear_revoked_delegation_sessions(&domain_id, &did, dpk.as_deref())
                .await;
        }
        Ok(())
    }

    /// Bidirectional domain anti-entropy loop (handles rolling v3/v2 mixed windows & chunked snapshot fallback).
    pub async fn run_domain_anti_entropy_tick(&self) {
        let manifest = self.cluster.current_manifest().await;
        let self_id = self.cluster.node_id();
        let active_peers: Vec<NodeDescriptor> = manifest
            .nodes
            .iter()
            .filter(|n| n.node_id != self_id && n.state == NodeState::Active)
            .cloned()
            .collect();
        let active_ids: Vec<String> = active_peers.iter().map(|n| n.node_id.clone()).collect();
        let _ = self.storage.clear_pending_repl_for_absent_nodes(&active_ids);

        for peer in &active_peers {
            let Ok(Ok(mut client)) = timeout(
                DOMAIN_SYNC_TIMEOUT,
                CloudPeerClient::connect(peer, self_id, &self.cluster_secret, manifest.epoch),
            )
            .await
            else {
                continue;
            };

            // Step A: Push pending domain ops or snapshot chunks (if peer is still v2 -> UNKNOWN_ACTION, keep queued)
            let pending_seqs = self.storage.list_pending_repl(&peer.node_id).unwrap_or_default();
            let mut peer_supports_v3 = true;
            if !pending_seqs.is_empty() {
                let min_seq = pending_seqs[0].saturating_sub(1);
                match self.storage.pull_domain_meta_ops(min_seq, DOMAIN_OPLOG_MAX_PULL_BYTES) {
                    Ok(PullDomainMetaOutcome::Ops { ops, .. }) => {
                        let mut synced_up_to = 0u64;
                        for op in ops {
                            let res = timeout(
                                DOMAIN_SYNC_TIMEOUT,
                                client.call_admin("domain_apply_meta_op", json!({ "op": op })),
                            )
                            .await;
                            match res {
                                Ok(Ok(ar)) if ar.ok => {
                                    synced_up_to = synced_up_to.max(op.seq);
                                }
                                _ => {
                                    peer_supports_v3 = false;
                                    break;
                                }
                            }
                        }
                        if synced_up_to > 0 {
                            let _ = self.storage.clear_pending_repl(&peer.node_id, synced_up_to);
                        }
                    }
                    Ok(PullDomainMetaOutcome::SnapshotRequired { latest_seq, chunks, .. }) => {
                        let mut all_ok = true;
                        for ch in chunks {
                            let res = timeout(
                                DOMAIN_SYNC_TIMEOUT,
                                client.call_admin("domain_apply_snapshot_chunk", json!({ "chunk": ch })),
                            )
                            .await;
                            if !matches!(res, Ok(Ok(ar)) if ar.ok) {
                                all_ok = false;
                                peer_supports_v3 = false;
                                break;
                            }
                        }
                        if all_ok && latest_seq > 0 {
                            let _ = self.storage.clear_pending_repl(&peer.node_id, latest_seq);
                        }
                    }
                    Err(_) => {}
                }
            }

            // Step B: Pull missed domain ops or paginated snapshot chunks from peer (persisted watermark!)
            if peer_supports_v3 {
                let mut after_seq = self.storage.get_peer_watermark(&peer.node_id).unwrap_or(0);
                for _ in 0..4 {
                    let res = timeout(
                        DOMAIN_SYNC_TIMEOUT,
                        client.call_admin(
                            "domain_pull_meta_ops",
                            json!({ "after_seq": after_seq, "max_bytes": DOMAIN_OPLOG_MAX_PULL_BYTES, "snapshot_chunk_index": 0 }),
                        ),
                    )
                    .await;
                    let Ok(Ok(ar)) = res else { break };
                    if !ar.ok {
                        break;
                    }
                    let Some(data) = ar.data else { break };
                    if data.get("mode").and_then(|v| v.as_str()) == Some("snapshot") {
                        let latest = data.get("latest_seq").and_then(|v| v.as_u64()).unwrap_or(after_seq);
                        let total_chunks = data.get("total_chunks").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                        let mut snap_ok = true;
                        if let Some(ch_val) = data.get("chunk").cloned() {
                            match serde_json::from_value::<DomainSnapshotChunk>(ch_val) {
                                Ok(ch) => {
                                    if self.apply_verified_snapshot_chunk(&ch).await.is_err() {
                                        snap_ok = false;
                                    }
                                }
                                Err(_) => snap_ok = false,
                            }
                        } else {
                            snap_ok = false;
                        }
                        if snap_ok {
                            for idx in 1..total_chunks {
                                let next_res = timeout(
                                    DOMAIN_SYNC_TIMEOUT,
                                    client.call_admin(
                                        "domain_pull_meta_ops",
                                        json!({
                                            "after_seq": after_seq,
                                            "max_bytes": DOMAIN_OPLOG_MAX_PULL_BYTES,
                                            "snapshot_chunk_index": idx,
                                        }),
                                    ),
                                )
                                .await;
                                let Ok(Ok(nar)) = next_res else {
                                    snap_ok = false;
                                    break;
                                };
                                if !nar.ok {
                                    snap_ok = false;
                                    break;
                                }
                                let Some(ch_val) = nar.data.and_then(|d| d.get("chunk").cloned()) else {
                                    snap_ok = false;
                                    break;
                                };
                                match serde_json::from_value::<DomainSnapshotChunk>(ch_val) {
                                    Ok(ch) => {
                                        if self.apply_verified_snapshot_chunk(&ch).await.is_err() {
                                            snap_ok = false;
                                            break;
                                        }
                                    }
                                    Err(_) => {
                                        snap_ok = false;
                                        break;
                                    }
                                }
                            }
                        }
                        if snap_ok && latest > after_seq {
                            let _ = self.storage.set_peer_watermark(&peer.node_id, latest);
                        }
                        break;
                    }
                    let ops: Vec<DomainMetaOpRecord> = data
                        .get("ops")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    let has_more = data.get("has_more").and_then(|v| v.as_bool()).unwrap_or(false);
                    if ops.is_empty() {
                        break;
                    }
                    let mut max_seq = after_seq;
                    let mut op_failed = false;
                    for op in ops {
                        if self.apply_replicated_domain_op(&op).await.is_ok() {
                            max_seq = max_seq.max(op.seq);
                        } else {
                            // Never skip a failed seq and advance watermark past it!
                            op_failed = true;
                            break;
                        }
                    }
                    if max_seq > after_seq {
                        let _ = self.storage.set_peer_watermark(&peer.node_id, max_seq);
                        after_seq = max_seq;
                    }
                    if op_failed || !has_more {
                        break;
                    }
                }
            }

            let _ = client.close().await;
        }
    }

    // ---- Cloud-Peer Admin Hooks (0x30 ADMIN_CONTROL, cloud_peer ONLY) ----

    pub async fn handle_domain_peer_admin(
        self: &Arc<Self>,
        action: &str,
        params: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<serde_json::Value, (String, String)> {
        let now = now_ms();
        match action {
            "domain_apply_meta_op" => {
                let op: DomainMetaOpRecord = params
                    .get("op")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing op".into()))?;
                self.apply_replicated_domain_op(&op)
                    .await
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                Ok(json!({ "applied": op.op_id }))
            }
            "domain_apply_snapshot_chunk" => {
                let ch: DomainSnapshotChunk = params
                    .get("chunk")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ("INVALID_PARAMS".into(), "missing chunk".into()))?;
                self.apply_verified_snapshot_chunk(&ch)
                    .await
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?;
                Ok(json!({ "applied_chunk": ch.chunk_index, "total_chunks": ch.total_chunks }))
            }
            "domain_pull_meta_ops" => {
                let after = params.get("after_seq").and_then(|v| v.as_u64()).unwrap_or(0);
                let max_bytes = params
                    .get("max_bytes")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DOMAIN_OPLOG_MAX_PULL_BYTES as u64)
                    .min(DOMAIN_OPLOG_MAX_PULL_BYTES as u64) as usize;
                let chunk_idx = params
                    .get("snapshot_chunk_index")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                match self
                    .storage
                    .pull_domain_meta_ops(after, max_bytes)
                    .map_err(|e| ("STORAGE_ERROR".into(), e))?
                {
                    PullDomainMetaOutcome::Ops { ops, latest_seq, has_more } => Ok(json!({
                        "mode": "ops",
                        "ops": ops,
                        "latest_seq": latest_seq,
                        "has_more": has_more,
                    })),
                    PullDomainMetaOutcome::SnapshotRequired {
                        min_available_seq,
                        latest_seq,
                        chunks,
                    } => {
                        let total_chunks = chunks.len();
                        let chunk = chunks.get(chunk_idx).cloned();
                        Ok(json!({
                            "mode": "snapshot",
                            "min_available_seq": min_available_seq,
                            "latest_seq": latest_seq,
                            "chunk_index": chunk_idx,
                            "total_chunks": total_chunks,
                            "chunk": chunk,
                        }))
                    }
                }
            }
            "domain_cas_redeem_pass" => {
                let pass_id = params.get("pass_id").and_then(|v| v.as_str()).ok_or_else(|| ("INVALID_PARAMS".into(), "missing pass_id".into()))?;
                let domain_id = params.get("domain_id").and_then(|v| v.as_str()).unwrap_or("");
                let uid = params.get("uid").and_then(|v| v.as_str()).ok_or_else(|| ("INVALID_PARAMS".into(), "missing uid".into()))?;
                let issued_at_sec = params.get("issued_at_sec").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let exp_sec = params.get("exp_sec").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let max_uses = params.get("max_uses").and_then(|v| v.as_u64()).unwrap_or(1) as u16;
                let scope = params.get("scope").and_then(|v| v.as_str()).unwrap_or("chat_only");
                let allow_remote_relay = params.get("allow_remote_relay").and_then(|v| v.as_bool()).unwrap_or(false);
                let quota_mb = params.get("quota_mb").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let bound_uid = params.get("bound_uid").and_then(|v| v.as_str()).map(|s| s.to_string());
                let label = params.get("label").and_then(|v| v.as_str()).unwrap_or("");
                // Also enforce authority-local kick timestamp before consuming pass
                if let Ok(Some(ex_t)) = self.storage.get_tenant(uid) {
                    let pass_issued_ms = (issued_at_sec as i64).saturating_mul(1000);
                    if ex_t.kicked_at_ms > 0 && pass_issued_ms <= ex_t.kicked_at_ms {
                        return Err((
                            "TENANT_PASS_PREDATES_KICK".into(),
                            "access pass predates tenant kick on CAS authority".into(),
                        ));
                    }
                    if ex_t.status == "left" && ex_t.pass_id == pass_id && pass_issued_ms <= ex_t.updated_at_ms {
                        return Err((
                            "TENANT_PASS_PREDATES_KICK".into(),
                            "cannot rejoin after leaving with the same old pass".into(),
                        ));
                    }
                }
                let rec = self
                    .storage
                    .redeem_access_pass_atomic(
                        pass_id,
                        domain_id,
                        uid,
                        issued_at_sec,
                        exp_sec,
                        max_uses,
                        scope,
                        allow_remote_relay,
                        quota_mb,
                        bound_uid,
                        label,
                        now,
                    )
                    .map_err(|e| {
                        let code = if e.starts_with("PASS_REVOKED") {
                            "PASS_REVOKED"
                        } else if e.starts_with("PASS_EXHAUSTED") {
                            "PASS_EXHAUSTED"
                        } else {
                            "STORAGE_ERROR"
                        };
                        (code.to_string(), e)
                    })?;
                self.record_and_spawn_domain_op("upsert_pass", serde_json::to_value(&rec).unwrap(), now);
                Ok(json!({ "pass": rec }))
            }
            "domain_check_tenant_status" => {
                let uid = params.get("uid").and_then(|v| v.as_str()).ok_or_else(|| ("INVALID_PARAMS".into(), "missing uid".into()))?;
                let tenant = self.storage.get_tenant(uid).map_err(|e| ("STORAGE_ERROR".into(), e))?;
                Ok(json!({ "tenant": tenant }))
            }
            _ => Err(("UNKNOWN_ACTION".into(), format!("unknown domain peer admin action '{action}'"))),
        }
    }
}
