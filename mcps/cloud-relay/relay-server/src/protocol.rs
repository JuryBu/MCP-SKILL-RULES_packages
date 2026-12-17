use std::collections::BTreeMap;
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};

pub const PROTOCOL_VERSION: &str = "CAT-RELAY-V1";
pub const MAGIC_PREAMBLE: &[u8; 5] = b"CRLY\x01";
pub const FRAME_HEADER_BYTES: usize = 5;
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
pub const BUNDLE_CHUNK_BYTES: usize = 64 * 1024;
pub const BUCKET_DURATION_MS: i64 = 21_600_000; // 6 hours
pub const AUTH_TIMESTAMP_WINDOW_MS: i64 = 300_000; // ±300s

pub const FRAME_SERVER_HELLO: u8 = 0x01;
pub const FRAME_CLIENT_AUTH: u8 = 0x02;
pub const FRAME_AUTH_OK: u8 = 0x03;
pub const FRAME_TOPOLOGY_UPDATE: u8 = 0x04;
pub const FRAME_DRAIN_NOTICE: u8 = 0x05;
pub const FRAME_PING: u8 = 0x06;
pub const FRAME_PONG: u8 = 0x07;
pub const FRAME_PEER_PRESENCE: u8 = 0x08;

pub const FRAME_RELAY_ENVELOPE: u8 = 0x10;
pub const FRAME_ENVELOPE_ACK: u8 = 0x11;
pub const FRAME_STATE_TRACK_UPDATE: u8 = 0x12;
pub const FRAME_RANGE_SYNC_REQ: u8 = 0x13;
pub const FRAME_RANGE_SYNC_RES: u8 = 0x14;

pub const FRAME_BUNDLE_UPLOAD_INIT: u8 = 0x20;
pub const FRAME_BUNDLE_CHUNK: u8 = 0x21;
pub const FRAME_BUNDLE_COMPLETE: u8 = 0x22;
pub const FRAME_BUNDLE_DOWNLOAD_REQ: u8 = 0x23;
pub const FRAME_BUNDLE_DOWNLOAD_RES: u8 = 0x24;
pub const FRAME_BUNDLE_RELEASE_ACK: u8 = 0x25;

pub const FRAME_ADMIN_CONTROL: u8 = 0x30;
pub const FRAME_ADMIN_RESULT: u8 = 0x31;
pub const FRAME_ERROR_FRAME: u8 = 0x7f;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum NodeState {
    Joining,
    Active,
    Draining,
    Idle,
    Retired,
}

