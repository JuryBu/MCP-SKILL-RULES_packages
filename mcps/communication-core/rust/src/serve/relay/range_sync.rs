use std::collections::{BTreeMap, BTreeSet};
use std::sync::MutexGuard;

use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::protocol::{delivery_stage, should_advance_state_track, DEFAULT_RING_TTL_MS};
use super::ring_store::{RelayRingStore, SharedRelayRingStore};
use super::{RelayError, RelayFuture, RelayResult};

const FETCH_BATCH_SIZE: usize = 32;
const BACKFILL_CONCURRENCY: usize = 8;
const PEER_SYNC_ENTITY: &str = "L_catlink_owner_sync";
const TRANSFER_TOMBSTONE_ENTITY: &str = "sys:transfer_tombstone";
const SYSTEM_CONTROL: &str = "system_control";

pub trait RangeSyncIo: Send + Sync {
    fn request<'call>(
        &'call self,
        request: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value>;
    fn envelope<'call>(
        &'call self,
        envelope: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Value>;
    fn state<'call>(
        &'call self,
        state: &'call Value,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, ()>;
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BucketDiff {
    pub client_missing_ids: Vec<String>,
    pub cloud_missing_ids: Vec<String>,
    pub diff_bucket_count: usize,
}

pub fn compute_bucket_diff(
    local_bucket_ids: &Value,
    server_diff_buckets: &Value,
    store: &RelayRingStore,
) -> RelayResult<BucketDiff> {
    let invalid = || RelayError::new("RANGE_SYNC_INVALID_DIFF", "invalid range-sync bucket IDs");
    let local_buckets = local_bucket_ids.as_object().ok_or_else(invalid)?;
    let server_buckets = server_diff_buckets.as_object().ok_or_else(invalid)?;
    let mut client_missing = BTreeSet::new();
    let mut cloud_missing = BTreeSet::new();
    for (bucket, ids) in server_buckets {
        if bucket.parse::<i64>().is_err() {
            return Err(invalid());
        }
        let server = id_set(ids)?;
        let local = local_buckets
            .get(bucket)
            .map(id_set)
            .transpose()?
            .unwrap_or_default();
        for id in server.difference(&local) {
            if !store.is_tombstoned(id, "")? && store.get_envelope(id)?.is_none() {
                client_missing.insert((*id).to_owned());
            }
        }
        for id in local.difference(&server) {
            if !store.is_tombstoned(id, "")? {
                cloud_missing.insert((*id).to_owned());
            }
        }
    }
    Ok(BucketDiff {
        client_missing_ids: client_missing.into_iter().collect(),
        cloud_missing_ids: cloud_missing.into_iter().collect(),
        diff_bucket_count: server_buckets.len(),
    })
}

fn id_set(ids: &Value) -> RelayResult<BTreeSet<&str>> {
    let invalid = || RelayError::new("RANGE_SYNC_INVALID_DIFF", "invalid range-sync message IDs");
    ids.as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|id| id.as_str().filter(|id| !id.is_empty()).ok_or_else(invalid))
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct PersistedRelayEnvelope {
    pub envelope: Value,
    pub payload: Value,
    pub local_cursor_seq: i64,
    pub logical_entity: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RangeSyncEvent {
    Envelope(PersistedRelayEnvelope),
    State(Value),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct RangeSyncReport {
    pub in_sync: bool,
    pub diff_bucket_count: usize,
    pub fetched_envelopes: usize,
    pub fetched_states: usize,
    pub backfilled_envelopes: usize,
    pub backfilled_states: usize,
    pub tombstones_merged: usize,
}

pub struct RangeSyncOptions<'scope> {
    pub entities: &'scope [String],
    pub self_peer_id: &'scope str,
    pub node_id: &'scope str,
    pub include_outbound_backfill: bool,
    pub now_ms: i64,
    pub window_ms: i64,
}

impl<'scope> RangeSyncOptions<'scope> {
    pub fn new(
        entities: &'scope [String],
        self_peer_id: &'scope str,
        node_id: &'scope str,
    ) -> Self {
        Self {
            entities,
            self_peer_id,
            node_id,
            include_outbound_backfill: true,
            now_ms: chrono::Utc::now().timestamp_millis(),
            window_ms: DEFAULT_RING_TTL_MS,
        }
    }
}

pub(super) fn lock_ring(
    store: &SharedRelayRingStore,
) -> RelayResult<MutexGuard<'_, RelayRingStore>> {
    store
        .lock()
        .map_err(|_| RelayError::new("RING_LOCK", "relay ring lock unavailable"))
}

pub(super) fn read_state_row(store: &RelayRingStore, state: &Value) -> RelayResult<Option<Value>> {
    let msg_id = text_field(state, "msg_id");
    let reporter = text_field(state, "reporter_peer");
    Ok(store
        .get_states_for_message(msg_id)?
        .into_iter()
        .find(|stored| text_field(stored, "reporter_peer") == reporter))
}

pub(super) fn persist_state_row(
    store: &mut RelayRingStore,
    state: &Value,
) -> RelayResult<Option<Value>> {
    if store.upsert_state_track(state)? {
        read_state_row(store, state)
    } else {
        Ok(None)
    }
}

pub(super) fn text_field<'value>(value: &'value Value, key: &str) -> &'value str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(super) fn cloud_origin_meta_key(msg_id: &str) -> String {
    format!("rust_core_cloud_origin_v1:{msg_id}")
}

