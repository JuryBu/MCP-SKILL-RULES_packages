//! Production bridge welding Codex M4 (`CloudRelayTransport` + `LanDirectMesh` +
//! `FallbackRelayTransport`) and M3 (`OneBotClient` + `relay_envelope`) into M5 `CoreEngine`.
//!
//! Strictly follows M4 persistence & ownership contracts:
//! - Materializes inbound temp attachments into `<state_dir>/relay-inbound-attachments/r_<sha256>/`
//!   (immune to `relay_id=".."` path traversal, symlink rejection, atomic write, SHA-256 verified)
//!   BEFORE calling `FallbackRelayTransport::acknowledge(&event)`.
//! - Persists inbound messages / board deltas / webhooks into `CoreStore` BEFORE acknowledging.
//! - Uses `OneBotClient` directly as the optional QQ fallback backend (zero external `napcat-runtime`),
//!   advancing `last_seq` ONLY upon `acknowledge()`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::serve::channels::onebot::{OneBotClient, OneBotError};
use crate::serve::channels::relay_envelope::{
    decode_relay_frame, encode_relay_frame, EncodeRelayInput, RelayEndpoint,
};
use crate::serve::config::{CloudRelayDeploymentConfig, DeploymentConfig, ScopeConfig};
use crate::serve::engine::auth::{default_surface_for_host, sha256_hex};
use crate::serve::engine::boards::{
    board_outbox_dir, cleanup_board_outbox_dir, is_machine_targeted_for_file,
    is_safe_board_file_id, is_symlink_or_reparse, make_board_attachment_name,
    resolve_board_file_disk_path, sanitize_board_file_name, MAX_BOARD_FILE_BYTES,
};
use crate::serve::engine::errors::{map_remote_query_error, EngineError};
use crate::serve::engine::inbound_relay::ingest_relay_inbound_event;
use crate::serve::engine::{CoreEngine, RelayBridge, RelayPeerInboundPolicy};
use crate::serve::relay::lan_direct::{LanDirectMesh, LanDirectOptions};
use crate::serve::relay::node_conn::NodeAuthConfig;
use crate::serve::relay::pool::CloudRelayPoolConfig;
use crate::serve::relay::ring_store::RelayRingStore;
use crate::serve::relay::{
    CloudRelayTransport, CloudRelayTransportOptions, FallbackPolicy, FallbackRelayTransport,
    RelayAttachmentRef, RelayBackend, RelayError, RelayFuture, RelayInboundAttachment,
    RelayInboundEvent, RelayPeerConfig, RelayPollKind, RelayRouteIdentity, RelaySendRequest,
    RelaySendResult,
};
use crate::serve::store::{
    BoardFileSyncPatch, BoardFileSyncStatus, BoardIdentity, BoardOutboxPatch, BoardOutboxStatus,
    BoardPostFile, BoardStatus, RelayAckOutcome, StoreIdentity,
};

const MAX_INBOUND_MATERIALIZE_BYTES: u64 = 64 * 1024 * 1024;
const BOARD_FILE_BUNDLE_MAX_BYTES: u64 = 16 * 1024 * 1024 - 256 * 1024;
const BOARD_FILE_BUNDLE_MAX_COUNT: usize = 16;
const BOARD_FILE_SENDING_LEASE_MS: i64 = 60_000;
const BOARD_FILE_MAX_RETRIES: i64 = 8;

pub type BoardPushCooldownMap =
    HashMap<(String, String), (i64, i64, i64, std::time::Instant)>;

fn endpoint_from_target_key(target_key: &str, fallback_machine: &str) -> String {
    if let Ok(parts) = serde_json::from_str::<Vec<String>>(target_key) {
        if parts.len() == 4 && !parts[1].is_empty() && !parts[3].is_empty() {
            let surf = if parts[2].is_empty() {
                default_surface_for_host(&parts[1])
            } else {
                parts[2].as_str()
            };
            return format!("{}/{}/{}", parts[1], surf, parts[3]);
        }
    }
    format!("core/system/{fallback_machine}")
}

/// Direct OneBot v11 HTTP fallback backend implementing Codex M4's `RelayBackend`.
/// Permanently replaces external Node `napcat-runtime` subprocesses.
/// Advances per-group `last_seq` ONLY inside `acknowledge()` so unpersisted events are never lost.
pub struct OneBotRelayBackend {
    local_machine_id: String,
    client: OneBotClient,
    peers: HashMap<String, RelayPeerConfig>,
    acked_seq: Mutex<HashMap<String, i64>>,
}

impl OneBotRelayBackend {
    pub fn new(
        local_machine_id: String,
        client: OneBotClient,
        peers: Vec<RelayPeerConfig>,
    ) -> Self {
        let map = peers
            .into_iter()
            .map(|p| (p.machine_id.clone(), p))
            .collect();
        Self {
            local_machine_id,
            client,
            peers: map,
            acked_seq: Mutex::new(HashMap::new()),
        }
    }
}

impl RelayBackend for OneBotRelayBackend {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(RelayError::new("ABORT_ERR", "cancelled").before_send());
            }
            let Some(peer) = self.peers.get(&request.target_machine) else {
                return Err(
                    RelayError::new("relay_route_not_found", "unknown QQ fallback peer")
                        .before_send(),
                );
            };
            let relay_id = format!("rly_{}", Uuid::new_v4());
            let src_parts: Vec<&str> = request.source.splitn(3, '/').collect();
            let source_ep = if src_parts.len() == 3 {
                RelayEndpoint {
                    host: src_parts[0].to_string(),
                    surface: src_parts[1].to_string(),
                    conversation_id: src_parts[2].to_string(),
                }
            } else {
                RelayEndpoint {
                    host: "antigravity".to_string(),
                    surface: "desktop".to_string(),
                    conversation_id: request.source.clone(),
                }
            };
            let recipients_eps: Vec<RelayEndpoint> = request
                .recipients
                .iter()
                .map(|r| {
                    if let Some(s) = r.as_str() {
                        let parts: Vec<&str> = s.splitn(3, '/').collect();
                        if parts.len() == 3 {
                            return RelayEndpoint {
                                host: parts[0].to_string(),
                                surface: parts[1].to_string(),
                                conversation_id: parts[2].to_string(),
                            };
                        } else if parts.len() == 2 {
                            return RelayEndpoint {
                                host: parts[0].to_string(),
                                surface: default_surface_for_host(parts[0]).to_string(),
                                conversation_id: parts[1].to_string(),
                            };
                        }
                    }
                    RelayEndpoint {
                        host: r["host"].as_str().unwrap_or("antigravity").to_string(),
                        surface: r["surface"].as_str().unwrap_or("desktop").to_string(),
                        conversation_id: r["conversation_id"]
                            .as_str()
                            .unwrap_or("unknown")
                            .to_string(),
                    }
                })
                .collect();
            let frame = EncodeRelayInput {
                relay_id: Some(relay_id.clone()),
                op: request.op.clone(),
                from_machine: self.local_machine_id.clone(),
                to_machine: request.target_machine.clone(),
                source: source_ep,
                recipients: recipients_eps,
                in_reply_to: request.in_reply_to.clone(),
                body: request.body.clone(),
                meta: request.meta.clone(),
            };
            let encoded = encode_relay_frame(&frame, 1800, true)
                .map_err(|e| RelayError::new("relay_frame_too_large", e.to_string()).before_send())?;
            self.client
                .send_group_msg(&peer.group_id, &encoded.frame_text)
                .await
                .map_err(|e| match e {
                    OneBotError::Unavailable(detail) => {
                        RelayError::new("qq_onebot_unavailable", detail).before_send()
                    }
                    other => RelayError::new("qq_onebot_send_failed", other.to_string()).unknown(),
                })?;
            Ok(RelaySendResult {
                relay_id,
                transport_mode: "qq_fallback".to_string(),
                node_id: None,
                bundle_id: None,
            })
        })
    }

    fn poll<'call>(
        &'call self,
        kind: RelayPollKind,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async move {
            if cancel.is_cancelled() || kind == RelayPollKind::Bundles {
                return Ok(Vec::new());
            }
            let mut events = Vec::new();
            for peer in self.peers.values() {
                if peer.group_id.is_empty() || !peer.group_id.chars().all(|c| c.is_ascii_digit()) {
                    continue;
                }
                let Ok(data) = self
                    .client
                    .get_group_msg_history(&peer.group_id, None, 20)
                    .await
                else {
                    continue;
                };
                let Some(msgs) = data.get("messages").and_then(Value::as_array) else {
                    continue;
                };
                let prev_seq = self
                    .acked_seq
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&peer.group_id).copied())
                    .unwrap_or(0);

                for m in msgs {
                    let seq = m.get("message_seq").and_then(Value::as_i64).unwrap_or(0);
                    if seq <= prev_seq {
                        continue;
                    }
                    let raw_text = m
                        .get("raw_message")
                        .or_else(|| m.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if let Ok(decoded) = decode_relay_frame(raw_text, 1800) {
                        if decoded.to_machine == self.local_machine_id
                            && decoded.from_machine == peer.machine_id
                        {
                            let recs: Vec<Value> = decoded
                                .recipients
                                .iter()
                                .map(|ep| {
                                    json!(format!("{}/{}/{}", ep.host, ep.surface, ep.conversation_id))
                                })
                                .collect();
                            events.push(RelayInboundEvent {
                                seq: seq.max(0) as u64,
                                relay_id: decoded.relay_id,
                                from_machine: decoded.from_machine,
                                transport_mode: "qq_fallback".to_string(),
                                op: decoded.op,
                                frame: json!({
                                    "source": decoded.source_text,
                                    "recipients": recs,
                                    "in_reply_to": decoded.in_reply_to,
                                    "body": decoded.body,
                                    "meta": decoded.meta,
                                    "route_binding": RelayRouteIdentity::from(peer),
                                }),
                                attachments: Vec::new(),
                                received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                            });
                        }
                    }
                }
            }
            Ok(events)
        })
    }

    fn acknowledge<'call>(
        &'call self,
        event: &'call RelayInboundEvent,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async move {
            if let Some(peer) = self.peers.get(&event.from_machine) {
                if let Ok(mut g) = self.acked_seq.lock() {
                    let cur = g.entry(peer.group_id.clone()).or_insert(0);
                    *cur = (*cur).max(event.seq as i64);
                }
            }
            Ok(())
        })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        self.peers.get(target_machine).map(RelayRouteIdentity::from)
    }

    fn bundles_enabled(&self) -> bool {
        false
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({
            "kind": "onebot_direct_rust",
            "peers": self.peers.keys().collect::<Vec<_>>(),
        })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// Pending cross-machine RPC waiter bound to the exact peer machine and expected reply op.
pub struct PendingRpcWaiter {
    pub expected_machine: String,
    pub expected_reply_op: &'static str,
    pub tx: oneshot::Sender<Result<Value, EngineError>>,
}

pub fn expected_reply_op_for(op: &str) -> Option<&'static str> {
    match op {
        "status_query" => Some("status_reply"),
        "list_query" => Some("list_reply"),
        "snapshot_query" => Some("snapshot_reply"),
        "message_control" => Some("message_control_reply"),
        _ => None,
    }
}

/// Resolve an in-flight cross-machine RPC waiter ONLY when both `from_machine` and `op` match
/// what the original outbound request expected. Mismatched replies leave the waiter untouched so
/// an unrelated peer or wrong reply op can never consume or poison a pending query.
pub fn resolve_pending_rpc_reply(
    pending: &Mutex<HashMap<String, PendingRpcWaiter>>,
    req_id: &str,
    from_machine: &str,
    op: &str,
    frame: &Value,
) -> bool {
    let tx = pending.lock().ok().and_then(|mut map| {
        let matched = map
            .get(req_id)
            .is_some_and(|w| w.expected_machine == from_machine && w.expected_reply_op == op);
        if matched {
            map.remove(req_id).map(|w| w.tx)
        } else {
            None
        }
    });
    if let Some(tx) = tx {
        let _ = tx.send(decode_remote_rpc_reply(op, frame));
        true
    } else {
        false
    }
}

/// M5 implementation of `RelayBridge` backed by Codex M4's `FallbackRelayTransport`.
pub struct M4RelayBridge {
    transport: Arc<FallbackRelayTransport>,
    local_machine_id: String,
    peer_machines: Vec<String>,
    board_storage_roots: Vec<PathBuf>,
    pending_rpc: Arc<Mutex<HashMap<String, PendingRpcWaiter>>>,
    last_board_push_at: Arc<Mutex<BoardPushCooldownMap>>,
    shutdown: CancellationToken,
}