impl NodeState {
    pub fn as_str(&self) -> &'static str {
        match self {
            NodeState::Joining => "JOINING",
            NodeState::Active => "ACTIVE",
            NodeState::Draining => "DRAINING",
            NodeState::Idle => "IDLE",
            NodeState::Retired => "RETIRED",
        }
    }

    pub fn rejects_new_writes(&self) -> bool {
        matches!(self, NodeState::Draining | NodeState::Idle | NodeState::Retired)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EndpointDescriptor {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub high_bandwidth: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servername: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemoteRelayDescriptor {
    #[serde(default = "default_remote_relay_port")]
    pub port: u16,
    #[serde(default = "default_remote_relay_sni")]
    pub sni: String,
    pub cert_sha256: String,
}

fn default_remote_relay_port() -> u16 {
    443
}

fn default_remote_relay_sni() -> String {
    "catremote-v1.internal".to_string()
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NodeDescriptor {
    pub node_id: String,
    pub endpoints: Vec<EndpointDescriptor>,
    pub cert_sha256: String,
    #[serde(default = "default_active_state")]
    pub state: NodeState,
    #[serde(default = "default_priority")]
    pub priority: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_relay: Option<RemoteRelayDescriptor>,
}

fn default_active_state() -> NodeState {
    NodeState::Active
}

fn default_priority() -> u32 {
    100
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct EntityConfig {
    pub pin_verifier_hash: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TombstoneRecord {
    pub kind: String,
    pub target_id: String,
    pub deleted_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ClusterManifest {
    pub epoch: u64,
    pub updated_at_ms: i64,
    pub nodes: Vec<NodeDescriptor>,
    #[serde(default)]
    pub entities: BTreeMap<String, EntityConfig>,
    #[serde(default)]
    pub tombstones: Vec<TombstoneRecord>,
    pub signature_hmac: String,
}

impl ClusterManifest {
    pub fn sort_canonical(&mut self) {
        self.nodes.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        self.tombstones.sort_by(|a, b| {
            (&a.kind, &a.target_id, a.deleted_at_ms).cmp(&(&b.kind, &b.target_id, b.deleted_at_ms))
        });
    }

    pub fn node_state(&self, node_id: &str) -> NodeState {
        self.nodes
            .iter()
            .find(|n| n.node_id == node_id)
            .map(|n| n.state)
            .unwrap_or(NodeState::Active)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerHello {
    pub protocol: String,
    pub node_id: String,
    pub node_state: NodeState,
    pub cert_sha256: String,
    pub epoch: u64,
    pub server_time_ms: i64,
    pub challenge: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClientAuth {
    pub protocol: String,
    pub peer_id: String,
    pub machine_id: String,
    pub role: String,
    pub timestamp_ms: i64,
    pub hmac: String,
    #[serde(default)]
    pub subscribed_entities: Vec<String>,
    #[serde(default)]
    pub access_tokens: BTreeMap<String, String>,
    #[serde(default)]
    pub known_epoch: u64,
}

pub const MAX_RPC_ENTITIES_PER_PEER: usize = 16;
pub const MAX_ONLINE_PEERS_SUMMARY: usize = 64;

pub fn extract_rpc_entities<'a, I>(entities: I) -> Vec<String>
where
    I: IntoIterator<Item = &'a String>,
{
    let mut set = std::collections::BTreeSet::new();
    for ent in entities {
        let e = ent.trim();
        if e == "L_catlink_rpc" {
            set.insert(e.to_string());
        } else if let Some(suffix) = e.strip_prefix("L_catlink_rpc:") {
            let trimmed = suffix.trim();
            if !trimmed.is_empty()
                && trimmed.len() <= 64
                && !trimmed.chars().any(|c| c.is_control())
            {
                set.insert(format!("L_catlink_rpc:{trimmed}"));
            }
        }
    }
    set.into_iter().take(MAX_RPC_ENTITIES_PER_PEER).collect()
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct OnlinePeerSummary {
    pub peer_id: String,
    pub machine_id: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub rpc_entities: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthOk {
    pub ok: bool,
    pub node_id: String,
    pub node_state: NodeState,
    pub epoch: u64,
    pub manifest: ClusterManifest,
    pub server_time_ms: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub online_peers: Vec<OnlinePeerSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DrainNotice {
    pub node_id: String,
    pub node_state: NodeState,
    pub epoch: u64,
    pub replacement_nodes: Vec<NodeDescriptor>,
    pub reconnect_jitter_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PingFrame {
    pub seq: u64,
    pub client_ts_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PongFrame {
    pub seq: u64,
    pub client_ts_ms: i64,
    pub server_ts_ms: i64,
    pub node_state: NodeState,
    pub free_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PeerPresence {
    pub peer_id: String,
    pub machine_id: String,
    pub online: bool,
    #[serde(default)]
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rpc_entities: Option<Vec<String>>,
    pub observed_at_ms: i64,
}

fn default_origin_kind() -> String {
    "agent_peer".to_string()
}

fn default_ttl_sec() -> u64 {
    604_800
}

fn default_bundle_ttl_sec() -> u64 {
    172_800
}

fn default_compression() -> String {
    "none".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RelayEnvelope {
    #[serde(default)]
    pub req_id: String,
    pub msg_id: String,
    #[serde(default)]
    pub dedupe_key: String,
    pub from_peer: String,
    #[serde(default)]
    pub from_machine: String,
    pub target_entity: String,
    #[serde(default = "default_origin_kind")]
    pub origin_kind: String,
    #[serde(default)]
    pub external_event_id: Option<String>,
    pub created_at_ms: i64,
    #[serde(default = "default_ttl_sec")]
    pub ttl_sec: u64,
    #[serde(default = "default_compression")]
    pub compression: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
    #[serde(default)]
    pub backfill: bool,
    #[serde(default)]
    pub drain_handoff: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default)]
    pub node_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_scheme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg_salt_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_cert: Option<crate::social_crypto::DeviceCert>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_sig_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eph_x25519_pk: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EnvelopeAck {
    pub req_id: String,
    pub msg_id: String,
    pub dedupe_key: String,
    pub status: String,
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_seq: Option<u64>,
    pub stored_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StateTrackUpdate {
    pub msg_id: String,
    pub target_entity: String,
    pub from_peer: String,
    pub reporter_peer: String,
    pub stage: u8,
    #[serde(default)]
    pub ack_seq: u64,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default = "default_json_obj")]
    pub meta: serde_json::Value,
    pub updated_at_ms: i64,
}

fn default_json_obj() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct BucketSummary {
    pub bucket_id: i64,
    pub count: u64,
    pub xor_hex: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RangeSyncReq {
    #[serde(default)]
    pub req_id: String,
    pub phase: String,
    #[serde(default)]
    pub entities: Vec<String>,
    #[serde(default)]
    pub tombstones: Vec<TombstoneRecord>,
    #[serde(default)]
    pub total_count: u64,
    #[serde(default)]
    pub total_xor_hex: String,
    #[serde(default)]
    pub state_xor_hex: Option<String>,
    #[serde(default)]
    pub buckets: Vec<BucketSummary>,
    #[serde(default)]
    pub want_msg_ids: Vec<String>,
    #[serde(default)]
    pub want_states_for: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RangeSyncRes {
    pub req_id: String,
    pub phase: String,
    pub in_sync: bool,
    pub tombstones: Vec<TombstoneRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_buckets: Option<BTreeMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_state_xor_hex: Option<String>,
    #[serde(default)]
    pub envelopes: Vec<RelayEnvelope>,
    #[serde(default)]
    pub state_updates: Vec<StateTrackUpdate>,
    #[serde(default)]
    pub need_msg_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleUploadInit {
    #[serde(default)]
    pub req_id: String,
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub target_entity: String,
    #[serde(default)]
    pub expected_receivers: Vec<String>,
    #[serde(default = "default_bundle_ttl_sec")]
    pub ttl_sec: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleChunkHeader {
    pub bundle_id: String,
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BundleComplete {
    #[serde(default)]
    pub req_id: String,
    pub bundle_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleDownloadReq {
    #[serde(default)]
    pub req_id: String,
    pub bundle_id: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleDownloadResHeader {
    pub req_id: String,
    pub bundle_id: String,
    pub offset: u64,
    pub total_bytes: u64,
    pub eof: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleReleaseAck {
    #[serde(default)]
    pub req_id: Option<String>,
    pub bundle_id: String,
    pub receiver_peer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AdminControl {
    #[serde(default)]
    pub req_id: String,
    pub action: String,
    #[serde(default)]
    pub params: Option<serde_json::Value>,
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl AdminControl {
    /// Merges flat extra fields, `payload`, and `params` into one JSON object.
    pub fn merged_params(&self) -> serde_json::Map<String, serde_json::Value> {
        let mut out = self.extra.clone();
        if let Some(serde_json::Value::Object(map)) = &self.payload {
            for (k, v) in map {
                out.insert(k.clone(), v.clone());
            }
        }
        if let Some(serde_json::Value::Object(map)) = &self.params {
            for (k, v) in map {
                out.insert(k.clone(), v.clone());
            }
        }
        out
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AdminResult {
    pub req_id: String,
    pub ok: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ClusterManifest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl AdminResult {
    pub fn ok(
        req_id: String,
        action: String,
        result: Option<serde_json::Value>,
        manifest: Option<ClusterManifest>,
    ) -> Self {
        Self {
            req_id,
            ok: true,
            action,
            data: result.clone(),
            result,
            manifest,
            error_code: None,
            error_message: None,
        }
    }

    pub fn err(
        req_id: String,
        action: String,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            req_id,
            ok: false,
            action,
            result: None,
            data: None,
            manifest: None,
            error_code: Some(code.into()),
            error_message: Some(message.into()),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ErrorFrame {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub req_id: Option<String>,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SenderDisplay {
    pub title: String,
    pub host: String,
    pub machine_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlainPayload {
    pub op: String,
    pub source: String,
    pub recipients: Vec<String>,
    pub in_reply_to: Option<String>,
    pub body: String,
    pub meta: serde_json::Value,
    pub bundle_ref: Option<serde_json::Value>,
    pub sender_display: SenderDisplay,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WebhookConfig {
    pub hook_token: String,
    pub target_entity: String,
    #[serde(default)]
    pub github_secret: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleMeta {
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub target_entity: String,
    pub expected_receivers: Vec<String>,
    pub acked_receivers: Vec<String>,
    pub created_at_ms: i64,
    pub ttl_sec: u64,
    pub completed: bool,
}

pub fn encode_frame(frame_type: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(format!(
            "frame payload too large: {} > {}",
            payload.len(),
            MAX_FRAME_PAYLOAD_BYTES
        ));
    }
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    buf.push(frame_type);
    buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buf.extend_from_slice(payload);
    Ok(buf)
}

pub fn encode_json_frame<T: Serialize>(frame_type: u8, value: &T) -> Result<Vec<u8>, String> {
    let payload = serde_json::to_vec(value).map_err(|e| format!("json serialize error: {e}"))?;
    encode_frame(frame_type, &payload)
}

pub fn encode_hybrid_frame<H: Serialize>(
    frame_type: u8,
    header: &H,
    binary_body: &[u8],
) -> Result<Vec<u8>, String> {
    let header_json =
        serde_json::to_vec(header).map_err(|e| format!("hybrid header json error: {e}"))?;
    if header_json.len() > u16::MAX as usize {
        return Err("hybrid header exceeds u16::MAX".to_string());
    }
    let total_payload = 2 + header_json.len() + binary_body.len();
    if total_payload > MAX_FRAME_PAYLOAD_BYTES {
        return Err(format!(
            "hybrid frame payload too large: {} > {}",
            total_payload, MAX_FRAME_PAYLOAD_BYTES
        ));
    }
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + total_payload);
    buf.push(frame_type);
    buf.extend_from_slice(&(total_payload as u32).to_be_bytes());
    buf.extend_from_slice(&(header_json.len() as u16).to_be_bytes());
    buf.extend_from_slice(&header_json);
    buf.extend_from_slice(binary_body);
    Ok(buf)
}

pub fn decode_hybrid_payload<H: DeserializeOwned>(payload: &[u8]) -> Result<(H, &[u8]), String> {
    if payload.len() < 2 {
        return Err("hybrid payload shorter than 2-byte header length".to_string());
    }
    let header_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
    if payload.len() < 2 + header_len {
        return Err(format!(
            "hybrid payload truncated: len {} < {}",
            payload.len(),
            2 + header_len
        ));
    }
    let header: H = serde_json::from_slice(&payload[2..2 + header_len])
        .map_err(|e| format!("invalid hybrid header json: {e}"))?;
    Ok((header, &payload[2 + header_len..]))
}

pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> io::Result<Option<(u8, Vec<u8>)>> {
    read_frame_with_limit(reader, MAX_FRAME_PAYLOAD_BYTES).await
}

pub async fn read_frame_with_limit<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_payload_bytes: usize,
) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    let mut read = 0;
    while read < FRAME_HEADER_BYTES {
        let n = reader.read(&mut header[read..]).await?;
        if n == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated wire frame header",
            ));
        }
        read += n;
    }

    let frame_type = header[0];
    let payload_len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let effective_limit = max_payload_bytes.min(MAX_FRAME_PAYLOAD_BYTES);
    if payload_len > effective_limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame payload exceeds limit: {payload_len} > {effective_limit}"),
        ));
    }

    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload).await?;
    }
    Ok(Some((frame_type, payload)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn roundtrip_wire_and_hybrid_frames() {
        let ping = PingFrame {
            seq: 7,
            client_ts_ms: 1_795_934_400_000,
        };
        let encoded = encode_json_frame(FRAME_PING, &ping).unwrap();
        assert_eq!(encoded[0], FRAME_PING);

        let chunk_hdr = BundleChunkHeader {
            bundle_id: "b-1".to_string(),
            offset: 65536,
            namespace: None,
        };
        let hybrid = encode_hybrid_frame(FRAME_BUNDLE_CHUNK, &chunk_hdr, b"hello-binary").unwrap();

        let mut combined = encoded;
        combined.extend_from_slice(&hybrid);
        let mut cursor = std::io::Cursor::new(combined);

        let (ft1, p1) = read_frame(&mut cursor).await.unwrap().unwrap();
        assert_eq!(ft1, FRAME_PING);
        let decoded_ping: PingFrame = serde_json::from_slice(&p1).unwrap();
        assert_eq!(decoded_ping.seq, 7);

        let (ft2, p2) = read_frame(&mut cursor).await.unwrap().unwrap();
        assert_eq!(ft2, FRAME_BUNDLE_CHUNK);
        let (decoded_hdr, bin): (BundleChunkHeader, &[u8]) = decode_hybrid_payload(&p2).unwrap();
        assert_eq!(decoded_hdr.bundle_id, "b-1");
        assert_eq!(decoded_hdr.offset, 65536);
        assert_eq!(bin, b"hello-binary");

        assert!(read_frame(&mut cursor).await.unwrap().is_none());
    }
}