pub(super) fn state_reporter_base(state: &Value) -> Option<&str> {
    let reporter = text_field(state, "reporter_peer");
    reporter_base(reporter, state["stage"].as_u64()?, &state["meta"])
}

fn reporter_base<'reporter>(
    reporter: &'reporter str,
    stage: u64,
    meta: &Value,
) -> Option<&'reporter str> {
    if reporter.is_empty()
        || reporter.len() > 512
        || reporter
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return None;
    }
    let Some((base, suffix)) = reporter.split_once('#') else {
        return Some(reporter);
    };
    if stage != u64::from(delivery_stage::PROCESSED)
        || base.is_empty()
        || suffix.is_empty()
        || suffix.len() > 256
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
        || meta
            .get("local_message_id")
            .and_then(Value::as_str)
            .is_some_and(|id| id != suffix)
    {
        return None;
    }
    Some(base)
}

fn includes_entity(entities: &[String], target: &str) -> bool {
    !target.is_empty()
        && entities
            .iter()
            .any(|entity| entity == target || entity == "*")
}

pub(super) fn logical_entity(payload: &Value) -> Option<&str> {
    let op = text_field(payload, "op");
    if op == "owner_transfer_delete" {
        return Some(TRANSFER_TOMBSTONE_ENTITY);
    }
    let entity = text_field(&payload["meta"], "conversation_entity").trim();
    if entity.is_empty() {
        return None;
    }
    (matches!(
        op,
        "owner_outbound" | "owner_transfer" | "owner_sent" | "message"
    ) || entity.starts_with("conv:")
        || entity.starts_with("board:")
        || matches!(entity, "owner:transfer" | TRANSFER_TOMBSTONE_ENTITY))
    .then_some(entity)
}

pub(super) fn persist_inbound(
    store: &SharedRelayRingStore,
    envelope: &Value,
    decode: &impl Fn(&Value) -> RelayResult<Value>,
    options: &RangeSyncOptions<'_>,
    allow_control: bool,
) -> RelayResult<Option<PersistedRelayEnvelope>> {
    let id = text_field(envelope, "msg_id");
    let is_control = text_field(envelope, "origin_kind") == SYSTEM_CONTROL;
    if id.is_empty()
        || !includes_entity(options.entities, text_field(envelope, "target_entity"))
        || (is_control && !allow_control)
    {
        return Ok(None);
    }
    let payload = match decode(envelope) {
        Ok(payload) => payload,
        Err(_) => return Ok(None),
    };
    let logical = logical_entity(&payload).map(str::to_owned);
    let cursor = if is_control {
        0
    } else {
        let mut store = lock_ring(store)?;
        if !store.put_envelope_with_logical_entity(envelope, options.now_ms, logical.as_deref())? {
            return Ok(None);
        }
        let Some(row) = store.get_envelope_row(id)? else {
            return Ok(None);
        };
        row.local_cursor_seq
    };
    Ok(Some(PersistedRelayEnvelope {
        envelope: envelope.clone(),
        payload,
        local_cursor_seq: cursor,
        logical_entity: logical,
    }))
}

