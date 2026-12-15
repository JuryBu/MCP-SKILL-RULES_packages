use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::domain_crypto::AdminDelegationCert;
use crate::protocol::{EndpointDescriptor, NodeState};

pub const FRAME_DOMAIN_CONTROL: u8 = 0x60;
pub const FRAME_DOMAIN_RESULT: u8 = 0x61;
pub const FRAME_DOMAIN_TOPOLOGY_UPDATE: u8 = 0x62;
pub const FRAME_DOMAIN_EVENT: u8 = 0x63;

// Unified guest hard resource bounds (shared between user_ed25519_v2 and tenant_ed25519_v3)
pub const GUEST_MAX_CONNS_TOTAL: usize = 64;
pub const GUEST_MAX_CONNS_PER_UID: usize = 6;
pub const GUEST_OUTBOUND_POOL_BYTES: usize = 24 * 1024 * 1024; // 24 MiB (reserves 8 MiB for owner)
pub const GUEST_SINGLE_CONN_OUTBOUND_BYTES: usize = 1024 * 1024; // 1 MiB
pub const GUEST_MAX_FRAME_BYTES: usize = 512 * 1024; // 512 KiB
pub const GUEST_MAX_CHUNK_FRAME_BYTES: usize = 320 * 1024; // 320 KiB
pub const GUEST_MAX_ENVELOPE_BYTES: usize = 256 * 1024; // 256 KiB
pub const GUEST_DOWNLOAD_CONCURRENCY: usize = 4;
pub const GUEST_RANGE_SYNC_CONCURRENCY: usize = 2;
pub const GUEST_RANGE_SYNC_MAX_SUMMARY_IDS: usize = 4096;
pub const GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES: usize = 256 * 1024;
pub const GUEST_WEBHOOK_CONCURRENCY: usize = 8;
pub const GUEST_WEBHOOK_MAX_BODY_BYTES: usize = 192 * 1024;

pub const DOMAIN_MAX_TOPOLOGY_BYTES: usize = 64 * 1024;
pub const DOMAIN_DEFAULT_TENANT_QUOTA_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
pub const DOMAIN_DEFAULT_GUEST_POOL_QUOTA_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
pub const DOMAIN_DEFAULT_GRANT_TTL_MS: i64 = 7 * 24 * 3600 * 1000; // 7 days
pub const DOMAIN_OPLOG_MAX_PULL_BYTES: usize = 256 * 1024;
pub const DOMAIN_NONCE_CACHE_MAX: usize = 4096;
pub const DOMAIN_MAX_WEBHOOKS_PER_TENANT: usize = 16;
pub const DOMAIN_CTL_TIMESTAMP_WINDOW_MS: i64 = 60_000;
pub const DOMAIN_NONCE_TTL_MS: i64 = 120_000;

/// Strict allowlist for full_tenant private entity names inside (self_uid, entity).
pub fn is_valid_tenant_private_entity(entity: &str) -> bool {
    if entity == "P_owner" {
        return true;
    }
    let rest = if let Some(r) = entity.strip_prefix("M_") {
        r
    } else if let Some(r) = entity.strip_prefix("L_") {
        r
    } else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainNodeDescriptor {
    pub node_id: String,
    pub endpoints: Vec<EndpointDescriptor>,
    pub cert_sha256: String,
    pub node_ed25519_pk: String,
    #[serde(default)]
    pub prev_node_ed25519_pk: Option<String>,
    pub state: NodeState,
    #[serde(default = "default_domain_priority")]
    pub priority: u32,
}

fn default_domain_priority() -> u32 {
    100
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainTopology {
    pub v: u8,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub display_name: String,
    pub epoch: u64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default = "default_routing_policy")]
    pub default_routing_policy: String,
    #[serde(default = "default_tenant_quota")]
    pub default_tenant_quota_bytes: u64,
    #[serde(default = "default_guest_pool_quota")]
    pub guest_pool_quota_bytes: u64,
    pub nodes: Vec<DomainNodeDescriptor>,
    #[serde(default)]
    pub compromised_node_pks: Vec<String>,
    #[serde(default)]
    pub revoked_passes: Vec<String>,
    #[serde(default)]
    pub revoked_tenants: Vec<String>,
    #[serde(default)]
    pub revoked_delegations: Vec<String>,
    #[serde(default)]
    pub local_blocked_uids: Vec<String>,
    #[serde(default)]
    pub federation_links: Vec<serde_json::Value>,
    pub root_sig_hex: String,
}

fn default_routing_policy() -> String {
    "home_first_failover".to_string()
}

fn default_tenant_quota() -> u64 {
    DOMAIN_DEFAULT_TENANT_QUOTA_BYTES
}

fn default_guest_pool_quota() -> u64 {
    DOMAIN_DEFAULT_GUEST_POOL_QUOTA_BYTES
}

