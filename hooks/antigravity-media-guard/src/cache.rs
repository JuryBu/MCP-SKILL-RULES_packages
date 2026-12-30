use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const SLICE_MARKER: &str = "__agyslice_";
pub const SLIM_MARKER: &str = "__agyslim_";

/// Deterministic 128-bit FNV-1a hex fingerprint (zero external crypto dependency, microsecond speed).
pub fn fingerprint_hex(parts: &[&str]) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for part in parts {
        for &b in part.as_bytes() {
            h1 ^= b as u64;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.wrapping_mul(0x100000001b3);
            h2 ^= b as u64;
        }
        h1 ^= 0xff;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= 0x55;
        h2 = h2.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}{:016x}", h1, h2)
}

/// Prevent recursive re-encoding if model re-reads our own cached slice/slim file.
pub fn is_already_managed(path: &Path, cache_dir: &Path) -> bool {
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.contains(SLICE_MARKER) || name.contains(SLIM_MARKER) {
            return true;
        }
    }
    let norm_p = normalize_for_prefix(path);
    let norm_c = normalize_for_prefix(cache_dir);
    norm_p.starts_with(&norm_c)
}

fn normalize_path_key(path: &Path) -> String {
    let s = path.to_string_lossy().replace('/', "\\");
    #[cfg(windows)]
    {
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s
    }
}

fn normalize_for_prefix(path: &Path) -> String {
    let mut out = normalize_path_key(path);
    #[cfg(windows)]
    {
        if !out.ends_with('\\') {
            out.push('\\');
        }
    }
    #[cfg(not(windows))]
    {
        if !out.ends_with('/') {
            out.push('/');
        }
    }
    out
}

pub fn file_mtime_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Checks whether a cached file is still within TTL (with a 60s safety margin before GC expiry).
pub fn is_within_ttl(meta: &fs::Metadata, ttl_days: u64) -> bool {
    if ttl_days == 0 {
        return true;
    }
    let cutoff = Duration::from_secs(ttl_days.saturating_mul(86_400));
    let Ok(mod_t) = meta.modified() else {
        return false;
    };
    let age = SystemTime::now()
        .duration_since(mod_t)
        .unwrap_or(Duration::ZERO);
    age.saturating_add(Duration::from_secs(60)) < cutoff
}

/// Best-effort refresh of cache file mtime upon hit (LRU-like retention).
pub fn touch_mtime_now(path: &Path) {
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

pub fn ensure_cache_dir(cache_dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(cache_dir)
}

pub fn temp_path_for(final_path: &Path) -> PathBuf {
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let stem = final_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("tmp");
    let ext = final_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("bin");
    final_path.with_file_name(format!(".{stem}.tmp.{pid}.{nanos}.{ext}"))
}

pub fn commit_temp_file(tmp: &Path, final_path: &Path) -> std::io::Result<()> {
    if final_path.is_file() {
        touch_mtime_now(final_path);
        let _ = fs::remove_file(tmp);
        return Ok(());
    }
    match fs::rename(tmp, final_path) {
        Ok(()) => Ok(()),
        Err(e) => {
            if final_path.is_file() {
                touch_mtime_now(final_path);
                let _ = fs::remove_file(tmp);
                Ok(())
            } else {
                let _ = fs::remove_file(tmp);
                Err(e)
            }
        }
    }
}

/// Lazy garbage collection: runs at most once every 6 hours, deleting files older than ttl_days
/// while strictly exempting `exempt_path` (the file just returned to the caller).
pub fn maybe_lazy_gc(cache_dir: &Path, ttl_days: u64, exempt_path: Option<&Path>) {
    if ttl_days == 0 || !cache_dir.is_dir() {
        return;
    }
    let stamp = cache_dir.join(".last_gc");
    let now = SystemTime::now();
    if let Ok(meta) = fs::metadata(&stamp) {
        if let Ok(mod_t) = meta.modified() {
            if now
                .duration_since(mod_t)
                .map(|d| d < Duration::from_secs(6 * 3600))
                .unwrap_or(false)
            {
                return;
            }
        }
    }
    let _ = fs::write(&stamp, b"ok");
    let _ = run_gc_now_exempt(cache_dir, ttl_days, exempt_path);
}

pub fn run_gc_now(cache_dir: &Path, ttl_days: u64) -> (usize, u64) {
    run_gc_now_exempt(cache_dir, ttl_days, None)
}

pub fn run_gc_now_exempt(
    cache_dir: &Path,
    ttl_days: u64,
    exempt_path: Option<&Path>,
) -> (usize, u64) {
    let mut removed = 0usize;
    let mut freed = 0u64;
    let cutoff = Duration::from_secs(ttl_days.saturating_mul(86_400));
    let now = SystemTime::now();
    let exempt_key = exempt_path.map(normalize_path_key);
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if p.file_name().and_then(|n| n.to_str()) == Some(".last_gc") {
            continue;
        }
        if let Some(ref ex) = exempt_key {
            if normalize_path_key(&p) == *ex {
                continue;
            }
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let age = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .unwrap_or(Duration::ZERO);
        let is_tmp = p
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.contains(".tmp."))
            .unwrap_or(false);
        if (is_tmp && age > Duration::from_secs(300)) || (ttl_days > 0 && age > cutoff) {
            let sz = meta.len();
            if fs::remove_file(&p).is_ok() {
                removed += 1;
                freed = freed.saturating_add(sz);
            }
        }
    }
    (removed, freed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_marker_blocks_reencoding() {
        let cache = Path::new("C:\\Users\\Test\\AppData\\Local\\agy-media-guard\\cache");
        assert!(is_already_managed(
            Path::new("C:\\foo\\a_123__agyslice_0ms_to_15000ms.mp3"),
            cache
        ));
        assert!(is_already_managed(
            Path::new("C:\\Users\\Test\\AppData\\Local\\agy-media-guard\\cache\\img.webp"),
            cache
        ));
        assert!(!is_already_managed(Path::new("D:\\audio\\song.wav"), cache));
    }

    #[test]
    fn gc_strictly_exempts_active_return_path() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "agy_mg_gc_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();

        let keep = tmp_dir.join("keep_active.mp3");
        let stale = tmp_dir.join("stale_old.mp3");
        fs::write(&keep, b"active-data").unwrap();
        fs::write(&stale, b"stale-data").unwrap();

        let old_time = SystemTime::now() - Duration::from_secs(10 * 86_400);
        OpenOptions::new().write(true).open(&keep).unwrap().set_modified(old_time).unwrap();
        OpenOptions::new().write(true).open(&stale).unwrap().set_modified(old_time).unwrap();

        let (removed, _) = run_gc_now_exempt(&tmp_dir, 7, Some(&keep));
        assert_eq!(removed, 1);
        assert!(keep.is_file(), "exempt active path must survive GC");
        assert!(!stale.is_file(), "expired non-exempt file must be cleaned");

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
