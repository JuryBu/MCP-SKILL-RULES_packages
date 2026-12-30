mod tool;

use std::collections::{HashMap, HashSet};
use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

use self::tool::{first_pts, Source, MAX_PIXELS, STATS_FORMAT};
use super::{parse_mp3_xing_info, RenderBudget, MAX_AUDIO_RAW_BYTES};

/// 单次 `render()` 输出 base64 编码默认上限（820 KiB base64 ≈ 615 KiB raw），
/// 配合 `DEFAULT_HARD_RESPONSE_BYTES = 1 MiB` 留出 ~200 KiB 文本与封装安全余量，
/// 避免触发下游 Codex `#44126` 1 MiB rollout 截断；实际受 `RenderBudget` 动态约束。
const ENCODED_LIMIT: usize = 820 * 1024;
const DEFAULT_WINDOW_SECONDS: f64 = 10.0;
/// `AudioFormat::Auto` 优先无损 24kHz WAV 的最长时长（6s = 288 KiB raw / 384 KiB b64）；
/// 超过 6s（含默认 10s、连发双 10s、30s 长窗）或剩余响应预算不足时切为带完整 Xing/Info 索引的 24kHz 96k MP3。
const AUTO_WAV_MAX_SECONDS: f64 = 6.0;
const MAX_WAV_SECONDS: f64 = 10.0;
const MAX_LONG_SECONDS: f64 = 30.0;
const MAX_TIMESTAMP: f64 = 86_400.0;
const AUDIO_RATE: usize = 24_000;
const MAX_PCM_BYTES: usize = AUDIO_RATE * 30 * 2;
const SAMPLE_SECONDS: f64 = 1.0 / AUDIO_RATE as f64;
const AUDIO_TIME_BASE: &str = "1/24000";
const IMAGE_TIME_BASE: &str = "1/1000000";
const AUDIO_PREROLL_SECONDS: f64 = 1.0;
const AUDIO_READ_MARGIN_SECONDS: f64 = 0.25;
const MP3_BITRATE: &str = "96k";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AudioFormat {
    Auto,
    Wav,
    Mp3,
}

impl AudioFormat {
    pub(super) fn parse(raw: Option<&str>) -> Result<Self, String> {
        let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(Self::Auto);
        };
        match value.to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "wav" => Ok(Self::Wav),
            "mp3" => Ok(Self::Mp3),
            _ => Err("音频格式仅支持 auto、wav 或 mp3。".into()),
        }
    }
}

pub(super) fn render(
    kind: &str,
    path: &Path,
    start: f64,
    end: Option<f64>,
    frames: usize,
    audio_format: AudioFormat,
    budget: RenderBudget,
    scratch_dir: &Path,
) -> Result<Vec<Value>, String> {
    let demuxer = tool::demuxer(path).ok_or_else(|| {
        "不支持这种本地媒体格式：请使用 WAV、MP3、FLAC、M4A、MP4、WebM、MOV、PNG、JPEG 或 WebP"
            .to_owned()
    })?;
    let static_image = matches!(demuxer, "png_pipe" | "jpeg_pipe" | "webp_pipe");
    if static_image != (kind == "image") {
        return Err("文件格式与请求的媒体类型不匹配".into());
    }
    let encode_limit = budget.encode_limit_b64.min(ENCODED_LIMIT);
    let mut source = Source::open(path, demuxer)?;
    let info = MediaInfo::read(&mut source)?;
    if static_image {
        let video = info.video.ok_or("文件里没有可用的图像")?;
        video.check_size()?;
        return picture_static(&mut source, &video, demuxer, raw_budget(encode_limit))?
            .map(|mut image| {
                image["staticImage"] = json!(true);
                vec![image]
            })
            .ok_or_else(|| "无法在输出大小限制内读取这张图片，请适当裁剪或缩小后重试".into());
    }

    let max_window = if end.is_none() {
        DEFAULT_WINDOW_SECONDS
    } else if audio_format == AudioFormat::Wav {
        MAX_WAV_SECONDS
    } else {
        MAX_LONG_SECONDS
    };
    let window = Window::new(start, end, info.duration, max_window)?;
    let wav_window_capped = audio_format == AudioFormat::Wav
        && end.is_some_and(|req| req.min(info.duration.unwrap_or(f64::INFINITY)) - window.end > 1e-9);
    if kind == "audio" {
        let index = info.audio.ok_or("文件里没有音轨")?;
        return sound(
            &mut source,
            index,
            window,
            max_window,
            wav_window_capped,
            audio_format,
            false,
            budget,
            raw_budget(encode_limit).min(MAX_AUDIO_RAW_BYTES),
            scratch_dir,
        )?
        .map(|audio| vec![audio])
        .ok_or_else(|| "所选时间段没有可用声音".into());
    }

    let video = info.video.ok_or("文件里没有可用的视频画面")?;
    if frames > 0 {
        video.check_size()?;
    }
    let mut output = Vec::new();
    let audio = info
        .audio
        .map(|index| {
            sound(
                &mut source,
                index,
                window,
                max_window,
                wav_window_capped,
                audio_format,
                frames > 0,
                budget,
                raw_budget(encode_limit).min(MAX_AUDIO_RAW_BYTES),
                scratch_dir,
            )
        })
        .transpose()?
        .flatten();
    let mut remaining = encode_limit;
    let silent = audio.is_none();
    if let Some(audio) = audio {
        remaining = remaining.saturating_sub(encoded_bytes(&audio));
        output.push(audio);
    } else if frames == 0 {
        return Err(if info.audio.is_none() {
            "视频没有音轨，且本次未请求画面".into()
        } else {
            "视频在所选时间段没有可用声音，且本次未请求画面".into()
        });
    }

    let mut last_frame = None;
    let mut emitted_frames = 0;
    for slot in 0..frames {
        let target = window.start + (window.end - window.start) * slot as f64 / frames as f64;
        let slot_remaining = remaining / (frames - slot);
        let limit = raw_budget(slot_remaining);
        if limit < 4 * 1024 {
            continue;
        }
        let Some(mut item) = picture_video_frame(&mut source, &video, target, frames, limit)? else {
            continue;
        };
        let timestamp = item["start"].as_f64().ok_or("无法确认视频帧的时间")?;
        if timestamp < window.start
            || timestamp >= window.end
            || last_frame.is_some_and(|previous| timestamp <= previous)
        {
            continue;
        }
        if silent && emitted_frames == 0 {
            item["note"] = json!(if info.audio.is_none() {
                "视频没有音轨"
            } else {
                "所选时间段没有可用声音"
            });
        }
        last_frame = Some(timestamp);
        remaining = remaining.saturating_sub(encoded_bytes(&item));
        emitted_frames += 1;
        output.push(item);
    }
    if output.is_empty() {
        return Err("所选时间段没有可用画面或声音，或画面超过输出大小限制，请缩短时段或减少帧数分段读取".into());
    }
    if emitted_frames < frames {
        let missing_note = format!(
            "请求 {frames} 帧仅返回 {emitted_frames} 帧（受预算或有效画面时间限制），请缩短时段或减少帧数分段读取"
        );
        if let Some(first) = output.first_mut() {
            append_note(first, &missing_note);
        }
    }
    if window.truncated || emitted_frames < frames {
        for item in &mut output {
            item["truncated"] = json!(true);
        }
    }
    Ok(output)
}

