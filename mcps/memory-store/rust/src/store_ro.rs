use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::stamp::{stamp_file, stamp_path, BoundedLru, FileStamp, ShardedLru};

pub const SOURCE_READ_BUDGET: u64 = 128 * 1024;
pub const HEADER_READ_BUDGET: usize = 64 * 1024;
pub const CACHED_SUMMARY_LIMIT: usize = 4096;
const GLOBAL_INDEX_CACHE_MAX_BYTES: usize = 256 * 1024;
const WORKSPACE_META_CACHE_MAX_BYTES: usize = 256 * 1024;
const WORKSPACE_INDEX_CACHE_MAX_BYTES: usize = 6 * 1024 * 1024 - GLOBAL_INDEX_CACHE_MAX_BYTES - WORKSPACE_META_CACHE_MAX_BYTES;
const CACHE_SHARD_COUNT: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummary {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub original_path: String,
    #[serde(default)]
    pub canonical_path: Option<String>,
    #[serde(default)]
    pub aliases: Option<Vec<String>>,
    #[serde(default)]
    pub memory_count: usize,
    #[serde(default)]
    pub total_size_bytes: u64,
    #[serde(default)]
    pub last_accessed: String,
    #[serde(default)]
    pub is_archived: bool,
    #[serde(default)]
    pub top_tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalIndex {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub last_updated: String,
    #[serde(default)]
    pub workspaces: HashMap<String, WorkspaceSummary>,
    #[serde(default)]
    pub general_count: usize,
}

impl Default for GlobalIndex {
    fn default() -> Self {
        Self {
            version: 1,
            last_updated: String::new(),
            workspaces: HashMap::new(),
            general_count: 0,
        }
    }
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMeta {
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub original_path: String,
    #[serde(default)]
    pub canonical_path: Option<String>,
    #[serde(default)]
    pub aliases: Option<Vec<String>>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub last_accessed: String,
    #[serde(default)]
    pub is_archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub search_summary: String,
    #[serde(default)]
    pub auto_summary: Option<String>,
    #[serde(default)]
    pub auto_summary_provenance: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub last_accessed: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub line_count: usize,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIndex {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub entries: Vec<MemoryIndexEntry>,
}

impl Default for WorkspaceIndex {
    fn default() -> Self {
        Self {
            version: 1,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ParsedMemoryFile {
    pub frontmatter: HashMap<String, serde_json::Value>,
    #[allow(dead_code)]
    pub body: String,
}

/// 单次查询内共享的文件五元组观测，避免同文件在 prefix 与 currentness 之间重复打开句柄。
#[derive(Debug, Default, Clone, Copy)]
pub struct FileStampObservation {
    pub stamp: Option<FileStamp>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSummaryStatus {
    Current,
    Stale,
    Unverified,
    Missing,
    Pending,
    Failed,
    Unavailable,
}

#[derive(Debug, Clone)]
pub struct AutoSummaryCurrentness {
    pub status: AutoSummaryStatus,
    pub summary: String,
    pub retained: bool,
    pub retry_blocked: bool,
    pub source_generated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProvenanceSummarySource {
    #[serde(default)]
    source_fingerprint: Option<String>,
    #[serde(default)]
    generated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoSummaryProvenance {
    version: u32,
    status: String,
    #[serde(default)]
    cancelled: Option<bool>,
    #[serde(default)]
    safety_stopped: Option<bool>,
    #[serde(default)]
    failure_class: Option<String>,
    #[serde(default)]
    summary_source: Option<ProvenanceSummarySource>,
}

#[derive(Debug, Clone)]
struct CachedWorkspaceIndex {
    index: Arc<WorkspaceIndex>,
    stamp: FileStamp,
}

#[derive(Debug, Clone)]
struct CachedGlobalIndex {
    index: Arc<GlobalIndex>,
    stamp: FileStamp,
}

#[derive(Debug, Clone)]
struct CachedWorkspaceMeta {
    meta: Arc<WorkspaceMeta>,
    stamp: FileStamp,
}

#[derive(Debug, Clone)]
struct CachedPrefix {
    value: Arc<str>,
    stamp: FileStamp,
}

#[derive(Debug, Clone)]
struct CachedCurrentness {
    stamp: FileStamp,
    fingerprint: Arc<str>,
    state: Arc<AutoSummaryCurrentness>,
}

#[derive(Debug, Clone)]
pub struct CacheStatsSnapshot {
    pub size: usize,
    pub max_size: usize,
    pub keys: Vec<String>,
}

/// 严格只读的 Memory Store 引擎（零写盘，全部分层缓存总上限严格 <= 24 MiB）。
pub struct ReadOnlyStore {
    data_root: PathBuf,
    index_cache: Mutex<BoundedLru<String, CachedWorkspaceIndex>>,
    global_index_cache: Mutex<Option<CachedGlobalIndex>>,
    workspace_meta_cache: Mutex<BoundedLru<String, CachedWorkspaceMeta>>,
    id_location_cache: ShardedLru<String, Arc<str>>,
    prefix_cache: ShardedLru<String, CachedPrefix>,
    currentness_cache: ShardedLru<String, CachedCurrentness>,
}

impl ReadOnlyStore {
    pub fn new(data_root: PathBuf) -> Self {
        Self {
            data_root,
            // 与 src/cache.ts / memory-query-prefix.ts / auto-summary-currentness.ts 严格同总预算（5.5 + 0.25 + 0.25 + 1 + 13 + 4 = 24 MiB）
            index_cache: Mutex::new(BoundedLru::new(256, WORKSPACE_INDEX_CACHE_MAX_BYTES)),
            global_index_cache: Mutex::new(None),
            workspace_meta_cache: Mutex::new(BoundedLru::new(256, WORKSPACE_META_CACHE_MAX_BYTES)),
            id_location_cache: ShardedLru::new(CACHE_SHARD_COUNT, 4096, 1 * 1024 * 1024),
            prefix_cache: ShardedLru::new(CACHE_SHARD_COUNT, 2048, 13 * 1024 * 1024),
            currentness_cache: ShardedLru::new(CACHE_SHARD_COUNT, 2048, 4 * 1024 * 1024),
        }
    }

    #[allow(dead_code)]
    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn workspaces_dir(&self) -> PathBuf {
        self.data_root.join("workspaces")
    }

    pub fn general_dir(&self) -> PathBuf {
        self.data_root.join("general")
    }

    pub fn temp_dir(&self) -> PathBuf {
        self.data_root.join("temp")
    }

    pub fn global_index_path(&self) -> PathBuf {
        self.data_root.join("_global_index.json")
    }

    pub fn workspace_dir(&self, hash: &str) -> PathBuf {
        if hash == "general" {
            self.general_dir()
        } else {
            self.workspaces_dir().join(hash)
        }
    }

    pub fn workspace_index_path(&self, hash: &str) -> PathBuf {
        self.workspace_dir(hash).join("_index.json")
    }

    pub fn entry_path(&self, hash: &str, memory_id: &str) -> PathBuf {
        self.workspace_dir(hash)
            .join("entries")
            .join(format!("{memory_id}.md"))
    }

    pub fn clear_all_caches(&self) -> usize {
        let cleared = self.index_cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
        *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.workspace_meta_cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.id_location_cache.clear();
        self.prefix_cache.clear();
        self.currentness_cache.clear();
        cleared
    }

    pub fn index_cache_has(&self, hash: &str) -> bool {
        self.index_cache.lock().unwrap_or_else(|e| e.into_inner()).contains_key(hash)
    }

    pub fn index_cache_stats(&self) -> CacheStatsSnapshot {
        let guard = self.index_cache.lock().unwrap_or_else(|e| e.into_inner());
        CacheStatsSnapshot {
            size: guard.len(),
            max_size: guard.max_entries(),
            keys: guard.keys(),
        }
    }

    pub fn read_global_index(&self) -> io::Result<Arc<GlobalIndex>> {
        let path = self.global_index_path();
        let stamp_before = match stamp_path(&path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
                return Ok(Arc::new(GlobalIndex::default()));
            }
            Err(e) => return Err(e),
        };

        {
            let guard = self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref cached) = *guard {
                if cached.stamp.matches_cached(&stamp_before) {
                    return Ok(Arc::clone(&cached.index));
                }
            }
        }

        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
                return Ok(Arc::new(GlobalIndex::default()));
            }
            Err(e) => return Err(e),
        };
        let parsed: GlobalIndex = serde_json::from_str(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let arc = Arc::new(parsed);
        let est_bytes = raw.len() * 2 + 256;
        if est_bytes <= GLOBAL_INDEX_CACHE_MAX_BYTES {
            if let Ok(stamp_after) = stamp_path(&path) {
                if stamp_before.matches_cached(&stamp_after) {
                    *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(CachedGlobalIndex {
                            index: Arc::clone(&arc),
                            stamp: stamp_after,
                        });
                } else {
                    *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
                }
            } else {
                *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
            }
        } else {
            // 文件增长超过 256 KiB 缓存预算时立即释放旧缓存槽，避免陈旧对象滞留内存
            *self.global_index_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        Ok(arc)
    }

    pub fn list_workspace_hashes(&self) -> io::Result<Vec<String>> {
        let ws_dir = self.workspaces_dir();
        let entries = match fs::read_dir(&ws_dir) {
            Ok(iter) => iter,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut hashes = Vec::new();
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            if fs::metadata(&path).map(|m| m.is_dir()).unwrap_or(false) {
                if let Some(name) = entry.file_name().to_str() {
                    hashes.push(name.to_string());
                }
            }
        }
        Ok(hashes)
    }

    pub fn read_workspace_meta(&self, hash: &str) -> io::Result<Option<Arc<WorkspaceMeta>>> {
        if hash == "general" {
            return Ok(None);
        }
        let meta_path = self.workspaces_dir().join(hash).join("_meta.json");
        let stamp_before = match stamp_path(&meta_path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.workspace_meta_cache.lock().unwrap_or_else(|e| e.into_inner()).remove(hash);
                return Ok(None);
            }
            Err(e) => return Err(e),
        };

        {
            let mut cache = self.workspace_meta_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = cache.get(hash) {
                if cached.stamp.matches_cached(&stamp_before) {
                    return Ok(Some(cached.meta));
                }
                cache.remove(hash);
            }
        }

        let raw = match fs::read_to_string(&meta_path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.workspace_meta_cache.lock().unwrap_or_else(|e| e.into_inner()).remove(hash);
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        let meta: WorkspaceMeta = serde_json::from_str(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let arc = Arc::new(meta);
        if let Ok(stamp_after) = stamp_path(&meta_path) {
            if stamp_before.matches_cached(&stamp_after) {
                let bytes = raw.len() * 2 + hash.len() * 2 + 128;
                self.workspace_meta_cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
                    hash.to_string(),
                    CachedWorkspaceMeta {
                        meta: Arc::clone(&arc),
                        stamp: stamp_after,
                    },
                    bytes,
                );
            }
        }
        Ok(Some(arc))
    }

    pub fn read_workspace_index(&self, hash: &str) -> io::Result<Arc<WorkspaceIndex>> {
        let index_path = self.workspace_index_path(hash);
        let stamp_before = match stamp_path(&index_path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.index_cache.lock().unwrap_or_else(|e| e.into_inner()).remove(hash);
                return Ok(Arc::new(WorkspaceIndex::default()));
            }
            Err(e) => return Err(e),
        };

        {
            let mut cache = self.index_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = cache.get(hash) {
                if cached.stamp.matches_cached(&stamp_before) {
                    return Ok(cached.index);
                }
                cache.remove(hash);
            }
        }

        let raw = match fs::read_to_string(&index_path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.index_cache.lock().unwrap_or_else(|e| e.into_inner()).remove(hash);
                return Ok(Arc::new(WorkspaceIndex::default()));
            }
            Err(e) => return Err(e),
        };
        let index: WorkspaceIndex = serde_json::from_str(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let index_arc = Arc::new(index);

        if let Ok(stamp_after) = stamp_path(&index_path) {
            if stamp_before.matches_cached(&stamp_after) {
                let bytes = raw.len() * 2 + index_arc.entries.len() * 160 + hash.len() * 2 + 128;
                self.index_cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
                    hash.to_string(),
                    CachedWorkspaceIndex {
                        index: index_arc.clone(),
                        stamp: stamp_after,
                    },
                    bytes,
                );
            }
        }
        Ok(index_arc)
    }

    pub fn find_workspace_hash(&self, workspace_path: &str) -> io::Result<Option<String>> {
        let target_canonical = canonical_workspace_path(workspace_path);
        for hash in legacy_workspace_hash_candidates(workspace_path) {
            if self.workspaces_dir().join(&hash).exists() {
                return Ok(Some(hash));
            }
        }
        for hash in self.list_workspace_hashes()? {
            if let Ok(Some(meta)) = self.read_workspace_meta(&hash) {
                let mut candidates = Vec::new();
                if !meta.original_path.is_empty() {
                    candidates.push(meta.original_path.as_str());
                }
                if let Some(ref c) = meta.canonical_path {
                    if !c.is_empty() {
                        candidates.push(c.as_str());
                    }
                }
                if let Some(ref aliases) = meta.aliases {
                    for alias in aliases {
                        if !alias.is_empty() {
                            candidates.push(alias.as_str());
                        }
                    }
                }
                if candidates
                    .iter()
                    .any(|cand| canonical_workspace_path(cand) == target_canonical)
                {
                    return Ok(Some(hash));
                }
            }
        }
        Ok(None)
    }

    pub fn find_memory_by_id(&self, memory_id: &str) -> io::Result<Option<(String, MemoryIndexEntry)>> {
        let general = self.read_workspace_index("general")?;
        if let Some(entry) = general.entries.iter().find(|e| e.id == memory_id) {
            return Ok(Some(("general".to_string(), entry.clone())));
        }

        let cached_hash = self.id_location_cache.get(memory_id);
        if let Some(hash) = cached_hash {
            if let Ok(ws_idx) = self.read_workspace_index(&hash) {
                if let Some(entry) = ws_idx.entries.iter().find(|e| e.id == memory_id) {
                    return Ok(Some((hash.to_string(), entry.clone())));
                }
            }
            self.id_location_cache.remove(memory_id);
        }

        for hash in self.list_workspace_hashes()? {
            let ws_idx = self.read_workspace_index(&hash)?;
            if let Some(entry) = ws_idx.entries.iter().find(|e| e.id == memory_id) {
                let bytes = (memory_id.len() + hash.len()) * 2 + 128;
                let hash_arc: Arc<str> = Arc::from(hash.as_str());
                self.id_location_cache
                    .insert(memory_id.to_string(), hash_arc, bytes);
                return Ok(Some((hash, entry.clone())));
            }
        }
        Ok(None)
    }

    pub fn read_memory_file(&self, hash: &str, memory_id: &str) -> io::Result<Option<String>> {
        let path = self.entry_path(hash, memory_id);
        match fs::read_to_string(&path) {
            Ok(content) => Ok(Some(content)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn count_records(&self, hash: &str) -> usize {
        let path = self
            .workspace_dir(hash)
            .join("records")
            .join("_records_index.json");
        let Ok(raw) = fs::read_to_string(&path) else {
            return 0;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return 0;
        };
        val.get("records")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0)
    }

    pub fn describe_unavailable_memory(&self, hash: &str, id: &str) -> String {
        let missing = format!("❌ 记忆文件已丢失: {id}（索引存在但文件不存在）");
        if hash == "general" {
            return missing;
        }
        let meta = self.read_workspace_meta(hash).ok().flatten();
        let has_archive = self.workspaces_dir().join(hash).join("_archive.gz").exists();
        let is_archived = meta.as_ref().map(|m| m.is_archived).unwrap_or(false);
        if !is_archived && !has_archive {
            return missing;
        }
        let status = if is_archived {
            format!("📦 记忆所在工作区已归档: {id}")
        } else {
            format!("⚠️ 记忆活跃正文未找到，所在工作区有归档包: {id}")
        };
        if !has_archive {
            return format!(
                "{status}\n归档包 _archive.gz 当前缺失，请核对该工作区的备份与归档状态。"
            );
        }
        let Some(meta) = meta else {
            return format!(
                "{status}\n归档包存在，工作区归属元信息尚未核实（{hash}），请先核对归属再恢复。"
            );
        };
        if meta.hash != hash
            || meta.original_path.is_empty()
            || workspace_hash(&meta.original_path) != hash
        {
            return format!(
                "{status}\n归档包存在，工作区归属元信息尚未核实（{hash}），请先核对归属再恢复。"
            );
        }
        if !meta.is_archived {
            let arg = serde_json::json!({ "action": "detail", "workspace": meta.original_path });
            return format!("{status}\n状态核对入口: memory_stats({arg})");
        }
        let arg = serde_json::json!({ "action": "unarchive", "workspace": meta.original_path });
        format!(
            "{status}\n工作区: {}\n恢复入口: memory_stats({arg})\n解归档会恢复该工作区的全部归档记忆，完成后可重试原操作。",
            meta.original_path
        )
    }

    /// 流式读取 frontmatter 后的正文前 `max_chars` 个 UTF-16 code units（与 Node `readMemoryQueryBodyPrefix` 同口径），
    /// 并把本次 `FileStamp` 记入 `observation` 供后续 `currentness` 缓存复用，避免同文件重复 `CreateFileW`。
    pub fn read_memory_query_body_prefix_observed(
        &self,
        file_path: &Path,
        max_chars: usize,
        observation: &mut FileStampObservation,
    ) -> io::Result<Option<Arc<str>>> {
        let resolved = normalize_cache_path(file_path);
        let cache_key = format!("{resolved}\0body\0{max_chars}");

        if let Some(cached) = self.prefix_cache.get(cache_key.as_str()) {
            // 关键：stamp_path 必须在互斥锁外执行，避免多线程大库热查退化为串行持锁争抢
            let observed_stamp = match observation.stamp {
                Some(s) => Ok(s),
                None => stamp_path(file_path).map(|s| {
                    observation.stamp = Some(s);
                    s
                }),
            };
            if let Ok(current_stamp) = observed_stamp {
                if current_stamp.matches_cached(&cached.stamp) {
                    return Ok(Some(cached.value));
                }
            }
            self.prefix_cache.remove(cache_key.as_str());
        }

        let mut file = match File::open(file_path) {
            Ok(f) => f,
            Err(e)
                if e.kind() == io::ErrorKind::NotFound
                    || e.kind() == io::ErrorKind::NotADirectory =>
            {
                return Ok(None);
            }
            Err(e) => return Err(e),
        };

        let before = stamp_file(&file).ok();
        let max_bytes = HEADER_READ_BUDGET + max_chars * 4 + 8;
        let mut raw_buf = Vec::with_capacity(4096.min(max_bytes));
        let mut chunk = [0u8; 4096];
        let mut total_read = 0usize;
        let mut body_offset_bytes: Option<usize> = None;

        while total_read < max_bytes {
            let to_read = chunk.len().min(max_bytes - total_read);
            let n = file.read(&mut chunk[..to_read])?;
            let eof = n == 0;
            if n > 0 {
                raw_buf.extend_from_slice(&chunk[..n]);
                total_read += n;
            }

            // 类似 Node StringDecoder("utf8")：未到 EOF 时保留末尾 1..=3 个不完整 UTF-8 续字节，绝不在多字节汉字中间产出假 \u{FFFD}
            let decode_len = if eof {
                raw_buf.len()
            } else {
                complete_utf8_prefix_len(&raw_buf)
            };
            let text = String::from_utf8_lossy(&raw_buf[..decode_len]);
            if body_offset_bytes.is_none() {
                if let Some(header_end) = find_frontmatter_header_end(&text, eof) {
                    if header_end > HEADER_READ_BUDGET {
                        return Ok(Some(Arc::from("")));
                    }
                    body_offset_bytes = Some(header_end);
                } else if total_read >= HEADER_READ_BUDGET || eof {
                    return Ok(Some(Arc::from("")));
                }
            }

            if let Some(offset) = body_offset_bytes {
                let body_slice = &text[offset..];
                if utf16_len(body_slice) >= max_chars || eof {
                    let result: Arc<str> = Arc::from(slice_utf16(body_slice, max_chars));
                    if let (Some(b), Ok(after)) = (before, stamp_file(&file)) {
                        if b.matches_cached(&after) {
                            observation.stamp = Some(after);
                            let bytes = (cache_key.len() + result.len() + 48) * 2 + 128;
                            self.prefix_cache.insert(
                                cache_key,
                                CachedPrefix {
                                    value: Arc::clone(&result),
                                    stamp: after,
                                },
                                bytes,
                            );
                        }
                    }
                    return Ok(Some(result));
                }
            }

            if eof {
                break;
            }
        }

        let value: Arc<str> = if let Some(offset) = body_offset_bytes {
            let text = String::from_utf8_lossy(&raw_buf);
            Arc::from(slice_utf16(&text[offset..], max_chars))
        } else {
            Arc::from("")
        };
        if let (Some(b), Ok(after)) = (before, stamp_file(&file)) {
            if b.matches_cached(&after) {
                observation.stamp = Some(after);
                let bytes = (cache_key.len() + value.len() + 48) * 2 + 128;
                self.prefix_cache.insert(
                    cache_key,
                    CachedPrefix {
                        value: Arc::clone(&value),
                        stamp: after,
                    },
                    bytes,
                );
            }
        }
        Ok(Some(value))
    }

    pub fn inspect_indexed_auto_summary_currentness(
        &self,
        entry: &MemoryIndexEntry,
        hash: &str,
    ) -> Arc<AutoSummaryCurrentness> {
        let mut obs = FileStampObservation::default();
        self.inspect_indexed_auto_summary_currentness_observed(entry, hash, &mut obs)
    }

    pub fn inspect_indexed_auto_summary_currentness_observed(
        &self,
        entry: &MemoryIndexEntry,
        hash: &str,
        observation: &mut FileStampObservation,
    ) -> Arc<AutoSummaryCurrentness> {
        let (state, fingerprint) = indexed_auto_summary_metadata(entry);
        let Some(fingerprint) = fingerprint else {
            return Arc::new(state);
        };
        let file_path = self.entry_path(hash, &entry.id);
        let cache_key = normalize_cache_path(&file_path);

        // 热路径：若单次查询已测得同一文件五元组且命中 currentness_cache，直接返回 Arc（零额外 CreateFileW / 零深拷贝）
        if let Some(obs_stamp) = observation.stamp {
            if let Some(item) = self.currentness_cache.get(cache_key.as_str()) {
                if item.fingerprint.as_ref() == fingerprint && item.stamp.matches_cached(&obs_stamp) {
                    return item.state;
                }
                self.currentness_cache.remove(cache_key.as_str());
            }
        } else if self.currentness_cache.contains_key(cache_key.as_str()) {
            // 即便尚未观测，若已在缓存中，只做一次 stamp_path 即可直接命中，避免 File::open + 三次 stat
            if let Ok(s) = stamp_path(&file_path) {
                observation.stamp = Some(s);
                if let Some(item) = self.currentness_cache.get(cache_key.as_str()) {
                    if item.fingerprint.as_ref() == fingerprint && item.stamp.matches_cached(&s) {
                        return item.state;
                    }
                    self.currentness_cache.remove(cache_key.as_str());
                }
            } else {
                self.currentness_cache.remove(cache_key.as_str());
            }
        }

        let Ok(mut file) = File::open(&file_path) else {
            self.currentness_cache.remove(cache_key.as_str());
            return Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unavailable,
                retry_blocked: true,
                ..state
            });
        };

        let Ok(meta) = file.metadata() else {
            self.currentness_cache.remove(cache_key.as_str());
            return Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unavailable,
                retry_blocked: true,
                ..state
            });
        };
        if !meta.is_file() {
            return Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unavailable,
                retry_blocked: true,
                ..state
            });
        }

        let Ok(before) = stamp_file(&file) else {
            self.currentness_cache.remove(cache_key.as_str());
            return Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unavailable,
                retry_blocked: true,
                ..state
            });
        };

        let cached = match self.currentness_cache.get(cache_key.as_str()) {
            Some(item)
                if item.fingerprint.as_ref() == fingerprint && item.stamp.matches_cached(&before) =>
            {
                Some(item.state)
            }
            Some(_) => {
                self.currentness_cache.remove(cache_key.as_str());
                None
            }
            None => None,
        };

        let result_arc: Arc<AutoSummaryCurrentness> = if let Some(hit) = cached {
            hit
        } else if before.size > SOURCE_READ_BUDGET {
            Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unverified,
                retry_blocked: true,
                ..state.clone()
            })
        } else {
            let mut buf = Vec::with_capacity(before.size as usize);
            match file.read_to_end(&mut buf) {
                Ok(n) if n as u64 == before.size => {
                    let content = String::from_utf8_lossy(&buf);
                    Arc::new(inspect_auto_summary_currentness(Some(&content), Some(&fingerprint)))
                }
                _ => Arc::new(AutoSummaryCurrentness {
                    status: AutoSummaryStatus::Unverified,
                    retry_blocked: true,
                    ..state.clone()
                }),
            }
        };

        let after_ok = stamp_file(&file).ok();
        let at_path_ok = stamp_path(&file_path).ok();
        if after_ok != Some(before) || at_path_ok != Some(before) {
            self.currentness_cache.remove(cache_key.as_str());
            return Arc::new(AutoSummaryCurrentness {
                status: AutoSummaryStatus::Unverified,
                retry_blocked: true,
                ..state
            });
        }

        let summary_ok = result_arc.summary.len() <= CACHED_SUMMARY_LIMIT
            && result_arc
                .source_generated_at
                .as_ref()
                .map(|s| s.len() <= 128)
                .unwrap_or(true);
        if summary_ok && before.is_cacheable() {
            let bytes = (cache_key.len()
                + result_arc.summary.len()
                + fingerprint.len()
                + result_arc
                    .source_generated_at
                    .as_ref()
                    .map(|s| s.len())
                    .unwrap_or(0))
                * 2
                + 320;
            self.currentness_cache.insert(
                cache_key,
                CachedCurrentness {
                    stamp: before,
                    fingerprint: Arc::from(fingerprint),
                    state: Arc::clone(&result_arc),
                },
                bytes,
            );
        }
        result_arc
    }
}

