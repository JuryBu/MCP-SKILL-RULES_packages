//! Identity normalization, caller verification, NFKC alias keys, permission matrix,
//! and malformed UUID typo guard (`dev-v14` parity).

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::serve::config::{PrincipalConfig, ScopeConfig, ServiceConfig, TargetCapabilities, TargetConfig};
use crate::serve::engine::errors::EngineError;
use crate::serve::store::{identity_key, StoreIdentity};

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Safely truncate a UTF-8 string to at most `max_bytes` without ever slicing mid-codepoint.
pub fn safe_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Reject sensitive credential/private file paths from being uploaded, relayed, or watched.
pub fn is_sensitive_path(path: &Path) -> bool {
    let mut comps_lower: Vec<String> = Vec::new();
    for comp in path.components() {
        let seg = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        if matches!(seg.as_str(), ".ssh" | ".gnupg" | ".aws" | ".kube" | "ntds") {
            return true;
        }
        comps_lower.push(seg);
    }
    // Reject browser credential profiles, private gemini secrets, and Windows SAM/config hives.
    for w in comps_lower.windows(2) {
        if (w[0] == ".gemini" && w[1] == "private")
            || (w[0] == "system32" && w[1] == "config")
        {
            return true;
        }
    }
    for w in comps_lower.windows(3) {
        if (w[0] == "google" && w[1] == "chrome" && w[2] == "user data")
            || (w[0] == "microsoft" && w[1] == "edge" && w[2] == "user data")
        {
            return true;
        }
    }
    let Some(base) = path.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()) else {
        return true;
    };
    let db_stem = ["-wal", "-shm", "-journal"]
        .iter()
        .find_map(|suffix| base.strip_suffix(suffix))
        .unwrap_or(base.as_str());
    if base == ".env"
        || base.starts_with(".env.")
        || matches!(
            base.as_str(),
            "mcp_config.json"
                | "config.toml"
                | "active-service.config.json"
                | "cloud-relay.json"
                | "facade-registry.json"
                | "auth.json"
                | "auth.toml"
                | "credentials"
                | "credentials.json"
                | "credentials.toml"
                | "token.json"
                | "tokens.json"
                | "cookie.json"
                | "cookies.json"
                | "cookies.sqlite"
                | "cookies.db"
                | ".netrc"
                | ".npmrc"
                | ".git-credentials"
                | "id_rsa"
                | "id_rsa.pub"
                | "id_ed25519"
                | "id_ed25519.pub"
                | "id_ecdsa"
                | "id_ecdsa.pub"
        )
        || base.starts_with("normal-board-deployment")
        || base.ends_with(".private.json")
        || base.ends_with(".connection.json")
        || base.ends_with(".registry.json")
        || base.ends_with(".local.md")
        || base.ends_with(".kdbx")
        || base.ends_with(".pem")
        || base.ends_with(".key")
        || base.ends_with(".p12")
        || base.ends_with(".pfx")
        || base.ends_with(".jks")
        || db_stem.ends_with(".sqlite")
        || db_stem.ends_with(".sqlite3")
        || db_stem.ends_with(".db")
        || db_stem.ends_with(".vscdb")
    {
        return true;
    }
    false
}