fn append_note(item: &mut Value, extra: &str) {
    let merged = match item.get("note").and_then(Value::as_str) {
        Some(prev) if !prev.is_empty() => format!("{prev}；{extra}"),
        _ => extra.to_string(),
    };
    item["note"] = json!(merged);
}

#[derive(Clone, Debug)]
struct PictureStream {
    index: u64,
    width: u64,
    height: u64,
    has_alpha: bool,
    rotated_90: bool,
}

impl PictureStream {
    fn check_size(&self) -> Result<(), String> {
        if self.width == 0 || self.height == 0 {
            return Err("无法确认画面尺寸".into());
        }
        if self.width > 8192 || self.height > 8192 || self.width * self.height > MAX_PIXELS {
            return Err(
                "画面超过解码尺寸限制：单边不能超过 8192 像素，总像素不能超过 16,777,216。".into(),
            );
        }
        Ok(())
    }

    fn display_dims(&self) -> (u64, u64) {
        if self.rotated_90 {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        }
    }
}

fn stream_rotated_90(stream: &Value) -> bool {
    let is_quarter_turn = |deg: f64| -> bool {
        let rem = deg.abs().round() as i64 % 180;
        rem == 90
    };
    if let Some(side_data) = stream["side_data_list"].as_array() {
        for entry in side_data {
            if let Some(rot) = entry["rotation"]
                .as_f64()
                .or_else(|| entry["rotation"].as_str().and_then(|s| s.parse::<f64>().ok()))
            {
                if is_quarter_turn(rot) {
                    return true;
                }
            }
        }
    }
    if let Some(rot) = stream["tags"]["rotate"]
        .as_f64()
        .or_else(|| stream["tags"]["rotate"].as_str().and_then(|s| s.parse::<f64>().ok()))
    {
        if is_quarter_turn(rot) {
            return true;
        }
    }
    false
}

fn pix_fmt_has_alpha(pix_fmt: Option<&str>) -> bool {
    let Some(fmt) = pix_fmt else {
        return false;
    };
    let lower = fmt.to_ascii_lowercase();
    lower.contains("rgba")
        || lower.contains("bgra")
        || lower.contains("argb")
        || lower.contains("abgr")
        || lower.contains("yuva")
        || lower.starts_with("ya")
        || lower.contains("gbrap")
        || lower == "pal8"
}

struct MediaInfo {
    duration: Option<f64>,
    video: Option<PictureStream>,
    audio: Option<u64>,
}

impl MediaInfo {
    fn read(source: &mut Source) -> Result<Self, String> {
        let output = source.probe()?;
        Self::from_probe(&output)
    }

    fn from_probe(output: &[u8]) -> Result<Self, String> {
        let probe: Value = serde_json::from_slice(output).map_err(|_| "无法读取媒体轨道信息")?;
        let streams = probe["streams"].as_array().ok_or("媒体没有可读轨道")?;
        let duration = probe["format"]["duration"]
            .as_str()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value > 0.0);
        let mut video = None;
        let mut audio = None;
        for stream in streams {
            let Some(index) = stream["index"].as_u64() else {
                continue;
            };
            match stream["codec_type"].as_str() {
                Some("audio") if audio.is_none() => audio = Some(index),
                Some("video")
                    if video.is_none()
                        && stream["disposition"]["attached_pic"].as_u64() != Some(1) =>
                {
                    video = Some(PictureStream {
                        index,
                        width: stream["width"].as_u64().unwrap_or(0),
                        height: stream["height"].as_u64().unwrap_or(0),
                        has_alpha: pix_fmt_has_alpha(stream["pix_fmt"].as_str()),
                        rotated_90: stream_rotated_90(stream),
                    });
                }
                _ => {}
            }
        }
        Ok(Self {
            duration,
            video,
            audio,
        })
    }
}