fn normalize_cache_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn complete_utf8_prefix_len(buf: &[u8]) -> usize {
    let len = buf.len();
    if len == 0 {
        return 0;
    }
    // 从末尾最多回退 3 字节检查是否存在被 chunk 截断的合法多字节 UTF-8 起始字节
    let back_limit = len.min(4);
    for back in 1..=back_limit {
        let b = buf[len - back];
        if b & 0x80 == 0 {
            return len;
        }
        if b & 0xC0 != 0x80 {
            let expected = if b & 0xE0 == 0xC0 {
                2
            } else if b & 0xF0 == 0xE0 {
                3
            } else if b & 0xF8 == 0xF0 {
                4
            } else {
                return len;
            };
            return if back < expected { len - back } else { len };
        }
    }
    len
}

pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub(crate) fn slice_utf16(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end_byte = s.len();
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if units + w > max_units {
            end_byte = idx;
            break;
        }
        units += w;
    }
    s[..end_byte].to_string()
}

fn find_frontmatter_header_end(text: &str, eof: bool) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut pos = 0usize;
    if text.starts_with('\u{FEFF}') {
        pos = '\u{FEFF}'.len_utf8();
    }
    if !bytes[pos..].starts_with(b"---") {
        return None;
    }
    pos += 3;
    if bytes[pos..].starts_with(b"\r\n") {
        pos += 2;
    } else if bytes[pos..].starts_with(b"\n") {
        pos += 1;
    } else {
        return None;
    }

    // 匹配 \r?\n---(?:\r?\n|$)（eof=false 时要求后面已有 \r?\n）
    let mut i = pos;
    while i < bytes.len() {
        let nl_end = if bytes[i] == b'\n' {
            Some(i + 1)
        } else if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            Some(i + 2)
        } else {
            None
        };
        if let Some(after_nl) = nl_end {
            if bytes[after_nl..].starts_with(b"---") {
                let after_dash = after_nl + 3;
                if bytes[after_dash..].starts_with(b"\r\n") {
                    return Some(after_dash + 2);
                } else if bytes[after_dash..].starts_with(b"\n") {
                    return Some(after_dash + 1);
                } else if eof && after_dash == bytes.len() {
                    return Some(after_dash);
                }
            }
            i = after_nl;
        } else {
            i += 1;
        }
    }
    None
}

