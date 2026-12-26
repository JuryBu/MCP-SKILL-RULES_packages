use std::borrow::Borrow;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io;
use std::path::Path;
use std::sync::Mutex;

/// 与 Node `fs.statSync({ bigint: true })` 等价的文件身份五元组。
/// 在 Windows 上直接通过 `GetFileInformationByHandle` + `GetFileInformationByHandleEx(FileBasicInfo)`
/// 获取卷序列号、NTFS 64 位 FileId、字节大小、LastWriteTime 与 ChangeTime（100ns 精度），
/// 彻底避免跨进程同毫秒/等长覆写引起的缓存脏读。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mtime_100ns: i64,
    /// NTFS 真实 ChangeTime（100ns 精度）；为 `None` 时表示底层未能取得真实 ChangeTime，
    /// 绝不拿 ftCreationTime 冒充，且所有缓存入口必须拒绝写入与命中（退回实盘直读）。
    pub ctime_100ns: Option<i64>,
}

impl FileStamp {
    #[inline]
    pub fn is_cacheable(&self) -> bool {
        self.ctime_100ns.is_some()
    }

    #[inline]
    pub fn matches_cached(&self, other: &Self) -> bool {
        self.is_cacheable() && self == other
    }

    #[allow(dead_code)]
    pub fn to_key_string(&self) -> String {
        match self.ctime_100ns {
            Some(c) => format!(
                "{}:{}:{}:{}:{c}",
                self.dev, self.ino, self.size, self.mtime_100ns
            ),
            None => format!(
                "{}:{}:{}:{}:unverified",
                self.dev, self.ino, self.size, self.mtime_100ns
            ),
        }
    }
}

#[cfg(windows)]
pub fn stamp_file(file: &File) -> io::Result<FileStamp> {
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
    };

    let handle = file.as_raw_handle() as HANDLE;
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = zeroed();
        if GetFileInformationByHandle(handle, &mut info) == 0 {
            return Err(io::Error::last_os_error());
        }
        let dev = info.dwVolumeSerialNumber as u64;
        let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        let fallback_mtime =
            (((info.ftLastWriteTime.dwHighDateTime as u64) << 32) | (info.ftLastWriteTime.dwLowDateTime as u64))
                as i64;

        let mut basic: FILE_BASIC_INFO = zeroed();
        let ok = GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        );
        let (mtime_100ns, ctime_100ns) = if ok != 0 {
            (basic.LastWriteTime, Some(basic.ChangeTime))
        } else {
            // 无法取得真实 ChangeTime 时返回 None，绝不拿 ftCreationTime 冒充；上层缓存将自动拒缓存并直读实盘
            (fallback_mtime, None)
        };

        Ok(FileStamp {
            dev,
            ino,
            size,
            mtime_100ns,
            ctime_100ns,
        })
    }
}

#[cfg(not(windows))]
pub fn stamp_file(file: &File) -> io::Result<FileStamp> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok(FileStamp {
        dev: meta.dev(),
        ino: meta.ino(),
        size: meta.size(),
        mtime_100ns: meta.mtime() * 10_000_000 + meta.mtime_nsec() / 100,
        ctime_100ns: Some(meta.ctime() * 10_000_000 + meta.ctime_nsec() / 100),
    })
}

#[cfg(windows)]
pub fn stamp_path(path: &Path) -> io::Result<FileStamp> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    // 与 libuv uv__fs_stat 同策略：dwDesiredAccess = 0（纯属性元数据句柄）+ 全共享模式，
    // 既支持 GetFileInformationByHandle / FileBasicInfo 五元组，又避免每次 stat 触发读权限与杀毒读钩子。
    let file = OpenOptions::new()
        .access_mode(0)
        .share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004)
        .open(path)?;
    stamp_file(&file)
}

#[cfg(not(windows))]
pub fn stamp_path(path: &Path) -> io::Result<FileStamp> {
    let file = File::open(path)?;
    stamp_file(&file)
}

