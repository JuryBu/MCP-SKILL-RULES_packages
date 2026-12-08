use super::super::crypto::timing_safe_equal_hex;
use super::{
    is_safe_lan_bundle_id, lan_cert, lan_error, lock, millis, now_ms, valid_sha256, LanCachedFile,
    LanDirectOptions, RelayError, RelayResult,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::Instant;

const CACHE_SUBDIR: &str = "lan-direct-rust-v1";
const MAX_CACHE_ENTRIES: usize = 4096;
const MAX_METADATA_BYTES: u64 = 8192;

#[derive(PartialEq, Eq)]
pub(super) enum CacheAccess {
    Copy,
    Consume,
}

pub(super) struct LanCache {
    root: PathBuf,
    ownership: Mutex<Option<std::fs::File>>,
    max_bytes: u64,
    max_bundle_bytes: u64,
    protection_ms: i64,
    default_ttl_ms: i64,
    machines: HashSet<String>,
    state: AsyncMutex<State>,
    entries: AtomicU64,
    bytes: AtomicU64,
    reserved: AtomicU64,
}

#[derive(Default)]
struct State {
    bundles: HashMap<String, Metadata>,
    pending: HashMap<String, u64>,
    bytes: u64,
    reserved: u64,
}

#[derive(Serialize, Deserialize)]
struct Metadata {
    bundle_id: String,
    bundle_sha256: String,
    total_bytes: u64,
    from_machine: String,
    created_at_ms: i64,
    expires_at_ms: i64,
}

pub(super) struct Upload {
    file: File,
    temporary: Temporary,
    metadata: Metadata,
    digest: Sha256,
    received: u64,
    pub(super) last_progress: Instant,
    pub(super) failure: Option<RelayError>,
}

impl Upload {
    pub(super) async fn chunk(&mut self, offset: u64, data: &[u8]) -> RelayResult<()> {
        if offset != self.received {
            return Err(lan_error(
                "LAN_OFFSET_MISMATCH",
                "Unexpected LAN bundle chunk offset",
            ));
        }
        if data.is_empty() || data.len() as u64 > self.metadata.total_bytes - self.received {
            return Err(lan_error(
                "LAN_SIZE_OVERFLOW",
                "Invalid LAN bundle chunk length",
            ));
        }
        self.file.write_all(data).await?;
        self.digest.update(data);
        self.received += data.len() as u64;
        self.last_progress = Instant::now();
        Ok(())
    }
}

struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl LanCache {
    pub(super) async fn open(options: &LanDirectOptions) -> RelayResult<Self> {
        let root = options.staging_dir.join(CACHE_SUBDIR);
        fs::create_dir_all(&root).await?;
        if !fs::symlink_metadata(&root).await?.file_type().is_dir() {
            return Err(lan_error(
                "LAN_CACHE_INVALID",
                "LAN cache is not a real directory",
            ));
        }
        let root = fs::canonicalize(root).await?;
        let owner_path = root.join(".owner.lock");
        if let Ok(info) = fs::symlink_metadata(&owner_path).await {
            if !info.file_type().is_file() {
                return Err(lan_error(
                    "LAN_CACHE_INVALID",
                    "LAN cache ownership file is not regular",
                ));
            }
        }
        let ownership = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(owner_path)?;
        ownership.try_lock().map_err(|_| {
            lan_error(
                "LAN_CACHE_IN_USE",
                "LAN cache already has an owner or does not support locking",
            )
        })?;
        let cache = Self {
            root,
            ownership: Mutex::new(Some(ownership)),
            max_bytes: options.max_cache_bytes,
            max_bundle_bytes: options.max_bundle_bytes,
            protection_ms: millis(options.evict_protect),
            default_ttl_ms: millis(options.bundle_ttl),
            machines: options.allowed_peers.keys().cloned().collect(),
            state: AsyncMutex::new(State::default()),
            entries: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            reserved: AtomicU64::new(0),
        };
        cache.restore().await?;
        Ok(cache)
    }

    pub(super) fn close(&self) {
        lock(&self.ownership).take();
    }

    pub(super) fn snapshot(&self) -> (u64, u64, u64) {
        (
            self.entries.load(Ordering::Relaxed),
            self.bytes.load(Ordering::Relaxed),
            self.reserved.load(Ordering::Relaxed),
        )
    }

    fn observe(&self, state: &State) {
        self.entries
            .store(state.bundles.len() as u64, Ordering::Relaxed);
        self.bytes.store(state.bytes, Ordering::Relaxed);
        self.reserved.store(state.reserved, Ordering::Relaxed);
    }

    fn data_path(&self, key: &str) -> PathBuf {
        self.root.join(format!("{key}.v2"))
    }

    fn metadata_path(&self, key: &str) -> PathBuf {
        self.root.join(format!("{key}.meta.json"))
    }

    async fn restore(&self) -> RelayResult<()> {
        let mut state = self.state.lock().await;
        let mut directory = fs::read_dir(&self.root).await?;
        let mut data_keys = Vec::new();
        let now = now_ms();
        while let Some(item) = directory.next_entry().await? {
            let name = item.file_name();
            let Some(name) = name.to_str() else { continue };
            if !item.file_type().await?.is_file() {
                continue;
            }
            if let Some(candidate) = name.strip_prefix(".rust-lan-") {
                if candidate
                    .strip_suffix(".part")
                    .or_else(|| candidate.strip_suffix(".tmp"))
                    .is_some_and(|id| {
                        id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                {
                    remove_file(&item.path()).await?;
                    continue;
                }
            }
            if let Some(key) = name.strip_suffix(".v2").filter(|key| is_canonical_key(key)) {
                data_keys.push(key.to_owned());
                continue;
            }
            let Some(key) = name
                .strip_suffix(".meta.json")
                .filter(|key| is_canonical_key(key))
            else {
                continue;
            };
            let metadata = read_metadata(&item.path()).await;
            if let Ok(meta) = metadata {
                if meta.bundle_id.eq_ignore_ascii_case(key)
                    && is_safe_lan_bundle_id(&meta.bundle_id)
                    && valid_sha256(&meta.bundle_sha256)
                    && self.machines.contains(&meta.from_machine)
                    && meta.total_bytes <= self.max_bundle_bytes
                    && meta.expires_at_ms > now
                    && state.bundles.len() < MAX_CACHE_ENTRIES
                    && regular_size(&self.data_path(key), meta.total_bytes).await
                {
                    state.bytes = state.bytes.saturating_add(meta.total_bytes);
                    state.bundles.insert(key.to_owned(), meta);
                    continue;
                }
            }
            remove_file(&item.path()).await?;
        }
        for key in data_keys {
            if !state.bundles.contains_key(&key) {
                remove_file(&self.data_path(&key)).await?;
            }
        }
        while state.bytes > self.max_bytes {
            let key = state
                .bundles
                .iter()
                .min_by_key(|(_, meta)| meta.created_at_ms)
                .map(|(key, _)| key.clone())
                .ok_or_else(cache_quota)?;
            self.discard(&mut state, &key).await?;
        }
        self.observe(&state);
        Ok(())
    }

    async fn discard(&self, state: &mut State, key: &str) -> RelayResult<()> {
        if state.bundles.contains_key(key) {
            remove_file(&self.data_path(key)).await?;
            if let Some(meta) = state.bundles.remove(key) {
                state.bytes -= meta.total_bytes;
            }
            self.observe(state);
            remove_file(&self.metadata_path(key)).await?;
        }
        Ok(())
    }

    async fn expire(&self, state: &mut State, now: i64) -> RelayResult<()> {
        let expired: Vec<String> = state
            .bundles
            .iter()
            .filter(|(_, meta)| meta.expires_at_ms <= now)
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            self.discard(state, &key).await?;
        }
        Ok(())
    }

    pub(super) async fn sweep(&self) {
        let mut state = self.state.lock().await;
        let _ = self.expire(&mut state, now_ms()).await;
    }

    pub(super) async fn begin(
        &self,
        from_machine: &str,
        bundle_id: &str,
        sha256: &str,
        total_bytes: u64,
        ttl_sec: u64,
    ) -> RelayResult<Option<Upload>> {
        let key = bundle_id.to_ascii_lowercase();
        let mut state = self.state.lock().await;
        let now = now_ms();
        self.expire(&mut state, now).await?;
        if let Some(saved) = state.bundles.get(&key) {
            if saved.from_machine != from_machine
                || saved.bundle_id != bundle_id
                || saved.total_bytes != total_bytes
                || !timing_safe_equal_hex(&saved.bundle_sha256, sha256)
            {
                return Err(lan_error(
                    "LAN_BUNDLE_ID_CONFLICT",
                    "LAN bundle id is already in use",
                ));
            }
            if read_digest(&self.data_path(&key), total_bytes, None)
                .await
                .is_ok_and(|actual| timing_safe_equal_hex(&actual, sha256))
            {
                return Ok(None);
            }
            self.discard(&mut state, &key).await?;
        }
        if state.pending.contains_key(&key) {
            return Err(lan_error(
                "LAN_UPLOAD_IN_PROGRESS",
                "LAN bundle is already being received",
            ));
        }
        while state
            .bytes
            .saturating_add(state.reserved)
            .saturating_add(total_bytes)
            > self.max_bytes
            || state.bundles.len() + state.pending.len() >= MAX_CACHE_ENTRIES
        {
            let evictable = state
                .bundles
                .iter()
                .filter(|(_, meta)| now.saturating_sub(meta.created_at_ms) >= self.protection_ms)
                .min_by_key(|(_, meta)| meta.created_at_ms)
                .map(|(key, _)| key.clone())
                .ok_or_else(cache_quota)?;
            self.discard(&mut state, &evictable).await?;
        }
        let (file, temporary) = temporary_file(&self.root, "part").await?;
        let ttl_ms = if ttl_sec == 0 {
            self.default_ttl_ms
        } else {
            ttl_sec.clamp(60, 86_400) as i64 * 1000
        };
        state.pending.insert(key, total_bytes);
        state.reserved += total_bytes;
        self.observe(&state);
        Ok(Some(Upload {
            file,
            temporary,
            metadata: Metadata {
                bundle_id: bundle_id.to_owned(),
                bundle_sha256: sha256.to_ascii_lowercase(),
                total_bytes,
                from_machine: from_machine.to_owned(),
                created_at_ms: now,
                expires_at_ms: now.saturating_add(ttl_ms),
            },
            digest: Sha256::new(),
            received: 0,
            last_progress: Instant::now(),
            failure: None,
        }))
    }

    pub(super) async fn abort(&self, upload: Upload) {
        let key = upload.metadata.bundle_id.to_ascii_lowercase();
        drop(upload);
        let mut state = self.state.lock().await;
        self.release(&mut state, &key);
    }

    fn release(&self, state: &mut State, key: &str) {
        if let Some(bytes) = state.pending.remove(key) {
            state.reserved -= bytes;
        }
        self.observe(state);
    }

    pub(super) async fn finish(
        &self,
        upload: Upload,
        expected: &str,
    ) -> RelayResult<LanCachedFile> {
        let key = upload.metadata.bundle_id.to_ascii_lowercase();
        let result = self.finalize(upload, &key, expected).await;
        let mut state = self.state.lock().await;
        self.release(&mut state, &key);
        let meta = result?;
        let result = LanCachedFile {
            bundle_id: meta.bundle_id.clone(),
            sha256: meta.bundle_sha256.clone(),
            bytes: meta.total_bytes,
        };
        state.bytes += meta.total_bytes;
        state.bundles.insert(key, meta);
        self.observe(&state);
        Ok(result)
    }

    async fn finalize(&self, upload: Upload, key: &str, expected: &str) -> RelayResult<Metadata> {
        let Upload {
            mut file,
            temporary,
            mut metadata,
            digest,
            received,
            failure,
            ..
        } = upload;
        let result = async {
            if let Some(error) = failure {
                return Err(error);
            }
            if received != metadata.total_bytes {
                return Err(lan_error(
                    "LAN_SIZE_MISMATCH",
                    "LAN bundle ended before its declared length",
                ));
            }
            let actual = hex::encode(digest.finalize());
            if !timing_safe_equal_hex(&actual, &metadata.bundle_sha256)
                || !timing_safe_equal_hex(&actual, expected)
            {
                return Err(lan_error(
                    "LAN_HASH_MISMATCH",
                    "LAN bundle content did not match its digest",
                ));
            }
            file.flush().await?;
            file.sync_all().await?;
            Ok(())
        }
        .await;
        drop(file);
        result?;
        let ttl = metadata
            .expires_at_ms
            .saturating_sub(metadata.created_at_ms);
        metadata.created_at_ms = now_ms();
        metadata.expires_at_ms = metadata.created_at_ms.saturating_add(ttl);
        let (mut meta_file, meta_temp) = temporary_file(&self.root, "tmp").await?;
        let data = serde_json::to_vec(&metadata)?;
        let wrote_meta = async {
            meta_file.write_all(&data).await?;
            meta_file.flush().await?;
            meta_file.sync_all().await
        }
        .await;
        drop(meta_file);
        wrote_meta?;
        let dest = self.data_path(key);
        fs::rename(&temporary.0, &dest).await?;
        if let Err(error) = fs::rename(&meta_temp.0, self.metadata_path(key)).await {
            let _ = remove_file(&dest).await;
            return Err(error.into());
        }
        Ok(metadata)
    }

    pub(super) async fn publish(
        &self,
        from_machine: &str,
        bundle_id: &str,
        expected: &str,
        dest: &Path,
        access: CacheAccess,
    ) -> RelayResult<Option<LanCachedFile>> {
        let key = bundle_id.to_ascii_lowercase();
        let mut state = self.state.lock().await;
        self.expire(&mut state, now_ms()).await?;
        let Some(meta) = state.bundles.get(&key) else {
            return Ok(None);
        };
        if meta.from_machine != from_machine
            || meta.bundle_id != bundle_id
            || !timing_safe_equal_hex(&meta.bundle_sha256, expected)
        {
            return Ok(None);
        }
        let bytes = meta.total_bytes;
        let parent = dest
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let parent = fs::canonicalize(parent).await?;
        if parent.starts_with(&self.root) || dest.file_name().is_none() {
            return Err(lan_error(
                "LAN_CACHE_DESTINATION_INVALID",
                "LAN claim destination must be outside its cache",
            ));
        }
        let (mut output, temporary) = temporary_file(&parent, "part").await?;
        let copied = read_digest(&self.data_path(&key), bytes, Some(&mut output)).await;
        let result = async {
            let actual = copied?;
            if !timing_safe_equal_hex(&actual, expected) {
                return Err(lan_error(
                    "LAN_HASH_MISMATCH",
                    "Cached LAN bundle digest is invalid",
                ));
            }
            output.flush().await?;
            output.sync_all().await?;
            Ok(actual)
        }
        .await;
        drop(output);
        let sha256 = match result {
            Ok(sha) => sha,
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "LAN_HASH_MISMATCH" | "LAN_SIZE_MISMATCH"
                ) =>
            {
                self.discard(&mut state, &key).await?;
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let dest = parent.join(dest.file_name().ok_or_else(|| {
            lan_error(
                "LAN_CACHE_DESTINATION_INVALID",
                "LAN claim destination has no file name",
            )
        })?);
        fs::hard_link(&temporary.0, &dest).await?;
        let published = LanCachedFile {
            bundle_id: bundle_id.to_owned(),
            sha256,
            bytes,
        };
        if access == CacheAccess::Consume && self.discard(&mut state, &key).await.is_err() {
            if let Some(meta) = state.bundles.get_mut(&key) {
                meta.expires_at_ms = 0;
            }
        }
        Ok(Some(published))
    }
}

async fn temporary_file(dir: &Path, suffix: &str) -> RelayResult<(File, Temporary)> {
    let name = format!(".rust-lan-{}.{suffix}", lan_cert::random_hex::<16>()?);
    let path = dir.join(name);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let file = options.open(&path).await?;
    Ok((file, Temporary(path)))
}

fn is_canonical_key(key: &str) -> bool {
    is_safe_lan_bundle_id(key) && !key.bytes().any(|byte| byte.is_ascii_uppercase())
}

async fn read_metadata(path: &Path) -> RelayResult<Metadata> {
    let mut limited = File::open(path).await?.take(MAX_METADATA_BYTES + 1);
    let mut data = Vec::new();
    limited.read_to_end(&mut data).await?;
    if data.len() as u64 > MAX_METADATA_BYTES {
        return Err(lan_error(
            "LAN_CACHE_INVALID",
            "LAN cache metadata exceeds the size limit",
        ));
    }
    Ok(serde_json::from_slice(&data)?)
}

async fn regular_size(path: &Path, bytes: u64) -> bool {
    fs::symlink_metadata(path)
        .await
        .is_ok_and(|meta| meta.file_type().is_file() && meta.len() == bytes)
}

async fn read_digest(
    path: &Path,
    bytes: u64,
    mut output: Option<&mut File>,
) -> RelayResult<String> {
    if !regular_size(path, bytes).await {
        return Err(lan_error(
            "LAN_SIZE_MISMATCH",
            "Cached LAN bundle length is invalid",
        ));
    }
    let mut file = File::open(path).await?;
    let mut buffer = vec![0; 64 * 1024];
    let mut read_bytes = 0;
    let mut digest = Sha256::new();
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        read_bytes += count as u64;
        if read_bytes > bytes {
            return Err(lan_error(
                "LAN_SIZE_MISMATCH",
                "Cached LAN bundle exceeds its declared length",
            ));
        }
        digest.update(&buffer[..count]);
        if let Some(dest) = output.as_deref_mut() {
            dest.write_all(&buffer[..count]).await?;
        }
    }
    if read_bytes != bytes {
        return Err(lan_error(
            "LAN_SIZE_MISMATCH",
            "Cached LAN bundle length is invalid",
        ));
    }
    Ok(hex::encode(digest.finalize()))
}

async fn remove_file(path: &Path) -> RelayResult<()> {
    match fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn cache_quota() -> RelayError {
    lan_error(
        "LAN_CACHE_QUOTA_EXCEEDED",
        "LAN receive cache capacity is exhausted",
    )
}