// ============= 工作区路径规范化与 Hash（逐字节对齐 store.ts:115-155） =============

pub fn workspace_hash(workspace_path: &str) -> String {
    let normalized = canonical_workspace_path(workspace_path);
    sha256_hex(normalized.as_bytes())[..8].to_string()
}

pub fn legacy_workspace_hash_candidates(workspace_path: &str) -> Vec<String> {
    let legacy_raw = workspace_path
        .to_lowercase()
        .replace('\\', "/");
    let legacy = legacy_raw.trim_end_matches('/');
    let legacy_hash = sha256_hex(legacy.as_bytes())[..8].to_string();
    let canonical_hash = workspace_hash(workspace_path);
    let mut out = Vec::with_capacity(2);
    if !canonical_hash.is_empty() {
        out.push(canonical_hash);
    }
    if !legacy_hash.is_empty() && !out.contains(&legacy_hash) {
        out.push(legacy_hash);
    }
    out
}

pub fn canonical_workspace_path(workspace_path: &str) -> String {
    let mut value = workspace_path.trim().to_string();
    if value.is_empty() {
        return String::new();
    }

    if value
        .as_bytes()
        .get(..7)
        .map(|b| b.eq_ignore_ascii_case(b"file://"))
        .unwrap_or(false)
    {
        if let Some(decoded) = try_file_url_to_win_path(&value) {
            value = decoded;
        }
    }

    value = value.replace('/', "\\");
    if value
        .as_bytes()
        .get(..8)
        .map(|b| b.eq_ignore_ascii_case(br"\\?\UNC\"))
        .unwrap_or(false)
    {
        value = format!(r"\\{}", &value[8..]);
    } else if let Some(stripped) = value.strip_prefix(r"\\?\") {
        value = stripped.to_string();
    }

    value = win32_normalize(&value);
    value = value.replace('\\', "/");
    while value.ends_with('/') {
        value.pop();
    }
    value.to_lowercase()
}

fn try_file_url_to_win_path(url: &str) -> Option<String> {
    let rest = &url[7..];
    let (host, raw_path) = if let Some(after_slash) = rest.strip_prefix('/') {
        ("", format!("/{after_slash}"))
    } else {
        let slash_idx = rest.find('/')?;
        (&rest[..slash_idx], rest[slash_idx..].to_string())
    };
    let decoded = percent_decode_utf8(&raw_path)?;
    if host.is_empty() || host.eq_ignore_ascii_case("localhost") {
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            return Some(decoded[1..].replace('/', "\\"));
        }
        return None;
    }
    Some(format!("\\\\{}{}", host, decoded.replace('/', "\\")))
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 等价于 Node `path.win32.normalize` 的规范化实现。
pub fn win32_normalize(input: &str) -> String {
    if input.is_empty() {
        return ".".to_string();
    }
    let s = input.replace('/', "\\");
    let trailing_sep = s.ends_with('\\');
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();

    let (device, is_absolute, tail_start) = if len >= 2 && chars[0] == '\\' && chars[1] == '\\' {
        // UNC: \\server\share\...
        let mut idx = 2;
        while idx < len && chars[idx] == '\\' {
            idx += 1;
        }
        let server_start = idx;
        while idx < len && chars[idx] != '\\' {
            idx += 1;
        }
        let server: String = chars[server_start..idx].iter().collect();
        while idx < len && chars[idx] == '\\' {
            idx += 1;
        }
        let share_start = idx;
        while idx < len && chars[idx] != '\\' {
            idx += 1;
        }
        let share: String = chars[share_start..idx].iter().collect();
        if !server.is_empty() && !share.is_empty() {
            (format!("\\\\{server}\\{share}"), true, idx)
        } else {
            (String::new(), true, 1)
        }
    } else if len >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        let dev: String = chars[0..2].iter().collect();
        if len >= 3 && chars[2] == '\\' {
            (dev, true, 3)
        } else {
            (dev, false, 2)
        }
    } else if chars[0] == '\\' {
        (String::new(), true, 1)
    } else {
        (String::new(), false, 0)
    };

    let tail: String = chars[tail_start..].iter().collect();
    let mut parts: Vec<&str> = Vec::new();
    for seg in tail.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if !is_absolute {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }

    let mut joined = parts.join("\\");
    if joined.is_empty() && !is_absolute {
        joined.push('.');
    }
    if !joined.is_empty() && trailing_sep {
        joined.push('\\');
    }

    if is_absolute {
        if device.is_empty() {
            format!("\\{joined}")
        } else {
            format!("{device}\\{joined}")
        }
    } else if device.is_empty() {
        joined
    } else {
        format!("{device}{joined}")
    }
}

pub fn path_basename(raw_path: &str) -> String {
    let trimmed = raw_path.trim_end_matches(|c| c == '/' || c == '\\');
    if trimmed.is_empty() {
        return raw_path.to_string();
    }
    trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(trimmed)
        .to_string()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

// ============= Frontmatter 与 AutoSummary 指纹（逐字节对齐 store.ts & auto-summary-snapshot.ts） =============

pub fn parse_memory_file(content: &str) -> Option<ParsedMemoryFile> {
    let after_open = if let Some(rest) = content.strip_prefix("---\r\n") {
        rest
    } else if let Some(rest) = content.strip_prefix("---\n") {
        rest
    } else {
        return None;
    };

    // 匹配首个 \r?\n---\r?\n
    let bytes = after_open.as_bytes();
    let mut yaml_end: Option<usize> = None;
    let mut body_start: Option<usize> = None;
    let mut i = 0usize;
    while i < bytes.len() {
        let (nl_len, next_i) = if bytes[i] == b'\n' {
            (1usize, i + 1)
        } else if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            (2usize, i + 2)
        } else {
            i += 1;
            continue;
        };
        if bytes[next_i..].starts_with(b"---") {
            let after_dash = next_i + 3;
            if bytes[after_dash..].starts_with(b"\r\n") {
                yaml_end = Some(i);
                body_start = Some(after_dash + 2);
                break;
            } else if bytes[after_dash..].starts_with(b"\n") {
                yaml_end = Some(i);
                body_start = Some(after_dash + 1);
                break;
            }
        }
        i += nl_len;
    }

    let yaml_block = &after_open[..yaml_end?];
    let body = after_open[body_start?..].to_string();

    let mut frontmatter: HashMap<String, serde_json::Value> = HashMap::new();
    let mut current_key = String::new();
    let mut current_multiline = String::new();

    for raw_line in yaml_block.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if !current_key.is_empty() && line.starts_with("  ") {
            if !current_multiline.is_empty() {
                current_multiline.push('\n');
            }
            current_multiline.push_str(&line[2..]);
            continue;
        }
        if !current_key.is_empty() && !current_multiline.is_empty() {
            frontmatter.insert(
                std::mem::take(&mut current_key),
                serde_json::Value::String(std::mem::take(&mut current_multiline)),
            );
        }

        let Some(colon_idx) = line.find(':') else {
            continue;
        };
        let key = &line[..colon_idx];
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            continue;
        }
        let value = line[colon_idx + 1..].trim();

        if value == ">" || value == "|" {
            current_key = key.to_string();
            current_multiline.clear();
        } else if value.starts_with('[') && value.ends_with(']') {
            let inner = &value[1..value.len() - 1];
            let items: Vec<serde_json::Value> = inner
                .split(',')
                .map(|s| {
                    let t = s.trim();
                    let t = t.strip_prefix('"').or_else(|| t.strip_prefix('\'')).unwrap_or(t);
                    let t = t.strip_suffix('"').or_else(|| t.strip_suffix('\'')).unwrap_or(t);
                    t
                })
                .filter(|s| !s.is_empty())
                .map(|s| serde_json::Value::String(s.to_string()))
                .collect();
            frontmatter.insert(key.to_string(), serde_json::Value::Array(items));
        } else if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
            let unescaped = value[1..value.len() - 1].replace("\\\"", "\"");
            frontmatter.insert(key.to_string(), serde_json::Value::String(unescaped));
        } else if value == "true" {
            frontmatter.insert(key.to_string(), serde_json::Value::Bool(true));
        } else if value == "false" {
            frontmatter.insert(key.to_string(), serde_json::Value::Bool(false));
        } else {
            frontmatter.insert(key.to_string(), serde_json::Value::String(value.to_string()));
        }
    }

    if !current_key.is_empty() && !current_multiline.is_empty() {
        frontmatter.insert(current_key, serde_json::Value::String(current_multiline));
    }

    Some(ParsedMemoryFile { frontmatter, body })
}