#[derive(Clone, Copy)]
struct Window {
    start: f64,
    end: f64,
    truncated: bool,
}

impl Window {
    fn new(
        start: f64,
        requested_end: Option<f64>,
        duration: Option<f64>,
        max_seconds: f64,
    ) -> Result<Self, String> {
        if duration.is_some_and(|duration| start >= duration) {
            return Err("起始时间已到达或超过媒体末尾".into());
        }
        let limit = (start + max_seconds).min(MAX_TIMESTAMP);
        let end = requested_end
            .unwrap_or(f64::INFINITY)
            .min(duration.unwrap_or(f64::INFINITY))
            .min(limit);
        if end <= start {
            return Err("所选时间段太短或超出媒体范围".into());
        }
        let truncated = requested_end
            .or(duration)
            .map_or(true, |requested_end| requested_end - end > 1e-9);
        Ok(Self {
            start,
            end,
            truncated,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ImageCodec {
    Png,
    WebpLossless,
    WebpLossy(u8),
    Jpeg(u8),
}

impl ImageCodec {
    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::WebpLossless | Self::WebpLossy(_) => "image/webp",
            Self::Jpeg(_) => "image/jpeg",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PictureCandidate {
    side: u64,
    codec: ImageCodec,
}

/// 精确整数长边保真缩放（避免 IEEE-754 `2148 * (1920/2148) = 1919.9999999999998` 导致少 1px）。
fn scaled_dims(orig_w: u64, orig_h: u64, max_side: u64) -> (u64, u64) {
    if orig_w == 0 || orig_h == 0 || (orig_w <= max_side && orig_h <= max_side) {
        return (orig_w, orig_h);
    }
    if orig_w >= orig_h {
        let h = ((orig_h as u128 * max_side as u128 + orig_w as u128 / 2) / orig_w as u128) as u64;
        (max_side, h.max(1))
    } else {
        let w = ((orig_w as u128 * max_side as u128 + orig_h as u128 / 2) / orig_h as u128) as u64;
        (w.max(1), max_side)
    }
}

/// 直接从最终编码后的 PNG/WebP/JPEG 二进制头解析真实像素宽高（零额外进程），
/// 彻底规避旋转视频（display_rotation ±90/270）或 EXIF 转向导致的宽高原数据颠倒。
fn parse_encoded_image_dims(mime: &str, bytes: &[u8]) -> Option<(u64, u64)> {
    match mime {
        "image/png" => {
            if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
                return None;
            }
            let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as u64;
            let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]) as u64;
            (w > 0 && h > 0).then_some((w, h))
        }
        "image/webp" => {
            if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
                return None;
            }
            match &bytes[12..16] {
                b"VP8X" => {
                    let w = (bytes[24] as u64 | ((bytes[25] as u64) << 8) | ((bytes[26] as u64) << 16)) + 1;
                    let h = (bytes[27] as u64 | ((bytes[28] as u64) << 8) | ((bytes[29] as u64) << 16)) + 1;
                    (w > 0 && h > 0).then_some((w, h))
                }
                b"VP8L" => {
                    if bytes[20] != 0x2f {
                        return None;
                    }
                    let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
                    let w = (bits & 0x3fff) as u64 + 1;
                    let h = ((bits >> 14) & 0x3fff) as u64 + 1;
                    (w > 0 && h > 0).then_some((w, h))
                }
                b"VP8 " => {
                    if bytes[23] != 0x9d || bytes[24] != 0x01 || bytes[25] != 0x2a {
                        return None;
                    }
                    let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u64;
                    let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u64;
                    (w > 0 && h > 0).then_some((w, h))
                }
                _ => None,
            }
        }
        "image/jpeg" => {
            if bytes.len() < 12 || bytes[0] != 0xff || bytes[1] != 0xd8 {
                return None;
            }
            let mut pos = 2usize;
            while pos + 4 <= bytes.len() {
                while pos < bytes.len() && bytes[pos] != 0xff {
                    pos += 1;
                }
                while pos < bytes.len() && bytes[pos] == 0xff {
                    pos += 1;
                }
                if pos >= bytes.len() {
                    break;
                }
                let marker = bytes[pos];
                pos += 1;
                if marker == 0xd9 || marker == 0xda {
                    break; // EOI / SOS
                }
                if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                    continue;
                }
                if pos + 2 > bytes.len() {
                    break;
                }
                let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
                if seg_len < 2 || pos + seg_len > bytes.len() {
                    break;
                }
                let is_sof = matches!(
                    marker,
                    0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                );
                if is_sof && seg_len >= 7 {
                    let h = u16::from_be_bytes([bytes[pos + 3], bytes[pos + 4]]) as u64;
                    let w = u16::from_be_bytes([bytes[pos + 5], bytes[pos + 6]]) as u64;
                    return (w > 0 && h > 0).then_some((w, h));
                }
                pos += seg_len;
            }
            None
        }
        _ => None,
    }
}