/// Expand leading `~/`, `~\`, `%TEMP%`, `%TMP%`, and `%USERPROFILE%` shortcuts for local paths.
pub fn expand_local_path_shortcuts(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with(r"~\") {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let home_str = home.to_string_lossy();
            let home_clean = home_str.trim_end_matches(['/', '\\']);
            if trimmed == "~" {
                return home_clean.to_string();
            }
            return format!("{home_clean}{}", &trimmed[1..]);
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    for (prefix, env_key) in [
        ("%temp%", "TEMP"),
        ("%tmp%", "TMP"),
        ("%userprofile%", "USERPROFILE"),
    ] {
        if lower.starts_with(prefix) {
            let rest = &trimmed[prefix.len()..];
            if rest.is_empty() || rest.starts_with(['/', '\\']) {
                if let Some(val) = std::env::var_os(env_key) {
                    let v = val.to_string_lossy();
                    let v_clean = v.trim_end_matches(['/', '\\']);
                    return format!("{v_clean}{rest}");
                }
            }
        }
    }
    trimmed.to_string()
}

/// Detect Windows mapped network drives (`DRIVE_REMOTE == 4`) so attachments/watchers cannot touch SMB shares.
pub fn is_remote_or_network_drive(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::path::{Component, Prefix};
        #[link(name = "kernel32")]
        extern "system" {
            fn GetDriveTypeW(lp_root_path_name: *const u16) -> u32;
        }
        const DRIVE_REMOTE: u32 = 4;
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            match prefix.kind() {
                Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                    let root = format!("{}:\\", (letter as char).to_ascii_uppercase());
                    let wide: Vec<u16> = OsStr::new(&root).encode_wide().chain(std::iter::once(0)).collect();
                    let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
                    return kind == DRIVE_REMOTE;
                }
                Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _) | Prefix::DeviceNS(_) => return true,
                _ => {}
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

pub fn is_reparse_or_symlink_meta(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        (meta.file_attributes() & 0x0400) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Reject hard-link aliases (nlink > 1) on an already-opened file handle so unprivileged hard links
/// cannot bypass sensitive-path or private-storage protections.
pub fn require_single_hard_link(file: &File) -> Result<(), EngineError> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        #[derive(Default)]
        struct ByHandleFileInformation {
            file_attributes: u32,
            creation_time: [u32; 2],
            last_access_time: [u32; 2],
            last_write_time: [u32; 2],
            volume_serial_number: u32,
            file_size_high: u32,
            file_size_low: u32,
            number_of_links: u32,
            file_index_high: u32,
            file_index_low: u32,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFileInformationByHandle(
                h_file: *mut std::ffi::c_void,
                lp_file_information: *mut ByHandleFileInformation,
            ) -> i32;
        }
        let mut info = ByHandleFileInformation::default();
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
        if ok == 0 {
            return Err(EngineError::invalid_input("无法验证目标文件句柄硬链接状态"));
        }
        if info.number_of_links != 1 {
            return Err(
                EngineError::forbidden("不允许读取多硬链接别名文件")
                    .with_reason_code("symlink_not_allowed"),
            );
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file
            .metadata()
            .map_err(|_| EngineError::invalid_input("无法读取目标文件句柄元数据"))?;
        if meta.nlink() != 1 {
            return Err(
                EngineError::forbidden("不允许读取多硬链接别名文件")
                    .with_reason_code("symlink_not_allowed"),
            );
        }
        Ok(())
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = file;
        Ok(())
    }
}

/// Resolve the OS-canonical long path from an already-opened file handle.
/// On Windows this eliminates both 8.3 short-name aliases and open-window parent junction TOCTOU.
pub fn final_path_from_handle(file: &File) -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFinalPathNameByHandleW(
                h_file: *mut std::ffi::c_void,
                lpsz_file_path: *mut u16,
                cch_file_path: u32,
                dw_flags: u32,
            ) -> u32;
        }
        let handle = file.as_raw_handle();
        let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
        if needed == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut buf = vec![0u16; needed as usize + 1];
        let written = unsafe {
            GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0)
        };
        if written == 0 || (written as usize) >= buf.len() {
            return Err(std::io::Error::last_os_error());
        }
        Ok(PathBuf::from(OsString::from_wide(&buf[..written as usize])))
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "final_path_from_handle not supported on this platform",
        ))
    }
}