/// Decode a cross-machine RPC reply (`status_reply` / `list_reply` / `snapshot_reply`),
/// preserving compatibility with legacy `data` / `meta.status` / `meta.reply` shapes while
/// rejecting malformed JSON bodies, empty/non-object payloads, and bare `error` objects
/// (even when `ok: false` was omitted).
pub fn decode_remote_rpc_reply(op: &str, frame: &Value) -> Result<Value, EngineError> {
    let meta_ok = frame.pointer("/meta/ok").and_then(Value::as_bool);
    let meta_err_val = frame
        .pointer("/meta/error")
        .filter(|v| !v.is_null() && v.as_bool() != Some(false));
    if meta_ok == Some(false) || meta_err_val.is_some() {
        let meta_err = meta_err_val.and_then(Value::as_object);
        let code = meta_err
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("remote_error");
        let reason_code = meta_err
            .and_then(|e| e.get("reason_code"))
            .and_then(Value::as_str);
        return Err(map_remote_query_error(code, reason_code));
    }

    if op == "message_control_reply" {
        if meta_ok != Some(true) {
            return Err(
                EngineError::new("remote_error", "远端控制回执缺少明确的成功确认")
                    .with_expose_message(false),
            );
        }
        // Prefer strongly-typed JSON body (with full canonical snapshot on edit), else fall back
        // strictly to `meta` (for recall replies whose body is empty).
        let base = match frame.get("body").and_then(Value::as_str) {
            Some(raw) if !raw.trim().is_empty() => match serde_json::from_str::<Value>(raw) {
                Ok(val) if val.is_object() => val,
                _ => {
                    return Err(
                        EngineError::new("remote_error", "远端控制回执载荷格式无效")
                            .with_expose_message(false),
                    );
                }
            },
            _ => frame
                .get("meta")
                .filter(|v| v.is_object())
                .cloned()
                .ok_or_else(|| {
                    EngineError::new("remote_error", "远端控制回执缺少元数据")
                        .with_expose_message(false)
                })?,
        };
        if base.get("ok").and_then(Value::as_bool) != Some(true)
            || base.get("action").and_then(Value::as_str).is_none()
            || base.get("authoritative_revision").and_then(Value::as_i64).is_none()
        {
            return Err(
                EngineError::new("remote_error", "远端控制回执缺少必填确认字段")
                    .with_expose_message(false),
            );
        }
        return Ok(base);
    }

    let parsed = match frame.get("body").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => match serde_json::from_str::<Value>(raw) {
            Ok(val) if val.is_object() => val,
            _ => {
                return Err(
                    EngineError::new("remote_error", "远端查询响应格式无效")
                        .with_expose_message(false),
                );
            }
        },
        _ => frame
            .get("data")
            .filter(|v| v.is_object())
            .cloned()
            .or_else(|| frame.pointer("/meta/status").filter(|v| v.is_object()).cloned())
            .or_else(|| frame.pointer("/meta/reply").filter(|v| v.is_object()).cloned())
            .ok_or_else(|| {
                EngineError::new("remote_error", "远端查询未返回有效数据")
                    .with_expose_message(false)
            })?,
    };

    let body_err_val = parsed
        .get("error")
        .filter(|v| !v.is_null() && v.as_bool() != Some(false));
    if parsed.get("ok").and_then(Value::as_bool) == Some(false) || body_err_val.is_some() {
        let body_err = body_err_val.and_then(Value::as_object);
        let code = body_err
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("remote_error");
        let reason_code = body_err
            .and_then(|e| e.get("reason_code"))
            .and_then(Value::as_str);
        return Err(map_remote_query_error(code, reason_code));
    }

    if op == "status_reply" {
        if let Some(status_obj) = parsed.get("status").filter(|v| v.is_object()) {
            return Ok(status_obj.clone());
        }
    }
    Ok(parsed)
}

impl M4RelayBridge {
    pub fn new(
        transport: Arc<FallbackRelayTransport>,
        local_machine_id: String,
        peer_machines: Vec<String>,
        shutdown: CancellationToken,
    ) -> Arc<Self> {
        Self::new_with_board_storage_roots(
            transport,
            local_machine_id,
            peer_machines,
            Vec::new(),
            shutdown,
        )
    }

