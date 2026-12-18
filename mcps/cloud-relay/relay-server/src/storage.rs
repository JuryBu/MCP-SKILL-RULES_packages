use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use redb::{Database, ReadableTable, ReadableTableMetadata, TableDefinition};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::crypto::{compute_item_digest, compute_state_digest, ct_eq, xor_in_place};
use crate::protocol::{
    BundleMeta, ClusterManifest, RangeSyncReq, RangeSyncRes, RelayEnvelope, StateTrackUpdate,
    TombstoneRecord, WebhookConfig, BUCKET_DURATION_MS, BUNDLE_CHUNK_BYTES,
};

const META_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("meta");
const ENVELOPES_BY_SEQ: TableDefinition<u64, &[u8]> = TableDefinition::new("envelopes_by_seq");
const MSG_ID_TO_SEQ: TableDefinition<&str, u64> = TableDefinition::new("msg_id_to_seq");
const DEDUPE_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("dedupe");
const STATES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("states");
const TOMBSTONES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("tombstones");
const WEBHOOKS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("webhooks");
const BUNDLES_META_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("bundles_meta");

const META_KEY_NODE_SEQ: &str = "node_seq";
const META_KEY_MANIFEST: &str = "manifest";

#[derive(Clone, Debug, Serialize, Deserialize)]
struct DedupeRecord {
    msg_id: String,
    plain_sha256: String,
    node_seq: u64,
}