/// 轻量级双限（条目数 + 字节预算）LRU 缓存：`get()` 严格 O(1) 零分配（基于单调访问序），
/// 仅在触发容量/字节驱逐时扫描最久未用项，彻底消除高命中全库扫描的 O(N^2) 热点。
#[derive(Debug)]
pub struct BoundedLru<K, V> {
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
    clock: u64,
    map: HashMap<K, (V, usize, u64)>,
}

impl<K: Eq + Hash + Clone, V: Clone> BoundedLru<K, V> {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1024),
            total_bytes: 0,
            clock: 0,
            map: HashMap::new(),
        }
    }

    #[inline]
    fn next_tick(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(1);
        self.clock
    }

    pub fn get<Q: ?Sized>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        let tick = self.next_tick();
        let entry = self.map.get_mut(key)?;
        entry.2 = tick;
        Some(entry.0.clone())
    }

    pub fn contains_key<Q: ?Sized>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        self.map.contains_key(key)
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    #[allow(dead_code)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn keys(&self) -> Vec<K> {
        self.map.keys().cloned().collect()
    }

    pub fn insert(&mut self, key: K, value: V, bytes: usize) {
        let entry_bytes = bytes.max(1);
        if entry_bytes > self.max_bytes {
            self.remove(&key);
            return;
        }
        if let Some((_, old_bytes, _)) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
        }
        while !self.map.is_empty()
            && (self.map.len() >= self.max_entries || self.total_bytes + entry_bytes > self.max_bytes)
        {
            let oldest_key = self
                .map
                .iter()
                .min_by_key(|(_, (_, _, tick))| *tick)
                .map(|(k, _)| k.clone());
            if let Some(oldest) = oldest_key {
                if let Some((_, removed_bytes, _)) = self.map.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
                }
            } else {
                break;
            }
        }
        let tick = self.next_tick();
        self.total_bytes += entry_bytes;
        self.map.insert(key, (value, entry_bytes, tick));
    }

    pub fn remove<Q: ?Sized>(&mut self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        if let Some((_, old_bytes, _)) = self.map.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
            true
        } else {
            false
        }
    }

    pub fn clear(&mut self) -> usize {
        let count = self.map.len();
        self.map.clear();
        self.total_bytes = 0;
        count
    }
}

/// 分片有界 LRU 缓存：将全局字节与条目上限均分到 N 个独立分片（总预算严格 <= max_entries / max_bytes），
/// 彻底消除多线程查询热点下的单 Mutex 串行争用，同时支持 `&Q` 借用查询零堆分配。
#[derive(Debug)]
pub struct ShardedLru<K, V> {
    shards: Vec<Mutex<BoundedLru<K, V>>>,
}

impl<K: Eq + Hash + Clone, V: Clone> ShardedLru<K, V> {
    pub fn new(shard_count: usize, max_entries: usize, max_bytes: usize) -> Self {
        let n = shard_count.max(1).min(max_entries.max(1));
        let per_entries = (max_entries / n).max(1);
        let per_bytes = (max_bytes / n).max(1024);
        let mut shards = Vec::with_capacity(n);
        for _ in 0..n {
            shards.push(Mutex::new(BoundedLru::new(per_entries, per_bytes)));
        }
        Self { shards }
    }

    #[inline]
    fn shard_for<Q: Hash + ?Sized>(&self, key: &Q) -> &Mutex<BoundedLru<K, V>> {
        let mut hasher = DefaultHasher::new();
        key.hash(&mut hasher);
        let idx = (hasher.finish() as usize) % self.shards.len();
        &self.shards[idx]
    }

    pub fn get<Q: ?Sized>(&self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        self.shard_for(key)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
    }