    pub fn new_with_board_storage_roots(
        transport: Arc<FallbackRelayTransport>,
        local_machine_id: String,
        peer_machines: Vec<String>,
        board_storage_roots: Vec<PathBuf>,
        shutdown: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            transport,
            local_machine_id,
            peer_machines,
            board_storage_roots,
            pending_rpc: Arc::new(Mutex::new(HashMap::new())),
            last_board_push_at: Arc::new(Mutex::new(HashMap::new())),
            shutdown,
        })
    }

    pub fn diagnostics(&self) -> Value {
        self.transport.diagnostics()
    }

    pub async fn close(&self) {
        let _ = self.transport.close().await;
    }

    /// Spawn inbound event consumer, outbound processing-ACK pump, and board sync pump.
    pub fn spawn_workers(
        self: &Arc<Self>,
        engine: Arc<CoreEngine>,
    ) -> Vec<JoinHandle<()>> {
        let _ = self.transport.start_inbound();
        let mut handles = Vec::new();

        // 1) Inbound fan-in consumer (push subscription + periodic pull fallback)
        let bridge_in = Arc::clone(self);
        let engine_in = Arc::clone(&engine);
        handles.push(tokio::spawn(async move {
            let mut rx = bridge_in.transport.subscribe();
            loop {
                tokio::select! {
                    _ = bridge_in.shutdown.cancelled() => break,
                    ev = rx.recv() => {
                        if let Ok(event) = ev {
                            bridge_in.handle_inbound_with_ack(&engine_in, event).await;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {
                        for kind in [RelayPollKind::Frames, RelayPollKind::Bundles] {
                            if let Ok(events) = bridge_in.transport.poll(kind, &bridge_in.shutdown).await {
                                for event in events {
                                    bridge_in.handle_inbound_with_ack(&engine_in, event).await;
                                }
                            }
                        }
                    }
                }
            }
        }));

        // 2) Outbound `relay_outbox` processing_ack pump
        let bridge_out = Arc::clone(self);
        let engine_out = Arc::clone(&engine);
        handles.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = bridge_out.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {
                        bridge_out.drain_relay_outbox_once(&engine_out).await;
                    }
                }
            }
        }));

        // 3) Outbound cross-machine board sync, file sync & tombstone pump (3s tick)
        let bridge_brd = Arc::clone(self);
        let engine_brd = Arc::clone(&engine);
        handles.push(tokio::spawn(async move {
            // Recover any interrupted `sending` file sync / `dispatching` outbox rows from previous boot
            engine_brd
                .with_store(move |store| {
                    let _ = store.recover_interrupted_board_sync(
                        Utc::now().timestamp_millis(),
                        BOARD_FILE_SENDING_LEASE_MS,
                    );
                })
                .await;
            loop {
                tokio::select! {
                    _ = bridge_brd.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {
                        bridge_brd.drain_board_sync_once(&engine_brd).await;
                    }
                }
            }
        }));

        handles
    }

    async fn handle_inbound_with_ack(&self, engine: &Arc<CoreEngine>, mut event: RelayInboundEvent) {
        // 1) Resolve pending RPC replies directly (supports Node's `meta.in_reply_to_request_id`!),
        //    verifying BOTH sender machine and reply op before removing the waiter.
        if matches!(
            event.op.as_str(),
            "status_reply" | "list_reply" | "snapshot_reply" | "message_control_reply"
        ) {
            // P0-4: Control replies MUST arrive ONLY via trusted `cloud` or `lan` transport;
            // drop degraded/QQ fallback frames WITHOUT consuming any pending waiter!
            if event.op == "message_control_reply"
                && !crate::serve::engine::relay_control::is_trusted_control_transport(
                    &event.transport_mode,
                )
            {
                let _ = self.transport.acknowledge(&event).await;
                return;
            }
            if let Some(req_id) = event
                .frame
                .pointer("/meta/in_reply_to_request_id")
                .or_else(|| event.frame.pointer("/meta/request_id"))
                .or_else(|| event.frame.get("in_reply_to"))
                .and_then(Value::as_str)
            {
                let _ = resolve_pending_rpc_reply(
                    &self.pending_rpc,
                    req_id,
                    &event.from_machine,
                    &event.op,
                    &event.frame,
                );
            }
            let _ = self.transport.acknowledge(&event).await;
            return;
        }

        // 2) Copy inbound temp attachments into M5-owned persistent directory BEFORE ack!
        let mut materialized_dir: Option<PathBuf> = None;
        if !event.attachments.is_empty() {
            match materialize_inbound_attachments(&engine.state_dir, &event.relay_id, &event.attachments) {
                Ok((persisted, dir_path)) => {
                    event.attachments = persisted;
                    materialized_dir = Some(dir_path);
                }
                Err(_) => {
                    // Leave unacknowledged so M4 can retry safely!
                    return;
                }
            }
        }

        // 3) Persist into CoreStore / answer inbound queries / sync boards / emit webhooks
        let op_is_board = event.op == "board_delta" || event.op == "board_state_sync";
        let persisted = ingest_relay_inbound_event(engine, event.clone()).await;

        // 4) Acknowledge ONLY AFTER durable persistence succeeded
        if persisted {
            let _ = self.transport.acknowledge(&event).await;
            // Board attachments have already been verified & staged into `<state_dir>/boards/.../files/`;
            // clean up the transient relay-inbound copy so we do not duplicate 15 MiB files on disk.
            if op_is_board {
                if let Some(dir) = materialized_dir {
                    if let Ok(meta) = fs::symlink_metadata(&dir) {
                        if !is_symlink_or_reparse(&meta) && meta.file_type().is_dir() {
                            let _ = fs::remove_dir_all(&dir);
                        }
                    }
                }
            }
        }
    }

    async fn drain_relay_outbox_once(&self, engine: &CoreEngine) {
        let now_ms = Utc::now().timestamp_millis();
        let ready = engine
            .with_store(move |store| store.ready_relay_acks(now_ms, 16).unwrap_or_default())
            .await;
        for item in ready {
            let Some(event_id) = item.get("event_id").and_then(Value::as_str) else {
                continue;
            };
            let eid_claim = event_id.to_string();
            let claimed = engine
                .with_store(move |store| store.claim_relay_ack(&eid_claim, now_ms).ok().flatten())
                .await;
            let Some(rec) = claimed else {
                continue;
            };
            let attempt = rec.get("attempt").and_then(Value::as_i64).unwrap_or(1);
            let target_machine = rec["from_machine"].as_str().unwrap_or("").to_string();
            let target_key = rec["target_key"].as_str().unwrap_or("");
            // CRITICAL: Node `core-relay-bridge.mjs:1135` requires `frame.source === recipient.endpoint`!
            let source_ep = endpoint_from_target_key(target_key, &self.local_machine_id);
            let mut meta = json!({
                "hop_count": 1,
                "origin_message_id": rec["origin_message_id"],
                "origin_relay_id": rec["origin_relay_id"],
                "local_message_id": rec["local_message_id"],
                "ack_seq": rec["ack_seq"],
                "processing": rec["processing"],
                "observed_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            });
            if let Some(note) = rec.get("note").and_then(Value::as_str) {
                meta["note"] = json!(note);
            }
            let req = RelaySendRequest {
                target_machine: target_machine.clone(),
                op: "processing_ack".to_string(),
                dedupe_key: format!("pack:{event_id}"),
                source: source_ep,
                recipients: vec![json!("core/system/dispatcher")],
                in_reply_to: rec["origin_relay_id"].as_str().map(str::to_string),
                body: String::new(),
                meta,
                attachments: Vec::new(),
            };
            let configured = self.transport.configured_route(&target_machine);
            let orig_route = rec
                .get("reply_relay_key")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && !s.starts_with(&format!("cloud-{target_machine}")))
                .map(|rk| RelayRouteIdentity {
                    machine_id: target_machine.clone(),
                    peer_id: configured
                        .as_ref()
                        .map(|c| c.peer_id.clone())
                        .unwrap_or_else(|| format!("M_{target_machine}")),
                    sender_account: configured
                        .as_ref()
                        .map(|c| c.sender_account.clone())
                        .unwrap_or_default(),
                    relay_key: rk.to_string(),
                    group_id: rec
                        .get("reply_group_id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| configured.as_ref().map(|c| c.group_id.clone()))
                        .unwrap_or_default(),
                    route_generation: rec
                        .get("reply_route_generation")
                        .and_then(Value::as_i64)
                        .unwrap_or(1)
                        .max(1),
                });
            let send_res = if let Some(ref route) = orig_route {
                if configured.as_ref() == Some(route) {
                    self.transport
                        .send_for_route(&req, route, false, &self.shutdown)
                        .await
                } else {
                    self.transport.send(&req, &self.shutdown).await
                }
            } else {
                self.transport.send(&req, &self.shutdown).await
            };
            let outcome = match send_res {
                Ok(_) => RelayAckOutcome::Accepted,
                Err(e) if matches!(
                    e.code.as_str(),
                    "relay_route_not_found"
                        | "relay_route_changed"
                        | "relay_route_drain_expired"
                        | "relay_dedupe_conflict"
                        | "relay_frame_too_large"
                        | "invalid_input"
                        | "unsupported_op"
                ) => RelayAckOutcome::PermanentRejection,
                Err(e) if e.known_unsent() => RelayAckOutcome::FailedBeforeSend,
                Err(_) => RelayAckOutcome::Unknown,
            };
            let eid_settle = event_id.to_string();
            let settle_ts = Utc::now().timestamp_millis();
            engine
                .with_store(move |store| {
                    let _ = store.settle_relay_ack(&eid_settle, attempt, outcome, settle_ts);
                })
                .await;
        }
    }

    async fn drain_board_sync_once(&self, engine: &CoreEngine) {
        run_board_sync_pass(engine, self, &self.peer_machines, &self.last_board_push_at).await;
    }

    async fn rpc_query(
        &self,
        target_machine: &str,
        op: &str,
        meta: Value,
        source_override: Option<String>,
    ) -> Result<Value, EngineError> {
        self.rpc_query_with_body(target_machine, op, meta, String::new(), source_override, None)
            .await
    }

    async fn rpc_query_with_body(
        &self,
        target_machine: &str,
        op: &str,
        meta: Value,
        body: String,
        source_override: Option<String>,
        dedupe_override: Option<String>,
    ) -> Result<Value, EngineError> {
        let Some(expected_reply_op) = expected_reply_op_for(op) else {
            return Err(EngineError::new("unsupported_op", "不支持的跨机查询操作"));
        };
        let req_id = format!("rpc-{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending_rpc.lock() {
            map.insert(
                req_id.clone(),
                PendingRpcWaiter {
                    expected_machine: target_machine.to_string(),
                    expected_reply_op,
                    tx,
                },
            );
        }
        let mut full_meta = meta;
        if let Some(obj) = full_meta.as_object_mut() {
            obj.insert("request_id".to_string(), json!(req_id));
        }
        let req = RelaySendRequest {
            target_machine: target_machine.to_string(),
            op: op.to_string(),
            dedupe_key: dedupe_override.unwrap_or_else(|| req_id.clone()),
            source: source_override.unwrap_or_else(|| format!("core/system/{}", self.local_machine_id)),
            recipients: vec![json!("core/system/dispatcher")],
            in_reply_to: None,
            body,
            meta: full_meta,
            attachments: Vec::new(),
        };
        if let Err(e) = self.transport.send(&req, &self.shutdown).await {
            if let Ok(mut map) = self.pending_rpc.lock() {
                map.remove(&req_id);
            }
            if e.code == "control_route_unavailable" {
                return Err(EngineError::new("control_route_unavailable", e.message));
            }
            if op == "message_control" && !e.known_unsent() {
                return Err(EngineError::new(
                    "control_outcome_unknown",
                    format!("跨机控制请求已发出但传输结果未知（切勿假定已生效或未生效）: {}", e.message),
                )
                .with_details(json!({ "outcome_unknown": true, "request_sent": true })));
            }
            return Err(EngineError::new("relay_provider_error", e.message));
        }
        match tokio::time::timeout(Duration::from_secs(12), rx).await {
            Ok(Ok(res)) => res,
            _ => {
                if let Ok(mut map) = self.pending_rpc.lock() {
                    map.remove(&req_id);
                }
                if op == "message_control" {
                    return Err(EngineError::new(
                        "control_outcome_unknown",
                        "跨机待发控制等待远端确认超时，当前结果未知（未假定成功，请稍后查询原消息或复用同一 control_id 重试）",
                    )
                    .with_details(json!({ "outcome_unknown": true, "request_sent": true })));
                }
                Err(EngineError::new("remote_timeout", "远端机器在等待窗口内未返回"))
            }
        }
    }
}

fn compute_file_retry_backoff_ms(retry_count: i64) -> i64 {
    let shift = retry_count.saturating_sub(1).clamp(0, 4) as u32;
    15_000i64.saturating_mul(1i64 << shift).min(300_000)
}

fn is_permanent_board_file_error(code: &str) -> bool {
    matches!(
        code.trim().to_ascii_lowercase().as_str(),
        "board_file_hash_conflict"
            | "board_file_too_large"
            | "board_quota_exceeded"
            | "invalid_input"
            | "invalid_attachment"
            | "source_file_missing"
            | "host_authority_mismatch"
            | "relay_bundle_too_large"
            | "relay_bundle_entry_too_large"
            | "relay_file_route_denied"
            | "relay_attachment_path_not_allowed"
            | "relay_attachment_modified"
            | "bundle_too_large"
            | "bundle_conflict"
            | "bundle_access_denied"
            | "bundle_hash_mismatch"
            | "bundle_size_mismatch"
            | "bundle_config_invalid"
    )
}

fn is_path_inside_roots(candidate: &Path, roots: &[PathBuf]) -> bool {
    let canon_cand = fs::canonicalize(candidate).ok();
    let cand_norm = candidate.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    for root in roots {
        if let (Some(ref cc), Ok(cr)) = (&canon_cand, fs::canonicalize(root)) {
            if cc.starts_with(&cr) {
                return true;
            }
        }
        let root_norm = root.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        let root_trim = root_norm.trim_end_matches('\\');
        if candidate.starts_with(root)
            || cand_norm == root_trim
            || cand_norm.starts_with(&format!("{root_trim}\\"))
        {
            return true;
        }
    }
    false
}

/// Filter & canonicalize attachment roots so both `CloudRelayTransport` and `FallbackRelayTransport`
/// receive identical, strictly verified non-symlink/non-reparse existing absolute directories (P0-C).
fn sanitize_existing_attachment_roots(raw: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for p in raw {
        if !p.is_absolute() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(p) else {
            continue;
        };
        if is_symlink_or_reparse(&meta) || !meta.file_type().is_dir() {
            continue;
        }
        let Ok(canon) = fs::canonicalize(p) else {
            continue;
        };
        if !out.contains(&canon) {
            out.push(canon);
        }
    }
    out
}

struct PreparedBoardFileSend {
    board_id: String,
    seq: i64,
    file_id: String,
    safe_name: String,
    bytes: i64,
    sha256: String,
    attachment_name: String,
    file_path: PathBuf,
    queue_status: BoardFileSyncStatus,
    queue_retry_count: i64,
}

fn resolve_outbox_attachment_path(
    state_dir: &Path,
    board_id: &str,
    local_post_id: &str,
    file_val: &Value,
) -> Option<PathBuf> {
    if let Some(outbox_dir) = board_outbox_dir(state_dir, local_post_id) {
        if let (Ok(dir_meta), Ok(canon_outbox)) = (
            fs::symlink_metadata(&outbox_dir),
            fs::canonicalize(&outbox_dir),
        ) {
            if !is_symlink_or_reparse(&dir_meta) && dir_meta.file_type().is_dir() {
                for key in ["outbox_path", "local_path"] {
                    if let Some(raw) = file_val.get(key).and_then(Value::as_str) {
                        let cand = PathBuf::from(raw);
                        if let (Ok(meta), Ok(canon_cand)) =
                            (fs::symlink_metadata(&cand), fs::canonicalize(&cand))
                        {
                            if !is_symlink_or_reparse(&meta)
                                && meta.file_type().is_file()
                                && canon_cand.starts_with(&canon_outbox)
                                && canon_cand != canon_outbox
                            {
                                return Some(canon_cand);
                            }
                        }
                    }
                }
                if let (Some(fid), Some(sname)) = (
                    file_val
                        .get("file_id")
                        .and_then(Value::as_str)
                        .filter(|s| is_safe_board_file_id(s)),
                    file_val.get("safe_name").and_then(Value::as_str),
                ) {
                    let stored = format!("{fid}_{}", sanitize_board_file_name(sname));
                    let cand = outbox_dir.join(stored);
                    if let (Ok(meta), Ok(canon_cand)) =
                        (fs::symlink_metadata(&cand), fs::canonicalize(&cand))
                    {
                        if !is_symlink_or_reparse(&meta)
                            && meta.file_type().is_file()
                            && canon_cand.starts_with(&canon_outbox)
                            && canon_cand != canon_outbox
                        {
                            return Some(canon_cand);
                        }
                    }
                }
            }
        }
    }
    if let Ok(bf) = serde_json::from_value::<BoardPostFile>(file_val.clone()) {
        return resolve_board_file_disk_path(state_dir, board_id, &bf, false);
    }
    None
}

fn pack_board_files_within_budget(
    items: Vec<PreparedBoardFileSend>,
) -> (Vec<PreparedBoardFileSend>, Vec<PreparedBoardFileSend>) {
    let mut packed = Vec::new();
    let mut remaining = Vec::new();
    let mut total_bytes = 0u64;
    for item in items {
        let sz = item.bytes.max(0) as u64;
        if packed.len() < BOARD_FILE_BUNDLE_MAX_COUNT
            && (packed.is_empty() || total_bytes.saturating_add(sz) <= BOARD_FILE_BUNDLE_MAX_BYTES)
        {
            total_bytes = total_bytes.saturating_add(sz);
            packed.push(item);
        } else {
            remaining.push(item);
        }
    }
    (packed, remaining)
}

async fn mark_board_files_sending(
    engine: &CoreEngine,
    files: &[PreparedBoardFileSend],
    peer_mid: &str,
) {
    let items: Vec<(String, String, BoardFileSyncStatus)> = files
        .iter()
        .map(|f| (f.board_id.clone(), f.file_id.clone(), f.queue_status))
        .collect();
    let peer = peer_mid.to_string();
    let lease_now_ms = Utc::now().timestamp_millis();
    let ts = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    engine
        .with_store(move |store| {
            for (board_id, file_id, queue_status) in items {
                let _ = store.patch_board_file_sync_status(
                    &board_id,
                    &file_id,
                    &peer,
                    BoardFileSyncPatch {
                        expected_status: queue_status,
                        status: BoardFileSyncStatus::Sending,
                        retry_count: None,
                        next_retry_at: Some(lease_now_ms + BOARD_FILE_SENDING_LEASE_MS),
                        last_error: None,
                        now_iso: &ts,
                    },
                );
            }
        })
        .await;
}

async fn mark_board_files_backoff_after_send_error(
    engine: &CoreEngine,
    files: &[PreparedBoardFileSend],
    peer_mid: &str,
    err_code: &str,
) {
    let items: Vec<(String, String, i64)> = files
        .iter()
        .map(|f| (f.board_id.clone(), f.file_id.clone(), f.queue_retry_count))
        .collect();
    let peer = peer_mid.to_string();
    let code = err_code.to_string();
    let failed_now_ms = Utc::now().timestamp_millis();
    let ts = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    engine
        .with_store(move |store| {
            for (board_id, file_id, queue_retry_count) in items {
                let next_retry = queue_retry_count.saturating_add(1);
                let permanent =
                    is_permanent_board_file_error(&code) || next_retry > BOARD_FILE_MAX_RETRIES;
                let (target_status, next_at) = if permanent {
                    (BoardFileSyncStatus::Failed, 0)
                } else {
                    (
                        BoardFileSyncStatus::Pending,
                        failed_now_ms + compute_file_retry_backoff_ms(next_retry),
                    )
                };
                let _ = store.patch_board_file_sync_status(
                    &board_id,
                    &file_id,
                    &peer,
                    BoardFileSyncPatch {
                        expected_status: BoardFileSyncStatus::Sending,
                        status: target_status,
                        retry_count: Some(next_retry),
                        next_retry_at: Some(next_at),
                        last_error: Some(Some(&code)),
                        now_iso: &ts,
                    },
                );
            }
        })
        .await;
}

/// Shared board sync pass used by both production `M4RelayBridge` and cross-machine E2E tests:
/// 1) Client remote outbox (`client_post_submit`, WITH real staged attachments)
/// 2) Host deleted tombstones (`host_deleted_tombstone`)
/// 3) Host active board delta push (`host_push_batch`, attaching due files with instant text-only degrade on bundle error)
/// 4) Standalone `board_file_sync_queue` drain (`host_push_batch` + `file_sync_only: true`)
pub async fn run_board_sync_pass(
    engine: &CoreEngine,
    bridge: &dyn RelayBridge,
    peer_machines: &[String],
    last_board_push_at: &Mutex<BoardPushCooldownMap>,
) {
    let now_ms = Utc::now().timestamp_millis();
    let now_iso = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let local_machine_id = &engine.local_machine_id;

    let mut peer_list = peer_machines.to_vec();
    if let Some(ref bcfg) = engine.boards_config {
        for peer in &bcfg.peer_machine_ids {
            if !peer_list.contains(peer) {
                peer_list.push(peer.clone());
            }
        }
    }

    // 1) Drain board_remote_outbox items per remote host machine (including client-submitted attachments!)
    let peers_outbox = peer_list.clone();
    let local_mid_outbox = local_machine_id.clone();
    let due_outbox = engine
        .with_store(move |store| {
            let mut out = Vec::new();
            for peer_mid in &peers_outbox {
                if peer_mid == &local_mid_outbox {
                    continue;
                }
                if let Ok(mut items) = store.list_due_board_remote_outbox(peer_mid, now_ms, 8) {
                    out.append(&mut items);
                }
            }
            out
        })
        .await;
    for item in due_outbox {
        if item.host_machine_id == *local_machine_id {
            continue;
        }
        let lp_id = item.local_post_id.clone();
        let hm_id = item.host_machine_id.clone();
        let now_iso_claim = now_iso.clone();
        let claimed = engine
            .with_store(move |store| {
                store
                    .claim_board_remote_outbox(&lp_id, &hm_id, now_ms, &now_iso_claim)
                    .ok()
                    .flatten()
            })
            .await;
        let Some(rec) = claimed else {
            continue;
        };

        let mut parsed_payload = serde_json::from_str::<Value>(&rec.payload_json).ok();
        // Align with Node `board-sync.mjs:1886-1895, 2171-2185`:
        // Verify local actor matches `local_machine_id` and `rec.author_key` BEFORE claiming `source_identity_verified: true`!
        let verified_actor_source = parsed_payload
            .as_ref()
            .and_then(|v| v.get("actor").or_else(|| v.get("author")))
            .and_then(|v| serde_json::from_value::<BoardIdentity>(v.clone()).ok())
            .filter(|a| {
                a.machine_id == *local_machine_id
                    && !a.host.is_empty()
                    && !a.conversation_id.is_empty()
                    && a.key().ok().as_deref() == Some(rec.author_key.as_str())
            })
            .map(|a| {
                let surf = if a.surface.is_empty() {
                    default_surface_for_host(&a.host).to_string()
                } else {
                    a.surface
                };
                format!("{}/{}/{}", a.host, surf, a.conversation_id)
            });
        let Some(actor_source) = verified_actor_source else {
            let lp_id = rec.local_post_id.clone();
            let exp_upd = rec.updated_at.clone();
            let retry_next = rec.retry_count + 1;
            let ts_now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            engine
                .with_store(move |store| {
                    let _ = store.patch_board_outbox_status(
                        &lp_id,
                        BoardOutboxPatch {
                            expected_status: BoardOutboxStatus::Dispatching,
                            expected_updated_at: &exp_upd,
                            status: BoardOutboxStatus::DeadLetter,
                            retry_count: Some(retry_next),
                            next_retry_at: Some(0),
                            last_error_code: Some(Some("invalid_source_identity")),
                            now_iso: &ts_now,
                        },
                    );
                })
                .await;
            cleanup_board_outbox_dir(&engine.state_dir, &rec.local_post_id);
            continue;
        };

        // Prepare real attachments for `client_post_submit` and strip host-local absolute paths from wire JSON
        let mut outbox_attachments: Vec<RelayAttachmentRef> = Vec::new();
        let mut outbox_att_error: Option<&'static str> = None;
        if let Some(ref mut payload_val) = parsed_payload {
            if let Some(obj) = payload_val.as_object_mut() {
                if !obj.contains_key("created_at") {
                    obj.insert("created_at".to_string(), json!(rec.created_at));
                }
            }
            if let Some(files_arr) = payload_val.get_mut("files").and_then(Value::as_array_mut) {
                if files_arr.len() > BOARD_FILE_BUNDLE_MAX_COUNT {
                    outbox_att_error = Some("relay_bundle_too_large");
                } else {
                    let mut total_bytes = 0u64;
                    for f in files_arr.iter_mut() {
                        let Some(fid) = f
                            .get("file_id")
                            .and_then(Value::as_str)
                            .filter(|s| is_safe_board_file_id(s))
                            .map(str::to_string)
                        else {
                            outbox_att_error = Some("invalid_input");
                            break;
                        };
                        let Some(disk_path) = resolve_outbox_attachment_path(
                            &engine.state_dir,
                            &rec.board_id,
                            &rec.local_post_id,
                            f,
                        ) else {
                            outbox_att_error = Some("source_file_missing");
                            break;
                        };
                        let Ok(meta) = fs::symlink_metadata(&disk_path) else {
                            outbox_att_error = Some("source_file_missing");
                            break;
                        };
                        if is_symlink_or_reparse(&meta) || !meta.file_type().is_file() {
                            outbox_att_error = Some("invalid_input");
                            break;
                        }
                        let sz = meta.len();
                        if sz as usize > MAX_BOARD_FILE_BYTES
                            || total_bytes.saturating_add(sz) > BOARD_FILE_BUNDLE_MAX_BYTES
                        {
                            outbox_att_error = Some("relay_bundle_too_large");
                            break;
                        }
                        total_bytes = total_bytes.saturating_add(sz);
                        outbox_attachments.push(RelayAttachmentRef {
                            file_path: disk_path,
                            original_name: make_board_attachment_name(&rec.board_id, &fid),
                        });
                        if let Some(obj) = f.as_object_mut() {
                            obj.remove("local_path");
                            obj.remove("outbox_path");
                        }
                    }
                }
            }
        }
        if let Some(err_code) = outbox_att_error {
            let lp_id = rec.local_post_id.clone();
            let exp_upd = rec.updated_at.clone();
            let retry_next = rec.retry_count + 1;
            let ts_now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            engine
                .with_store(move |store| {
                    let _ = store.patch_board_outbox_status(
                        &lp_id,
                        BoardOutboxPatch {
                            expected_status: BoardOutboxStatus::Dispatching,
                            expected_updated_at: &exp_upd,
                            status: BoardOutboxStatus::DeadLetter,
                            retry_count: Some(retry_next),
                            next_retry_at: Some(0),
                            last_error_code: Some(Some(err_code)),
                            now_iso: &ts_now,
                        },
                    );
                })
                .await;
            cleanup_board_outbox_dir(&engine.state_dir, &rec.local_post_id);
            continue;
        }

        let wire_body = parsed_payload
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok())
            .unwrap_or_else(|| rec.payload_json.clone());
        let retry_bucket = now_ms / 15_000;
        let req = RelaySendRequest {
            target_machine: rec.host_machine_id.clone(),
            op: "board_delta".to_string(),
            dedupe_key: format!("brd-out:{}:r{}:{}", rec.local_post_id, rec.retry_count, retry_bucket),
            source: actor_source,
            recipients: vec![json!("core/system/dispatcher")],
            in_reply_to: None,
            body: wire_body,
            meta: json!({
                "kind": "client_post_submit",
                "board_id": rec.board_id,
                "op_kind": rec.op_kind,
                "local_post_id": rec.local_post_id,
                "source_identity_verified": true,
            }),
            attachments: outbox_attachments,
        };
        let send_outcome = bridge.send_frame(req).await;
        let finished_ms = Utc::now().timestamp_millis();
        let (new_status, next_retry, err_code_opt, dead_cleanup) = match send_outcome {
            Ok(_) => (BoardOutboxStatus::Unknown, Some(finished_ms + 30_000), None, false),
            Err(e) if e.known_unsent && is_permanent_board_file_error(&e.code) => {
                (BoardOutboxStatus::DeadLetter, Some(0), Some(e.code), true)
            }
            Err(e) if e.known_unsent => (BoardOutboxStatus::Pending, Some(finished_ms + 15_000), Some(e.code), false),
            Err(e) => (BoardOutboxStatus::Unknown, Some(finished_ms + 30_000), Some(e.code), false),
        };
        {
            let lp_id = rec.local_post_id.clone();
            let exp_upd = rec.updated_at.clone();
            let retry_next = rec.retry_count + 1;
            let ts_now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            engine
                .with_store(move |store| {
                    let _ = store.patch_board_outbox_status(
                        &lp_id,
                        BoardOutboxPatch {
                            expected_status: BoardOutboxStatus::Dispatching,
                            expected_updated_at: &exp_upd,
                            status: new_status,
                            retry_count: Some(retry_next),
                            next_retry_at: next_retry,
                            last_error_code: err_code_opt.as_deref().map(Some),
                            now_iso: &ts_now,
                        },
                    );
                })
                .await;
        }
        if dead_cleanup {
            cleanup_board_outbox_dir(&engine.state_dir, &rec.local_post_id);
        }
    }

    // 2) Drain board_tombstone_sync items per peer machine
    let peers_tomb = peer_list.clone();
    let local_mid_tomb = local_machine_id.clone();
    let due_tombs = engine
        .with_store(move |store| {
            let mut out = Vec::new();
            for peer_mid in &peers_tomb {
                if peer_mid == &local_mid_tomb {
                    continue;
                }
                if let Ok(mut items) = store.list_pending_board_tombstone_syncs(peer_mid, now_ms, 8)
                {
                    out.append(&mut items);
                }
            }
            out
        })
        .await;
    for tomb in due_tombs {
        if tomb.peer_machine_id == *local_machine_id {
            continue;
        }
        let payload_val = json!({
            "kind": "host_deleted_tombstone",
            "tombstones": [{
                "board_id": tomb.board_id,
                "host_machine_id": tomb.host_machine_id,
                "final_state_version": tomb.final_state_version,
                "deleted_by_key": tomb.deleted_by_key,
                "deleted_at": tomb.deleted_at,
            }]
        });
        let body = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
        let req = RelaySendRequest {
            target_machine: tomb.peer_machine_id.clone(),
            op: "board_state_sync".to_string(),
            dedupe_key: format!(
                "btomb:{}:{}:{}:{}",
                tomb.board_id,
                tomb.peer_machine_id,
                tomb.final_state_version,
                now_ms / 30_000
            ),
            source: format!("core/system/{local_machine_id}"),
            recipients: vec![json!("core/system/dispatcher")],
            in_reply_to: None,
            body,
            meta: json!({
                "kind": "host_deleted_tombstone",
                "board_id": tomb.board_id,
            }),
            attachments: Vec::new(),
        };
        let _ = bridge.send_frame(req).await;
        let bid_t = tomb.board_id.clone();
        let peer_t = tomb.peer_machine_id.clone();
        engine
            .with_store(move |store| {
                let _ = store.backoff_board_tombstone_sync(&bid_t, &peer_t, now_ms + 30_000);
            })
            .await;
    }

    // 3) Host-side active board delta & dissolved push to peers (attaching due files within budget;
    //    on bundle error, degrade immediately to text-only so posts never stall behind file failures!)
    struct HostPushPlan {
        peer_mid: String,
        board_id: String,
        max_seq: i64,
        state_version: i64,
        meta_version: i64,
        base_payload: Value,
        attached_files: Vec<PreparedBoardFileSend>,
    }

    let mut sent_file_keys: HashSet<(String, String, String)> = HashSet::new();
    let cooldown_snapshot: BoardPushCooldownMap = last_board_push_at
        .lock()
        .map(|m| m.clone())
        .unwrap_or_default();
    let peers_push = peer_list.clone();
    let local_mid_push = local_machine_id.clone();
    let state_dir_push = engine.state_dir.clone();
    let now_iso_push = now_iso.clone();
    let host_pushes: Vec<HostPushPlan> = engine
        .with_store(move |store| {
        let local_machine_id = &local_mid_push;
        let peer_list = &peers_push;
        let state_dir = &state_dir_push;
        let now_iso = &now_iso_push;
        let mut out = Vec::new();
        // Pre-fetch due board file sync items once per peer and bucket by board_id (avoids O(boards*peers) queries & single-board starvation!)
        let mut due_by_peer_board: HashMap<String, HashMap<String, Vec<crate::serve::store::BoardFileSyncItem>>> =
            HashMap::new();
        for peer_mid in peer_list {
            if peer_mid == local_machine_id {
                continue;
            }
            let due_items = store
                .list_due_board_file_sync_items(peer_mid, now_ms, 128)
                .unwrap_or_default();
            let by_board = due_by_peer_board.entry(peer_mid.clone()).or_default();
            for item in due_items {
                by_board.entry(item.board_id.clone()).or_default().push(item);
            }
        }
        let all_boards = store
            .list_host_boards(local_machine_id, 64)
            .unwrap_or_default();
        'boards_loop: for board in all_boards {
            if board.host_machine_id != *local_machine_id {
                continue;
            }
            let archived = board.status == BoardStatus::Archived;
            let members = store.list_board_members(&board.board_id, true).unwrap_or_default();
            for peer_mid in peer_list {
                if peer_mid == local_machine_id {
                    continue;
                }
                let has_peer_member = members.iter().any(|m| m.identity.machine_id == *peer_mid);
                if !has_peer_member {
                    continue;
                }
                let sync_state = store
                    .get_board_sync_state(&board.board_id, peer_mid)
                    .ok()
                    .flatten();
                let acked_seq = sync_state.as_ref().map(|s| s.last_acked_seq).unwrap_or(0);
                let acked_state = sync_state.as_ref().map(|s| s.last_acked_state_version).unwrap_or(0);
                let acked_meta = sync_state.as_ref().map(|s| s.last_acked_meta_version).unwrap_or(0);
                let new_posts = store
                    .read_board_posts(&board.board_id, acked_seq, 20, None)
                    .unwrap_or_default();
                let need_state = board.state_version > acked_state || board.meta_version > acked_meta;
                if new_posts.is_empty() && !need_state {
                    continue;
                }
                let max_seq = new_posts.last().map(|p| p.seq).unwrap_or(acked_seq);

                // Respect 30s cooldown ONLY when re-sending the exact same (max_seq, state_ver, meta_ver)
                let key = (board.board_id.clone(), peer_mid.clone());
                let in_cooldown = cooldown_snapshot
                    .get(&key)
                    .copied()
                    .is_some_and(|(prev_seq, prev_st, prev_mv, t)| {
                        prev_seq == max_seq
                            && prev_st == board.state_version
                            && prev_mv == board.meta_version
                            && t.elapsed() < Duration::from_secs(30)
                    });
                if in_cooldown {
                    continue;
                }

                // Collect files for this board/peer that are due in `board_file_sync_queue`
                // OR belong to `new_posts` and target `peer_mid` (persistently enqueued for post-before-invite!).
                let mut candidates: Vec<PreparedBoardFileSend> = Vec::new();
                let mut seen_fids: HashSet<String> = HashSet::new();

                let due_for_board = due_by_peer_board
                    .get(peer_mid)
                    .and_then(|m| m.get(&board.board_id))
                    .cloned()
                    .unwrap_or_default();
                for qitem in due_for_board {
                    if !seen_fids.insert(qitem.file_id.clone()) {
                        continue;
                    }
                    let post_opt = store
                        .get_board_post(&qitem.board_id, qitem.seq)
                        .ok()
                        .flatten()
                        .or_else(|| store.get_board_post_by_file_id(&qitem.board_id, &qitem.file_id).ok().flatten());
                    let file_opt = post_opt
                        .as_ref()
                        .and_then(|p| p.files.iter().find(|f| f.file_id == qitem.file_id).cloned());
                    let Some(bf) = file_opt else {
                        let _ = store.patch_board_file_sync_status(
                            &qitem.board_id,
                            &qitem.file_id,
                            peer_mid,
                            BoardFileSyncPatch {
                                expected_status: qitem.status,
                                status: BoardFileSyncStatus::Failed,
                                retry_count: Some(qitem.retry_count + 1),
                                next_retry_at: Some(0),
                                last_error: Some(Some("source_file_missing")),
                                now_iso,
                            },
                        );
                        continue;
                    };
                    let Some(disk_path) =
                        resolve_board_file_disk_path(state_dir, &board.board_id, &bf, archived)
                    else {
                        let _ = store.patch_board_file_sync_status(
                            &qitem.board_id,
                            &qitem.file_id,
                            peer_mid,
                            BoardFileSyncPatch {
                                expected_status: qitem.status,
                                status: BoardFileSyncStatus::Failed,
                                retry_count: Some(qitem.retry_count + 1),
                                next_retry_at: Some(0),
                                last_error: Some(Some("source_file_missing")),
                                now_iso,
                            },
                        );
                        continue;
                    };
                    let Ok(disk_meta) = fs::symlink_metadata(&disk_path) else {
                        let _ = store.patch_board_file_sync_status(
                            &qitem.board_id,
                            &qitem.file_id,
                            peer_mid,
                            BoardFileSyncPatch {
                                expected_status: qitem.status,
                                status: BoardFileSyncStatus::Failed,
                                retry_count: Some(qitem.retry_count + 1),
                                next_retry_at: Some(0),
                                last_error: Some(Some("source_file_missing")),
                                now_iso,
                            },
                        );
                        continue;
                    };
                    let disk_bytes = disk_meta.len();
                    if disk_bytes as usize > MAX_BOARD_FILE_BYTES {
                        let _ = store.patch_board_file_sync_status(
                            &qitem.board_id,
                            &qitem.file_id,
                            peer_mid,
                            BoardFileSyncPatch {
                                expected_status: qitem.status,
                                status: BoardFileSyncStatus::Failed,
                                retry_count: Some(qitem.retry_count + 1),
                                next_retry_at: Some(0),
                                last_error: Some(Some("board_file_too_large")),
                                now_iso,
                            },
                        );
                        continue;
                    }
                    candidates.push(PreparedBoardFileSend {
                        board_id: board.board_id.clone(),
                        seq: post_opt.as_ref().map(|p| p.seq).unwrap_or(qitem.seq),
                        file_id: bf.file_id.clone(),
                        safe_name: bf.safe_name.clone(),
                        bytes: disk_bytes as i64,
                        sha256: bf.sha256.clone(),
                        attachment_name: make_board_attachment_name(&board.board_id, &bf.file_id),
                        file_path: disk_path,
                        queue_status: qitem.status,
                        queue_retry_count: qitem.retry_count,
                    });
                }

                for post in &new_posts {
                    for bf in &post.files {
                        if !is_machine_targeted_for_file(&bf.sync_machines, peer_mid) {
                            continue;
                        }
                        if !seen_fids.insert(bf.file_id.clone()) {
                            continue;
                        }
                        // Skip if already tracked in queue (e.g. Acked, Failed, or currently backed off)
                        if store
                            .get_board_file_sync_item(&board.board_id, &bf.file_id, peer_mid)
                            .ok()
                            .flatten()
                            .is_some()
                        {
                            continue;
                        }
                        if let Some(disk_path) =
                            resolve_board_file_disk_path(state_dir, &board.board_id, bf, archived)
                        {
                            let Ok(disk_meta) = fs::symlink_metadata(&disk_path) else {
                                continue;
                            };
                            let disk_bytes = disk_meta.len();
                            if disk_bytes as usize > MAX_BOARD_FILE_BYTES {
                                continue;
                            }
                            // Durably enqueue post-before-invite file so degrade/backoff/file_sync_only always tracks it!
                            if store
                                .enqueue_board_file_sync_item(
                                    &board.board_id,
                                    &bf.file_id,
                                    peer_mid,
                                    post.seq,
                                    &now_iso,
                                )
                                .is_ok()
                            {
                                candidates.push(PreparedBoardFileSend {
                                    board_id: board.board_id.clone(),
                                    seq: post.seq,
                                    file_id: bf.file_id.clone(),
                                    safe_name: bf.safe_name.clone(),
                                    bytes: disk_bytes as i64,
                                    sha256: bf.sha256.clone(),
                                    attachment_name: make_board_attachment_name(&board.board_id, &bf.file_id),
                                    file_path: disk_path,
                                    queue_status: BoardFileSyncStatus::Pending,
                                    queue_retry_count: 0,
                                });
                            }
                        }
                    }
                }

                let (attached_files, _overflow) = pack_board_files_within_budget(candidates);

                let board_summary = json!({
                    "board_id": board.board_id,
                    "host_machine_id": board.host_machine_id,
                    "title": board.title,
                    "status": board.status,
                    "state_version": board.state_version,
                    "meta_version": board.meta_version,
                    "archive_version": board.archive_version,
                    "archive_reason": board.archive_reason,
                    "settings": board.settings,
                    "creator_key": board.creator_key,
                    "created_at": board.created_at,
                    "last_active_at": board.last_active_at,
                    "archived_at": board.archived_at,
                    "dissolved_by_key": board.dissolved_by_key,
                    "members_included": true,
                    "members": members,
                    "posts": new_posts,
                });
                let base_payload = json!({
                    "kind": "host_push_batch",
                    "boards": [board_summary],
                });

                out.push(HostPushPlan {
                    peer_mid: peer_mid.clone(),
                    board_id: board.board_id.clone(),
                    max_seq,
                    state_version: board.state_version,
                    meta_version: board.meta_version,
                    base_payload,
                    attached_files,
                });
                if out.len() >= 8 {
                    break 'boards_loop;
                }
            }
        }
        out
    })
    .await;

    for plan in host_pushes {
        let mut payload_val = plan.base_payload.clone();
        let mut attachments = Vec::with_capacity(plan.attached_files.len());
        let mut file_dedupe_tag = String::new();
        if !plan.attached_files.is_empty() {
            let mut seed = String::new();
            let manifest: Vec<Value> = plan
                .attached_files
                .iter()
                .map(|f| {
                    seed.push_str(&f.file_id);
                    seed.push(':');
                    seed.push_str(&f.queue_retry_count.to_string());
                    seed.push(';');
                    json!({
                        "board_id": f.board_id,
                        "seq": f.seq,
                        "file_id": f.file_id,
                        "safe_name": f.safe_name,
                        "bytes": f.bytes,
                        "sha256": f.sha256,
                        "attachment_name": f.attachment_name,
                    })
                })
                .collect();
            file_dedupe_tag = format!(":f{}", &sha256_hex(seed.as_bytes())[..12]);
            payload_val["file_manifest"] = Value::Array(manifest);
            for f in &plan.attached_files {
                attachments.push(RelayAttachmentRef {
                    file_path: f.file_path.clone(),
                    original_name: f.attachment_name.clone(),
                });
            }
            mark_board_files_sending(engine, &plan.attached_files, &plan.peer_mid).await;
        }

        let body = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
        let dedupe_base = format!(
            "bpush:{}:{}:{}:{}:{}:{}{}",
            plan.board_id,
            plan.peer_mid,
            plan.max_seq,
            plan.state_version,
            plan.meta_version,
            now_ms / 15_000,
            file_dedupe_tag
        );
        let req = RelaySendRequest {
            target_machine: plan.peer_mid.clone(),
            op: "board_delta".to_string(),
            dedupe_key: dedupe_base.clone(),
            source: format!("core/system/{local_machine_id}"),
            recipients: vec![json!("core/system/dispatcher")],
            in_reply_to: None,
            body,
            meta: json!({
                "kind": "host_push_batch",
                "board_id": plan.board_id,
            }),
            attachments,
        };

        match bridge.send_frame(req).await {
            Ok(_) => {
                for f in &plan.attached_files {
                    sent_file_keys.insert((f.board_id.clone(), f.file_id.clone(), plan.peer_mid.clone()));
                }
                if let Ok(mut m) = last_board_push_at.lock() {
                    m.insert(
                        (plan.board_id.clone(), plan.peer_mid.clone()),
                        (plan.max_seq, plan.state_version, plan.meta_version, std::time::Instant::now()),
                    );
                }
            }
            Err(err) => {
                if !plan.attached_files.is_empty() {
                    mark_board_files_backoff_after_send_error(
                        engine,
                        &plan.attached_files,
                        &plan.peer_mid,
                        &err.code,
                    )
                    .await;
                    // Decouple & degrade immediately to text-only so posts are never blocked by attachment transport failure!
                    let text_body = serde_json::to_string(&plan.base_payload).unwrap_or_else(|_| "{}".to_string());
                    let text_req = RelaySendRequest {
                        target_machine: plan.peer_mid.clone(),
                        op: "board_delta".to_string(),
                        dedupe_key: format!("{dedupe_base}:txt"),
                        source: format!("core/system/{local_machine_id}"),
                        recipients: vec![json!("core/system/dispatcher")],
                        in_reply_to: None,
                        body: text_body,
                        meta: json!({
                            "kind": "host_push_batch",
                            "board_id": plan.board_id,
                            "degraded_text_only": true,
                        }),
                        attachments: Vec::new(),
                    };
                    if bridge.send_frame(text_req).await.is_ok() {
                        if let Ok(mut m) = last_board_push_at.lock() {
                            m.insert(
                                (plan.board_id.clone(), plan.peer_mid.clone()),
                                (plan.max_seq, plan.state_version, plan.meta_version, std::time::Instant::now()),
                            );
                        }
                    }
                }
            }
        }
    }

    // 4) Drain remaining due `board_file_sync_queue` items via standalone `file_sync_only` frames
    for peer_mid in &peer_list {
        if peer_mid == local_machine_id {
            continue;
        }
        let peer_q = peer_mid.clone();
        let local_mid_q = local_machine_id.clone();
        let state_dir_q = engine.state_dir.clone();
        let now_iso_q = now_iso.clone();
        let sent_snapshot = sent_file_keys.clone();
        let prepared_files: Vec<PreparedBoardFileSend> = engine
            .with_store(move |store| {
            let peer_mid = &peer_q;
            let local_machine_id = &local_mid_q;
            let state_dir = &state_dir_q;
            let now_iso = &now_iso_q;
            let due_items = store
                .list_due_board_file_sync_items(peer_mid, now_ms, 32)
                .unwrap_or_default();
            let mut out = Vec::new();
            for qitem in due_items {
                if sent_snapshot.contains(&(qitem.board_id.clone(), qitem.file_id.clone(), peer_mid.clone())) {
                    continue;
                }
                let board_opt = store.get_board(&qitem.board_id).ok().flatten();
                let Some(board) = board_opt else {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::Failed,
                            retry_count: Some(qitem.retry_count + 1),
                            next_retry_at: Some(0),
                            last_error: Some(Some("board_not_found")),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                };
                if board.host_machine_id != *local_machine_id {
                    continue;
                }
                // Check peer still has at least one active member on this board (avoids retrying for unsubscribed peers!)
                let peer_still_member = store
                    .list_board_members(&qitem.board_id, true)
                    .unwrap_or_default()
                    .iter()
                    .any(|m| m.identity.machine_id == *peer_mid);
                if !peer_still_member {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::NotApplicable,
                            retry_count: None,
                            next_retry_at: Some(0),
                            last_error: Some(None),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                }
                let archived = board.status == BoardStatus::Archived;
                let post_opt = store
                    .get_board_post(&qitem.board_id, qitem.seq)
                    .ok()
                    .flatten()
                    .or_else(|| store.get_board_post_by_file_id(&qitem.board_id, &qitem.file_id).ok().flatten());
                let file_opt = post_opt
                    .as_ref()
                    .and_then(|p| p.files.iter().find(|f| f.file_id == qitem.file_id).cloned());
                let Some(bf) = file_opt else {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::Failed,
                            retry_count: Some(qitem.retry_count + 1),
                            next_retry_at: Some(0),
                            last_error: Some(Some("source_file_missing")),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                };
                let Some(disk_path) =
                    resolve_board_file_disk_path(state_dir, &qitem.board_id, &bf, archived)
                else {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::Failed,
                            retry_count: Some(qitem.retry_count + 1),
                            next_retry_at: Some(0),
                            last_error: Some(Some("source_file_missing")),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                };
                let Ok(disk_meta) = fs::symlink_metadata(&disk_path) else {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::Failed,
                            retry_count: Some(qitem.retry_count + 1),
                            next_retry_at: Some(0),
                            last_error: Some(Some("source_file_missing")),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                };
                let disk_bytes = disk_meta.len();
                if disk_bytes as usize > MAX_BOARD_FILE_BYTES {
                    let _ = store.patch_board_file_sync_status(
                        &qitem.board_id,
                        &qitem.file_id,
                        peer_mid,
                        BoardFileSyncPatch {
                            expected_status: qitem.status,
                            status: BoardFileSyncStatus::Failed,
                            retry_count: Some(qitem.retry_count + 1),
                            next_retry_at: Some(0),
                            last_error: Some(Some("board_file_too_large")),
                            now_iso: &now_iso,
                        },
                    );
                    continue;
                }
                out.push(PreparedBoardFileSend {
                    board_id: qitem.board_id,
                    seq: post_opt.as_ref().map(|p| p.seq).unwrap_or(qitem.seq),
                    file_id: bf.file_id,
                    safe_name: bf.safe_name,
                    bytes: disk_bytes as i64,
                    sha256: bf.sha256,
                    attachment_name: make_board_attachment_name(&board.board_id, &qitem.file_id),
                    file_path: disk_path,
                    queue_status: qitem.status,
                    queue_retry_count: qitem.retry_count,
                });
            }
            out
        })
        .await;

        let mut remaining = prepared_files;
        while !remaining.is_empty() {
            let (packed, rest) = pack_board_files_within_budget(remaining);
            remaining = rest;
            if packed.is_empty() {
                break;
            }
            let mut board_ids_seen: HashSet<String> = HashSet::new();
            let mut boards_arr: Vec<Value> = Vec::new();
            let mut manifest: Vec<Value> = Vec::with_capacity(packed.len());
            let mut attachments: Vec<RelayAttachmentRef> = Vec::with_capacity(packed.len());
            let mut dedupe_seed = String::new();
            for f in &packed {
                if board_ids_seen.insert(f.board_id.clone()) {
                    boards_arr.push(json!({
                        "board_id": f.board_id,
                        "host_machine_id": local_machine_id,
                        "members_included": false,
                        "posts": [],
                    }));
                }
                manifest.push(json!({
                    "board_id": f.board_id,
                    "seq": f.seq,
                    "file_id": f.file_id,
                    "safe_name": f.safe_name,
                    "bytes": f.bytes,
                    "sha256": f.sha256,
                    "attachment_name": f.attachment_name,
                }));
                attachments.push(RelayAttachmentRef {
                    file_path: f.file_path.clone(),
                    original_name: f.attachment_name.clone(),
                });
                dedupe_seed.push_str(&f.board_id);
                dedupe_seed.push(':');
                dedupe_seed.push_str(&f.file_id);
                dedupe_seed.push_str(":r");
                dedupe_seed.push_str(&f.queue_retry_count.to_string());
                dedupe_seed.push(';');
            }
            let first_board_id = packed[0].board_id.clone();
            let payload_val = json!({
                "kind": "host_push_batch",
                "file_sync_only": true,
                "boards": boards_arr,
                "file_manifest": manifest,
            });
            let body = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
            let dedupe_hash = &sha256_hex(
                format!("{peer_mid}:{dedupe_seed}:{}", now_ms / 15_000).as_bytes(),
            )[..24];
            let req = RelaySendRequest {
                target_machine: peer_mid.clone(),
                op: "board_delta".to_string(),
                dedupe_key: format!("bfile:{dedupe_hash}"),
                source: format!("core/system/{local_machine_id}"),
                recipients: vec![json!("core/system/dispatcher")],
                in_reply_to: None,
                body,
                meta: json!({
                    "kind": "host_push_batch",
                    "file_sync_only": true,
                    "board_id": first_board_id,
                }),
                attachments,
            };

            mark_board_files_sending(engine, &packed, peer_mid).await;
            if let Err(err) = bridge.send_frame(req).await {
                mark_board_files_backoff_after_send_error(
                    engine,
                    &packed,
                    peer_mid,
                    &err.code,
                )
                .await;
                // Avoid hammering the peer in a single tick when transport is busy/unavailable
                break;
            }
        }
    }
}