fn verify_ancestors_no_reparse(path: &Path) -> Result<(), EngineError> {
    let mut prefix = PathBuf::new();
    for comp in path.components() {
        prefix.push(comp.as_os_str());
        if matches!(comp, std::path::Component::Prefix(_) | std::path::Component::RootDir) {
            continue;
        }
        let meta = fs::symlink_metadata(&prefix)
            .map_err(|_| EngineError::invalid_input("目标文件或父目录不存在或无法读取"))?;
        if is_reparse_or_symlink_meta(&meta) {
            return Err(
                EngineError::forbidden("路径包含符号链接或重解析点目录，已拒绝读取")
                    .with_reason_code("symlink_not_allowed"),
            );
        }
    }
    Ok(())
}

/// An opened, verified local regular file handle held open to prevent TOCTOU swaps between validation and read.
pub struct ValidatedRegularFile {
    pub file: File,
    pub canonical_path: PathBuf,
    pub file_name: String,
    pub bytes: u64,
}

/// Unified regular-file validator shared by attachments, board uploads, and cross-machine relays.
/// - Empty `allowed_roots` skips ONLY the optional directory allowlist; it NEVER skips
///   UNC/device/mapped-network-drive rejection, symlink rejection, `is_sensitive_path`,
///   `blocked_roots` isolation, or regular-file/size verification on the same opened handle.
pub fn open_validated_regular_file(
    raw: &str,
    allowed_roots: &[PathBuf],
    blocked_roots: &[PathBuf],
    max_bytes: u64,
    allow_empty: bool,
) -> Result<ValidatedRegularFile, EngineError> {
    if raw.trim().is_empty()
        || raw.len() > 1024
        || raw.trim() != raw
        || has_control_chars(raw)
    {
        return Err(EngineError::invalid_input("文件路径格式无效（不可为空、含首尾空白或控制字符）"));
    }
    let expanded = expand_local_path_shortcuts(raw);
    if expanded.starts_with(r"\\")
        || expanded.starts_with("//")
        || expanded.starts_with(r"\/")
        || expanded.starts_with(r"/\")
    {
        return Err(
            EngineError::forbidden("不允许使用网络共享或设备路径")
                .with_reason_code("unc_or_device_path_blocked"),
        );
    }
    let candidate = Path::new(&expanded);
    if !candidate.is_absolute() {
        return Err(EngineError::invalid_input("文件路径必须是本地绝对路径（支持 ~/ 或 %TEMP% 前缀）"));
    }
    if is_remote_or_network_drive(candidate) {
        return Err(
            EngineError::forbidden("不允许使用网络映射盘或共享路径")
                .with_reason_code("unc_or_device_path_blocked"),
        );
    }
    verify_ancestors_no_reparse(candidate)?;
    let link_meta = fs::symlink_metadata(candidate)
        .map_err(|_| EngineError::invalid_input("目标文件不存在或无法读取"))?;
    if is_reparse_or_symlink_meta(&link_meta) {
        return Err(
            EngineError::forbidden("不允许读取符号链接或重解析点文件")
                .with_reason_code("symlink_not_allowed"),
        );
    }
    if !link_meta.file_type().is_file() {
        return Err(EngineError::invalid_input("目标路径必须是常规文件（不能是目录或设备）"));
    }
    let canon = fs::canonicalize(candidate)
        .map_err(|_| EngineError::invalid_input("目标文件不存在或无法解析真实路径"))?;
    let check_resolved_path = |resolved: &Path| -> Result<(), EngineError> {
        let lower = resolved.to_string_lossy().to_ascii_lowercase();
        if lower.starts_with(r"\\?\unc\") || is_remote_or_network_drive(resolved) {
            return Err(
                EngineError::forbidden("不允许使用网络共享路径")
                    .with_reason_code("unc_or_device_path_blocked"),
            );
        }
        for blocked in blocked_roots {
            let lex_hit = candidate.starts_with(blocked) || resolved.starts_with(blocked);
            let canon_hit = fs::canonicalize(blocked)
                .ok()
                .is_some_and(|b| resolved.starts_with(&b));
            if lex_hit || canon_hit {
                return Err(
                    EngineError::forbidden("不允许直接读取内部私有存储目录内的文件")
                        .with_reason_code("private_storage_blocked"),
                );
            }
        }
        if !allowed_roots.is_empty() {
            let within = allowed_roots.iter().any(|r| {
                fs::canonicalize(r)
                    .ok()
                    .is_some_and(|cr| resolved.starts_with(&cr) && resolved != cr)
            });
            if !within {
                return Err(
                    EngineError::forbidden("文件路径不在当前显式收窄的允许目录范围内")
                        .with_reason_code("path_not_in_allowed_roots"),
                );
            }
        }
        if is_sensitive_path(resolved) {
            return Err(
                EngineError::forbidden("文件命中敏感凭据、密钥或数据库保护规则，已禁止外发或监听")
                    .with_reason_code("sensitive_path_blocked"),
            );
        }
        Ok(())
    };
    check_resolved_path(&canon)?;
    // Open the file handle immediately (without following a newly swapped reparse point on Windows)
    // and verify single-hard-link + OS final path + metadata on the SAME opened handle to eliminate TOCTOU.
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_SHARE_READ: u32 = 1;
        opts.share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts
        .open(&canon)
        .map_err(|_| EngineError::invalid_input("无法打开目标文件进行读取"))?;
    let meta = file
        .metadata()
        .map_err(|_| EngineError::invalid_input("无法读取目标文件句柄元数据"))?;
    if is_reparse_or_symlink_meta(&meta) || !meta.is_file() {
        return Err(
            EngineError::forbidden("打开后的目标不是常规非符号链接文件")
                .with_reason_code("symlink_not_allowed"),
        );
    }
    require_single_hard_link(&file)?;
    let verified_path = match final_path_from_handle(&file) {
        Ok(fp) => {
            check_resolved_path(&fp)?;
            fp
        }
        Err(_) => {
            #[cfg(windows)]
            return Err(EngineError::invalid_input("无法从文件句柄核实最终路径"));
            #[cfg(not(windows))]
            canon
        }
    };
    let bytes = meta.len();
    if (!allow_empty && bytes == 0) || bytes > max_bytes {
        return Err(EngineError::invalid_input(format!(
            "文件大小不合规（当前 {bytes} B，上限 {max_bytes} B）"
        )));
    }
    let file_name = verified_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty() && n.len() <= 255)
        .ok_or_else(|| EngineError::invalid_input("文件名无效"))?;
    Ok(ValidatedRegularFile {
        file,
        canonical_path: verified_path,
        file_name,
        bytes,
    })
}

