use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Notify};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use super::crypto::{decrypt_relay_payload, sha256_hex};
use super::lan_direct::LAN_ANNOUNCE_OP;
use super::outbound_ledger::read_cloud_origin;
use super::pool::CloudRelayPoolEvent;
use super::range_sync::lock_ring;
use super::ring_store::{RelayEnvelopeRow, SharedRelayRingStore};
use super::transport::CloudRelayTransport;
use super::transport_projection::{project_message, project_state, verified_sender};
use super::transport_spool::{materialize_attachment, BundleReference, IncomingArchive};
use super::{RelayError, RelayInboundEvent, RelayPollKind, RelayResult};

const MAX_PENDING_MESSAGES: usize = 32;
const MAX_PENDING_STATES: usize = 32;
const MAX_PROJECTED_PAYLOAD: usize = 2 * 1024 * 1024;
const MAX_ATTACHMENT_TASKS: usize = 2;
const LAN_BUNDLE_RETENTION_MS: i64 = 2 * 60 * 60 * 1000;
const CLOUD_BUNDLE_RETENTION_MS: i64 = 48 * 60 * 60 * 1000;

struct PendingMessage {
    event: RelayInboundEvent,
    kind: RelayPollKind,
    reference: Option<BundleReference>,
    expires_at: i64,
    fetching: bool,
    retry_after: Instant,
    failures: u32,
    archive: Option<IncomingArchive>,
}

struct PendingState {
    event: RelayInboundEvent,
    update: Value,
}

type StateKey = (String, Option<String>);

struct QueueContents {
    scanned: i64,
    persisted: i64,
    messages: BTreeMap<i64, PendingMessage>,
    states: BTreeMap<StateKey, PendingState>,
    skipped_invalid: u64,
    expired_bundles: u64,
    scan_failures: u64,
    last_attachment_error: Option<Value>,
    last_project_error: Option<Value>,
}

pub(super) struct InboundQueue {
    cursor_key: String,
    ack_prefix: String,
    contents: Mutex<QueueContents>,
}

impl InboundQueue {
    pub(super) fn open(ring: &SharedRelayRingStore, machine: &str) -> RelayResult<Self> {
        let cursor_key = format!("core_transport_cursor_{machine}");
        let ack_prefix = format!(
            "rust_core_inbound_ack_v1:{}:",
            sha256_hex(machine.as_bytes())
        );
        let store = lock_ring(ring)?;
        let persisted = store
            .get_meta_json(&cursor_key)?
            .and_then(|value| value["seq"].as_i64())
            .filter(|sequence| *sequence >= 0)
            .unwrap_or(0);
        Ok(Self {
            cursor_key,
            ack_prefix,
            contents: Mutex::new(QueueContents {
                scanned: persisted,
                persisted,
                messages: BTreeMap::new(),
                states: BTreeMap::new(),
                skipped_invalid: 0,
                expired_bundles: 0,
                scan_failures: 0,
                last_attachment_error: None,
                last_project_error: None,
            }),
        })
    }

    pub(super) fn ready(&self, kind: RelayPollKind) -> Vec<RelayInboundEvent> {
        let Ok(queue) = self.contents.lock() else {
            return Vec::new();
        };
        let mut events = queue
            .messages
            .values()
            .filter(|pending| pending.kind == kind && pending.reference.is_none())
            .map(|pending| pending.event.clone())
            .collect::<Vec<_>>();
        if kind == RelayPollKind::Frames {
            events.extend(queue.states.values().map(|pending| pending.event.clone()));
        }
        events
    }