pub(super) fn record_machine_received(
    store: &SharedRelayRingStore,
    message: &PersistedRelayEnvelope,
    options: &RangeSyncOptions<'_>,
) -> RelayResult<Option<Value>> {
    let from_peer = text_field(&message.envelope, "from_peer");
    let target = text_field(&message.envelope, "target_entity");
    if message.local_cursor_seq == 0
        || from_peer.is_empty()
        || from_peer == options.self_peer_id
        || options.self_peer_id.is_empty()
        || message.logical_entity.as_deref() == Some(TRANSFER_TOMBSTONE_ENTITY)
        || target == PEER_SYNC_ENTITY
    {
        return Ok(None);
    }
    let mut meta = json!({"received_via_node": options.node_id});
    if let Some(logical) = message
        .logical_entity
        .as_deref()
        .filter(|logical| *logical != target)
    {
        meta["conversation_entity"] = json!(logical);
    }
    let state = json!({
        "msg_id": message.envelope["msg_id"],
        "target_entity": target,
        "from_peer": from_peer,
        "reporter_peer": options.self_peer_id,
        "stage": delivery_stage::MACHINE_RECEIVED,
        "ack_seq": 1,
        "result": null,
        "note": null,
        "meta": meta,
        "updated_at_ms": options.now_ms,
    });
    persist_state_row(&mut *lock_ring(store)?, &state)
}

pub(super) fn persist_state(
    store: &SharedRelayRingStore,
    state: &Value,
    options: &RangeSyncOptions<'_>,
    outbound_only: bool,
) -> RelayResult<Option<Value>> {
    let id = text_field(state, "msg_id");
    let target = text_field(state, "target_entity");
    let Some(stage @ 1..=5) = state["stage"].as_u64() else {
        return Ok(None);
    };
    let reporter = text_field(state, "reporter_peer");
    let reporter = if target == PEER_SYNC_ENTITY {
        reporter.strip_suffix(":sync").unwrap_or(reporter)
    } else {
        reporter
    };
    let Some(base_reporter) = reporter_base(reporter, stage, &state["meta"]) else {
        return Ok(None);
    };
    if id.is_empty()
        || target.is_empty()
        || (stage > u64::from(delivery_stage::CLOUD_STORED)
            && (base_reporter == options.self_peer_id
                || (target.starts_with("M_") && target != base_reporter)))
    {
        return Ok(None);
    }
    let mut store = lock_ring(store)?;
    let from_peer = text_field(state, "from_peer");
    let require_outbound = outbound_only || !includes_entity(options.entities, target);
    if let Some(envelope) = store.get_envelope(id)? {
        if text_field(&envelope, "from_peer") != from_peer
            || (require_outbound
                && (from_peer != options.self_peer_id
                    || text_field(&envelope, "target_entity") != target))
        {
            return Ok(None);
        }
    } else if require_outbound || from_peer == options.self_peer_id {
        if from_peer != options.self_peer_id
            || stage < u64::from(delivery_stage::MACHINE_RECEIVED)
            || base_reporter != target
        {
            return Ok(None);
        }
        let Some(origin) = store.get_meta_json(&cloud_origin_meta_key(id))? else {
            return Ok(None);
        };
        let dedupe_key = text_field(&origin, "dedupe_key");
        if text_field(&origin, "msg_id") != id
            || text_field(&origin, "from_peer") != from_peer
            || text_field(&origin, "target_entity") != target
            || dedupe_key.is_empty()
            || dedupe_key.len() > 256
            || dedupe_key.chars().any(char::is_control)
            || state
                .get("dedupe_key")
                .is_some_and(|value| value.as_str() != Some(dedupe_key))
        {
            return Ok(None);
        }
    }
    let mut state = state.clone();
    if target == PEER_SYNC_ENTITY {
        let logical = text_field(&state["meta"], "conversation_entity")
            .trim()
            .to_owned();
        if logical.is_empty() || base_reporter == options.self_peer_id {
            return Ok(None);
        }
        state["target_entity"] = json!(logical);
        state["reporter_peer"] = json!(reporter);
    }
    persist_state_row(&mut store, &state)
}

