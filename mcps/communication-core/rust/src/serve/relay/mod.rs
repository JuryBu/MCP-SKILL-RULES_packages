//! Native Rust cross-machine cloud relay + LAN direct + fallback transport (Phase 2 M4).
//!
//! Wire-compatible with `mcps/cloud-relay/src/{protocol,crypto,ring-store,range-sync,
//! node-connection,relay-pool,lan-direct,pure-data-bundle,core-relay-transport,fallback-relay-transport}.mjs`.

pub mod bundle;
pub mod crypto;
mod fallback;
pub mod lan_cert;
pub mod lan_direct;
pub mod node_conn;
mod outbound_ledger;
pub mod pool;
pub mod protocol;
pub mod range_sync;
pub mod ring_store;
pub mod tls;
mod transport;
mod transport_inbound;
mod transport_projection;
mod transport_spool;
pub use fallback::{FallbackPolicy, FallbackRelayTransport};
pub use transport::{CloudRelayTransport, CloudRelayTransportOptions};
pub use transport_projection::deterministic_relay_id;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

pub const MAX_RELAY_ATTACHMENTS: usize = 32;

pub type RelayResult<T> = Result<T, RelayError>;
pub type RelayFuture<'call, T> = Pin<Box<dyn Future<Output = RelayResult<T>> + Send + 'call>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code}: {message}")]
pub struct RelayError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_sent: Option<bool>,
    #[serde(default)]
    pub outcome_unknown: bool,
    #[serde(default)]
    pub cloud_fallback_exhausted: bool,
    #[serde(default)]
    pub via_cloud_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_error_code: Option<String>,
}

impl RelayError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            request_sent: None,
            outcome_unknown: false,
            cloud_fallback_exhausted: false,
            via_cloud_fallback: false,
            cloud_error_code: None,
            fallback_error_code: None,
        }
    }

    pub fn before_send(mut self) -> Self {
        self.request_sent = Some(false);
        self
    }

    pub fn unknown(mut self) -> Self {
        self.request_sent = Some(true);
        self.outcome_unknown = true;
        self
    }

    pub fn known_unsent(&self) -> bool {
        self.request_sent == Some(false) && !self.outcome_unknown
    }
}

impl From<std::io::Error> for RelayError {
    fn from(error: std::io::Error) -> Self {
        Self::new("relay_io", format!("relay I/O: {:?}", error.kind()))
    }
}

impl From<serde_json::Error> for RelayError {
    fn from(_: serde_json::Error) -> Self {
        Self::new("relay_json_invalid", "invalid relay JSON")
    }
}

impl From<rusqlite::Error> for RelayError {
    fn from(_: rusqlite::Error) -> Self {
        Self::new("relay_ring_sqlite", "relay ring database operation failed")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayPollKind {
    Frames,
    Bundles,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayDeliveryObservation {
    Accepted,
    KnownUnsent,
    Unknown,
}

pub trait RelayBackend: Send + Sync {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancellation: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult>;

    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancellation: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        self.send(request, cancellation)
    }

    fn send_for_route<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        original_route: &'call RelayRouteIdentity,
        force_bundle: bool,
        cancellation: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            if self.configured_route(&request.target_machine).as_ref() != Some(original_route) {
                return Err(RelayError::new(
                    "relay_route_changed",
                    "the original relay route is not available",
                )
                .before_send());
            }
            if force_bundle || !request.attachments.is_empty() {
                self.send_bundle(request, cancellation).await
            } else {
                self.send(request, cancellation).await
            }
        })
    }

    fn verify<'call>(
        &'call self,
        _target_machine: &'call str,
        _dedupe_key: &'call str,
        _relay_id: Option<&'call str>,
        _cancellation: &'call CancellationToken,
    ) -> RelayFuture<'call, RelayDeliveryObservation> {
        Box::pin(async { Ok(RelayDeliveryObservation::Unknown) })
    }

    fn evict_unsent<'call>(
        &'call self,
        _target_machine: &'call str,
        _dedupe_key: &'call str,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn poll<'call>(
        &'call self,
        _kind: RelayPollKind,
        _cancellation: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
        None
    }

    fn acknowledge<'call>(&'call self, _event: &'call RelayInboundEvent) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn configured_route(&self, _target_machine: &str) -> Option<RelayRouteIdentity> {
        None
    }

    fn receipt_store(&self) -> Option<ring_store::SharedRelayRingStore> {
        None
    }

    fn bundles_enabled(&self) -> bool {
        true
    }

    fn healthy(&self) -> bool;
    fn diagnostics(&self) -> Value;
    fn close(&self) -> RelayFuture<'_, ()>;
}

/// Configuration for a peer machine reachable over cloud relay / LAN / QQ fallback.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayPeerConfig {
    pub machine_id: String,
    pub peer_id: String,
    pub sender_account: String,
    pub relay_key: String,
    pub group_id: String,
    #[serde(default = "default_route_generation")]
    pub route_generation: i64,
    #[serde(default = "default_channel")]
    pub channel: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayRouteIdentity {
    pub machine_id: String,
    pub peer_id: String,
    pub sender_account: String,
    pub relay_key: String,
    pub group_id: String,
    pub route_generation: i64,
}

impl From<&RelayPeerConfig> for RelayRouteIdentity {
    fn from(peer: &RelayPeerConfig) -> Self {
        Self {
            machine_id: peer.machine_id.clone(),
            peer_id: peer.peer_id.clone(),
            sender_account: peer.sender_account.clone(),
            relay_key: peer.relay_key.clone(),
            group_id: peer.group_id.clone(),
            route_generation: peer.route_generation,
        }
    }
}

fn default_route_generation() -> i64 {
    1
}

fn default_channel() -> String {
    "cloud-relay".to_string()
}

/// Outbound cross-machine relay frame request passed from `serve::engine` to M4 transport.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelaySendRequest {
    pub target_machine: String,
    pub op: String,
    pub dedupe_key: String,
    pub source: String,
    #[serde(default)]
    pub recipients: Vec<Value>,
    #[serde(default)]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub meta: Value,
    #[serde(default)]
    pub attachments: Vec<RelayAttachmentRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayAttachmentRef {
    pub file_path: PathBuf,
    pub original_name: String,
}

/// Outbound cross-machine relay result returned to `serve::engine`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelaySendResult {
    pub relay_id: String,
    pub transport_mode: String, // "cloud" | "lan" | "qq_fallback"
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub bundle_id: Option<String>,
}

/// Inbound cross-machine event delivered to `serve::engine`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayInboundEvent {
    pub seq: u64,
    pub relay_id: String,
    pub from_machine: String,
    pub transport_mode: String,
    pub op: String,
    pub frame: Value,
    #[serde(default)]
    pub attachments: Vec<RelayInboundAttachment>,
    pub received_at: String,
}

impl RelayInboundEvent {
    pub fn original_route(&self) -> Option<RelayRouteIdentity> {
        let route: RelayRouteIdentity =
            serde_json::from_value(self.frame.get("route_binding")?.clone()).ok()?;
        (route.machine_id == self.from_machine
            && route.route_generation > 0
            && !route.peer_id.is_empty()
            && !route.sender_account.is_empty()
            && !route.relay_key.is_empty()
            && !route.group_id.is_empty())
        .then_some(route)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayInboundAttachment {
    pub original_name: String,
    pub local_path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
}