    pub(super) fn acknowledge(
        &self,
        event: &RelayInboundEvent,
        ring: &SharedRelayRingStore,
        local_peer: &str,
    ) -> RelayResult<Option<(String, String)>> {
        let mut queue = self.contents.lock().map_err(|_| queue_error())?;
        if event.seq == 0 {
            let key = state_key(event);
            if let Some(stored) = queue.states.get(&key) {
                if !same_event(&stored.event, event) {
                    return Err(ack_error());
                }
                lock_ring(ring)?.confirm_inbound_state(local_peer, &stored.update)?;
                queue.states.remove(&key);
            }
            return Ok(None);
        }
        let seq = i64::try_from(event.seq).map_err(|_| ack_error())?;
        if seq <= queue.persisted {
            return Ok(None);
        }
        let Some(stored) = queue.messages.get(&seq) else {
            return Ok(None);
        };
        if stored.reference.is_some() || !same_event(&stored.event, event) {
            return Err(ack_error());
        }
        lock_ring(ring)?.set_meta_json(&self.ack_key(seq), &json!(stored.event.relay_id))?;
        self.persist_prefix(&mut queue, ring, Some(seq))?;
        let release = queue
            .messages
            .remove(&seq)
            .and_then(|pending| pending.archive)
            .and_then(|archive| archive.release);
        Ok(release)
    }

    fn persist_prefix(
        &self,
        queue: &mut QueueContents,
        ring: &SharedRelayRingStore,
        excluding: Option<i64>,
    ) -> RelayResult<()> {
        let cursor = queue
            .messages
            .keys()
            .find(|seq| Some(**seq) != excluding)
            .map_or(queue.scanned, |first| first.saturating_sub(1));
        if cursor > queue.persisted {
            let mut store = lock_ring(ring)?;
            store.set_meta_json(&self.cursor_key, &json!({"seq":cursor}))?;
            queue.persisted = cursor;
            if store
                .delete_meta_key_range(&self.ack_key(1), &self.ack_key(cursor), 128)
                .is_err()
            {
                queue.scan_failures = queue.scan_failures.saturating_add(1);
            }
        }
        Ok(())
    }

    fn index(&self, relay: &CloudRelayTransport) -> RelayResult<Vec<(String, bool)>> {
        let mut skipped_logs: Vec<Value> = Vec::new();
        let announcements = {
            let mut queue = self.contents.lock().map_err(|_| queue_error())?;
            let limit = MAX_PENDING_MESSAGES.saturating_sub(queue.messages.len());
            let mut announcements = Vec::new();
            if limit > 0 {
                let rows = {
                    let store = lock_ring(relay.pool.ring_store())?;
                    store
                        .list_envelopes_after(queue.scanned, limit)?
                        .into_iter()
                        .map(|row| {
                            let confirmed = store
                                .get_meta_json(&self.ack_key(row.local_cursor_seq))?
                                .as_ref()
                                .is_some_and(|value| value == &row.envelope["msg_id"]);
                            Ok((row, confirmed))
                        })
                        .collect::<RelayResult<Vec<_>>>()?
                };
                for (row, confirmed) in rows {
                    let seq = row.local_cursor_seq;
                    queue.scanned = seq;
                    if confirmed {
                        continue;
                    }
                    match self.project(relay, row, &mut announcements) {
                        Ok(Some(pending)) => {
                            if pending.reference.is_none() {
                                let _ = relay.published.send(pending.event.clone());
                            }
                            queue.messages.insert(seq, pending);
                        }
                        Ok(None) => {}
                        Err(err) => {
                            queue.skipped_invalid = queue.skipped_invalid.saturating_add(1);
                            let count = queue.skipped_invalid;
                            let at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                            queue.last_project_error = Some(json!({
                                "seq": seq,
                                "code": err.code,
                                "at": at,
                                "skipped_invalid": count,
                            }));
                            if count <= 3 || count.is_power_of_two() {
                                skipped_logs.push(json!({
                                    "event": "relay_inbound_project_skipped",
                                    "seq": seq,
                                    "code": err.code,
                                    "skipped_invalid": count,
                                }));
                            }
                        }
                    }
                }
            }
            self.persist_prefix(&mut queue, relay.pool.ring_store(), None)?;
            announcements
        };
        for log_entry in skipped_logs {
            write_stderr_json_line(&log_entry);
        }
        Ok(announcements)
    }

    fn ack_key(&self, sequence: i64) -> String {
        format!("{}{sequence:019}", self.ack_prefix)
    }

