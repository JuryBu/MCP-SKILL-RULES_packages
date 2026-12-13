mod capture;
mod delivery;
mod render;

pub use capture::{is_active_media_dir, Capture};
pub use delivery::{Media, attach, extend_catalog};

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

const MAX_CAPTURE: u64 = 1024 * 1024;
const MAX_SOURCE: u64 = 512 * 1024 * 1024;
const MAX_BLOCKS: usize = 12;

pub fn requested(code: Option<&str>, command: Option<&str>) -> bool {
    let head = code.or(command).unwrap_or_default().trim_start_matches('\u{feff}')
        .lines().next().unwrap_or_default().trim();
    matches!(head, "# sandbox:media" | "// sandbox:media" | "rem sandbox:media")
}

pub(super) fn is_forbidden_windows_path(input: &str) -> bool {
    if !cfg!(windows) {
        return false;
    }
    if let Some(rest) = input.strip_prefix(r"\\?\") {
        // 仅放行标准本地盘符扩展长路径 \\?\C:\...（禁止 \\?\UNC\、\\?\Volume{...}、\\?\GLOBALROOT 等）
        let bytes = rest.as_bytes();
        let valid_drive = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
            && !rest.contains('/');
        return !valid_drive;
    }
    input.starts_with(['\\', '/'])
}

fn source_path(root: &Path, input: &str) -> Result<PathBuf, String> {
    let path = Path::new(input);
    if input.is_empty()
        || is_forbidden_windows_path(input)
        || input.contains("://")
        || input.chars().any(char::is_control)
        || path.components().any(|component| matches!(component, Component::Normal(name) if name.to_string_lossy().contains(':')))
    {
        return Err("请指定工作目录内的本地普通媒体文件，不支持网址、网络共享或设备。".into());
    }
    let root = root.canonicalize().map_err(|_| "无法访问工作目录")?;
    let full = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map_err(|_| "当前目录不可用")?.join(path)
    };
    let normalized = full.canonicalize().map_err(|_| "找不到媒体文件或没有读取权限")?;
    if !normalized.starts_with(&root) {
        return Err("媒体文件必须在本次 cwd 内，请把 cwd 设为素材所在目录。".into());
    }
    let info = normalized.metadata().map_err(|_| "无法取得媒体文件信息")?;
    if !info.is_file() || info.len() == 0 || info.len() > MAX_SOURCE {
        return Err("需要非空普通文件，单个源文件上限为 512 MiB。".into());
    }
    Ok(normalized)
}

fn seconds(input: &str) -> Result<f64, String> {
    input.parse::<f64>().ok().filter(|time| (0.0..=86400.0).contains(time))
        .ok_or_else(|| "时间必须为 0～86400 之间的有限秒数。".into())
}

fn emit(args: &[String]) -> Result<(), String> {
    if !(2..=5).contains(&args.len()) || !matches!(args[0].as_str(), "image" | "audio" | "video") {
        return Err("用法：--emit-media image|audio|video 文件 [起点秒 [终点秒 [帧数]]]".into());
    }
    let root = std::env::var_os("SANDBOX_MEDIA_ROOT").ok_or("请先启用 media:true")?;
    let output = std::env::var_os("SANDBOX_MEDIA_OUTPUT").ok_or("媒体输出未启用")?;
    let start = args.get(2).map(|arg| seconds(arg)).transpose()?.unwrap_or(0.0);
    let end = args.get(3).filter(|arg| !arg.is_empty()).map(|arg| seconds(arg)).transpose()?;
    if end.is_some_and(|time| time <= start) {
        return Err("终点必须晚于起点。".into());
    }
    let frames = args.get(4).map(|arg| arg.parse::<usize>().ok().filter(|count| *count <= 4)
        .ok_or("视频帧数必须为 0～4 的整数。")).transpose()?.unwrap_or(3);
    let path = source_path(Path::new(&root), &args[1])?;
    let mut items = render::render(&args[0], &path, start, end, frames)?;
    if items.is_empty() || items.len() > 5 {
        return Err("没有取得有效的媒体片段，请核对文件及起止时间。".into());
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy().chars().take(120).collect::<String>();
    for item in &mut items {
        item["source"] = serde_json::Value::String(name.clone());
        item["origin"] = serde_json::json!(&path);
    }
    let mut bytes = serde_json::to_vec(&items).map_err(|_| "媒体编码失败")?;
    bytes.push(b'\n');
    let mut file = OpenOptions::new().read(true).append(true).open(output).map_err(|_| "无法打开本次媒体输出")?;
    file.lock().map_err(|_| "无法锁定本次媒体输出")?;
    let size = file.metadata().map_err(|_| "无法读取本次媒体长度")?.len();
    if size.saturating_add(bytes.len() as u64) > MAX_CAPTURE - 128 {
        return Err("单次媒体合计超过 1 MiB，请缩短时间、减少帧数或分次读取。".into());
    }
    file.write_all(&bytes).map_err(|_| "无法完整写入媒体片段".into())
}

pub fn run(args: &[String]) -> i32 {
    match emit(args) {
        Ok(()) => 0,
        Err(message) => {
            if let Some(output) = std::env::var_os("SANDBOX_MEDIA_OUTPUT") {
                if let Ok(mut file) = OpenOptions::new().read(true).append(true).open(output) {
                    if file.lock().is_ok() && file.metadata().is_ok_and(|info| info.len() + 2 <= MAX_CAPTURE) {
                        let _ = file.write_all(b"!\n");
                    }
                }
            }
            eprintln!("Sandbox media: {message}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opt_in_is_explicit() {
        assert!(!requested(Some("print('# sandbox:media')"), None));
        assert!(!requested(Some("# something\n# sandbox:media"), None));
        assert!(requested(Some("\u{feff}# sandbox:media\r\nimport sandbox"), None));
        assert!(requested(Some("// sandbox:media\nsandbox.emitImage('a.png')"), None));
        assert!(requested(None, Some("rem sandbox:media\r\necho hello")));
    }

    #[test]
    fn reject_invalid_ranges_and_foreign_files() {
        for input in ["NaN", "inf", "-1", "86401"] {
            assert!(seconds(input).is_err());
        }
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(source_path(root, "https://example.invalid/a.wav").is_err());
        assert!(source_path(root, r"\\server\example\test.wav").is_err());
        assert!(source_path(root, "Cargo.toml:stream").is_err());
        assert!(source_path(root, &root.join("..").join("README.md").to_string_lossy()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn allows_local_extended_drive_path_and_blocks_unc_or_device() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let canonical_cargo = root.join("Cargo.toml").canonicalize().unwrap();
        let extended = canonical_cargo.to_string_lossy().into_owned();
        assert!(extended.starts_with(r"\\?\"));
        assert!(!is_forbidden_windows_path(&extended));
        assert_eq!(source_path(root, &extended).unwrap(), canonical_cargo);

        for forbidden in [
            r"\\server\share\a.wav",
            r"\\?\UNC\server\share\a.wav",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\a.wav",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.wav",
            r"\\.\pipe\test",
            r"\\?\C:relative.wav",
            r"\\?\C:/mixed.wav",
            r"\root-relative.wav",
        ] {
            assert!(is_forbidden_windows_path(forbidden), "should reject {forbidden}");
            assert!(source_path(root, forbidden).is_err(), "source_path should reject {forbidden}");
        }
        let ads_extended = format!("{extended}:hidden");
        assert!(source_path(root, &ads_extended).is_err());
    }
}