impl RelayBridge for M4RelayBridge {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        let transport = Arc::clone(&self.transport);
        let board_roots = self.board_storage_roots.clone();
        let cancel = self.shutdown.clone();
        Box::pin(async move {
            // Defense-in-depth (P0-1): board storage roots are whitelisted at transport layer ONLY for `board_delta`!
            if req.op != "board_delta" && !board_roots.is_empty() {
                for att in &req.attachments {
                    if is_path_inside_roots(&att.file_path, &board_roots) {
                        return Err(EngineError::new(
                            "relay_attachment_path_not_allowed",
                            "非交流板跨机请求禁止读取交流板内部存储目录文件",
                        )
                        .with_known_unsent(true));
                    }
                }
            }
            transport.send(&req, &cancel).await.map_err(|e| {
                let unsent = e.known_unsent();
                let mut err = EngineError::new(e.code, e.message).with_known_unsent(unsent);
                if let Some(cloud_code) = e.cloud_error_code {
                    err = err.with_reason_code(cloud_code.clone()).with_details(json!({
                        "cloud_error_code": cloud_code,
                        "fallback_error_code": e.fallback_error_code,
                        "cloud_fallback_exhausted": e.cloud_fallback_exhausted,
                        "via_cloud_fallback": e.via_cloud_fallback,
                    }));
                }
                err
            })
        })
    }

    fn query_remote_status(
        &self,
        target_machine: &str,
        target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        let transport = Arc::clone(&self.transport);
        let pending_rpc = Arc::clone(&self.pending_rpc);
        let local_machine = self.local_machine_id.clone();
        let shutdown = self.shutdown.clone();
        let tm = target_machine.to_string();
        let meta = if target.conversation_id.is_empty() {
            json!({
                "scope": "host",
                "target": {
                    "machine_id": target.machine_id,
                    "host": target.host,
                    "surface": target.surface,
                },
            })
        } else {
            json!({
                "scope": "conversation",
                "target": target,
            })
        };
        Box::pin(async move {
            let helper = M4RelayBridge {
                transport,
                local_machine_id: local_machine,
                peer_machines: Vec::new(),
                board_storage_roots: Vec::new(),
                pending_rpc,
                last_board_push_at: Arc::new(Mutex::new(HashMap::new())),
                shutdown,
            };
            helper.rpc_query(&tm, "status_query", meta, None).await
        })
    }

    fn query_remote_list(
        &self,
        target_machine: &str,
        host: &str,
        surface: &str,
        limit: usize,
        query: Option<&str>,
        cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        let transport = Arc::clone(&self.transport);
        let pending_rpc = Arc::clone(&self.pending_rpc);
        let local_machine = self.local_machine_id.clone();
        let shutdown = self.shutdown.clone();
        let tm = target_machine.to_string();
        let mut meta = json!({ "host": host, "surface": surface, "limit": limit, "query": query });
        if let Some(c) = cursor {
            meta["cursor"] = json!(c);
        }
        Box::pin(async move {
            let helper = M4RelayBridge {
                transport,
                local_machine_id: local_machine,
                peer_machines: Vec::new(),
                board_storage_roots: Vec::new(),
                pending_rpc,
                last_board_push_at: Arc::new(Mutex::new(HashMap::new())),
                shutdown,
            };
            helper.rpc_query(&tm, "list_query", meta, None).await
        })
    }

    fn query_remote_snapshot(
        &self,
        target_machine: &str,
        caller: &StoreIdentity,
        target: &StoreIdentity,
        last_rounds: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        let transport = Arc::clone(&self.transport);
        let pending_rpc = Arc::clone(&self.pending_rpc);
        let local_machine = self.local_machine_id.clone();
        let shutdown = self.shutdown.clone();
        let tm = target_machine.to_string();
        let caller_source = format!("{}/{}/{}", caller.host, caller.surface, caller.conversation_id);
        let meta = json!({
            "caller": caller,
            "target": target,
            "last_rounds": last_rounds,
        });
        Box::pin(async move {
            let helper = M4RelayBridge {
                transport,
                local_machine_id: local_machine,
                peer_machines: Vec::new(),
                board_storage_roots: Vec::new(),
                pending_rpc,
                last_board_push_at: Arc::new(Mutex::new(HashMap::new())),
                shutdown,
            };
            helper
                .rpc_query(&tm, "snapshot_query", meta, Some(caller_source))
                .await
        })
    }

    fn send_remote_message_control(
        &self,
        target_machine: &str,
        caller: &StoreIdentity,
        meta: Value,
        body_patch: Value,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        let transport = Arc::clone(&self.transport);
        let pending_rpc = Arc::clone(&self.pending_rpc);
        let local_machine = self.local_machine_id.clone();
        let shutdown = self.shutdown.clone();
        let tm = target_machine.to_string();
        let caller_source = format!("{}/{}/{}", caller.host, caller.surface, caller.conversation_id);
        let mut full_meta = meta;
        if let Some(obj) = full_meta.as_object_mut() {
            obj.entry("caller".to_string()).or_insert_with(|| json!(caller));
        }
        let body = serde_json::to_string(&body_patch).unwrap_or_else(|_| "{}".to_string());
        Box::pin(async move {
            let helper = M4RelayBridge {
                transport,
                local_machine_id: local_machine,
                peer_machines: Vec::new(),
                board_storage_roots: Vec::new(),
                pending_rpc,
                last_board_push_at: Arc::new(Mutex::new(HashMap::new())),
                shutdown,
            };
            helper
                .rpc_query_with_body(&tm, "message_control", full_meta, body, Some(caller_source), None)
                .await
        })
    }
}

