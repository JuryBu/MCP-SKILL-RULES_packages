use crate::cache::{
    commit_temp_file, ensure_cache_dir, file_mtime_nanos, fingerprint_hex, is_already_managed,
    is_within_ttl, maybe_lazy_gc, temp_path_for, touch_mtime_now, SLICE_MARKER, SLIM_MARKER,
};
use crate::config::Config;
use crate::protocol::{
    build_overwrite, classify_extension, find_key_ci, is_jpeg_ext, is_lossy_audio_ext,
    needs_image_animation_probe, MediaKind, PreToolOutput, ToolCall,
};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const DEFAULT_AUDIO_WINDOW_MS: u64 = 300_000; // 5 min (read_file default)
const MAX_AUDIO_WINDOW_MS: u64 = 1_800_000; // 30 min (read_file max)
const DEFAULT_VIDEO_FRAMES: f64 = 60.0;
const MAX_VIDEO_FRAMES: f64 = 600.0;

/// Exact discrete sample rates accepted by libmp3lame (MPEG-1 / MPEG-2 / MPEG-2.5).
const MP3_VALID_RATES: [u32; 9] = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

pub fn maybe_optimize_read_file(tc: &ToolCall, cfg: &Config) -> Option<PreToolOutput> {
    if !cfg.enabled || !tc.is_read_file() {
        return None;
    }

    let (path_key, raw_path) = tc.path_key_and_value()?;
    let src_path = Path::new(raw_path);
    // Ultra-fast short-circuit for non-media files (code, markdown, json, pdf, etc.) -> ~2ms total.
    let kind = classify_extension(src_path)?;

    let cache_dir = cfg.resolved_cache_dir();
    if is_already_managed(src_path, &cache_dir) {
        return None;
    }

    let meta = fs::metadata(src_path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }

    // Unified wall-clock deadline kept well under hooks.json 20s timeout across all probe + encode steps.
    let total_deadline = Instant::now() + Duration::from_secs(cfg.total_budget_secs.clamp(4, 18));
    let allow_option_rewrite = !tc.is_view_file();

    let result = match kind {
        MediaKind::Audio => {
            if !cfg.audio.enabled
                || !cfg.is_active_for_version(cfg.audio.disable_from_antigravity_version.as_deref())
            {
                return None;
            }
            optimize_audio(
                &path_key,
                src_path,
                &meta,
                &tc.args,
                allow_option_rewrite,
                cfg,
                &cache_dir,
                total_deadline,
            )
        }
        MediaKind::Image => {
            if !cfg.image.enabled
                || !cfg.is_active_for_version(cfg.image.disable_from_antigravity_version.as_deref())
            {
                return None;
            }
            optimize_image(
                &path_key,
                src_path,
                &meta,
                &tc.args,
                cfg,
                &cache_dir,
                total_deadline,
            )
        }
        MediaKind::Video => {
            if !cfg.video.enabled
                || !cfg.is_active_for_version(cfg.video.disable_from_antigravity_version.as_deref())
            {
                return None;
            }
            optimize_video(
                &path_key,
                src_path,
                &meta,
                &tc.args,
                allow_option_rewrite,
                cfg,
                &cache_dir,
                total_deadline,
            )
        }
    };

    if let Some((out, returned_path)) = result {
        maybe_lazy_gc(&cache_dir, cfg.cache_ttl_days, Some(&returned_path));
        return Some(out);
    }
    None
}

#[derive(Debug, Clone)]
struct ProbeInfo {
    duration_ms: Option<u64>,
    channels: Option<u32>,
    sample_rate: Option<u32>,
    audio_codec: Option<String>,
    nb_frames: Option<u64>,
    format_name: Option<String>,
}

impl ProbeInfo {
    fn is_animated_image(&self) -> bool {
        if self.nb_frames.unwrap_or(1) > 1 {
            return true;
        }
        if let Some(ref fmt) = self.format_name {
            if fmt
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("apng"))
            {
                return true;
            }
        }
        if self.duration_ms.unwrap_or(0) > 0 {
            return true;
        }
        false
    }

    fn is_lossless_audio_codec(&self) -> bool {
        let Some(ref codec) = self.audio_codec else {
            return false;
        };
        let c = codec.to_ascii_lowercase();
        c == "flac" || c == "alac" || c == "wavpack" || c.starts_with("pcm_")
    }
}

fn resolve_bin(configured: Option<&str>, default_name: &str) -> PathBuf {
    if let Some(c) = configured {
        if !c.trim().is_empty() {
            return PathBuf::from(c);
        }
    }
    PathBuf::from(default_name)
}

#[cfg(windows)]
struct WindowsJobGuard {
    handle: *mut std::ffi::c_void,
}