impl DomainTopology {
    /// Returns all active and previous (rotation-grace) node signing public keys,
    /// strictly excluding any key listed in `compromised_node_pks`.
    pub fn allowed_node_pks(&self) -> Vec<String> {
        let mut out = Vec::new();
        for n in &self.nodes {
            if !self
                .compromised_node_pks
                .iter()
                .any(|c| c.eq_ignore_ascii_case(&n.node_ed25519_pk))
            {
                out.push(n.node_ed25519_pk.to_ascii_lowercase());
            }
            if let Some(ref prev) = n.prev_node_ed25519_pk {
                if !prev.is_empty()
                    && !self
                        .compromised_node_pks
                        .iter()
                        .any(|c| c.eq_ignore_ascii_case(prev))
                {
                    out.push(prev.to_ascii_lowercase());
                }
            }
        }
        out
    }

    /// Deterministic CAS authority: lexicographically smallest ACTIVE node_id.
    pub fn cas_authority_node_id(&self) -> Option<&str> {
        self.nodes
            .iter()
            .filter(|n| n.state == NodeState::Active)
            .map(|n| n.node_id.as_str())
            .min()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantGrantCert {
    pub v: u8,
    pub grant_id: String,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub uid: String,
    pub pass_id: String,
    pub scope: String, // "chat_only" | "full_tenant"
    pub allow_remote_relay: bool,
    pub quota_bytes: u64,
    pub rejoin_epoch: u64,
    pub issued_at_ms: i64,
    pub exp_ms: i64,
    pub issuer_node_id: String,
    pub issuer_node_pk: String,
    pub issuer_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantKickNotice {
    pub v: u8,
    pub domain_id: String,
    pub target_uid: String,
    pub rejoin_epoch: u64,
    pub kicked_at_ms: i64,
    pub purge_cloud_data: bool,
    pub signer_pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_cert: Option<AdminDelegationCert>,
    pub sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantRecord {
    pub uid: String,
    pub status: String, // "active" | "left" | "kicked"
    pub scope: String,  // "chat_only" | "full_tenant"
    pub allow_remote_relay: bool,
    pub quota_bytes: u64,
    pub pass_id: String,
    pub rejoin_epoch: u64,
    pub policy_ver: u64,
    pub joined_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub pass_issued_at_ms: i64,
    #[serde(default)]
    pub kicked_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kick_notice: Option<TenantKickNotice>,
}

impl TenantRecord {
    pub fn status_rank(status: &str) -> u8 {
        match status {
            "kicked" => 3,
            "left" => 2,
            "active" => 1,
            _ => 0,
        }
    }

    /// Monotonic lattice ordering: (rejoin_epoch, status_rank[kicked > left > active], policy_ver, updated_at_ms)
    pub fn lattice_key(&self) -> (u64, u8, u64, i64) {
        (
            self.rejoin_epoch,
            Self::status_rank(&self.status),
            self.policy_ver,
            self.updated_at_ms,
        )
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AccessPassRecord {
    pub pass_id: String,
    pub domain_id: String,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub used_count: u16,
    #[serde(default)]
    pub redeemed_uids: Vec<String>,
    pub scope: String,
    pub allow_remote_relay: bool,
    pub quota_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_uid: Option<String>,
    #[serde(default)]
    pub label: String,
    pub revoked: bool,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantWebhookRecord {
    pub hook_token: String, // "thk_<32_hex>"
    pub domain_id: String,
    pub tenant_uid: String,
    pub target_entity: String,
    pub account_x25519_pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_secret: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantBundleMeta {
    pub tenant_uid: String,
    pub target_entity: String,
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub written_bytes: u64,
    pub uploader_peer: String,
    #[serde(default)]
    pub acked_devices: Vec<String>,
    pub created_at_ms: i64,
    pub ttl_sec: u64,
    pub completed: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantQuotaUsage {
    pub msg_count: u64,
    pub msg_bytes: u64,
    pub bundle_count: u64,
    pub bundle_bytes: u64,
    pub total_bytes: u64,
    pub quota_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainContextSummary {
    pub domain_topology: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_grant_cert: Option<TenantGrantCert>,
    pub admin_role: String, // "domain_root" | "domain_operator" | "delegated_admin" | "none"
    pub admin_permissions: Vec<String>,
    pub quota_usage: TenantQuotaUsage,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainControlReq {
    pub req_id: String,
    pub action: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainControlRes {
    pub req_id: String,
    pub action: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl DomainControlRes {
    pub fn ok(req_id: String, action: String, data: serde_json::Value) -> Self {
        Self {
            req_id,
            action,
            ok: true,
            data: Some(data),
            error_code: None,
            error_message: None,
        }
    }

    pub fn err(
        req_id: String,
        action: String,
        code: impl Into<String>,
        msg: impl Into<String>,
    ) -> Self {
        Self {
            req_id,
            action,
            ok: false,
            data: None,
            error_code: Some(code.into()),
            error_message: Some(msg.into()),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainEventFrame {
    pub event: String, // "tenant_grant_updated" | "tenant_kicked" | "delegation_revoked"
    pub domain_id: String,
    pub payload: serde_json::Value,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainMetaOpRecord {
    pub seq: u64,
    pub op_id: String,
    pub op_type: String,
    pub origin_node_id: String,
    pub created_at_ms: i64,
    pub payload: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainSnapshotChunk {
    pub snapshot_epoch: u64,
    pub chunk_index: u32,
    pub total_chunks: u32,
    pub records: BTreeMap<String, Vec<serde_json::Value>>,
}