/// Open and validate a local attachment path (empty `allowed_roots` allows any non-sensitive local file).
pub fn open_allowed_attachment_file(
    raw: &str,
    allowed_roots: &[String],
    blocked_roots: &[PathBuf],
    max_bytes: u64,
) -> Result<ValidatedRegularFile, EngineError> {
    let root_paths: Vec<PathBuf> = allowed_roots
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .collect();
    open_validated_regular_file(raw, &root_paths, blocked_roots, max_bytes, false)
}

/// Validate a local attachment path (canonicalized, non-UNC, regular non-empty file,
/// non-sensitive, bounded size; empty `allowed_roots` allows any non-sensitive local file).
pub fn validate_allowed_attachment_path(
    raw: &str,
    allowed_roots: &[String],
    max_bytes: u64,
) -> Result<(PathBuf, String, u64), EngineError> {
    let opened = open_allowed_attachment_file(raw, allowed_roots, &[], max_bytes)?;
    Ok((opened.canonical_path, opened.file_name, opened.bytes))
}

pub fn default_surface_for_host(host: &str) -> &'static str {
    match host {
        "antigravity" | "codex" | "windsurf" => "desktop",
        "catlink" => "bridge",
        _ => "desktop",
    }
}

pub fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| {
        let u = c as u32;
        u <= 0x1F || u == 0x7F
    })
}