#[derive(Clone, Debug)]
pub enum StoreEnvelopeOutcome {
    Stored(RelayEnvelope),
    Duplicate { msg_id: String, node_seq: u64 },
    Tombstoned,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BundleInitOutcome {
    ReadyToStream,
    AlreadyExists,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BundleReleaseOutcome {
    NotFound,
    Acked { remaining: usize },
    Released,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct StorageStats {
    pub stored_messages: u64,
    pub stored_bundles: u64,
    pub bundle_bytes: u64,
    pub db_bytes: u64,
    pub total_disk_bytes: u64,
    pub free_bytes: u64,
    pub node_seq: u64,
}

#[derive(Clone, Debug, Default)]
pub struct GcReport {
    pub expired_messages: u64,
    pub expired_bundles: u64,
    pub pruned_messages: u64,
    pub pruned_bundles: u64,
    pub compacted: bool,
}

const EPHEMERAL_CONTROL_MAX_TTL_MS: i64 = 5 * 60 * 1000; // 5 min cap for transient system_control / L_catlink_rpc*
const GC_SCAN_PAGE_SIZE: usize = 4096;
const GC_DELETE_BATCH_SIZE: usize = 512;
const COMPACT_MIN_FILE_BYTES: u64 = 32 * 1024 * 1024;
const COMPACT_HEADROOM_BYTES: u64 = 16 * 1024 * 1024;
const COMPACT_MIN_INTERVAL_MS: i64 = 6 * 3600 * 1000;
const COMPACT_EMERGENCY_MIN_INTERVAL_MS: i64 = 10 * 60 * 1000;

struct GcRunningGuard<'a>(&'a AtomicBool);

impl Drop for GcRunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub struct RelayStorage {
    db: Arc<RwLock<Database>>,
    data_dir: PathBuf,
    bundles_dir: PathBuf,
    db_path: PathBuf,
    node_id: String,
    ttl_days: u64,
    max_disk_bytes: u64,
    cached_free_bytes: AtomicU64,
    gc_running: AtomicBool,
    last_compact_ms: AtomicI64,
    compact_mutex: OnceLock<Arc<Mutex<()>>>,
}

impl RelayStorage {
    pub fn open(
        data_dir: &Path,
        node_id: &str,
        ttl_days: u64,
        max_disk_mb: u64,
    ) -> Result<Self, String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("failed to create data_dir '{}': {e}", data_dir.display()))?;
        let bundles_dir = data_dir.join("bundles");
        fs::create_dir_all(&bundles_dir).map_err(|e| {
            format!(
                "failed to create bundles dir '{}': {e}",
                bundles_dir.display()
            )
        })?;

        let db_path = data_dir.join("relay.redb");
        let db = Database::builder()
            .set_cache_size(2 * 1024 * 1024) // 2 MiB cache keeps RSS well below 15 MiB
            .create(&db_path)
            .map_err(|e| format!("failed to open redb '{}': {e}", db_path.display()))?;

        // Ensure all tables exist up front so read transactions never fail with TableDoesNotExist.
        {
            let write_txn = db
                .begin_write()
                .map_err(|e| format!("redb init write_txn error: {e}"))?;
            {
                let _ = write_txn.open_table(META_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
                let _ = write_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
                let _ = write_txn.open_table(DEDUPE_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(STATES_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(WEBHOOKS_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
            }
            write_txn.commit().map_err(redb_err)?;
        }

        let max_disk_bytes = max_disk_mb.saturating_mul(1024 * 1024);
        let init_db_bytes = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
        let init_bundle_bytes = dir_total_bytes(&bundles_dir);
        let init_free_bytes =
            max_disk_bytes.saturating_sub(init_db_bytes.saturating_add(init_bundle_bytes));

        Ok(Self {
            db: Arc::new(RwLock::new(db)),
            data_dir: data_dir.to_path_buf(),
            bundles_dir,
            db_path,
            node_id: node_id.to_string(),
            ttl_days,
            max_disk_bytes,
            cached_free_bytes: AtomicU64::new(init_free_bytes),
            gc_running: AtomicBool::new(false),
            last_compact_ms: AtomicI64::new(0),
            compact_mutex: OnceLock::new(),
        })
    }

    pub fn set_compact_mutex(&self, mutex: Arc<Mutex<()>>) {
        let _ = self.compact_mutex.set(mutex);
    }

    /// Lock-free free-space estimate for latency-critical paths (e.g. FRAME_PING/PONG).
    pub fn cached_free_bytes(&self) -> u64 {
        self.cached_free_bytes.load(Ordering::Relaxed)
    }

    fn refresh_cached_free_bytes(&self) -> (u64, u64, u64, u64) {
        let db_bytes = fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);
        let bundle_bytes = dir_total_bytes(&self.bundles_dir);
        let total_disk_bytes = db_bytes.saturating_add(bundle_bytes);
        let free_bytes = self.max_disk_bytes.saturating_sub(total_disk_bytes);
        self.cached_free_bytes.store(free_bytes, Ordering::Relaxed);
        (db_bytes, bundle_bytes, total_disk_bytes, free_bytes)
    }

    pub fn max_disk_bytes(&self) -> u64 {
        self.max_disk_bytes
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn load_manifest(&self) -> Result<Option<ClusterManifest>, String> {
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let table = read_txn.open_table(META_TABLE).map_err(redb_err)?;
        let Some(guard) = table.get(META_KEY_MANIFEST).map_err(redb_err)? else {
            return Ok(None);
        };
        let manifest: ClusterManifest = serde_json::from_slice(guard.value())
            .map_err(|e| format!("corrupt manifest in redb: {e}"))?;
        Ok(Some(manifest))
    }

    pub fn save_manifest(&self, manifest: &ClusterManifest) -> Result<(), String> {
        let bytes =
            serde_json::to_vec(manifest).map_err(|e| format!("serialize manifest error: {e}"))?;
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        {
            let mut table = write_txn.open_table(META_TABLE).map_err(redb_err)?;
            table
                .insert(META_KEY_MANIFEST, bytes.as_slice())
                .map_err(redb_err)?;
        }
        write_txn.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn store_envelope(&self, mut env: RelayEnvelope) -> Result<StoreEnvelopeOutcome, String> {
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut meta_tbl = write_txn.open_table(META_TABLE).map_err(redb_err)?;
            let mut env_tbl = write_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
            let mut msg_idx = write_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
            let mut dedupe_tbl = write_txn.open_table(DEDUPE_TABLE).map_err(redb_err)?;
            let tomb_tbl = write_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;

            // Reject tombstoned entity or message
            let entity_tomb_key = tombstone_key("entity", &env.target_entity);
            let msg_tomb_key = tombstone_key("message", &env.msg_id);
            let msg_tomb_key_alt = tombstone_key("msg", &env.msg_id);
            if tomb_tbl.get(entity_tomb_key.as_str()).map_err(redb_err)?.is_some()
                || tomb_tbl.get(msg_tomb_key.as_str()).map_err(redb_err)?.is_some()
                || tomb_tbl
                    .get(msg_tomb_key_alt.as_str())
                    .map_err(redb_err)?
                    .is_some()
            {
                return Ok(StoreEnvelopeOutcome::Tombstoned);
            }

            // Idempotent check by msg_id
            if let Some(existing_seq) = msg_idx.get(env.msg_id.as_str()).map_err(redb_err)? {
                return Ok(StoreEnvelopeOutcome::Duplicate {
                    msg_id: env.msg_id,
                    node_seq: existing_seq.value(),
                });
            }

            // Idempotent check by (from_peer, dedupe_key)
            let dkey = dedupe_key(&env.from_peer, &env.dedupe_key);
            if !env.dedupe_key.is_empty() {
                if let Some(existing) = dedupe_tbl.get(dkey.as_str()).map_err(redb_err)? {
                    let rec: DedupeRecord = serde_json::from_slice(existing.value())
                        .map_err(|e| format!("corrupt dedupe record: {e}"))?;
                    return Ok(StoreEnvelopeOutcome::Duplicate {
                        msg_id: rec.msg_id,
                        node_seq: rec.node_seq,
                    });
                }
            }

            let cur_seq = read_node_seq_from_table(&meta_tbl)?;
            let next_seq = cur_seq + 1;
            meta_tbl
                .insert(META_KEY_NODE_SEQ, next_seq.to_be_bytes().as_slice())
                .map_err(redb_err)?;

            env.node_id = Some(self.node_id.clone());
            env.node_seq = next_seq;
            env.access_token = None; // Never persist or forward caller access token

            let env_bytes =
                serde_json::to_vec(&env).map_err(|e| format!("serialize envelope error: {e}"))?;
            let approx_bytes = env_bytes.len() as u64;
            env_tbl
                .insert(next_seq, env_bytes.as_slice())
                .map_err(redb_err)?;
            msg_idx
                .insert(env.msg_id.as_str(), next_seq)
                .map_err(redb_err)?;

            if !env.dedupe_key.is_empty() {
                let drec = DedupeRecord {
                    msg_id: env.msg_id.clone(),
                    plain_sha256: env.plain_sha256.clone(),
                    node_seq: next_seq,
                };
                let dbytes = serde_json::to_vec(&drec)
                    .map_err(|e| format!("serialize dedupe record error: {e}"))?;
                dedupe_tbl
                    .insert(dkey.as_str(), dbytes.as_slice())
                    .map_err(redb_err)?;
            }

            (StoreEnvelopeOutcome::Stored(env), approx_bytes)
        };

        write_txn.commit().map_err(redb_err)?;
        let (outcome, approx_bytes) = outcome;
        if approx_bytes > 0 {
            let _ = self
                .cached_free_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                    Some(v.saturating_sub(approx_bytes))
                });
        }
        Ok(outcome)
    }

    /// Monotonic partial order update for (msg_id, reporter_peer).
    /// Returns Ok(true) if the record was newly inserted or advanced.
    pub fn upsert_state_track(&self, update: &StateTrackUpdate) -> Result<bool, String> {
        let key = state_key(&update.msg_id, &update.reporter_peer);
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        let changed = {
            let tomb_tbl = write_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;
            let msg_tomb_key = tombstone_key("message", &update.msg_id);
            let msg_tomb_key_alt = tombstone_key("msg", &update.msg_id);
            let entity_tombstoned = !update.target_entity.trim().is_empty()
                && tomb_tbl
                    .get(tombstone_key("entity", &update.target_entity).as_str())
                    .map_err(redb_err)?
                    .is_some();
            if entity_tombstoned
                || tomb_tbl.get(msg_tomb_key.as_str()).map_err(redb_err)?.is_some()
                || tomb_tbl
                    .get(msg_tomb_key_alt.as_str())
                    .map_err(redb_err)?
                    .is_some()
            {
                return Ok(false);
            }
            drop(tomb_tbl);

            let mut tbl = write_txn.open_table(STATES_TABLE).map_err(redb_err)?;
            let should_update = if let Some(guard) = tbl.get(key.as_str()).map_err(redb_err)? {
                let cur: StateTrackUpdate = serde_json::from_slice(guard.value())
                    .map_err(|e| format!("corrupt state track: {e}"))?;
                should_advance_state(&cur, update)
            } else {
                true
            };

            if should_update {
                let bytes = serde_json::to_vec(update)
                    .map_err(|e| format!("serialize state track error: {e}"))?;
                tbl.insert(key.as_str(), bytes.as_slice())
                    .map_err(redb_err)?;
            }
            should_update
        };
        write_txn.commit().map_err(redb_err)?;
        Ok(changed)
    }

    pub fn apply_tombstones(
        &self,
        incoming: &[TombstoneRecord],
    ) -> Result<Vec<TombstoneRecord>, String> {
        self.apply_tombstones_checked(incoming).map(|(list, _)| list)
    }

    /// Merges incoming tombstones and returns `(all_tombstones, changed)`.
    pub fn apply_tombstones_checked(
        &self,
        incoming: &[TombstoneRecord],
    ) -> Result<(Vec<TombstoneRecord>, bool), String> {
        if incoming.is_empty() {
            return Ok((self.list_tombstones()?, false));
        }

        // Fast read-only check: reconnect RangeSync routinely echoes already-applied tombstones;
        // avoid acquiring an exclusive write_txn or scanning ENVELOPES_BY_SEQ when unchanged.
        let mut to_upsert: Vec<TombstoneRecord> = Vec::new();
        {
            let db = self.db.read().map_err(lock_err)?;
            let read_txn = db.begin_read().map_err(redb_err)?;
            let tomb_tbl = read_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;
            for rec in incoming {
                let key = tombstone_key(&rec.kind, &rec.target_id);
                let needs_write = match tomb_tbl.get(key.as_str()).map_err(redb_err)? {
                    Some(existing) => serde_json::from_slice::<TombstoneRecord>(existing.value())
                        .map(|prev| rec.deleted_at_ms > prev.deleted_at_ms)
                        .unwrap_or(true),
                    None => true,
                };
                if needs_write {
                    to_upsert.push(rec.clone());
                }
            }
            if to_upsert.is_empty() {
                return Ok((collect_tombstones_from_table(&tomb_tbl)?, false));
            }
        }

        let mut bundle_ids_to_delete_files = Vec::new();
        let all_tombstones = {
            let db = self.db.read().map_err(lock_err)?;
            let write_txn = db.begin_write().map_err(redb_err)?;
            let list = {
                let mut tomb_tbl = write_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;
                let mut env_tbl = write_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
                let mut msg_idx = write_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
                let mut dedupe_tbl = write_txn.open_table(DEDUPE_TABLE).map_err(redb_err)?;
                let mut states_tbl = write_txn.open_table(STATES_TABLE).map_err(redb_err)?;
                let mut bundles_tbl = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;

                let mut dead_entities: BTreeSet<String> = BTreeSet::new();
                let mut dead_msgs: BTreeSet<String> = BTreeSet::new();

                for rec in &to_upsert {
                    let key = tombstone_key(&rec.kind, &rec.target_id);
                    let mut final_rec = rec.clone();
                    if let Some(existing) = tomb_tbl.get(key.as_str()).map_err(redb_err)? {
                        if let Ok(prev) = serde_json::from_slice::<TombstoneRecord>(existing.value())
                        {
                            final_rec.deleted_at_ms =
                                prev.deleted_at_ms.max(final_rec.deleted_at_ms);
                        }
                    }
                    let bytes = serde_json::to_vec(&final_rec)
                        .map_err(|e| format!("serialize tombstone error: {e}"))?;
                    tomb_tbl
                        .insert(key.as_str(), bytes.as_slice())
                        .map_err(redb_err)?;

                    match rec.kind.as_str() {
                        "entity" => {
                            dead_entities.insert(rec.target_id.clone());
                        }
                        "message" | "msg" => {
                            dead_msgs.insert(rec.target_id.clone());
                        }
                        _ => {}
                    }
                }

                if !dead_entities.is_empty() || !dead_msgs.is_empty() {
                    let mut seqs_to_remove = Vec::new();
                    let mut msg_ids_to_remove = Vec::new();
                    let mut dedupe_keys_to_remove = Vec::new();

                    if dead_entities.is_empty() {
                        // O(log N) point lookup via MSG_ID_TO_SEQ when only individual messages are tombstoned
                        for mid in &dead_msgs {
                            if let Some(seq_g) = msg_idx.get(mid.as_str()).map_err(redb_err)? {
                                let seq = seq_g.value();
                                drop(seq_g);
                                seqs_to_remove.push(seq);
                                msg_ids_to_remove.push(mid.clone());
                                if let Some(val_g) = env_tbl.get(seq).map_err(redb_err)? {
                                    if let Ok(env) =
                                        serde_json::from_slice::<RelayEnvelope>(val_g.value())
                                    {
                                        if !env.dedupe_key.is_empty() {
                                            dedupe_keys_to_remove
                                                .push(dedupe_key(&env.from_peer, &env.dedupe_key));
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        let iter = env_tbl.iter().map_err(redb_err)?;
                        for item in iter {
                            let (seq_guard, val_guard) = item.map_err(redb_err)?;
                            if let Ok(env) =
                                serde_json::from_slice::<RelayEnvelope>(val_guard.value())
                            {
                                if dead_entities.contains(&env.target_entity)
                                    || dead_msgs.contains(&env.msg_id)
                                {
                                    seqs_to_remove.push(seq_guard.value());
                                    msg_ids_to_remove.push(env.msg_id.clone());
                                    if !env.dedupe_key.is_empty() {
                                        dedupe_keys_to_remove
                                            .push(dedupe_key(&env.from_peer, &env.dedupe_key));
                                    }
                                }
                            }
                        }
                    }

                    for seq in seqs_to_remove {
                        env_tbl.remove(seq).map_err(redb_err)?;
                    }
                    for mid in &msg_ids_to_remove {
                        msg_idx.remove(mid.as_str()).map_err(redb_err)?;
                        dead_msgs.insert(mid.clone());
                    }
                    for dk in dedupe_keys_to_remove {
                        dedupe_tbl.remove(dk.as_str()).map_err(redb_err)?;
                    }

                    let mut state_keys_to_remove = Vec::new();
                    if dead_entities.is_empty() {
                        // O(log N + k) prefix scan on STATES_TABLE keyed as "{msg_id}\0{reporter_peer}".
                        for mid in &dead_msgs {
                            let prefix = format!("{mid}\0");
                            let range_iter =
                                states_tbl.range(prefix.as_str()..).map_err(redb_err)?;
                            for item in range_iter {
                                let (k_guard, _) = item.map_err(redb_err)?;
                                let k = k_guard.value();
                                if !k.starts_with(prefix.as_str()) {
                                    break;
                                }
                                state_keys_to_remove.push(k.to_string());
                            }
                        }
                    } else {
                        let iter = states_tbl.iter().map_err(redb_err)?;
                        for item in iter {
                            let (k_guard, v_guard) = item.map_err(redb_err)?;
                            if let Ok(st) =
                                serde_json::from_slice::<StateTrackUpdate>(v_guard.value())
                            {
                                if dead_entities.contains(&st.target_entity)
                                    || dead_msgs.contains(&st.msg_id)
                                {
                                    state_keys_to_remove.push(k_guard.value().to_string());
                                }
                            }
                        }
                    }
                    for sk in state_keys_to_remove {
                        states_tbl.remove(sk.as_str()).map_err(redb_err)?;
                    }

                    if !dead_entities.is_empty() {
                        let mut bundles_to_remove = Vec::new();
                        {
                            let iter = bundles_tbl.iter().map_err(redb_err)?;
                            for item in iter {
                                let (k_guard, v_guard) = item.map_err(redb_err)?;
                                if let Ok(meta) =
                                    serde_json::from_slice::<BundleMeta>(v_guard.value())
                                {
                                    if dead_entities.contains(&meta.target_entity) {
                                        bundles_to_remove.push(k_guard.value().to_string());
                                    }
                                }
                            }
                        }
                        for bid in bundles_to_remove {
                            bundles_tbl.remove(bid.as_str()).map_err(redb_err)?;
                            bundle_ids_to_delete_files.push(bid);
                        }
                    }
                }

                collect_tombstones_from_table(&tomb_tbl)?
            };
            write_txn.commit().map_err(redb_err)?;
            list
        };

        for bid in bundle_ids_to_delete_files {
            self.delete_bundle_files(&bid);
        }

        Ok((all_tombstones, true))
    }

    pub fn list_tombstones(&self) -> Result<Vec<TombstoneRecord>, String> {
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let tomb_tbl = read_txn.open_table(TOMBSTONES_TABLE).map_err(redb_err)?;
        collect_tombstones_from_table(&tomb_tbl)
    }

    pub fn get_envelope_target_entity(&self, msg_id: &str) -> Result<Option<String>, String> {
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let msg_idx = read_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
        if let Some(seq_guard) = msg_idx.get(msg_id).map_err(redb_err)? {
            let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
            if let Some(env_guard) = env_tbl.get(seq_guard.value()).map_err(redb_err)? {
                if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(env_guard.value()) {
                    return Ok(Some(env.target_entity));
                }
            }
        }
        let states_tbl = read_txn.open_table(STATES_TABLE).map_err(redb_err)?;
        let prefix = format!("{msg_id}\0");
        let range_iter = states_tbl.range(prefix.as_str()..).map_err(redb_err)?;
        for item in range_iter {
            let (k_guard, v_guard) = item.map_err(redb_err)?;
            if !k_guard.value().starts_with(prefix.as_str()) {
                break;
            }
            if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(v_guard.value()) {
                if st.msg_id == msg_id && !st.target_entity.trim().is_empty() {
                    return Ok(Some(st.target_entity));
                }
            }
        }
        Ok(None)
    }

    pub fn reconcile_summary(
        &self,
        req: &RangeSyncReq,
        now_ms: i64,
    ) -> Result<RangeSyncRes, String> {
        self.reconcile_summary_cancellable(req, now_ms, None)
            .map(|(res, _)| res)
    }

    pub fn reconcile_summary_cancellable(
        &self,
        req: &RangeSyncReq,
        now_ms: i64,
        cancelled: Option<&AtomicBool>,
    ) -> Result<(RangeSyncRes, bool), String> {
        if cancelled.map(|c| c.load(Ordering::Acquire)).unwrap_or(false) {
            return Err("RANGE_SYNC_CANCELLED".to_string());
        }
        // Tombstone-first merge prevents resurrecting deleted entities/messages.
        let (server_tombstones, tombstones_changed) =
            self.apply_tombstones_checked(&req.tombstones)?;

        let entity_set: BTreeSet<&str> = req.entities.iter().map(|s| s.as_str()).collect();
        let match_all = entity_set.contains("*");
        let max_ttl_ms = ttl_days_to_ms(self.ttl_days);

        struct BucketAcc {
            count: u64,
            xor: [u8; 32],
            msg_ids: Vec<String>,
        }

        let mut server_buckets: BTreeMap<i64, BucketAcc> = BTreeMap::new();
        let mut server_total_count = 0u64;
        let mut server_total_xor = [0u8; 32];
        let mut matched_msg_ids: BTreeSet<String> = BTreeSet::new();
        let mut server_state_xor = [0u8; 32];
        let mut matched_states: Vec<StateTrackUpdate> = Vec::new();

        {
            let db = self.db.read().map_err(lock_err)?;
            let read_txn = db.begin_read().map_err(redb_err)?;
            let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
            let iter = env_tbl.iter().map_err(redb_err)?;
            for (idx, item) in iter.enumerate() {
                if (idx & 1023) == 0
                    && cancelled.map(|c| c.load(Ordering::Acquire)).unwrap_or(false)
                {
                    return Err("RANGE_SYNC_CANCELLED".to_string());
                }
                let (_, val_guard) = item.map_err(redb_err)?;
                let Ok(env) = serde_json::from_slice::<RelayEnvelope>(val_guard.value()) else {
                    continue;
                };
                if !match_all && !entity_set.contains(env.target_entity.as_str()) {
                    continue;
                }
                if is_envelope_expired(&env, now_ms, max_ttl_ms) {
                    continue;
                }

                let bucket_id = env.created_at_ms.div_euclid(BUCKET_DURATION_MS);
                let digest = compute_item_digest(&env.msg_id, &env.plain_sha256);
                xor_in_place(&mut server_total_xor, &digest);
                server_total_count += 1;
                matched_msg_ids.insert(env.msg_id.clone());

                let entry = server_buckets.entry(bucket_id).or_insert_with(|| BucketAcc {
                    count: 0,
                    xor: [0u8; 32],
                    msg_ids: Vec::new(),
                });
                entry.count += 1;
                xor_in_place(&mut entry.xor, &digest);
                entry.msg_ids.push(env.msg_id);
            }

            let states_tbl = read_txn.open_table(STATES_TABLE).map_err(redb_err)?;
            let state_iter = states_tbl.iter().map_err(redb_err)?;
            for (idx, item) in state_iter.enumerate() {
                if (idx & 1023) == 0
                    && cancelled.map(|c| c.load(Ordering::Acquire)).unwrap_or(false)
                {
                    return Err("RANGE_SYNC_CANCELLED".to_string());
                }
                let (_, val_guard) = item.map_err(redb_err)?;
                let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(val_guard.value()) else {
                    continue;
                };
                if !match_all
                    && !entity_set.contains(st.target_entity.as_str())
                    && !matched_msg_ids.contains(&st.msg_id)
                {
                    continue;
                }
                if now_ms.saturating_sub(st.updated_at_ms) > max_ttl_ms {
                    continue;
                }
                let st_digest = compute_state_digest(
                    &st.msg_id,
                    &st.reporter_peer,
                    st.stage,
                    st.ack_seq,
                    st.result.as_deref(),
                );
                xor_in_place(&mut server_state_xor, &st_digest);
                matched_states.push(st);
            }
        }

        matched_states.sort_by(|a, b| {
            (&a.msg_id, &a.reporter_peer).cmp(&(&b.msg_id, &b.reporter_peer))
        });

        let server_state_xor_hex = hex::encode(server_state_xor);
        let state_updates = match req.state_xor_hex.as_deref() {
            Some(client_state_xor)
                if normalize_xor_hex(client_state_xor) != server_state_xor_hex =>
            {
                matched_states
            }
            _ => Vec::new(),
        };

        let mut client_buckets: BTreeMap<i64, (u64, String)> = BTreeMap::new();
        for b in &req.buckets {
            client_buckets.insert(b.bucket_id, (b.count, normalize_xor_hex(&b.xor_hex)));
        }

        let server_total_xor_hex = hex::encode(server_total_xor);
        let client_total_xor_hex = normalize_xor_hex(&req.total_xor_hex);

        let mut all_bucket_ids: BTreeSet<i64> = BTreeSet::new();
        all_bucket_ids.extend(server_buckets.keys().copied());
        all_bucket_ids.extend(client_buckets.keys().copied());

        let mut diff_buckets: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for bid in all_bucket_ids {
            let (s_cnt, s_xor, mut s_ids) = match server_buckets.remove(&bid) {
                Some(b) => (b.count, hex::encode(b.xor), b.msg_ids),
                None => (0, "0".repeat(64), Vec::new()),
            };
            let (c_cnt, c_xor) = client_buckets
                .get(&bid)
                .cloned()
                .unwrap_or_else(|| (0, "0".repeat(64)));

            if s_cnt != c_cnt || s_xor != c_xor {
                s_ids.sort();
                diff_buckets.insert(bid.to_string(), s_ids);
            }
        }

        if server_total_count == req.total_count
            && server_total_xor_hex == client_total_xor_hex
            && diff_buckets.is_empty()
        {
            Ok((
                RangeSyncRes {
                    req_id: req.req_id.clone(),
                    phase: "done".to_string(),
                    in_sync: true,
                    tombstones: server_tombstones,
                    diff_buckets: None,
                    server_state_xor_hex: Some(server_state_xor_hex),
                    envelopes: Vec::new(),
                    state_updates,
                    need_msg_ids: Vec::new(),
                },
                tombstones_changed,
            ))
        } else {
            Ok((
                RangeSyncRes {
                    req_id: req.req_id.clone(),
                    phase: "diff".to_string(),
                    in_sync: false,
                    tombstones: server_tombstones,
                    diff_buckets: Some(diff_buckets),
                    server_state_xor_hex: Some(server_state_xor_hex),
                    envelopes: Vec::new(),
                    state_updates,
                    need_msg_ids: Vec::new(),
                },
                tombstones_changed,
            ))
        }
    }

    pub fn fetch_items(
        &self,
        req: &RangeSyncReq,
        allowed_entities: Option<&BTreeSet<String>>,
    ) -> Result<RangeSyncRes, String> {
        let server_tombstones = self.list_tombstones()?;
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
        let msg_idx = read_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
        let states_tbl = read_txn.open_table(STATES_TABLE).map_err(redb_err)?;

        let mut envelopes = Vec::new();
        let mut state_msg_ids: BTreeSet<String> = req.want_states_for.iter().cloned().collect();

        for mid in &req.want_msg_ids {
            if let Some(seq_guard) = msg_idx.get(mid.as_str()).map_err(redb_err)? {
                if let Some(env_guard) = env_tbl.get(seq_guard.value()).map_err(redb_err)? {
                    if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(env_guard.value()) {
                        if let Some(allowed) = allowed_entities {
                            if !allowed.contains(&env.target_entity) {
                                continue;
                            }
                        }
                        state_msg_ids.insert(env.msg_id.clone());
                        envelopes.push(env);
                    }
                }
            }
        }
        envelopes.sort_by_key(|e| e.node_seq);

        let mut state_updates = Vec::new();
        for mid in &state_msg_ids {
            let prefix = format!("{mid}\0");
            let range_iter = states_tbl.range(prefix.as_str()..).map_err(redb_err)?;
            for item in range_iter {
                let (k_guard, v_guard) = item.map_err(redb_err)?;
                if !k_guard.value().starts_with(prefix.as_str()) {
                    break;
                }
                if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(v_guard.value()) {
                    if let Some(allowed) = allowed_entities {
                        if !allowed.contains(&st.target_entity) {
                            continue;
                        }
                    }
                    state_updates.push(st);
                }
            }
        }

        Ok(RangeSyncRes {
            req_id: req.req_id.clone(),
            phase: "fetch".to_string(),
            in_sync: true,
            tombstones: server_tombstones,
            diff_buckets: None,
            server_state_xor_hex: None,
            envelopes,
            state_updates,
            need_msg_ids: Vec::new(),
        })
    }

    pub fn register_webhook(&self, cfg: &WebhookConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec(cfg).map_err(|e| format!("serialize webhook error: {e}"))?;
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        {
            let mut tbl = write_txn.open_table(WEBHOOKS_TABLE).map_err(redb_err)?;
            tbl.insert(cfg.hook_token.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
        }
        write_txn.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_webhook(&self, hook_token: &str) -> Result<Option<WebhookConfig>, String> {
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let tbl = read_txn.open_table(WEBHOOKS_TABLE).map_err(redb_err)?;
        let Some(guard) = tbl.get(hook_token).map_err(redb_err)? else {
            return Ok(None);
        };
        let cfg: WebhookConfig = serde_json::from_slice(guard.value())
            .map_err(|e| format!("corrupt webhook config: {e}"))?;
        Ok(Some(cfg))
    }

    pub fn init_bundle_upload(&self, meta: BundleMeta) -> Result<BundleInitOutcome, String> {
        sanitize_bundle_id(&meta.bundle_id)?;
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        let already = {
            let mut tbl = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
            let existing_raw = tbl
                .get(meta.bundle_id.as_str())
                .map_err(redb_err)?
                .map(|g| g.value().to_vec());

            let existing_meta = existing_raw
                .and_then(|raw| serde_json::from_slice::<BundleMeta>(&raw).ok());

            let mut already_exists = false;
            if let Some(existing) = existing_meta {
                if existing.completed {
                    let same_hash = ct_eq(
                        existing.bundle_sha256.trim().to_ascii_lowercase().as_bytes(),
                        meta.bundle_sha256.trim().to_ascii_lowercase().as_bytes(),
                    );
                    if !same_hash {
                        return Err(format!(
                            "BUNDLE_CONFLICT: bundle_id '{}' already finalized with different sha256",
                            meta.bundle_id
                        ));
                    }
                    if self.bundle_bin_path(&meta.bundle_id).exists() {
                        already_exists = true;
                    }
                }
            }

            if !already_exists {
                let bytes = serde_json::to_vec(&meta)
                    .map_err(|e| format!("serialize bundle meta error: {e}"))?;
                tbl.insert(meta.bundle_id.as_str(), bytes.as_slice())
                    .map_err(redb_err)?;
            }
            already_exists
        };
        write_txn.commit().map_err(redb_err)?;

        if already {
            return Ok(BundleInitOutcome::AlreadyExists);
        }

        let part_path = self.bundle_part_path(&meta.bundle_id);
        File::create(&part_path)
            .map_err(|e| format!("failed to create bundle part '{}': {e}", part_path.display()))?;
        Ok(BundleInitOutcome::ReadyToStream)
    }

    pub fn write_bundle_chunk(
        &self,
        bundle_id: &str,
        offset: u64,
        chunk: &[u8],
    ) -> Result<(), String> {
        sanitize_bundle_id(bundle_id)?;
        let meta = self
            .get_bundle_meta(bundle_id)?
            .ok_or_else(|| format!("unknown bundle_id '{bundle_id}'"))?;
        if meta.completed {
            return Err("bundle already finalized".to_string());
        }
        let end = offset
            .checked_add(chunk.len() as u64)
            .ok_or("bundle chunk offset overflow")?;
        if end > meta.total_bytes {
            return Err(format!(
                "bundle chunk exceeds declared total_bytes ({end} > {})",
                meta.total_bytes
            ));
        }

        let part_path = self.bundle_part_path(bundle_id);
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| format!("failed to open bundle part '{}': {e}", part_path.display()))?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("bundle part seek failed: {e}"))?;
        file.write_all(chunk)
            .map_err(|e| format!("bundle part write failed: {e}"))?;
        Ok(())
    }

    pub fn finalize_bundle_upload(&self, bundle_id: &str) -> Result<BundleMeta, String> {
        sanitize_bundle_id(bundle_id)?;
        let mut meta = self
            .get_bundle_meta(bundle_id)?
            .ok_or_else(|| format!("unknown bundle_id '{bundle_id}'"))?;
        if meta.completed && self.bundle_bin_path(bundle_id).exists() {
            return Ok(meta);
        }

        let part_path = self.bundle_part_path(bundle_id);
        let mut file = File::open(&part_path)
            .map_err(|e| format!("bundle part missing '{}': {e}", part_path.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; BUNDLE_CHUNK_BYTES];
        let mut actual_bytes = 0u64;

        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("bundle part read failed: {e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            actual_bytes += n as u64;
        }
        drop(file);

        if actual_bytes != meta.total_bytes {
            let _ = fs::remove_file(&part_path);
            return Err(format!(
                "BUNDLE_SIZE_MISMATCH: expected {}, got {actual_bytes}",
                meta.total_bytes
            ));
        }

        let actual_sha256 = hex::encode(hasher.finalize());
        if !ct_eq(
            actual_sha256.as_bytes(),
            meta.bundle_sha256.trim().to_ascii_lowercase().as_bytes(),
        ) {
            let _ = fs::remove_file(&part_path);
            return Err(format!(
                "BUNDLE_HASH_MISMATCH: expected {}, got {actual_sha256}",
                meta.bundle_sha256
            ));
        }

        let bin_path = self.bundle_bin_path(bundle_id);
        if bin_path.exists() {
            let _ = fs::remove_file(&bin_path);
        }
        fs::rename(&part_path, &bin_path).map_err(|e| {
            format!(
                "failed to promote bundle '{}' -> '{}': {e}",
                part_path.display(),
                bin_path.display()
            )
        })?;

        meta.bundle_sha256 = actual_sha256;
        meta.completed = true;
        let bytes =
            serde_json::to_vec(&meta).map_err(|e| format!("serialize bundle meta error: {e}"))?;
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        {
            let mut tbl = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
            tbl.insert(bundle_id, bytes.as_slice()).map_err(redb_err)?;
        }
        write_txn.commit().map_err(redb_err)?;
        self.refresh_cached_free_bytes();
        Ok(meta)
    }

    pub fn get_bundle_meta(&self, bundle_id: &str) -> Result<Option<BundleMeta>, String> {
        sanitize_bundle_id(bundle_id)?;
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let tbl = read_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
        let Some(guard) = tbl.get(bundle_id).map_err(redb_err)? else {
            return Ok(None);
        };
        let meta: BundleMeta = serde_json::from_slice(guard.value())
            .map_err(|e| format!("corrupt bundle meta: {e}"))?;
        Ok(Some(meta))
    }

    pub fn get_completed_bundle(
        &self,
        bundle_id: &str,
    ) -> Result<Option<(BundleMeta, PathBuf)>, String> {
        let Some(meta) = self.get_bundle_meta(bundle_id)? else {
            return Ok(None);
        };
        if !meta.completed {
            return Ok(None);
        }
        let path = self.bundle_bin_path(bundle_id);
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some((meta, path)))
    }

    pub fn ack_bundle_release(
        &self,
        bundle_id: &str,
        receiver_peer: &str,
    ) -> Result<BundleReleaseOutcome, String> {
        sanitize_bundle_id(bundle_id)?;
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut tbl = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
            let existing = tbl
                .get(bundle_id)
                .map_err(redb_err)?
                .map(|g| g.value().to_vec());
            let Some(raw) = existing else {
                return Ok(BundleReleaseOutcome::NotFound);
            };
            let mut meta: BundleMeta = serde_json::from_slice(&raw)
                .map_err(|e| format!("corrupt bundle meta: {e}"))?;

            let is_expected = meta.expected_receivers.iter().any(|r| r == receiver_peer);
            if is_expected && !meta.acked_receivers.iter().any(|r| r == receiver_peer) {
                meta.acked_receivers.push(receiver_peer.to_string());
            }

            let all_acked = !meta.expected_receivers.is_empty()
                && meta
                    .expected_receivers
                    .iter()
                    .all(|exp| meta.acked_receivers.iter().any(|ack| ack == exp));

            if all_acked {
                tbl.remove(bundle_id).map_err(redb_err)?;
                BundleReleaseOutcome::Released
            } else {
                let remaining = meta
                    .expected_receivers
                    .iter()
                    .filter(|exp| !meta.acked_receivers.iter().any(|ack| ack == *exp))
                    .count();
                let bytes = serde_json::to_vec(&meta)
                    .map_err(|e| format!("serialize bundle meta error: {e}"))?;
                tbl.insert(bundle_id, bytes.as_slice()).map_err(redb_err)?;
                BundleReleaseOutcome::Acked { remaining }
            }
        };
        write_txn.commit().map_err(redb_err)?;

        if outcome == BundleReleaseOutcome::Released {
            self.delete_bundle_files(bundle_id);
            self.refresh_cached_free_bytes();
        }
        Ok(outcome)
    }

    /// Lists all non-expired envelopes that are not definitively settled, plus all state tracks
    /// and all completed unreleased bundles for drain handoff to a replacement node.
    pub fn list_unsettled_for_drain(
        &self,
        now_ms: i64,
    ) -> Result<
        (
            Vec<RelayEnvelope>,
            Vec<StateTrackUpdate>,
            Vec<(BundleMeta, PathBuf)>,
        ),
        String,
    > {
        let max_ttl_ms = ttl_days_to_ms(self.ttl_days);
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
        let states_tbl = read_txn.open_table(STATES_TABLE).map_err(redb_err)?;
        let bundles_tbl = read_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;

        let mut all_states = Vec::new();
        let mut settled_by_msg: BTreeMap<String, Vec<String>> = BTreeMap::new();
        {
            let iter = states_tbl.iter().map_err(redb_err)?;
            for item in iter {
                let (_, v_guard) = item.map_err(redb_err)?;
                if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(v_guard.value()) {
                    if st.stage >= 5
                        && matches!(st.result.as_deref(), Some("done") | Some("failed"))
                    {
                        settled_by_msg
                            .entry(st.msg_id.clone())
                            .or_default()
                            .push(st.reporter_peer.clone());
                    }
                    all_states.push(st);
                }
            }
        }

        let mut envelopes = Vec::new();
        {
            let iter = env_tbl.iter().map_err(redb_err)?;
            for item in iter {
                let (_, v_guard) = item.map_err(redb_err)?;
                if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(v_guard.value()) {
                    if is_envelope_expired(&env, now_ms, max_ttl_ms) {
                        continue;
                    }
                    // Logical groups (L_*) may have multiple receivers, so always hand them off.
                    // Direct machine/peer entities are settled once target_entity (or target_entity#localMsgId)
                    // reaches stage 5 done/failed.
                    let is_group = env.target_entity.starts_with("L_")
                        || env.target_entity.starts_with("dm:")
                        || env.target_entity.starts_with("room:")
                        || env.target_entity.starts_with("u:");
                    let target_prefix = format!("{}#", env.target_entity);
                    let is_settled = !is_group
                        && settled_by_msg
                            .get(&env.msg_id)
                            .map(|reporters| {
                                reporters.iter().any(|rp| {
                                    rp == &env.target_entity || rp.starts_with(&target_prefix)
                                })
                            })
                            .unwrap_or(false);
                    if !is_settled {
                        envelopes.push(env);
                    }
                }
            }
        }

        let mut bundles = Vec::new();
        {
            let iter = bundles_tbl.iter().map_err(redb_err)?;
            for item in iter {
                let (_, v_guard) = item.map_err(redb_err)?;
                if let Ok(meta) = serde_json::from_slice::<BundleMeta>(v_guard.value()) {
                    if !meta.completed {
                        continue;
                    }
                    let bundle_ttl_ms = ttl_sec_to_ms(meta.ttl_sec);
                    if bundle_ttl_ms > 0 && now_ms.saturating_sub(meta.created_at_ms) > bundle_ttl_ms
                    {
                        continue;
                    }
                    let bin_path = self.bundle_bin_path(&meta.bundle_id);
                    if bin_path.exists() {
                        bundles.push((meta, bin_path));
                    }
                }
            }
        }

        Ok((envelopes, all_states, bundles))
    }

    pub fn stats(&self) -> Result<StorageStats, String> {
        let db = self.db.read().map_err(lock_err)?;
        let read_txn = db.begin_read().map_err(redb_err)?;
        let meta_tbl = read_txn.open_table(META_TABLE).map_err(redb_err)?;
        let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
        let bundles_tbl = read_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;

        let stored_messages = env_tbl.len().map_err(redb_err)?;
        let stored_bundles = bundles_tbl.len().map_err(redb_err)?;
        let node_seq = read_node_seq_from_read_table(&meta_tbl)?;
        drop(bundles_tbl);
        drop(env_tbl);
        drop(meta_tbl);
        drop(read_txn);
        drop(db);

        let (db_bytes, bundle_bytes, total_disk_bytes, free_bytes) =
            self.refresh_cached_free_bytes();

        Ok(StorageStats {
            stored_messages,
            stored_bundles,
            bundle_bytes,
            db_bytes,
            total_disk_bytes,
            free_bytes,
            node_seq,
        })
    }

    fn delete_envelopes_batch_cas(
        &self,
        batch: &[(u64, String, String)],
        counter: &mut u64,
    ) -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }
        let db = self.db.read().map_err(lock_err)?;
        let write_txn = db.begin_write().map_err(redb_err)?;
        {
            let mut env_tbl = write_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
            let mut msg_idx = write_txn.open_table(MSG_ID_TO_SEQ).map_err(redb_err)?;
            let mut dedupe_tbl = write_txn.open_table(DEDUPE_TABLE).map_err(redb_err)?;
            let mut states_tbl = write_txn.open_table(STATES_TABLE).map_err(redb_err)?;
            for (seq, mid, dk) in batch {
                if env_tbl.remove(*seq).map_err(redb_err)?.is_some() {
                    *counter += 1;
                }
                let msg_idx_matches = msg_idx
                    .get(mid.as_str())
                    .map_err(redb_err)?
                    .map(|g| g.value() == *seq)
                    .unwrap_or(false);
                if msg_idx_matches {
                    let _ = msg_idx.remove(mid.as_str()).map_err(redb_err)?;
                }
                if !dk.is_empty() {
                    let dedupe_matches = dedupe_tbl
                        .get(dk.as_str())
                        .map_err(redb_err)?
                        .and_then(|g| serde_json::from_slice::<DedupeRecord>(g.value()).ok())
                        .map(|rec| rec.node_seq == *seq)
                        .unwrap_or(false);
                    if dedupe_matches {
                        let _ = dedupe_tbl.remove(dk.as_str()).map_err(redb_err)?;
                    }
                }
                // Delete STATES_TABLE rows for `mid` inside the SAME write_txn only if no newer seq owns `mid`.
                if msg_idx.get(mid.as_str()).map_err(redb_err)?.is_none() {
                    let prefix = format!("{mid}\0");
                    let mut sks = Vec::new();
                    {
                        let range_iter = states_tbl.range(prefix.as_str()..).map_err(redb_err)?;
                        for item in range_iter {
                            let (k_guard, _) = item.map_err(redb_err)?;
                            let k = k_guard.value();
                            if !k.starts_with(prefix.as_str()) {
                                break;
                            }
                            sks.push(k.to_string());
                        }
                    }
                    for sk in sks {
                        let _ = states_tbl.remove(sk.as_str()).map_err(redb_err)?;
                    }
                }
            }
        }
        write_txn.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn run_gc(&self, now_ms: i64) -> Result<GcReport, String> {
        self.run_gc_with_compact_thresholds(
            now_ms,
            COMPACT_MIN_FILE_BYTES,
            COMPACT_HEADROOM_BYTES,
            COMPACT_MIN_INTERVAL_MS,
        )
    }

    pub fn run_gc_with_compact_thresholds(
        &self,
        now_ms: i64,
        compact_min_file_bytes: u64,
        compact_headroom_bytes: u64,
        compact_min_interval_ms: i64,
    ) -> Result<GcReport, String> {
        if self
            .gc_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(GcReport::default());
        }
        let _gc_guard = GcRunningGuard(&self.gc_running);

        let mut report = GcReport::default();
        let max_ttl_ms = ttl_days_to_ms(self.ttl_days);
        let mut logical_live_bytes: u64 = 0;

        // Phase 1: Cursor-paginated read-only scan -> bounded CAS write batches (zero write lock during scan,
        // bounded RAM under MemoryMax=256M, and zero TOCTOU race with concurrent store_envelope).
        let mut cursor_next_seq: u64 = 0;
        loop {
            let mut page_expired: Vec<(u64, String, String)> = Vec::new();
            let mut last_seen_seq: Option<u64> = None;
            let mut hit_page_cap = false;
            {
                let db = self.db.read().map_err(lock_err)?;
                let read_txn = db.begin_read().map_err(redb_err)?;
                let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
                for item in env_tbl.range(cursor_next_seq..).map_err(redb_err)? {
                    let (seq_guard, val_guard) = item.map_err(redb_err)?;
                    let seq = seq_guard.value();
                    last_seen_seq = Some(seq);
                    let raw = val_guard.value();
                    if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(raw) {
                        if is_envelope_expired(&env, now_ms, max_ttl_ms) {
                            let dk = if env.dedupe_key.is_empty() {
                                String::new()
                            } else {
                                dedupe_key(&env.from_peer, &env.dedupe_key)
                            };
                            page_expired.push((seq, env.msg_id, dk));
                            if page_expired.len() >= GC_SCAN_PAGE_SIZE {
                                hit_page_cap = true;
                                break;
                            }
                        } else {
                            logical_live_bytes = logical_live_bytes.saturating_add(raw.len() as u64);
                        }
                    }
                }
            }

            for chunk in page_expired.chunks(GC_DELETE_BATCH_SIZE) {
                self.delete_envelopes_batch_cas(chunk, &mut report.expired_messages)?;
            }

            if !hit_page_cap {
                break;
            }
            match last_seen_seq.and_then(|s| s.checked_add(1)) {
                Some(next) => cursor_next_seq = next,
                None => break,
            }
        }

        // Phase 1b: Expired bundles (re-verify expiry inside write_txn to prevent TOCTOU on re-upload).
        let mut expired_bundles: Vec<String> = Vec::new();
        {
            let db = self.db.read().map_err(lock_err)?;
            let read_txn = db.begin_read().map_err(redb_err)?;
            let bundles_tbl = read_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
            for item in bundles_tbl.iter().map_err(redb_err)? {
                let (k_guard, v_guard) = item.map_err(redb_err)?;
                if let Ok(meta) = serde_json::from_slice::<BundleMeta>(v_guard.value()) {
                    let ttl_ms = ttl_sec_to_ms(meta.ttl_sec);
                    if ttl_ms > 0 && now_ms.saturating_sub(meta.created_at_ms) > ttl_ms {
                        expired_bundles.push(k_guard.value().to_string());
                    }
                }
            }
        }
        let mut bundles_to_delete_files = Vec::new();
        if !expired_bundles.is_empty() {
            let db = self.db.read().map_err(lock_err)?;
            let write_txn = db.begin_write().map_err(redb_err)?;
            {
                let mut bundles_tbl = write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
                for bid in &expired_bundles {
                    let still_expired = bundles_tbl
                        .get(bid.as_str())
                        .map_err(redb_err)?
                        .and_then(|g| serde_json::from_slice::<BundleMeta>(g.value()).ok())
                        .map(|meta| {
                            let ttl_ms = ttl_sec_to_ms(meta.ttl_sec);
                            ttl_ms > 0 && now_ms.saturating_sub(meta.created_at_ms) > ttl_ms
                        })
                        .unwrap_or(false);
                    if still_expired && bundles_tbl.remove(bid.as_str()).map_err(redb_err)?.is_some() {
                        bundles_to_delete_files.push(bid.clone());
                        report.expired_bundles += 1;
                    }
                }
            }
            write_txn.commit().map_err(redb_err)?;
        }
        for bid in bundles_to_delete_files {
            self.delete_bundle_files(&bid);
        }

        // Remove stale orphan .part files older than 1 hour.
        if let Ok(entries) = fs::read_dir(&self.bundles_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) == Some("part") {
                    if let Ok(meta) = entry.metadata() {
                        if let Ok(modified) = meta.modified() {
                            if modified.elapsed().unwrap_or_default() > Duration::from_secs(3600) {
                                let _ = fs::remove_file(&path);
                            }
                        }
                    }
                }
            }
        }

        // Phase 2: Reclaim dead physical redb pages BEFORE disk watermark pruning so a bloated file
        // full of just-expired ephemeral frames shrinks safely instead of evicting live chat!
        let (db_bytes, bundle_bytes, total_before_compact, _) = self.refresh_cached_free_bytes();
        let over_watermark = total_before_compact > self.max_disk_bytes;
        let last_c = self.last_compact_ms.load(Ordering::Relaxed);
        let normal_interval_ok =
            last_c == 0 || now_ms.saturating_sub(last_c) >= compact_min_interval_ms;
        let emergency_cooldown = COMPACT_EMERGENCY_MIN_INTERVAL_MS.min(compact_min_interval_ms);
        let emergency_interval_ok =
            over_watermark && (last_c == 0 || now_ms.saturating_sub(last_c) >= emergency_cooldown);
        let bloated = db_bytes >= compact_min_file_bytes
            && db_bytes
                > logical_live_bytes
                    .saturating_mul(2)
                    .saturating_add(compact_headroom_bytes);
        let emergency_bloated =
            over_watermark && db_bytes > logical_live_bytes.saturating_add(4 * 1024 * 1024);

        if (normal_interval_ok && bloated) || (emergency_interval_ok && emergency_bloated) {
            let compact_guard = match self.compact_mutex.get() {
                Some(m) => match m.try_lock() {
                    Ok(g) => Some(g),
                    Err(_) => None,
                },
                None => None,
            };
            let have_mutex = self.compact_mutex.get().is_none() || compact_guard.is_some();
            if have_mutex {
                let _compact_guard = compact_guard;
                for attempt in 0..3 {
                    if let Ok(mut w_db) = self.db.try_write() {
                        let t0 = Instant::now();
                        match w_db.compact() {
                            Ok(did) => {
                                report.compacted = did;
                                self.last_compact_ms.store(now_ms, Ordering::Relaxed);
                                let after_bytes =
                                    fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);
                                eprintln!(
                                    "[cat-relay-server] relay_db_compact node={} compacted={} before_bytes={} after_bytes={} live_bytes={} elapsed_ms={}",
                                    self.node_id,
                                    did,
                                    db_bytes,
                                    after_bytes,
                                    logical_live_bytes,
                                    t0.elapsed().as_millis(),
                                );
                            }
                            Err(e) => {
                                // Apply cooldown on failure too to prevent 60s compact retry storms.
                                self.last_compact_ms.store(now_ms, Ordering::Relaxed);
                                eprintln!(
                                    "[cat-relay-server] relay_db_compact_failed node={} before_bytes={} elapsed_ms={} err={}",
                                    self.node_id,
                                    db_bytes,
                                    t0.elapsed().as_millis(),
                                    e,
                                );
                            }
                        }
                        break;
                    }
                    if attempt < 2 {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
        }

        // Phase 3: Re-check real physical disk usage AFTER compact; prune oldest bundles/envelopes only if still over budget.
        let (_, _, total_after_compact, _) = self.refresh_cached_free_bytes();
        let _ = bundle_bytes;
        if total_after_compact > self.max_disk_bytes {
            let target_bytes = (self.max_disk_bytes * 9) / 10;
            let mut bytes_to_free = total_after_compact.saturating_sub(target_bytes);

            let mut pruned_bundles: Vec<(String, i64)> = Vec::new();
            let mut pruned_envs: Vec<(u64, String, String)> = Vec::new();
            {
                let db = self.db.read().map_err(lock_err)?;
                let read_txn = db.begin_read().map_err(redb_err)?;
                let bundles_tbl = read_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
                let mut bundles: Vec<(i64, String, u64)> = Vec::new();
                for item in bundles_tbl.iter().map_err(redb_err)? {
                    let (k_guard, v_guard) = item.map_err(redb_err)?;
                    if let Ok(meta) = serde_json::from_slice::<BundleMeta>(v_guard.value()) {
                        bundles.push((
                            meta.created_at_ms,
                            k_guard.value().to_string(),
                            meta.total_bytes,
                        ));
                    }
                }
                bundles.sort_by_key(|(ts, _, _)| *ts);
                for (created_at_ms, bid, sz) in bundles {
                    if bytes_to_free == 0 {
                        break;
                    }
                    pruned_bundles.push((bid, created_at_ms));
                    bytes_to_free = bytes_to_free.saturating_sub(sz);
                }

                // If still over budget, deterministically evict oldest envelopes (delivered first)
                if bytes_to_free > 0 {
                    let env_tbl = read_txn.open_table(ENVELOPES_BY_SEQ).map_err(redb_err)?;
                    let states_tbl = read_txn.open_table(STATES_TABLE).map_err(redb_err)?;
                    let mut delivered_msgs: BTreeSet<String> = BTreeSet::new();
                    for item in states_tbl.iter().map_err(redb_err)? {
                        let (_, v_guard) = item.map_err(redb_err)?;
                        if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(v_guard.value())
                        {
                            if st.stage >= 4 {
                                delivered_msgs.insert(st.msg_id);
                            }
                        }
                    }

                    let mut candidates: Vec<(u8, u64, String, String, u64)> = Vec::new();
                    for item in env_tbl.iter().map_err(redb_err)? {
                        let (seq_guard, val_guard) = item.map_err(redb_err)?;
                        let sz = val_guard.value().len() as u64;
                        if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(val_guard.value())
                        {
                            let prio = if delivered_msgs.contains(&env.msg_id) {
                                0
                            } else {
                                1
                            };
                            let dk = if env.dedupe_key.is_empty() {
                                String::new()
                            } else {
                                dedupe_key(&env.from_peer, &env.dedupe_key)
                            };
                            candidates.push((prio, seq_guard.value(), env.msg_id, dk, sz));
                        }
                    }
                    candidates.sort_by_key(|(prio, seq, _, _, _)| (*prio, *seq));

                    for (_, seq, mid, dk, sz) in candidates {
                        if bytes_to_free == 0 {
                            break;
                        }
                        pruned_envs.push((seq, mid, dk));
                        bytes_to_free = bytes_to_free.saturating_sub(sz.max(256));
                    }
                }
            }

            if !pruned_bundles.is_empty() {
                let mut actually_pruned_files = Vec::new();
                let db = self.db.read().map_err(lock_err)?;
                let write_txn = db.begin_write().map_err(redb_err)?;
                {
                    let mut bundles_tbl =
                        write_txn.open_table(BUNDLES_META_TABLE).map_err(redb_err)?;
                    for (bid, expected_created_at) in &pruned_bundles {
                        let matches = bundles_tbl
                            .get(bid.as_str())
                            .map_err(redb_err)?
                            .and_then(|g| serde_json::from_slice::<BundleMeta>(g.value()).ok())
                            .map(|meta| meta.created_at_ms == *expected_created_at)
                            .unwrap_or(false);
                        if matches && bundles_tbl.remove(bid.as_str()).map_err(redb_err)?.is_some() {
                            report.pruned_bundles += 1;
                            actually_pruned_files.push(bid.clone());
                        }
                    }
                }
                write_txn.commit().map_err(redb_err)?;
                for bid in actually_pruned_files {
                    self.delete_bundle_files(&bid);
                }
            }

            for chunk in pruned_envs.chunks(GC_DELETE_BATCH_SIZE) {
                self.delete_envelopes_batch_cas(chunk, &mut report.pruned_messages)?;
            }
        }

        self.refresh_cached_free_bytes();
        Ok(report)
    }

    fn bundle_part_path(&self, bundle_id: &str) -> PathBuf {
        self.bundles_dir.join(format!("{bundle_id}.part"))
    }

    fn bundle_bin_path(&self, bundle_id: &str) -> PathBuf {
        self.bundles_dir.join(format!("{bundle_id}.bin"))
    }

    fn delete_bundle_files(&self, bundle_id: &str) {
        let _ = fs::remove_file(self.bundle_part_path(bundle_id));
        let _ = fs::remove_file(self.bundle_bin_path(bundle_id));
    }
}

pub fn sanitize_bundle_id(bundle_id: &str) -> Result<(), String> {
    if bundle_id.is_empty() || bundle_id.len() > 128 {
        return Err("bundle_id length must be 1..=128".to_string());
    }
    if bundle_id == "." || bundle_id == ".." || bundle_id.contains("..") || bundle_id.ends_with('.')
    {
        return Err("bundle_id contains disallowed path traversal sequence".to_string());
    }
    if !bundle_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("bundle_id contains disallowed characters".to_string());
    }
    let stem = bundle_id
        .split('.')
        .next()
        .unwrap_or(bundle_id)
        .to_ascii_uppercase();
    if is_windows_reserved_device_name(&stem) {
        return Err(format!(
            "bundle_id uses reserved Windows device name '{stem}'"
        ));
    }
    Ok(())
}

fn is_windows_reserved_device_name(upper_stem: &str) -> bool {
    matches!(
        upper_stem,
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn should_advance_state(cur: &StateTrackUpdate, next: &StateTrackUpdate) -> bool {
    if next.stage > cur.stage {
        return true;
    }
    if next.stage < cur.stage {
        return false;
    }
    let cur_final = matches!(cur.result.as_deref(), Some("done") | Some("failed"));
    let next_processing = matches!(next.result.as_deref(), Some("processing"));
    if cur_final && next_processing {
        return false;
    }
    if next.ack_seq > cur.ack_seq {
        return true;
    }
    // Allow transitioning stage 5 processing -> done/failed even at the same ack_seq.
    next.stage == 5
        && matches!(cur.result.as_deref(), Some("processing") | None)
        && matches!(next.result.as_deref(), Some("done") | Some("failed"))
        && next.ack_seq >= cur.ack_seq
}

const MAX_TTL_SEC: u64 = 30 * 86_400;

fn ttl_sec_to_ms(ttl_sec: u64) -> i64 {
    (ttl_sec.min(MAX_TTL_SEC) as i64).saturating_mul(1000)
}

fn ttl_days_to_ms(ttl_days: u64) -> i64 {
    (ttl_days.min(3650) as i64).saturating_mul(86_400_000)
}

fn is_ephemeral_control_envelope(env: &RelayEnvelope) -> bool {
    env.origin_kind == "system_control"
        || env.target_entity == "L_catlink_rpc"
        || env.target_entity.starts_with("L_catlink_rpc:")
}

fn is_envelope_expired(env: &RelayEnvelope, now_ms: i64, max_ttl_ms: i64) -> bool {
    let mut cap_ms = max_ttl_ms;
    if is_ephemeral_control_envelope(env) {
        cap_ms = cap_ms.min(EPHEMERAL_CONTROL_MAX_TTL_MS);
    }
    let env_ttl_ms = if env.ttl_sec > 0 {
        ttl_sec_to_ms(env.ttl_sec).min(cap_ms)
    } else {
        cap_ms
    };
    now_ms.saturating_sub(env.created_at_ms) > env_ttl_ms
}

fn normalize_xor_hex(s: &str) -> String {
    let trimmed = s.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        "0".repeat(64)
    } else {
        trimmed
    }
}

fn dedupe_key(from_peer: &str, key: &str) -> String {
    format!("{from_peer}\0{key}")
}

fn state_key(msg_id: &str, reporter_peer: &str) -> String {
    format!("{msg_id}\0{reporter_peer}")
}

fn tombstone_key(kind: &str, target_id: &str) -> String {
    format!("{kind}\0{target_id}")
}

fn read_node_seq_from_table(table: &redb::Table<&str, &[u8]>) -> Result<u64, String> {
    if let Some(guard) = table.get(META_KEY_NODE_SEQ).map_err(redb_err)? {
        let bytes = guard.value();
        if bytes.len() == 8 {
            return Ok(u64::from_be_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]));
        }
    }
    Ok(0)
}

fn read_node_seq_from_read_table(table: &redb::ReadOnlyTable<&str, &[u8]>) -> Result<u64, String> {
    if let Some(guard) = table.get(META_KEY_NODE_SEQ).map_err(redb_err)? {
        let bytes = guard.value();
        if bytes.len() == 8 {
            return Ok(u64::from_be_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]));
        }
    }
    Ok(0)
}