fn sanitize_inbound_filename(raw: &str, idx: usize) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| {
            let u = c as u32;
            if u <= 0x1F || u == 0x7F || matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .take(180)
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    let upper = trimmed.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    let reserved = matches!(
        stem,
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    );
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || reserved {
        format!("attachment_{}.bin", idx + 1)
    } else {
        trimmed
    }
}

fn sanitize_inbound_logical_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\\' | '/'
                        | '\u{061c}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
        .take(256)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn materialize_inbound_attachments(
    state_dir: &Path,
    relay_id: &str,
    items: &[RelayInboundAttachment],
) -> Result<(Vec<RelayInboundAttachment>, PathBuf), String> {
    // Use SHA-256 derived directory token so `relay_id=".."` can NEVER traverse outside state_dir!
    let dir_token = format!("r_{}", &sha256_hex(relay_id.as_bytes())[..24]);
    let base_inbound_root = state_dir.join("relay-inbound-attachments");
    let dest_dir = base_inbound_root.join(dir_token);
    fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;
    let base_meta = fs::symlink_metadata(&base_inbound_root).map_err(|e| e.to_string())?;
    let dest_meta = fs::symlink_metadata(&dest_dir).map_err(|e| e.to_string())?;
    if is_symlink_or_reparse(&base_meta)
        || !base_meta.file_type().is_dir()
        || is_symlink_or_reparse(&dest_meta)
        || !dest_meta.file_type().is_dir()
    {
        return Err("inbound attachment destination directory cannot be a symlink or reparse point".to_string());
    }
    let mut persisted = Vec::with_capacity(items.len());
    let mut created_files = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let meta = fs::symlink_metadata(&item.local_path).map_err(|e| e.to_string())?;
        if is_symlink_or_reparse(&meta) || !meta.file_type().is_file() {
            for p in &created_files {
                let _ = fs::remove_file(p);
            }
            return Err("inbound attachment must be a regular non-symlink file".to_string());
        }
        if meta.len() > MAX_INBOUND_MATERIALIZE_BYTES {
            for p in &created_files {
                let _ = fs::remove_file(p);
            }
            return Err("inbound attachment size out of bounds".to_string());
        }
        let data = fs::read(&item.local_path).map_err(|e| e.to_string())?;
        let actual_sha = sha256_hex(&data);
        if !item.sha256.is_empty() && !actual_sha.eq_ignore_ascii_case(&item.sha256) {
            for p in &created_files {
                let _ = fs::remove_file(p);
            }
            return Err("inbound attachment sha256 mismatch".to_string());
        }
        let safe_name = sanitize_inbound_filename(&item.original_name, idx);
        let logical_name = sanitize_inbound_logical_name(&item.original_name, &safe_name);
        let final_path = dest_dir.join(format!("{:02}_{safe_name}", idx + 1));
        let tmp_path = dest_dir.join(format!(".tmp_{}_{:02}", Uuid::new_v4().simple(), idx + 1));
        if let Err(e) = fs::write(&tmp_path, &data) {
            let _ = fs::remove_file(&tmp_path);
            for p in &created_files {
                let _ = fs::remove_file(p);
            }
            return Err(e.to_string());
        }
        if let Err(e) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            for p in &created_files {
                let _ = fs::remove_file(p);
            }
            return Err(e.to_string());
        }
        created_files.push(final_path.clone());
        persisted.push(RelayInboundAttachment {
            original_name: logical_name,
            local_path: final_path,
            bytes: data.len() as u64,
            sha256: actual_sha,
        });
    }
    Ok((persisted, dest_dir))
}