    fn prune_confirmations(&self, ring: &SharedRelayRingStore) -> RelayResult<()> {
        let queue = self.contents.lock().map_err(|_| queue_error())?;
        if queue.persisted > 0 {
            lock_ring(ring)?.delete_meta_key_range(
                &self.ack_key(1),
                &self.ack_key(queue.persisted),
                128,
            )?;
        }
        Ok(())
    }

    fn project(
        &self,
        relay: &CloudRelayTransport,
        row: RelayEnvelopeRow,
        announcements: &mut Vec<(String, bool)>,
    ) -> RelayResult<Option<PendingMessage>> {
        let envelope = &row.envelope;
        let is_external_webhook = envelope["origin_kind"] == "external_event"
            && envelope["target_entity"] == relay.auth.peer_id;
        let peer_opt = verified_sender(&relay.options.peers, &relay.auth.peer_id, envelope);
        if peer_opt.is_none() && !is_external_webhook {
            return Ok(None);
        }
        let expires_at = envelope["created_at_ms"]
            .as_i64()
            .unwrap_or_default()
            .saturating_add(
                envelope["ttl_sec"]
                    .as_i64()
                    .unwrap_or(604_800)
                    .clamp(1, 604_800)
                    .saturating_mul(1_000),
            );
        if expires_at <= Utc::now().timestamp_millis() {
            return Ok(None);
        }
        let bytes =
            decrypt_relay_payload(&relay.auth.cluster_secret, envelope, MAX_PROJECTED_PAYLOAD)?;
        let payload: Value = serde_json::from_slice(&bytes)?;
        if is_external_webhook && peer_opt.is_none() {
            let mut event = super::transport_projection::project_external_webhook(
                &relay.auth.machine_id,
                envelope,
                &payload,
            )?;
            event.seq = u64::try_from(row.local_cursor_seq).map_err(|_| queue_error())?;
            return Ok(Some(PendingMessage {
                event,
                kind: RelayPollKind::Frames,
                reference: None,
                expires_at,
                fetching: false,
                retry_after: Instant::now(),
                failures: 0,
                archive: None,
            }));
        }
        let peer = peer_opt.expect("verified peer checked above");
        if envelope["origin_kind"] == "system_control" {
            if payload["op"] == LAN_ANNOUNCE_OP {
                if let Some(mesh) = &relay.lan {
                    if mesh.update_peer_announcement(&peer.machine_id, &payload["lan"], true)
                        && payload["reply"] != true
                        && !mesh.has_active_session(&peer.machine_id)
                    {
                        announcements.push((peer.machine_id.clone(), true));
                    }
                }
            }
            return Ok(None);
        }
        if let Some(mesh) = &relay.lan {
            if let Some(hint) = payload.get("lan_hint") {
                mesh.update_peer_announcement(&peer.machine_id, hint, true);
            }
        }
        let mut event = project_message(&relay.auth.machine_id, peer, envelope, &payload)?;
        event.seq = u64::try_from(row.local_cursor_seq).map_err(|_| queue_error())?;
        let reference = BundleReference::parse(
            &payload["bundle_ref"],
            relay.options.limits.max_bundle_bytes,
            relay.options.limits.max_files,
        )?;
        let expires_at = if let Some(reference) = &reference {
            let retention_ms = if reference.transport.as_deref() == Some("lan_direct")
                && reference.node_id.is_none()
            {
                LAN_BUNDLE_RETENTION_MS
            } else {
                CLOUD_BUNDLE_RETENTION_MS
            };
            expires_at.min(
                envelope["created_at_ms"]
                    .as_i64()
                    .unwrap_or_default()
                    .saturating_add(retention_ms),
            )
        } else {
            expires_at
        };
        let kind = if reference.is_some() || payload["via_bundle"] == true {
            RelayPollKind::Bundles
        } else {
            RelayPollKind::Frames
        };
        Ok(Some(PendingMessage {
            event,
            kind,
            reference,
            expires_at,
            fetching: false,
            retry_after: Instant::now(),
            failures: 0,
            archive: None,
        }))
    }