fn collect_tombstones_from_table<T: ReadableTable<&'static str, &'static [u8]>>(
    table: &T,
) -> Result<Vec<TombstoneRecord>, String> {
    let mut list = Vec::new();
    let iter = table.iter().map_err(redb_err)?;
    for item in iter {
        let (_, v_guard) = item.map_err(redb_err)?;
        if let Ok(rec) = serde_json::from_slice::<TombstoneRecord>(v_guard.value()) {
            list.push(rec);
        }
    }
    list.sort_by(|a, b| {
        (&a.kind, &a.target_id, a.deleted_at_ms).cmp(&(&b.kind, &b.target_id, b.deleted_at_ms))
    });
    Ok(list)
}

fn dir_total_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
}

fn lock_err<E: std::fmt::Display>(e: E) -> String {
    format!("storage lock error: {e}")
}

fn redb_err<E: std::fmt::Display>(e: E) -> String {
    format!("redb error: {e}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{random_hex, sha256_hex};
    use crate::protocol::{now_ms, BucketSummary};

    fn sample_env(msg_id: &str, dedupe: &str, target: &str, created_at_ms: i64) -> RelayEnvelope {
        RelayEnvelope {
            req_id: format!("req_{msg_id}"),
            msg_id: msg_id.to_string(),
            dedupe_key: dedupe.to_string(),
            from_peer: "M_dev".to_string(),
            from_machine: "development".to_string(),
            target_entity: target.to_string(),
            origin_kind: "agent_peer".to_string(),
            external_event_id: None,
            created_at_ms,
            ttl_sec: 604_800,
            compression: "none".to_string(),
            nonce_hex: "0".repeat(24),
            ciphertext_b64: "AAAA".to_string(),
            plain_sha256: sha256_hex(msg_id.as_bytes()),
            backfill: false,
            drain_handoff: false,
            node_id: None,
            node_seq: 0,
            access_token: None,
            from_uid: None,
            enc_scheme: None,
            key_epoch: None,
            key_id: None,
            msg_salt_hex: None,
            sender_device_cert: None,
            sender_sig_hex: None,
            eph_x25519_pk: None,
        }
    }

    #[test]
    fn dedupe_state_monotonic_tombstone_and_range_sync() {
        let dir = std::env::temp_dir().join(format!("cat-relay-store-test-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-1", 7, 128).unwrap();
        let now = now_ms();

        // Store + dedupe
        let e1 = sample_env("msg_1", "dk_1", "M_train", now - 1000);
        match store.store_envelope(e1.clone()).unwrap() {
            StoreEnvelopeOutcome::Stored(s) => assert_eq!(s.node_seq, 1),
            other => panic!("expected Stored, got {other:?}"),
        }
        match store.store_envelope(e1.clone()).unwrap() {
            StoreEnvelopeOutcome::Duplicate { node_seq, .. } => assert_eq!(node_seq, 1),
            other => panic!("expected Duplicate, got {other:?}"),
        }
        // Same (from_peer, dedupe_key) with new msg_id still deduplicates
        let e1_dup = sample_env("msg_1_retry", "dk_1", "M_train", now - 900);
        match store.store_envelope(e1_dup).unwrap() {
            StoreEnvelopeOutcome::Duplicate { msg_id, node_seq } => {
                assert_eq!(msg_id, "msg_1");
                assert_eq!(node_seq, 1);
            }
            other => panic!("expected Duplicate, got {other:?}"),
        }

        // Monotonic state track partial order
        let mut st = StateTrackUpdate {
            msg_id: "msg_1".to_string(),
            target_entity: "M_train".to_string(),
            from_peer: "M_dev".to_string(),
            reporter_peer: "M_train".to_string(),
            stage: 3,
            ack_seq: 1,
            result: None,
            note: None,
            meta: serde_json::json!({}),
            updated_at_ms: now,
        };
        assert!(store.upsert_state_track(&st).unwrap());
        st.stage = 2; // downgrade rejected
        assert!(!store.upsert_state_track(&st).unwrap());
        st.stage = 5;
        st.ack_seq = 2;
        st.result = Some("done".to_string());
        assert!(store.upsert_state_track(&st).unwrap());
        st.ack_seq = 3;
        st.result = Some("processing".to_string()); // done -> processing rejected
        assert!(!store.upsert_state_track(&st).unwrap());

        // Range sync exact match
        let bid = (now - 1000).div_euclid(BUCKET_DURATION_MS);
        let d1 = compute_item_digest("msg_1", &e1.plain_sha256);
        let expected_state_xor = hex::encode(compute_state_digest(
            "msg_1",
            "M_train",
            5,
            2,
            Some("done"),
        ));
        let req_match = RangeSyncReq {
            req_id: "rs1".to_string(),
            phase: "summary".to_string(),
            entities: vec!["M_train".to_string()],
            tombstones: vec![],
            total_count: 1,
            total_xor_hex: hex::encode(d1),
            state_xor_hex: Some(expected_state_xor.clone()),
            buckets: vec![BucketSummary {
                bucket_id: bid,
                count: 1,
                xor_hex: hex::encode(d1),
            }],
            want_msg_ids: vec![],
            want_states_for: vec![],
            namespace: None,
        };
        let res = store.reconcile_summary(&req_match, now).unwrap();
        assert!(res.in_sync);
        assert_eq!(res.phase, "done");
        assert_eq!(
            res.server_state_xor_hex.as_deref(),
            Some(expected_state_xor.as_str())
        );
        assert!(res.state_updates.is_empty());

        // Same envelopes XOR, different state_xor_hex -> returns matched state_updates + server_state_xor_hex
        let mut req_state_diff = req_match.clone();
        req_state_diff.state_xor_hex = Some("0".repeat(64));
        let res_state_diff = store.reconcile_summary(&req_state_diff, now).unwrap();
        assert!(res_state_diff.in_sync);
        assert_eq!(res_state_diff.phase, "done");
        assert_eq!(
            res_state_diff.server_state_xor_hex.as_deref(),
            Some(expected_state_xor.as_str())
        );
        assert_eq!(res_state_diff.state_updates.len(), 1);
        assert_eq!(res_state_diff.state_updates[0].msg_id, "msg_1");
        assert_eq!(res_state_diff.state_updates[0].stage, 5);
        assert_eq!(res_state_diff.state_updates[0].result.as_deref(), Some("done"));

        // Tombstone deletes entity permanently
        let tombs = store
            .apply_tombstones(&[TombstoneRecord {
                kind: "entity".to_string(),
                target_id: "M_train".to_string(),
                deleted_at_ms: now,
            }])
            .unwrap();
        assert_eq!(tombs.len(), 1);
        assert_eq!(store.stats().unwrap().stored_messages, 0);
        match store
            .store_envelope(sample_env("msg_2", "dk_2", "M_train", now))
            .unwrap()
        {
            StoreEnvelopeOutcome::Tombstoned => {}
            other => panic!("expected Tombstoned, got {other:?}"),
        }

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_stream_verify_and_release() {
        let dir = std::env::temp_dir().join(format!("cat-relay-bundle-test-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-1", 7, 128).unwrap();
        let data = b"CATRELAY-PURE-DATA-V2\nhello-streaming-bundle-payload!";
        let sha = sha256_hex(data);

        let meta = BundleMeta {
            bundle_id: "bundle_test_1".to_string(),
            bundle_sha256: sha.clone(),
            total_bytes: data.len() as u64,
            target_entity: "L_group".to_string(),
            expected_receivers: vec!["M_a".to_string(), "M_b".to_string()],
            acked_receivers: vec![],
            created_at_ms: now_ms(),
            ttl_sec: 172_800,
            completed: false,
        };
        assert_eq!(
            store.init_bundle_upload(meta).unwrap(),
            BundleInitOutcome::ReadyToStream
        );
        store
            .write_bundle_chunk("bundle_test_1", 0, &data[..20])
            .unwrap();
        store
            .write_bundle_chunk("bundle_test_1", 20, &data[20..])
            .unwrap();
        let done = store.finalize_bundle_upload("bundle_test_1").unwrap();
        assert!(done.completed);
        assert_eq!(done.bundle_sha256, sha);

        let (_, bin_path) = store.get_completed_bundle("bundle_test_1").unwrap().unwrap();
        assert!(bin_path.exists());

        assert_eq!(
            store.ack_bundle_release("bundle_test_1", "M_a").unwrap(),
            BundleReleaseOutcome::Acked { remaining: 1 }
        );
        assert!(bin_path.exists());
        assert_eq!(
            store.ack_bundle_release("bundle_test_1", "M_b").unwrap(),
            BundleReleaseOutcome::Released
        );
        assert!(!bin_path.exists());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_conflict_windows_device_names_ttl_clamp_and_hash_suffix_settlement() {
        let dir = std::env::temp_dir().join(format!("cat-relay-harden-test-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-1", 7, 128).unwrap();
        let now = now_ms();

        // 1. Windows reserved device names rejected
        for bad_id in ["CON", "prn", "AUX.bin", "nul.txt", "com1", "COM9.dat", "lpt1", "foo."] {
            assert!(
                sanitize_bundle_id(bad_id).is_err(),
                "expected '{bad_id}' to be rejected"
            );
        }
        assert!(sanitize_bundle_id("console_bundle_1.bin").is_ok());

        // 2. Finalized bundle conflict rejected without truncating completed file
        let data1 = b"first-bundle-payload";
        let sha1 = sha256_hex(data1);
        let meta1 = BundleMeta {
            bundle_id: "bnd_conflict_1".to_string(),
            bundle_sha256: sha1.clone(),
            total_bytes: data1.len() as u64,
            target_entity: "L_files".to_string(),
            expected_receivers: vec!["M_a".to_string()],
            acked_receivers: vec![],
            created_at_ms: now,
            ttl_sec: u64::MAX, // huge TTL must clamp safely without negative overflow
            completed: false,
        };
        assert_eq!(
            store.init_bundle_upload(meta1.clone()).unwrap(),
            BundleInitOutcome::ReadyToStream
        );
        store.write_bundle_chunk("bnd_conflict_1", 0, data1).unwrap();
        store.finalize_bundle_upload("bnd_conflict_1").unwrap();

        // Same sha256 -> AlreadyExists
        assert_eq!(
            store.init_bundle_upload(meta1.clone()).unwrap(),
            BundleInitOutcome::AlreadyExists
        );

        // Different sha256 -> BUNDLE_CONFLICT error, original .bin untouched
        let mut meta_conflict = meta1;
        meta_conflict.bundle_sha256 = sha256_hex(b"different-payload");
        let err = store.init_bundle_upload(meta_conflict).unwrap_err();
        assert!(err.starts_with("BUNDLE_CONFLICT"), "unexpected err: {err}");
        let (loaded, bin_path) = store.get_completed_bundle("bnd_conflict_1").unwrap().unwrap();
        assert_eq!(loaded.bundle_sha256, sha1);
        assert_eq!(fs::read(&bin_path).unwrap(), data1);

        // 3. TTL u64::MAX clamp does not overflow to negative
        assert_eq!(ttl_sec_to_ms(u64::MAX), 30 * 86_400 * 1000);
        let mut env_max_ttl = sample_env("msg_max_ttl", "dk_max_ttl", "M_train", now - 1000);
        env_max_ttl.ttl_sec = u64::MAX;
        assert!(!is_envelope_expired(&env_max_ttl, now, ttl_days_to_ms(7)));

        // 4. list_unsettled_for_drain treats target_entity#localMsgId stage 5 done as settled
        let env_suffix = sample_env("msg_suffix_1", "dk_suf_1", "M_train", now - 500);
        store.store_envelope(env_suffix).unwrap();
        store
            .upsert_state_track(&StateTrackUpdate {
                msg_id: "msg_suffix_1".to_string(),
                target_entity: "M_train".to_string(),
                from_peer: "M_dev".to_string(),
                reporter_peer: "M_train#local_42".to_string(),
                stage: 5,
                ack_seq: 1,
                result: Some("done".to_string()),
                note: None,
                meta: serde_json::json!({}),
                updated_at_ms: now,
            })
            .unwrap();
        let (unsettled_envs, _, _) = store.list_unsettled_for_drain(now).unwrap();
        assert!(
            !unsettled_envs.iter().any(|e| e.msg_id == "msg_suffix_1"),
            "envelope settled via M_train#local_42 must not be handed off"
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v311_ephemeral_control_5min_ttl_gc_and_compact_shrinks_bloat() {
        let dir = std::env::temp_dir().join(format!("cat-relay-v311-gc-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-v311", 7, 128).unwrap();
        let now = now_ms();
        let ten_min_ago = now - 10 * 60 * 1000;
        let two_min_ago = now - 2 * 60 * 1000;

        // 1. Seed 2 genuine durable messages (10 minutes ago): chat + human_owner transfer tombstone
        let mut durable_chat = sample_env("msg_chat_keep", "dk_chat_keep", "P_owner", ten_min_ago);
        durable_chat.origin_kind = "agent_peer".to_string();
        durable_chat.ttl_sec = 604_800;
        store.store_envelope(durable_chat).unwrap();

        let mut durable_sync = sample_env(
            "msg_tdel_keep",
            "dk_tdel_keep",
            "L_catlink_owner_sync",
            ten_min_ago,
        );
        durable_sync.origin_kind = "human_owner".to_string();
        durable_sync.ttl_sec = 604_800;
        store.store_envelope(durable_sync).unwrap();

        // 2. Seed 1 fresh (2 min ago) system_control frame that must NOT expire yet
        let mut fresh_ctl = sample_env(
            "msg_ctl_fresh",
            "dk_ctl_fresh",
            "P_owner",
            two_min_ago,
        );
        fresh_ctl.origin_kind = "system_control".to_string();
        fresh_ctl.ttl_sec = 604_800;
        store.store_envelope(fresh_ctl).unwrap();

        // 3. Flood 400 oversized (>8 KiB) stale system_control & L_catlink_rpc frames (10 min ago, 7d ttl_sec)
        let big_cipher = "A".repeat(8192);
        for i in 0..400u32 {
            let mut env = sample_env(
                &format!("msg_ctl_old_{i}"),
                &format!("dk_ctl_old_{i}"),
                if i % 2 == 0 {
                    "L_catlink_rpc:development"
                } else {
                    "L_catlink_owner_sync"
                },
                ten_min_ago,
            );
            env.origin_kind = if i % 2 == 0 {
                "agent_peer".to_string() // even non-system_control on L_catlink_rpc* must cap at 5 min
            } else {
                "system_control".to_string()
            };
            env.ttl_sec = 604_800;
            env.ciphertext_b64 = big_cipher.clone();
            store.store_envelope(env).unwrap();
        }

        let before = store.stats().unwrap();
        assert_eq!(before.stored_messages, 403);
        assert!(
            before.db_bytes >= 2 * 1024 * 1024,
            "expected bloated redb >= 2 MiB, got {}",
            before.db_bytes
        );

        // 4. Run GC with lowered test compaction threshold -> must evict all 400 stale control frames,
        //    keep all 3 live frames, and physically shrink relay.redb via compact()!
        let report = store
            .run_gc_with_compact_thresholds(now, 1024 * 1024, 512 * 1024, 60_000)
            .unwrap();
        assert_eq!(report.expired_messages, 400);
        assert!(report.compacted, "relay.redb should compact after pruning 99% bloat");

        let after = store.stats().unwrap();
        assert_eq!(after.stored_messages, 3, "only durable chat, durable sync, and 2-min control remain");
        assert!(
            after.db_bytes < before.db_bytes / 2,
            "compacted db_bytes ({}) must be < half of before ({})",
            after.db_bytes,
            before.db_bytes
        );

        // Second GC with zero expired items must be a clean no-op without re-compacting
        let report2 = store
            .run_gc_with_compact_thresholds(now + 1000, 1024 * 1024, 512 * 1024, 60_000)
            .unwrap();
        assert_eq!(report2.expired_messages, 0);
        assert!(!report2.compacted);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v311_apply_tombstones_idempotent_fast_path_and_point_delete() {
        let dir = std::env::temp_dir().join(format!("cat-relay-v311-tomb-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-tomb", 7, 128).unwrap();
        let now = now_ms();

        store
            .store_envelope(sample_env("msg_keep_1", "dk_keep_1", "P_owner", now - 5000))
            .unwrap();
        store
            .store_envelope(sample_env("msg_kill_1", "dk_kill_1", "P_owner", now - 4000))
            .unwrap();
        store
            .upsert_state_track(&StateTrackUpdate {
                msg_id: "msg_kill_1".to_string(),
                target_entity: "P_owner".to_string(),
                from_peer: "M_dev".to_string(),
                reporter_peer: "P_train".to_string(),
                stage: 2,
                ack_seq: 1,
                result: None,
                note: None,
                meta: serde_json::json!({}),
                updated_at_ms: now - 3000,
            })
            .unwrap();

        // Empty incoming -> read-only fast path
        assert!(store.apply_tombstones(&[]).unwrap().is_empty());

        // New message tombstone -> O(log N) point delete removes msg_kill_1 + state, keeps msg_keep_1
        let tomb = vec![TombstoneRecord {
            kind: "message".to_string(),
            target_id: "msg_kill_1".to_string(),
            deleted_at_ms: now - 1000,
        }];
        let res1 = store.apply_tombstones(&tomb).unwrap();
        assert_eq!(res1.len(), 1);
        assert_eq!(store.stats().unwrap().stored_messages, 1);

        // Re-submitting identical tombstone hits read-only idempotent fast path
        let (res2, changed2) = store.apply_tombstones_checked(&tomb).unwrap();
        assert!(!changed2, "re-submitting identical tombstone must report changed=false");
        assert_eq!(res2.len(), 1);
        assert_eq!(res2[0].target_id, "msg_kill_1");
        assert_eq!(store.stats().unwrap().stored_messages, 1);

        // Tombstoned msg_id must reject state track resurrection
        assert!(!store
            .upsert_state_track(&StateTrackUpdate {
                msg_id: "msg_kill_1".to_string(),
                target_entity: "P_owner".to_string(),
                from_peer: "M_dev".to_string(),
                reporter_peer: "P_train".to_string(),
                stage: 5,
                ack_seq: 9,
                result: Some("done".to_string()),
                note: None,
                meta: serde_json::json!({}),
                updated_at_ms: now,
            })
            .unwrap());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v311_compact_runs_before_watermark_pruning_and_preserves_live_chat() {
        let dir = std::env::temp_dir().join(format!("cat-relay-v311-order-{}", random_hex(6)));
        // Tight 5 MiB disk budget so bloated 6 MiB redb exceeds max_disk_bytes BEFORE compact!
        let store = RelayStorage::open(&dir, "node-order", 7, 5).unwrap();
        let now = now_ms();
        let ten_min_ago = now - 10 * 60 * 1000;

        for i in 0..5u32 {
            let mut live = sample_env(&format!("msg_live_{i}"), &format!("dk_live_{i}"), "P_owner", now - 5000);
            live.origin_kind = "agent_peer".to_string();
            live.ttl_sec = 604_800;
            store.store_envelope(live).unwrap();
        }
        let big_cipher = "B".repeat(12_000);
        for i in 0..550u32 {
            let mut env = sample_env(
                &format!("msg_ephemeral_{i}"),
                &format!("dk_eph_{i}"),
                "L_catlink_rpc:development",
                ten_min_ago,
            );
            env.origin_kind = "system_control".to_string();
            env.ttl_sec = 604_800;
            env.ciphertext_b64 = big_cipher.clone();
            store.store_envelope(env).unwrap();
        }

        let before = store.stats().unwrap();
        assert!(
            before.db_bytes > store.max_disk_bytes(),
            "bloated db ({}) must exceed tight 5 MiB budget ({}) before GC",
            before.db_bytes,
            store.max_disk_bytes()
        );

        let report = store.run_gc(now).unwrap();
        assert_eq!(report.expired_messages, 550);
        assert!(report.compacted, "emergency compact must fire before watermark pruning");
        assert_eq!(
            report.pruned_messages, 0,
            "live chat messages must NOT be evicted once compact reclaims expired bloat!"
        );

        let after = store.stats().unwrap();
        assert_eq!(after.stored_messages, 5);
        assert!(after.db_bytes < store.max_disk_bytes());
        assert_eq!(store.cached_free_bytes(), after.free_bytes);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v311_gc_cas_protects_concurrently_reinserted_msg_id() {
        let dir = std::env::temp_dir().join(format!("cat-relay-v311-cas-{}", random_hex(6)));
        let store = RelayStorage::open(&dir, "node-cas", 7, 128).unwrap();
        let now = now_ms();

        let env = sample_env("msg_cas_1", "dk_cas_1", "P_owner", now - 1000);
        let new_seq = match store.store_envelope(env).unwrap() {
            StoreEnvelopeOutcome::Stored(s) => s.node_seq,
            other => panic!("expected Stored, got {other:?}"),
        };
        assert_eq!(new_seq, 1);
        store
            .upsert_state_track(&StateTrackUpdate {
                msg_id: "msg_cas_1".to_string(),
                target_entity: "P_owner".to_string(),
                from_peer: "M_dev".to_string(),
                reporter_peer: "P_phone".to_string(),
                stage: 4,
                ack_seq: 1,
                result: None,
                note: None,
                meta: serde_json::json!({}),
                updated_at_ms: now,
            })
            .unwrap();

        // Simulate stale read-phase snapshot trying to delete old seq=999 for the same msg_id & dedupe key
        let mut deleted = 0u64;
        let stale_dk = dedupe_key("M_dev", "dk_cas_1");
        store
            .delete_envelopes_batch_cas(&[(999, "msg_cas_1".to_string(), stale_dk)], &mut deleted)
            .unwrap();
        assert_eq!(deleted, 0);

        // Live seq=1, msg_idx, dedupe, and state track must all survive intact!
        assert_eq!(store.stats().unwrap().stored_messages, 1);
        assert_eq!(
            store.get_envelope_target_entity("msg_cas_1").unwrap().as_deref(),
            Some("P_owner")
        );
        match store
            .store_envelope(sample_env("msg_cas_dup", "dk_cas_1", "P_owner", now))
            .unwrap()
        {
            StoreEnvelopeOutcome::Duplicate { msg_id, node_seq } => {
                assert_eq!(msg_id, "msg_cas_1");
                assert_eq!(node_seq, 1);
            }
            other => panic!("expected Duplicate preserved by CAS, got {other:?}"),
        }

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }
}