#[cfg(windows)]
impl WindowsJobGuard {
    fn create_and_assign(child: &std::process::Child) -> Option<Self> {
        use std::ffi::c_void;
        use std::ptr;

        const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
        const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

        #[repr(C)]
        struct JobObjectBasicLimitInformation {
            per_process_user_time_limit: i64,
            per_job_user_time_limit: i64,
            limit_flags: u32,
            minimum_working_set_size: usize,
            maximum_working_set_size: usize,
            active_process_limit: u32,
            affinity: usize,
            priority_class: u32,
            scheduling_class: u32,
        }

        #[repr(C)]
        struct IoCounters {
            read_operation_count: u64,
            write_operation_count: u64,
            other_operation_count: u64,
            read_transfer_count: u64,
            write_transfer_count: u64,
            other_transfer_count: u64,
        }

        #[repr(C)]
        struct JobObjectExtendedLimitInformation {
            basic_limit_information: JobObjectBasicLimitInformation,
            io_info: IoCounters,
            process_memory_limit: usize,
            job_memory_limit: usize,
            peak_process_memory_used: usize,
            peak_job_memory_used: usize,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
            fn SetInformationJobObject(
                h_job: *mut c_void,
                job_object_information_class: i32,
                lp_job_object_information: *const c_void,
                cb_job_object_information_length: u32,
            ) -> i32;
            fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
            fn CloseHandle(h_object: *mut c_void) -> i32;
        }

        unsafe {
            let job = CreateJobObjectW(ptr::null_mut(), ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set_ok = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if set_ok == 0 {
                CloseHandle(job);
                return None;
            }
            let assign_ok = AssignProcessToJobObject(job, child.as_raw_handle() as *mut c_void);
            if assign_ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
        }
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

fn step_budget(step_max: Duration, total_deadline: Instant) -> Option<Duration> {
    let now = Instant::now();
    if now >= total_deadline {
        return None;
    }
    let rem = total_deadline.saturating_duration_since(now);
    if rem < Duration::from_millis(400) {
        return None;
    }
    Some(rem.min(step_max))
}

fn run_bounded(
    bin: &Path,
    args: &[String],
    step_max: Duration,
    total_deadline: Instant,
    capture_stdout: bool,
) -> Option<(bool, Vec<u8>)> {
    let timeout = step_budget(step_max, total_deadline)?;
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(if capture_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    #[cfg(windows)]
    let _job_guard = WindowsJobGuard::create_and_assign(&child);

    let mut out_reader = if capture_stdout {
        child.stdout.take().map(|mut stdout| {
            thread::spawn(move || {
                use std::io::Read;
                let mut buf = Vec::new();
                let _ = stdout.read_to_end(&mut buf);
                buf
            })
        })
    } else {
        None
    };

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let data = out_reader
                    .take()
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                return Some((status.success(), data));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn probe_media(path: &Path, cfg: &Config, total_deadline: Instant) -> Option<ProbeInfo> {
    let ffprobe = resolve_bin(cfg.ffprobe_path.as_deref(), "ffprobe");
    let args = vec![
        "-v".into(),
        "error".into(),
        "-print_format".into(),
        "json".into(),
        "-show_format".into(),
        "-show_streams".into(),
        path.to_string_lossy().into_owned(),
    ];
    let step_max = Duration::from_secs(cfg.subprocess_timeout_secs.clamp(2, 5));
    let (ok, stdout) = run_bounded(&ffprobe, &args, step_max, total_deadline, true)?;
    if !ok || stdout.is_empty() {
        return None;
    }
    let json: Value = serde_json::from_slice(&stdout).ok()?;
    let format_obj = json.get("format");
    let duration_ms = format_obj
        .and_then(|f| f.get("duration"))
        .and_then(|d| d.as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
        .map(|d| (d * 1000.0).round() as u64);
    let format_name = format_obj
        .and_then(|f| f.get("format_name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut channels = None;
    let mut sample_rate = None;
    let mut audio_codec = None;
    let mut nb_frames = None;
    if let Some(streams) = json.get("streams").and_then(|s| s.as_array()) {
        for st in streams {
            let codec_type = st.get("codec_type").and_then(|v| v.as_str()).unwrap_or("");
            if codec_type == "audio" && channels.is_none() {
                channels = st
                    .get("channels")
                    .and_then(|v| v.as_u64())
                    .map(|v| v as u32);
                sample_rate = st
                    .get("sample_rate")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u32>().ok());
                audio_codec = st
                    .get("codec_name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
            } else if codec_type == "video" && nb_frames.is_none() {
                nb_frames = st
                    .get("nb_frames")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u64>().ok());
            }
        }
    }

    Some(ProbeInfo {
        duration_ms,
        channels,
        sample_rate,
        audio_codec,
        nb_frames,
        format_name,
    })
}

/// Strictly parses an optional millisecond field (case-insensitive key).
/// - Absent or null -> Ok(None)
/// - Valid non-negative finite number -> Ok(Some(ms))
/// - Present but invalid (negative, string, bool, etc.) -> Err(()) so caller fails open.
fn parse_optional_ms(m: Option<&Map<String, Value>>, key: &str) -> Result<Option<u64>, ()> {
    let Some(map) = m else {
        return Ok(None);
    };
    let Some((_, v)) = find_key_ci(map, key) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    if let Some(u) = v.as_u64() {
        return Ok(Some(u));
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 0.0 {
            return Ok(Some(f.round() as u64));
        }
    }
    Err(())
}

pub fn compute_audio_window_ms(
    audio_opts: Option<&Map<String, Value>>,
    total_ms: Option<u64>,
) -> Option<(u64, u64)> {
    let start_opt = parse_optional_ms(audio_opts, "StartTime").ok()?;
    let end_opt = parse_optional_ms(audio_opts, "EndTime").ok()?;

    // If caller passed neither StartTime nor EndTime, require known total_ms so we never fabricate a fake 5-min window.
    if start_opt.is_none() && end_opt.is_none() && total_ms.is_none() {
        return None;
    }

    let (start_ms, mut end_ms) = match (start_opt, end_opt) {
        (None, None) => (0, DEFAULT_AUDIO_WINDOW_MS),
        (Some(s), None) => (s, s.saturating_add(DEFAULT_AUDIO_WINDOW_MS)),
        (None, Some(e)) => (e.saturating_sub(DEFAULT_AUDIO_WINDOW_MS), e),
        (Some(s), Some(e)) => {
            if e <= s {
                return None;
            }
            (s, e.min(s.saturating_add(MAX_AUDIO_WINDOW_MS)))
        }
    };

    if let Some(tot) = total_ms {
        if start_ms >= tot {
            return None;
        }
        end_ms = end_ms.min(tot);
    }
    if end_ms <= start_ms {
        return None;
    }
    Some((start_ms, end_ms))
}

/// Snaps any source sample rate to the best valid discrete MPEG/MP3 rate supported by libmp3lame.
/// Preserves native valid rates (including 16kHz speech), uses clean integer downsampling for Hi-Res
/// (88.2/176.4k -> 44.1k, 96/192k -> 48k), and snaps non-standard intermediate rates (e.g. 36k -> 44.1k).
pub fn snap_mp3_sample_rate(src_sr: Option<u32>) -> u32 {
    let Some(sr) = src_sr else {
        return 44100;
    };
    if MP3_VALID_RATES.contains(&sr) {
        return sr;
    }
    if sr > 48000 {
        if sr % 44100 == 0 {
            return 44100;
        }
        return 48000;
    }
    for &valid in &MP3_VALID_RATES {
        if valid >= sr {
            return valid;
        }
    }
    48000
}

#[allow(clippy::too_many_arguments)]
fn optimize_audio(
    path_key: &str,
    src_path: &Path,
    meta: &fs::Metadata,
    args: &Map<String, Value>,
    allow_option_rewrite: bool,
    cfg: &Config,
    cache_dir: &Path,
    total_deadline: Instant,
) -> Option<(PreToolOutput, PathBuf)> {
    let in_bytes = meta.len();
    let audio_entry = find_key_ci(args, "AudioOptions");
    let (audio_opt_key, audio_opts) = match audio_entry {
        Some((k, v)) => match v.as_object() {
            Some(obj) => (Some(k), Some(obj)),
            None if v.is_null() => (None, None),
            None => return None, // Malformed non-object AudioOptions -> fail-open
        },
        None => (None, None),
    };
    let has_explicit_opts = audio_opts.is_some();
    let ext_lossy = is_lossy_audio_ext(src_path);

    if has_explicit_opts {
        if in_bytes <= cfg.audio.min_slice_file_bytes {
            return None;
        }
    } else if in_bytes <= cfg.audio.min_full_file_bytes {
        return None;
    }

    // Validate option values early (fail-open if negative/string/etc.)
    let explicit_start = parse_optional_ms(audio_opts, "StartTime").ok()?;
    let explicit_end = parse_optional_ms(audio_opts, "EndTime").ok()?;

    let mtime = file_mtime_nanos(meta).to_string();
    let sz_s = in_bytes.to_string();
    let path_s = src_path.to_string_lossy();
    let src_ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp3")
        .to_ascii_lowercase();
    let copy_supported = ext_lossy && src_ext != "ogg";
    let opt_key_for_overwrite = if allow_option_rewrite {
        audio_opt_key
    } else {
        None
    };

    // Fast cache probe when both StartTime and EndTime are explicitly given (~5ms, skips ffprobe!).
    if let (Some(s), Some(e)) = (explicit_start, explicit_end) {
        if e > s {
            let clamped_e = e.min(s.saturating_add(MAX_AUDIO_WINDOW_MS));
            let dur_ms = clamped_e.saturating_sub(s);
            if dur_ms >= 200 {
                let win_s = format!("{s}-{clamped_e}");
                let copy_hash = fingerprint_hex(&["audio", &path_s, &sz_s, &mtime, &win_s, "copy"]);
                let enc_hash = fingerprint_hex(&[
                    "audio",
                    &path_s,
                    &sz_s,
                    &mtime,
                    &win_s,
                    cfg.audio.lossless_target_bitrate.as_str(),
                ]);
                let copy_candidate = cache_dir.join(format!(
                    "a_{}{SLICE_MARKER}{s}ms_to_{clamped_e}ms.{src_ext}",
                    &copy_hash[..12]
                ));
                let enc_candidate = cache_dir.join(format!(
                    "a_{}{SLICE_MARKER}{s}ms_to_{clamped_e}ms.mp3",
                    &enc_hash[..12]
                ));
                if copy_supported
                    && is_valid_cached(&copy_candidate, in_bytes, cfg.audio.min_savings_ratio, cfg.cache_ttl_days)
                {
                    touch_mtime_now(&copy_candidate);
                    let ow = build_overwrite(
                        path_key,
                        &copy_candidate,
                        args,
                        opt_key_for_overwrite,
                        opt_key_for_overwrite.map(|_| (0, dur_ms)),
                    );
                    return Some((ow, copy_candidate));
                }
                if is_valid_cached(&enc_candidate, in_bytes, cfg.audio.min_savings_ratio, cfg.cache_ttl_days) {
                    touch_mtime_now(&enc_candidate);
                    let ow = build_overwrite(
                        path_key,
                        &enc_candidate,
                        args,
                        opt_key_for_overwrite,
                        opt_key_for_overwrite.map(|_| (0, dur_ms)),
                    );
                    return Some((ow, enc_candidate));
                }
            }
        }
    }

    let probe = probe_media(src_path, cfg, total_deadline);
    let total_ms = probe.as_ref().and_then(|p| p.duration_ms);
    let is_lossy = ext_lossy
        && !probe
            .as_ref()
            .map(|p| p.is_lossless_audio_codec())
            .unwrap_or(false);

    // If lossy audio without explicit options and probe failed -> cannot know whether duration > 5 min, fail-open.
    if is_lossy && !has_explicit_opts && total_ms.is_none() {
        return None;
    }

    let (start_ms, end_ms) = compute_audio_window_ms(audio_opts, total_ms)?;
    let dur_ms = end_ms.saturating_sub(start_ms);
    if dur_ms < 200 {
        return None;
    }

    // If lossy audio without explicit window and total duration fits inside the default 5-min window,
    // leave it untouched (no unnecessary re-encoding or copying).
    if is_lossy && !has_explicit_opts {
        if let Some(tot) = total_ms {
            if tot <= DEFAULT_AUDIO_WINDOW_MS + 1000 {
                return None;
            }
        }
    }

    ensure_cache_dir(cache_dir).ok()?;
    let win_s = format!("{start_ms}-{end_ms}");
    let allow_stream_copy = is_lossy && src_ext != "ogg";
    let copy_hash = fingerprint_hex(&["audio", &path_s, &sz_s, &mtime, &win_s, "copy"]);
    let enc_hash = fingerprint_hex(&[
        "audio",
        &path_s,
        &sz_s,
        &mtime,
        &win_s,
        cfg.audio.lossless_target_bitrate.as_str(),
    ]);
    let copy_short = &copy_hash[..12];
    let enc_short = &enc_hash[..12];

    let copy_path = cache_dir.join(format!(
        "a_{copy_short}{SLICE_MARKER}{start_ms}ms_to_{end_ms}ms.{src_ext}"
    ));
    let enc_path = cache_dir.join(format!(
        "a_{enc_short}{SLICE_MARKER}{start_ms}ms_to_{end_ms}ms.mp3"
    ));

    if allow_stream_copy
        && is_valid_cached(&copy_path, in_bytes, cfg.audio.min_savings_ratio, cfg.cache_ttl_days)
    {
        touch_mtime_now(&copy_path);
        let ow = build_overwrite(
            path_key,
            &copy_path,
            args,
            opt_key_for_overwrite,
            opt_key_for_overwrite.map(|_| (0, dur_ms)),
        );
        return Some((ow, copy_path));
    }

    if is_valid_cached(&enc_path, in_bytes, cfg.audio.min_savings_ratio, cfg.cache_ttl_days) {
        touch_mtime_now(&enc_path);
        let ow = build_overwrite(
            path_key,
            &enc_path,
            args,
            opt_key_for_overwrite,
            opt_key_for_overwrite.map(|_| (0, dur_ms)),
        );
        return Some((ow, enc_path));
    }

    let ffmpeg = resolve_bin(cfg.ffmpeg_path.as_deref(), "ffmpeg");
    let step_max = Duration::from_secs(cfg.subprocess_timeout_secs.max(3));
    let ss_arg = format!("{:.3}", start_ms as f64 / 1000.0);
    let t_arg = format!("{:.3}", dur_ms as f64 / 1000.0);

    // Strategy 1: Bitstream-lossless `-c:a copy` for MP3/M4A/AAC/OPUS.
    // Note: OGG Vorbis page-granule seek drifts ~1s under -c:a copy, so OGG uses accurate Strategy 2 directly.
    let mut kept_copy_tmp: Option<(PathBuf, u64)> = None;
    if allow_stream_copy {
        let tmp = temp_path_for(&copy_path);
        let mut ff_args = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-y".into(),
            "-ss".into(),
            ss_arg.clone(),
            "-i".into(),
            src_path.to_string_lossy().into_owned(),
            "-t".into(),
            t_arg.clone(),
            "-vn".into(),
            "-map".into(),
            "0:a:0".into(),
            "-map_metadata".into(),
            "-1".into(),
            "-avoid_negative_ts".into(),
            "make_zero".into(),
            "-c:a".into(),
            "copy".into(),
        ];
        if src_ext == "m4a" || src_ext == "mp4" {
            ff_args.push("-movflags".into());
            ff_args.push("+faststart".into());
        }
        ff_args.push(tmp.to_string_lossy().into_owned());

        if let Some((true, _)) = run_bounded(&ffmpeg, &ff_args, step_max, total_deadline, false) {
            let out_sz = fs::metadata(&tmp).ok().map(|m| m.len()).unwrap_or(0);
            if out_sz > 0 {
                // Only consider transparent 192k re-encoding for HUGE high-bitrate long slices
                // (e.g. 2-3 min of 320kbps MP3/M4A still > 2.5 MiB after stream copy).
                let eff_bps = out_sz.saturating_mul(8_000).checked_div(dur_ms).unwrap_or(0);
                let high_bitrate_giant = cfg.audio.lossy_copy_reencode_min_bytes > 0
                    && out_sz > cfg.audio.lossy_copy_reencode_min_bytes
                    && eff_bps >= cfg.audio.lossy_reencode_min_bitrate_bps;

                if high_bitrate_giant {
                    kept_copy_tmp = Some((tmp, out_sz));
                } else {
                    // Normal lossy copy succeeded: if it did not save enough size (e.g. reading 90% of a 320k MP3
                    // under 2.5 MiB, or any 128-192k track), strictly DO NOT re-encode (prevents generation loss!).
                    if meets_savings(out_sz, in_bytes, cfg.audio.min_savings_ratio) {
                        if commit_temp_file(&tmp, &copy_path).is_ok() {
                            let ow = build_overwrite(
                                path_key,
                                &copy_path,
                                args,
                                opt_key_for_overwrite,
                                opt_key_for_overwrite.map(|_| (0, dur_ms)),
                            );
                            return Some((ow, copy_path));
                        }
                    }
                    let _ = fs::remove_file(&tmp);
                    return None;
                }
            } else {
                let _ = fs::remove_file(&tmp);
            }
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }

    // Strategy 2: High-fidelity transparent stereo MP3 (for lossless WAV/FLAC/AIFF/ALAC, OGG,
    // high-bitrate giant lossy long-slices > 2.5 MiB, or when copy failed).
    let tmp = temp_path_for(&enc_path);
    let ch = probe
        .as_ref()
        .and_then(|p| p.channels)
        .filter(|&c| c == 1 || c == 2)
        .unwrap_or(2);
    let sr = snap_mp3_sample_rate(probe.as_ref().and_then(|p| p.sample_rate));
    let ff_args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-ss".into(),
        ss_arg,
        "-i".into(),
        src_path.to_string_lossy().into_owned(),
        "-t".into(),
        t_arg,
        "-vn".into(),
        "-map".into(),
        "0:a:0".into(),
        "-c:a".into(),
        "libmp3lame".into(),
        "-b:a".into(),
        cfg.audio.lossless_target_bitrate.clone(),
        "-ac".into(),
        ch.to_string(),
        "-ar".into(),
        sr.to_string(),
        tmp.to_string_lossy().into_owned(),
    ];

    if let Some((true, _)) = run_bounded(&ffmpeg, &ff_args, step_max, total_deadline, false) {
        let out_sz = fs::metadata(&tmp).ok().map(|m| m.len()).unwrap_or(0);
        // If we came from a valid high-bitrate copy, only adopt transcoded MP3 if it meaningfully shrinks the copy (>=15%).
        let beats_copy = match kept_copy_tmp {
            Some((_, copy_sz)) => out_sz > 0 && (out_sz as f64) < (copy_sz as f64) * 0.85,
            None => true,
        };
        if beats_copy
            && meets_savings(out_sz, in_bytes, cfg.audio.min_savings_ratio)
            && commit_temp_file(&tmp, &enc_path).is_ok()
        {
            if let Some((cp_tmp, _)) = kept_copy_tmp {
                let _ = fs::remove_file(&cp_tmp);
            }
            let ow = build_overwrite(
                path_key,
                &enc_path,
                args,
                opt_key_for_overwrite,
                opt_key_for_overwrite.map(|_| (0, dur_ms)),
            );
            return Some((ow, enc_path));
        }
    }
    let _ = fs::remove_file(&tmp);

    // Fallback to the valid lossless copy if transparent re-encoding didn't beat it by >= 15%.
    if let Some((cp_tmp, copy_sz)) = kept_copy_tmp {
        if meets_savings(copy_sz, in_bytes, cfg.audio.min_savings_ratio)
            && commit_temp_file(&cp_tmp, &copy_path).is_ok()
        {
            let ow = build_overwrite(
                path_key,
                &copy_path,
                args,
                opt_key_for_overwrite,
                opt_key_for_overwrite.map(|_| (0, dur_ms)),
            );
            return Some((ow, copy_path));
        }
        let _ = fs::remove_file(&cp_tmp);
    }
    None
}

fn optimize_image(
    path_key: &str,
    src_path: &Path,
    meta: &fs::Metadata,
    args: &Map<String, Value>,
    cfg: &Config,
    cache_dir: &Path,
    total_deadline: Instant,
) -> Option<(PreToolOutput, PathBuf)> {
    let in_bytes = meta.len();
    if in_bytes <= cfg.image.min_file_bytes {
        return None;
    }

    ensure_cache_dir(cache_dir).ok()?;
    let mtime = file_mtime_nanos(meta).to_string();
    let sz_s = in_bytes.to_string();
    let q_s = format!(
        "ll{}_max{}_q{}_r{:.2}",
        cfg.image.try_lossless_first as u8,
        cfg.image.lossless_accept_max_bytes,
        cfg.image.lossy_quality,
        cfg.image.min_savings_ratio
    );
    let path_s = src_path.to_string_lossy();
    let hash = fingerprint_hex(&["image", &path_s, &sz_s, &mtime, &q_s]);
    let short = &hash[..12];

    let final_path = cache_dir.join(format!("i_{short}{SLIM_MARKER}fullres.webp"));
    if is_valid_cached(&final_path, in_bytes, cfg.image.min_savings_ratio, cfg.cache_ttl_days) {
        touch_mtime_now(&final_path);
        return Some((
            build_overwrite(path_key, &final_path, args, None, None),
            final_path,
        ));
    }

    // Guard against animated PNG (APNG) or multi-frame TIFF; skip ffprobe for single-frame JPEG/BMP.
    if needs_image_animation_probe(src_path) {
        if let Some(p) = probe_media(src_path, cfg, total_deadline) {
            if p.is_animated_image() {
                return None;
            }
        }
    }

    let ffmpeg = resolve_bin(cfg.ffmpeg_path.as_deref(), "ffmpeg");
    let step_max = Duration::from_secs(cfg.subprocess_timeout_secs.max(3));
    let is_jpg = is_jpeg_ext(src_path);

    let mut lossless_tmp: Option<(PathBuf, u64)> = None;
    if !is_jpg && cfg.image.try_lossless_first {
        let tmp_ll = temp_path_for(&cache_dir.join(format!("i_{short}_ll.webp")));
        let ff_args = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-y".into(),
            "-i".into(),
            src_path.to_string_lossy().into_owned(),
            "-frames:v".into(),
            "1".into(),
            "-c:v".into(),
            "libwebp".into(),
            "-lossless".into(),
            "1".into(),
            "-compression_level".into(),
            "4".into(),
            tmp_ll.to_string_lossy().into_owned(),
        ];
        if let Some((true, _)) = run_bounded(&ffmpeg, &ff_args, step_max, total_deadline, false) {
            if let Ok(m) = fs::metadata(&tmp_ll) {
                let sz = m.len();
                if sz > 0
                    && sz <= cfg.image.lossless_accept_max_bytes
                    && meets_savings(sz, in_bytes, cfg.image.min_savings_ratio)
                {
                    if commit_temp_file(&tmp_ll, &final_path).is_ok() {
                        return Some((
                            build_overwrite(path_key, &final_path, args, None, None),
                            final_path,
                        ));
                    }
                }
                if sz > 0 {
                    lossless_tmp = Some((tmp_ll, sz));
                } else {
                    let _ = fs::remove_file(&tmp_ll);
                }
            } else {
                let _ = fs::remove_file(&tmp_ll);
            }
        } else {
            let _ = fs::remove_file(&tmp_ll);
        }
    }

    // High-fidelity original-resolution lossy WebP (default quality 90).
    let tmp_q = temp_path_for(&final_path);
    let ff_args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        src_path.to_string_lossy().into_owned(),
        "-frames:v".into(),
        "1".into(),
        "-c:v".into(),
        "libwebp".into(),
        "-quality".into(),
        cfg.image.lossy_quality.to_string(),
        "-compression_level".into(),
        "4".into(),
        tmp_q.to_string_lossy().into_owned(),
    ];
    let lossy_sz =
        if let Some((true, _)) = run_bounded(&ffmpeg, &ff_args, step_max, total_deadline, false) {
            fs::metadata(&tmp_q).ok().map(|m| m.len()).filter(|&s| s > 0)
        } else {
            None
        };

    // Pick smaller of lossless vs lossy (preferring lossless on tie/smaller!), provided savings threshold is met.
    let winner = match (lossless_tmp, lossy_sz) {
        (Some((ll_p, ll_sz)), Some(q_sz)) => {
            if ll_sz <= q_sz {
                let _ = fs::remove_file(&tmp_q);
                Some((ll_p, ll_sz))
            } else {
                let _ = fs::remove_file(&ll_p);
                Some((tmp_q, q_sz))
            }
        }
        (Some((ll_p, ll_sz)), None) => {
            let _ = fs::remove_file(&tmp_q);
            Some((ll_p, ll_sz))
        }
        (None, Some(q_sz)) => Some((tmp_q, q_sz)),
        (None, None) => {
            let _ = fs::remove_file(&tmp_q);
            None
        }
    };

    if let Some((win_p, win_sz)) = winner {
        if meets_savings(win_sz, in_bytes, cfg.image.min_savings_ratio)
            && commit_temp_file(&win_p, &final_path).is_ok()
        {
            return Some((
                build_overwrite(path_key, &final_path, args, None, None),
                final_path,
            ));
        }
        let _ = fs::remove_file(&win_p);
    }
    None
}

pub fn compute_video_window_ms(
    video_opts: Option<&Map<String, Value>>,
    total_ms: Option<u64>,
) -> Option<(u64, u64)> {
    // If ContentLayers explicitly requests only transcript (no frames/audio), skip slicing.
    if let Some((_, val)) = video_opts.and_then(|m| find_key_ci(m, "ContentLayers")) {
        if let Some(layers) = val.as_array() {
            let wants_media = layers
                .iter()
                .any(|v| matches!(v.as_str(), Some("frames" | "audio")));
            if !layers.is_empty() && !wants_media {
                return None;
            }
        }
    }

    let fps = match video_opts.and_then(|m| find_key_ci(m, "FPS")) {
        None => 1.0,
        Some((_, v)) if v.is_null() => 1.0,
        Some((_, v)) => {
            let f = v.as_f64()?;
            if !f.is_finite() || f <= 0.0 || f > 24.0 {
                return None; // Invalid FPS -> fail-open
            }
            f
        }
    };

    let default_win_ms = ((DEFAULT_VIDEO_FRAMES / fps) * 1000.0).round() as u64;
    let max_win_ms = ((MAX_VIDEO_FRAMES / fps) * 1000.0).round() as u64;

    let start_opt = parse_optional_ms(video_opts, "StartTime").ok()?;
    let end_opt = parse_optional_ms(video_opts, "EndTime").ok()?;

    let (start_ms, mut end_ms) = match (start_opt, end_opt) {
        (None, None) => (0, default_win_ms),
        (Some(s), None) => (s, s.saturating_add(default_win_ms)),
        (None, Some(e)) => (e.saturating_sub(default_win_ms), e),
        (Some(s), Some(e)) => {
            if e <= s {
                return None;
            }
            (s, e.min(s.saturating_add(max_win_ms)))
        }
    };

    if let Some(tot) = total_ms {
        if start_ms >= tot {
            return None;
        }
        end_ms = end_ms.min(tot);
    }
    if end_ms <= start_ms {
        return None;
    }
    Some((start_ms, end_ms))
}

pub fn video_wants_audio(video_opts: Option<&Map<String, Value>>) -> bool {
    let Some((_, val)) = video_opts.and_then(|m| find_key_ci(m, "ContentLayers")) else {
        return true; // Default ContentLayers = ["frames", "audio"]
    };
    let Some(layers) = val.as_array() else {
        return true;
    };
    if layers.is_empty() {
        return true;
    }
    layers.iter().any(|v| v.as_str() == Some("audio"))
}

#[allow(clippy::too_many_arguments)]
fn optimize_video(
    path_key: &str,
    src_path: &Path,
    meta: &fs::Metadata,
    args: &Map<String, Value>,
    allow_option_rewrite: bool,
    cfg: &Config,
    cache_dir: &Path,
    total_deadline: Instant,
) -> Option<(PreToolOutput, PathBuf)> {
    let in_bytes = meta.len();

    let video_entry = find_key_ci(args, "VideoOptions");
    let (video_opt_key, video_opts) = match video_entry {
        Some((k, v)) => match v.as_object() {
            Some(obj) => (Some(k), Some(obj)),
            None if v.is_null() => (None, None),
            None => return None,
        },
        None => (None, None),
    };
    let has_explicit_opts = video_opts.is_some();
    if has_explicit_opts {
        if in_bytes <= cfg.video.min_slice_file_bytes {
            return None;
        }
    } else if in_bytes <= cfg.video.min_file_bytes {
        return None;
    }

    let opt_key_for_overwrite = if allow_option_rewrite {
        video_opt_key
    } else {
        None
    };
    let include_audio = video_wants_audio(video_opts);

    let probe = probe_media(src_path, cfg, total_deadline)?;
    let total_ms = probe.duration_ms?;
    let (start_ms, end_ms) = compute_video_window_ms(video_opts, Some(total_ms))?;
    let dur_ms = end_ms.saturating_sub(start_ms);
    if dur_ms < 500 {
        return None;
    }

    // Only slice if requested window is materially shorter than full video.
    if (dur_ms as f64) >= (total_ms as f64) * cfg.video.max_window_ratio {
        return None;
    }

    ensure_cache_dir(cache_dir).ok()?;
    let mtime = file_mtime_nanos(meta).to_string();
    let sz_s = in_bytes.to_string();
    // Prevent CRF 18 from bloating already-low-bitrate proxy videos above their source bitrate.
    let src_avg_kbps = in_bytes.saturating_mul(8).checked_div(total_ms).unwrap_or(0);
    let maxrate_kbps = if src_avg_kbps > 0 && src_avg_kbps < 2500 {
        Some(((src_avg_kbps * 125) / 100).max(200))
    } else {
        None
    };
    let can_copy_video_audio = probe
        .audio_codec
        .as_deref()
        .map(|c| matches!(c.to_ascii_lowercase().as_str(), "aac" | "mp3"))
        .unwrap_or(false);
    let audio_tag = if !include_audio {
        "vo"
    } else if can_copy_video_audio {
        "ac"
    } else {
        "ae"
    };
    let win_s = format!(
        "{start_ms}-{end_ms}-{audio_tag}-crf{}-{}-{}-mr{}",
        cfg.video.crf,
        cfg.video.preset,
        cfg.video.audio_bitrate,
        maxrate_kbps.unwrap_or(0)
    );
    let path_s = src_path.to_string_lossy();
    let hash = fingerprint_hex(&["video", &path_s, &sz_s, &mtime, &win_s]);
    let short = &hash[..12];

    let final_path = cache_dir.join(format!(
        "v_{short}{SLICE_MARKER}{start_ms}ms_to_{end_ms}ms.mp4"
    ));
    if is_valid_cached(&final_path, in_bytes, cfg.video.min_savings_ratio, cfg.cache_ttl_days) {
        touch_mtime_now(&final_path);
        let ow = build_overwrite(
            path_key,
            &final_path,
            args,
            opt_key_for_overwrite,
            opt_key_for_overwrite.map(|_| (0, dur_ms)),
        );
        return Some((ow, final_path));
    }

    let ffmpeg = resolve_bin(cfg.ffmpeg_path.as_deref(), "ffmpeg");
    let step_max = Duration::from_secs(cfg.subprocess_timeout_secs.max(5));
    let tmp = temp_path_for(&final_path);
    let ss_arg = format!("{:.3}", start_ms as f64 / 1000.0);
    let t_arg = format!("{:.3}", dur_ms as f64 / 1000.0);

    // Frame-accurate visually-lossless slice (CRF 18, original resolution padded to even dims for yuv420p).
    let mut ff_args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-ss".into(),
        ss_arg,
        "-i".into(),
        src_path.to_string_lossy().into_owned(),
        "-t".into(),
        t_arg,
        "-map".into(),
        "0:v:0".into(),
    ];
    if include_audio {
        ff_args.push("-map".into());
        ff_args.push("0:a:0?".into());
    }
    ff_args.extend([
        "-vf".into(),
        "pad=ceil(iw/2)*2:ceil(ih/2)*2".into(),
        "-avoid_negative_ts".into(),
        "make_zero".into(),
        "-c:v".into(),
        "libx264".into(),
        "-crf".into(),
        cfg.video.crf.to_string(),
        "-preset".into(),
        cfg.video.preset.clone(),
        "-pix_fmt".into(),
        "yuv420p".into(),
    ]);
    if let Some(mr) = maxrate_kbps {
        ff_args.extend([
            "-maxrate".into(),
            format!("{mr}k"),
            "-bufsize".into(),
            format!("{}k", mr.saturating_mul(2)),
        ]);
    }
    if include_audio {
        if can_copy_video_audio {
            ff_args.extend(["-c:a".into(), "copy".into()]);
        } else {
            ff_args.extend([
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                cfg.video.audio_bitrate.clone(),
            ]);
        }
    } else {
        ff_args.push("-an".into());
    }
    ff_args.extend([
        "-movflags".into(),
        "+faststart".into(),
        tmp.to_string_lossy().into_owned(),
    ]);

    if let Some((true, _)) = run_bounded(&ffmpeg, &ff_args, step_max, total_deadline, false) {
        let out_sz = fs::metadata(&tmp).ok().map(|m| m.len()).unwrap_or(0);
        if meets_savings(out_sz, in_bytes, cfg.video.min_savings_ratio)
            && commit_temp_file(&tmp, &final_path).is_ok()
        {
            let ow = build_overwrite(
                path_key,
                &final_path,
                args,
                opt_key_for_overwrite,
                opt_key_for_overwrite.map(|_| (0, dur_ms)),
            );
            return Some((ow, final_path));
        }
    }
    let _ = fs::remove_file(&tmp);
    None
}

fn meets_savings(out_bytes: u64, in_bytes: u64, min_savings_ratio: f64) -> bool {
    out_bytes > 0 && (out_bytes as f64) < (in_bytes as f64) * min_savings_ratio
}

fn is_valid_cached(path: &Path, in_bytes: u64, min_savings_ratio: f64, ttl_days: u64) -> bool {
    fs::metadata(path)
        .ok()
        .filter(|m| m.is_file() && is_within_ttl(m, ttl_days))
        .map(|m| meets_savings(m.len(), in_bytes, min_savings_ratio))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn audio_window_math_matches_read_file_spec() {
        assert_eq!(compute_audio_window_ms(None, Some(600_000)), Some((0, 300_000)));
        assert_eq!(compute_audio_window_ms(None, Some(60_000)), Some((0, 60_000)));
        // Without options and without total_ms -> fail-open (never invent 300_000)
        assert_eq!(compute_audio_window_ms(None, None), None);

        let m1 = json!({"StartTime": 15000, "EndTime": 30000}).as_object().unwrap().clone();
        assert_eq!(compute_audio_window_ms(Some(&m1), Some(60_000)), Some((15000, 30000)));

        let m2 = json!({"EndTime": 500000}).as_object().unwrap().clone();
        assert_eq!(compute_audio_window_ms(Some(&m2), Some(600_000)), Some((200_000, 500_000)));

        let m_bad = json!({"StartTime": 30000, "EndTime": 15000}).as_object().unwrap().clone();
        assert_eq!(compute_audio_window_ms(Some(&m_bad), Some(60_000)), None);

        // Present but invalid types/negatives must fail-open
        let m_neg = json!({"StartTime": -500, "EndTime": 15000}).as_object().unwrap().clone();
        assert_eq!(compute_audio_window_ms(Some(&m_neg), Some(60_000)), None);

        let m_str = json!({"StartTime": "15000", "EndTime": 30000}).as_object().unwrap().clone();
        assert_eq!(compute_audio_window_ms(Some(&m_str), Some(60_000)), None);
    }

    #[test]
    fn mp3_sample_rate_snapping_is_valid_for_lame() {
        assert_eq!(snap_mp3_sample_rate(Some(16000)), 16000);
        assert_eq!(snap_mp3_sample_rate(Some(44100)), 44100);
        assert_eq!(snap_mp3_sample_rate(Some(48000)), 48000);
        assert_eq!(snap_mp3_sample_rate(Some(36000)), 44100);
        assert_eq!(snap_mp3_sample_rate(Some(96000)), 48000);
        assert_eq!(snap_mp3_sample_rate(Some(88200)), 44100);
        assert_eq!(snap_mp3_sample_rate(Some(4000)), 8000);
        assert_eq!(snap_mp3_sample_rate(None), 44100);
    }

    #[test]
    fn video_window_validates_fps_and_transcript_only() {
        let m = json!({"ContentLayers": ["transcript"], "StartTime": 0, "EndTime": 10000})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(compute_video_window_ms(Some(&m), Some(120_000)), None);

        let m2 = json!({"ContentLayers": ["frames", "transcript"], "FPS": 2, "StartTime": 10000})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(compute_video_window_ms(Some(&m2), Some(120_000)), Some((10000, 40000)));

        let m_bad_fps = json!({"FPS": 0, "StartTime": 0, "EndTime": 10000})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(compute_video_window_ms(Some(&m_bad_fps), Some(120_000)), None);

        let m_str_fps = json!({"FPS": "fast", "StartTime": 0, "EndTime": 10000})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(compute_video_window_ms(Some(&m_str_fps), Some(120_000)), None);
    }

    #[test]
    fn video_audio_layer_detection_works() {
        assert!(video_wants_audio(None));
        let m_frames = json!({"ContentLayers": ["frames"]}).as_object().unwrap().clone();
        assert!(!video_wants_audio(Some(&m_frames)));
        let m_both = json!({"ContentLayers": ["frames", "audio"]}).as_object().unwrap().clone();
        assert!(video_wants_audio(Some(&m_both)));
        let m_ft = json!({"ContentLayers": ["frames", "transcript"]}).as_object().unwrap().clone();
        assert!(!video_wants_audio(Some(&m_ft)));
    }

    #[test]
    fn apng_format_name_is_detected_as_animated() {
        let p = ProbeInfo {
            duration_ms: None,
            channels: None,
            sample_rate: None,
            audio_codec: None,
            nb_frames: None,
            format_name: Some("apng".to_string()),
        };
        assert!(p.is_animated_image());
    }
}