/// Normalize display text with NFKC (native Windows `NormalizeString` + pure-Rust fallback) and Unicode lowercase.
pub fn nfkc_lower(raw: &str) -> String {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        if let Some(norm) = win32_nfkc(trimmed) {
            return norm.to_lowercase();
        }
    }
    // Cross-platform fallback: fold fullwidth ASCII + ideographic space + lowercase
    trimmed
        .chars()
        .map(|c| match c as u32 {
            0x3000 => ' ',
            0xFF01..=0xFF5E => char::from_u32((c as u32) - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .collect::<String>()
        .to_lowercase()
}

#[cfg(windows)]
fn win32_nfkc(input: &str) -> Option<String> {
    if input.is_empty() {
        return Some(String::new());
    }
    #[link(name = "Normaliz")]
    extern "system" {
        fn NormalizeString(
            norm_form: i32,
            lp_src_string: *const u16,
            cw_src_length: i32,
            lp_dst_string: *mut u16,
            cw_dst_length: i32,
        ) -> i32;
    }
    const NORMALIZATION_KC: i32 = 5;
    let wide: Vec<u16> = input.encode_utf16().collect();
    let src_len = i32::try_from(wide.len()).ok()?;
    let est = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            wide.as_ptr(),
            src_len,
            std::ptr::null_mut(),
            0,
        )
    };
    if est <= 0 {
        return None;
    }
    let mut buf = vec![0u16; (est as usize).saturating_add(8)];
    let written = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            wide.as_ptr(),
            src_len,
            buf.as_mut_ptr(),
            i32::try_from(buf.len()).ok()?,
        )
    };
    if written <= 0 {
        return None;
    }
    buf.truncate(written as usize);
    String::from_utf16(&buf).ok()
}

/// `dev-v14` malformed UUID typo guard for `antigravity` / `codex` conversation IDs.
/// Rejects obvious 35/37-char or non-hex UUID typos while preserving non-UUID synthetic test IDs.
pub fn validate_conversation_id_for_host(host: &str, conversation_id: &str) -> Result<(), EngineError> {
    let trimmed = conversation_id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed != conversation_id || has_control_chars(trimmed) {
        return Err(EngineError::invalid_input("conversation_id 格式无效"));
    }
    if matches!(host, "antigravity" | "codex") {
        static VALID_UUID: OnceLock<Regex> = OnceLock::new();
        static UUID_LIKE_5PART: OnceLock<Regex> = OnceLock::new();
        let valid_re = VALID_UUID.get_or_init(|| {
            Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$").unwrap()
        });
        let looks_like_uuid = UUID_LIKE_5PART.get_or_init(|| {
            Regex::new(r"^[0-9a-zA-Z]{6,10}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{3,6}-[0-9a-zA-Z]{10,14}$").unwrap()
        });
        if looks_like_uuid.is_match(trimmed) && !valid_re.is_match(trimmed) {
            return Err(EngineError::invalid_input(format!(
                "目标 {host} 对话 ID「{trimmed}」疑似 UUID 拼写错误（标准应为 36 位 8-4-4-4-12 十六进制），请核对原对话 ID"
            )));
        }
    }
    Ok(())
}

pub fn parse_identity(val: &Value, default_machine_id: &str) -> Result<StoreIdentity, EngineError> {
    let obj = val
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("身份对象格式无效"))?;
    let host = obj
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !has_control_chars(s))
        .ok_or_else(|| EngineError::invalid_input("缺少有效的 host"))?
        .to_string();
    let conversation_id = obj
        .get("conversation_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !has_control_chars(s))
        .ok_or_else(|| EngineError::invalid_input("缺少有效的 conversation_id"))?
        .to_string();
    let machine_id = obj
        .get("machine_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !has_control_chars(s))
        .unwrap_or(default_machine_id)
        .to_string();
    let surface = obj
        .get("surface")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !has_control_chars(s))
        .unwrap_or_else(|| default_surface_for_host(&host))
        .to_string();
    Ok(StoreIdentity {
        machine_id,
        host,
        surface,
        conversation_id,
    })
}

