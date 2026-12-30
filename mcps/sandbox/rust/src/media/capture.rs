use super::{Media, MAX_CAPTURE};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const PYTHON: &str = include_str!("sandbox.py");
const NODE: &str = include_str!("sandbox.cjs");

/// 严格校验本模块可 seek 编码临时文件名 `render-<36char-lowercase-uuid>.tmp`，供 `Capture::drop` 与 `startup_scan` 共享。
pub fn is_render_temp_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("render-") else {
        return false;
    };
    let Some(id) = rest.strip_suffix(".tmp") else {
        return false;
    };
    if id.len() != 36 {
        return false;
    }
    let bytes = id.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        let is_dash = matches!(idx, 8 | 13 | 18 | 23);
        if is_dash {
            if b != b'-' {
                return false;
            }
        } else if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return false;
        }
    }
    Uuid::parse_str(id).is_ok()
}

pub(crate) fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

static ACTIVE_MEDIA_DIRS: Lazy<Mutex<HashSet<PathBuf>>> = Lazy::new(|| Mutex::new(HashSet::new()));

fn normalize_media_dir_key(path: &Path) -> PathBuf {
    let resolved = path
        .canonicalize()
        .or_else(|_| std::path::absolute(path))
        .unwrap_or_else(|_| path.to_path_buf());
    #[cfg(windows)]
    {
        PathBuf::from(resolved.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        resolved
    }
}

pub fn is_active_media_dir(path: &Path) -> bool {
    let key = normalize_media_dir_key(path);
    ACTIVE_MEDIA_DIRS.lock().contains(&key)
}

pub struct Capture {
    root: PathBuf,
    directory: PathBuf,
    active_key: PathBuf,
    output: Option<File>,
    #[cfg(not(windows))]
    lock_file: Option<File>,
}

fn decoder(name: &str, variable: &str, service: &Path) -> Option<PathBuf> {
    let binary = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let valid = |path: &Path| {
        path.is_absolute()
            && !super::is_forbidden_windows_path(&path.to_string_lossy())
            && path.is_file()
    };
    if let Some(configured) = std::env::var_os(variable).map(PathBuf::from) {
        return valid(&configured).then_some(configured);
    }
    let local = service.with_file_name(&binary);
    if valid(&local) {
        return Some(local);
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&binary))
        .find(|path| valid(path))
}