pub fn split_auto_summary_file(content: &str) -> Option<(&str, &str, &str)> {
    let prefix_len = if content.starts_with("---\r\n") {
        5
    } else if content.starts_with("---\n") {
        4
    } else {
        return None;
    };
    let prefix = &content[..prefix_len];
    let rest = &content[prefix_len..];
    let bytes = rest.as_bytes();

    // 匹配首个行首的 ^---(?:\r?\n|$)
    let mut line_start = 0usize;
    while line_start <= bytes.len() {
        if bytes[line_start..].starts_with(b"---") {
            let after_dash = line_start + 3;
            if after_dash == bytes.len()
                || bytes[after_dash..].starts_with(b"\r\n")
                || bytes[after_dash..].starts_with(b"\n")
            {
                let metadata = &rest[..line_start];
                let suffix = &rest[line_start..];
                return Some((prefix, metadata, suffix));
            }
        }
        match bytes[line_start..].iter().position(|&b| b == b'\n') {
            Some(rel) => line_start = line_start + rel + 1,
            None => break,
        }
    }
    None
}

/// 精确等价于 `metadata.replace(/^(?:autoSummary|autoSummaryProvenance):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*(?:\r?\n|$)/gmu, "")`
pub fn strip_auto_summary_fields(metadata: &str) -> String {
    let mut out = String::with_capacity(metadata.len());
    let bytes = metadata.as_bytes();
    let mut pos = 0usize;
    let mut skipping = false;

    while pos < bytes.len() {
        let line_end = match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel) => pos + rel + 1,
            None => bytes.len(),
        };
        let line = &metadata[pos..line_end];
        if skipping {
            if line.starts_with(' ') || line.starts_with('\t') {
                pos = line_end;
                continue;
            }
            skipping = false;
        }
        if line.starts_with("autoSummary:") || line.starts_with("autoSummaryProvenance:") {
            skipping = true;
            pos = line_end;
            continue;
        }
        out.push_str(line);
        pos = line_end;
    }
    out
}