/// Authenticate & normalize caller identity against the principal's configured scope or bound identity.
/// Strictly honors the owner's "no over-verification on local shared host facades" rule:
/// when `principal.caller_scope` matches, any concrete caller within `(machine_id, host, surface)` is trusted directly.
pub fn resolve_caller_identity(
    principal: &PrincipalConfig,
    caller_val: Option<&Value>,
    local_machine_id: &str,
) -> Result<StoreIdentity, EngineError> {
    let raw = caller_val.ok_or_else(|| EngineError::invalid_input("缺少必填的 caller 身份"))?;
    let caller = parse_identity(raw, local_machine_id)?;
    if caller.conversation_id == "*" || caller.machine_id == "*" || caller.host == "*" {
        return Err(EngineError::invalid_input("caller 必须是具体的对话身份，不能使用通配符"));
    }

    if let Some(ref scope) = principal.caller_scope {
        if caller.machine_id != scope.machine_id
            || caller.host != scope.host
            || caller.surface != scope.surface
        {
            return Err(EngineError::new(
                "caller_mismatch",
                "来源对话超出当前连接授权的宿主范围",
            ));
        }
        return Ok(caller);
    }

    // Bound principal: must match exact configured identity (unless wildcard conversation_id)
    if caller.machine_id != principal.identity.machine_id
        || caller.host != principal.identity.host
        || caller.surface != principal.identity.surface
        || (principal.identity.conversation_id != "*"
            && caller.conversation_id != principal.identity.conversation_id)
    {
        return Err(EngineError::new(
            "caller_mismatch",
            "来源对话与当前连接授权不一致",
        ));
    }
    Ok(caller)
}

pub fn scope_matches(scope: &ScopeConfig, target: &StoreIdentity) -> bool {
    (scope.machine_id == "*" || scope.machine_id == target.machine_id)
        && (scope.host == "*" || scope.host == target.host)
        && (scope.surface == "*" || scope.surface == target.surface)
}

pub fn is_local_shared_host_principal(principal: &PrincipalConfig, local_machine_id: &str) -> bool {
    principal.caller_scope.as_ref().is_some_and(|scope| {
        scope.machine_id == local_machine_id
            && matches!(scope.host.as_str(), "antigravity" | "codex" | "windsurf")
    })
}

pub fn principal_allows_target(
    principal: &PrincipalConfig,
    binding_id: Option<&str>,
    target: &StoreIdentity,
) -> bool {
    if let Some(bid) = binding_id {
        if principal.allowed_targets.iter().any(|allowed| allowed == bid) {
            return true;
        }
    }
    if let Ok(tkey) = identity_key(target) {
        if principal.allowed_targets.iter().any(|allowed| allowed == &tkey) {
            return true;
        }
    }
    principal
        .allowed_target_scopes
        .iter()
        .any(|scope| scope_matches(scope, target))
}

pub fn principal_allows_origin_kind(principal: &PrincipalConfig, kind: &str) -> bool {
    if principal.origin_kinds.is_empty() {
        return kind == "agent_message";
    }
    principal.origin_kinds.iter().any(|k| k == kind)
}

/// Resolved delivery target with binding metadata and adapter assignment.
#[derive(Debug, Clone)]
pub struct ResolvedTarget {
    pub identity: StoreIdentity,
    pub target_key: String,
    pub binding_id: String,
    pub binding_generation: i64,
    pub adapter_id: String,
    pub capabilities: TargetCapabilities,
    pub evidence: String,
    pub is_remote: bool,
}

impl ResolvedTarget {
    pub fn to_snapshot_json(&self) -> Value {
        json!({
            "machine_id": self.identity.machine_id,
            "host": self.identity.host,
            "surface": self.identity.surface,
            "conversation_id": self.identity.conversation_id,
            "binding_id": self.binding_id,
            "binding_generation": self.binding_generation,
            "adapter_id": self.adapter_id,
            "capabilities": {
                "next_model_boundary": self.capabilities.next_model_boundary,
                "when_idle": self.capabilities.when_idle,
            },
            "evidence": self.evidence,
        })
    }

