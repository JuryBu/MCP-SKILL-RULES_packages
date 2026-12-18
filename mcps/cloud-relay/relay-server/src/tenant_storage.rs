use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use redb::{Database, ReadableTable, ReadableTableMetadata, TableDefinition};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::crypto::{compute_item_digest, compute_state_digest, ct_eq, xor_in_place};
use crate::domain_crypto::validate_cbin_v2_header_and_size;
use crate::domain_protocol::{
    AccessPassRecord, DomainMetaOpRecord, DomainSnapshotChunk, DomainTopology, TenantBundleMeta,
    TenantQuotaUsage, TenantRecord, TenantWebhookRecord, GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES,
    GUEST_RANGE_SYNC_MAX_SUMMARY_IDS,
};
use crate::protocol::{
    BucketSummary, RangeSyncReq, RangeSyncRes, RelayEnvelope, StateTrackUpdate, TombstoneRecord,
    BUCKET_DURATION_MS,
};
use crate::social_protocol::{
    SOCIAL_MAX_BUNDLE_PLAIN_BYTES, SOCIAL_MAX_BUNDLE_WIRE_BYTES, SOCIAL_MAX_FETCH_BYTES,
    SOCIAL_MAX_FETCH_IDS,
};

// Native redb tuple composite keys (100% immune to NUL-byte key injection).
const DOMAIN_META_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("domain_meta");
const TENANTS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("tenants");
const ACCESS_PASSES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("access_passes");
const TENANT_WEBHOOKS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("tenant_webhooks");
const TENANT_ENV_TABLE: TableDefinition<(&str, &str, u64, u64), &[u8]> =
    TableDefinition::new("tenant_env");
const TENANT_MSG_IDX_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("tenant_msg_idx");
const TENANT_DEDUPE_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("tenant_dedupe");
const TENANT_STATES_TABLE: TableDefinition<(&str, &str, &str, &str), &[u8]> =
    TableDefinition::new("tenant_states");
const TENANT_TOMBS_TABLE: TableDefinition<(&str, &str, &str, &str), &[u8]> =
    TableDefinition::new("tenant_tombs");
const TENANT_BUNDLES_TABLE: TableDefinition<(&str, &str), &[u8]> =
    TableDefinition::new("tenant_bundles");
const TENANT_QUOTA_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("tenant_quota");
const DOMAIN_META_OPLOG_TABLE: TableDefinition<u64, &[u8]> =
    TableDefinition::new("domain_meta_oplog");
const DOMAIN_PENDING_REPL_TABLE: TableDefinition<(&str, u64), &[u8]> =
    TableDefinition::new("domain_pending_repl");
const REVOKED_DELEGATIONS_TABLE: TableDefinition<&str, &[u8]> =
    TableDefinition::new("revoked_delegations");

const META_DOMAIN_ROOT_PK: &str = "domain_root_pk";
const META_DOMAIN_ID: &str = "domain_id";
const META_DOMAIN_TOPOLOGY_RAW: &str = "domain_topology_raw";
const META_TENANT_SEQ: &str = "tenant_seq";
const META_OPLOG_SEQ: &str = "oplog_seq";
const META_OPLOG_MIN_SEQ: &str = "oplog_min_seq";
const META_GUEST_POOL_USED_BYTES: &str = "guest_pool_used_bytes";
const META_DEFAULT_TENANT_QUOTA: &str = "default_tenant_quota_bytes";
const META_GUEST_POOL_QUOTA: &str = "guest_pool_quota_bytes";

