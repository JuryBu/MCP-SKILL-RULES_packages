use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::protocol::{
    ClusterManifest, EndpointDescriptor, NodeDescriptor, NodeState,
};
use crate::social_crypto::{DeviceCert, DeviceRevocationNotice, KeyWrapV2};

pub const PROTOCOL_VERSION_V2: &str = "CAT-RELAY-V2";
pub const MAGIC_PREAMBLE_V2: &[u8; 5] = b"CRLY\x02";

pub const FRAME_SOCIAL_CONTROL: u8 = 0x50;
pub const FRAME_SOCIAL_RESULT: u8 = 0x51;
pub const FRAME_SUBSCRIPTIONS_UPDATE: u8 = 0x52;
pub const FRAME_SUBSCRIPTIONS_ACK: u8 = 0x53;
pub const FRAME_PUBLIC_TOPOLOGY_UPDATE: u8 = 0x54;
pub const FRAME_SOCIAL_EVENT: u8 = 0x55;

pub const PRE_AUTH_MAX_FRAME_BYTES: usize = 16 * 1024; // 16 KiB
pub const SOCIAL_MAX_FRAME_BYTES: usize = 512 * 1024; // 512 KiB
pub const SOCIAL_MAX_CHUNK_FRAME_BYTES: usize = 320 * 1024; // 320 KiB
pub const SOCIAL_MAX_ENVELOPE_BYTES: usize = 256 * 1024; // 256 KiB
pub const SOCIAL_MAX_BUNDLE_PLAIN_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB
pub const SOCIAL_MAX_BUNDLE_WIRE_BYTES: u64 = SOCIAL_MAX_BUNDLE_PLAIN_BYTES + 64 * 1024;
pub const SOCIAL_DEFAULT_USER_QUOTA_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB
pub const SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
pub const SOCIAL_DEFAULT_RETENTION_DAYS: u64 = 14;
pub const SOCIAL_DEFAULT_BUNDLE_TTL_SEC: u64 = 72 * 3600; // 72h for multi-device offline grace
pub const SOCIAL_MAX_FETCH_IDS: usize = 64;
pub const SOCIAL_MAX_FETCH_BYTES: usize = 2 * 1024 * 1024;
pub const SOCIAL_MAX_DEVICES_PER_USER: usize = 16;
pub const SOCIAL_MAX_CONNS_TOTAL: usize = 64;
pub const SOCIAL_MAX_CONNS_PER_UID: usize = 6;
pub const OWNER_MAX_CONNS_PER_UID: usize = 32;
pub const SOCIAL_PRE_AUTH_CONNS: usize = 24;
pub const SOCIAL_DOWNLOAD_CONCURRENCY: usize = 4;
pub const SOCIAL_OUTBOUND_POOL_BYTES: usize = 24 * 1024 * 1024;
pub const SOCIAL_SINGLE_CONN_OUTBOUND_BYTES: usize = 1024 * 1024; // 1 MiB
pub const SOCIAL_ACTIVE_DEVICE_WINDOW_MS: i64 = 14 * 24 * 3600 * 1000;

pub fn is_social_entity(entity: &str) -> bool {
    entity.starts_with("u_")
        || entity.starts_with("u:")
        || entity.starts_with("dm:")
        || entity.starts_with("room:")
}

