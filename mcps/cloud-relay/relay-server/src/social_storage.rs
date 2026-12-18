use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use redb::{Database, ReadableTable, ReadableTableMetadata, TableDefinition};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::crypto::{compute_item_digest, compute_state_digest, ct_eq, xor_in_place};
use crate::protocol::{
    RangeSyncReq, RangeSyncRes, RelayEnvelope, StateTrackUpdate, TombstoneRecord,
    BUCKET_DURATION_MS,
};
use crate::social_protocol::{
    AdmissionTicketState, BlockRecord, CardUsageState, DeviceRecord, EnrollTokenRecord,
    MetaOpRecord, QuotaUsageRecord, RoomMemberRecord, RoomRecord, SocialBundleMeta,
    UserAccountRecord, SOCIAL_ACTIVE_DEVICE_WINDOW_MS, SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES,
    SOCIAL_DEFAULT_USER_QUOTA_BYTES, SOCIAL_MAX_BUNDLE_WIRE_BYTES, SOCIAL_MAX_DEVICES_PER_USER,
    SOCIAL_MAX_FETCH_BYTES, SOCIAL_MAX_FETCH_IDS,
};

const SOCIAL_META_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_meta");
const SOCIAL_USERS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_users");
const SOCIAL_DEVICES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_devices");
const SOCIAL_ENROLL_TOKENS_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_enroll_tokens");
const SOCIAL_ADM_TICKETS_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_adm_tickets");
const SOCIAL_CARD_USES_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_card_uses");
const SOCIAL_BLOCKS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_blocks");
const SOCIAL_ROOMS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_rooms");
const SOCIAL_ROOM_MEMBERS_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_room_members");
const SOCIAL_ENV_BY_ROOM_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_env_by_room");
const SOCIAL_MSG_ID_INDEX_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_msg_id_index");
const SOCIAL_DEDUPE_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_dedupe");
const SOCIAL_STATES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("social_states");
const SOCIAL_TOMBSTONES_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_tombstones");
const SOCIAL_BUNDLES_META_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_bundles_meta");
const SOCIAL_BUNDLE_ID_INDEX_TABLE: TableDefinition<&str, &str> =
    TableDefinition::new("social_bundle_id_index");
const SOCIAL_QUOTA_LEDGER_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_quota_ledger");
const SOCIAL_META_OPLOG_TABLE: TableDefinition<u64, &[u8]> =
    TableDefinition::new("social_meta_oplog");
const SOCIAL_PENDING_REPLICATION_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("social_pending_replication");

const META_KEY_SOCIAL_SEQ: &str = "social_seq";
const META_KEY_OPLOG_SEQ: &str = "oplog_seq";
const META_KEY_OWNER_PK: &str = "owner_ed25519_pk";
const META_KEY_OWNER_UID: &str = "owner_uid";
const META_KEY_ALLOW_NEW_FRIENDS: &str = "allow_new_friends";
const META_KEY_GLOBAL_QUOTA_BYTES: &str = "global_quota_bytes";
const META_KEY_DEFAULT_USER_QUOTA_BYTES: &str = "default_user_quota_bytes";
const META_KEY_MAX_BUNDLE_WIRE_BYTES: &str = "max_bundle_wire_bytes";