const MAX_FUTURE_SKEW_MS: i64 = 300_000;
const OPLOG_MAX_ENTRIES: u64 = 2048;
const COMPACT_MIN_FILE_BYTES: u64 = 64 * 1024 * 1024;
const COMPACT_MIN_INTERVAL_MS: i64 = 6 * 3600 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TenantMsgIdxRecord {
    bucket_id: u64,
    node_seq: u64,
    byte_size: u64,
    created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TenantDedupeRecord {
    msg_id: String,
    node_seq: u64,
}

#[derive(Clone, Debug)]
pub enum TenantStoreEnvelopeOutcome {
    Stored(RelayEnvelope),
    Duplicate { msg_id: String, node_seq: u64 },
    Tombstoned,
    Expired,
    InvalidTimestamp,
    QuotaExceeded { used: u64, limit: u64 },
    GuestPoolQuotaExceeded { used: u64, limit: u64 },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TenantBundleReleaseOutcome {
    NotFound,
    Acked { remaining_devices: usize },
    Released,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct TenantStorageStats {
    pub tenants: u64,
    pub passes: u64,
    pub webhooks: u64,
    pub stored_messages: u64,
    pub stored_bundles: u64,
    pub guest_pool_used_bytes: u64,
    pub guest_pool_quota_bytes: u64,
    pub db_file_bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct TenantGcReport {
    pub expired_messages: u64,
    pub expired_bundles: u64,
    pub compacted: bool,
}

#[derive(Clone, Debug)]
pub enum PullDomainMetaOutcome {
    Ops {
        ops: Vec<DomainMetaOpRecord>,
        latest_seq: u64,
        has_more: bool,
    },
    SnapshotRequired {
        min_available_seq: u64,
        latest_seq: u64,
        chunks: Vec<DomainSnapshotChunk>,
    },
}

pub struct TenantStorage {
    db: Arc<RwLock<Database>>,
    db_path: PathBuf,
    bundles_root: PathBuf,
    node_id: String,
    retention_days: u64,
    default_tenant_quota_bytes: AtomicU64,
    guest_pool_quota_bytes: AtomicU64,
    last_compact_ms: AtomicI64,
    compact_mutex: Arc<Mutex<()>>,
}

fn redb_err<E: std::fmt::Display>(e: E) -> String {
    format!("tenant redb error: {e}")
}

fn lock_err<E: std::fmt::Display>(e: E) -> String {
    format!("tenant db lock error: {e}")
}

fn bucket_for(created_at_ms: i64) -> u64 {
    if created_at_ms <= 0 {
        0
    } else {
        (created_at_ms / BUCKET_DURATION_MS) as u64
    }
}

fn read_u64_meta(tbl: &impl ReadableTable<&'static str, &'static [u8]>, key: &str) -> Result<u64, String> {
    Ok(tbl
        .get(key)
        .map_err(redb_err)?
        .and_then(|g| g.value().try_into().ok().map(u64::from_be_bytes))
        .unwrap_or(0))
}

fn sanitize_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || id.contains("..")
    {
        return Err("INVALID_BUNDLE_ID".to_string());
    }
    Ok(())
}

impl TenantStorage {
    pub fn open(
        data_dir: &Path,
        node_id: &str,
        retention_days: u64,
        default_tenant_quota_bytes: u64,
        guest_pool_quota_bytes: u64,
        initial_domain_root_pk: Option<&str>,
        compact_mutex: Arc<Mutex<()>>,
    ) -> Result<Self, String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("failed to create tenant data_dir: {e}"))?;
        let bundles_root = data_dir.join("tenant_bundles");
        fs::create_dir_all(&bundles_root)
            .map_err(|e| format!("failed to create tenant_bundles dir: {e}"))?;

        let db_path = data_dir.join("tenants.redb");
        let db = Database::builder()
            .set_cache_size(2 * 1024 * 1024) // Strict 2 MiB cache bound for 256M hosts
            .create(&db_path)
            .map_err(|e| format!("failed to open tenants.redb: {e}"))?;

        let eff_default_quota;
        let eff_pool_quota;
        {
            let w = db.begin_write().map_err(redb_err)?;
            {
                let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANTS_TABLE).map_err(redb_err)?;
                let _ = w.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_DEDUPE_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
                let _ = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;
                let _ = w.open_table(DOMAIN_META_OPLOG_TABLE).map_err(redb_err)?;
                let _ = w.open_table(DOMAIN_PENDING_REPL_TABLE).map_err(redb_err)?;
                let _ = w.open_table(REVOKED_DELEGATIONS_TABLE).map_err(redb_err)?;

                if meta.get(META_DEFAULT_TENANT_QUOTA).map_err(redb_err)?.is_none() {
                    let v = default_tenant_quota_bytes.max(32 * 1024 * 1024);
                    meta.insert(META_DEFAULT_TENANT_QUOTA, v.to_be_bytes().as_slice())
                        .map_err(redb_err)?;
                }
                if meta.get(META_GUEST_POOL_QUOTA).map_err(redb_err)?.is_none() {
                    let v = guest_pool_quota_bytes.max(64 * 1024 * 1024);
                    meta.insert(META_GUEST_POOL_QUOTA, v.to_be_bytes().as_slice())
                        .map_err(redb_err)?;
                }
                if let Some(pk) = initial_domain_root_pk {
                    let norm = pk.trim().to_ascii_lowercase();
                    if !norm.is_empty() && meta.get(META_DOMAIN_ROOT_PK).map_err(redb_err)?.is_none() {
                        meta.insert(META_DOMAIN_ROOT_PK, norm.as_bytes())
                            .map_err(redb_err)?;
                    }
                }
                eff_default_quota = read_u64_meta(&meta, META_DEFAULT_TENANT_QUOTA)?.max(32 * 1024 * 1024);
                eff_pool_quota = read_u64_meta(&meta, META_GUEST_POOL_QUOTA)?.max(64 * 1024 * 1024);
            }
            w.commit().map_err(redb_err)?;
        }

        Ok(Self {
            db: Arc::new(RwLock::new(db)),
            db_path,
            bundles_root,
            node_id: node_id.to_string(),
            retention_days: retention_days.clamp(1, 3650),
            default_tenant_quota_bytes: AtomicU64::new(eff_default_quota),
            guest_pool_quota_bytes: AtomicU64::new(eff_pool_quota),
            last_compact_ms: AtomicI64::new(0),
            compact_mutex,
        })
    }

    pub fn get_default_tenant_quota_bytes(&self) -> u64 {
        self.default_tenant_quota_bytes.load(Ordering::Relaxed)
    }

    pub fn get_guest_pool_quota_bytes(&self) -> u64 {
        self.guest_pool_quota_bytes.load(Ordering::Relaxed)
    }

    pub fn get_peer_watermark(&self, peer_node_id: &str) -> Result<u64, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        let k = format!("peer_wm:{peer_node_id}");
        read_u64_meta(&tbl, &k)
    }

    pub fn set_peer_watermark(&self, peer_node_id: &str, seq: u64) -> Result<(), String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let k = format!("peer_wm:{peer_node_id}");
            tbl.insert(k.as_str(), seq.to_be_bytes().as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_guest_pool_used_bytes(&self) -> Result<u64, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        read_u64_meta(&tbl, META_GUEST_POOL_USED_BYTES)
    }

    pub fn get_domain_root_pk(&self) -> Result<Option<String>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        Ok(tbl
            .get(META_DOMAIN_ROOT_PK)
            .map_err(redb_err)?
            .and_then(|v| std::str::from_utf8(v.value()).ok().map(|s| s.to_string())))
    }

    pub fn get_domain_topology_raw(&self) -> Result<Option<serde_json::Value>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        let Some(val) = tbl.get(META_DOMAIN_TOPOLOGY_RAW).map_err(redb_err)? else {
            return Ok(None);
        };
        let parsed: serde_json::Value =
            serde_json::from_slice(val.value()).map_err(|e| format!("corrupt domain topology: {e}"))?;
        Ok(Some(parsed))
    }

    pub fn get_domain_topology(&self) -> Result<Option<DomainTopology>, String> {
        let Some(raw) = self.get_domain_topology_raw()? else {
            return Ok(None);
        };
        let parsed: DomainTopology =
            serde_json::from_value(raw).map_err(|e| format!("corrupt DomainTopology: {e}"))?;
        Ok(Some(parsed))
    }

    pub fn save_domain_topology(
        &self,
        raw_val: &serde_json::Value,
        parsed: &DomainTopology,
    ) -> Result<(), String> {
        let raw_bytes = serde_json::to_vec(raw_val).map_err(|e| format!("{e}"))?;
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            meta.insert(META_DOMAIN_ROOT_PK, parsed.domain_root_pk.as_bytes())
                .map_err(redb_err)?;
            meta.insert(META_DOMAIN_ID, parsed.domain_id.as_bytes())
                .map_err(redb_err)?;
            meta.insert(META_DOMAIN_TOPOLOGY_RAW, raw_bytes.as_slice())
                .map_err(redb_err)?;
            let def_q = parsed.default_tenant_quota_bytes.max(32 * 1024 * 1024);
            let pool_q = parsed.guest_pool_quota_bytes.max(64 * 1024 * 1024);
            meta.insert(META_DEFAULT_TENANT_QUOTA, def_q.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            meta.insert(META_GUEST_POOL_QUOTA, pool_q.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            self.default_tenant_quota_bytes.store(def_q, Ordering::Relaxed);
            self.guest_pool_quota_bytes.store(pool_q, Ordering::Relaxed);
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    // ---- Tenants & Access Passes ----

    pub fn get_tenant(&self, uid: &str) -> Result<Option<TenantRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANTS_TABLE).map_err(redb_err)?;
        let Some(v) = tbl.get(uid).map_err(redb_err)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(v.value()).map_err(|e| format!("{e}"))?))
    }

    pub fn list_tenants(&self) -> Result<Vec<TenantRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANTS_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.iter().map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            if let Ok(rec) = serde_json::from_slice::<TenantRecord>(vg.value()) {
                out.push(rec);
            }
        }
        Ok(out)
    }

    /// Monotonic state lattice merge:
    /// `(rejoin_epoch, status_rank[kicked > left > active], policy_ver, updated_at_ms)`.
    pub fn upsert_tenant_monotonic(
        &self,
        mut incoming: TenantRecord,
    ) -> Result<(TenantRecord, bool), String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let (eff, updated) = {
            let mut tbl = w.open_table(TENANTS_TABLE).map_err(redb_err)?;
            let existing = tbl
                .get(incoming.uid.as_str())
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantRecord>(v.value()).ok());
            match existing {
                Some(old) => {
                    // Cryptographic anti-resurrection barrier: once kicked at old.kicked_at_ms > 0,
                    // an incoming active record CANNOT overwrite kicked unless its pass was issued STRICTLY AFTER kicked_at_ms!
                    if old.kicked_at_ms > 0
                        && incoming.status == "active"
                        && incoming.pass_issued_at_ms <= old.kicked_at_ms
                    {
                        return Ok((old, false));
                    }
                    // Always preserve monotonic kicked_at_ms ceiling across rejoins
                    incoming.kicked_at_ms = incoming.kicked_at_ms.max(old.kicked_at_ms);
                    incoming.pass_issued_at_ms = incoming.pass_issued_at_ms.max(old.pass_issued_at_ms);
                    if incoming.lattice_key() > old.lattice_key() {
                        let bytes = serde_json::to_vec(&incoming).map_err(|e| format!("{e}"))?;
                        tbl.insert(incoming.uid.as_str(), bytes.as_slice())
                            .map_err(redb_err)?;
                        (incoming, true)
                    } else {
                        (old, false)
                    }
                }
                None => {
                    let bytes = serde_json::to_vec(&incoming).map_err(|e| format!("{e}"))?;
                    tbl.insert(incoming.uid.as_str(), bytes.as_slice())
                        .map_err(redb_err)?;
                    (incoming, true)
                }
            }
        };
        w.commit().map_err(redb_err)?;
        Ok((eff, updated))
    }

    pub fn get_access_pass(&self, pass_id: &str) -> Result<Option<AccessPassRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
        let Some(v) = tbl.get(pass_id).map_err(redb_err)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(v.value()).map_err(|e| format!("{e}"))?))
    }

    pub fn list_access_passes(&self) -> Result<Vec<AccessPassRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.iter().map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            if let Ok(rec) = serde_json::from_slice::<AccessPassRecord>(vg.value()) {
                out.push(rec);
            }
        }
        Ok(out)
    }

    pub fn upsert_access_pass(&self, mut rec: AccessPassRecord) -> Result<AccessPassRecord, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let merged = {
            let mut tbl = w.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
            if let Some(old) = tbl
                .get(rec.pass_id.as_str())
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<AccessPassRecord>(v.value()).ok())
            {
                let mut uids: BTreeSet<String> = old.redeemed_uids.iter().cloned().collect();
                for u in &rec.redeemed_uids {
                    uids.insert(u.clone());
                }
                // Preserve full pass metadata if incoming record is a revocation-only shell (issued_at_sec == 0)
                if rec.issued_at_sec == 0 && old.issued_at_sec > 0 {
                    let next_revoked = rec.revoked || old.revoked;
                    let next_used = rec.used_count.max(old.used_count).max(uids.len() as u16);
                    let next_ts = rec.updated_at_ms.max(old.updated_at_ms);
                    rec = old;
                    rec.revoked = next_revoked;
                    rec.used_count = next_used;
                    rec.redeemed_uids = uids.into_iter().collect();
                    rec.updated_at_ms = next_ts;
                } else {
                    rec.revoked = rec.revoked || old.revoked;
                    rec.used_count = rec.used_count.max(old.used_count).max(uids.len() as u16);
                    rec.redeemed_uids = uids.into_iter().collect();
                    rec.updated_at_ms = rec.updated_at_ms.max(old.updated_at_ms);
                }
            }
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            tbl.insert(rec.pass_id.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
            rec
        };
        w.commit().map_err(redb_err)?;
        Ok(merged)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn redeem_access_pass_atomic(
        &self,
        pass_id: &str,
        domain_id: &str,
        uid: &str,
        issued_at_sec: u32,
        exp_sec: u32,
        max_uses: u16,
        scope: &str,
        allow_remote_relay: bool,
        quota_mb: u32,
        bound_uid: Option<String>,
        label: &str,
        now_ms: i64,
    ) -> Result<AccessPassRecord, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let res = {
            let mut tbl = w.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
            let mut rec = tbl
                .get(pass_id)
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<AccessPassRecord>(v.value()).ok())
                .unwrap_or_else(|| AccessPassRecord {
                    pass_id: pass_id.to_string(),
                    domain_id: domain_id.to_string(),
                    issued_at_sec,
                    exp_sec,
                    max_uses,
                    used_count: 0,
                    redeemed_uids: Vec::new(),
                    scope: scope.to_string(),
                    allow_remote_relay,
                    quota_mb,
                    bound_uid,
                    label: label.to_string(),
                    revoked: false,
                    updated_at_ms: now_ms,
                });
            if rec.revoked {
                return Err("PASS_REVOKED: access pass has been revoked".to_string());
            }
            if !rec.redeemed_uids.iter().any(|u| u == uid) {
                if rec.used_count >= rec.max_uses {
                    return Err(format!(
                        "PASS_EXHAUSTED: pass {pass_id} already reached max_uses {}",
                        rec.max_uses
                    ));
                }
                rec.used_count = rec.used_count.saturating_add(1);
                rec.redeemed_uids.push(uid.to_string());
                rec.updated_at_ms = now_ms;
            }
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            tbl.insert(pass_id, bytes.as_slice()).map_err(redb_err)?;
            rec
        };
        w.commit().map_err(redb_err)?;
        Ok(res)
    }

    pub fn revoke_access_pass(&self, pass_id: &str, now_ms: i64) -> Result<bool, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?;
            let mut rec = tbl
                .get(pass_id)
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<AccessPassRecord>(v.value()).ok())
                .unwrap_or_else(|| AccessPassRecord {
                    pass_id: pass_id.to_string(),
                    domain_id: String::new(),
                    issued_at_sec: 0,
                    exp_sec: 0,
                    max_uses: 1,
                    used_count: 0,
                    redeemed_uids: Vec::new(),
                    scope: "chat_only".to_string(),
                    allow_remote_relay: false,
                    quota_mb: 0,
                    bound_uid: None,
                    label: String::new(),
                    revoked: true,
                    updated_at_ms: now_ms,
                });
            rec.revoked = true;
            rec.updated_at_ms = rec.updated_at_ms.max(now_ms);
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            tbl.insert(pass_id, bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(true)
    }

    // ---- Local Revoked Delegations Registry ----

    pub fn revoke_delegation_local(
        &self,
        delegation_id: &str,
        delegatee_pk: Option<&str>,
        revoked_at_ms: i64,
    ) -> Result<(), String> {
        let val = serde_json::json!({
            "delegation_id": delegation_id,
            "delegatee_pk": delegatee_pk.map(|s| s.to_ascii_lowercase()),
            "revoked_at_ms": revoked_at_ms,
        });
        let bytes = serde_json::to_vec(&val).map_err(|e| format!("{e}"))?;
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(REVOKED_DELEGATIONS_TABLE).map_err(redb_err)?;
            tbl.insert(delegation_id, bytes.as_slice()).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn is_delegation_revoked_local(&self, delegation_id: &str) -> bool {
        let Ok(g) = self.db.read() else { return false };
        let Ok(r) = g.begin_read() else { return false };
        let Ok(tbl) = r.open_table(REVOKED_DELEGATIONS_TABLE) else { return false };
        tbl.get(delegation_id).ok().flatten().is_some()
    }

    pub fn list_revoked_delegations_local(&self) -> Result<Vec<String>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(REVOKED_DELEGATIONS_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.iter().map_err(redb_err)? {
            let (kg, _) = item.map_err(redb_err)?;
            out.push(kg.value().to_string());
        }
        Ok(out)
    }

    // ---- Tenant Webhooks ----

    pub fn register_tenant_webhook(&self, rec: TenantWebhookRecord) -> Result<(), String> {
        let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
            tbl.insert(rec.hook_token.as_str(), bytes.as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_tenant_webhook(&self, hook_token: &str) -> Result<Option<TenantWebhookRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
        let Some(v) = tbl.get(hook_token).map_err(redb_err)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(v.value()).map_err(|e| format!("{e}"))?))
    }

    pub fn delete_tenant_webhooks(&self, tenant_uid: &str) -> Result<usize, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let deleted = {
            let mut wh_tbl = w.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
            let mut tokens = Vec::new();
            for item in wh_tbl.iter().map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if let Ok(rec) = serde_json::from_slice::<TenantWebhookRecord>(vg.value()) {
                    if rec.tenant_uid == tenant_uid {
                        tokens.push(kg.value().to_string());
                    }
                }
            }
            let count = tokens.len();
            for tok in tokens {
                let _ = wh_tbl.remove(tok.as_str());
            }
            count
        };
        w.commit().map_err(redb_err)?;
        Ok(deleted)
    }

    pub fn list_tenant_webhooks(&self, tenant_uid: &str) -> Result<Vec<TenantWebhookRecord>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl.iter().map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            if let Ok(rec) = serde_json::from_slice::<TenantWebhookRecord>(vg.value()) {
                if rec.tenant_uid == tenant_uid {
                    out.push(rec);
                }
            }
        }
        Ok(out)
    }

    pub fn get_tenant_quota_usage(&self, uid: &str) -> Result<TenantQuotaUsage, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;
        let mut usage = tbl
            .get(uid)
            .map_err(redb_err)?
            .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
            .unwrap_or_default();
        usage.total_bytes = usage.msg_bytes.saturating_add(usage.bundle_bytes);
        Ok(usage)
    }
}

