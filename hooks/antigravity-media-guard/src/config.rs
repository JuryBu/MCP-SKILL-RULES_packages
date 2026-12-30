use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub enabled: bool,
    /// Future-compat kill switch: if installed Antigravity version >= this semver, disable entire hook.
    pub disable_from_antigravity_version: Option<String>,
    pub cache_dir: Option<String>,
    pub cache_ttl_days: u64,
    /// Maximum per-subprocess timeout in seconds.
    pub subprocess_timeout_secs: u64,
    /// Total wall-clock budget for a single hook invocation (kept below hooks.json 20s timeout).
    pub total_budget_secs: u64,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_path: Option<String>,
    pub audio: AudioConfig,
    pub image: ImageConfig,
    pub video: VideoConfig,
}

#[derive(Debug, Clone)]
pub struct ConfigLoadReport {
    pub config: Config,
    pub warning: Option<String>,
    pub disabled_by_env: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioConfig {
    pub enabled: bool,
    /// Future-compat per-modality kill switch when Google ships native local audio slicing.
    pub disable_from_antigravity_version: Option<String>,
    /// Minimum original file size to slice when AudioOptions is explicitly passed (default 1.5 MiB).
    pub min_slice_file_bytes: u64,
    /// Minimum original file size to optimize when AudioOptions is omitted (default 2 MiB).
    pub min_full_file_bytes: u64,
    /// Target bitrate for re-encoding huge lossless WAV/FLAC sources (transparent stereo quality).
    pub lossless_target_bitrate: String,
    /// Minimum output/input ratio required to adopt rewritten file (e.g. 0.80 = at least 20% smaller).
    pub min_savings_ratio: f64,
    /// When stream-copied lossy slice still exceeds this size AND effective bitrate >= lossy_reencode_min_bitrate_bps,
    /// transparently transcode to lossless_target_bitrate (prevents 320kbps 2-3min slices eating 5+ MiB each).
    pub lossy_copy_reencode_min_bytes: u64,
    /// Minimum effective bitrate (bps) before a huge stream-copied lossy slice is eligible for transparent re-encoding.
    pub lossy_reencode_min_bitrate_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ImageConfig {
    pub enabled: bool,
    pub disable_from_antigravity_version: Option<String>,
    /// Only slim images larger than this threshold (default 400 KiB).
    pub min_file_bytes: u64,
    /// Try mathematically lossless WebP first for PNG/BMP/TIFF.
    pub try_lossless_first: bool,
    /// Accept lossless WebP immediately if <= this size and meets savings ratio (default 600 KiB).
    pub lossless_accept_max_bytes: u64,
    /// High-fidelity WebP quality when lossless is still too large or source is JPEG (default 90).
    pub lossy_quality: u8,
    pub min_savings_ratio: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct VideoConfig {
    pub enabled: bool,
    pub disable_from_antigravity_version: Option<String>,
    /// Minimum original file size to slice when VideoOptions is explicitly passed (default 1.5 MiB).
    pub min_slice_file_bytes: u64,
    /// Minimum original file size to slice when VideoOptions is omitted (default 8 MiB).
    pub min_file_bytes: u64,
    /// Only slice if requested window < total_duration * max_window_ratio (default 0.80).
    pub max_window_ratio: f64,
    /// High-fidelity H.264 CRF for frame-accurate slicing (18 = visually lossless).
    pub crf: u8,
    pub preset: String,
    pub audio_bitrate: String,
    pub min_savings_ratio: f64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            disable_from_antigravity_version: None,
            cache_dir: None,
            cache_ttl_days: 7,
            subprocess_timeout_secs: 10,
            total_budget_secs: 14,
            ffmpeg_path: None,
            ffprobe_path: None,
            audio: AudioConfig::default(),
            image: ImageConfig::default(),
            video: VideoConfig::default(),
        }
    }
}

impl Default for AudioConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            disable_from_antigravity_version: None,
            min_slice_file_bytes: 1_572_864, // 1.5 MiB
            min_full_file_bytes: 2_097_152,  // 2.0 MiB
            lossless_target_bitrate: "192k".to_string(),
            min_savings_ratio: 0.80,
            lossy_copy_reencode_min_bytes: 2_621_440, // 2.5 MiB
            lossy_reencode_min_bitrate_bps: 224_000,  // 224 kbps
        }
    }
}