const MAX_FUTURE_SKEW_MS: i64 = 300_000;
const COMPACT_MIN_FILE_BYTES: u64 = 64 * 1024 * 1024;
const COMPACT_MIN_INTERVAL_MS: i64 = 6 * 3600 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SocialMsgIdxRecord {
    room_id: String,
    env_key: String,
    node_seq: u64,
    from_uid: String,
    byte_size: u64,
    created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SocialDedupeRecord {
    msg_id: String,
    node_seq: u64,
}

#[derive(Clone, Debug)]
pub enum SocialStoreEnvelopeOutcome {
    Stored(RelayEnvelope),
    Duplicate { msg_id: String, node_seq: u64 },
    Tombstoned,
    Expired,
    InvalidTimestamp,
    QuotaExceeded { used: u64, limit: u64 },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SocialBundleReleaseOutcome {
    NotFound,
    Acked { remaining_devices: usize },
    Released,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SocialStorageStats {
    pub users: u64,
    pub rooms: u64,
    pub stored_messages: u64,
    pub stored_bundles: u64,
    pub logical_total_bytes: u64,
    pub db_file_bytes: u64,
    pub bundle_disk_bytes: u64,
    pub global_quota_bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct SocialGcReport {
    pub expired_messages: u64,
    pub expired_bundles: u64,
    pub pruned_bundles: u64,
    pub compacted: bool,
}

pub struct SocialStorage {
    db: Arc<RwLock<Database>>,
    db_path: PathBuf,
    bundles_root: PathBuf,
    node_id: String,
    retention_days: u64,
    last_compact_ms: AtomicI64,
    compact_mutex: std::sync::OnceLock<Arc<std::sync::Mutex<()>>>,
}

fn redb_err<E: std::fmt::Display>(e: E) -> String {
    format!("social redb error: {e}")
}

fn lock_err<E: std::fmt::Display>(e: E) -> String {
    format!("social db lock error: {e}")
}

fn bucket_for(created_at_ms: i64) -> u64 {
    if created_at_ms <= 0 {
        0
    } else {
        (created_at_ms / BUCKET_DURATION_MS) as u64
    }
}

fn room_env_key(room_id: &str, bucket_id: u64, seq: u64) -> String {
    format!("{room_id}\0{:016x}{:016x}", bucket_id, seq)
}

fn room_msg_key(room_id: &str, msg_id: &str) -> String {
    format!("{room_id}\0{msg_id}")
}

fn room_dedupe_key(room_id: &str, from_uid: &str, dedupe_key: &str) -> String {
    format!("{room_id}\0{from_uid}\0{dedupe_key}")
}

fn room_state_key(room_id: &str, msg_id: &str, reporter_peer: &str) -> String {
    format!("{room_id}\0{msg_id}\0{reporter_peer}")
}

fn room_tomb_key(room_id: &str, kind: &str, target_id: &str) -> String {
    format!("{room_id}\0{kind}\0{target_id}")
}

fn room_bundle_key(room_id: &str, bundle_id: &str) -> String {
    format!("{room_id}\0{bundle_id}")
}

fn device_key(uid: &str, device_id: &str) -> String {
    format!("{uid}\0{device_id}")
}

fn member_key(room_id: &str, member_id: &str) -> String {
    format!("{room_id}\0{member_id}")
}

fn block_key(blocker_uid: &str, blocked_uid: &str) -> String {
    format!("{blocker_uid}\0{blocked_uid}")
}

fn card_key(owner_uid: &str, cid: &str) -> String {
    format!("{owner_uid}\0{cid}")
}

fn sanitize_bundle_id(bundle_id: &str) -> Result<(), String> {
    if bundle_id.is_empty()
        || bundle_id.len() > 128
        || !bundle_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || bundle_id.contains("..")
    {
        return Err("INVALID_BUNDLE_ID".to_string());
    }
    Ok(())
}

fn room_subdir_name(room_id: &str) -> String {
    hex::encode(Sha256::digest(room_id.as_bytes()))[..16].to_string()
}

impl SocialStorage {
    pub fn open(
        data_dir: &Path,
        node_id: &str,
        retention_days: u64,
        global_quota_bytes: u64,
        owner_ed25519_pk_override: Option<&str>,
    ) -> Result<Self, String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("failed to create social data_dir: {e}"))?;
        let bundles_root = data_dir.join("social_bundles");
        fs::create_dir_all(&bundles_root)
            .map_err(|e| format!("failed to create social_bundles dir: {e}"))?;

        let db_path = data_dir.join("social.redb");
        let db = Database::builder()
            .set_cache_size(2 * 1024 * 1024)
            .create(&db_path)
            .map_err(|e| format!("failed to open social.redb: {e}"))?;

        {
            let write_txn = db.begin_write().map_err(redb_err)?;
            {
                let mut meta = write_txn.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_USERS_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_DEVICES_TABLE).map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_ENROLL_TOKENS_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_ADM_TICKETS_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_CARD_USES_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_BLOCKS_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_ROOM_MEMBERS_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_ENV_BY_ROOM_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_MSG_ID_INDEX_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_DEDUPE_TABLE).map_err(redb_err)?;
                let _ = write_txn.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_TOMBSTONES_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_BUNDLES_META_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_QUOTA_LEDGER_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_META_OPLOG_TABLE)
                    .map_err(redb_err)?;
                let _ = write_txn
                    .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
                    .map_err(redb_err)?;

                if meta.get(META_KEY_GLOBAL_QUOTA_BYTES).map_err(redb_err)?.is_none() {
                    let v = global_quota_bytes.max(64 * 1024 * 1024);
                    meta.insert(META_KEY_GLOBAL_QUOTA_BYTES, v.to_be_bytes().as_slice())
                        .map_err(redb_err)?;
                }
                if meta
                    .get(META_KEY_DEFAULT_USER_QUOTA_BYTES)
                    .map_err(redb_err)?
                    .is_none()
                {
                    meta.insert(
                        META_KEY_DEFAULT_USER_QUOTA_BYTES,
                        SOCIAL_DEFAULT_USER_QUOTA_BYTES.to_be_bytes().as_slice(),
                    )
                    .map_err(redb_err)?;
                }
                if meta
                    .get(META_KEY_MAX_BUNDLE_WIRE_BYTES)
                    .map_err(redb_err)?
                    .is_none()
                {
                    meta.insert(
                        META_KEY_MAX_BUNDLE_WIRE_BYTES,
                        SOCIAL_MAX_BUNDLE_WIRE_BYTES.to_be_bytes().as_slice(),
                    )
                    .map_err(redb_err)?;
                }
                if meta.get(META_KEY_ALLOW_NEW_FRIENDS).map_err(redb_err)?.is_none() {
                    meta.insert(META_KEY_ALLOW_NEW_FRIENDS, &[1u8][..])
                        .map_err(redb_err)?;
                }
                if let Some(pk) = owner_ed25519_pk_override {
                    let trimmed = pk.trim().to_ascii_lowercase();
                    if !trimmed.is_empty() {
                        meta.insert(META_KEY_OWNER_PK, trimmed.as_bytes())
                            .map_err(redb_err)?;
                    }
                }
            }
            write_txn.commit().map_err(redb_err)?;
        }

        Ok(Self {
            db: Arc::new(RwLock::new(db)),
            db_path,
            bundles_root,
            node_id: node_id.to_string(),
            retention_days: retention_days.max(1),
            last_compact_ms: AtomicI64::new(0),
            compact_mutex: std::sync::OnceLock::new(),
        })
    }

    pub fn set_compact_mutex(&self, mutex: Arc<std::sync::Mutex<()>>) {
        let _ = self.compact_mutex.set(mutex);
    }

    pub fn retention_ms(&self) -> i64 {
        (self.retention_days.min(3650) as i64).saturating_mul(86_400_000)
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn get_owner_ed25519_pk(&self) -> Result<Option<String>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(META_KEY_OWNER_PK)
            .map_err(redb_err)?
            .and_then(|g| std::str::from_utf8(g.value()).ok().map(|s| s.to_string())))
    }

    pub fn get_owner_uid(&self) -> Result<Option<String>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(META_KEY_OWNER_UID)
            .map_err(redb_err)?
            .and_then(|g| std::str::from_utf8(g.value()).ok().map(|s| s.to_string())))
    }

    pub fn bind_owner_identity_if_unset(&self, uid: &str, ed_pk: &str) -> Result<bool, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let bound = {
            let mut tbl = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            let existing = tbl
                .get(META_KEY_OWNER_PK)
                .map_err(redb_err)?
                .and_then(|g| std::str::from_utf8(g.value()).ok().map(|s| s.to_string()));
            match existing {
                Some(cur) => cur.eq_ignore_ascii_case(ed_pk),
                None => {
                    tbl.insert(META_KEY_OWNER_PK, ed_pk.to_ascii_lowercase().as_bytes())
                        .map_err(redb_err)?;
                    tbl.insert(META_KEY_OWNER_UID, uid.as_bytes())
                        .map_err(redb_err)?;
                    true
                }
            }
        };
        w.commit().map_err(redb_err)?;
        Ok(bound)
    }

    pub fn allow_new_friends(&self) -> Result<bool, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(META_KEY_ALLOW_NEW_FRIENDS)
            .map_err(redb_err)?
            .map(|g| g.value().first().copied().unwrap_or(1) != 0)
            .unwrap_or(true))
    }

    pub fn set_allow_new_friends(&self, allow: bool) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            tbl.insert(META_KEY_ALLOW_NEW_FRIENDS, &[if allow { 1u8 } else { 0u8 }][..])
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn global_quota_bytes(&self) -> u64 {
        let Ok(guard) = self.db.read() else {
            return SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES;
        };
        let Ok(r) = guard.begin_read() else {
            return SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES;
        };
        let Ok(tbl) = r.open_table(SOCIAL_META_TABLE) else {
            return SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES;
        };
        tbl.get(META_KEY_GLOBAL_QUOTA_BYTES)
            .ok()
            .flatten()
            .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(SOCIAL_DEFAULT_GLOBAL_QUOTA_BYTES)
    }

    pub fn default_user_quota_bytes(&self) -> u64 {
        let Ok(guard) = self.db.read() else {
            return SOCIAL_DEFAULT_USER_QUOTA_BYTES;
        };
        let Ok(r) = guard.begin_read() else {
            return SOCIAL_DEFAULT_USER_QUOTA_BYTES;
        };
        let Ok(tbl) = r.open_table(SOCIAL_META_TABLE) else {
            return SOCIAL_DEFAULT_USER_QUOTA_BYTES;
        };
        tbl.get(META_KEY_DEFAULT_USER_QUOTA_BYTES)
            .ok()
            .flatten()
            .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(SOCIAL_DEFAULT_USER_QUOTA_BYTES)
    }

    pub fn max_bundle_wire_bytes(&self) -> u64 {
        let Ok(guard) = self.db.read() else {
            return SOCIAL_MAX_BUNDLE_WIRE_BYTES;
        };
        let Ok(r) = guard.begin_read() else {
            return SOCIAL_MAX_BUNDLE_WIRE_BYTES;
        };
        let Ok(tbl) = r.open_table(SOCIAL_META_TABLE) else {
            return SOCIAL_MAX_BUNDLE_WIRE_BYTES;
        };
        tbl.get(META_KEY_MAX_BUNDLE_WIRE_BYTES)
            .ok()
            .flatten()
            .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(SOCIAL_MAX_BUNDLE_WIRE_BYTES)
    }

    pub fn set_quota_policy_defaults(
        &self,
        global_bytes: Option<u64>,
        user_bytes: Option<u64>,
        max_bundle_wire_bytes: Option<u64>,
    ) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            if let Some(g) = global_bytes {
                tbl.insert(META_KEY_GLOBAL_QUOTA_BYTES, g.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
            if let Some(u) = user_bytes {
                tbl.insert(META_KEY_DEFAULT_USER_QUOTA_BYTES, u.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
            if let Some(b) = max_bundle_wire_bytes {
                tbl.insert(META_KEY_MAX_BUNDLE_WIRE_BYTES, b.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    // ---- Users & Devices ----

    pub fn get_user(&self, uid: &str) -> Result<Option<UserAccountRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_USERS_TABLE).map_err(redb_err)?;
        let Some(g) = tbl.get(uid).map_err(redb_err)? else {
            return Ok(None);
        };
        serde_json::from_slice(g.value())
            .map(Some)
            .map_err(|e| format!("corrupt user record: {e}"))
    }

    pub fn upsert_user(&self, rec: &UserAccountRecord) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_USERS_TABLE).map_err(redb_err)?;
            let mut merged = rec.clone();
            if let Some(existing_g) = tbl.get(rec.uid.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<UserAccountRecord>(existing_g.value()) {
                    let rank = |s: &str| match s {
                        "revoked" => 3u8,
                        "suspended" => 2,
                        _ => 1,
                    };
                    if cur.updated_at_ms > merged.updated_at_ms {
                        let min_cv = cur.min_card_ver.max(merged.min_card_ver);
                        merged = cur;
                        merged.min_card_ver = min_cv;
                    } else if cur.updated_at_ms == merged.updated_at_ms {
                        if rank(&cur.status) > rank(&merged.status) {
                            merged.status = cur.status;
                        }
                        merged.min_card_ver = cur.min_card_ver.max(merged.min_card_ver);
                    } else {
                        merged.min_card_ver = cur.min_card_ver.max(merged.min_card_ver);
                    }
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("serialize user: {e}"))?;
            tbl.insert(merged.uid.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_device(&self, uid: &str, device_id: &str) -> Result<Option<DeviceRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_DEVICES_TABLE).map_err(redb_err)?;
        let k = device_key(uid, device_id);
        let Some(g) = tbl.get(k.as_str()).map_err(redb_err)? else {
            return Ok(None);
        };
        serde_json::from_slice(g.value())
            .map(Some)
            .map_err(|e| format!("corrupt device record: {e}"))
    }

    pub fn list_user_devices(&self, uid: &str) -> Result<Vec<DeviceRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_DEVICES_TABLE).map_err(redb_err)?;
        let prefix = format!("{uid}\0");
        let mut out = Vec::new();
        for item in tbl.range(prefix.as_str()..).map_err(redb_err)? {
            let (k_g, v_g) = item.map_err(redb_err)?;
            if !k_g.value().starts_with(&prefix) {
                break;
            }
            if let Ok(rec) = serde_json::from_slice::<DeviceRecord>(v_g.value()) {
                out.push(rec);
            }
        }
        Ok(out)
    }

    pub fn active_recent_device_ids(&self, uid: &str, now_ms: i64) -> Result<Vec<String>, String> {
        let devs = self.list_user_devices(uid)?;
        Ok(devs
            .into_iter()
            .filter(|d| !d.revoked && now_ms.saturating_sub(d.last_seen_ms) <= SOCIAL_ACTIVE_DEVICE_WINDOW_MS)
            .map(|d| d.device_id)
            .collect())
    }

    pub fn upsert_device(&self, rec: &DeviceRecord) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_DEVICES_TABLE).map_err(redb_err)?;
            let prefix = format!("{}\0", rec.uid);
            let k = device_key(&rec.uid, &rec.device_id);
            let mut merged = rec.clone();
            if let Some(existing_g) = tbl.get(k.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<DeviceRecord>(existing_g.value()) {
                    // Revocation is strictly monotonic & irreversible (prevents out-of-order replay resurrection)
                    if cur.revoked {
                        merged.revoked = true;
                        if merged.revoked_at_ms.is_none() {
                            merged.revoked_at_ms = cur.revoked_at_ms;
                        }
                        if merged.revocation_notice.is_none() {
                            merged.revocation_notice = cur.revocation_notice;
                        }
                    }
                    merged.last_seen_ms = cur.last_seen_ms.max(merged.last_seen_ms);
                    merged.created_at_ms = cur.created_at_ms.min(merged.created_at_ms);
                }
            } else {
                let mut count = 0usize;
                for item in tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    if let Ok(existing) = serde_json::from_slice::<DeviceRecord>(vg.value()) {
                        if !existing.revoked {
                            count += 1;
                        }
                    }
                }
                if count >= SOCIAL_MAX_DEVICES_PER_USER {
                    return Err("MAX_DEVICES_REACHED".to_string());
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("serialize device: {e}"))?;
            tbl.insert(k.as_str(), bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn touch_device_seen(&self, uid: &str, device_id: &str, now_ms: i64) -> Result<(), String> {
        if let Some(mut rec) = self.get_device(uid, device_id)? {
            rec.last_seen_ms = now_ms;
            self.upsert_device(&rec)?;
        }
        Ok(())
    }

    pub fn save_enroll_token(&self, rec: &EnrollTokenRecord) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_ENROLL_TOKENS_TABLE).map_err(redb_err)?;
            let mut merged = rec.clone();
            if let Some(cur_g) = tbl.get(rec.token.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<EnrollTokenRecord>(cur_g.value()) {
                    // Consumed flag is strictly monotonic & irreversible
                    merged.consumed = cur.consumed || merged.consumed;
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("serialize enroll: {e}"))?;
            tbl.insert(merged.token.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_enroll_token(&self, token: &str) -> Result<Option<EnrollTokenRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_ENROLL_TOKENS_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(token)
            .map_err(redb_err)?
            .and_then(|g| serde_json::from_slice::<EnrollTokenRecord>(g.value()).ok()))
    }

    pub fn consume_enroll_token(
        &self,
        uid: &str,
        token: &str,
        now_ms: i64,
    ) -> Result<Option<EnrollTokenRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let consumed_rec = {
            let mut tbl = w.open_table(SOCIAL_ENROLL_TOKENS_TABLE).map_err(redb_err)?;
            let found = tbl
                .get(token)
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<EnrollTokenRecord>(g.value()).ok());
            match found {
                Some(mut rec) if rec.uid == uid && !rec.consumed && now_ms <= rec.expires_at_ms => {
                    rec.consumed = true;
                    let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
                    tbl.insert(token, bytes.as_slice()).map_err(redb_err)?;
                    Some(rec)
                }
                _ => None,
            }
        };
        w.commit().map_err(redb_err)?;
        Ok(consumed_rec)
    }

    // ---- Admission Tickets & Card Usage & Blocks ----

    pub fn consume_admission_ticket(
        &self,
        tid: &str,
        issuer_node_id: &str,
        max_uses: u16,
        exp_sec: u32,
        applicant_uid: &str,
        now_ms: i64,
    ) -> Result<AdmissionTicketState, String> {
        if exp_sec > 0 && (now_ms / 1000) > (exp_sec as i64) {
            return Err("ADMISSION_EXPIRED".to_string());
        }
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let next_state = {
            let mut tbl = w.open_table(SOCIAL_ADM_TICKETS_TABLE).map_err(redb_err)?;
            let mut st = tbl
                .get(tid)
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<AdmissionTicketState>(g.value()).ok())
                .unwrap_or(AdmissionTicketState {
                    tid: tid.to_string(),
                    issuer_node_id: issuer_node_id.to_string(),
                    max_uses,
                    used_count: 0,
                    exp_sec,
                    revoked: false,
                    used_by_uids: Vec::new(),
                    updated_at_ms: now_ms,
                });
            if st.revoked {
                return Err("ADMISSION_REVOKED".to_string());
            }
            if !st.used_by_uids.iter().any(|u| u == applicant_uid) {
                if st.max_uses > 0 && st.used_count >= st.max_uses {
                    return Err("ADMISSION_EXHAUSTED".to_string());
                }
                st.used_count = st.used_count.saturating_add(1);
                st.used_by_uids.push(applicant_uid.to_string());
                st.updated_at_ms = now_ms;
                let bytes = serde_json::to_vec(&st).map_err(|e| format!("{e}"))?;
                tbl.insert(tid, bytes.as_slice()).map_err(redb_err)?;
            }
            st
        };
        w.commit().map_err(redb_err)?;
        Ok(next_state)
    }

    pub fn upsert_admission_ticket_state(&self, st: &AdmissionTicketState) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_ADM_TICKETS_TABLE).map_err(redb_err)?;
            let mut merged = st.clone();
            if let Some(cur_g) = tbl.get(st.tid.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<AdmissionTicketState>(cur_g.value()) {
                    merged.revoked = cur.revoked || merged.revoked;
                    let mut uids: BTreeSet<String> = cur.used_by_uids.into_iter().collect();
                    for u in merged.used_by_uids {
                        uids.insert(u);
                    }
                    merged.used_by_uids = uids.into_iter().collect();
                    merged.used_count = cur
                        .used_count
                        .max(merged.used_count)
                        .max(merged.used_by_uids.len() as u16);
                    merged.updated_at_ms = cur.updated_at_ms.max(merged.updated_at_ms);
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("{e}"))?;
            tbl.insert(merged.tid.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn revoke_admission_ticket(&self, tid: &str, now_ms: i64) -> Result<AdmissionTicketState, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let st = {
            let mut tbl = w.open_table(SOCIAL_ADM_TICKETS_TABLE).map_err(redb_err)?;
            let mut cur = tbl
                .get(tid)
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<AdmissionTicketState>(g.value()).ok())
                .unwrap_or(AdmissionTicketState {
                    tid: tid.to_string(),
                    issuer_node_id: self.node_id.clone(),
                    max_uses: 0,
                    used_count: 0,
                    exp_sec: 0,
                    revoked: true,
                    used_by_uids: Vec::new(),
                    updated_at_ms: now_ms,
                });
            cur.revoked = true;
            cur.updated_at_ms = now_ms;
            let bytes = serde_json::to_vec(&cur).map_err(|e| format!("{e}"))?;
            tbl.insert(tid, bytes.as_slice()).map_err(redb_err)?;
            cur
        };
        w.commit().map_err(redb_err)?;
        Ok(st)
    }

    pub fn consume_card_usage(
        &self,
        owner_uid: &str,
        cid: &str,
        reusable: bool,
        caller_uid: &str,
        now_ms: i64,
    ) -> Result<CardUsageState, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let k = card_key(owner_uid, cid);
        let st = {
            let mut tbl = w.open_table(SOCIAL_CARD_USES_TABLE).map_err(redb_err)?;
            let mut cur = tbl
                .get(k.as_str())
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<CardUsageState>(g.value()).ok())
                .unwrap_or(CardUsageState {
                    owner_uid: owner_uid.to_string(),
                    cid: cid.to_string(),
                    reusable,
                    used_count: 0,
                    revoked: false,
                    used_by_uids: Vec::new(),
                    updated_at_ms: now_ms,
                });
            if cur.revoked {
                return Err("CARD_REVOKED".to_string());
            }
            if !cur.used_by_uids.iter().any(|u| u == caller_uid) {
                if !cur.reusable && cur.used_count >= 1 {
                    return Err("CARD_EXHAUSTED".to_string());
                }
                cur.used_count = cur.used_count.saturating_add(1);
                cur.used_by_uids.push(caller_uid.to_string());
                cur.updated_at_ms = now_ms;
                let bytes = serde_json::to_vec(&cur).map_err(|e| format!("{e}"))?;
                tbl.insert(k.as_str(), bytes.as_slice()).map_err(redb_err)?;
            }
            cur
        };
        w.commit().map_err(redb_err)?;
        Ok(st)
    }

    pub fn check_card_usage_status(
        &self,
        owner_uid: &str,
        cid: &str,
        reusable: bool,
        caller_uid: &str,
    ) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_CARD_USES_TABLE).map_err(redb_err)?;
        let k = card_key(owner_uid, cid);
        if let Some(g) = tbl.get(k.as_str()).map_err(redb_err)? {
            if let Ok(cur) = serde_json::from_slice::<CardUsageState>(g.value()) {
                if cur.revoked {
                    return Err("CARD_REVOKED".to_string());
                }
                if !cur.used_by_uids.iter().any(|u| u == caller_uid)
                    && !(reusable && cur.reusable)
                    && cur.used_count >= 1
                {
                    return Err("CARD_EXHAUSTED".to_string());
                }
            }
        }
        Ok(())
    }

    pub fn upsert_card_usage(&self, st: &CardUsageState) -> Result<(), String> {
        let k = card_key(&st.owner_uid, &st.cid);
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_CARD_USES_TABLE).map_err(redb_err)?;
            let mut merged = st.clone();
            if let Some(cur_g) = tbl.get(k.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<CardUsageState>(cur_g.value()) {
                    merged.revoked = cur.revoked || merged.revoked;
                    let mut uids: BTreeSet<String> = cur.used_by_uids.into_iter().collect();
                    for u in merged.used_by_uids {
                        uids.insert(u);
                    }
                    merged.used_by_uids = uids.into_iter().collect();
                    merged.used_count = cur
                        .used_count
                        .max(merged.used_count)
                        .max(merged.used_by_uids.len() as u32);
                    merged.updated_at_ms = cur.updated_at_ms.max(merged.updated_at_ms);
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("{e}"))?;
            tbl.insert(k.as_str(), bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn revoke_single_use_cards_between(
        &self,
        owner_uid: &str,
        peer_uid: &str,
        now_ms: i64,
    ) -> Result<Vec<CardUsageState>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let mut revoked_states = Vec::new();
        {
            let mut tbl = w.open_table(SOCIAL_CARD_USES_TABLE).map_err(redb_err)?;
            let prefix = format!("{owner_uid}\0");
            let mut updates: Vec<(String, Vec<u8>)> = Vec::new();
            for item in tbl.range(prefix.as_str()..).map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if !kg.value().starts_with(&prefix) {
                    break;
                }
                if let Ok(mut st) = serde_json::from_slice::<CardUsageState>(vg.value()) {
                    if !st.reusable && st.used_by_uids.iter().any(|u| u == peer_uid) && !st.revoked {
                        st.revoked = true;
                        st.updated_at_ms = now_ms;
                        if let Ok(b) = serde_json::to_vec(&st) {
                            updates.push((kg.value().to_string(), b));
                            revoked_states.push(st);
                        }
                    }
                }
            }
            for (k, b) in updates {
                tbl.insert(k.as_str(), b.as_slice()).map_err(redb_err)?;
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(revoked_states)
    }

    pub fn is_blocked(&self, blocker_uid: &str, blocked_uid: &str) -> Result<bool, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_BLOCKS_TABLE).map_err(redb_err)?;
        let k = block_key(blocker_uid, blocked_uid);
        Ok(tbl
            .get(k.as_str())
            .map_err(redb_err)?
            .and_then(|g| serde_json::from_slice::<BlockRecord>(g.value()).ok())
            .map(|b| b.blocked)
            .unwrap_or(false))
    }

    pub fn set_block(&self, rec: &BlockRecord) -> Result<(), String> {
        let k = block_key(&rec.blocker_uid, &rec.blocked_uid);
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_BLOCKS_TABLE).map_err(redb_err)?;
            let mut merged = rec.clone();
            if let Some(cur_g) = tbl.get(k.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<BlockRecord>(cur_g.value()) {
                    if cur.updated_at_ms > merged.updated_at_ms {
                        merged = cur;
                    } else if cur.updated_at_ms == merged.updated_at_ms {
                        merged.blocked = cur.blocked || merged.blocked;
                    }
                }
            }
            let bytes = serde_json::to_vec(&merged).map_err(|e| format!("{e}"))?;
            tbl.insert(k.as_str(), bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    // ---- Rooms & Members ----

    pub fn get_room(&self, room_id: &str) -> Result<Option<RoomRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?;
        let Some(g) = tbl.get(room_id).map_err(redb_err)? else {
            return Ok(None);
        };
        serde_json::from_slice(g.value())
            .map(Some)
            .map_err(|e| format!("corrupt room: {e}"))
    }

    pub fn upsert_room_with_members(
        &self,
        room: &RoomRecord,
        members: &[RoomMemberRecord],
    ) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut r_tbl = w.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?;
            let mut m_tbl = w.open_table(SOCIAL_ROOM_MEMBERS_TABLE).map_err(redb_err)?;
            let mut merged_room = room.clone();
            if let Some(cur_g) = r_tbl.get(room.room_id.as_str()).map_err(redb_err)? {
                if let Ok(cur) = serde_json::from_slice::<RoomRecord>(cur_g.value()) {
                    merged_room.key_epoch = cur.key_epoch.max(merged_room.key_epoch);
                    merged_room.updated_at_ms = cur.updated_at_ms.max(merged_room.updated_at_ms);
                    merged_room.created_at_ms = cur.created_at_ms.min(merged_room.created_at_ms);
                }
            }
            let room_bytes = serde_json::to_vec(&merged_room).map_err(|e| format!("{e}"))?;
            r_tbl
                .insert(merged_room.room_id.as_str(), room_bytes.as_slice())
                .map_err(redb_err)?;
            for m in members {
                let mk = member_key(&m.room_id, &m.member_id);
                let mut merged_m = m.clone();
                if let Some(cur_g) = m_tbl.get(mk.as_str()).map_err(redb_err)? {
                    if let Ok(cur) = serde_json::from_slice::<RoomMemberRecord>(cur_g.value()) {
                        if cur.updated_at_ms > merged_m.updated_at_ms {
                            merged_m = cur;
                        } else if cur.updated_at_ms == merged_m.updated_at_ms
                            && cur.status != "active"
                            && merged_m.status == "active"
                        {
                            merged_m = cur;
                        }
                    }
                }
                let mb = serde_json::to_vec(&merged_m).map_err(|e| format!("{e}"))?;
                m_tbl.insert(mk.as_str(), mb.as_slice()).map_err(redb_err)?;
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_room_member(
        &self,
        room_id: &str,
        member_id: &str,
    ) -> Result<Option<RoomMemberRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_ROOM_MEMBERS_TABLE).map_err(redb_err)?;
        let k = member_key(room_id, member_id);
        let Some(g) = tbl.get(k.as_str()).map_err(redb_err)? else {
            return Ok(None);
        };
        serde_json::from_slice(g.value())
            .map(Some)
            .map_err(|e| format!("corrupt room member: {e}"))
    }

    pub fn list_room_members(&self, room_id: &str) -> Result<Vec<RoomMemberRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_ROOM_MEMBERS_TABLE).map_err(redb_err)?;
        let prefix = format!("{room_id}\0");
        let mut out = Vec::new();
        for item in tbl.range(prefix.as_str()..).map_err(redb_err)? {
            let (kg, vg) = item.map_err(redb_err)?;
            if !kg.value().starts_with(&prefix) {
                break;
            }
            if let Ok(rec) = serde_json::from_slice::<RoomMemberRecord>(vg.value()) {
                out.push(rec);
            }
        }
        Ok(out)
    }

    pub fn list_rooms_for_uid(&self, uid: &str) -> Result<Vec<(RoomRecord, RoomMemberRecord)>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let r_tbl = r.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?;
        let m_tbl = r.open_table(SOCIAL_ROOM_MEMBERS_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in r_tbl.iter().map_err(redb_err)? {
            let (rk, rv) = item.map_err(redb_err)?;
            let mk = member_key(rk.value(), uid);
            if let Some(mg) = m_tbl.get(mk.as_str()).map_err(redb_err)? {
                if let (Ok(room), Ok(member)) = (
                    serde_json::from_slice::<RoomRecord>(rv.value()),
                    serde_json::from_slice::<RoomMemberRecord>(mg.value()),
                ) {
                    out.push((room, member));
                }
            }
        }
        Ok(out)
    }

    pub fn cas_bump_room_epoch(
        &self,
        room_id: &str,
        expected_epoch: u64,
        now_ms: i64,
    ) -> Result<RoomRecord, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let updated = {
            let mut r_tbl = w.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?;
            let Some(g) = r_tbl.get(room_id).map_err(redb_err)? else {
                return Err("ROOM_NOT_FOUND".to_string());
            };
            let mut room: RoomRecord =
                serde_json::from_slice(g.value()).map_err(|e| format!("{e}"))?;
            drop(g);
            if room.key_epoch != expected_epoch {
                return Err("EPOCH_CONFLICT".to_string());
            }
            room.key_epoch = room.key_epoch.saturating_add(1);
            room.updated_at_ms = now_ms;
            let bytes = serde_json::to_vec(&room).map_err(|e| format!("{e}"))?;
            r_tbl.insert(room_id, bytes.as_slice()).map_err(redb_err)?;
            room
        };
        w.commit().map_err(redb_err)?;
        Ok(updated)
    }

    pub fn shares_active_unblocked_room(&self, uid_a: &str, uid_b: &str) -> Result<bool, String> {
        if uid_a == uid_b {
            return Ok(true);
        }
        if self.is_blocked(uid_a, uid_b)? || self.is_blocked(uid_b, uid_a)? {
            return Ok(false);
        }
        let rooms = self.list_rooms_for_uid(uid_a)?;
        for (room, mem_a) in rooms {
            if mem_a.status != "active" {
                continue;
            }
            if let Some(mem_b) = self.get_room_member(&room.room_id, uid_b)? {
                if mem_b.status == "active" {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    // ---- Quota Ledger ----

    pub fn get_quota_usage(&self, uid: &str) -> Result<QuotaUsageRecord, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(uid)
            .map_err(redb_err)?
            .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
            .unwrap_or_default())
    }

    pub fn total_social_logical_bytes(&self) -> Result<u64, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
        let mut total = 0u64;
        for item in tbl.iter().map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            if let Ok(q) = serde_json::from_slice::<QuotaUsageRecord>(vg.value()) {
                total = total.saturating_add(q.total_bytes());
            }
        }
        Ok(total)
    }

    // ---- Envelopes (Compound Room Key + Quota Atomic Accounting) ----

    pub fn store_envelope(
        &self,
        mut env: RelayEnvelope,
        sender_uid: &str,
        user_quota_limit: u64,
        now_ms: i64,
    ) -> Result<SocialStoreEnvelopeOutcome, String> {
        if env.created_at_ms > now_ms.saturating_add(MAX_FUTURE_SKEW_MS) {
            return Ok(SocialStoreEnvelopeOutcome::InvalidTimestamp);
        }
        let max_ttl_ms = self.retention_ms();
        let env_ttl_ms = if env.ttl_sec > 0 {
            clamp_ttl_sec_to_ms(env.ttl_sec, max_ttl_ms)
        } else {
            max_ttl_ms
        };
        if now_ms.saturating_sub(env.created_at_ms) > env_ttl_ms {
            return Ok(SocialStoreEnvelopeOutcome::Expired);
        }

        let room_id = env.target_entity.clone();
        let global_limit = self.global_quota_bytes();
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut meta_tbl = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            let mut env_tbl = w.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
            let mut idx_tbl = w.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
            let mut dedupe_tbl = w.open_table(SOCIAL_DEDUPE_TABLE).map_err(redb_err)?;
            let tomb_tbl = w.open_table(SOCIAL_TOMBSTONES_TABLE).map_err(redb_err)?;
            let mut quota_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;

            let mk_tomb = room_tomb_key(&room_id, "message", &env.msg_id);
            if tomb_tbl.get(mk_tomb.as_str()).map_err(redb_err)?.is_some() {
                return Ok(SocialStoreEnvelopeOutcome::Tombstoned);
            }

            let idx_key = room_msg_key(&room_id, &env.msg_id);
            if let Some(g) = idx_tbl.get(idx_key.as_str()).map_err(redb_err)? {
                if let Ok(rec) = serde_json::from_slice::<SocialMsgIdxRecord>(g.value()) {
                    return Ok(SocialStoreEnvelopeOutcome::Duplicate {
                        msg_id: env.msg_id,
                        node_seq: rec.node_seq,
                    });
                }
            }

            if !env.dedupe_key.is_empty() {
                let dk = room_dedupe_key(&room_id, sender_uid, &env.dedupe_key);
                if let Some(g) = dedupe_tbl.get(dk.as_str()).map_err(redb_err)? {
                    if let Ok(rec) = serde_json::from_slice::<SocialDedupeRecord>(g.value()) {
                        return Ok(SocialStoreEnvelopeOutcome::Duplicate {
                            msg_id: rec.msg_id,
                            node_seq: rec.node_seq,
                        });
                    }
                }
            }

            let prev_seq = meta_tbl
                .get(META_KEY_SOCIAL_SEQ)
                .map_err(redb_err)?
                .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
                .unwrap_or(0);
            let next_seq = prev_seq.saturating_add(1);
            env.node_id = Some(self.node_id.clone());
            env.node_seq = next_seq;
            let env_bytes = serde_json::to_vec(&env).map_err(|e| format!("{e}"))?;
            let add_bytes = env_bytes.len() as u64;

            let mut user_q = quota_tbl
                .get(sender_uid)
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                .unwrap_or_default();
            if user_q.total_bytes().saturating_add(add_bytes) > user_quota_limit {
                return Ok(SocialStoreEnvelopeOutcome::QuotaExceeded {
                    used: user_q.total_bytes(),
                    limit: user_quota_limit,
                });
            }
            let mut global_used = 0u64;
            for item in quota_tbl.iter().map_err(redb_err)? {
                let (_, vg) = item.map_err(redb_err)?;
                if let Ok(q) = serde_json::from_slice::<QuotaUsageRecord>(vg.value()) {
                    global_used = global_used.saturating_add(q.total_bytes());
                }
            }
            if global_used.saturating_add(add_bytes) > global_limit {
                return Ok(SocialStoreEnvelopeOutcome::QuotaExceeded {
                    used: global_used,
                    limit: global_limit,
                });
            }

            meta_tbl
                .insert(META_KEY_SOCIAL_SEQ, next_seq.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            let bucket = bucket_for(env.created_at_ms);
            let ek = room_env_key(&room_id, bucket, next_seq);
            env_tbl
                .insert(ek.as_str(), env_bytes.as_slice())
                .map_err(redb_err)?;
            let idx_rec = SocialMsgIdxRecord {
                room_id: room_id.clone(),
                env_key: ek,
                node_seq: next_seq,
                from_uid: sender_uid.to_string(),
                byte_size: add_bytes,
                created_at_ms: env.created_at_ms,
            };
            let idx_bytes = serde_json::to_vec(&idx_rec).map_err(|e| format!("{e}"))?;
            idx_tbl
                .insert(idx_key.as_str(), idx_bytes.as_slice())
                .map_err(redb_err)?;
            if !env.dedupe_key.is_empty() {
                let dk = room_dedupe_key(&room_id, sender_uid, &env.dedupe_key);
                let drec = SocialDedupeRecord {
                    msg_id: env.msg_id.clone(),
                    node_seq: next_seq,
                };
                let db = serde_json::to_vec(&drec).map_err(|e| format!("{e}"))?;
                dedupe_tbl.insert(dk.as_str(), db.as_slice()).map_err(redb_err)?;
            }

            user_q.msg_count = user_q.msg_count.saturating_add(1);
            user_q.msg_bytes = user_q.msg_bytes.saturating_add(add_bytes);
            let qb = serde_json::to_vec(&user_q).map_err(|e| format!("{e}"))?;
            quota_tbl
                .insert(sender_uid, qb.as_slice())
                .map_err(redb_err)?;

            SocialStoreEnvelopeOutcome::Stored(env)
        };
        w.commit().map_err(redb_err)?;
        Ok(outcome)
    }

    pub fn recall_own_message(
        &self,
        room_id: &str,
        msg_id: &str,
        requester_uid: &str,
        now_ms: i64,
    ) -> Result<TombstoneRecord, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let tomb = {
            let mut env_tbl = w.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
            let mut idx_tbl = w.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
            let mut tomb_tbl = w.open_table(SOCIAL_TOMBSTONES_TABLE).map_err(redb_err)?;
            let mut quota_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
            let mut state_tbl = w.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
            let mut dedupe_tbl = w.open_table(SOCIAL_DEDUPE_TABLE).map_err(redb_err)?;

            let ik = room_msg_key(room_id, msg_id);
            let Some(g) = idx_tbl.get(ik.as_str()).map_err(redb_err)? else {
                return Err("MESSAGE_NOT_FOUND".to_string());
            };
            let idx: SocialMsgIdxRecord =
                serde_json::from_slice(g.value()).map_err(|e| format!("{e}"))?;
            drop(g);
            if idx.from_uid != requester_uid {
                return Err("FORBIDDEN_NOT_SENDER".to_string());
            }
            let dedupe_key_to_rm = env_tbl
                .get(idx.env_key.as_str())
                .map_err(redb_err)?
                .and_then(|eg| serde_json::from_slice::<RelayEnvelope>(eg.value()).ok())
                .map(|e| e.dedupe_key)
                .filter(|dk| !dk.is_empty());
            env_tbl.remove(idx.env_key.as_str()).map_err(redb_err)?;
            idx_tbl.remove(ik.as_str()).map_err(redb_err)?;
            if let Some(dk) = dedupe_key_to_rm {
                let dkey = room_dedupe_key(room_id, requester_uid, &dk);
                let _ = dedupe_tbl.remove(dkey.as_str());
            }
            let st_prefix = format!("{room_id}\0{msg_id}\0");
            let mut st_keys = Vec::new();
            for item in state_tbl.range(st_prefix.as_str()..).map_err(redb_err)? {
                let (skg, _) = item.map_err(redb_err)?;
                if !skg.value().starts_with(&st_prefix) {
                    break;
                }
                st_keys.push(skg.value().to_string());
            }
            for sk in st_keys {
                let _ = state_tbl.remove(sk.as_str());
            }
            let mut uq = quota_tbl
                .get(requester_uid)
                .map_err(redb_err)?
                .and_then(|gg| serde_json::from_slice::<QuotaUsageRecord>(gg.value()).ok())
                .unwrap_or_default();
            uq.msg_count = uq.msg_count.saturating_sub(1);
            uq.msg_bytes = uq.msg_bytes.saturating_sub(idx.byte_size);
            let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
            quota_tbl
                .insert(requester_uid, qb.as_slice())
                .map_err(redb_err)?;

            let t = TombstoneRecord {
                kind: "message".to_string(),
                target_id: msg_id.to_string(),
                deleted_at_ms: now_ms,
            };
            let tk = room_tomb_key(room_id, "message", msg_id);
            let tb = serde_json::to_vec(&t).map_err(|e| format!("{e}"))?;
            tomb_tbl.insert(tk.as_str(), tb.as_slice()).map_err(redb_err)?;
            t
        };
        w.commit().map_err(redb_err)?;
        Ok(tomb)
    }

    pub fn upsert_state_track(&self, st: &StateTrackUpdate) -> Result<bool, String> {
        let room_id = &st.target_entity;
        let bytes = serde_json::to_vec(st).map_err(|e| format!("{e}"))?;
        if bytes.len() > 4096 {
            return Err("STATE_TOO_LARGE".to_string());
        }
        let ik = room_msg_key(room_id, &st.msg_id);
        let sk = room_state_key(room_id, &st.msg_id, &st.reporter_peer);
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let changed = {
            let idx_tbl = w.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
            if idx_tbl.get(ik.as_str()).map_err(redb_err)?.is_none() {
                return Err("MESSAGE_NOT_FOUND".to_string());
            }
            let mut tbl = w.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
            let cur = tbl
                .get(sk.as_str())
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<StateTrackUpdate>(g.value()).ok());
            let should_advance = match cur {
                None => true,
                Some(prev) => {
                    st.stage > prev.stage
                        || (st.stage == prev.stage && st.ack_seq > prev.ack_seq)
                        || (st.stage == 5
                            && prev.stage == 5
                            && st.ack_seq == prev.ack_seq
                            && prev.result.as_deref() == Some("processing")
                            && matches!(st.result.as_deref(), Some("done") | Some("failed")))
                }
            };
            if should_advance {
                tbl.insert(sk.as_str(), bytes.as_slice()).map_err(redb_err)?;
                true
            } else {
                false
            }
        };
        w.commit().map_err(redb_err)?;
        Ok(changed)
    }

    // ---- O(per-room) RangeSync ----

    pub fn reconcile_summary(
        &self,
        req: &RangeSyncReq,
        authorized_entities: &[String],
        now_ms: i64,
    ) -> Result<RangeSyncRes, String> {
        let max_ttl_ms = self.retention_ms();
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let env_tbl = r.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
        let state_tbl = r.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
        let tomb_tbl = r.open_table(SOCIAL_TOMBSTONES_TABLE).map_err(redb_err)?;

        let mut bucket_digests: BTreeMap<u64, ([u8; 32], u64, Vec<String>)> = BTreeMap::new();
        let mut total_xor = [0u8; 32];
        let mut total_count = 0u64;
        let mut state_xor = [0u8; 32];
        let mut room_tombstones = Vec::new();
        let mut msg_ids_in_scope: BTreeSet<String> = BTreeSet::new();

        let mut state_updates_all: Vec<StateTrackUpdate> = Vec::new();
        let mut state_bytes_acc = 0usize;

        for room_id in authorized_entities {
            let prefix = format!("{room_id}\0");
            for item in env_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if !kg.value().starts_with(&prefix) {
                    break;
                }
                if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(vg.value()) {
                    if now_ms.saturating_sub(env.created_at_ms) > max_ttl_ms {
                        continue;
                    }
                    let d = compute_item_digest(&env.msg_id, &env.plain_sha256);
                    let b = bucket_for(env.created_at_ms);
                    let entry = bucket_digests.entry(b).or_insert(([0u8; 32], 0, Vec::new()));
                    xor_in_place(&mut entry.0, &d);
                    entry.1 += 1;
                    entry.2.push(env.msg_id.clone());
                    xor_in_place(&mut total_xor, &d);
                    total_count += 1;
                    msg_ids_in_scope.insert(env.msg_id);
                }
            }
            for item in state_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if !kg.value().starts_with(&prefix) {
                    break;
                }
                if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(vg.value()) {
                    if msg_ids_in_scope.contains(&st.msg_id) {
                        let sd = compute_state_digest(
                            &st.msg_id,
                            &st.reporter_peer,
                            st.stage,
                            st.ack_seq,
                            st.result.as_deref(),
                        );
                        xor_in_place(&mut state_xor, &sd);
                        let sz = vg.value().len();
                        if state_bytes_acc.saturating_add(sz) <= SOCIAL_MAX_FETCH_BYTES / 2 {
                            state_bytes_acc = state_bytes_acc.saturating_add(sz);
                            state_updates_all.push(st);
                        }
                    }
                }
            }
            for item in tomb_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if !kg.value().starts_with(&prefix) {
                    break;
                }
                if let Ok(t) = serde_json::from_slice::<TombstoneRecord>(vg.value()) {
                    room_tombstones.push(t);
                }
            }
        }

        let server_total_xor_hex = hex::encode(total_xor);
        let server_state_xor_hex = hex::encode(state_xor);
        let env_in_sync =
            total_count == req.total_count && server_total_xor_hex == req.total_xor_hex.to_ascii_lowercase();
        let state_in_sync = req
            .state_xor_hex
            .as_deref()
            .map(|h| h.eq_ignore_ascii_case(&server_state_xor_hex))
            .unwrap_or(true);

        if env_in_sync && state_in_sync {
            return Ok(RangeSyncRes {
                req_id: req.req_id.clone(),
                phase: "done".to_string(),
                in_sync: true,
                server_state_xor_hex: Some(server_state_xor_hex),
                tombstones: room_tombstones,
                diff_buckets: None,
                envelopes: Vec::new(),
                state_updates: Vec::new(),
                need_msg_ids: Vec::new(),
            });
        }

        let client_buckets: BTreeMap<u64, (u64, String)> = req
            .buckets
            .iter()
            .map(|b| (b.bucket_id as u64, (b.count, b.xor_hex.to_ascii_lowercase())))
            .collect();
        let mut all_bucket_ids: BTreeSet<u64> = bucket_digests.keys().copied().collect();
        for &cid in client_buckets.keys() {
            all_bucket_ids.insert(cid);
        }
        let mut diff_buckets: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut emitted_ids = 0usize;
        let mut emitted_bytes = 0usize;
        for bid in all_bucket_ids {
            if emitted_ids >= crate::domain_protocol::GUEST_RANGE_SYNC_MAX_SUMMARY_IDS
                || emitted_bytes >= crate::domain_protocol::GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES
            {
                break;
            }
            match bucket_digests.get(&bid) {
                Some((xor_bytes, cnt, ids)) => {
                    let srv_xor = hex::encode(xor_bytes);
                    let matches = client_buckets
                        .get(&bid)
                        .map(|(cc, cx)| *cc == *cnt && *cx == srv_xor)
                        .unwrap_or(false);
                    if !matches {
                        let mut take_ids = Vec::new();
                        for mid in ids {
                            if emitted_ids >= crate::domain_protocol::GUEST_RANGE_SYNC_MAX_SUMMARY_IDS
                                || emitted_bytes.saturating_add(mid.len() + 4)
                                    > crate::domain_protocol::GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES
                            {
                                break;
                            }
                            emitted_ids += 1;
                            emitted_bytes = emitted_bytes.saturating_add(mid.len() + 4);
                            take_ids.push(mid.clone());
                        }
                        diff_buckets.insert(bid.to_string(), take_ids);
                    }
                }
                None => {
                    // Client has a bucket that server does not -> include empty bucket so client triggers backfill
                    if let Some((cc, _)) = client_buckets.get(&bid) {
                        if *cc > 0 {
                            diff_buckets.insert(bid.to_string(), Vec::new());
                        }
                    }
                }
            }
        }
        let returned_states = if !state_in_sync {
            state_updates_all
        } else {
            Vec::new()
        };
        Ok(RangeSyncRes {
            req_id: req.req_id.clone(),
            phase: "diff".to_string(),
            in_sync: env_in_sync && state_in_sync,
            server_state_xor_hex: Some(server_state_xor_hex),
            tombstones: room_tombstones,
            diff_buckets: Some(diff_buckets),
            envelopes: Vec::new(),
            state_updates: returned_states,
            need_msg_ids: Vec::new(),
        })
    }

    pub fn fetch_items(
        &self,
        req: &RangeSyncReq,
        authorized_entities: &[String],
    ) -> Result<RangeSyncRes, String> {
        let dedup_ids: Vec<String> = req
            .want_msg_ids
            .iter()
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(SOCIAL_MAX_FETCH_IDS)
            .collect();
        let dedup_state_ids: BTreeSet<String> = req
            .want_states_for
            .iter()
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(SOCIAL_MAX_FETCH_IDS)
            .collect();

        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let env_tbl = r.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
        let idx_tbl = r.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
        let state_tbl = r.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;

        let mut envelopes = Vec::new();
        let mut total_bytes = 0usize;
        'outer_env: for mid in &dedup_ids {
            for room_id in authorized_entities {
                let ik = room_msg_key(room_id, mid);
                if let Some(ig) = idx_tbl.get(ik.as_str()).map_err(redb_err)? {
                    if let Ok(idx) = serde_json::from_slice::<SocialMsgIdxRecord>(ig.value()) {
                        if let Some(eg) = env_tbl.get(idx.env_key.as_str()).map_err(redb_err)? {
                            let sz = eg.value().len();
                            if total_bytes.saturating_add(sz) > SOCIAL_MAX_FETCH_BYTES
                                && !envelopes.is_empty()
                            {
                                break 'outer_env;
                            }
                            if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(eg.value()) {
                                total_bytes = total_bytes.saturating_add(sz);
                                envelopes.push(env);
                            }
                        }
                    }
                }
                if total_bytes >= SOCIAL_MAX_FETCH_BYTES {
                    break 'outer_env;
                }
            }
        }

        let mut state_updates = Vec::new();
        'outer_st: for room_id in authorized_entities {
            for mid in &dedup_state_ids {
                let prefix = format!("{room_id}\0{mid}\0");
                for item in state_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    let sz = vg.value().len();
                    if total_bytes.saturating_add(sz) > SOCIAL_MAX_FETCH_BYTES {
                        break 'outer_st;
                    }
                    if let Ok(st) = serde_json::from_slice::<StateTrackUpdate>(vg.value()) {
                        total_bytes = total_bytes.saturating_add(sz);
                        state_updates.push(st);
                    }
                }
            }
        }

        Ok(RangeSyncRes {
            req_id: req.req_id.clone(),
            phase: "fetch".to_string(),
            in_sync: false,
            server_state_xor_hex: None,
            tombstones: Vec::new(),
            diff_buckets: None,
            envelopes,
            state_updates,
            need_msg_ids: Vec::new(),
        })
    }

    // ---- Social Bundles (Isolated Dir + Uploader Quota + Multi-Device Grace Release) ----

    pub fn bundle_part_path(&self, room_id: &str, bundle_id: &str) -> PathBuf {
        self.bundles_root
            .join(room_subdir_name(room_id))
            .join(format!("{bundle_id}.part"))
    }

    pub fn bundle_bin_path(&self, room_id: &str, bundle_id: &str) -> PathBuf {
        self.bundles_root
            .join(room_subdir_name(room_id))
            .join(format!("{bundle_id}.bin"))
    }

    fn delete_bundle_files(&self, room_id: &str, bundle_id: &str) {
        let _ = fs::remove_file(self.bundle_part_path(room_id, bundle_id));
        let _ = fs::remove_file(self.bundle_bin_path(room_id, bundle_id));
    }

    pub fn init_bundle_upload(
        &self,
        meta: SocialBundleMeta,
        user_quota_limit: u64,
    ) -> Result<bool, String> {
        sanitize_bundle_id(&meta.bundle_id)?;
        let max_wire = self.max_bundle_wire_bytes();
        if meta.total_bytes == 0 || meta.total_bytes > max_wire {
            return Err(format!("BUNDLE_TOO_LARGE: max {max_wire} bytes"));
        }
        let global_limit = self.global_quota_bytes();
        let bk = room_bundle_key(&meta.room_id, &meta.bundle_id);
        let dir = self.bundles_root.join(room_subdir_name(&meta.room_id));
        fs::create_dir_all(&dir).map_err(|e| format!("create bundle dir: {e}"))?;

        let mut evicted_files: Vec<(String, String)> = Vec::new();
        let part_path = self.bundle_part_path(&meta.room_id, &meta.bundle_id);
        let mut created_part = false;

        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let res: Result<bool, String> = (|| {
            let mut b_tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
            let mut bidx_tbl = w.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;

            // Enforce global uniqueness of bundle_id across ALL social rooms
            if let Some(existing_room_g) = bidx_tbl.get(meta.bundle_id.as_str()).map_err(redb_err)? {
                let existing_room = existing_room_g.value().to_string();
                let existing_bk = room_bundle_key(&existing_room, &meta.bundle_id);
                if existing_room == meta.room_id {
                    if let Some(existing_g) = b_tbl.get(existing_bk.as_str()).map_err(redb_err)? {
                        let existing: SocialBundleMeta =
                            serde_json::from_slice(existing_g.value()).map_err(|e| format!("{e}"))?;
                        if existing.completed
                            && existing.bundle_sha256 == meta.bundle_sha256
                            && existing.total_bytes == meta.total_bytes
                            && existing.uploader_uid == meta.uploader_uid
                        {
                            return Ok(true);
                        }
                    }
                }
                return Err("BUNDLE_CONFLICT: bundle_id already reserved".to_string());
            }

            let mut uq = q_tbl
                .get(meta.uploader_uid.as_str())
                .map_err(redb_err)?
                .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                .unwrap_or_default();

            // If uploader quota is tight, FIFO-evict ONLY this uploader's oldest completed bundles
            // that have already been ACKed by at least 1 recipient device (never impacts other users).
            if uq.total_bytes().saturating_add(meta.total_bytes) > user_quota_limit {
                let mut candidates: Vec<(i64, String, String, String, u64)> = Vec::new();
                for item in b_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if let Ok(bm) = serde_json::from_slice::<SocialBundleMeta>(vg.value()) {
                        if bm.uploader_uid == meta.uploader_uid && bm.completed {
                            let has_recipient_ack = bm
                                .acked_by_uid
                                .iter()
                                .any(|(u, devs)| u != &meta.uploader_uid && !devs.is_empty());
                            if has_recipient_ack {
                                candidates.push((
                                    bm.created_at_ms,
                                    kg.value().to_string(),
                                    bm.room_id,
                                    bm.bundle_id,
                                    bm.total_bytes,
                                ));
                            }
                        }
                    }
                }
                candidates.sort_by_key(|c| c.0);
                for (_, ev_bk, ev_rid, ev_bid, ev_bytes) in candidates {
                    if uq.total_bytes().saturating_add(meta.total_bytes) <= user_quota_limit {
                        break;
                    }
                    if b_tbl.remove(ev_bk.as_str()).map_err(redb_err)?.is_some() {
                        let _ = bidx_tbl.remove(ev_bid.as_str());
                        uq.bundle_count = uq.bundle_count.saturating_sub(1);
                        uq.bundle_bytes = uq.bundle_bytes.saturating_sub(ev_bytes);
                        evicted_files.push((ev_rid, ev_bid));
                    }
                }
            }

            if uq.total_bytes().saturating_add(meta.total_bytes) > user_quota_limit {
                return Err("QUOTA_EXCEEDED: user quota exceeded".to_string());
            }
            let mut global_used = 0u64;
            for item in q_tbl.iter().map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if kg.value() == meta.uploader_uid {
                    global_used = global_used.saturating_add(uq.total_bytes());
                } else if let Ok(q) = serde_json::from_slice::<QuotaUsageRecord>(vg.value()) {
                    global_used = global_used.saturating_add(q.total_bytes());
                }
            }
            if global_used.saturating_add(meta.total_bytes) > global_limit {
                return Err("QUOTA_EXCEEDED: global social quota exceeded".to_string());
            }

            OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&part_path)
                .map_err(|e| format!("BUNDLE_CONFLICT: create part failed: {e}"))?;
            created_part = true;

            let bytes = serde_json::to_vec(&meta).map_err(|e| format!("{e}"))?;
            b_tbl.insert(bk.as_str(), bytes.as_slice()).map_err(redb_err)?;
            bidx_tbl
                .insert(meta.bundle_id.as_str(), meta.room_id.as_str())
                .map_err(redb_err)?;
            uq.bundle_count = uq.bundle_count.saturating_add(1);
            uq.bundle_bytes = uq.bundle_bytes.saturating_add(meta.total_bytes);
            let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
            q_tbl
                .insert(meta.uploader_uid.as_str(), qb.as_slice())
                .map_err(redb_err)?;
            Ok(false)
        })();
        match res {
            Ok(already) => {
                if let Err(e) = w.commit().map_err(redb_err) {
                    if created_part {
                        let _ = fs::remove_file(&part_path);
                    }
                    return Err(e);
                }
                for (rid, bid) in evicted_files {
                    self.delete_bundle_files(&rid, &bid);
                }
                Ok(already)
            }
            Err(e) => {
                drop(w);
                if created_part {
                    let _ = fs::remove_file(&part_path);
                }
                Err(e)
            }
        }
    }

    pub fn find_bundle_meta_by_id(&self, bundle_id: &str) -> Result<Option<SocialBundleMeta>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let bidx_tbl = r.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
        let Some(room_g) = bidx_tbl.get(bundle_id).map_err(redb_err)? else {
            return Ok(None);
        };
        let bk = room_bundle_key(room_g.value(), bundle_id);
        let tbl = r.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
        let Some(vg) = tbl.get(bk.as_str()).map_err(redb_err)? else {
            return Ok(None);
        };
        serde_json::from_slice(vg.value())
            .map(Some)
            .map_err(|e| format!("{e}"))
    }

    pub fn write_bundle_chunk(
        &self,
        bundle_id: &str,
        uploader_peer: &str,
        offset: u64,
        data: &[u8],
    ) -> Result<(), String> {
        sanitize_bundle_id(bundle_id)?;
        let Some(meta) = self.find_bundle_meta_by_id(bundle_id)? else {
            return Err("BUNDLE_NOT_FOUND".to_string());
        };
        if meta.uploader_peer != uploader_peer {
            return Err("FORBIDDEN_NOT_UPLOADER".to_string());
        }
        if meta.completed {
            return Err("BUNDLE_ALREADY_COMPLETED".to_string());
        }
        if offset.saturating_add(data.len() as u64) > meta.total_bytes {
            return Err("BUNDLE_SIZE_EXCEEDED".to_string());
        }
        let part = self.bundle_part_path(&meta.room_id, &meta.bundle_id);
        let mut f = OpenOptions::new()
            .write(true)
            .open(&part)
            .map_err(|e| format!("open part: {e}"))?;
        let cur_len = f.metadata().map_err(|e| format!("stat part: {e}"))?.len();
        if offset > cur_len {
            return Err(format!(
                "OUT_OF_ORDER_CHUNK: sparse write offset {offset} > current len {cur_len}"
            ));
        }
        f.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("seek part: {e}"))?;
        f.write_all(data).map_err(|e| format!("write part: {e}"))?;
        Ok(())
    }

    fn abort_incomplete_bundle(&self, room_id: &str, bundle_id: &str, uploader_peer: &str) {
        let bk = room_bundle_key(room_id, bundle_id);
        let removed = (|| -> Result<bool, String> {
            let guard = self.db.read().map_err(lock_err)?;
            let w = guard.begin_write().map_err(redb_err)?;
            let did = {
                let mut b_tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
                let mut bidx_tbl = w.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
                let mut q_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
                let cur = b_tbl
                    .get(bk.as_str())
                    .map_err(redb_err)?
                    .and_then(|g| serde_json::from_slice::<SocialBundleMeta>(g.value()).ok());
                if let Some(m) = cur {
                    if !m.completed && m.uploader_peer == uploader_peer {
                        if b_tbl.remove(bk.as_str()).map_err(redb_err)?.is_some() {
                            let _ = bidx_tbl.remove(bundle_id);
                            let mut uq = q_tbl
                                .get(m.uploader_uid.as_str())
                                .map_err(redb_err)?
                                .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                                .unwrap_or_default();
                            uq.bundle_count = uq.bundle_count.saturating_sub(1);
                            uq.bundle_bytes = uq.bundle_bytes.saturating_sub(m.total_bytes);
                            let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                            q_tbl
                                .insert(m.uploader_uid.as_str(), qb.as_slice())
                                .map_err(redb_err)?;
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            w.commit().map_err(redb_err)?;
            Ok(did)
        })()
        .unwrap_or(false);
        if removed {
            self.delete_bundle_files(room_id, bundle_id);
        }
    }

    pub fn finalize_bundle_upload(
        &self,
        bundle_id: &str,
        uploader_peer: &str,
    ) -> Result<SocialBundleMeta, String> {
        sanitize_bundle_id(bundle_id)?;
        let Some(meta) = self.find_bundle_meta_by_id(bundle_id)? else {
            return Err("BUNDLE_NOT_FOUND".to_string());
        };
        if meta.uploader_peer != uploader_peer {
            return Err("FORBIDDEN_NOT_UPLOADER".to_string());
        }
        if meta.completed {
            return Ok(meta);
        }
        let part = self.bundle_part_path(&meta.room_id, &meta.bundle_id);
        let bin = self.bundle_bin_path(&meta.room_id, &meta.bundle_id);
        let mut f = match File::open(&part) {
            Ok(f) => f,
            Err(e) => {
                self.abort_incomplete_bundle(&meta.room_id, &meta.bundle_id, uploader_peer);
                return Err(format!("open part: {e}"));
            }
        };
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut written = 0u64;
        loop {
            let n = f.read(&mut buf).map_err(|e| format!("read part: {e}"))?;
            if n == 0 {
                break;
            }
            written += n as u64;
            hasher.update(&buf[..n]);
        }
        drop(f);
        if written != meta.total_bytes {
            self.abort_incomplete_bundle(&meta.room_id, &meta.bundle_id, uploader_peer);
            return Err(format!(
                "BUNDLE_SIZE_MISMATCH: expected {}, got {written}",
                meta.total_bytes
            ));
        }
        let actual_hex = hex::encode(hasher.finalize());
        if !ct_eq(actual_hex.as_bytes(), meta.bundle_sha256.as_bytes()) {
            self.abort_incomplete_bundle(&meta.room_id, &meta.bundle_id, uploader_peer);
            return Err("BUNDLE_HASH_MISMATCH".to_string());
        }
        fs::rename(&part, &bin).map_err(|e| format!("rename bundle: {e}"))?;

        let bk = room_bundle_key(&meta.room_id, &meta.bundle_id);
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let final_meta = {
            let mut tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
            let Some(cur_g) = tbl.get(bk.as_str()).map_err(redb_err)? else {
                drop(tbl);
                drop(w);
                let _ = fs::remove_file(&bin);
                return Err("BUNDLE_NOT_FOUND".to_string());
            };
            let mut cur: SocialBundleMeta =
                serde_json::from_slice(cur_g.value()).map_err(|e| format!("{e}"))?;
            drop(cur_g);
            if cur.uploader_peer != uploader_peer {
                drop(tbl);
                drop(w);
                let _ = fs::remove_file(&bin);
                return Err("FORBIDDEN_NOT_UPLOADER".to_string());
            }
            cur.completed = true;
            let bytes = serde_json::to_vec(&cur).map_err(|e| format!("{e}"))?;
            tbl.insert(bk.as_str(), bytes.as_slice()).map_err(redb_err)?;
            cur
        };
        w.commit().map_err(redb_err)?;
        Ok(final_meta)
    }

    pub fn get_completed_bundle(
        &self,
        bundle_id: &str,
    ) -> Result<Option<(SocialBundleMeta, PathBuf)>, String> {
        sanitize_bundle_id(bundle_id)?;
        let Some(meta) = self.find_bundle_meta_by_id(bundle_id)? else {
            return Ok(None);
        };
        if !meta.completed {
            return Ok(None);
        }
        let p = self.bundle_bin_path(&meta.room_id, &meta.bundle_id);
        if !p.exists() {
            return Ok(None);
        }
        Ok(Some((meta, p)))
    }

    /// Single-transaction multi-device release: atomic against concurrent ACK & GC (zero quota double-decrement).
    pub fn ack_bundle_release(
        &self,
        bundle_id: &str,
        receiver_uid: &str,
        receiver_device_id: &str,
        now_ms: i64,
    ) -> Result<SocialBundleReleaseOutcome, String> {
        sanitize_bundle_id(bundle_id)?;
        let mut deleted_room_bundle: Option<(String, String)> = None;
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut bidx_tbl = w.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
            let mut b_tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
            let d_tbl = w.open_table(SOCIAL_DEVICES_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;

            let Some(room_g) = bidx_tbl.get(bundle_id).map_err(redb_err)? else {
                return Ok(SocialBundleReleaseOutcome::NotFound);
            };
            let room_id = room_g.value().to_string();
            drop(room_g);
            let bk = room_bundle_key(&room_id, bundle_id);
            let Some(mg) = b_tbl.get(bk.as_str()).map_err(redb_err)? else {
                let _ = bidx_tbl.remove(bundle_id);
                return Ok(SocialBundleReleaseOutcome::NotFound);
            };
            let mut meta: SocialBundleMeta =
                serde_json::from_slice(mg.value()).map_err(|e| format!("{e}"))?;
            drop(mg);

            if !meta.completed {
                return Err("BUNDLE_NOT_COMPLETED".to_string());
            }
            if !meta.expected_uids.iter().any(|u| u == receiver_uid) {
                return Err("FORBIDDEN".to_string());
            }
            let entry = meta
                .acked_by_uid
                .entry(receiver_uid.to_string())
                .or_default();
            if !entry.iter().any(|d| d == receiver_device_id) {
                entry.push(receiver_device_id.to_string());
            }

            let mut remaining_devices = 0usize;
            for uid in &meta.expected_uids {
                let prefix = format!("{uid}\0");
                let mut active_devs = Vec::new();
                for item in d_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    if let Ok(d) = serde_json::from_slice::<DeviceRecord>(vg.value()) {
                        if !d.revoked
                            && now_ms.saturating_sub(d.last_seen_ms)
                                <= SOCIAL_ACTIVE_DEVICE_WINDOW_MS
                        {
                            active_devs.push(d.device_id);
                        }
                    }
                }
                let acked = meta.acked_by_uid.get(uid);
                if active_devs.is_empty() {
                    if acked.map(|v| v.is_empty()).unwrap_or(true) {
                        remaining_devices += 1;
                    }
                } else {
                    for dev in &active_devs {
                        let has = acked.map(|v| v.iter().any(|d| d == dev)).unwrap_or(false);
                        if !has {
                            remaining_devices += 1;
                        }
                    }
                }
            }

            if remaining_devices == 0 {
                if b_tbl.remove(bk.as_str()).map_err(redb_err)?.is_some() {
                    let _ = bidx_tbl.remove(bundle_id);
                    let mut uq = q_tbl
                        .get(meta.uploader_uid.as_str())
                        .map_err(redb_err)?
                        .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                        .unwrap_or_default();
                    uq.bundle_count = uq.bundle_count.saturating_sub(1);
                    uq.bundle_bytes = uq.bundle_bytes.saturating_sub(meta.total_bytes);
                    let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                    q_tbl
                        .insert(meta.uploader_uid.as_str(), qb.as_slice())
                        .map_err(redb_err)?;
                    deleted_room_bundle = Some((meta.room_id.clone(), meta.bundle_id.clone()));
                }
                SocialBundleReleaseOutcome::Released
            } else {
                let bytes = serde_json::to_vec(&meta).map_err(|e| format!("{e}"))?;
                b_tbl.insert(bk.as_str(), bytes.as_slice()).map_err(redb_err)?;
                SocialBundleReleaseOutcome::Acked { remaining_devices }
            }
        };
        w.commit().map_err(redb_err)?;
        if let Some((rid, bid)) = deleted_room_bundle {
            self.delete_bundle_files(&rid, &bid);
        }
        Ok(outcome)
    }

    // ---- Oplog & Anti-Entropy Replication ----

    pub fn append_meta_op(
        &self,
        op_id: String,
        origin_node_id: String,
        op_kind: String,
        payload: serde_json::Value,
        now_ms: i64,
    ) -> Result<MetaOpRecord, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let rec = {
            let mut meta = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            let mut oplog = w.open_table(SOCIAL_META_OPLOG_TABLE).map_err(redb_err)?;
            let prev = meta
                .get(META_KEY_OPLOG_SEQ)
                .map_err(redb_err)?
                .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
                .unwrap_or(0);
            let next = prev.saturating_add(1);
            meta.insert(META_KEY_OPLOG_SEQ, next.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            let rec = MetaOpRecord {
                op_seq: next,
                op_id,
                origin_node_id,
                op_kind,
                payload,
                created_at_ms: now_ms,
            };
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            oplog.insert(next, bytes.as_slice()).map_err(redb_err)?;
            rec
        };
        w.commit().map_err(redb_err)?;
        Ok(rec)
    }

    pub fn list_meta_ops_after(&self, after_seq: u64, limit: usize) -> Result<Vec<MetaOpRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_META_OPLOG_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.range((after_seq.saturating_add(1))..).map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            if let Ok(op) = serde_json::from_slice::<MetaOpRecord>(vg.value()) {
                out.push(op);
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    pub fn latest_oplog_seq(&self) -> Result<u64, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let meta = r.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
        Ok(meta
            .get(META_KEY_OPLOG_SEQ)
            .map_err(redb_err)?
            .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(0))
    }

    pub fn enqueue_pending_replication(&self, peer_node_id: &str, op: &MetaOpRecord) -> Result<(), String> {
        let key = format!("{peer_node_id}\0{:016x}\0{}", op.op_seq, op.op_id);
        let bytes = serde_json::to_vec(op).map_err(|e| format!("{e}"))?;
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w
                .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
                .map_err(redb_err)?;
            tbl.insert(key.as_str(), bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn list_pending_replications(&self, limit: usize) -> Result<Vec<(String, String, MetaOpRecord)>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r
            .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
            .map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.iter().map_err(redb_err)? {
            let (kg, vg) = item.map_err(redb_err)?;
            let full_key = kg.value().to_string();
            let peer_node = full_key.split('\0').next().unwrap_or("").to_string();
            if let Ok(op) = serde_json::from_slice::<MetaOpRecord>(vg.value()) {
                out.push((full_key, peer_node, op));
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    pub fn get_peer_oplog_watermark(&self, peer_node_id: &str) -> Result<u64, String> {
        let key = format!("peer_wm:{peer_node_id}");
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(key.as_str())
            .map_err(redb_err)?
            .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(0))
    }

    pub fn set_peer_oplog_watermark(&self, peer_node_id: &str, seq: u64) -> Result<(), String> {
        let key = format!("peer_wm:{peer_node_id}");
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(SOCIAL_META_TABLE).map_err(redb_err)?;
            let cur = tbl
                .get(key.as_str())
                .map_err(redb_err)?
                .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
                .unwrap_or(0);
            if seq > cur {
                tbl.insert(key.as_str(), seq.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn list_pending_replications_for_peer(
        &self,
        peer_node_id: &str,
        limit: usize,
    ) -> Result<Vec<(String, MetaOpRecord)>, String> {
        let prefix = format!("{peer_node_id}\0");
        let guard = self.db.read().map_err(lock_err)?;
        let r = guard.begin_read().map_err(redb_err)?;
        let tbl = r
            .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
            .map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.range(prefix.as_str()..).map_err(redb_err)? {
            let (kg, vg) = item.map_err(redb_err)?;
            if !kg.value().starts_with(&prefix) {
                break;
            }
            if let Ok(op) = serde_json::from_slice::<MetaOpRecord>(vg.value()) {
                out.push((kg.value().to_string(), op));
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    pub fn purge_pending_replications_for_inactive_peers(
        &self,
        active_peer_ids: &BTreeSet<String>,
        now_ms: i64,
    ) -> Result<usize, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let removed = {
            let mut tbl = w
                .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
                .map_err(redb_err)?;
            let mut to_rm = Vec::new();
            for item in tbl.iter().map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                let full_key = kg.value().to_string();
                let peer_node = full_key.split('\0').next().unwrap_or("");
                if !active_peer_ids.contains(peer_node) {
                    let stale = serde_json::from_slice::<MetaOpRecord>(vg.value())
                        .map(|op| now_ms.saturating_sub(op.created_at_ms) > 24 * 3600 * 1000)
                        .unwrap_or(true);
                    if stale {
                        to_rm.push(full_key);
                    }
                }
            }
            let n = to_rm.len();
            for k in to_rm {
                let _ = tbl.remove(k.as_str());
            }
            n
        };
        w.commit().map_err(redb_err)?;
        Ok(removed)
    }

    pub fn remove_pending_replication(&self, full_key: &str) -> Result<(), String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w
                .open_table(SOCIAL_PENDING_REPLICATION_TABLE)
                .map_err(redb_err)?;
            tbl.remove(full_key).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    // ---- Stats, GC & Safe Blocking Compaction ----

    pub fn stats(&self) -> Result<SocialStorageStats, String> {
        let (users, rooms, stored_messages, stored_bundles, logical_total_bytes) = {
            let guard = self.db.read().map_err(lock_err)?;
            let r = guard.begin_read().map_err(redb_err)?;
            let u = r.open_table(SOCIAL_USERS_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
            let rm = r.open_table(SOCIAL_ROOMS_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
            let em = r.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
            let bm = r.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
            let qtbl = r.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
            let mut tot = 0u64;
            for item in qtbl.iter().map_err(redb_err)? {
                let (_, vg) = item.map_err(redb_err)?;
                if let Ok(q) = serde_json::from_slice::<QuotaUsageRecord>(vg.value()) {
                    tot = tot.saturating_add(q.total_bytes());
                }
            }
            (u, rm, em, bm, tot)
        };
        let db_file_bytes = fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);
        let bundle_disk_bytes = dir_bytes_recursive(&self.bundles_root);
        Ok(SocialStorageStats {
            users,
            rooms,
            stored_messages,
            stored_bundles,
            logical_total_bytes,
            db_file_bytes,
            bundle_disk_bytes,
            global_quota_bytes: self.global_quota_bytes(),
        })
    }

    pub fn run_gc_blocking(&self, now_ms: i64) -> Result<SocialGcReport, String> {
        let mut report = SocialGcReport::default();
        let max_ttl_ms = self.retention_ms();
        let mut files_to_delete: Vec<(String, String)> = Vec::new();

        {
            let guard = self.db.read().map_err(lock_err)?;
            let w = guard.begin_write().map_err(redb_err)?;
            {
                let mut env_tbl = w.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
                let mut idx_tbl = w.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
                let mut b_tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
                let mut bidx_tbl = w.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
                let mut q_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;
                let mut state_tbl = w.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
                let mut dedupe_tbl = w.open_table(SOCIAL_DEDUPE_TABLE).map_err(redb_err)?;
                let mut enr_tbl = w.open_table(SOCIAL_ENROLL_TOKENS_TABLE).map_err(redb_err)?;
                let mut tomb_tbl = w.open_table(SOCIAL_TOMBSTONES_TABLE).map_err(redb_err)?;
                let mut oplog_tbl = w.open_table(SOCIAL_META_OPLOG_TABLE).map_err(redb_err)?;
                let pend_tbl = w.open_table(SOCIAL_PENDING_REPLICATION_TABLE).map_err(redb_err)?;

                let mut expired_envs: Vec<(String, String, String, String, String, u64)> = Vec::new();
                for item in idx_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if let Ok(idx) = serde_json::from_slice::<SocialMsgIdxRecord>(vg.value()) {
                        if now_ms.saturating_sub(idx.created_at_ms) > max_ttl_ms {
                            let full_ik = kg.value().to_string();
                            let msg_id = full_ik.split('\0').nth(1).unwrap_or("").to_string();
                            expired_envs.push((
                                full_ik,
                                idx.room_id,
                                msg_id,
                                idx.env_key,
                                idx.from_uid,
                                idx.byte_size,
                            ));
                        }
                    }
                }
                for (ik, rid, mid, ek, uid, sz) in expired_envs {
                    let dk = env_tbl
                        .get(ek.as_str())
                        .map_err(redb_err)?
                        .and_then(|eg| serde_json::from_slice::<RelayEnvelope>(eg.value()).ok())
                        .map(|e| e.dedupe_key)
                        .filter(|s| !s.is_empty());
                    if env_tbl.remove(ek.as_str()).map_err(redb_err)?.is_some() {
                        let _ = idx_tbl.remove(ik.as_str());
                        if let Some(d) = dk {
                            let _ = dedupe_tbl.remove(room_dedupe_key(&rid, &uid, &d).as_str());
                        }
                        if !mid.is_empty() {
                            let sp = format!("{rid}\0{mid}\0");
                            let mut sks = Vec::new();
                            for st_it in state_tbl.range(sp.as_str()..).map_err(redb_err)? {
                                let (skg, _) = st_it.map_err(redb_err)?;
                                if !skg.value().starts_with(&sp) {
                                    break;
                                }
                                sks.push(skg.value().to_string());
                            }
                            for sk in sks {
                                let _ = state_tbl.remove(sk.as_str());
                            }
                        }
                        let mut uq = q_tbl
                            .get(uid.as_str())
                            .map_err(redb_err)?
                            .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                            .unwrap_or_default();
                        uq.msg_count = uq.msg_count.saturating_sub(1);
                        uq.msg_bytes = uq.msg_bytes.saturating_sub(sz);
                        let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                        q_tbl.insert(uid.as_str(), qb.as_slice()).map_err(redb_err)?;
                        report.expired_messages += 1;
                    }
                }

                let mut expired_bundles: Vec<(String, String, String, String, u64)> = Vec::new();
                for item in b_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if let Ok(meta) = serde_json::from_slice::<SocialBundleMeta>(vg.value()) {
                        let ttl_ms = if meta.ttl_sec > 0 {
                            clamp_ttl_sec_to_ms(meta.ttl_sec, max_ttl_ms)
                        } else {
                            0
                        };
                        let stale_incomplete = !meta.completed
                            && now_ms.saturating_sub(meta.created_at_ms) > 3_600_000;
                        if stale_incomplete
                            || (ttl_ms > 0 && now_ms.saturating_sub(meta.created_at_ms) > ttl_ms)
                        {
                            expired_bundles.push((
                                kg.value().to_string(),
                                meta.room_id,
                                meta.bundle_id,
                                meta.uploader_uid,
                                meta.total_bytes,
                            ));
                        }
                    }
                }
                for (bk, rid, bid, uid, sz) in expired_bundles {
                    if b_tbl.remove(bk.as_str()).map_err(redb_err)?.is_some() {
                        let _ = bidx_tbl.remove(bid.as_str());
                        let mut uq = q_tbl
                            .get(uid.as_str())
                            .map_err(redb_err)?
                            .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                            .unwrap_or_default();
                        uq.bundle_count = uq.bundle_count.saturating_sub(1);
                        uq.bundle_bytes = uq.bundle_bytes.saturating_sub(sz);
                        let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                        q_tbl.insert(uid.as_str(), qb.as_slice()).map_err(redb_err)?;
                        files_to_delete.push((rid, bid));
                        report.expired_bundles += 1;
                    }
                }

                // Prune expired enroll tokens (>1h past expiry)
                let mut expired_enr = Vec::new();
                for item in enr_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if let Ok(rec) = serde_json::from_slice::<EnrollTokenRecord>(vg.value()) {
                        if now_ms > rec.expires_at_ms.saturating_add(3_600_000) {
                            expired_enr.push(kg.value().to_string());
                        }
                    }
                }
                for ek in expired_enr {
                    let _ = enr_tbl.remove(ek.as_str());
                }

                // Prune old tombstones (> 2 * retention)
                let tomb_ttl_ms = max_ttl_ms.saturating_mul(2);
                let mut old_tombs = Vec::new();
                for item in tomb_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    if let Ok(t) = serde_json::from_slice::<TombstoneRecord>(vg.value()) {
                        if now_ms.saturating_sub(t.deleted_at_ms) > tomb_ttl_ms {
                            old_tombs.push(kg.value().to_string());
                        }
                    }
                }
                for tk in old_tombs {
                    let _ = tomb_tbl.remove(tk.as_str());
                }

                // Prune old oplog entries older than retention AND not referenced by pending_replication
                let mut pinned_op_seqs = BTreeSet::new();
                for item in pend_tbl.iter().map_err(redb_err)? {
                    let (_, vg) = item.map_err(redb_err)?;
                    if let Ok(op) = serde_json::from_slice::<MetaOpRecord>(vg.value()) {
                        pinned_op_seqs.insert(op.op_seq);
                    }
                }
                let mut old_ops = Vec::new();
                for item in oplog_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = item.map_err(redb_err)?;
                    let seq = kg.value();
                    if pinned_op_seqs.contains(&seq) {
                        continue;
                    }
                    if let Ok(op) = serde_json::from_slice::<MetaOpRecord>(vg.value()) {
                        if now_ms.saturating_sub(op.created_at_ms) > max_ttl_ms {
                            old_ops.push(seq);
                        }
                    }
                }
                for seq in old_ops {
                    let _ = oplog_tbl.remove(seq);
                }
            }
            w.commit().map_err(redb_err)?;
        }

        for (rid, bid) in files_to_delete {
            self.delete_bundle_files(&rid, &bid);
        }

        // Clean orphan .part files older than 1 hour.
        clean_orphan_parts(&self.bundles_root, Duration::from_secs(3600));

        // Safe low-frequency compaction of social.redb only (never touches owner relay.redb).
        let st = self.stats()?;
        let last_c = self.last_compact_ms.load(Ordering::Relaxed);
        let should_compact = st.db_file_bytes >= COMPACT_MIN_FILE_BYTES
            && st.db_file_bytes > st.logical_total_bytes.saturating_mul(2)
            && now_ms.saturating_sub(last_c) >= COMPACT_MIN_INTERVAL_MS;
        if should_compact {
            let _compact_guard = match self.compact_mutex.get() {
                Some(m) => match m.try_lock() {
                    Ok(g) => Some(g),
                    Err(_) => return Ok(report),
                },
                None => None,
            };
            if let Ok(mut w_db) = self.db.try_write() {
                if let Ok(did) = w_db.compact() {
                    report.compacted = did;
                    self.last_compact_ms.store(now_ms, Ordering::Relaxed);
                }
            }
        }
        Ok(report)
    }

    /// Updates a social user's status and/or quota ceiling if the record exists (used by v3 DomainService kick/rejoin/quota sync).
    pub fn set_user_status_and_quota(
        &self,
        uid: &str,
        status: Option<&str>,
        max_disk_bytes: Option<u64>,
        now_ms: i64,
    ) -> Result<Option<UserAccountRecord>, String> {
        let guard = self.db.read().map_err(lock_err)?;
        let w = guard.begin_write().map_err(redb_err)?;
        let updated = {
            let mut tbl = w.open_table(SOCIAL_USERS_TABLE).map_err(redb_err)?;
            let Some(cur_g) = tbl.get(uid).map_err(redb_err)? else {
                return Ok(None);
            };
            let mut rec: UserAccountRecord =
                serde_json::from_slice(cur_g.value()).map_err(|e| format!("{e}"))?;
            drop(cur_g);
            if let Some(st) = status {
                rec.status = st.to_string();
            }
            if let Some(qb) = max_disk_bytes {
                rec.quota_policy.max_disk_bytes = qb;
            }
            rec.updated_at_ms = rec.updated_at_ms.max(now_ms);
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            tbl.insert(uid, bytes.as_slice()).map_err(redb_err)?;
            Some(rec)
        };
        w.commit().map_err(redb_err)?;
        Ok(updated)
    }

    /// Purges a kicked tenant's personal `u:<uid>` mailbox envelopes, states, and bundles from social.redb.
    pub fn purge_user_personal_mailbox(&self, uid: &str) -> Result<u64, String> {
        let room_id = format!("u:{uid}");
        let prefix = format!("{room_id}\0");
        let mut files_to_delete: Vec<(String, String)> = Vec::new();
        let freed = {
            let guard = self.db.read().map_err(lock_err)?;
            let w = guard.begin_write().map_err(redb_err)?;
            let mut total_freed = 0u64;
            {
                let mut env_tbl = w.open_table(SOCIAL_ENV_BY_ROOM_TABLE).map_err(redb_err)?;
                let mut idx_tbl = w.open_table(SOCIAL_MSG_ID_INDEX_TABLE).map_err(redb_err)?;
                let mut state_tbl = w.open_table(SOCIAL_STATES_TABLE).map_err(redb_err)?;
                let mut b_tbl = w.open_table(SOCIAL_BUNDLES_META_TABLE).map_err(redb_err)?;
                let mut bidx_tbl = w.open_table(SOCIAL_BUNDLE_ID_INDEX_TABLE).map_err(redb_err)?;
                let mut q_tbl = w.open_table(SOCIAL_QUOTA_LEDGER_TABLE).map_err(redb_err)?;

                let mut env_keys = Vec::new();
                for it in env_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, vg) = it.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    env_keys.push((kg.value().to_string(), vg.value().len() as u64));
                }
                let mut msg_freed_count = 0u64;
                let mut msg_freed_bytes = 0u64;
                for (ek, sz) in env_keys {
                    if env_tbl.remove(ek.as_str()).map_err(redb_err)?.is_some() {
                        msg_freed_count += 1;
                        msg_freed_bytes = msg_freed_bytes.saturating_add(sz);
                        total_freed = total_freed.saturating_add(sz);
                    }
                }
                let mut idx_keys = Vec::new();
                for it in idx_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, _) = it.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    idx_keys.push(kg.value().to_string());
                }
                for ik in idx_keys {
                    let _ = idx_tbl.remove(ik.as_str());
                }
                let mut st_keys = Vec::new();
                for it in state_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, _) = it.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    st_keys.push(kg.value().to_string());
                }
                for sk in st_keys {
                    let _ = state_tbl.remove(sk.as_str());
                }
                let mut b_keys = Vec::new();
                for it in b_tbl.range(prefix.as_str()..).map_err(redb_err)? {
                    let (kg, vg) = it.map_err(redb_err)?;
                    if !kg.value().starts_with(&prefix) {
                        break;
                    }
                    if let Ok(bm) = serde_json::from_slice::<SocialBundleMeta>(vg.value()) {
                        b_keys.push((kg.value().to_string(), bm.bundle_id, bm.total_bytes));
                    }
                }
                let mut bnd_freed_count = 0u64;
                let mut bnd_freed_bytes = 0u64;
                for (bk, bid, sz) in b_keys {
                    if b_tbl.remove(bk.as_str()).map_err(redb_err)?.is_some() {
                        let _ = bidx_tbl.remove(bid.as_str());
                        bnd_freed_count += 1;
                        bnd_freed_bytes = bnd_freed_bytes.saturating_add(sz);
                        total_freed = total_freed.saturating_add(sz);
                        files_to_delete.push((room_id.clone(), bid));
                    }
                }
                if msg_freed_count > 0 || bnd_freed_count > 0 {
                    let mut uq = q_tbl
                        .get(uid)
                        .map_err(redb_err)?
                        .and_then(|g| serde_json::from_slice::<QuotaUsageRecord>(g.value()).ok())
                        .unwrap_or_default();
                    uq.msg_count = uq.msg_count.saturating_sub(msg_freed_count);
                    uq.msg_bytes = uq.msg_bytes.saturating_sub(msg_freed_bytes);
                    uq.bundle_count = uq.bundle_count.saturating_sub(bnd_freed_count);
                    uq.bundle_bytes = uq.bundle_bytes.saturating_sub(bnd_freed_bytes);
                    let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                    q_tbl.insert(uid, qb.as_slice()).map_err(redb_err)?;
                }
            }
            w.commit().map_err(redb_err)?;
            total_freed
        };
        for (rid, bid) in files_to_delete {
            self.delete_bundle_files(&rid, &bid);
        }
        Ok(freed)
    }
}

