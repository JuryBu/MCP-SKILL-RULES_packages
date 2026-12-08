use std::collections::HashMap;
use std::fs::File;
use std::hash::Hash;
use std::io;
use std::path::Path;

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
    pub ctime_100ns: i64,
}

impl FileStamp {
    #[allow(dead_code)]
    pub fn to_key_string(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}",
            self.dev, self.ino, self.size, self.mtime_100ns, self.ctime_100ns
        )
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
        let fallback_ctime =
            (((info.ftCreationTime.dwHighDateTime as u64) << 32) | (info.ftCreationTime.dwLowDateTime as u64))
                as i64;

        let mut basic: FILE_BASIC_INFO = zeroed();
        let ok = GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        );
        let (mtime_100ns, ctime_100ns) = if ok != 0 {
            (basic.LastWriteTime, basic.ChangeTime)
        } else {
            (fallback_mtime, fallback_ctime)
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
        ctime_100ns: meta.ctime() * 10_000_000 + meta.ctime_nsec() / 100,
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

    pub fn get(&mut self, key: &K) -> Option<V> {
        let tick = self.next_tick();
        let entry = self.map.get_mut(key)?;
        entry.2 = tick;
        Some(entry.0.clone())
    }

    pub fn contains_key(&self, key: &K) -> bool {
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

    pub fn remove(&mut self, key: &K) -> bool {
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
}