impl Default for ImageConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            disable_from_antigravity_version: None,
            min_file_bytes: 409_600, // 400 KiB
            try_lossless_first: true,
            lossless_accept_max_bytes: 614_400, // 600 KiB
            lossy_quality: 90,
            min_savings_ratio: 0.80,
        }
    }
}

impl Default for VideoConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            disable_from_antigravity_version: None,
            min_slice_file_bytes: 1_572_864, // 1.5 MiB
            min_file_bytes: 8_388_608,       // 8 MiB
            max_window_ratio: 0.80,
            crf: 18,
            preset: "veryfast".to_string(),
            audio_bitrate: "192k".to_string(),
            min_savings_ratio: 0.80,
        }
    }
}

impl Config {
    pub fn load() -> Self {
        Self::load_with_report().config
    }

    pub fn load_with_report() -> ConfigLoadReport {
        if env_truthy("AGY_MEDIA_GUARD_DISABLE") {
            return ConfigLoadReport {
                config: Self {
                    enabled: false,
                    ..Self::default()
                },
                warning: None,
                disabled_by_env: true,
            };
        }

        if let Some(p) = Self::default_config_path() {
            if p.exists() {
                match fs::read_to_string(&p) {
                    Ok(raw) => {
                        let cleaned = raw.trim_start_matches('\u{feff}');
                        match serde_json::from_str::<Config>(cleaned) {
                            Ok(cfg) => {
                                return ConfigLoadReport {
                                    config: cfg,
                                    warning: None,
                                    disabled_by_env: false,
                                };
                            }
                            Err(e) => {
                                return ConfigLoadReport {
                                    config: Self::default(),
                                    warning: Some(format!(
                                        "Failed to parse {}: {e} (using defaults)",
                                        p.display()
                                    )),
                                    disabled_by_env: false,
                                };
                            }
                        }
                    }
                    Err(e) => {
                        return ConfigLoadReport {
                            config: Self::default(),
                            warning: Some(format!(
                                "Failed to read {}: {e} (using defaults)",
                                p.display()
                            )),
                            disabled_by_env: false,
                        };
                    }
                }
            }
        }

        ConfigLoadReport {
            config: Self::default(),
            warning: None,
            disabled_by_env: false,
        }
    }

    pub fn default_config_path() -> Option<PathBuf> {
        if let Ok(p) = env::var("AGY_MEDIA_GUARD_CONFIG") {
            if !p.trim().is_empty() {
                return Some(PathBuf::from(p));
            }
        }
        home_dir().map(|h| h.join(".gemini").join("config").join("media-guard.json"))
    }

    pub fn resolved_cache_dir(&self) -> PathBuf {
        if let Ok(p) = env::var("AGY_MEDIA_GUARD_CACHE_DIR") {
            if !p.trim().is_empty() {
                return PathBuf::from(p);
            }
        }
        if let Some(ref c) = self.cache_dir {
            if !c.trim().is_empty() {
                return PathBuf::from(c);
            }
        }
        if let Ok(local) = env::var("LOCALAPPDATA") {
            if !local.trim().is_empty() {
                return PathBuf::from(local).join("agy-media-guard").join("cache");
            }
        }
        env::temp_dir().join("agy-media-guard-cache")
    }

    /// Zero-cost check when no version threshold is configured.
    /// When configured, compares installed Antigravity version against `disable_from_version`.
    pub fn is_active_for_version(&self, modality_disable_from: Option<&str>) -> bool {
        if !self.enabled {
            return false;
        }
        let global_cutoff = self.disable_from_antigravity_version.as_deref();
        if global_cutoff.is_none() && modality_disable_from.is_none() {
            return true;
        }
        let Some(current) = detect_antigravity_version() else {
            // Cannot detect version -> keep enabled (safe default).
            return true;
        };
        if let Some(cut) = global_cutoff {
            if version_gte(&current, cut) {
                return false;
            }
        }
        if let Some(cut) = modality_disable_from {
            if version_gte(&current, cut) {
                return false;
            }
        }
        true
    }
}