fn static_image_candidates(demuxer: &str, has_alpha: bool) -> Vec<PictureCandidate> {
    use ImageCodec::*;
    let mut list = match demuxer {
        "png_pipe" => vec![
            PictureCandidate { side: 1920, codec: Png },
            PictureCandidate { side: 1920, codec: WebpLossless },
            PictureCandidate { side: 1920, codec: WebpLossy(90) },
            PictureCandidate { side: 1920, codec: WebpLossy(82) },
            PictureCandidate { side: 1600, codec: WebpLossy(86) },
            PictureCandidate { side: 1280, codec: WebpLossy(86) },
            PictureCandidate { side: 960, codec: WebpLossy(82) },
            PictureCandidate { side: 640, codec: WebpLossy(80) },
        ],
        "webp_pipe" => vec![
            PictureCandidate { side: 1920, codec: WebpLossless },
            PictureCandidate { side: 1920, codec: WebpLossy(90) },
            PictureCandidate { side: 1920, codec: WebpLossy(82) },
            PictureCandidate { side: 1600, codec: WebpLossy(86) },
            PictureCandidate { side: 1280, codec: WebpLossy(86) },
            PictureCandidate { side: 960, codec: WebpLossy(82) },
            PictureCandidate { side: 640, codec: WebpLossy(80) },
        ],
        _ => vec![
            PictureCandidate { side: 1920, codec: Jpeg(3) },
            PictureCandidate { side: 1920, codec: WebpLossy(88) },
            PictureCandidate { side: 1920, codec: Jpeg(5) },
            PictureCandidate { side: 1600, codec: WebpLossy(86) },
            PictureCandidate { side: 1280, codec: WebpLossy(86) },
            PictureCandidate { side: 960, codec: WebpLossy(82) },
            PictureCandidate { side: 640, codec: WebpLossy(80) },
        ],
    };
    if has_alpha {
        list.push(PictureCandidate { side: 320, codec: WebpLossy(70) });
    }
    list.push(PictureCandidate { side: 320, codec: Jpeg(5) });
    list
}

fn video_frame_candidates(frames: usize, limit: usize, has_alpha: bool) -> Vec<PictureCandidate> {
    use ImageCodec::*;
    let mut list = Vec::with_capacity(8);
    if frames == 1 && limit >= 180 * 1024 {
        list.push(PictureCandidate { side: 1920, codec: WebpLossy(88) });
    }
    list.extend([
        PictureCandidate { side: 1280, codec: WebpLossy(86) },
        PictureCandidate { side: 1280, codec: WebpLossy(76) },
        PictureCandidate { side: 960, codec: WebpLossy(82) },
        PictureCandidate { side: 640, codec: WebpLossy(80) },
    ]);
    if has_alpha {
        list.push(PictureCandidate { side: 320, codec: WebpLossy(70) });
    }
    list.extend([
        PictureCandidate { side: 416, codec: Jpeg(5) },
        PictureCandidate { side: 256, codec: Jpeg(5) },
    ]);
    list
}

fn picture_static(
    source: &mut Source,
    stream: &PictureStream,
    demuxer: &str,
    limit: usize,
) -> Result<Option<Value>, String> {
    let candidates = static_image_candidates(demuxer, stream.has_alpha);
    encode_picture_candidates(source, stream, None, &candidates, 1920, limit)
}

fn picture_video_frame(
    source: &mut Source,
    stream: &PictureStream,
    target: f64,
    frames: usize,
    limit: usize,
) -> Result<Option<Value>, String> {
    let candidates = video_frame_candidates(frames, limit, stream.has_alpha);
    // 视频帧基准档固定 1280（单帧 1920 为充裕奖励档，回退至标准 1280 不应误标 truncated）
    encode_picture_candidates(source, stream, Some(target), &candidates, 1280, limit)
}