    fn project_control(
        &self,
        relay: &CloudRelayTransport,
        envelope: &Value,
        payload: &Value,
    ) -> Option<String> {
        let peer = verified_sender(&relay.options.peers, &relay.auth.peer_id, envelope)?;
        if envelope["origin_kind"] != "system_control" || payload["op"] != LAN_ANNOUNCE_OP {
            return None;
        }
        let mesh = relay.lan.as_deref()?;
        let updated = mesh.update_peer_announcement(&peer.machine_id, &payload["lan"], true);
        (updated && payload["reply"] != true && !mesh.has_active_session(&peer.machine_id))
            .then(|| peer.machine_id.clone())
    }

    fn add_state(&self, relay: &CloudRelayTransport, state: &Value) -> RelayResult<()> {
        let Some(message_id) = state["msg_id"].as_str() else {
            return Ok(());
        };
        let Some(original) = read_cloud_origin(&*lock_ring(relay.pool.ring_store())?, message_id)?
        else {
            return Ok(());
        };
        let Some(peer) = relay
            .options
            .peers
            .iter()
            .find(|candidate| original["target_entity"] == candidate.peer_id)
        else {
            return Ok(());
        };
        let Some(event) = project_state(
            &relay.auth.machine_id,
            &relay.auth.peer_id,
            peer,
            state,
            &original,
        ) else {
            return Ok(());
        };
        let mut queue = self.contents.lock().map_err(|_| queue_error())?;
        let key = state_key(&event);
        if queue.states.len() >= MAX_PENDING_STATES || queue.states.contains_key(&key) {
            return Ok(());
        }
        let _ = relay.published.send(event.clone());
        queue.states.insert(
            key,
            PendingState {
                event,
                update: state.clone(),
            },
        );
        Ok(())
    }

    fn recover_states(&self, relay: &CloudRelayTransport) -> RelayResult<()> {
        if self
            .contents
            .lock()
            .map_err(|_| queue_error())?
            .states
            .len()
            >= MAX_PENDING_STATES
        {
            return Ok(());
        }
        let states = lock_ring(relay.pool.ring_store())?
            .list_unconsumed_inbound_states(&relay.auth.peer_id, 128)?;
        for state in states.iter().rev() {
            self.add_state(relay, state)?;
        }
        Ok(())
    }

    fn attachment_work(&self, maximum: usize) -> Vec<(i64, String, BundleReference)> {
        let Ok(mut queue) = self.contents.lock() else {
            return Vec::new();
        };
        let now = Instant::now();
        let wall = Utc::now().timestamp_millis();
        let before = queue.messages.len();
        queue.messages.retain(|_, pending| {
            pending.reference.is_none() || pending.fetching || pending.expires_at > wall
        });
        queue.expired_bundles += (before - queue.messages.len()) as u64;
        queue
            .messages
            .iter_mut()
            .filter(|(_, pending)| {
                pending.reference.is_some() && !pending.fetching && pending.retry_after <= now
            })
            .take(maximum)
            .filter_map(|(seq, pending)| {
                let reference = pending.reference.clone()?;
                pending.fetching = true;
                Some((*seq, pending.event.from_machine.clone(), reference))
            })
            .collect()
    }