pub fn normalize_user_mailbox(uid: &str) -> String {
    if let Some(rest) = uid.strip_prefix("u:") {
        format!("u:{rest}")
    } else {
        format!("u:{uid}")
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ServerLimitsV2 {
    pub owner_retention_ms: i64,
    pub social_retention_ms: i64,
    pub social_max_bundle_plain_bytes: u64,
    pub social_max_bundle_wire_bytes: u64,
    pub social_user_quota_bytes: u64,
    pub social_max_envelope_bytes: usize,
    pub range_sync_max_fetch_ids: usize,
    pub range_sync_max_fetch_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerHelloV2 {
    pub protocol: String,
    pub node_id: String,
    pub node_state: NodeState,
    pub cert_sha256: String,
    pub topology_ed25519_pk: String,
    pub epoch: u64,
    pub server_time_ms: i64,
    pub challenge: String,
    pub capabilities: Vec<String>,
    pub limits: ServerLimitsV2,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_ed25519_pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_root_pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_epoch: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AccountAdmissionCert {
    pub v: u8,
    pub uid: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub role: String,
    #[serde(default)]
    pub issued_device_id: String,
    pub issued_at_ms: i64,
    pub issuer_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DmGrantCert {
    pub v: u8,
    pub room_id: String,
    pub u_min: String,
    pub u_max: String,
    pub issued_at_ms: i64,
    pub issuer_sig_hex: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClientAuthV2 {
    pub protocol: String,
    pub auth_mode: String, // "owner_dual_v2" | "user_ed25519_v2"
    #[serde(default)]
    pub peer_id: String,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub role: String,
    pub timestamp_ms: i64,
    #[serde(default)]
    pub cluster_hmac: Option<String>,
    pub device_cert: DeviceCert,
    pub device_sig_hex: String,
    #[serde(default, alias = "admission_ticket")]
    pub admission_card_b64: Option<String>,
    #[serde(default)]
    pub account_cert: Option<AccountAdmissionCert>,
    #[serde(default)]
    pub device_enroll_token: Option<String>,
    #[serde(default)]
    pub recovery_enroll: bool,
    #[serde(default)]
    pub recovery_sig_hex: Option<String>,
    #[serde(default)]
    pub auto_subscribe_authorized: bool,
    #[serde(default)]
    pub subscribed_entities: Vec<String>,
    #[serde(default)]
    pub access_tokens: BTreeMap<String, String>,
    #[serde(default)]
    pub known_epoch: u64,
    #[serde(default)]
    pub auth_sig_version: Option<u8>,
    #[serde(default)]
    pub domain_id: Option<String>,
    #[serde(default)]
    pub access_pass_a1: Option<String>,
    #[serde(default)]
    pub tenant_grant_cert: Option<crate::domain_protocol::TenantGrantCert>,
    #[serde(default)]
    pub operator_delegation_cert: Option<crate::domain_crypto::AdminDelegationCert>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PublicNodeDescriptor {
    pub node_id: String,
    pub endpoints: Vec<EndpointDescriptor>,
    pub cert_sha256: String,
    pub state: NodeState,
    pub priority: u32,
}

impl From<&NodeDescriptor> for PublicNodeDescriptor {
    fn from(n: &NodeDescriptor) -> Self {
        Self {
            node_id: n.node_id.clone(),
            endpoints: n.endpoints.clone(),
            cert_sha256: n.cert_sha256.clone(),
            state: n.state,
            priority: n.priority,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PublicTopology {
    pub epoch: u64,
    pub updated_at_ms: i64,
    pub nodes: Vec<PublicNodeDescriptor>,
    pub topology_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct UserQuotaPolicy {
    pub max_disk_bytes: u64,
    pub max_bundle_plain_bytes: u64,
    pub max_bundle_wire_bytes: u64,
    pub retention_days: u64,
}

impl Default for UserQuotaPolicy {
    fn default() -> Self {
        Self {
            max_disk_bytes: SOCIAL_DEFAULT_USER_QUOTA_BYTES,
            max_bundle_plain_bytes: SOCIAL_MAX_BUNDLE_PLAIN_BYTES,
            max_bundle_wire_bytes: SOCIAL_MAX_BUNDLE_WIRE_BYTES,
            retention_days: SOCIAL_DEFAULT_RETENTION_DAYS,
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct QuotaUsageRecord {
    pub msg_count: u64,
    pub msg_bytes: u64,
    pub bundle_count: u64,
    pub bundle_bytes: u64,
}

impl QuotaUsageRecord {
    pub fn total_bytes(&self) -> u64 {
        self.msg_bytes.saturating_add(self.bundle_bytes)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoomSummary {
    pub room_id: String,
    pub room_kind: String, // "dm" | "mixed_group"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_ed25519_pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_x25519_pk: Option<String>,
    pub members_count: usize,
    pub key_epoch: u64,
    pub blocked: bool,
    pub status: String,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialContextSummary {
    pub uid: String,
    pub device_id: String,
    pub role: String,
    pub account_cert: AccountAdmissionCert,
    pub authorized_entities: Vec<String>,
    pub authorized_rooms: Vec<RoomSummary>,
    pub quota_policy: UserQuotaPolicy,
    pub quota_usage: QuotaUsageRecord,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthOkV2 {
    pub ok: bool,
    pub protocol: String,
    pub auth_mode: String,
    pub node_id: String,
    pub node_state: NodeState,
    pub epoch: u64,
    pub server_time_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ClusterManifest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_topology: Option<PublicTopology>,
    pub social_context: SocialContextSummary,
    pub limits: ServerLimitsV2,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_context: Option<crate::domain_protocol::DomainContextSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub online_peers: Vec<crate::protocol::OnlinePeerSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialControlReq {
    pub req_id: String,
    pub action: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialControlRes {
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

impl SocialControlRes {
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
pub struct SubscriptionsUpdateReq {
    pub req_id: String,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RejectedSubscription {
    pub entity: String,
    pub code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SubscriptionsUpdateAck {
    pub req_id: String,
    pub subscribed_entities: Vec<String>,
    #[serde(default)]
    pub rejected: Vec<RejectedSubscription>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialEventFrame {
    pub event: String,
    pub data: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserAccountRecord {
    pub uid: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub role: String, // "owner" | "friend"
    pub status: String, // "active" | "suspended" | "revoked"
    #[serde(default = "default_true")]
    pub allow_direct_add: bool,
    #[serde(default = "default_min_card_ver")]
    pub min_card_ver: u32,
    #[serde(default = "default_true")]
    pub show_online_presence: bool,
    #[serde(default = "default_true")]
    pub send_read_receipts: bool,
    #[serde(default)]
    pub quota_policy: UserQuotaPolicy,
    #[serde(default)]
    pub invited_by_tid: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

fn default_true() -> bool {
    true
}

fn default_min_card_ver() -> u32 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeviceRecord {
    pub uid: String,
    pub device_id: String,
    pub cert: DeviceCert,
    pub revoked: bool,
    #[serde(default)]
    pub revoked_at_ms: Option<i64>,
    #[serde(default)]
    pub revocation_notice: Option<DeviceRevocationNotice>,
    pub created_at_ms: i64,
    pub last_seen_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EnrollTokenRecord {
    pub token: String,
    pub uid: String,
    #[serde(default)]
    pub issuer_node_id: String,
    pub created_by_device: String,
    pub label_hint: Option<String>,
    pub expires_at_ms: i64,
    pub consumed: bool,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AdmissionTicketState {
    pub tid: String,
    pub issuer_node_id: String,
    pub max_uses: u16,
    pub used_count: u16,
    pub exp_sec: u32,
    pub revoked: bool,
    #[serde(default)]
    pub used_by_uids: Vec<String>,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CardUsageState {
    pub owner_uid: String,
    pub cid: String,
    pub reusable: bool,
    pub used_count: u32,
    pub revoked: bool,
    #[serde(default)]
    pub used_by_uids: Vec<String>,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BlockRecord {
    pub blocker_uid: String,
    pub blocked_uid: String,
    pub blocked: bool,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoomRecord {
    pub room_id: String,
    pub room_kind: String, // "dm" | "mixed_group"
    pub owner_uid: String,
    pub key_epoch: u64,
    pub max_members: u32,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoomMemberRecord {
    pub room_id: String,
    pub member_id: String, // uid for human; agent_member_id for agent_proxy
    pub member_kind: String, // "human" | "agent_proxy"
    pub owner_uid: String, // same as member_id for human; owning user uid for agent_proxy
    pub role: String, // "owner" | "admin" | "member" | "agent"
    pub can_send: bool,
    pub can_read: bool,
    pub status: String, // "active" | "left" | "kicked"
    pub joined_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialBundleMeta {
    pub room_id: String,
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub uploader_uid: String,
    pub uploader_peer: String,
    pub expected_uids: Vec<String>,
    #[serde(default)]
    pub acked_by_uid: BTreeMap<String, Vec<String>>,
    pub created_at_ms: i64,
    pub ttl_sec: u64,
    pub completed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MetaOpRecord {
    pub op_seq: u64,
    pub op_id: String,
    pub origin_node_id: String,
    pub op_kind: String,
    pub payload: serde_json::Value,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RekeyCommitPayload {
    pub room_id: String,
    pub new_epoch: u64,
    pub sender_uid: String,
    pub wrapped_keys: Vec<KeyWrapV2>,
    pub committed_at_ms: i64,
}