/// Bootstrap full native Rust CloudRelay + LAN 19443 + OneBot fallback from `DeploymentConfig`.
pub async fn bootstrap_cloud_relay(
    engine: &Arc<CoreEngine>,
    deployment: &DeploymentConfig,
) -> Result<Option<(Arc<M4RelayBridge>, Vec<JoinHandle<()>>)>, String> {
    let Some(ref cr_cfg) = deployment.cloud_relay else {
        return Ok(None);
    };
    if !cr_cfg.enabled {
        return Ok(None);
    }
    let Some(ref cloud_cfg_path) = cr_cfg.cloud_config_path else {
        return Ok(None);
    };
    if engine.shutdown.is_cancelled() {
        return Ok(None);
    }

    let local_machine = engine.local_machine_id.clone();
    let local_peer_id = format!("M_{local_machine}");
    let cloud_cfg_path_owned = cloud_cfg_path.clone();
    let dep_owned = deployment.clone();
    let ring_path = cr_cfg
        .ring_store_path
        .clone()
        .unwrap_or_else(|| engine.state_dir.join("relay-ring.sqlite"));
    let staging_root = cr_cfg
        .staging_root
        .clone()
        .unwrap_or_else(|| engine.state_dir.join("relay-staging"));
    let local_machine_bg = local_machine.clone();
    let state_dir_bg = engine.state_dir.clone();

    // Perform all blocking disk I/O (config JSON, profile file, staging dir, board roots, SQLite ring open)
    // off the Tokio async worker threads and cancel promptly on graceful shutdown.
    let prep = tokio::select! {
        biased;
        _ = engine.shutdown.cancelled() => return Ok(None),
        res = tokio::task::spawn_blocking(move || -> Result<Option<_>, String> {
            let raw = fs::read_to_string(&cloud_cfg_path_owned)
                .map_err(|e| format!("read cloudConfigPath failed: {e}"))?;
            let cloud_json: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
                .map_err(|e| format!("parse cloudConfigPath failed: {e}"))?;
            let cluster_secret = cloud_json
                .get("cluster_secret")
                .and_then(Value::as_str)
                .ok_or_else(|| "cloudConfigPath missing cluster_secret".to_string())?
                .to_string();
            let (peers, profile_onebot, peer_policies) = load_peers_and_onebot(&local_machine_bg, &dep_owned);
            if peers.is_empty() {
                return Ok(None);
            }
            let ring = RelayRingStore::open(&ring_path)
                .map_err(|e| format!("open relay ring store failed: {e}"))?
                .into_shared();
            fs::create_dir_all(&staging_root)
                .map_err(|e| format!("create staging_root failed: {e}"))?;
            let mut board_storage_roots: Vec<PathBuf> = Vec::new();
            let mut sanitized_attachment_roots: Vec<PathBuf> = Vec::new();
            let mut attachments_denied = false;
            if let Some(ref b) = dep_owned.boards {
                let mut raw_roots = b.allowed_upload_roots.clone();
                let explicit_narrowing = !raw_roots.is_empty();
                if b.enabled {
                    for br in [state_dir_bg.join("boards"), state_dir_bg.join("boards-archive")] {
                        let _ = fs::create_dir_all(&br);
                        if let Ok(meta) = fs::symlink_metadata(&br) {
                            if !is_symlink_or_reparse(&meta) && meta.file_type().is_dir() {
                                if let Ok(canon) = fs::canonicalize(&br) {
                                    if !board_storage_roots.contains(&canon) {
                                        board_storage_roots.push(canon.clone());
                                    }
                                    if explicit_narrowing {
                                        raw_roots.push(canon);
                                    }
                                }
                            }
                        }
                    }
                }
                if explicit_narrowing {
                    sanitized_attachment_roots = sanitize_existing_attachment_roots(&raw_roots);
                    // Fail-closed WITHOUT tearing down the relay bridge: when an administrator
                    // explicitly configured non-empty narrowing roots and none currently exist,
                    // keep `allowed_attachment_roots` empty so transport startup succeeds (text
                    // traffic remains unaffected) while setting `attachments_denied = true` so
                    // any attachment send fails closed instead of widening to unrestricted mode.
                    if sanitized_attachment_roots.is_empty() {
                        attachments_denied = true;
                    }
                }
            }
            Ok(Some((
                cloud_json,
                cluster_secret,
                peers,
                profile_onebot,
                peer_policies,
                ring,
                staging_root,
                board_storage_roots,
                sanitized_attachment_roots,
                attachments_denied,
            )))
        }) => {
            res.map_err(|e| format!("relay bootstrap prep task failed: {e}"))??
        }
    };
    let Some((
        cloud_json,
        cluster_secret,
        peers,
        profile_onebot,
        peer_policies,
        ring,
        staging_root,
        board_storage_roots,
        sanitized_attachment_roots,
        attachments_denied,
    )) = prep
    else {
        return Ok(None);
    };
    if engine.shutdown.is_cancelled() {
        return Ok(None);
    }
    engine.set_relay_peer_policies(peer_policies);

    let mut auth = NodeAuthConfig::new(&cluster_secret, &local_peer_id, &local_machine);
    auth.subscribed_entities = vec![local_peer_id.clone()];
    if let Some(ms) = cr_cfg.connect_timeout_ms {
        auth.connect_timeout = Duration::from_millis(ms.clamp(500, 30_000));
    }

    let initial_manifest = cloud_json.get("manifest").cloned();
    let mut pool_cfg = CloudRelayPoolConfig::new(auth, initial_manifest);
    if let Some(overrides) = cloud_json.get("endpoint_overrides").and_then(Value::as_array) {
        pool_cfg.endpoint_overrides = overrides.clone();
    }
    pool_cfg.connect_timeout = Duration::from_millis(cr_cfg.connect_timeout_ms.unwrap_or(4_000));
    pool_cfg.startup_cancel = Some(engine.shutdown.clone());

    // Start LAN 19443 direct mesh (non-fatal if port unavailable; cancel-aware on shutdown)
    let lan_mesh = tokio::select! {
        biased;
        _ = engine.shutdown.cancelled() => return Ok(None),
        lan = start_optional_lan(&local_machine, &local_peer_id, &cluster_secret, &staging_root, &peers) => lan,
    };
    if engine.shutdown.is_cancelled() {
        if let Some(lan) = lan_mesh {
            let _ = tokio::time::timeout(Duration::from_secs(1), lan.close()).await;
        }
        return Ok(None);
    }
    let lan_for_cancel = lan_mesh.clone();

    let mut opts = CloudRelayTransportOptions::new(peers.clone(), staging_root);
    if let Some(max_att) = cr_cfg.max_attachment_bytes {
        opts.limits.max_file_bytes = max_att.clamp(1024, 1024 * 1024 * 1024);
    }
    if let Some(max_total) = cr_cfg.max_total_attachment_bytes {
        opts.limits.max_extracted_bytes = max_total.clamp(opts.limits.max_file_bytes, 1536 * 1024 * 1024);
        opts.limits.max_bundle_bytes = opts.limits.max_extracted_bytes.saturating_add(4 * 1024 * 1024);
    }
    if deployment.boards.is_some() {
        opts.allowed_attachment_roots = sanitized_attachment_roots.clone();
        opts.attachments_denied = attachments_denied;
    }

    // `pool_cfg.startup_cancel` drains & closes `CloudRelayPool` internally on shutdown
    // instead of dropping detached worker tasks via an outer `select!`.
    let cloud_transport = match CloudRelayTransport::start(pool_cfg, ring, opts, lan_mesh).await {
        Ok(t) => t,
        Err(e) => {
            if let Some(lan) = lan_for_cancel {
                let _ = tokio::time::timeout(Duration::from_secs(1), lan.close()).await;
            }
            if engine.shutdown.is_cancelled() && e.code == "ABORT_ERR" {
                return Ok(None);
            }
            return Err(format!("start CloudRelayTransport failed: {e}"));
        }
    };

    // If graceful shutdown raced right as CloudRelayTransport finished starting, close it
    // cleanly without attaching or spawning worker loops.
    if engine.shutdown.is_cancelled() {
        let _ = tokio::time::timeout(Duration::from_secs(1), cloud_transport.close()).await;
        return Ok(None);
    }

    // Optional native OneBot fallback (zero external napcat-runtime!)
    let fallback_backend: Option<Arc<dyn RelayBackend>> = if let Some(ob) = profile_onebot {
        Some(Arc::new(OneBotRelayBackend::new(
            local_machine.clone(),
            ob,
            peers.clone(),
        )) as Arc<dyn RelayBackend>)
    } else {
        engine.onebot_clients.values().next().map(|ob| {
            Arc::new(OneBotRelayBackend::new(
                local_machine.clone(),
                (**ob).clone(),
                peers.clone(),
            )) as Arc<dyn RelayBackend>
        })
    };

    let mut policy = FallbackPolicy::default();
    if let Some(ms) = cr_cfg.fallback_cooldown_ms {
        policy.cloud_cooldown = Duration::from_millis(ms.clamp(1_000, 60_000));
    }
    if let Some(ms) = cr_cfg.fallback_idle_poll_interval_ms {
        policy.idle_frames = Duration::from_millis(ms.clamp(5_000, 3_600_000));
    }
    if deployment.boards.is_some() {
        policy.allowed_attachment_roots = sanitized_attachment_roots;
        policy.attachments_denied = attachments_denied;
    }

    let fallback_transport = match FallbackRelayTransport::with_policy(
        Arc::clone(&cloud_transport) as Arc<dyn RelayBackend>,
        fallback_backend,
        policy,
    ) {
        Ok(ft) => Arc::new(ft),
        Err(e) => {
            let _ = tokio::time::timeout(Duration::from_secs(1), cloud_transport.close()).await;
            return Err(format!("build FallbackRelayTransport failed: {e}"));
        }
    };

    if engine.shutdown.is_cancelled() {
        let _ = tokio::time::timeout(Duration::from_secs(1), fallback_transport.close()).await;
        return Ok(None);
    }

    let peer_machines: Vec<String> = peers.iter().map(|p| p.machine_id.clone()).collect();
    let bridge = M4RelayBridge::new_with_board_storage_roots(
        fallback_transport,
        local_machine,
        peer_machines,
        board_storage_roots,
        engine.shutdown.clone(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);
    let handles = bridge.spawn_workers(Arc::clone(engine));
    Ok(Some((bridge, handles)))
}

async fn start_optional_lan(
    local_machine: &str,
    local_peer_id: &str,
    cluster_secret: &str,
    staging_root: &Path,
    peers: &[RelayPeerConfig],
) -> Option<Arc<LanDirectMesh>> {
    let mut lan_opts = LanDirectOptions::new(
        local_machine,
        local_peer_id,
        cluster_secret,
        staging_root.join("_lan-bundles"),
    );
    lan_opts.bind_addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 19443);
    lan_opts.allowed_peers = peers
        .iter()
        .map(|p| (p.machine_id.clone(), p.peer_id.clone()))
        .collect::<BTreeMap<_, _>>();
    LanDirectMesh::start(lan_opts).await.ok().map(Arc::new)
}