    fn finish_attachment(
        &self,
        seq: i64,
        result: RelayResult<IncomingArchive>,
        sender: &broadcast::Sender<RelayInboundEvent>,
    ) {
        let mut error_log: Option<Value> = None;
        {
            let Ok(mut queue) = self.contents.lock() else {
                return;
            };
            let Some(pending) = queue.messages.get_mut(&seq) else {
                return;
            };
            pending.fetching = false;
            match result {
                Ok(archive) => {
                    pending.event.attachments = archive.attachments.clone();
                    pending.reference = None;
                    pending.archive = Some(archive);
                    let _ = sender.send(pending.event.clone());
                }
                Err(err) => {
                    pending.failures = pending.failures.saturating_add(1);
                    let delay = 2_u64.saturating_pow(pending.failures.min(6)).min(60);
                    pending.retry_after = Instant::now() + Duration::from_secs(delay);
                    let at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                    let relay_id = pending.event.relay_id.clone();
                    let failures = pending.failures;
                    queue.last_attachment_error = Some(json!({
                        "seq": seq,
                        "relay_id": relay_id,
                        "code": err.code,
                        "failures": failures,
                        "next_retry_sec": delay,
                        "at": at,
                    }));
                    if failures <= 2 || failures.is_power_of_two() {
                        error_log = Some(json!({
                            "event": "relay_inbound_attachment_failed",
                            "seq": seq,
                            "relay_id": relay_id,
                            "code": err.code,
                            "failures": failures,
                            "next_retry_sec": delay,
                        }));
                    }
                }
            }
        }
        if let Some(log_entry) = error_log {
            write_stderr_json_line(&log_entry);
        }
    }

    fn reset_interrupted_fetches(&self) {
        if let Ok(mut queue) = self.contents.lock() {
            for pending in queue.messages.values_mut() {
                pending.fetching = false;
            }
        }
    }

    fn mark_scan_error(&self) {
        if let Ok(mut queue) = self.contents.lock() {
            queue.scan_failures = queue.scan_failures.saturating_add(1);
        }
    }

    pub(super) fn diagnostics(&self) -> Value {
        let Ok(queue) = self.contents.lock() else {
            return json!({"available":false});
        };
        json!({
            "cursor":queue.persisted,"scanned":queue.scanned,"pending":queue.messages.len(),
            "awaiting_attachments":queue.messages.values().filter(|value| value.reference.is_some()).count(),
            "pending_states":queue.states.len(),"skipped_invalid":queue.skipped_invalid,
            "expired_bundles":queue.expired_bundles,"scan_failures":queue.scan_failures,
            "last_attachment_error":queue.last_attachment_error,
            "last_project_error":queue.last_project_error,
        })
    }

    pub(super) fn discard_memory(&self) {
        if let Ok(mut queue) = self.contents.lock() {
            queue.messages.clear();
            queue.states.clear();
        }
    }
}