pub fn home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

fn env_truthy(key: &str) -> bool {
    matches!(
        env::var(key)
            .ok()
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

/// Zero-subprocess native Win32 version detection (sub-millisecond, zero PowerShell / timeout risk).
pub fn detect_antigravity_version() -> Option<String> {
    if let Ok(v) = env::var("AGY_MEDIA_GUARD_FORCE_AGY_VERSION") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    #[cfg(windows)]
    {
        for exe in candidate_antigravity_exes() {
            if exe.is_file() {
                if let Some(ver) = read_win32_product_version(&exe) {
                    return Some(ver);
                }
            }
        }
    }
    None
}

#[cfg(windows)]
fn candidate_antigravity_exes() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(local) = env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            out.push(
                Path::new(&local)
                    .join("Programs")
                    .join("Antigravity")
                    .join("Antigravity.exe"),
            );
        }
    }
    if let Ok(pf) = env::var("ProgramFiles") {
        if !pf.trim().is_empty() {
            out.push(Path::new(&pf).join("Antigravity").join("Antigravity.exe"));
        }
    }
    out
}

#[cfg(windows)]
fn read_win32_product_version(exe: &Path) -> Option<String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[repr(C)]
    struct VsFixedFileInfo {
        dw_signature: u32,
        dw_struc_version: u32,
        dw_file_version_ms: u32,
        dw_file_version_ls: u32,
        dw_product_version_ms: u32,
        dw_product_version_ls: u32,
        dw_file_flags_mask: u32,
        dw_file_flags: u32,
        dw_file_os: u32,
        dw_file_type: u32,
        dw_file_subtype: u32,
        dw_file_date_ms: u32,
        dw_file_date_ls: u32,
    }

    #[link(name = "version")]
    extern "system" {
        fn GetFileVersionInfoSizeW(lptstr_filename: *const u16, lpdw_handle: *mut u32) -> u32;
        fn GetFileVersionInfoW(
            lptstr_filename: *const u16,
            dw_handle: u32,
            dw_len: u32,
            lp_data: *mut c_void,
        ) -> i32;
        fn VerQueryValueW(
            p_block: *const c_void,
            lp_sub_block: *const u16,
            lplp_buffer: *mut *mut c_void,
            pu_len: *mut u32,
        ) -> i32;
    }

    let wide_path: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut handle: u32 = 0;
    let size = unsafe { GetFileVersionInfoSizeW(wide_path.as_ptr(), &mut handle) };
    if size == 0 {
        return None;
    }

    let mut buf = vec![0u8; size as usize];
    let ok = unsafe {
        GetFileVersionInfoW(
            wide_path.as_ptr(),
            0,
            size,
            buf.as_mut_ptr() as *mut c_void,
        )
    };
    if ok == 0 {
        return None;
    }

    let root_query: Vec<u16> = "\\".encode_utf16().chain(Some(0)).collect();
    let mut ptr_info: *mut c_void = ptr::null_mut();
    let mut len_info: u32 = 0;
    let q_ok = unsafe {
        VerQueryValueW(
            buf.as_ptr() as *const c_void,
            root_query.as_ptr(),
            &mut ptr_info,
            &mut len_info,
        )
    };
    if q_ok == 0 || ptr_info.is_null() || (len_info as usize) < std::mem::size_of::<VsFixedFileInfo>() {
        return None;
    }

    let info = unsafe { &*(ptr_info as *const VsFixedFileInfo) };
    if info.dw_signature != 0xFEEF04BD {
        return None;
    }
    let maj = (info.dw_product_version_ms >> 16) & 0xFFFF;
    let min = info.dw_product_version_ms & 0xFFFF;
    let pat = (info.dw_product_version_ls >> 16) & 0xFFFF;
    let bld = info.dw_product_version_ls & 0xFFFF;
    if maj == 0 && min == 0 && pat == 0 && bld == 0 {
        return None;
    }
    if bld > 0 {
        Some(format!("{maj}.{min}.{pat}.{bld}"))
    } else {
        Some(format!("{maj}.{min}.{pat}"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSemver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Option<String>,
}

pub fn parse_semver(s: &str) -> Option<ParsedSemver> {
    let cleaned = s.trim().trim_start_matches('v').trim_start_matches('V');
    if cleaned.is_empty() {
        return None;
    }
    // Strip build metadata (+...)
    let no_build = cleaned.split('+').next().unwrap_or("");
    let (core, pre) = match no_build.split_once('-') {
        Some((c, p)) => (c, if p.trim().is_empty() { None } else { Some(p.trim().to_string()) }),
        None => (no_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = match parts.next() {
        Some(p) => p.parse::<u64>().ok()?,
        None => 0,
    };
    let patch = match parts.next() {
        Some(p) => p.parse::<u64>().ok()?,
        None => 0,
    };
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease: pre,
    })
}

pub fn version_gte(current: &str, threshold: &str) -> bool {
    let (Some(c), Some(t)) = (parse_semver(current), parse_semver(threshold)) else {
        return false;
    };
    let core_cmp = (c.major, c.minor, c.patch).cmp(&(t.major, t.minor, t.patch));
    if core_cmp != std::cmp::Ordering::Equal {
        return core_cmp == std::cmp::Ordering::Greater;
    }
    // SemVer 2.0.0: a prerelease version has lower precedence than the normal release (2.46.0-beta.1 < 2.46.0).
    match (&c.prerelease, &t.prerelease) {
        (None, None) => true,
        (None, Some(_)) => true,
        (Some(_), None) => false,
        (Some(cp), Some(tp)) => cp >= tp,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prerelease_and_4part() {
        assert!(version_gte("2.46.0", "2.46.0"));
        assert!(version_gte("2.46.1.0", "2.46.0"));
        assert!(version_gte("3.0.0", "2.99.9"));
        assert!(!version_gte("2.43.1", "2.46.0"));
        assert!(!version_gte("2.45.9", "2.46.0"));
        assert!(!version_gte("2.46.0-beta.1", "2.46.0"));
        assert!(version_gte("2.46.0", "2.46.0-beta.1"));
        assert!(version_gte("2.46.0-rc.1", "2.46.0-beta.1"));
        assert!(!version_gte("invalid", "2.46.0"));
    }

    #[test]
    fn config_parses_utf8_bom_gracefully() {
        let bom_json = "\u{feff}{\"enabled\": true, \"audio\": {\"enabled\": false}}";
        let cleaned = bom_json.trim_start_matches('\u{feff}');
        let cfg: Config = serde_json::from_str(cleaned).expect("BOM stripped JSON should parse");
        assert!(cfg.enabled);
        assert!(!cfg.audio.enabled);
        assert!(cfg.image.enabled);
    }

    #[test]
    fn version_cutoff_disables_cleanly() {
        let mut cfg = Config::default();
        cfg.audio.disable_from_antigravity_version = Some("2.45.0".to_string());
        env::set_var("AGY_MEDIA_GUARD_FORCE_AGY_VERSION", "2.45.1");
        assert!(!cfg.is_active_for_version(cfg.audio.disable_from_antigravity_version.as_deref()));
        assert!(cfg.is_active_for_version(cfg.image.disable_from_antigravity_version.as_deref()));
        env::set_var("AGY_MEDIA_GUARD_FORCE_AGY_VERSION", "2.45.0-beta.1");
        assert!(cfg.is_active_for_version(cfg.audio.disable_from_antigravity_version.as_deref()));
        env::set_var("AGY_MEDIA_GUARD_FORCE_AGY_VERSION", "2.43.1");
        assert!(cfg.is_active_for_version(cfg.audio.disable_from_antigravity_version.as_deref()));
        env::remove_var("AGY_MEDIA_GUARD_FORCE_AGY_VERSION");
    }
}