fn load_peers_and_onebot(
    local_machine: &str,
    deployment: &DeploymentConfig,
) -> (
    Vec<RelayPeerConfig>,
    Option<OneBotClient>,
    HashMap<String, RelayPeerInboundPolicy>,
) {
    let mut policies: HashMap<String, RelayPeerInboundPolicy> = HashMap::new();

    // 1) Prefer exact peer routes, inbound scopes & OneBot credentials from `deployment.textRelay.profileFile`
    if let Some(ref tr) = deployment.text_relay {
        if let Some(ref profile_path) = tr.profile_file {
            if let Ok(raw) = fs::read_to_string(profile_path) {
                if let Ok(val) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) {
                    let mut peers = Vec::new();
                    if let Some(arr) = val.get("peers").and_then(Value::as_array) {
                        for p in arr {
                            let Some(mid) = p.get("machine_id").and_then(Value::as_str) else {
                                continue;
                            };
                            if mid == local_machine {
                                continue;
                            }
                            let relay_key = p.get("relay_key").and_then(Value::as_str).unwrap_or("").to_string();
                            let group_id = p.get("group_id").and_then(Value::as_str).unwrap_or("").to_string();
                            let sender_account = p.get("sender_account").and_then(Value::as_str).unwrap_or("").to_string();
                            let route_generation = p.get("route_generation").and_then(Value::as_i64).unwrap_or(1).max(1);
                            let channel = p.get("channel").and_then(Value::as_str).unwrap_or("qq").to_string();

                            policies.insert(
                                mid.to_string(),
                                parse_peer_inbound_policy(p, local_machine, mid),
                            );

                            peers.push(RelayPeerConfig {
                                machine_id: mid.to_string(),
                                peer_id: format!("M_{mid}"),
                                sender_account: if sender_account.is_empty() {
                                    format!("M_{mid}")
                                } else {
                                    sender_account
                                },
                                relay_key: if relay_key.is_empty() {
                                    format!("cloud-{local_machine}-{mid}")
                                } else {
                                    relay_key
                                },
                                group_id,
                                route_generation,
                                channel,
                            });
                        }
                    }

                    // Resolve relative `onebot.token_file` relative to `profileFile` directory (fixes A/P0-6!)
                    let profile_dir = profile_path.parent().unwrap_or_else(|| Path::new("."));
                    let onebot = val.get("onebot").and_then(|ob| {
                        let base_url = ob.get("base_url").and_then(Value::as_str)?;
                        let token = ob
                            .get("token_file")
                            .and_then(Value::as_str)
                            .and_then(|tf| {
                                let tp = Path::new(tf);
                                let full = if tp.is_absolute() {
                                    tp.to_path_buf()
                                } else {
                                    profile_dir.join(tp)
                                };
                                match fs::read_to_string(&full) {
                                    Ok(s) => Some(s),
                                    Err(err) => {
                                        eprintln!(
                                            "{}",
                                            json!({
                                                "event": "relay_onebot_token_read_warn",
                                                "error": err.to_string()
                                            })
                                        );
                                        None
                                    }
                                }
                            })
                            .map(|s| s.trim().to_string())
                            .unwrap_or_default();
                        OneBotClient::new(base_url, &token, 10_000).ok()
                    });

                    if !peers.is_empty() {
                        return (peers, onebot, policies);
                    }
                }
            }
        }
    }

    // 2) Fallback: derive peers from boards.peerMachineIds
    let mut machines: Vec<String> = Vec::new();
    if let Some(ref b) = deployment.boards {
        for m in &b.peer_machine_ids {
            if m != local_machine && !machines.contains(m) {
                machines.push(m.clone());
            }
        }
    }
    let peers = machines
        .into_iter()
        .map(|m| {
            let mut pair = [local_machine.to_string(), m.clone()];
            pair.sort();
            RelayPeerConfig {
                machine_id: m.clone(),
                peer_id: format!("M_{m}"),
                sender_account: format!("M_{m}"),
                relay_key: format!("cloud-{}-{}", pair[0], pair[1]),
                group_id: format!("L_pair_{}_{}", pair[0], pair[1]),
                route_generation: 1,
                channel: "cloud-relay".to_string(),
            }
        })
        .collect();
    (peers, None, policies)
}