fn encode_picture_candidates(
    source: &mut Source,
    stream: &PictureStream,
    target: Option<f64>,
    candidates: &[PictureCandidate],
    primary_side: u64,
    limit: usize,
) -> Result<Option<Value>, String> {
    let map = format!("0:{}", stream.index);
    let (disp_w, disp_h) = stream.display_dims();
    let mut tried = HashSet::new();
    let mut failed_webp_min_q: HashMap<(u64, u64), u8> = HashMap::new();
    let mut failed_jpeg_max_qv: HashMap<(u64, u64), u8> = HashMap::new();
    let mut last_encoder_err: Option<String> = None;

    for candidate in candidates {
        let dims_key = scaled_dims(disp_w, disp_h, candidate.side);
        if !tried.insert((dims_key.0, dims_key.1, candidate.codec)) {
            continue;
        }
        // 避免同分辨率下用不低于已超限档位的高画质冗余重试
        match candidate.codec {
            ImageCodec::WebpLossy(q)
                if failed_webp_min_q
                    .get(&dims_key)
                    .is_some_and(|&min_failed| q >= min_failed) =>
            {
                continue;
            }
            ImageCodec::Jpeg(qv)
                if failed_jpeg_max_qv
                    .get(&dims_key)
                    .is_some_and(|&max_failed| qv <= max_failed) =>
            {
                continue;
            }
            _ => {}
        }
        let s = candidate.side;
        // 精确整数长边缩放表达式，消除浮点 trunc 导致长边少 1px（如 2148->1919）
        let scale = format!(
            "scale='if(lte(iw,{s})*lte(ih,{s}),iw,if(gte(iw,ih),{s},max(1,round(iw*{s}/ih))))':'if(lte(iw,{s})*lte(ih,{s}),ih,if(gte(iw,ih),max(1,round(ih*{s}/iw)),{s}))',setsar=1"
        );
        let mut args: Vec<String> = vec![
            "-map".into(),
            map.clone(),
            "-an".into(),
            "-sn".into(),
            "-dn".into(),
            "-map_metadata".into(),
            "-1".into(),
            "-vf".into(),
            scale,
            "-frames:v".into(),
            "1".into(),
            "-threads".into(),
            "1".into(),
        ];
        if target.is_some() {
            args.extend([
                "-fps_mode".into(),
                "passthrough".into(),
                "-enc_time_base".into(),
                IMAGE_TIME_BASE.into(),
                "-stats_enc_pre".into(),
                "pipe:2".into(),
                "-stats_enc_pre_fmt".into(),
                STATS_FORMAT.into(),
            ]);
        }
        match candidate.codec {
            ImageCodec::Png => {
                args.extend(["-c:v".into(), "png".into(), "-pix_fmt".into(), "rgba".into()]);
            }
            ImageCodec::WebpLossless => {
                args.extend([
                    "-c:v".into(),
                    "libwebp".into(),
                    "-lossless".into(),
                    "1".into(),
                    "-quality".into(),
                    "75".into(),
                    "-compression_level".into(),
                    "2".into(),
                ]);
            }
            ImageCodec::WebpLossy(q) => {
                let comp = if target.is_some() { "3" } else { "4" };
                args.extend([
                    "-c:v".into(),
                    "libwebp".into(),
                    "-quality".into(),
                    q.to_string(),
                    "-compression_level".into(),
                    comp.into(),
                ]);
            }
            ImageCodec::Jpeg(qv) => {
                args.extend([
                    "-c:v".into(),
                    "mjpeg".into(),
                    "-pix_fmt".into(),
                    "yuvj420p".into(),
                    "-q:v".into(),
                    qv.to_string(),
                ]);
            }
        }
        args.extend(["-f".into(), "image2pipe".into(), "pipe:1".into()]);
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let capture = match source.decode(target, None, &arg_refs, limit) {
            Ok(Some(c)) => c,
            Ok(None) => {
                match candidate.codec {
                    ImageCodec::WebpLossy(q) => {
                        failed_webp_min_q
                            .entry(dims_key)
                            .and_modify(|cur| *cur = (*cur).min(q))
                            .or_insert(q);
                    }
                    ImageCodec::Jpeg(qv) => {
                        failed_jpeg_max_qv
                            .entry(dims_key)
                            .and_modify(|cur| *cur = (*cur).max(qv))
                            .or_insert(qv);
                    }
                    _ => {}
                }
                continue;
            }
            Err(err) if err.contains("编码器不可用") => {
                last_encoder_err = Some(err);
                continue;
            }
            Err(err) => return Err(err),
        };
        if capture.bytes.is_empty() {
            return Ok(None);
        }
        let timestamp = if target.is_some() {
            first_pts(&capture.log, IMAGE_TIME_BASE, 1_000_000.0)
                .ok_or("无法确认视频帧的时间")?
        } else {
            0.0
        };
        let mime = candidate.codec.mime();
        // 真实宽高直接取自编码后图片二进制头（无法确认则省略 width/height 不瞎报）
        let actual_dims = parse_encoded_image_dims(mime, &capture.bytes);
        let orig_max = disp_w.max(disp_h);
        let orig_min = disp_w.min(disp_h);
        let resized = match actual_dims {
            Some((aw, ah)) => aw.max(ah) < orig_max || aw.min(ah) < orig_min,
            None => dims_key.0 < disp_w || dims_key.1 < disp_h,
        };
        let downgraded = resized && candidate.side < primary_side;
        let mut item = part(
            "image",
            mime,
            &capture.bytes,
            timestamp,
            timestamp,
            downgraded,
        );
        if let Some((aw, ah)) = actual_dims {
            item["width"] = json!(aw);
            item["height"] = json!(ah);
        }
        if resized {
            item["resized"] = json!(true);
        }
        if stream.has_alpha && matches!(candidate.codec, ImageCodec::Jpeg(_)) {
            append_note(&mut item, "已转为 JPEG 有损压缩，透明通道未保留");
        }
        return Ok(Some(item));
    }
    if let Some(err) = last_encoder_err {
        return Err(err);
    }
    Ok(None)
}