    pub fn to_target_json(&self) -> Value {
        json!({
            "machine_id": self.identity.machine_id,
            "host": self.identity.host,
            "surface": self.identity.surface,
            "conversation_id": self.identity.conversation_id,
            "binding_id": self.binding_id,
            "binding_generation": self.binding_generation,
        })
    }
}

pub fn find_static_target_by_binding<'a>(
    cfg: &'a ServiceConfig,
    binding_id: &str,
) -> Option<&'a TargetConfig> {
    cfg.targets.iter().find(|t| t.binding_id == binding_id)
}

pub fn find_static_target_by_identity<'a>(
    cfg: &'a ServiceConfig,
    id: &StoreIdentity,
) -> Option<&'a TargetConfig> {
    cfg.targets.iter().find(|t| {
        t.machine_id == id.machine_id
            && t.host == id.host
            && t.surface == id.surface
            && t.conversation_id == id.conversation_id
    })
}

pub fn dynamic_binding_id(id: &StoreIdentity) -> String {
    let key = identity_key(id).unwrap_or_default();
    format!("dyn-{}", &sha256_hex(key.as_bytes())[..16])
}

pub fn collect_allowed_host_scopes<'a>(principal: &'a PrincipalConfig) -> HashSet<(&'a str, &'a str, &'a str)> {
    principal
        .allowed_host_lists
        .iter()
        .map(|s| (s.machine_id.as_str(), s.host.as_str(), s.surface.as_str()))
        .collect()
}

pub fn principal_allows_host_list(
    principal: &PrincipalConfig,
    machine_id: &str,
    host: &str,
    surface: &str,
) -> bool {
    principal.allowed_host_lists.iter().any(|s| {
        (s.machine_id == "*" || s.machine_id == machine_id)
            && (s.host == "*" || s.host == host)
            && (s.surface == "*" || s.surface == surface)
    })
}

pub fn principal_allows_host_snapshot(
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    target: &StoreIdentity,
) -> bool {
    principal.allowed_host_snapshots.iter().any(|s| {
        let target_ok = (s.machine_id == "*" || s.machine_id == target.machine_id)
            && (s.host == "*" || s.host == target.host)
            && (s.surface == "*" || s.surface == target.surface)
            && match s.conversation_id.as_deref() {
                None | Some("*") => true,
                Some(cid) => cid == target.conversation_id,
            };
        let caller_ok = match s.caller {
            None => true,
            Some(ref c) => {
                (c.machine_id == "*" || c.machine_id == caller.machine_id)
                    && (c.host == "*" || c.host == caller.host)
                    && (c.surface == "*" || c.surface == caller.surface)
                    && (c.conversation_id == "*" || c.conversation_id == caller.conversation_id)
            }
        };
        target_ok && caller_ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guards_malformed_uuids_and_normalizes_nfkc() {
        assert!(validate_conversation_id_for_host(
            "antigravity",
            "11111111-2222-3333-4444-555555555555"
        )
        .is_ok());
        // 37-char typo UUID must be rejected
        assert!(validate_conversation_id_for_host(
            "antigravity",
            "11111111-2222-3333-4444-5555555555550"
        )
        .is_err());
        // Non-hex typo UUID must be rejected
        assert!(validate_conversation_id_for_host(
            "codex",
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeezz"
        )
        .is_err());
        // Short synthetic test IDs remain valid
        assert!(validate_conversation_id_for_host("antigravity", "conv-1").is_ok());

        assert_eq!(nfkc_lower("  ＡＢＣ　测试 "), "abc 测试");
        // UTF-8 safe prefix must never panic on multibyte Chinese strings
        let cn = "a中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中中";
        assert!(safe_utf8_prefix(cn, 96).len() <= 96);
    }
}