pub fn auto_summary_source_fingerprint(content: &str) -> Option<String> {
    let (prefix, metadata, suffix) = split_auto_summary_file(content)?;
    let stripped = strip_auto_summary_fields(metadata);
    let mut combined = String::with_capacity(prefix.len() + stripped.len() + suffix.len());
    combined.push_str(prefix);
    combined.push_str(&stripped);
    combined.push_str(suffix);
    Some(sha256_hex(combined.as_bytes()))
}

fn parse_provenance(raw: Option<&str>) -> Option<AutoSummaryProvenance> {
    let raw = raw?;
    let parsed: AutoSummaryProvenance = serde_json::from_str(raw).ok()?;
    if parsed.version == 1
        && matches!(parsed.status.as_str(), "generated" | "failed" | "pending")
    {
        Some(parsed)
    } else {
        None
    }
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn indexed_auto_summary_metadata(
    entry: &MemoryIndexEntry,
) -> (AutoSummaryCurrentness, Option<String>) {
    let summary = entry.auto_summary.as_deref().unwrap_or("");
    let retained = !summary.is_empty();
    let raw = entry.auto_summary_provenance.as_deref();
    if let Some(raw_str) = raw {
        if raw_str.len() as u64 > SOURCE_READ_BUDGET {
            return (
                AutoSummaryCurrentness {
                    status: AutoSummaryStatus::Unverified,
                    summary: String::new(),
                    retained,
                    retry_blocked: true,
                    source_generated_at: None,
                },
                None,
            );
        }
    }

    let provenance = parse_provenance(raw);
    let retry_blocked = provenance
        .as_ref()
        .map(|p| {
            p.status == "pending"
                || p.cancelled == Some(true)
                || p.safety_stopped == Some(true)
                || p.failure_class.as_deref() == Some("UnknownOutcome")
        })
        .unwrap_or(false);
    let source_generated_at = provenance
        .as_ref()
        .and_then(|p| p.summary_source.as_ref())
        .and_then(|s| s.generated_at.clone());

    let mut state = AutoSummaryCurrentness {
        status: AutoSummaryStatus::Unverified,
        summary: String::new(),
        retained,
        retry_blocked,
        source_generated_at,
    };

    if let Some(ref p) = provenance {
        if p.status == "failed" {
            state.status = AutoSummaryStatus::Failed;
            return (state, None);
        }
        if p.status == "pending" {
            state.status = AutoSummaryStatus::Pending;
            return (state, None);
        }
    }

    if summary.trim().is_empty() {
        state.status = AutoSummaryStatus::Missing;
        return (state, None);
    }

    let fingerprint = provenance
        .as_ref()
        .filter(|p| p.status == "generated")
        .and_then(|p| p.summary_source.as_ref())
        .and_then(|s| s.source_fingerprint.clone());

    match fingerprint {
        Some(fp) if is_hex_sha256(&fp) => (state, Some(fp)),
        _ => {
            state.retry_blocked = true;
            (state, None)
        }
    }
}

pub fn inspect_auto_summary_currentness(
    content: Option<&str>,
    expected_fingerprint: Option<&str>,
) -> AutoSummaryCurrentness {
    let Some(content) = content else {
        return AutoSummaryCurrentness {
            status: AutoSummaryStatus::Unavailable,
            summary: String::new(),
            retained: false,
            retry_blocked: true,
            source_generated_at: None,
        };
    };
    let Some(parsed) = parse_memory_file(content) else {
        return AutoSummaryCurrentness {
            status: AutoSummaryStatus::Unavailable,
            summary: String::new(),
            retained: false,
            retry_blocked: true,
            source_generated_at: None,
        };
    };

    let summary = parsed
        .frontmatter
        .get("autoSummary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let provenance_raw = parsed
        .frontmatter
        .get("autoSummaryProvenance")
        .and_then(|v| v.as_str());
    let provenance = parse_provenance(provenance_raw);
    let retry_blocked = provenance
        .as_ref()
        .map(|p| {
            p.status == "pending"
                || p.cancelled == Some(true)
                || p.safety_stopped == Some(true)
                || p.failure_class.as_deref() == Some("UnknownOutcome")
        })
        .unwrap_or(false);
    let retained = !summary.is_empty();
    let source_generated_at = provenance
        .as_ref()
        .and_then(|p| p.summary_source.as_ref())
        .and_then(|s| s.generated_at.clone());

    if let Some(ref p) = provenance {
        if p.status == "pending" {
            return AutoSummaryCurrentness {
                status: AutoSummaryStatus::Pending,
                summary: String::new(),
                retained,
                retry_blocked,
                source_generated_at,
            };
        }
        if p.status == "failed" {
            return AutoSummaryCurrentness {
                status: AutoSummaryStatus::Failed,
                summary: String::new(),
                retained,
                retry_blocked,
                source_generated_at,
            };
        }
    }

    if summary.trim().is_empty() {
        return AutoSummaryCurrentness {
            status: AutoSummaryStatus::Missing,
            summary: String::new(),
            retained,
            retry_blocked,
            source_generated_at,
        };
    }

    let fingerprint = provenance
        .as_ref()
        .filter(|p| p.status == "generated")
        .and_then(|p| p.summary_source.as_ref())
        .and_then(|s| s.source_fingerprint.as_deref());

    let Some(fingerprint) = fingerprint else {
        return AutoSummaryCurrentness {
            status: AutoSummaryStatus::Unverified,
            summary: String::new(),
            retained,
            retry_blocked: true,
            source_generated_at,
        };
    };

    if let Some(expected) = expected_fingerprint {
        if expected != fingerprint {
            return AutoSummaryCurrentness {
                status: AutoSummaryStatus::Stale,
                summary: String::new(),
                retained,
                retry_blocked,
                source_generated_at,
            };
        }
    }

    if auto_summary_source_fingerprint(content).as_deref() != Some(fingerprint) {
        return AutoSummaryCurrentness {
            status: AutoSummaryStatus::Stale,
            summary: String::new(),
            retained,
            retry_blocked,
            source_generated_at,
        };
    }

    AutoSummaryCurrentness {
        status: AutoSummaryStatus::Current,
        summary,
        retained,
        retry_blocked,
        source_generated_at,
    }
}

pub fn auto_summary_currentness_notice(state: &AutoSummaryCurrentness) -> String {
    if matches!(
        state.status,
        AutoSummaryStatus::Current | AutoSummaryStatus::Missing
    ) {
        return String::new();
    }
    if state.status == AutoSummaryStatus::Unverified && state.retained {
        return "自动摘要：来源尚未核实；旧摘要仅作检索线索，请按正文核对".to_string();
    }
    let label = match state.status {
        AutoSummaryStatus::Stale => "来源已变化",
        AutoSummaryStatus::Unverified => "来源尚未核实",
        AutoSummaryStatus::Pending => "正在重新生成",
        AutoSummaryStatus::Failed => "最新生成失败",
        AutoSummaryStatus::Unavailable => "来源暂不可读",
        AutoSummaryStatus::Current | AutoSummaryStatus::Missing => return String::new(),
    };
    let retained = if state.retained {
        match state.source_generated_at.as_deref() {
            Some(ts) if !ts.is_empty() => format!("；保留的旧摘要未用于检索，原生成时间 {ts}"),
            _ => "；保留的旧摘要未用于检索".to_string(),
        }
    } else {
        String::new()
    };
    format!("自动摘要：{label}{retained}")
}

/// 解析 ISO 8601 时间字符串为 UNIX 毫秒（兼容带 Z / 偏移 / 毫秒）。
pub fn parse_iso_timestamp_ms(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .or_else(|| {
            // 兼容 YYYY-MM-DD（JS `new Date("2026-12-08")` 按 UTC 零点解析）
            if iso.len() == 10 {
                let with_tz = format!("{iso}T00:00:00.000Z");
                chrono::DateTime::parse_from_rfc3339(&with_tz)
                    .ok()
                    .map(|dt| dt.timestamp_millis())
            } else {
                None
            }
        })
}

pub fn collect_unique_tags(entries: &[MemoryIndexEntry]) -> Vec<(String, usize)> {
    // 严格保留首次出现顺序（对齐 JS Map 插入序 + 稳定排序），确保同票标签顺序逐字节一致
    let mut index_by_tag: HashMap<String, usize> = HashMap::new();
    let mut pairs: Vec<(String, usize)> = Vec::new();
    for entry in entries {
        for tag in &entry.tags {
            if let Some(&idx) = index_by_tag.get(tag) {
                pairs[idx].1 += 1;
            } else {
                let idx = pairs.len();
                index_by_tag.insert(tag.clone(), idx);
                pairs.push((tag.clone(), 1));
            }
        }
    }
    pairs.sort_by(|a, b| b.1.cmp(&a.1));
    pairs
}

#[allow(dead_code)]
pub fn dedup_strings(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_path_matches_node_semantics() {
        assert_eq!(
            canonical_workspace_path(r"C:\Users\ExampleUser\Desktop\Test\"),
            "c:/users/exampleuser/desktop/test"
        );
        assert_eq!(
            canonical_workspace_path(r"\\?\C:\Users\ExampleUser\Desktop\a\..\Test/"),
            "c:/users/exampleuser/desktop/test"
        );
        assert_eq!(
            canonical_workspace_path("file:///C:/Users/ExampleUser/Desktop/Test/"),
            "c:/users/exampleuser/desktop/test"
        );
        assert_eq!(
            canonical_workspace_path(r"\\?\UNC\server\share\dir\"),
            "//server/share/dir"
        );
        // 中文多字节路径字节 7/8 落在汉字中间，绝不能 panic
        assert_eq!(
            canonical_workspace_path(r"D:\工作\项目\测试"),
            "d:/工作/项目/测试"
        );
        assert_eq!(
            canonical_workspace_path(r"C:\中文"),
            "c:/中文"
        );
    }

    #[test]
    fn auto_summary_fingerprint_strips_multiline_and_provenance() {
        let base = "---\nid: m1\ntitle: \"测试\"\ntags: [\"a\"]\nsearchSummary: >\n  简述\n---\n\n正文第一行\n";
        let with_auto = "---\nid: m1\ntitle: \"测试\"\ntags: [\"a\"]\nsearchSummary: >\n  简述\nautoSummary: >\n  自动摘要行1\n  自动摘要行2\nautoSummaryProvenance: {\"version\":1,\"status\":\"generated\"}\n---\n\n正文第一行\n";
        assert_eq!(
            auto_summary_source_fingerprint(base),
            auto_summary_source_fingerprint(with_auto)
        );
    }

    #[test]
    fn parse_memory_file_handles_multiline_and_arrays() {
        let doc = "---\nid: 20261208-1\ntitle: \"标题\\\"含引号\\\"\"\ntags: [\"rust\", \"mcp\"]\ncategory: engineering\npinned: true\nsearchSummary: >\n  第一行\n  第二行\n---\n\n正文内容";
        let parsed = parse_memory_file(doc).unwrap();
        assert_eq!(parsed.frontmatter["id"], "20261208-1");
        assert_eq!(parsed.frontmatter["title"], "标题\"含引号\"");
        assert_eq!(parsed.frontmatter["pinned"], true);
        assert_eq!(parsed.frontmatter["searchSummary"], "第一行\n第二行");
        assert_eq!(parsed.body, "\n正文内容");
    }

    #[test]
    fn caches_respect_global_24mib_budget_and_invalidate_on_atomic_replace() {
        assert_eq!(
            WORKSPACE_INDEX_CACHE_MAX_BYTES
                + GLOBAL_INDEX_CACHE_MAX_BYTES
                + WORKSPACE_META_CACHE_MAX_BYTES
                + 1 * 1024 * 1024
                + 13 * 1024 * 1024
                + 4 * 1024 * 1024,
            24 * 1024 * 1024
        );
        let dir = std::env::temp_dir().join(format!("ms-store-cache-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("general").join("entries")).unwrap();
        let store = ReadOnlyStore::new(dir.clone());

        let gpath = store.global_index_path();
        fs::write(&gpath, r#"{"version":1,"generalCount":1,"workspaces":{}}"#).unwrap();
        let g1 = store.read_global_index().unwrap();
        assert_eq!(g1.general_count, 1);
        let g2 = store.read_global_index().unwrap();
        assert!(Arc::ptr_eq(&g1, &g2));

        let gtmp = dir.join("_global_index.json.tmp");
        fs::write(&gtmp, r#"{"version":1,"generalCount":2,"workspaces":{}}"#).unwrap();
        fs::rename(&gtmp, &gpath).unwrap();
        let g3 = store.read_global_index().unwrap();
        assert_eq!(g3.general_count, 2);

        let epath = store.entry_path("general", "m1");
        fs::write(&epath, "---\nid: m1\n---\nalpha1").unwrap();
        let mut obs1 = FileStampObservation::default();
        let p1 = store.read_memory_query_body_prefix_observed(&epath, 100, &mut obs1).unwrap().unwrap();
        assert_eq!(p1.as_ref(), "alpha1");
        let mut obs2 = FileStampObservation::default();
        let p2 = store.read_memory_query_body_prefix_observed(&epath, 100, &mut obs2).unwrap().unwrap();
        assert!(Arc::ptr_eq(&p1, &p2));

        let etmp = dir.join("general").join("entries").join("m1.md.tmp");
        fs::write(&etmp, "---\nid: m1\n---\nalpha2").unwrap();
        fs::rename(&etmp, &epath).unwrap();
        let mut obs3 = FileStampObservation::default();
        let p3 = store.read_memory_query_body_prefix_observed(&epath, 100, &mut obs3).unwrap().unwrap();
        assert_eq!(p3.as_ref(), "alpha2");

        let _ = fs::remove_dir_all(&dir);
    }
}