const MAX_SOCIAL_TTL_SEC: u64 = 30 * 86_400;

fn clamp_ttl_sec_to_ms(ttl_sec: u64, max_ttl_ms: i64) -> i64 {
    let max_sec = ((max_ttl_ms.max(0) / 1000) as u64).min(MAX_SOCIAL_TTL_SEC).max(1);
    let capped_sec = ttl_sec.min(max_sec);
    (capped_sec as i64).saturating_mul(1000)
}

fn dir_bytes_recursive(dir: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                total = total.saturating_add(dir_bytes_recursive(&p));
            } else if let Ok(m) = entry.metadata() {
                total = total.saturating_add(m.len());
            }
        }
    }
    total
}

fn clean_orphan_parts(dir: &Path, max_age: Duration) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                clean_orphan_parts(&p, max_age);
            } else if p.extension().and_then(|s| s.to_str()) == Some("part") {
                if let Ok(m) = entry.metadata() {
                    if let Ok(mod_t) = m.modified() {
                        if mod_t.elapsed().unwrap_or_default() > max_age {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{random_hex, sha256_hex};
    use crate::protocol::now_ms;

    #[test]
    fn u64_max_ttl_sec_clamps_safely_for_social_envelopes_and_bundles() {
        let dir = std::env::temp_dir().join(format!("cat-social-ttl-clamp-{}", random_hex(6)));
        let st = SocialStorage::open(&dir, "node-ttl", 7, 64 * 1024 * 1024, None).unwrap();
        let now = now_ms();

        // 1. Envelope with ttl_sec = u64::MAX must clamp to retention_ms (7d), NOT wrap negative and be rejected as Expired!
        let env = RelayEnvelope {
            req_id: "r1".into(),
            msg_id: "m_max_ttl".into(),
            dedupe_key: "dk_max_ttl".into(),
            from_peer: "u_a:d_1".into(),
            from_machine: "m1".into(),
            target_entity: "dm:u_a:u_b".into(),
            origin_kind: "social_dm".into(),
            external_event_id: None,
            created_at_ms: now - 5_000,
            ttl_sec: u64::MAX,
            compression: "none".into(),
            nonce_hex: "0".repeat(24),
            ciphertext_b64: "AAAA".into(),
            plain_sha256: sha256_hex(b"hello"),
            backfill: false,
            drain_handoff: false,
            node_id: None,
            node_seq: 0,
            access_token: None,
            from_uid: Some("u_a".into()),
            enc_scheme: None,
            key_epoch: None,
            key_id: None,
            msg_salt_hex: None,
            sender_device_cert: None,
            sender_sig_hex: None,
            eph_x25519_pk: None,
        };
        match st.store_envelope(env, "u_a", 16 * 1024 * 1024, now).unwrap() {
            SocialStoreEnvelopeOutcome::Stored(_) => {}
            other => panic!("expected Stored for u64::MAX ttl_sec, got {other:?}"),
        }

        // 2. Completed bundle with ttl_sec = u64::MAX must clamp to retention_ms and be GC'd once past 7d (never live forever!)
        let payload = b"CATLINK-SOCIAL-TTL-CLAMP-BUNDLE";
        let bm = SocialBundleMeta {
            bundle_id: "bnd_max_ttl".into(),
            bundle_sha256: sha256_hex(payload),
            total_bytes: payload.len() as u64,
            room_id: "dm:u_a:u_b".into(),
            uploader_uid: "u_a".into(),
            uploader_peer: "u_a:d_1".into(),
            expected_uids: vec!["u_a".into(), "u_b".into()],
            acked_by_uid: Default::default(),
            created_at_ms: now - 8 * 86_400_000,
            ttl_sec: u64::MAX,
            completed: false,
        };
        st.init_bundle_upload(bm, 16 * 1024 * 1024).unwrap();
        st.write_bundle_chunk("bnd_max_ttl", "u_a:d_1", 0, payload).unwrap();
        st.finalize_bundle_upload("bnd_max_ttl", "u_a:d_1").unwrap();

        let rep = st.run_gc_blocking(now).unwrap();
        assert_eq!(rep.expired_bundles, 1, "u64::MAX bundle must clamp and expire in GC");
        assert!(st.find_bundle_meta_by_id("bnd_max_ttl").unwrap().is_none());

        drop(st);
        let _ = fs::remove_dir_all(&dir);
    }
}