fn sound(
    source: &mut Source,
    index: u64,
    window: Window,
    max_window: f64,
    wav_window_capped: bool,
    audio_format: AudioFormat,
    for_video_with_frames: bool,
    budget: RenderBudget,
    raw_limit: usize,
    scratch_dir: &Path,
) -> Result<Option<Value>, String> {
    let map = format!("0:{index}");
    let seek = (window.start - AUDIO_PREROLL_SECONDS).max(0.0);
    let read_seconds = window.end - seek + AUDIO_READ_MARGIN_SECONDS;
    let filter = format!(
        "atrim=start={:.6}:end={:.6},aresample={AUDIO_RATE}:async=1:min_hard_comp=0.0000416667,\
aformat=sample_fmts=s16:channel_layouts=mono,asetnsamples=n=1024:p=0",
        window.start, window.end
    );
    let max_samples = (max_window.round() as usize).clamp(1, 30) * AUDIO_RATE;
    let capture = source
        .decode(
            Some(seek),
            Some(read_seconds),
            &[
                "-map",
                &map,
                "-vn",
                "-sn",
                "-dn",
                "-map_metadata",
                "-1",
                "-af",
                &filter,
                "-enc_time_base",
                AUDIO_TIME_BASE,
                "-stats_enc_pre",
                "pipe:2",
                "-stats_enc_pre_fmt",
                STATS_FORMAT,
                "-threads",
                "1",
                "-c:a",
                "pcm_s16le",
                "-f",
                "s16le",
                "pipe:1",
            ],
            // 留出 1 秒缓冲余量，抗 aresample=async=1 对轻微时间戳空洞的静音补偿
            MAX_PCM_BYTES + AUDIO_RATE * 2,
        )?
        .ok_or("声音片段超过解码缓冲限制，请缩短时间分段读取")?;
    if capture.bytes.is_empty() {
        return Ok(None);
    }
    let pts = first_pts(&capture.log, AUDIO_TIME_BASE, AUDIO_RATE as f64)
        .ok_or("无法确认声音片段的时间")?;
    let Some(slice) = compute_audio_slice(pts, window, capture.bytes.len() / 2, max_samples) else {
        return Ok(None);
    };
    let pcm_slice = &capture.bytes[slice.skip * 2..(slice.skip + slice.count) * 2];
    let slice_seconds = slice.count as f64 * SAMPLE_SECONDS;
    let wav_raw_len = 44 + pcm_slice.len();
    let wav_b64_len = wav_raw_len.div_ceil(3) * 4;
    let wav_fits_single = slice.count <= AUDIO_RATE * 10
        && wav_raw_len <= raw_limit
        && wav_raw_len <= MAX_AUDIO_RAW_BYTES;
    let wav_fits_auto = wav_fits_single
        && slice_seconds <= AUTO_WAV_MAX_SECONDS + 1e-6
        && wav_b64_len <= budget.wav_remaining_b64;
    let want_mp3 = match audio_format {
        AudioFormat::Mp3 => true,
        AudioFormat::Wav => false,
        AudioFormat::Auto => for_video_with_frames || !wav_fits_auto,
    };

    if want_mp3 {
        let mp3_attempt = source.encode_pcm_seekable(
            scratch_dir,
            AUDIO_RATE,
            1,
            pcm_slice,
            &[
                "-c:a",
                "libmp3lame",
                "-b:a",
                MP3_BITRATE,
                "-write_xing",
                "1",
                "-id3v2_version",
                "0",
                "-f",
                "mp3",
            ],
            raw_limit.min(MAX_AUDIO_RAW_BYTES),
        );
        match mp3_attempt {
            Ok(Some(mp3))
                if parse_mp3_xing_info(&mp3.bytes).is_some_and(|info| {
                    let mp3_samples = (info.frames as usize)
                        .saturating_mul(info.samples_per_frame as usize);
                    info.sample_rate == AUDIO_RATE as u32
                        && mp3_samples >= slice.count
                        && mp3_samples <= slice.count.saturating_add(4096)
                }) =>
            {
                let mut item = part(
                    "audio",
                    "audio/mpeg",
                    &mp3.bytes,
                    slice.start,
                    slice.end,
                    slice.truncated,
                );
                item["sampleRate"] = json!(AUDIO_RATE);
                item["channels"] = json!(1);
                return Ok(Some(item));
            }
            Ok(None) => {
                return Err("声音片段压缩后仍超过单次预算上限，请缩短时间分段读取".into());
            }
            Ok(Some(_)) | Err(_) => {
                // 失败降级：绝不输出无 Xing/Info 索引的 MP3；10s 且在单块预算内可安全降级为 24kHz 无损 WAV 并明示原因
                if wav_fits_single {
                    let wav = pcm_wav(pcm_slice);
                    let mut item = part(
                        "audio",
                        "audio/wav",
                        &wav,
                        slice.start,
                        slice.end,
                        slice.truncated,
                    );
                    item["sampleRate"] = json!(AUDIO_RATE);
                    item["channels"] = json!(1);
                    item["note"] = json!("MP3 索引编码不可用，已自动降级为 24kHz WAV");
                    return Ok(Some(item));
                }
                return Err(
                    "MP3 索引编码失败且该片段超过 WAV 预算，请检查 FFmpeg libmp3lame 或缩短时间分段读取"
                        .into(),
                );
            }
        }
    }

    if !wav_fits_single {
        return Err("WAV 声音片段超过单次响应预算上限（最长 10 秒），请改用默认 auto/mp3 或缩短时间分段读取".into());
    }
    let wav = pcm_wav(pcm_slice);
    let mut item = part(
        "audio",
        "audio/wav",
        &wav,
        slice.start,
        slice.end,
        slice.truncated,
    );
    item["sampleRate"] = json!(AUDIO_RATE);
    item["channels"] = json!(1);
    if wav_window_capped {
        append_note(&mut item, "WAV 格式单次最长 10 秒，长窗请改用默认 auto 或 mp3");
    }
    Ok(Some(item))
}

#[derive(Debug, PartialEq)]
struct AudioSlice {
    skip: usize,
    count: usize,
    start: f64,
    end: f64,
    truncated: bool,
}

fn compute_audio_slice(
    pts: f64,
    window: Window,
    total_samples: usize,
    max_samples: usize,
) -> Option<AudioSlice> {
    if !pts.is_finite() || total_samples == 0 {
        return None;
    }
    let target_start = window.start.max(0.0);
    let raw_skip = ((target_start - pts) * AUDIO_RATE as f64 - 1e-6)
        .max(0.0)
        .ceil() as usize;
    let skip = raw_skip.min(total_samples);
    let start = (pts + skip as f64 * SAMPLE_SECONDS).max(0.0);
    if start >= window.end {
        return None;
    }
    let count = ((window.end - start) * AUDIO_RATE as f64 + 1e-6)
        .max(0.0)
        .floor() as usize;
    let count = count.min(max_samples).min(total_samples - skip);
    if count == 0 {
        return None;
    }
    let end = start + count as f64 * SAMPLE_SECONDS;
    let truncated = window.truncated
        || start - window.start > SAMPLE_SECONDS
        || window.end - end > SAMPLE_SECONDS;
    Some(AudioSlice {
        skip,
        count,
        start,
        end,
        truncated,
    })
}

fn pcm_wav(pcm: &[u8]) -> Vec<u8> {
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&(AUDIO_RATE as u32).to_le_bytes());
    wav.extend_from_slice(&(2 * AUDIO_RATE as u32).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    wav.extend_from_slice(pcm);
    wav
}