impl Capture {
    pub fn create(
        temp: &Path,
        cwd: &Path,
        service: &Path,
        env: &mut HashMap<String, String>,
        hard_response_bytes: usize,
        media_share_count: usize,
    ) -> io::Result<Self> {
        if super::is_forbidden_windows_path(&cwd.to_string_lossy()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "媒体预览需要本地工作目录"));
        }
        let root = cwd.canonicalize()?;
        let directory = std::path::absolute(temp)?.join(format!("media-{}", Uuid::new_v4()));
        fs::create_dir(&directory)?;
        let active_key = normalize_media_dir_key(&directory);
        ACTIVE_MEDIA_DIRS.lock().insert(active_key.clone());
        #[cfg(not(windows))]
        let mut capture = Self {
            root,
            directory,
            active_key,
            output: None,
            lock_file: None,
        };
        #[cfg(windows)]
        let mut capture = Self {
            root,
            directory,
            active_key,
            output: None,
        };
        #[cfg(not(windows))]
        {
            let lock_path = capture.directory.join(".capture.lock");
            let lock_handle = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&lock_path)?;
            lock_handle.lock_shared()?;
            capture.lock_file = Some(lock_handle);
        }
        let output = capture.directory.join("blocks.jsonl");
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(3);
        }
        capture.output = Some(options.open(&output)?);
        fs::write(capture.directory.join("sandbox.py"), PYTHON)?;
        fs::write(capture.node_module(), NODE)?;
        let mut python_path = capture.directory.as_os_str().to_owned();
        if let Some(old) = env.iter().find(|(name, _)| name.eq_ignore_ascii_case("PYTHONPATH"))
            .map(|(_, value)| value).filter(|value| !value.is_empty())
        {
            python_path.push(if cfg!(windows) { ";" } else { ":" });
            python_path.push(old);
        }
        env.retain(|key, _| {
            let upper = key.to_ascii_uppercase();
            !upper.starts_with("SANDBOX_MEDIA_")
                && !matches!(upper.as_str(), "PYTHONPATH" | "PYTHONDONTWRITEBYTECODE")
        });
        env.insert("PYTHONPATH".into(), python_path.to_string_lossy().into_owned());
        env.insert("PYTHONDONTWRITEBYTECODE".into(), "1".into());
        env.insert("SANDBOX_MEDIA_EXE".into(), service.to_string_lossy().into_owned());
        env.insert("SANDBOX_MEDIA_OUTPUT".into(), output.to_string_lossy().into_owned());
        env.insert("SANDBOX_MEDIA_ROOT".into(), cwd.to_string_lossy().into_owned());
        env.insert("SANDBOX_MEDIA_NODE".into(), capture.node_module().to_string_lossy().into_owned());
        env.insert(
            "SANDBOX_MEDIA_BUDGET_BYTES".into(),
            hard_response_bytes.max(64 * 1024).to_string(),
        );
        if media_share_count > 1 {
            env.insert(
                "SANDBOX_MEDIA_SHARE_COUNT".into(),
                media_share_count.to_string(),
            );
        }
        for (name, variable, dest) in [
            ("ffmpeg", "SANDBOX_FFMPEG_PATH", "SANDBOX_MEDIA_FFMPEG"),
            ("ffprobe", "SANDBOX_FFPROBE_PATH", "SANDBOX_MEDIA_FFPROBE"),
        ] {
            if let Some(path) = decoder(name, variable, service) {
                env.insert(dest.to_string(), path.to_string_lossy().into_owned());
            }
        }
        if let Ok(raw_timeout) = std::env::var("SANDBOX_MEDIA_DECODE_TIMEOUT_MS") {
            if let Ok(ms) = raw_timeout.trim().parse::<u64>() {
                let clamped = ms.clamp(1_000, 120_000);
                env.insert(
                    "SANDBOX_MEDIA_DECODE_TIMEOUT_MS".into(),
                    clamped.to_string(),
                );
            }
        }
        Ok(capture)
    }

    pub fn node_module(&self) -> PathBuf {
        self.directory.join("sandbox.cjs")
    }

    pub fn finish(mut self) -> Media {
        let mut bytes = Vec::new();
        // 保持 self.output 句柄打开直至 Drop 清理白名单文件前最后一步再关闭，收窄目录重命名/Junction TOCTOU 窗口
        let result = self
            .output
            .as_mut()
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
            .and_then(|file| {
                file.rewind()?;
                file.take(MAX_CAPTURE + 1).read_to_end(&mut bytes)
            });
        if result.is_err() || bytes.len() as u64 > MAX_CAPTURE {
            return Media::rejected("媒体结果过大或无法读取，未交付。");
        }
        Media::parse(&bytes, &self.root)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        if let Ok(metadata) = fs::symlink_metadata(&self.directory) {
            if metadata.is_dir() && !is_reparse_or_symlink(&metadata) {
                if let Ok(entries) = fs::read_dir(&self.directory) {
                    for entry in entries.flatten() {
                        if entry
                            .file_name()
                            .to_str()
                            .is_some_and(is_render_temp_name)
                        {
                            let p = entry.path();
                            if fs::symlink_metadata(&p)
                                .is_ok_and(|m| m.is_file() && !is_reparse_or_symlink(&m))
                            {
                                let _ = fs::remove_file(p);
                            }
                        }
                    }
                }
                for name in ["sandbox.py", "sandbox.cjs"] {
                    let p = self.directory.join(name);
                    if fs::symlink_metadata(&p)
                        .is_ok_and(|m| m.is_file() && !is_reparse_or_symlink(&m))
                    {
                        let _ = fs::remove_file(p);
                    }
                }
                drop(self.output.take());
                let blocks = self.directory.join("blocks.jsonl");
                if fs::symlink_metadata(&blocks)
                    .is_ok_and(|m| m.is_file() && !is_reparse_or_symlink(&m))
                {
                    let _ = fs::remove_file(blocks);
                }
                #[cfg(not(windows))]
                {
                    drop(self.lock_file.take());
                    let lock = self.directory.join(".capture.lock");
                    if fs::symlink_metadata(&lock)
                        .is_ok_and(|m| m.is_file() && !is_reparse_or_symlink(&m))
                    {
                        let _ = fs::remove_file(lock);
                    }
                }
                let _ = fs::remove_dir(&self.directory);
            }
        }
        drop(self.output.take());
        #[cfg(not(windows))]
        drop(self.lock_file.take());
        ACTIVE_MEDIA_DIRS.lock().remove(&self.active_key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_drop_removes_active_media_dir_key_without_leaking() {
        let base = std::env::temp_dir().join(format!("sb-capture-leak-{}", Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let cwd = base.join("cwd");
        fs::create_dir_all(&cwd).unwrap();
        let fake_exe = base.join("sandbox-mcp.exe");
        fs::write(&fake_exe, b"ok").unwrap();
        let mut env = HashMap::new();
        let capture = Capture::create(&base, &cwd, &fake_exe, &mut env, 1024 * 1024, 1).unwrap();
        let saved_key = capture.active_key.clone();
        assert!(ACTIVE_MEDIA_DIRS.lock().contains(&saved_key));
        assert!(is_active_media_dir(&capture.directory));
        drop(capture);
        assert!(
            !ACTIVE_MEDIA_DIRS.lock().contains(&saved_key),
            "ACTIVE_MEDIA_DIRS leaked key after Capture::drop"
        );
        let _ = fs::remove_dir_all(&base);
    }
}