fn ensure_running(cancel: &CancellationToken) -> RelayResult<()> {
    if cancel.is_cancelled() {
        Err(RelayError::new("RANGE_SYNC_CANCELLED", "range sync cancelled").before_send())
    } else {
        Ok(())
    }
}

fn array_field<'value>(value: &'value Value, key: &str) -> &'value [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn request_id() -> String {
    format!("rsync_{}", Uuid::new_v4().simple())
}

struct RangeRun<'sync, Io: ?Sized, Decode, Emit> {
    connection: &'sync Io,
    store: &'sync SharedRelayRingStore,
    options: &'sync RangeSyncOptions<'sync>,
    cancel: &'sync CancellationToken,
    decode: &'sync Decode,
    on_event: &'sync mut Emit,
    report: RangeSyncReport,
}

impl<Io, Decode, Emit> RangeRun<'_, Io, Decode, Emit>
where
    Io: RangeSyncIo + ?Sized,
    Decode: Fn(&Value) -> RelayResult<Value>,
    Emit: FnMut(RangeSyncEvent),
{
    async fn ingest(
        &mut self,
        response: &Value,
        outbound_only: bool,
        requested: Option<&[String]>,
    ) -> RelayResult<()> {
        ensure_running(self.cancel)?;
        let tombstones = array_field(response, "tombstones");
        if !tombstones.is_empty() {
            self.report.tombstones_merged +=
                lock_ring(self.store)?.merge_tombstones(tombstones)?.merged;
        }
        let is_requested = |entry: &Value| {
            requested.is_none_or(|ids| ids.iter().any(|id| id == text_field(entry, "msg_id")))
        };
        if !outbound_only {
            for envelope in array_field(response, "envelopes")
                .iter()
                .filter(|item| is_requested(item))
            {
                ensure_running(self.cancel)?;
                if let Some(message) =
                    persist_inbound(self.store, envelope, self.decode, self.options, false)?
                {
                    self.report.fetched_envelopes += 1;
                    let state = record_machine_received(self.store, &message, self.options);
                    (self.on_event)(RangeSyncEvent::Envelope(message));
                    if let Some(state) = state? {
                        let _ = self.connection.state(&state, self.cancel).await;
                        (self.on_event)(RangeSyncEvent::State(state));
                    }
                }
            }
        }
        for state in array_field(response, "state_updates")
            .iter()
            .filter(|item| is_requested(item))
        {
            ensure_running(self.cancel)?;
            if let Some(state) = persist_state(self.store, state, self.options, outbound_only)? {
                self.report.fetched_states += 1;
                (self.on_event)(RangeSyncEvent::State(state));
            }
        }
        Ok(())
    }

    async fn reconcile(&mut self, entities: &[String], outbound_only: bool) -> RelayResult<bool> {
        if entities.is_empty() {
            return Ok(true);
        }
        ensure_running(self.cancel)?;
        let cutoff = self
            .options
            .now_ms
            .saturating_sub(self.options.window_ms.max(0))
            .max(0);
        let summary = lock_ring(self.store)?.get_range_summary(entities, cutoff)?;
        let request = json!({
            "req_id": request_id(),
            "phase": "summary",
            "entities": entities,
            "tombstones": summary["tombstones"],
            "total_count": summary["total_count"],
            "total_xor_hex": summary["total_xor_hex"],
            "state_xor_hex": summary["state_xor_hex"],
            "buckets": summary["buckets"],
        });
        let response = self.connection.request(&request, self.cancel).await?;
        let phase = text_field(&response, "phase");
        if !matches!(phase, "done" | "diff") {
            return Err(RelayError::new(
                "RANGE_SYNC_INVALID_RESPONSE",
                "unexpected range summary response",
            ));
        }
        let in_sync = phase == "done" || response["in_sync"] == true;
        if !in_sync && !response["diff_buckets"].is_object() {
            return Err(RelayError::new(
                "RANGE_SYNC_INVALID_DIFF",
                "missing range-sync diff buckets",
            ));
        }
        let initial_tombstone_count = self.report.tombstones_merged;
        self.ingest(&response, outbound_only, None).await?;
        let after_tombstones = if initial_tombstone_count != self.report.tombstones_merged {
            Some(lock_ring(self.store)?.get_range_summary(entities, cutoff)?)
        } else {
            None
        };

        let mut pushed_states = BTreeSet::new();
        if !in_sync {
            let diff = {
                let store = lock_ring(self.store)?;
                compute_bucket_diff(
                    &after_tombstones.as_ref().unwrap_or(&summary)["bucketIdsMap"],
                    &response["diff_buckets"],
                    &store,
                )?
            };
            self.report.diff_bucket_count += diff.diff_bucket_count;
            if !outbound_only {
                for batch in diff.client_missing_ids.chunks(FETCH_BATCH_SIZE) {
                    ensure_running(self.cancel)?;
                    let request = json!({
                        "req_id": request_id(), "phase": "fetch",
                        "want_msg_ids": batch, "want_states_for": batch,
                    });
                    let fetched = self.connection.request(&request, self.cancel).await?;
                    if text_field(&fetched, "phase") != "fetch" {
                        return Err(RelayError::new(
                            "RANGE_SYNC_INVALID_RESPONSE",
                            "unexpected range fetch response",
                        ));
                    }
                    self.ingest(&fetched, false, Some(batch)).await?;
                }
            }
            self.backfill_missing(
                &diff.cloud_missing_ids,
                entities,
                outbound_only,
                &mut pushed_states,
            )
            .await?;
            if let Some(server_state_xor) = response["server_state_xor_hex"].as_str() {
                if summary["state_xor_hex"].as_str() != Some(server_state_xor) {
                    self.reconcile_states(
                        &summary,
                        &response,
                        &diff.cloud_missing_ids,
                        &mut pushed_states,
                        outbound_only,
                    )
                    .await?;
                }
            }
        } else if let Some(server_state_xor) = response["server_state_xor_hex"].as_str() {
            if summary["state_xor_hex"].as_str() != Some(server_state_xor) {
                self.reconcile_states(&summary, &response, &[], &mut pushed_states, outbound_only)
                    .await?;
            }
        }
        Ok(in_sync)
    }

    async fn backfill_missing(
        &mut self,
        ids: &[String],
        entities: &[String],
        outbound_only: bool,
        pushed_states: &mut BTreeSet<(String, String)>,
    ) -> RelayResult<()> {
        let (connection, store, cancel) = (self.connection, self.store, self.cancel);
        let self_peer = self.options.self_peer_id;
        for batch in ids.chunks(FETCH_BATCH_SIZE) {
            let envelopes = lock_ring(store)?.get_envelopes_by_ids(batch)?;
            let candidates = envelopes.into_iter().filter(|envelope| {
                text_field(envelope, "origin_kind") != SYSTEM_CONTROL
                    && includes_entity(entities, text_field(envelope, "target_entity"))
                    && (!outbound_only || text_field(envelope, "from_peer") == self_peer)
            });
            let mut replies = stream::iter(candidates)
                .map(|mut envelope| async move {
                    ensure_running(cancel)?;
                    let id = text_field(&envelope, "msg_id").to_owned();
                    if lock_ring(store)?
                        .is_tombstoned(&id, text_field(&envelope, "target_entity"))?
                    {
                        return Ok::<_, RelayError>(None);
                    }
                    envelope["req_id"] = json!(request_id());
                    envelope["backfill"] = json!(true);
                    Ok(connection
                        .envelope(&envelope, cancel)
                        .await
                        .ok()
                        .filter(|ack| {
                            matches!(text_field(ack, "status"), "CLOUD_STORED" | "DUPLICATE")
                                && text_field(ack, "msg_id") == id
                        })
                        .map(|_| id))
                })
                .buffer_unordered(BACKFILL_CONCURRENCY);
            while let Some(reply) = replies.next().await {
                if let Some(id) = reply? {
                    self.report.backfilled_envelopes += 1;
                    let states = lock_ring(store)?.get_states_for_message(&id)?;
                    for state in states {
                        self.push_state(&state, pushed_states, outbound_only)
                            .await?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn reconcile_states(
        &mut self,
        summary: &Value,
        response: &Value,
        cloud_missing: &[String],
        pushed: &mut BTreeSet<(String, String)>,
        outbound_only: bool,
    ) -> RelayResult<()> {
        let server_states: BTreeMap<_, _> = array_field(response, "state_updates")
            .iter()
            .map(|state| {
                (
                    (
                        text_field(state, "msg_id"),
                        text_field(state, "reporter_peer"),
                    ),
                    state,
                )
            })
            .collect();
        let missing: BTreeSet<_> = cloud_missing.iter().map(String::as_str).collect();
        for state in array_field(summary, "states") {
            let key = (
                text_field(state, "msg_id"),
                text_field(state, "reporter_peer"),
            );
            if !missing.contains(key.0)
                && should_advance_state_track(server_states.get(&key).copied(), state)
            {
                self.push_state(state, pushed, outbound_only).await?;
            }
        }
        Ok(())
    }

    async fn push_state(
        &mut self,
        state: &Value,
        pushed: &mut BTreeSet<(String, String)>,
        outbound_only: bool,
    ) -> RelayResult<()> {
        ensure_running(self.cancel)?;
        let msg_id = text_field(state, "msg_id");
        let target = text_field(state, "target_entity");
        let reporter = text_field(state, "reporter_peer");
        let eligible = {
            let store = lock_ring(self.store)?;
            !store.is_tombstoned(msg_id, target)?
                && (!outbound_only
                    || store.get_envelope(msg_id)?.is_some_and(|envelope| {
                        text_field(&envelope, "from_peer") == self.options.self_peer_id
                    }))
        };
        if eligible && pushed.insert((msg_id.to_owned(), reporter.to_owned())) {
            if self.connection.state(state, self.cancel).await.is_ok() {
                self.report.backfilled_states += 1;
            }
        }
        Ok(())
    }
}

pub async fn run_range_sync<Io, Decode, Emit>(
    connection: &Io,
    store: &SharedRelayRingStore,
    options: &RangeSyncOptions<'_>,
    cancel: &CancellationToken,
    decode: &Decode,
    mut on_event: Emit,
) -> RelayResult<RangeSyncReport>
where
    Io: RangeSyncIo + ?Sized,
    Decode: Fn(&Value) -> RelayResult<Value>,
    Emit: FnMut(RangeSyncEvent),
{
    let mut run = RangeRun {
        connection,
        store,
        options,
        cancel,
        decode,
        on_event: &mut on_event,
        report: RangeSyncReport::default(),
    };
    let mut in_sync = run.reconcile(options.entities, false).await?;
    if options.include_outbound_backfill
        && !options.self_peer_id.is_empty()
        && !options.entities.iter().any(|entity| entity == "*")
    {
        let cutoff = options
            .now_ms
            .saturating_sub(options.window_ms.max(0))
            .max(0);
        let mut extra =
            lock_ring(store)?.list_outbound_target_entities(options.self_peer_id, cutoff)?;
        extra.retain(|entity| {
            !entity.is_empty() && entity != "*" && !options.entities.contains(entity)
        });
        match run.reconcile(&extra, true).await {
            Ok(outbound_synced) => in_sync &= outbound_synced,
            Err(error)
                if matches!(error.code.as_str(), "ACCESS_PIN_REQUIRED" | "ACCESS_DENIED") =>
            {
                in_sync = false
            }
            Err(error) => return Err(error),
        }
    }
    ensure_running(cancel)?;
    run.report.in_sync = in_sync
        && run.report.fetched_envelopes == 0
        && run.report.fetched_states == 0
        && run.report.backfilled_envelopes == 0
        && run.report.backfilled_states == 0;
    Ok(run.report)
}