    pub fn contains_key<Q: ?Sized>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        self.shard_for(key)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(key)
    }

    pub fn insert(&self, key: K, value: V, bytes: usize) {
        self.shard_for(&key)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, value, bytes);
    }

    pub fn remove<Q: ?Sized>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Hash + Eq,
    {
        self.shard_for(key)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key)
    }

    pub fn clear(&self) -> usize {
        let mut total = 0usize;
        for shard in &self.shards {
            total += shard.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        total
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.shards
            .iter()
            .map(|s| s.lock().unwrap_or_else(|e| e.into_inner()).len())
            .sum()
    }

    #[allow(dead_code)]
    pub fn total_bytes(&self) -> usize {
        self.shards
            .iter()
            .map(|s| s.lock().unwrap_or_else(|e| e.into_inner()).total_bytes())
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    #[test]
    fn bounded_lru_respects_count_and_bytes() {
        let mut cache = BoundedLru::new(2, 2048);
        cache.insert("a".to_string(), 1usize, 1000);
        cache.insert("b".to_string(), 2usize, 1000);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&"a".to_string()), Some(1));
        cache.insert("c".to_string(), 3usize, 1000);
        assert_eq!(cache.len(), 2);
        assert!(!cache.contains_key(&"b".to_string()));
        assert!(cache.contains_key(&"a".to_string()));
        assert!(cache.contains_key(&"c".to_string()));
    }

    #[test]
    fn stamp_detects_atomic_replace_same_length() {
        let dir = std::env::temp_dir().join(format!("ms-rust-stamp-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("sample.md");
        let tmp = dir.join("sample.md.tmp");

        fs::write(&target, "hello1").unwrap();
        let s1 = stamp_path(&target).unwrap();

        // 原子替换等长文件：即使 mtime 在同毫秒，NTFS FileId (ino) 必然改变
        {
            let mut f = File::create(&tmp).unwrap();
            f.write_all(b"hello2").unwrap();
            f.sync_all().unwrap();
        }
        fs::rename(&tmp, &target).unwrap();
        let s2 = stamp_path(&target).unwrap();

        assert_ne!(s1, s2, "atomic rename with equal length must change FileStamp");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sharded_lru_enforces_global_budget_under_concurrency() {
        use std::sync::Arc;
        let max_entries = 64usize;
        let max_bytes = 64 * 1024usize;
        let cache = Arc::new(ShardedLru::<String, Arc<str>>::new(16, max_entries, max_bytes));
        std::thread::scope(|s| {
            for t in 0..8usize {
                let c = Arc::clone(&cache);
                s.spawn(move || {
                    for i in 0..64usize {
                        let k = format!("k-{t}-{i}");
                        let v: Arc<str> = Arc::from(format!("val-{t}-{i}"));
                        c.insert(k.clone(), v, 1024);
                        let _ = c.get(k.as_str());
                    }
                });
            }
        });
        assert!(cache.len() <= max_entries);
        assert!(cache.total_bytes() <= max_bytes);
        assert!(cache.clear() > 0);
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.total_bytes(), 0);
    }

    #[test]
    fn stamp_path_detects_open_handle_same_length_write_without_fsync() {
        use std::io::{Seek, SeekFrom};
        let dir = std::env::temp_dir().join(format!("ms-stamp-open-write-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("live.md");
        fs::write(&target, "111111").unwrap();
        let s0 = stamp_path(&target).unwrap();
        // 跨过 Windows 系统 15.6ms 粗粒度时间戳刻度后，保持写句柄打开且不 fsync 执行等长原地覆盖，
        // 验证逐文件 MFT stamp_path 不受 NTFS 目录项 ($I30) 滞后影响、无需 CloseHandle 即立即可见
        std::thread::sleep(std::time::Duration::from_millis(30));
        let mut fh = fs::OpenOptions::new().read(true).write(true).open(&target).unwrap();
        fh.seek(SeekFrom::Start(0)).unwrap();
        fh.write_all(b"222222").unwrap();
        fh.flush().unwrap();
        let s_mid = stamp_path(&target).unwrap();
        assert!(s0.is_cacheable() && s_mid.is_cacheable());
        assert_ne!(s0, s_mid, "stamp_path must reflect open-handle in-place write immediately");
        drop(fh);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stamp_without_change_time_refuses_cache_match() {
        let unverified = FileStamp {
            dev: 1,
            ino: 2,
            size: 128,
            mtime_100ns: 123456789,
            ctime_100ns: None,
        };
        assert!(!unverified.is_cacheable());
        assert!(!unverified.matches_cached(&unverified));

        let verified = FileStamp {
            ctime_100ns: Some(123456789),
            ..unverified
        };
        assert!(verified.is_cacheable());
        assert!(verified.matches_cached(&verified));
        assert!(!verified.matches_cached(&unverified));
    }
}