pub(super) async fn run_ingress(
    transport: Weak<CloudRelayTransport>,
    shutdown: CancellationToken,
    signal: Arc<Notify>,
    mut events: broadcast::Receiver<CloudRelayPoolEvent>,
) {
    let mut timer = tokio::time::interval(Duration::from_secs(2));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut jobs = JoinSet::new();
    let mut last_state_check = None;
    let mut last_state_cleanup = Instant::now();
    let started_at = Instant::now();
    let mut last_reannounce: std::collections::HashMap<String, Instant> =
        std::collections::HashMap::new();
    let mut has_announced = false;
    let mut receiver_open = true;
    loop {
        let mut announce_peer = None;
        let mut announce_node = None;
        let mut state_changed = false;
        let mut attachment = None;
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            done = jobs.join_next(), if !jobs.is_empty() => { attachment = done; }
            event = events.recv(), if receiver_open => {
                match event {
                    Ok(CloudRelayPoolEvent::State { .. }) => state_changed = true,
                    Ok(CloudRelayPoolEvent::Envelope { message, .. }) => {
                        if let Some(relay) = transport.upgrade() {
                            announce_peer = relay.incoming.project_control(&relay, &message.envelope, &message.payload);
                        }
                    }
                    Ok(CloudRelayPoolEvent::NodeConnected { node_id, .. })
                    | Ok(CloudRelayPoolEvent::EndpointPromoted { node_id, .. }) => {
                        announce_node = Some(node_id);
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => { last_state_check = None; }
                    Err(broadcast::error::RecvError::Closed) => receiver_open = false,
                    _ => {}
                }
            }
            _ = signal.notified() => {}
            _ = timer.tick() => {}
        }
        let Some(relay) = transport.upgrade() else {
            break;
        };
        if let Some(Ok((seq, result))) = attachment {
            relay
                .incoming
                .finish_attachment(seq, result, &relay.published);
        } else if attachment.is_some() && jobs.is_empty() {
            relay.incoming.reset_interrupted_fetches();
        }
        if last_state_check.is_none_or(|last: Instant| {
            last.elapsed() >= Duration::from_secs(2)
                || (state_changed && last.elapsed() >= Duration::from_millis(100))
        }) {
            if relay.incoming.recover_states(&relay).is_err() {
                relay.incoming.mark_scan_error();
            }
            last_state_check = Some(Instant::now());
        }
        if last_state_cleanup.elapsed() >= Duration::from_secs(300) {
            if relay
                .incoming
                .prune_confirmations(relay.pool.ring_store())
                .is_err()
            {
                relay.incoming.mark_scan_error();
            }
            let cleanup = lock_ring(relay.pool.ring_store()).and_then(|mut ring| {
                ring.prune_orphan_inbound_state_receipts(&relay.auth.peer_id, 128)
            });
            if cleanup.is_err() {
                relay.incoming.mark_scan_error();
            }
            last_state_cleanup = Instant::now();
        }
        let work = relay
            .incoming
            .attachment_work(MAX_ATTACHMENT_TASKS.saturating_sub(jobs.len()));
        let requests = match relay.incoming.index(&relay) {
            Ok(requests) => requests,
            Err(_) => {
                relay.incoming.mark_scan_error();
                Vec::new()
            }
        };
        for (seq, machine, reference) in work {
            let pool = relay.pool.clone();
            let lan = relay.lan.clone();
            let root = relay.options.staging_root.clone();
            let limits = relay.options.limits.clone();
            let token = shutdown.clone();
            jobs.spawn(async move {
                (
                    seq,
                    materialize_attachment(
                        &root,
                        reference,
                        &machine,
                        &pool,
                        lan.as_deref(),
                        limits,
                        &token,
                    )
                    .await,
                )
            });
        }
        if let Some(peer) = announce_peer {
            relay.announce(&peer, true, announce_node.as_deref()).await;
        }
        for (peer, reply) in requests {
            relay.announce(&peer, reply, announce_node.as_deref()).await;
        }
        if announce_node.is_some() || (!has_announced && relay.pool.healthy()) {
            has_announced = true;
            let now_inst = Instant::now();
            for peer in &relay.options.peers {
                if shutdown.is_cancelled() {
                    break;
                }
                relay
                    .announce(&peer.machine_id, false, announce_node.as_deref())
                    .await;
                last_reannounce.insert(peer.machine_id.clone(), now_inst);
            }
        } else if has_announced && relay.pool.healthy() && started_at.elapsed() >= Duration::from_secs(15) {
            if let Some(mesh) = &relay.lan {
                let now_inst = Instant::now();
                for peer in &relay.options.peers {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    let cooled_down = last_reannounce
                        .get(&peer.machine_id)
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(45));
                    if cooled_down && mesh.peer_needs_reannounce(&peer.machine_id) {
                        last_reannounce.insert(peer.machine_id.clone(), now_inst);
                        relay.announce(&peer.machine_id, false, None).await;
                    }
                }
            }
        }
    }
    while jobs.join_next().await.is_some() {}
}

fn same_event(stored: &RelayInboundEvent, other: &RelayInboundEvent) -> bool {
    stored.relay_id == other.relay_id
        && stored.from_machine == other.from_machine
        && stored.op == other.op
        && stored.transport_mode == other.transport_mode
}

fn state_key(event: &RelayInboundEvent) -> StateKey {
    let local_message = event
        .frame
        .pointer("/meta/local_message_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    (event.relay_id.clone(), local_message)
}

fn queue_error() -> RelayError {
    RelayError::new("relay_inbound_queue", "cloud relay inbox is unavailable")
}

fn write_stderr_json_line(payload: &Value) {
    use std::io::Write;
    let mut stderr = std::io::stderr();
    let _ = writeln!(stderr, "{payload}");
}

fn ack_error() -> RelayError {
    RelayError::new(
        "relay_inbound_ack_mismatch",
        "inbound confirmation does not match the pending event",
    )
}