impl TenantStorage {
    // ---- Envelopes, State Tracks, Recalls & Bounded RangeSync ----

    pub fn store_tenant_envelope(
        &self,
        mut env: RelayEnvelope,
        tenant_uid: &str,
        tenant_quota_limit: u64,
        now: i64,
    ) -> Result<TenantStoreEnvelopeOutcome, String> {
        if env.created_at_ms > now.saturating_add(MAX_FUTURE_SKEW_MS) {
            return Ok(TenantStoreEnvelopeOutcome::InvalidTimestamp);
        }
        let max_ttl_ms = (self.retention_days as i64).saturating_mul(86_400_000);
        if now.saturating_sub(env.created_at_ms) > max_ttl_ms {
            return Ok(TenantStoreEnvelopeOutcome::Expired);
        }

        let entity = env.target_entity.clone();
        let msg_id = env.msg_id.clone();
        let dedupe_key = env.dedupe_key.clone();
        let bucket_id = bucket_for(env.created_at_ms);
        let pool_limit = self.get_guest_pool_quota_bytes();

        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut env_tbl = w.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
            let mut idx_tbl = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
            let mut ded_tbl = w.open_table(TENANT_DEDUPE_TABLE).map_err(redb_err)?;
            let tomb_tbl = w.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;

            // Check tombstone
            if tomb_tbl
                .get((tenant_uid, entity.as_str(), "message", msg_id.as_str()))
                .map_err(redb_err)?
                .is_some()
            {
                return Ok(TenantStoreEnvelopeOutcome::Tombstoned);
            }
            // Check duplicate by msg_id
            if let Some(ex) = idx_tbl
                .get((tenant_uid, entity.as_str(), msg_id.as_str()))
                .map_err(redb_err)?
            {
                let rec: TenantMsgIdxRecord =
                    serde_json::from_slice(ex.value()).map_err(|e| format!("{e}"))?;
                return Ok(TenantStoreEnvelopeOutcome::Duplicate {
                    msg_id,
                    node_seq: rec.node_seq,
                });
            }
            // Check duplicate by dedupe_key
            if !dedupe_key.is_empty() {
                if let Some(ex) = ded_tbl
                    .get((tenant_uid, entity.as_str(), dedupe_key.as_str()))
                    .map_err(redb_err)?
                {
                    let rec: TenantDedupeRecord =
                        serde_json::from_slice(ex.value()).map_err(|e| format!("{e}"))?;
                    return Ok(TenantStoreEnvelopeOutcome::Duplicate {
                        msg_id: rec.msg_id,
                        node_seq: rec.node_seq,
                    });
                }
            }

            let next_seq = read_u64_meta(&meta, META_TENANT_SEQ)?.saturating_add(1);
            env.node_id = Some(self.node_id.clone());
            env.node_seq = next_seq;
            let env_bytes = serde_json::to_vec(&env).map_err(|e| format!("{e}"))?;
            let sz = env_bytes.len() as u64;

            let mut uq = q_tbl
                .get(tenant_uid)
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                .unwrap_or_default();
            let cur_tenant_used = uq.msg_bytes.saturating_add(uq.bundle_bytes);
            if cur_tenant_used.saturating_add(sz) > tenant_quota_limit {
                return Ok(TenantStoreEnvelopeOutcome::QuotaExceeded {
                    used: cur_tenant_used,
                    limit: tenant_quota_limit,
                });
            }
            let pool_used = read_u64_meta(&meta, META_GUEST_POOL_USED_BYTES)?;
            if pool_used.saturating_add(sz) > pool_limit {
                return Ok(TenantStoreEnvelopeOutcome::GuestPoolQuotaExceeded {
                    used: pool_used,
                    limit: pool_limit,
                });
            }

            meta.insert(META_TENANT_SEQ, next_seq.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            meta.insert(
                META_GUEST_POOL_USED_BYTES,
                pool_used.saturating_add(sz).to_be_bytes().as_slice(),
            )
            .map_err(redb_err)?;

            env_tbl
                .insert((tenant_uid, entity.as_str(), bucket_id, next_seq), env_bytes.as_slice())
                .map_err(redb_err)?;
            let idx = TenantMsgIdxRecord {
                bucket_id,
                node_seq: next_seq,
                byte_size: sz,
                created_at_ms: env.created_at_ms,
            };
            let idx_bytes = serde_json::to_vec(&idx).map_err(|e| format!("{e}"))?;
            idx_tbl
                .insert((tenant_uid, entity.as_str(), msg_id.as_str()), idx_bytes.as_slice())
                .map_err(redb_err)?;
            if !dedupe_key.is_empty() {
                let drec = TenantDedupeRecord {
                    msg_id: msg_id.clone(),
                    node_seq: next_seq,
                };
                let dbytes = serde_json::to_vec(&drec).map_err(|e| format!("{e}"))?;
                ded_tbl
                    .insert((tenant_uid, entity.as_str(), dedupe_key.as_str()), dbytes.as_slice())
                    .map_err(redb_err)?;
            }

            uq.msg_count = uq.msg_count.saturating_add(1);
            uq.msg_bytes = uq.msg_bytes.saturating_add(sz);
            uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
            let qbytes = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
            q_tbl.insert(tenant_uid, qbytes.as_slice()).map_err(redb_err)?;

            TenantStoreEnvelopeOutcome::Stored(env)
        };
        w.commit().map_err(redb_err)?;
        Ok(outcome)
    }

