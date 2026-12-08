use chrono::Utc;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const DEFAULT_MAX_LOG_BYTES: u64 = 10 * 1024 * 1024; // 10 MiB bounded rotation

#[derive(Debug)]
pub struct BrokerLogger {
    path: PathBuf,
    max_bytes: u64,
    lock: Mutex<()>,
}

impl BrokerLogger {
    pub fn new(path: PathBuf, max_bytes: Option<u64>) -> Self {
        Self {
            path,
            max_bytes: max_bytes.unwrap_or(DEFAULT_MAX_LOG_BYTES).max(64 * 1024),
            lock: Mutex::new(()),
        }
    }

    pub fn log(&self, message: &str, details: Option<Value>) {
        let ts = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let entry = match details {
            Some(d) => json!({ "ts": ts, "message": message, "details": d }),
            None => json!({ "ts": ts, "message": message }),
        };
        let line = format!("{}\n", entry);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() + (line.len() as u64) > self.max_bytes {
                let rotated = rotated_log_path(&self.path);
                let _ = fs::remove_file(&rotated);
                let _ = fs::rename(&self.path, &rotated);
            }
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = file.write_all(line.as_bytes());
        }
        eprintln!("[codex-mcp-broker] {}", message);
    }
}

fn rotated_log_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".1");
    PathBuf::from(s)
}

fn replace_file_atomic(tmp_path: &Path, dst_path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};
        let src_w: Vec<u16> = tmp_path.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = dst_path.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_REPLACE_EXISTING) };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let _ = fs::remove_file(tmp_path);
        return Err(err);
    }
    #[cfg(not(windows))]
    {
        fs::rename(tmp_path, dst_path).map_err(|e| {
            let _ = fs::remove_file(tmp_path);
            e
        })
    }
}

fn atomic_write_impl(path: &Path, content: &str, sync_to_disk: bool) -> std::io::Result<()> {
    static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let pid = std::process::id();
    let nonce = fastrand::u64(..);
    let tmp_name = format!(
        "{}.{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        pid,
        nonce
    );
    let tmp_path = path.with_file_name(tmp_name);
    {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(content.as_bytes())?;
        if sync_to_disk {
            f.sync_all().ok();
        }
    }
    replace_file_atomic(&tmp_path, path)
}

pub fn atomic_write_string(path: &Path, content: &str) -> std::io::Result<()> {
    atomic_write_impl(path, content, true)
}

pub fn atomic_write_string_fast(path: &Path, content: &str) -> std::io::Result<()> {
    atomic_write_impl(path, content, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logger_rotates_when_exceeding_max_bytes() {
        let dir = std::env::temp_dir().join(format!("broker-log-test-{}", uuid::Uuid::new_v4()));
        let log_path = dir.join("broker.log");
        let logger = BrokerLogger::new(log_path.clone(), Some(64 * 1024));
        let payload = "x".repeat(4000);
        for i in 0..25 {
            logger.log("entry", Some(json!({ "i": i, "pad": payload })));
        }
        assert!(log_path.exists());
        assert!(rotated_log_path(&log_path).exists());
        let len = fs::metadata(&log_path).unwrap().len();
        assert!(len <= 64 * 1024);
        let _ = fs::remove_dir_all(&dir);
    }
}