pub fn parse_peer_inbound_policy(
    p: &Value,
    local_machine: &str,
    peer_machine: &str,
) -> RelayPeerInboundPolicy {
    let parse_scopes_from = |arr: &[Value]| -> Vec<ScopeConfig> {
        arr.iter()
            .filter_map(|s| {
                let obj = s.as_object()?;
                let host = obj
                    .get("host")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())?
                    .to_string();
                let machine_id = obj
                    .get("machine_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .unwrap_or(local_machine)
                    .to_string();
                let surface = obj
                    .get("surface")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .unwrap_or("desktop")
                    .to_string();
                Some(ScopeConfig {
                    machine_id,
                    host,
                    surface,
                })
            })
            .collect()
    };
    let parse_scopes = |key: &str| -> Vec<ScopeConfig> {
        p.get(key)
            .and_then(Value::as_array)
            .map(|scopes| parse_scopes_from(scopes))
            .unwrap_or_default()
    };
    let parse_targets = |key: &str| -> Vec<String> {
        p.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        if let Some(s) = item.as_str() {
                            return Some(s.to_string());
                        }
                        let obj = item.as_object()?;
                        if let Some(bid) = obj.get("binding_id").and_then(Value::as_str) {
                            return Some(bid.to_string());
                        }
                        let host = obj.get("host").and_then(Value::as_str)?;
                        let cid = obj.get("conversation_id").and_then(Value::as_str)?;
                        let mid_val = obj
                            .get("machine_id")
                            .and_then(Value::as_str)
                            .unwrap_or(local_machine);
                        let surf = obj
                            .get("surface")
                            .and_then(Value::as_str)
                            .unwrap_or_else(|| default_surface_for_host(host));
                        crate::serve::store::identity_key(&StoreIdentity {
                            machine_id: mid_val.to_string(),
                            host: host.to_string(),
                            surface: surf.to_string(),
                            conversation_id: cid.to_string(),
                        })
                        .ok()
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let inbound_scopes = parse_scopes("inbound_scopes");
    let inbound_targets = parse_targets("inbound_targets");
    let status_targets = parse_targets("status_targets");
    let status_hosts = parse_scopes("status_hosts");

    // Explicit `directory_scopes` present with malformed/non-array type MUST fail closed
    // (`Some(Vec::new())`), NEVER degrade to `None` (which inherits `inbound_scopes`).
    let directory_scopes = match p.get("directory_scopes") {
        None => None,
        Some(Value::Array(arr)) => Some(parse_scopes_from(arr)),
        Some(_) => Some(Vec::new()),
    };

    // Explicit `snapshot_permissions` / `allowed_host_snapshots` present with malformed/non-array
    // type MUST fail closed (`Some(Vec::new())`), NEVER degrade to `None`. Likewise, an entry that
    // specifies `"caller"` with missing/invalid fields MUST be rejected instead of widening to
    // `caller: None` (any remote caller).
    let raw_snapshot = p
        .get("snapshot_permissions")
        .or_else(|| p.get("allowed_host_snapshots"));
    let snapshot_scopes = match raw_snapshot {
        None => None,
        Some(Value::Array(arr)) => Some(
            arr.iter()
                .filter_map(|s| {
                    let s_obj = s.as_object()?;
                    let target_obj = match s_obj.get("target") {
                        Some(t) => t.as_object()?,
                        None => s_obj,
                    };
                    let caller_cfg = match s_obj.get("caller") {
                        None | Some(Value::Null) => None,
                        Some(c) => {
                            let c_obj = c.as_object()?;
                            let chost = c_obj
                                .get("host")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|v| !v.is_empty())?
                                .to_string();
                            let ccid = c_obj
                                .get("conversation_id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|v| !v.is_empty())?
                                .to_string();
                            let csurf = c_obj
                                .get("surface")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|v| !v.is_empty())
                                .unwrap_or_else(|| default_surface_for_host(&chost))
                                .to_string();
                            let cmid = c_obj
                                .get("machine_id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|v| !v.is_empty())
                                .unwrap_or(peer_machine)
                                .to_string();
                            Some(crate::serve::config::IdentityConfig {
                                machine_id: cmid,
                                host: chost,
                                surface: csurf,
                                conversation_id: ccid,
                            })
                        }
                    };
                    let thost = target_obj
                        .get("host")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())?
                        .to_string();
                    let tmachine = target_obj
                        .get("machine_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .unwrap_or(local_machine)
                        .to_string();
                    let tsurface = target_obj
                        .get("surface")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .unwrap_or("desktop")
                        .to_string();
                    let tcid = match target_obj.get("conversation_id") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(s)) => {
                            let trimmed = s.trim();
                            if trimmed.is_empty() {
                                return None;
                            }
                            Some(trimmed.to_string())
                        }
                        Some(_) => return None,
                    };
                    Some(crate::serve::config::HostSnapshotScopeConfig {
                        machine_id: tmachine,
                        host: thost,
                        surface: tsurface,
                        conversation_id: tcid,
                        caller: caller_cfg,
                    })
                })
                .collect::<Vec<_>>(),
        ),
        Some(_) => Some(Vec::new()),
    };

    RelayPeerInboundPolicy {
        allow_status: !status_hosts.is_empty()
            || !status_targets.is_empty()
            || !inbound_scopes.is_empty()
            || !inbound_targets.is_empty(),
        allow_directory: match &directory_scopes {
            Some(ds) => !ds.is_empty(),
            None => !inbound_scopes.is_empty(),
        },
        inbound_scopes,
        inbound_targets,
        status_targets,
        status_hosts,
        directory_scopes,
        snapshot_scopes,
    }
}

#[allow(dead_code)]
fn _keep_unused_cfg(_c: &CloudRelayDeploymentConfig) {}