    pub fn upsert_tenant_state_track(
        &self,
        tenant_uid: &str,
        tenant_quota_limit: u64,
        st: &StateTrackUpdate,
    ) -> Result<bool, String> {
        let bytes = serde_json::to_vec(st).map_err(|e| format!("{e}"))?;
        if bytes.len() > 4096 {
            return Err("STATE_UPDATE_TOO_LARGE: exceeds 4096 byte cap".to_string());
        }
        let new_sz = bytes.len() as u64;
        let pool_limit = self.get_guest_pool_quota_bytes();

        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let updated = {
            let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let idx_tbl = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
            if idx_tbl
                .get((tenant_uid, st.target_entity.as_str(), st.msg_id.as_str()))
                .map_err(redb_err)?
                .is_none()
            {
                return Ok(false);
            }
            let mut st_tbl = w.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;
            let key = (
                tenant_uid,
                st.target_entity.as_str(),
                st.msg_id.as_str(),
                st.reporter_peer.as_str(),
            );
            let (should_write, old_sz) = match st_tbl.get(key).map_err(redb_err)? {
                Some(ex) => {
                    let old_len = ex.value().len() as u64;
                    let old: StateTrackUpdate =
                        serde_json::from_slice(ex.value()).map_err(|e| format!("{e}"))?;
                    let adv = st.stage > old.stage
                        || (st.stage == old.stage && st.ack_seq > old.ack_seq)
                        || (st.stage == 5
                            && old.stage == 5
                            && st.ack_seq == old.ack_seq
                            && old.result.as_deref() == Some("processing")
                            && matches!(st.result.as_deref(), Some("done") | Some("failed")));
                    (adv, old_len)
                }
                None => (true, 0u64),
            };
            if should_write {
                let delta_inc = new_sz.saturating_sub(old_sz);
                let delta_dec = old_sz.saturating_sub(new_sz);
                let mut uq = q_tbl
                    .get(tenant_uid)
                    .map_err(redb_err)?
                    .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                    .unwrap_or_default();
                let pool_used = read_u64_meta(&meta, META_GUEST_POOL_USED_BYTES)?;
                if delta_inc > 0 {
                    let cur_used = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                    if cur_used.saturating_add(delta_inc) > tenant_quota_limit {
                        return Err("QUOTA_EXCEEDED: tenant quota exceeded by state track".to_string());
                    }
                    if pool_used.saturating_add(delta_inc) > pool_limit {
                        return Err("QUOTA_EXCEEDED: guest pool quota exceeded by state track".to_string());
                    }
                }
                st_tbl.insert(key, bytes.as_slice()).map_err(redb_err)?;
                uq.msg_bytes = uq.msg_bytes.saturating_add(delta_inc).saturating_sub(delta_dec);
                uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                q_tbl.insert(tenant_uid, qb.as_slice()).map_err(redb_err)?;
                let next_pool = pool_used.saturating_add(delta_inc).saturating_sub(delta_dec);
                meta.insert(META_GUEST_POOL_USED_BYTES, next_pool.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
            should_write
        };
        w.commit().map_err(redb_err)?;
        Ok(updated)
    }

    pub fn recall_tenant_message(
        &self,
        tenant_uid: &str,
        entity: &str,
        msg_id: &str,
        now: i64,
    ) -> Result<bool, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let removed = {
            let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut env_tbl = w.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
            let mut idx_tbl = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
            let mut ded_tbl = w.open_table(TENANT_DEDUPE_TABLE).map_err(redb_err)?;
            let mut st_tbl = w.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
            let mut tomb_tbl = w.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;

            let Some(idx_g) = idx_tbl.remove((tenant_uid, entity, msg_id)).map_err(redb_err)? else {
                return Ok(false);
            };
            let idx: TenantMsgIdxRecord =
                serde_json::from_slice(idx_g.value()).map_err(|e| format!("{e}"))?;
            if let Some(ev_g) = env_tbl
                .remove((tenant_uid, entity, idx.bucket_id, idx.node_seq))
                .map_err(redb_err)?
            {
                if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(ev_g.value()) {
                    if !env.dedupe_key.is_empty() {
                        let _ = ded_tbl.remove((tenant_uid, entity, env.dedupe_key.as_str()));
                    }
                }
            }
            // Remove state tracks for this msg (unbounded prefix scan immune to non-ASCII msg_id)
            let mut st_keys = Vec::new();
            let mut st_freed_bytes = 0u64;
            for item in st_tbl
                .range((tenant_uid, entity, msg_id, "")..)
                .map_err(redb_err)?
            {
                let (kg, vg) = item.map_err(redb_err)?;
                let (a, b, c, d) = kg.value();
                if a != tenant_uid || b != entity || c != msg_id {
                    break;
                }
                st_freed_bytes = st_freed_bytes.saturating_add(vg.value().len() as u64);
                st_keys.push((a.to_string(), b.to_string(), c.to_string(), d.to_string()));
            }
            for (a, b, c, d) in st_keys {
                let _ = st_tbl.remove((a.as_str(), b.as_str(), c.as_str(), d.as_str()));
            }

            let tomb = TombstoneRecord {
                kind: "message".to_string(),
                target_id: msg_id.to_string(),
                deleted_at_ms: now,
            };
            let tbytes = serde_json::to_vec(&tomb).map_err(|e| format!("{e}"))?;
            tomb_tbl
                .insert((tenant_uid, entity, "message", msg_id), tbytes.as_slice())
                .map_err(redb_err)?;

            let total_freed = idx.byte_size.saturating_add(st_freed_bytes);
            let mut uq = q_tbl
                .get(tenant_uid)
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                .unwrap_or_default();
            uq.msg_count = uq.msg_count.saturating_sub(1);
            uq.msg_bytes = uq.msg_bytes.saturating_sub(total_freed);
            uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
            let qbytes = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
            q_tbl.insert(tenant_uid, qbytes.as_slice()).map_err(redb_err)?;

            let pool_used = read_u64_meta(&meta, META_GUEST_POOL_USED_BYTES)?;
            meta.insert(
                META_GUEST_POOL_USED_BYTES,
                pool_used.saturating_sub(total_freed).to_be_bytes().as_slice(),
            )
            .map_err(redb_err)?;
            true
        };
        w.commit().map_err(redb_err)?;
        Ok(removed)
    }

    pub fn reconcile_tenant_summary(
        &self,
        tenant_uid: &str,
        req: &RangeSyncReq,
        entities: &[String],
        now: i64,
    ) -> Result<RangeSyncRes, String> {
        let max_ttl_ms = (self.retention_days as i64).saturating_mul(86_400_000);
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let env_tbl = r.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
        let st_tbl = r.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
        let tomb_tbl = r.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;

        let mut total_count = 0u64;
        let mut total_xor = [0u8; 32];
        let mut bucket_map: BTreeMap<i64, (u64, [u8; 32], Vec<String>)> = BTreeMap::new();
        let mut state_xor = [0u8; 32];
        let mut msg_ids_in_scope: BTreeSet<String> = BTreeSet::new();
        let mut state_updates_all: Vec<StateTrackUpdate> = Vec::new();
        let mut state_bytes_acc = 0usize;
        let mut tombstones = Vec::new();

        for ent in entities {
            for item in env_tbl
                .range((tenant_uid, ent.as_str(), 0u64, 0u64)..=(tenant_uid, ent.as_str(), u64::MAX, u64::MAX))
                .map_err(redb_err)?
            {
                let (kg, vg) = item.map_err(redb_err)?;
                let b_id = kg.value().2 as i64;
                if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(vg.value()) {
                    if now.saturating_sub(env.created_at_ms) > max_ttl_ms {
                        continue;
                    }
                    let digest = compute_item_digest(&env.msg_id, &env.plain_sha256);
                    xor_in_place(&mut total_xor, &digest);
                    total_count = total_count.saturating_add(1);
                    let entry = bucket_map.entry(b_id).or_insert((0, [0u8; 32], Vec::new()));
                    entry.0 = entry.0.saturating_add(1);
                    xor_in_place(&mut entry.1, &digest);
                    entry.2.push(env.msg_id.clone());
                    msg_ids_in_scope.insert(env.msg_id);
                }
            }
            for item in st_tbl
                .range((tenant_uid, ent.as_str(), "", "")..)
                .map_err(redb_err)?
            {
                let (kg, vg) = item.map_err(redb_err)?;
                let (u, e, _, _) = kg.value();
                if u != tenant_uid || e != ent.as_str() {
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
            for item in tomb_tbl
                .range((tenant_uid, ent.as_str(), "", "")..)
                .map_err(redb_err)?
            {
                let (kg, vg) = item.map_err(redb_err)?;
                let (u, e, _, _) = kg.value();
                if u != tenant_uid || e != ent.as_str() {
                    break;
                }
                if let Ok(t) = serde_json::from_slice::<TombstoneRecord>(vg.value()) {
                    if tombstones.len() < 256 {
                        tombstones.push(t);
                    }
                }
            }
        }

        let server_total_xor = hex::encode(total_xor);
        let server_state_xor = hex::encode(state_xor);
        let items_match = total_count == req.total_count
            && ct_eq(server_total_xor.as_bytes(), req.total_xor_hex.to_ascii_lowercase().as_bytes());
        let states_match = match req.state_xor_hex.as_deref() {
            Some(c_sx) => ct_eq(server_state_xor.as_bytes(), c_sx.to_ascii_lowercase().as_bytes()),
            None => true,
        };
        if items_match && states_match {
            return Ok(RangeSyncRes {
                req_id: req.req_id.clone(),
                phase: "done".to_string(),
                in_sync: true,
                tombstones,
                diff_buckets: None,
                server_state_xor_hex: Some(server_state_xor),
                envelopes: Vec::new(),
                state_updates: Vec::new(),
                need_msg_ids: Vec::new(),
            });
        }

        let client_buckets: BTreeMap<i64, &BucketSummary> =
            req.buckets.iter().map(|b| (b.bucket_id, b)).collect();
        let mut all_bids: BTreeSet<i64> = bucket_map.keys().copied().collect();
        for &cbid in client_buckets.keys() {
            all_bids.insert(cbid);
        }

        let mut diff_buckets: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut emitted_ids = 0usize;
        let mut emitted_bytes = 0usize;
        for bid in all_bids {
            if emitted_ids >= GUEST_RANGE_SYNC_MAX_SUMMARY_IDS
                || emitted_bytes >= GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES
            {
                break;
            }
            match bucket_map.get(&bid) {
                Some((cnt, bxor, ids)) => {
                    let bhex = hex::encode(bxor);
                    let same = client_buckets
                        .get(&bid)
                        .map(|cb| {
                            cb.count == *cnt
                                && ct_eq(cb.xor_hex.to_ascii_lowercase().as_bytes(), bhex.as_bytes())
                        })
                        .unwrap_or(false);
                    if !same {
                        let mut bounded_ids = Vec::new();
                        for mid in ids {
                            let add_bytes = mid.len() + 4;
                            if emitted_ids >= GUEST_RANGE_SYNC_MAX_SUMMARY_IDS
                                || emitted_bytes.saturating_add(add_bytes) > GUEST_RANGE_SYNC_MAX_SUMMARY_BYTES
                            {
                                break;
                            }
                            emitted_ids += 1;
                            emitted_bytes += add_bytes;
                            bounded_ids.push(mid.clone());
                        }
                        diff_buckets.insert(bid.to_string(), bounded_ids);
                    }
                }
                None => {
                    // Client has a bucket that server does not -> include empty bucket so client triggers backfill
                    if let Some(cb) = client_buckets.get(&bid) {
                        if cb.count > 0 {
                            diff_buckets.insert(bid.to_string(), Vec::new());
                        }
                    }
                }
            }
        }

        let returned_states = if !states_match {
            state_updates_all
        } else {
            Vec::new()
        };

        Ok(RangeSyncRes {
            req_id: req.req_id.clone(),
            phase: "diff".to_string(),
            in_sync: false,
            tombstones,
            diff_buckets: Some(diff_buckets),
            server_state_xor_hex: Some(server_state_xor),
            envelopes: Vec::new(),
            state_updates: returned_states,
            need_msg_ids: Vec::new(),
        })
    }

    pub fn fetch_tenant_items(
        &self,
        tenant_uid: &str,
        req: &RangeSyncReq,
        entities: &[String],
    ) -> Result<RangeSyncRes, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let env_tbl = r.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
        let idx_tbl = r.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
        let st_tbl = r.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;

        // When client sends standard fetch with empty entities, resolve all entities belonging to this tenant_uid
        let search_entities: Vec<String> = if entities.is_empty() {
            let mut found = BTreeSet::new();
            for it in idx_tbl.range((tenant_uid, "", "")..).map_err(redb_err)? {
                let (kg, _) = it.map_err(redb_err)?;
                let (u, e, _) = kg.value();
                if u != tenant_uid {
                    break;
                }
                found.insert(e.to_string());
            }
            found.into_iter().collect()
        } else {
            entities.to_vec()
        };

        let mut envelopes = Vec::new();
        let mut total_bytes = 0usize;
        let mut seen_ids = BTreeSet::new();

        'outer_env: for mid in &req.want_msg_ids {
            if envelopes.len() >= SOCIAL_MAX_FETCH_IDS || !seen_ids.insert(mid.as_str()) {
                continue;
            }
            for ent in &search_entities {
                if let Some(ig) = idx_tbl.get((tenant_uid, ent.as_str(), mid.as_str())).map_err(redb_err)? {
                    let idx: TenantMsgIdxRecord =
                        serde_json::from_slice(ig.value()).map_err(|e| format!("{e}"))?;
                    if let Some(eg) = env_tbl
                        .get((tenant_uid, ent.as_str(), idx.bucket_id, idx.node_seq))
                        .map_err(redb_err)?
                    {
                        let sz = eg.value().len();
                        if !envelopes.is_empty() && total_bytes.saturating_add(sz) > SOCIAL_MAX_FETCH_BYTES {
                            break 'outer_env;
                        }
                        if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(eg.value()) {
                            total_bytes = total_bytes.saturating_add(sz);
                            envelopes.push(env);
                        }
                    }
                    break;
                }
            }
        }

        let mut state_updates = Vec::new();
        let mut seen_st_mids = BTreeSet::new();
        'outer_st: for mid in req.want_states_for.iter().take(SOCIAL_MAX_FETCH_IDS) {
            if !seen_st_mids.insert(mid.as_str()) {
                continue;
            }
            for ent in &search_entities {
                for item in st_tbl
                    .range((tenant_uid, ent.as_str(), mid.as_str(), "")..)
                    .map_err(redb_err)?
                {
                    let (kg, vg) = item.map_err(redb_err)?;
                    let (u, e, m, _) = kg.value();
                    if u != tenant_uid || e != ent.as_str() || m != mid.as_str() {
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
            tombstones: Vec::new(),
            diff_buckets: None,
            server_state_xor_hex: None,
            envelopes,
            state_updates,
            need_msg_ids: Vec::new(),
        })
    }
}

impl TenantStorage {
    // ---- Tenant CBIN-V2 Bundles (Strict Sequential Append + 30B Header Verification) ----

    fn bundle_paths(&self, tenant_uid: &str, bundle_id: &str) -> (PathBuf, PathBuf) {
        let dir = self.bundles_root.join(tenant_uid);
        (
            dir.join(format!("{bundle_id}.part")),
            dir.join(format!("{bundle_id}.cbin2")),
        )
    }

    pub fn has_tenant_bundle(&self, tenant_uid: &str, bundle_id: &str) -> Result<bool, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
        Ok(tbl.get((tenant_uid, bundle_id)).map_err(redb_err)?.is_some())
    }

    pub fn init_tenant_bundle_upload(
        &self,
        meta: TenantBundleMeta,
        tenant_quota_limit: u64,
    ) -> Result<bool, String> {
        sanitize_id(&meta.bundle_id)?;
        sanitize_id(&meta.tenant_uid)?;
        if meta.total_bytes == 0 || meta.total_bytes > SOCIAL_MAX_BUNDLE_WIRE_BYTES {
            return Err(format!(
                "BUNDLE_TOO_LARGE: {} exceeds max wire size {}",
                meta.total_bytes, SOCIAL_MAX_BUNDLE_WIRE_BYTES
            ));
        }
        let pool_limit = self.get_guest_pool_quota_bytes();
        let (part_path, _) = self.bundle_paths(&meta.tenant_uid, &meta.bundle_id);

        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let already = {
            let mut m_tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;

            if let Some(ex) = b_tbl
                .get((meta.tenant_uid.as_str(), meta.bundle_id.as_str()))
                .map_err(redb_err)?
            {
                let old: TenantBundleMeta =
                    serde_json::from_slice(ex.value()).map_err(|e| format!("{e}"))?;
                if old.completed
                    && ct_eq(old.bundle_sha256.as_bytes(), meta.bundle_sha256.as_bytes())
                {
                    return Ok(true);
                }
                return Err("BUNDLE_CONFLICT: bundle_id already exists".to_string());
            }

            let mut uq = q_tbl
                .get(meta.tenant_uid.as_str())
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                .unwrap_or_default();
            let used = uq.msg_bytes.saturating_add(uq.bundle_bytes);
            if used.saturating_add(meta.total_bytes) > tenant_quota_limit {
                return Err(format!(
                    "QUOTA_EXCEEDED: tenant quota {used}+{} > {tenant_quota_limit}",
                    meta.total_bytes
                ));
            }
            let pool_used = read_u64_meta(&m_tbl, META_GUEST_POOL_USED_BYTES)?;
            if pool_used.saturating_add(meta.total_bytes) > pool_limit {
                return Err(format!(
                    "QUOTA_EXCEEDED: guest pool quota {pool_used}+{} > {pool_limit}",
                    meta.total_bytes
                ));
            }

            if let Some(parent) = part_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("mkdir bundle dir: {e}"))?;
            }
            let _ = File::create(&part_path).map_err(|e| format!("create part file: {e}"))?;

            let bytes = serde_json::to_vec(&meta).map_err(|e| format!("{e}"))?;
            b_tbl
                .insert((meta.tenant_uid.as_str(), meta.bundle_id.as_str()), bytes.as_slice())
                .map_err(redb_err)?;

            uq.bundle_count = uq.bundle_count.saturating_add(1);
            uq.bundle_bytes = uq.bundle_bytes.saturating_add(meta.total_bytes);
            uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
            let qbytes = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
            q_tbl
                .insert(meta.tenant_uid.as_str(), qbytes.as_slice())
                .map_err(redb_err)?;
            m_tbl
                .insert(
                    META_GUEST_POOL_USED_BYTES,
                    pool_used.saturating_add(meta.total_bytes).to_be_bytes().as_slice(),
                )
                .map_err(redb_err)?;
            false
        };
        if let Err(e) = w.commit().map_err(redb_err) {
            if !already {
                let _ = fs::remove_file(&part_path);
            }
            return Err(e);
        }
        Ok(already)
    }

    /// Enforces STRICT sequential append (`offset == meta.written_bytes`), forbidding holes and header overwrites.
    pub fn write_tenant_bundle_chunk(
        &self,
        tenant_uid: &str,
        bundle_id: &str,
        uploader_peer: &str,
        offset: u64,
        data: &[u8],
    ) -> Result<(), String> {
        sanitize_id(bundle_id)?;
        let (part_path, _) = self.bundle_paths(tenant_uid, bundle_id);
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let mut meta: TenantBundleMeta = b_tbl
                .get((tenant_uid, bundle_id))
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice(v.value()).ok())
                .ok_or("BUNDLE_NOT_FOUND")?;
            if meta.completed {
                return Err("BUNDLE_ALREADY_COMPLETED".to_string());
            }
            if meta.uploader_peer != uploader_peer {
                return Err("FORBIDDEN_NOT_UPLOADER".to_string());
            }
            if offset != meta.written_bytes {
                return Err(format!(
                    "OUT_OF_ORDER_CHUNK: expected sequential offset {}, got {offset}",
                    meta.written_bytes
                ));
            }
            let next_written = offset
                .checked_add(data.len() as u64)
                .ok_or("BUNDLE_OFFSET_OVERFLOW")?;
            if next_written > meta.total_bytes {
                return Err("BUNDLE_SIZE_MISMATCH: chunk exceeds declared total_bytes".to_string());
            }

            let mut file = OpenOptions::new()
                .write(true)
                .open(&part_path)
                .map_err(|e| format!("open part file: {e}"))?;
            file.seek(SeekFrom::Start(offset))
                .map_err(|e| format!("seek part file: {e}"))?;
            file.write_all(data)
                .map_err(|e| format!("write part file: {e}"))?;
            meta.written_bytes = next_written;
            let bytes = serde_json::to_vec(&meta).map_err(|e| format!("{e}"))?;
            b_tbl
                .insert((tenant_uid, bundle_id), bytes.as_slice())
                .map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    /// Verifies exact file size, SHA-256, and full 30-byte CBIN-V2 header + exact wire stream size.
    /// Rolls back quota reservation and removes `.part` on any validation failure.
    pub fn finalize_tenant_bundle_upload(
        &self,
        tenant_uid: &str,
        bundle_id: &str,
        uploader_peer: &str,
    ) -> Result<TenantBundleMeta, String> {
        sanitize_id(bundle_id)?;
        let (part_path, final_path) = self.bundle_paths(tenant_uid, bundle_id);

        let meta_snapshot: TenantBundleMeta = {
            let g = self.db.read().map_err(lock_err)?;
            let r = g.begin_read().map_err(redb_err)?;
            let b_tbl = r.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let m: TenantBundleMeta = b_tbl
                .get((tenant_uid, bundle_id))
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice(v.value()).ok())
                .ok_or("BUNDLE_NOT_FOUND")?;
            if m.uploader_peer != uploader_peer {
                return Err("FORBIDDEN_NOT_UPLOADER".to_string());
            }
            if m.completed {
                return Ok(m);
            }
            m
        };

        // Stream hash and read first 30 bytes off-lock
        let verify_res: Result<(), String> = (|| {
            let mut f = File::open(&part_path).map_err(|e| format!("open part: {e}"))?;
            let actual_size = f.metadata().map_err(|e| format!("stat part: {e}"))?.len();
            if actual_size != meta_snapshot.total_bytes {
                return Err(format!(
                    "BUNDLE_SIZE_MISMATCH: actual={actual_size}, declared={}",
                    meta_snapshot.total_bytes
                ));
            }
            let mut hasher = Sha256::new();
            let mut hdr30 = Vec::with_capacity(30);
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = f.read(&mut buf).map_err(|e| format!("read part: {e}"))?;
                if n == 0 {
                    break;
                }
                if hdr30.len() < 30 {
                    let take = (30 - hdr30.len()).min(n);
                    hdr30.extend_from_slice(&buf[..take]);
                }
                hasher.update(&buf[..n]);
            }
            validate_cbin_v2_header_and_size(&hdr30, actual_size, SOCIAL_MAX_BUNDLE_PLAIN_BYTES)?;
            let actual_sha = hex::encode(hasher.finalize());
            if !ct_eq(
                actual_sha.as_bytes(),
                meta_snapshot.bundle_sha256.to_ascii_lowercase().as_bytes(),
            ) {
                return Err(format!(
                    "BUNDLE_HASH_MISMATCH: actual={actual_sha}, declared={}",
                    meta_snapshot.bundle_sha256
                ));
            }
            Ok(())
        })();

        if let Err(err) = verify_res {
            let _ = fs::remove_file(&part_path);
            let _ = self.abort_tenant_bundle_reservation(tenant_uid, bundle_id);
            return Err(err);
        }

        if let Err(e) = fs::rename(&part_path, &final_path) {
            let _ = fs::remove_file(&part_path);
            let _ = self.abort_tenant_bundle_reservation(tenant_uid, bundle_id);
            return Err(format!("rename bundle: {e}"));
        }

        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let updated = {
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let cur_opt = b_tbl
                .get((tenant_uid, bundle_id))
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantBundleMeta>(v.value()).ok());
            let Some(mut cur) = cur_opt else {
                let _ = fs::remove_file(&final_path);
                return Err("BUNDLE_NOT_FOUND: reservation was released concurrently".to_string());
            };
            if cur.uploader_peer != uploader_peer {
                let _ = fs::remove_file(&final_path);
                return Err("FORBIDDEN_NOT_UPLOADER".to_string());
            }
            if cur.completed {
                return Ok(cur);
            }
            cur.completed = true;
            cur.written_bytes = cur.total_bytes;
            let bytes = serde_json::to_vec(&cur).map_err(|e| format!("{e}"))?;
            b_tbl
                .insert((tenant_uid, bundle_id), bytes.as_slice())
                .map_err(redb_err)?;
            cur
        };
        w.commit().map_err(redb_err)?;
        Ok(updated)
    }

    fn abort_tenant_bundle_reservation(&self, tenant_uid: &str, bundle_id: &str) -> Result<(), String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut m_tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;
            if let Some(old_g) = b_tbl.remove((tenant_uid, bundle_id)).map_err(redb_err)? {
                if let Ok(old) = serde_json::from_slice::<TenantBundleMeta>(old_g.value()) {
                    let mut uq = q_tbl
                        .get(tenant_uid)
                        .map_err(redb_err)?
                        .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                        .unwrap_or_default();
                    uq.bundle_count = uq.bundle_count.saturating_sub(1);
                    uq.bundle_bytes = uq.bundle_bytes.saturating_sub(old.total_bytes);
                    uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                    let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                    q_tbl.insert(tenant_uid, qb.as_slice()).map_err(redb_err)?;
                    let pool_used = read_u64_meta(&m_tbl, META_GUEST_POOL_USED_BYTES)?;
                    m_tbl
                        .insert(
                            META_GUEST_POOL_USED_BYTES,
                            pool_used.saturating_sub(old.total_bytes).to_be_bytes().as_slice(),
                        )
                        .map_err(redb_err)?;
                }
            };
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn get_tenant_completed_bundle(
        &self,
        tenant_uid: &str,
        bundle_id: &str,
    ) -> Result<Option<(TenantBundleMeta, PathBuf)>, String> {
        sanitize_id(bundle_id)?;
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let b_tbl = r.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
        let Some(v) = b_tbl.get((tenant_uid, bundle_id)).map_err(redb_err)? else {
            return Ok(None);
        };
        let meta: TenantBundleMeta = serde_json::from_slice(v.value()).map_err(|e| format!("{e}"))?;
        if !meta.completed {
            return Ok(None);
        }
        let (_, final_path) = self.bundle_paths(tenant_uid, bundle_id);
        if !final_path.exists() {
            return Ok(None);
        }
        Ok(Some((meta, final_path)))
    }

    pub fn ack_tenant_bundle_release(
        &self,
        tenant_uid: &str,
        bundle_id: &str,
        device_id: &str,
        active_device_ids: &[String],
    ) -> Result<TenantBundleReleaseOutcome, String> {
        sanitize_id(bundle_id)?;
        let (part_path, final_path) = self.bundle_paths(tenant_uid, bundle_id);
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let outcome = {
            let mut m_tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;
            let Some(cur_g) = b_tbl.get((tenant_uid, bundle_id)).map_err(redb_err)? else {
                return Ok(TenantBundleReleaseOutcome::NotFound);
            };
            let mut meta: TenantBundleMeta =
                serde_json::from_slice(cur_g.value()).map_err(|e| format!("{e}"))?;
            drop(cur_g);
            if !meta.completed {
                return Err("BUNDLE_NOT_COMPLETED: cannot release incomplete bundle".to_string());
            }
            if !meta.acked_devices.iter().any(|d| d == device_id) {
                meta.acked_devices.push(device_id.to_string());
            }
            let remaining = active_device_ids
                .iter()
                .filter(|d| !meta.acked_devices.iter().any(|a| a == *d))
                .count();
            if remaining == 0 {
                let _ = b_tbl.remove((tenant_uid, bundle_id));
                let mut uq = q_tbl
                    .get(tenant_uid)
                    .map_err(redb_err)?
                    .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                    .unwrap_or_default();
                uq.bundle_count = uq.bundle_count.saturating_sub(1);
                uq.bundle_bytes = uq.bundle_bytes.saturating_sub(meta.total_bytes);
                uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                let qb = serde_json::to_vec(&uq).map_err(|e| format!("{e}"))?;
                q_tbl.insert(tenant_uid, qb.as_slice()).map_err(redb_err)?;
                let pool_used = read_u64_meta(&m_tbl, META_GUEST_POOL_USED_BYTES)?;
                m_tbl
                    .insert(
                        META_GUEST_POOL_USED_BYTES,
                        pool_used.saturating_sub(meta.total_bytes).to_be_bytes().as_slice(),
                    )
                    .map_err(redb_err)?;
                TenantBundleReleaseOutcome::Released
            } else {
                let bytes = serde_json::to_vec(&meta).map_err(|e| format!("{e}"))?;
                b_tbl
                    .insert((tenant_uid, bundle_id), bytes.as_slice())
                    .map_err(redb_err)?;
                TenantBundleReleaseOutcome::Acked {
                    remaining_devices: remaining,
                }
            }
        };
        w.commit().map_err(redb_err)?;
        if outcome == TenantBundleReleaseOutcome::Released {
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&final_path);
        }
        Ok(outcome)
    }

    // ---- Cascade Purge (kick_tenant / leave_tenant) ----

    pub fn purge_tenant_data(&self, tenant_uid: &str) -> Result<u64, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let freed_bytes = {
            let mut m_tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut env_tbl = w.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
            let mut idx_tbl = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
            let mut ded_tbl = w.open_table(TENANT_DEDUPE_TABLE).map_err(redb_err)?;
            let mut st_tbl = w.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
            let mut tomb_tbl = w.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;
            let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
            let mut wh_tbl = w.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
            let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;

            let env_keys: Vec<(String, String, u64, u64)> = env_tbl
                .range((tenant_uid, "", 0u64, 0u64)..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b,c,d) = k.value(); (a.to_string(), b.to_string(), c, d) }))
                .collect();
            for (a, b, c, d) in env_keys {
                let _ = env_tbl.remove((a.as_str(), b.as_str(), c, d));
            }
            let idx_keys: Vec<(String, String, String)> = idx_tbl
                .range((tenant_uid, "", "")..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b,c) = k.value(); (a.to_string(), b.to_string(), c.to_string()) }))
                .collect();
            for (a, b, c) in idx_keys {
                let _ = idx_tbl.remove((a.as_str(), b.as_str(), c.as_str()));
            }
            let ded_keys: Vec<(String, String, String)> = ded_tbl
                .range((tenant_uid, "", "")..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b,c) = k.value(); (a.to_string(), b.to_string(), c.to_string()) }))
                .collect();
            for (a, b, c) in ded_keys {
                let _ = ded_tbl.remove((a.as_str(), b.as_str(), c.as_str()));
            }
            let st_keys: Vec<(String, String, String, String)> = st_tbl
                .range((tenant_uid, "", "", "")..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b,c,d) = k.value(); (a.to_string(), b.to_string(), c.to_string(), d.to_string()) }))
                .collect();
            for (a, b, c, d) in st_keys {
                let _ = st_tbl.remove((a.as_str(), b.as_str(), c.as_str(), d.as_str()));
            }
            let tomb_keys: Vec<(String, String, String, String)> = tomb_tbl
                .range((tenant_uid, "", "", "")..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b,c,d) = k.value(); (a.to_string(), b.to_string(), c.to_string(), d.to_string()) }))
                .collect();
            for (a, b, c, d) in tomb_keys {
                let _ = tomb_tbl.remove((a.as_str(), b.as_str(), c.as_str(), d.as_str()));
            }
            let b_keys: Vec<(String, String)> = b_tbl
                .range((tenant_uid, "")..)
                .map_err(redb_err)?
                .take_while(|it| it.as_ref().map(|(k, _)| k.value().0 == tenant_uid).unwrap_or(false))
                .filter_map(|it| it.ok().map(|(k, _)| { let (a,b) = k.value(); (a.to_string(), b.to_string()) }))
                .collect();
            for (a, b) in b_keys {
                let _ = b_tbl.remove((a.as_str(), b.as_str()));
            }
            let mut wh_tokens = Vec::new();
            for item in wh_tbl.iter().map_err(redb_err)? {
                let (kg, vg) = item.map_err(redb_err)?;
                if let Ok(rec) = serde_json::from_slice::<TenantWebhookRecord>(vg.value()) {
                    if rec.tenant_uid == tenant_uid {
                        wh_tokens.push(kg.value().to_string());
                    }
                }
            }
            for tok in wh_tokens {
                let _ = wh_tbl.remove(tok.as_str());
            }

            let prev_used = q_tbl
                .remove(tenant_uid)
                .map_err(redb_err)?
                .and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok())
                .map(|q| q.msg_bytes.saturating_add(q.bundle_bytes))
                .unwrap_or(0);
            let pool_used = read_u64_meta(&m_tbl, META_GUEST_POOL_USED_BYTES)?;
            m_tbl
                .insert(
                    META_GUEST_POOL_USED_BYTES,
                    pool_used.saturating_sub(prev_used).to_be_bytes().as_slice(),
                )
                .map_err(redb_err)?;
            prev_used
        };
        w.commit().map_err(redb_err)?;

        let dir = self.bundles_root.join(tenant_uid);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
        Ok(freed_bytes)
    }

    // ---- Domain Meta Oplog + Snapshot Fallback + Pending Replication ----

    pub fn append_domain_meta_op(
        &self,
        op_id: String,
        op_type: String,
        origin_node_id: String,
        payload: serde_json::Value,
        now: i64,
    ) -> Result<DomainMetaOpRecord, String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        let rec = {
            let mut meta = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
            let mut op_tbl = w.open_table(DOMAIN_META_OPLOG_TABLE).map_err(redb_err)?;
            let next_seq = read_u64_meta(&meta, META_OPLOG_SEQ)?.saturating_add(1);
            let rec = DomainMetaOpRecord {
                seq: next_seq,
                op_id,
                op_type,
                origin_node_id,
                created_at_ms: now,
                payload,
            };
            let bytes = serde_json::to_vec(&rec).map_err(|e| format!("{e}"))?;
            op_tbl.insert(next_seq, bytes.as_slice()).map_err(redb_err)?;
            meta.insert(META_OPLOG_SEQ, next_seq.to_be_bytes().as_slice())
                .map_err(redb_err)?;
            if next_seq == 1 {
                meta.insert(META_OPLOG_MIN_SEQ, 1u64.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
            if next_seq > OPLOG_MAX_ENTRIES {
                let cutoff = next_seq - OPLOG_MAX_ENTRIES;
                let mut to_rm = Vec::new();
                for item in op_tbl.range(..=cutoff).map_err(redb_err)? {
                    let (kg, _) = item.map_err(redb_err)?;
                    to_rm.push(kg.value());
                }
                for s in to_rm {
                    let _ = op_tbl.remove(s);
                }
                let new_min = cutoff + 1;
                meta.insert(META_OPLOG_MIN_SEQ, new_min.to_be_bytes().as_slice())
                    .map_err(redb_err)?;
            }
            rec
        };
        w.commit().map_err(redb_err)?;
        Ok(rec)
    }

    pub fn pull_domain_meta_ops(
        &self,
        after_seq: u64,
        max_bytes: usize,
    ) -> Result<PullDomainMetaOutcome, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let meta = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        let latest_seq = read_u64_meta(&meta, META_OPLOG_SEQ)?;
        let min_seq = read_u64_meta(&meta, META_OPLOG_MIN_SEQ)?;
        if min_seq > 1 && after_seq < min_seq.saturating_sub(1) {
            drop(meta);
            drop(r);
            drop(g);
            let chunks = self.build_snapshot_chunks(max_bytes.max(16 * 1024))?;
            return Ok(PullDomainMetaOutcome::SnapshotRequired {
                min_available_seq: min_seq,
                latest_seq,
                chunks,
            });
        }
        let op_tbl = r.open_table(DOMAIN_META_OPLOG_TABLE).map_err(redb_err)?;
        let mut ops = Vec::new();
        let mut used_bytes = 0usize;
        let mut has_more = false;
        let start = after_seq.saturating_add(1);
        for item in op_tbl.range(start..).map_err(redb_err)? {
            let (_, vg) = item.map_err(redb_err)?;
            let sz = vg.value().len();
            if !ops.is_empty() && used_bytes.saturating_add(sz) > max_bytes {
                has_more = true;
                break;
            }
            if let Ok(op) = serde_json::from_slice::<DomainMetaOpRecord>(vg.value()) {
                used_bytes = used_bytes.saturating_add(sz);
                ops.push(op);
            }
        }
        Ok(PullDomainMetaOutcome::Ops {
            ops,
            latest_seq,
            has_more,
        })
    }

    pub fn build_snapshot_chunks(&self, chunk_budget: usize) -> Result<Vec<DomainSnapshotChunk>, String> {
        let mut items: Vec<(String, serde_json::Value)> = Vec::new();
        if let Some(topo) = self.get_domain_topology_raw()? {
            items.push(("topology".to_string(), topo));
        }
        for t in self.list_tenants()? {
            items.push(("tenants".to_string(), serde_json::to_value(&t).unwrap()));
        }
        for p in self.list_access_passes()? {
            items.push(("passes".to_string(), serde_json::to_value(&p).unwrap()));
        }
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let wh_tbl = r.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?;
        for it in wh_tbl.iter().map_err(redb_err)? {
            let (_, vg) = it.map_err(redb_err)?;
            if let Ok(w) = serde_json::from_slice::<TenantWebhookRecord>(vg.value()) {
                items.push(("webhooks".to_string(), serde_json::to_value(&w).unwrap()));
            }
        }
        let rd_tbl = r.open_table(REVOKED_DELEGATIONS_TABLE).map_err(redb_err)?;
        for it in rd_tbl.iter().map_err(redb_err)? {
            let (_, vg) = it.map_err(redb_err)?;
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(vg.value()) {
                items.push(("revoked_delegations".to_string(), v));
            }
        }
        let epoch = self.get_domain_topology()?.map(|t| t.epoch).unwrap_or(0);
        let mut raw_chunks: Vec<BTreeMap<String, Vec<serde_json::Value>>> = Vec::new();
        let mut cur: BTreeMap<String, Vec<serde_json::Value>> = BTreeMap::new();
        let mut cur_bytes = 0usize;
        for (cat, val) in items {
            let sz = serde_json::to_vec(&val).map(|b| b.len()).unwrap_or(128);
            if !cur.is_empty() && cur_bytes.saturating_add(sz) > chunk_budget {
                raw_chunks.push(cur);
                cur = BTreeMap::new();
                cur_bytes = 0;
            }
            cur.entry(cat).or_default().push(val);
            cur_bytes = cur_bytes.saturating_add(sz);
        }
        if !cur.is_empty() || raw_chunks.is_empty() {
            raw_chunks.push(cur);
        }
        let total = raw_chunks.len() as u32;
        Ok(raw_chunks
            .into_iter()
            .enumerate()
            .map(|(i, records)| DomainSnapshotChunk {
                snapshot_epoch: epoch,
                chunk_index: i as u32,
                total_chunks: total,
                records,
            })
            .collect())
    }

    /// Applies non-topology state records from a snapshot chunk (topology MUST be verified & applied by DomainService!).
    /// Returns `(updated_tenants, revoked_delegation_ids)` so DomainService enforces live session side-effects.
    pub fn apply_snapshot_records(
        &self,
        chunk: &DomainSnapshotChunk,
    ) -> Result<(Vec<TenantRecord>, Vec<(String, Option<String>)>), String> {
        let mut updated_tenants = Vec::new();
        let mut revoked_dels = Vec::new();
        if let Some(tenants) = chunk.records.get("tenants") {
            for tv in tenants {
                if let Ok(t) = serde_json::from_value::<TenantRecord>(tv.clone()) {
                    if let Ok((eff, changed)) = self.upsert_tenant_monotonic(t) {
                        if changed {
                            updated_tenants.push(eff);
                        }
                    }
                }
            }
        }
        if let Some(passes) = chunk.records.get("passes") {
            for pv in passes {
                if let Ok(p) = serde_json::from_value::<AccessPassRecord>(pv.clone()) {
                    let _ = self.upsert_access_pass(p);
                }
            }
        }
        if let Some(whs) = chunk.records.get("webhooks") {
            for wv in whs {
                if let Ok(w) = serde_json::from_value::<TenantWebhookRecord>(wv.clone()) {
                    // Only restore webhooks for currently active tenants whose creation postdates kick
                    if let Ok(Some(t)) = self.get_tenant(&w.tenant_uid) {
                        if t.status == "active" && w.created_at_ms > t.kicked_at_ms {
                            let _ = self.register_tenant_webhook(w);
                        }
                    }
                }
            }
        }
        if let Some(rds) = chunk.records.get("revoked_delegations") {
            for rv in rds {
                if let Some(did) = rv.get("delegation_id").and_then(|v| v.as_str()) {
                    let dpk = rv.get("delegatee_pk").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let ts = rv.get("revoked_at_ms").and_then(|v| v.as_i64()).unwrap_or(0);
                    let _ = self.revoke_delegation_local(did, dpk.as_deref(), ts);
                    revoked_dels.push((did.to_string(), dpk));
                }
            }
        }
        Ok((updated_tenants, revoked_dels))
    }

    pub fn clear_pending_repl_for_absent_nodes(&self, active_node_ids: &[String]) -> Result<(), String> {
        let active_set: BTreeSet<&str> = active_node_ids.iter().map(|s| s.as_str()).collect();
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(DOMAIN_PENDING_REPL_TABLE).map_err(redb_err)?;
            let stale_keys: Vec<(String, u64)> = tbl
                .iter()
                .map_err(redb_err)?
                .filter_map(|it| it.ok().map(|(k, _)| (k.value().0.to_string(), k.value().1)))
                .filter(|(nid, _)| !active_set.contains(nid.as_str()))
                .collect();
            for (nid, s) in stale_keys {
                let _ = tbl.remove((nid.as_str(), s));
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn enqueue_pending_repl(&self, target_node_id: &str, seq: u64) -> Result<(), String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(DOMAIN_PENDING_REPL_TABLE).map_err(redb_err)?;
            tbl.insert((target_node_id, seq), &[1u8][..]).map_err(redb_err)?;
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn list_pending_repl(&self, target_node_id: &str) -> Result<Vec<u64>, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let tbl = r.open_table(DOMAIN_PENDING_REPL_TABLE).map_err(redb_err)?;
        let mut out = Vec::new();
        for item in tbl
            .range((target_node_id, 0u64)..=(target_node_id, u64::MAX))
            .map_err(redb_err)?
        {
            let (kg, _) = item.map_err(redb_err)?;
            out.push(kg.value().1);
            if out.len() >= 128 {
                break;
            }
        }
        Ok(out)
    }

    pub fn clear_pending_repl(&self, target_node_id: &str, up_to_seq: u64) -> Result<(), String> {
        let g = self.db.read().map_err(lock_err)?;
        let w = g.begin_write().map_err(redb_err)?;
        {
            let mut tbl = w.open_table(DOMAIN_PENDING_REPL_TABLE).map_err(redb_err)?;
            let keys: Vec<(String, u64)> = tbl
                .range((target_node_id, 0u64)..=(target_node_id, up_to_seq))
                .map_err(redb_err)?
                .filter_map(|it| it.ok().map(|(k, _)| (k.value().0.to_string(), k.value().1)))
                .collect();
            for (nid, s) in keys {
                let _ = tbl.remove((nid.as_str(), s));
            }
        }
        w.commit().map_err(redb_err)?;
        Ok(())
    }

    pub fn stats(&self) -> Result<TenantStorageStats, String> {
        let g = self.db.read().map_err(lock_err)?;
        let r = g.begin_read().map_err(redb_err)?;
        let meta = r.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
        let tenants = r.open_table(TENANTS_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
        let passes = r.open_table(ACCESS_PASSES_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
        let webhooks = r.open_table(TENANT_WEBHOOKS_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
        let stored_messages = r.open_table(TENANT_ENV_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
        let stored_bundles = r.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?.len().map_err(redb_err)?;
        let guest_pool_used_bytes = read_u64_meta(&meta, META_GUEST_POOL_USED_BYTES)?;
        let db_file_bytes = fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);
        Ok(TenantStorageStats {
            tenants,
            passes,
            webhooks,
            stored_messages,
            stored_bundles,
            guest_pool_used_bytes,
            guest_pool_quota_bytes: self.get_guest_pool_quota_bytes(),
            db_file_bytes,
        })
    }

    pub fn run_gc_blocking(&self, now: i64) -> Result<TenantGcReport, String> {
        let mut report = TenantGcReport::default();
        let max_ttl_ms = (self.retention_days as i64).saturating_mul(86_400_000);
        let mut files_to_rm: Vec<PathBuf> = Vec::new();
        {
            let g = self.db.read().map_err(lock_err)?;
            let w = g.begin_write().map_err(redb_err)?;
            {
                let mut m_tbl = w.open_table(DOMAIN_META_TABLE).map_err(redb_err)?;
                let mut env_tbl = w.open_table(TENANT_ENV_TABLE).map_err(redb_err)?;
                let mut idx_tbl = w.open_table(TENANT_MSG_IDX_TABLE).map_err(redb_err)?;
                let mut ded_tbl = w.open_table(TENANT_DEDUPE_TABLE).map_err(redb_err)?;
                let mut st_tbl = w.open_table(TENANT_STATES_TABLE).map_err(redb_err)?;
                let mut tomb_tbl = w.open_table(TENANT_TOMBS_TABLE).map_err(redb_err)?;
                let mut b_tbl = w.open_table(TENANT_BUNDLES_TABLE).map_err(redb_err)?;
                let mut q_tbl = w.open_table(TENANT_QUOTA_TABLE).map_err(redb_err)?;

                let mut exp_msgs = Vec::new();
                for it in idx_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = it.map_err(redb_err)?;
                    if let Ok(idx) = serde_json::from_slice::<TenantMsgIdxRecord>(vg.value()) {
                        if now.saturating_sub(idx.created_at_ms) > max_ttl_ms {
                            let (u, e, m) = kg.value();
                            exp_msgs.push((u.to_string(), e.to_string(), m.to_string(), idx));
                        }
                    }
                }
                let mut pool_dec = 0u64;
                for (u, e, m, idx) in exp_msgs {
                    if let Some(ev_g) = env_tbl
                        .remove((u.as_str(), e.as_str(), idx.bucket_id, idx.node_seq))
                        .map_err(redb_err)?
                    {
                        if let Ok(env) = serde_json::from_slice::<RelayEnvelope>(ev_g.value()) {
                            if !env.dedupe_key.is_empty() {
                                let _ = ded_tbl.remove((u.as_str(), e.as_str(), env.dedupe_key.as_str()));
                            }
                        }
                        let _ = idx_tbl.remove((u.as_str(), e.as_str(), m.as_str()));
                        // Cascade-clean associated state tracks and credit back their quota bytes
                        let mut st_keys = Vec::new();
                        let mut st_freed = 0u64;
                        for st_it in st_tbl.range((u.as_str(), e.as_str(), m.as_str(), "")..).map_err(redb_err)? {
                            let (skg, svg) = st_it.map_err(redb_err)?;
                            let (su, se, sm, sr) = skg.value();
                            if su != u.as_str() || se != e.as_str() || sm != m.as_str() {
                                break;
                            }
                            st_freed = st_freed.saturating_add(svg.value().len() as u64);
                            st_keys.push((su.to_string(), se.to_string(), sm.to_string(), sr.to_string()));
                        }
                        for (su, se, sm, sr) in st_keys {
                            let _ = st_tbl.remove((su.as_str(), se.as_str(), sm.as_str(), sr.as_str()));
                        }
                        let msg_total_dec = idx.byte_size.saturating_add(st_freed);
                        let mut uq = q_tbl.get(u.as_str()).map_err(redb_err)?.and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok()).unwrap_or_default();
                        uq.msg_count = uq.msg_count.saturating_sub(1);
                        uq.msg_bytes = uq.msg_bytes.saturating_sub(msg_total_dec);
                        uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                        let qb = serde_json::to_vec(&uq).map_err(|err| format!("{err}"))?;
                        q_tbl.insert(u.as_str(), qb.as_slice()).map_err(redb_err)?;
                        pool_dec = pool_dec.saturating_add(msg_total_dec);
                        report.expired_messages += 1;
                    }
                }

                // Prune tombstones older than 2 * retention_days
                let tomb_ttl = max_ttl_ms.saturating_mul(2);
                let mut old_tombs = Vec::new();
                for it in tomb_tbl.iter().map_err(redb_err)? {
                    let (kg, vg) = it.map_err(redb_err)?;
                    if let Ok(t) = serde_json::from_slice::<TombstoneRecord>(vg.value()) {
                        if now.saturating_sub(t.deleted_at_ms) > tomb_ttl {
                            let (a, b, c, d) = kg.value();
                            old_tombs.push((a.to_string(), b.to_string(), c.to_string(), d.to_string()));
                        }
                    }
                }
                for (a, b, c, d) in old_tombs {
                    let _ = tomb_tbl.remove((a.as_str(), b.as_str(), c.as_str(), d.as_str()));
                }

                let mut exp_bundles = Vec::new();
                let max_bundle_ttl_sec = ((max_ttl_ms.max(0) / 1000) as u64).min(30 * 86_400).max(1);
                for it in b_tbl.iter().map_err(redb_err)? {
                    let (_, vg) = it.map_err(redb_err)?;
                    if let Ok(bm) = serde_json::from_slice::<TenantBundleMeta>(vg.value()) {
                        let ttl_ms = if bm.ttl_sec > 0 {
                            (bm.ttl_sec.min(max_bundle_ttl_sec) as i64).saturating_mul(1000)
                        } else {
                            0
                        };
                        let stale_part = !bm.completed && now.saturating_sub(bm.created_at_ms) > 3_600_000;
                        if stale_part || (ttl_ms > 0 && now.saturating_sub(bm.created_at_ms) > ttl_ms) {
                            exp_bundles.push(bm);
                        }
                    }
                }
                for bm in exp_bundles {
                    if b_tbl.remove((bm.tenant_uid.as_str(), bm.bundle_id.as_str())).map_err(redb_err)?.is_some() {
                        let mut uq = q_tbl.get(bm.tenant_uid.as_str()).map_err(redb_err)?.and_then(|v| serde_json::from_slice::<TenantQuotaUsage>(v.value()).ok()).unwrap_or_default();
                        uq.bundle_count = uq.bundle_count.saturating_sub(1);
                        uq.bundle_bytes = uq.bundle_bytes.saturating_sub(bm.total_bytes);
                        uq.total_bytes = uq.msg_bytes.saturating_add(uq.bundle_bytes);
                        let qb = serde_json::to_vec(&uq).map_err(|err| format!("{err}"))?;
                        q_tbl.insert(bm.tenant_uid.as_str(), qb.as_slice()).map_err(redb_err)?;
                        pool_dec = pool_dec.saturating_add(bm.total_bytes);
                        let (pp, fp) = self.bundle_paths(&bm.tenant_uid, &bm.bundle_id);
                        files_to_rm.push(pp);
                        files_to_rm.push(fp);
                        report.expired_bundles += 1;
                    }
                }
                if pool_dec > 0 {
                    let pool_used = read_u64_meta(&m_tbl, META_GUEST_POOL_USED_BYTES)?;
                    m_tbl
                        .insert(
                            META_GUEST_POOL_USED_BYTES,
                            pool_used.saturating_sub(pool_dec).to_be_bytes().as_slice(),
                        )
                        .map_err(redb_err)?;
                }
            }
            w.commit().map_err(redb_err)?;
        }
        for p in files_to_rm {
            let _ = fs::remove_file(p);
        }
        clean_orphan_tenant_parts(&self.bundles_root, Duration::from_secs(3600));

        // Staggered compaction mutually excluded with social.redb; compare db_file_bytes against DB-resident msg_bytes only (exclude disk .cbin2 bundles!)
        let st = self.stats()?;
        let db_logical_msg_bytes: u64 = {
            let mut sum = 0u64;
            if let Ok(g) = self.db.read() {
                if let Ok(r) = g.begin_read() {
                    if let Ok(qt) = r.open_table(TENANT_QUOTA_TABLE) {
                        if let Ok(iter) = qt.iter() {
                            for it in iter.flatten() {
                                if let Ok(q) = serde_json::from_slice::<TenantQuotaUsage>(it.1.value()) {
                                    sum = sum.saturating_add(q.msg_bytes);
                                }
                            }
                        }
                    }
                }
            }
            sum
        };
        let last_c = self.last_compact_ms.load(Ordering::Relaxed);
        if st.db_file_bytes >= COMPACT_MIN_FILE_BYTES
            && st.db_file_bytes > db_logical_msg_bytes.saturating_mul(2)
            && now.saturating_sub(last_c) >= COMPACT_MIN_INTERVAL_MS
        {
            if let Ok(_cg) = self.compact_mutex.try_lock() {
                if let Ok(mut w_db) = self.db.try_write() {
                    if let Ok(did) = w_db.compact() {
                        report.compacted = did;
                        self.last_compact_ms.store(now, Ordering::Relaxed);
                    }
                }
            }
        }
        Ok(report)
    }
}

fn clean_orphan_tenant_parts(dir: &Path, max_age: Duration) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                clean_orphan_tenant_parts(&p, max_age);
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
    use crate::social_crypto::CBIN_V2_MAGIC;

    #[test]
    fn tenant_storage_tuple_isolation_lattice_cas_cbinv2_and_purge() {
        let dir = std::env::temp_dir().join(format!("cat-tenant-store-{}", random_hex(6)));
        let st = TenantStorage::open(
            &dir,
            "node-1",
            14,
            64 * 1024 * 1024,
            128 * 1024 * 1024,
            None,
            Arc::new(Mutex::new(())),
        )
        .unwrap();
        let now = now_ms();

        // 1. Atomic pass redemption CAS anti-double-spend
        let p1 = st
            .redeem_access_pass_atomic("ap_1", "dom_1", "u_a", 100, 200, 1, "full_tenant", false, 64, None, "t", now)
            .unwrap();
        assert_eq!(p1.used_count, 1);
        // Same uid idempotent
        assert_eq!(
            st.redeem_access_pass_atomic("ap_1", "dom_1", "u_a", 100, 200, 1, "full_tenant", false, 64, None, "t", now)
                .unwrap()
                .used_count,
            1
        );
        // Different uid rejected PASS_EXHAUSTED
        assert!(st
            .redeem_access_pass_atomic("ap_1", "dom_1", "u_b", 100, 200, 1, "full_tenant", false, 64, None, "t", now)
            .unwrap_err()
            .starts_with("PASS_EXHAUSTED"));

        // 2. Monotonic lattice: kicked > left > active within same rejoin_epoch
        let active = TenantRecord {
            uid: "u_a".into(), status: "active".into(), scope: "full_tenant".into(),
            allow_remote_relay: false, quota_bytes: 64 * 1024 * 1024, pass_id: "ap_1".into(),
            rejoin_epoch: 0, policy_ver: 5, joined_at_ms: now, updated_at_ms: now + 500,
            pass_issued_at_ms: now, kicked_at_ms: 0, kick_notice: None,
        };
        assert!(st.upsert_tenant_monotonic(active.clone()).unwrap().1);
        let kicked = TenantRecord { status: "kicked".into(), policy_ver: 1, kicked_at_ms: now + 100, ..active.clone() };
        let (eff, changed) = st.upsert_tenant_monotonic(kicked).unwrap();
        assert!(changed && eff.status == "kicked");
        // Stale active at same OR higher rejoin_epoch with pass_issued_at_ms <= kicked_at_ms CANNOT overwrite kicked!
        assert!(!st.upsert_tenant_monotonic(active.clone()).unwrap().1);
        let forged_rejoin = TenantRecord { rejoin_epoch: 9, pass_issued_at_ms: now + 50, ..active };
        assert!(!st.upsert_tenant_monotonic(forged_rejoin).unwrap().1);

        // 3. CBIN-V2 sequential append + 30B header guard
        let mut good_cbin = vec![0u8; 30 + 100 + 20];
        good_cbin[0..5].copy_from_slice(CBIN_V2_MAGIC);
        good_cbin[5] = 0;
        good_cbin[6..10].copy_from_slice(&4096u32.to_be_bytes());
        good_cbin[10..18].copy_from_slice(&100u64.to_be_bytes());
        let good_sha = sha256_hex(&good_cbin);
        let bm = TenantBundleMeta {
            tenant_uid: "u_a".into(), target_entity: "P_owner".into(), bundle_id: "bnd_good".into(),
            bundle_sha256: good_sha, total_bytes: good_cbin.len() as u64, written_bytes: 0,
            uploader_peer: "u_a:d_1".into(), acked_devices: vec!["d_1".into()],
            created_at_ms: now, ttl_sec: 3600, completed: false,
        };
        assert!(!st.init_tenant_bundle_upload(bm, 64 * 1024 * 1024).unwrap());
        // Out-of-order chunk rejected
        assert!(st.write_tenant_bundle_chunk("u_a", "bnd_good", "u_a:d_1", 10, &good_cbin[10..]).is_err());
        st.write_tenant_bundle_chunk("u_a", "bnd_good", "u_a:d_1", 0, &good_cbin[..30]).unwrap();
        st.write_tenant_bundle_chunk("u_a", "bnd_good", "u_a:d_1", 30, &good_cbin[30..]).unwrap();
        assert!(st.finalize_tenant_bundle_upload("u_a", "bnd_good", "u_a:d_1").unwrap().completed);

        // Bad non-CBIN-V2 bundle rejected and quota rolled back
        let bad_raw = b"PLAINTEXT_NOT_CBIN_V2_PAYLOAD_1234567890_ABCDEF".to_vec();
        let bad_bm = TenantBundleMeta {
            tenant_uid: "u_a".into(), target_entity: "P_owner".into(), bundle_id: "bnd_bad".into(),
            bundle_sha256: sha256_hex(&bad_raw), total_bytes: bad_raw.len() as u64, written_bytes: 0,
            uploader_peer: "u_a:d_1".into(), acked_devices: vec!["d_1".into()],
            created_at_ms: now, ttl_sec: 3600, completed: false,
        };
        st.init_tenant_bundle_upload(bad_bm, 64 * 1024 * 1024).unwrap();
        st.write_tenant_bundle_chunk("u_a", "bnd_bad", "u_a:d_1", 0, &bad_raw).unwrap();
        assert!(st.finalize_tenant_bundle_upload("u_a", "bnd_bad", "u_a:d_1").unwrap_err().contains("TENANT_BUNDLE_MUST_BE_CBIN_V2"));
        assert_eq!(st.get_tenant_quota_usage("u_a").unwrap().bundle_count, 1);

        // 3b. Completed tenant bundle with ttl_sec = u64::MAX must clamp to retention_days and expire in GC!
        let old_bm = TenantBundleMeta {
            tenant_uid: "u_a".into(), target_entity: "P_owner".into(), bundle_id: "bnd_max_ttl".into(),
            bundle_sha256: sha256_hex(&good_cbin), total_bytes: good_cbin.len() as u64, written_bytes: 0,
            uploader_peer: "u_a:d_1".into(), acked_devices: vec!["d_1".into()],
            created_at_ms: now - 30 * 86_400_000, ttl_sec: u64::MAX, completed: false,
        };
        st.init_tenant_bundle_upload(old_bm, 64 * 1024 * 1024).unwrap();
        st.write_tenant_bundle_chunk("u_a", "bnd_max_ttl", "u_a:d_1", 0, &good_cbin).unwrap();
        assert!(st.finalize_tenant_bundle_upload("u_a", "bnd_max_ttl", "u_a:d_1").unwrap().completed);
        let gc_rep = st.run_gc_blocking(now).unwrap();
        assert_eq!(gc_rep.expired_bundles, 1, "u64::MAX tenant bundle must clamp and expire in GC");
        assert_eq!(st.get_tenant_quota_usage("u_a").unwrap().bundle_count, 1);

        // 4. Purge zeroes tenant & guest pool usage
        let freed = st.purge_tenant_data("u_a").unwrap();
        assert_eq!(freed, good_cbin.len() as u64);
        assert_eq!(st.get_guest_pool_used_bytes().unwrap(), 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
