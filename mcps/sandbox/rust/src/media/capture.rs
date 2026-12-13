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

static ACTIVE_MEDIA_DIRS: Lazy<Mutex<HashSet<PathBuf>>> = Lazy::new(|| Mutex::new(HashSet::new()));

fn normalize_media_dir_key(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn is_active_media_dir(path: &Path) -> bool {
    let key = normalize_media_dir_key(path);
    let guard = ACTIVE_MEDIA_DIRS.lock();
    if guard.contains(&key) {
        return true;
    }
    if let Ok(canon) = path.canonicalize() {
        if guard.contains(&canon) {
            return true;
        }
    }
    false
}

pub struct Capture {
    root: PathBuf,
    directory: PathBuf,
    output: Option<File>,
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
    ) -> io::Result<Self> {
        if super::is_forbidden_windows_path(&cwd.to_string_lossy()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "媒体预览需要本地工作目录"));
        }
        let root = cwd.canonicalize()?;
        let directory = std::path::absolute(temp)?.join(format!("media-{}", Uuid::new_v4()));
        fs::create_dir(&directory)?;
        let active_key = normalize_media_dir_key(&directory);
        ACTIVE_MEDIA_DIRS.lock().insert(active_key);
        let mut capture = Self { root, directory, output: None };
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
        let result = self.output.take().ok_or_else(|| io::Error::from(io::ErrorKind::NotFound)).and_then(|mut file| {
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
        drop(self.output.take());
        if let Ok(metadata) = fs::symlink_metadata(&self.directory) {
            if metadata.is_dir() && !metadata.is_symlink() {
                let mut reparse = false;
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if metadata.file_attributes() & 0x400 != 0 {
                        reparse = true;
                    }
                }
                if !reparse {
                    for name in ["blocks.jsonl", "sandbox.py", "sandbox.cjs"] {
                        let _ = fs::remove_file(self.directory.join(name));
                    }
                    let _ = fs::remove_dir(&self.directory);
                }
            }
        }
        ACTIVE_MEDIA_DIRS.lock().remove(&normalize_media_dir_key(&self.directory));
    }
}