fn part(kind: &str, mime: &str, bytes: &[u8], start: f64, end: f64, truncated: bool) -> Value {
    json!({
        "type": kind,
        "mimeType": mime,
        "data": STANDARD.encode(bytes),
        "start": start,
        "end": end,
        "truncated": truncated
    })
}

fn encoded_bytes(item: &Value) -> usize {
    item["data"].as_str().map_or(0, str::len)
}

fn raw_budget(encoded: usize) -> usize {
    encoded / 4 * 3
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_preserves_default_10s_and_supports_explicit_30s() {
        let complete = Window::new(1.0, Some(3.0), Some(7.0), MAX_LONG_SECONDS).unwrap();
        assert_eq!((complete.start, complete.end), (1.0, 3.0));
        assert!(!complete.truncated);

        // 省略 end 默认保持 10s 窗口不盲目扩大
        let default_cap = Window::new(1.0, None, Some(40.0), DEFAULT_WINDOW_SECONDS).unwrap();
        assert_eq!(default_cap.end, 11.0);
        assert!(default_cap.truncated);

        // 显式长窗允许到 30s，超过 30s 截断并标 truncated
        let explicit_long = Window::new(1.0, Some(25.0), Some(40.0), MAX_LONG_SECONDS).unwrap();
        assert_eq!(explicit_long.end, 25.0);
        assert!(!explicit_long.truncated);

        let capped_30 = Window::new(1.0, Some(40.0), Some(50.0), MAX_LONG_SECONDS).unwrap();
        assert_eq!(capped_30.end, 31.0);
        assert!(capped_30.truncated);

        let at_eof = Window::new(1.0, Some(19.0), Some(6.0), MAX_LONG_SECONDS).unwrap();
        assert_eq!(at_eof.end, 6.0);
        assert!(at_eof.truncated);
        assert!(Window::new(6.0, None, Some(6.0), DEFAULT_WINDOW_SECONDS).is_err());

        let unknown = Window::new(85_999.0, None, None, DEFAULT_WINDOW_SECONDS).unwrap();
        assert_eq!(unknown.end, 86_009.0);
        assert!(unknown.truncated);
        assert_eq!(
            Window::new(86_398.0, None, None, DEFAULT_WINDOW_SECONDS)
                .unwrap()
                .end,
            86_400.0
        );
    }

    #[test]
    fn wav_sizes_describe_the_actual_24k_pcm() {
        let pcm = [0x00, 0x80, 0xff, 0x7f, 0x42, 0x00];
        let wav = pcm_wav(&pcm);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize,
            wav.len() - 8
        );
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(&wav[20..24], &[1, 0, 1, 0]);
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 24_000);
        assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), 48_000);
        assert_eq!(&wav[34..40], b"\x10\x00data");
        assert_eq!(
            u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize,
            pcm.len()
        );
        assert_eq!(&wav[44..], &pcm);
    }

    #[test]
    fn ten_second_24k_wav_and_video_mp3_plus_four_hd_frames_fit_budget() {
        // 10s 24kHz mono WAV = 480,044 B raw -> 640,060 B b64 < 820 KiB
        let wav_10s = part("audio", "audio/wav", &vec![0; 44 + AUDIO_RATE * 10 * 2], 0.0, 10.0, false);
        assert!(encoded_bytes(&wav_10s) <= ENCODED_LIMIT);

        // 10s 96k MP3 (~120 KiB raw) + 4 张高质 1280px WebP 帧（剩余每帧可达 ~124 KiB raw）均稳在 820 KiB 内
        let mp3_10s = part("audio", "audio/mpeg", &vec![0; 122_000], 0.0, 10.0, false);
        let remaining = ENCODED_LIMIT - encoded_bytes(&mp3_10s);
        let frame_limit = raw_budget(remaining / 4);
        assert!(frame_limit >= 120 * 1024, "per-frame raw budget too low: {frame_limit}");
        let frame = part("image", "image/webp", &vec![0; frame_limit], 0.0, 0.0, false);
        assert!(encoded_bytes(&mp3_10s) + 4 * encoded_bytes(&frame) <= ENCODED_LIMIT);
        assert!(!mp3_10s["data"].as_str().unwrap().starts_with("data:"));
    }

    #[test]
    fn scaled_dims_and_image_header_parser_are_exact() {
        assert_eq!(scaled_dims(1920, 1080, 1920), (1920, 1080));
        assert_eq!(scaled_dims(1920, 1080, 1280), (1280, 720));
        assert_eq!(scaled_dims(800, 600, 1920), (800, 600));
        assert_eq!(scaled_dims(3840, 2160, 1920), (1920, 1080));
        // 消除 IEEE-754 浮点 trunc 少 1px（2148 -> 精确 1920）
        assert_eq!(scaled_dims(2148, 1000, 1920), (1920, 894));
        assert_eq!(scaled_dims(1080, 1920, 1280), (720, 1280));

        // PNG IHDR 1080x1920
        let mut png = vec![0u8; 24];
        png[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        png[12..16].copy_from_slice(b"IHDR");
        png[16..20].copy_from_slice(&1080u32.to_be_bytes());
        png[20..24].copy_from_slice(&1920u32.to_be_bytes());
        assert_eq!(parse_encoded_image_dims("image/png", &png), Some((1080, 1920)));

        // WebP VP8X 720x1280
        let mut vp8x = vec![0u8; 30];
        vp8x[0..4].copy_from_slice(b"RIFF");
        vp8x[8..16].copy_from_slice(b"WEBPVP8X");
        let wm1 = 719u32;
        let hm1 = 1279u32;
        vp8x[24..27].copy_from_slice(&wm1.to_le_bytes()[..3]);
        vp8x[27..30].copy_from_slice(&hm1.to_le_bytes()[..3]);
        assert_eq!(parse_encoded_image_dims("image/webp", &vp8x), Some((720, 1280)));

        // WebP VP8L 640x480
        let mut vp8l = vec![0u8; 30];
        vp8l[0..4].copy_from_slice(b"RIFF");
        vp8l[8..16].copy_from_slice(b"WEBPVP8L");
        vp8l[20] = 0x2f;
        let packed = (639u32) | (479u32 << 14);
        vp8l[21..25].copy_from_slice(&packed.to_le_bytes());
        assert_eq!(parse_encoded_image_dims("image/webp", &vp8l), Some((640, 480)));

        // WebP VP8 lossy 1280x720
        let mut vp8 = vec![0u8; 30];
        vp8[0..4].copy_from_slice(b"RIFF");
        vp8[8..16].copy_from_slice(b"WEBPVP8 ");
        vp8[23..26].copy_from_slice(&[0x9d, 0x01, 0x2a]);
        vp8[26..28].copy_from_slice(&1280u16.to_le_bytes());
        vp8[28..30].copy_from_slice(&720u16.to_le_bytes());
        assert_eq!(parse_encoded_image_dims("image/webp", &vp8), Some((1280, 720)));

        // JPEG SOF0 1080x1920
        let jpeg: &[u8] = &[
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x07,
            0x80, 0x04, 0x38, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
        ];
        assert_eq!(parse_encoded_image_dims("image/jpeg", jpeg), Some((1080, 1920)));
        assert_eq!(parse_encoded_image_dims("image/webp", b"broken"), None);

        // 1 ULP 浮点边界不误标 truncated
        let w10 = Window::new(0.351, Some(10.351), Some(30.0), MAX_WAV_SECONDS).unwrap();
        assert!(!w10.truncated);
        let w30 = Window::new(0.577, Some(30.577), Some(40.0), MAX_LONG_SECONDS).unwrap();
        assert!(!w30.truncated);
    }

    #[test]
    fn media_format_and_stream_selection_are_restricted() {
        assert_eq!(tool::demuxer(Path::new("example.PNG")), Some("png_pipe"));
        for name in ["clip.m3u8", "clip.ffconcat", "clip.sdp", "shape.svg"] {
            assert_eq!(tool::demuxer(Path::new(name)), None);
        }
        let probe = br#"{
            "streams": [
                {"index": 0, "codec_type": "video", "disposition": {"attached_pic": 1}},
                {"index": 1, "codec_type": "audio"},
                {"index": 2, "codec_type": "video", "width": 3800, "height": 2400, "pix_fmt": "rgba", "side_data_list": [{"rotation": -90}]},
                {"index": 3, "codec_type": "audio"}
            ],
            "format": {"duration": "7.3"}
        }"#;
        let info = MediaInfo::from_probe(probe).unwrap();
        assert_eq!(info.duration, Some(7.3));
        assert_eq!(info.audio, Some(1));
        let video = info.video.unwrap();
        assert_eq!(video.index, 2);
        assert!(video.has_alpha);
        assert!(video.rotated_90);
        assert_eq!(video.display_dims(), (2400, 3800));
        assert!(video.check_size().is_ok());
        assert!(PictureStream {
            index: 0,
            width: 7680,
            height: 4320,
            has_alpha: false,
            rotated_90: false,
        }
        .check_size()
        .is_err());
    }

    #[test]
    fn timestamp_comes_from_the_encoder_time_base() {
        let log =
            b"irrelevant pts:20\r\nsandbox_media_pts:1:1/25\r\nsandbox_media_pts:10080:1/24000\r\n";
        assert_eq!(
            first_pts(log, AUDIO_TIME_BASE, AUDIO_RATE as f64),
            Some(0.42)
        );
        assert_eq!(first_pts(log, IMAGE_TIME_BASE, 1_000_000.0), None);
        assert_eq!(
            first_pts(
                b"sandbox_media_pts:523193:1/1000000",
                IMAGE_TIME_BASE,
                1_000_000.0
            ),
            Some(0.523193)
        );
    }

    #[test]
    fn audio_slice_clamps_slightly_negative_pts_safely_at_24k() {
        let win = Window::new(0.0, Some(0.5), Some(2.0), MAX_LONG_SECONDS).unwrap();
        let tiny_neg = compute_audio_slice(-1e-11, win, AUDIO_RATE, AUDIO_RATE * 10).unwrap();
        assert!(tiny_neg.start >= 0.0);
        assert_eq!(tiny_neg.skip, 0);
        assert_eq!(tiny_neg.count, AUDIO_RATE / 2);
        assert!(!tiny_neg.truncated);

        // AAC/MP3 编码前导延迟（-0.023s）：24kHz 下应跳过 552 样本并从 >=0.0 开始
        let preroll = compute_audio_slice(-0.023, win, AUDIO_RATE, AUDIO_RATE * 10).unwrap();
        assert!(preroll.start >= 0.0 && preroll.start <= SAMPLE_SECONDS);
        assert_eq!(preroll.skip, 552);
        assert_eq!(preroll.count, AUDIO_RATE / 2);
        assert!(!preroll.truncated);

        assert!(compute_audio_slice(0.6, win, AUDIO_RATE, AUDIO_RATE * 10).is_none());
    }
}
