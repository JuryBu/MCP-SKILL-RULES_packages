mod tool;

use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

use self::tool::{first_pts, Source, MAX_PIXELS, STATS_FORMAT};

const ENCODED_LIMIT: usize = 700 * 1024;
const MAX_SECONDS: f64 = 10.0;
const MAX_TIMESTAMP: f64 = 86_400.0;
const AUDIO_RATE: usize = 16_000;
const MAX_PCM_BYTES: usize = AUDIO_RATE * 10 * 2;
const SAMPLE_SECONDS: f64 = 1.0 / AUDIO_RATE as f64;
const AUDIO_TIME_BASE: &str = "1/16000";
const IMAGE_TIME_BASE: &str = "1/1000000";
const AUDIO_PREROLL_SECONDS: f64 = 1.0;
const AUDIO_READ_MARGIN_SECONDS: f64 = 0.25;

pub(super) fn render(
    kind: &str,
    path: &Path,
    start: f64,
    end: Option<f64>,
    frames: usize,
) -> Result<Vec<Value>, String> {
    let demuxer = tool::demuxer(path).ok_or_else(|| {
        "不支持这种本地媒体格式：请使用 WAV、MP3、FLAC、M4A、MP4、WebM、MOV、PNG、JPEG 或 WebP"
            .to_owned()
    })?;
    let static_image = matches!(demuxer, "png_pipe" | "jpeg_pipe" | "webp_pipe");
    if static_image != (kind == "image") {
        return Err("文件格式与请求的媒体类型不匹配".into());
    }
    let mut source = Source::open(path, demuxer)?;
    let info = MediaInfo::read(&mut source)?;
    if static_image {
        let video = info.video.ok_or("文件里没有可用的图像")?;
        video.check_size()?;
        let mime = if demuxer == "jpeg_pipe" {
            "image/jpeg"
        } else {
            "image/png"
        };
        return picture(
            &mut source,
            video.index,
            None,
            mime,
            raw_budget(ENCODED_LIMIT),
        )?
        .map(|mut image| {
            image["staticImage"] = json!(true);
            vec![image]
        })
        .ok_or_else(|| "无法在输出大小限制内读取这张图片".into());
    }

    let window = Window::new(start, end, info.duration)?;
    if kind == "audio" {
        let index = info.audio.ok_or("文件里没有音轨")?;
        return sound(&mut source, index, window)?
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
        .map(|index| sound(&mut source, index, window))
        .transpose()?
        .flatten();
    let mut remaining = ENCODED_LIMIT;
    let silent = audio.is_none();
    if let Some(audio) = audio {
        remaining -= encoded_bytes(&audio);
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
        let limit = raw_budget(remaining / (frames - slot));
        let Some(mut item) = picture(&mut source, video.index, Some(target), "image/jpeg", limit)?
        else {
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
        remaining -= encoded_bytes(&item);
        emitted_frames += 1;
        output.push(item);
    }
    if output.is_empty() {
        return Err("所选时间段没有可用画面或声音，或画面超过输出大小限制".into());
    }
    if window.truncated || emitted_frames < frames {
        for item in &mut output {
            item["truncated"] = json!(true);
        }
    }
    Ok(output)
}

struct PictureStream {
    index: u64,
    width: u64,
    height: u64,
}

impl PictureStream {
    fn check_size(&self) -> Result<(), String> {
        if self.width == 0 || self.height == 0 {
            return Err("无法确认画面尺寸".into());
        }
        if self.width > 8192 || self.height > 8192 || self.width * self.height > MAX_PIXELS {
            return Err("画面超过解码尺寸限制：单边不能超过 8192 像素，总像素不能超过 16,777,216。".into());
        }
        Ok(())
    }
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
    fn new(start: f64, requested_end: Option<f64>, duration: Option<f64>) -> Result<Self, String> {
        if duration.is_some_and(|duration| start >= duration) {
            return Err("起始时间已到达或超过媒体末尾".into());
        }
        let limit = (start + MAX_SECONDS).min(MAX_TIMESTAMP);
        let end = requested_end
            .unwrap_or(f64::INFINITY)
            .min(duration.unwrap_or(f64::INFINITY))
            .min(limit);
        if end <= start {
            return Err("所选时间段太短或超出媒体范围".into());
        }
        let truncated = requested_end
            .or(duration)
            .map_or(true, |requested_end| end < requested_end);
        Ok(Self {
            start,
            end,
            truncated,
        })
    }
}

fn picture(
    source: &mut Source,
    index: u64,
    target: Option<f64>,
    mime: &str,
    limit: usize,
) -> Result<Option<Value>, String> {
    let map = format!("0:{index}");
    let bounds = if target.is_some() {
        [640, 416, 256]
    } else {
        [1280, 640, 320]
    };
    for (attempt, side) in bounds.into_iter().enumerate() {
        let ratio = format!("min(1,min({side}/iw,{side}/ih))");
        let scale =
            format!("scale=w='max(1,trunc(iw*{ratio}))':h='max(1,trunc(ih*{ratio}))',setsar=1");
        let mut args = vec![
            "-map",
            &map,
            "-an",
            "-sn",
            "-dn",
            "-map_metadata",
            "-1",
            "-vf",
            &scale,
            "-frames:v",
            "1",
            "-threads",
            "1",
        ];
        if target.is_some() {
            args.extend([
                "-fps_mode",
                "passthrough",
                "-enc_time_base",
                IMAGE_TIME_BASE,
                "-stats_enc_pre",
                "pipe:2",
                "-stats_enc_pre_fmt",
                STATS_FORMAT,
            ]);
        }
        if mime == "image/png" {
            args.extend(["-c:v", "png", "-pix_fmt", "rgba"]);
        } else {
            args.extend(["-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-q:v", "5"]);
        }
        args.extend(["-f", "image2pipe", "pipe:1"]);
        let Some(capture) = source.decode(target, None, &args, limit)? else {
            continue;
        };
        if capture.bytes.is_empty() {
            return Ok(None);
        }
        let timestamp = if target.is_some() {
            first_pts(&capture.log, IMAGE_TIME_BASE, 1_000_000.0).ok_or("无法确认视频帧的时间")?
        } else {
            0.0
        };
        return Ok(Some(part(
            "image",
            mime,
            &capture.bytes,
            timestamp,
            timestamp,
            attempt > 0,
        )));
    }
    Ok(None)
}

fn sound(source: &mut Source, index: u64, window: Window) -> Result<Option<Value>, String> {
    let map = format!("0:{index}");
    let seek = (window.start - AUDIO_PREROLL_SECONDS).max(0.0);
    let read_seconds = window.end - seek + AUDIO_READ_MARGIN_SECONDS;
    let filter = format!(
        "atrim=start={:.6}:end={:.6},aresample=16000:async=1:min_hard_comp=0.0000625,\
aformat=sample_fmts=s16:channel_layouts=mono,asetnsamples=n=1024:p=0",
        window.start, window.end
    );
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
            MAX_PCM_BYTES + 2048,
        )?
        .ok_or("声音片段超过输出大小限制")?;
    if capture.bytes.is_empty() {
        return Ok(None);
    }
    let pts = first_pts(&capture.log, AUDIO_TIME_BASE, AUDIO_RATE as f64)
        .ok_or("无法确认声音片段的时间")?;
    let Some(slice) = compute_audio_slice(pts, window, capture.bytes.len() / 2) else {
        return Ok(None);
    };
    let wav = pcm_wav(&capture.bytes[slice.skip * 2..(slice.skip + slice.count) * 2]);
    Ok(Some(part(
        "audio",
        "audio/wav",
        &wav,
        slice.start,
        slice.end,
        slice.truncated,
    )))
}

#[derive(Debug, PartialEq)]
struct AudioSlice {
    skip: usize,
    count: usize,
    start: f64,
    end: f64,
    truncated: bool,
}

fn compute_audio_slice(pts: f64, window: Window, total_samples: usize) -> Option<AudioSlice> {
    if !pts.is_finite() || total_samples == 0 {
        return None;
    }
    let target_start = window.start.max(0.0);
    let raw_skip = ((target_start - pts) * AUDIO_RATE as f64 - 1e-6).max(0.0).ceil() as usize;
    let skip = raw_skip.min(total_samples);
    let start = (pts + skip as f64 * SAMPLE_SECONDS).max(0.0);
    if start >= window.end {
        return None;
    }
    let count = ((window.end - start) * AUDIO_RATE as f64 + 1e-6)
        .max(0.0)
        .floor() as usize;
    let count = count.min(AUDIO_RATE * 10).min(total_samples - skip);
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
    fn window_intersects_requested_time_duration_and_ten_second_cap() {
        let complete = Window::new(1.0, Some(3.0), Some(7.0)).unwrap();
        assert_eq!((complete.start, complete.end), (1.0, 3.0));
        assert!(!complete.truncated);

        let capped = Window::new(1.0, Some(19.0), Some(30.0)).unwrap();
        assert_eq!(capped.end, 11.0);
        assert!(capped.truncated);

        let at_eof = Window::new(1.0, Some(19.0), Some(6.0)).unwrap();
        assert_eq!(at_eof.end, 6.0);
        assert!(at_eof.truncated);
        assert!(Window::new(6.0, None, Some(6.0)).is_err());

        let unknown = Window::new(85_999.0, None, None).unwrap();
        assert_eq!(unknown.end, 86_009.0);
        assert!(unknown.truncated);
        assert_eq!(Window::new(86_398.0, None, None).unwrap().end, 86_400.0);
    }

    #[test]
    fn wav_sizes_describe_the_actual_pcm() {
        let pcm = [0x00, 0x80, 0xff, 0x7f, 0x42, 0x00];
        let wav = pcm_wav(&pcm);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize,
            wav.len() - 8
        );
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(&wav[20..24], &[1, 0, 1, 0]);
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 16_000);
        assert_eq!(&wav[34..40], b"\x10\x00data");
        assert_eq!(
            u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize,
            pcm.len()
        );
        assert_eq!(&wav[44..], &pcm);
    }

    #[test]
    fn four_frames_can_share_one_full_audio_budget() {
        let audio = part(
            "audio",
            "audio/wav",
            &vec![0; 44 + MAX_PCM_BYTES],
            0.0,
            10.0,
            false,
        );
        let remaining = ENCODED_LIMIT - encoded_bytes(&audio);
        let frame_limit = raw_budget(remaining / 4);
        let frame = part(
            "image",
            "image/jpeg",
            &vec![0; frame_limit],
            0.0,
            0.0,
            false,
        );
        assert!(encoded_bytes(&audio) + 4 * encoded_bytes(&frame) <= ENCODED_LIMIT);
        assert!(!audio["data"].as_str().unwrap().starts_with("data:"));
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
                {"index": 2, "codec_type": "video", "width": 3800, "height": 2400},
                {"index": 3, "codec_type": "audio"}
            ],
            "format": {"duration": "7.3"}
        }"#;
        let info = MediaInfo::from_probe(probe).unwrap();
        assert_eq!(info.duration, Some(7.3));
        assert_eq!(info.audio, Some(1));
        let video = info.video.unwrap();
        assert_eq!(video.index, 2);
        assert!(video.check_size().is_ok());
        assert!(PictureStream {
            index: 0,
            width: 7680,
            height: 4320
        }
        .check_size()
        .is_err());
    }

    #[test]
    fn timestamp_comes_from_the_encoder_time_base() {
        let log =
            b"irrelevant pts:20\r\nsandbox_media_pts:1:1/25\r\nsandbox_media_pts:6720:1/16000\r\n";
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
    fn audio_slice_clamps_slightly_negative_pts_safely() {
        let win = Window::new(0.0, Some(0.5), Some(2.0)).unwrap();
        // 微负浮点首帧 PTS：原逻辑会产出 start=-1e-11 导致 Preview::valid() 拒绝整段音频
        let tiny_neg = compute_audio_slice(-1e-11, win, AUDIO_RATE).unwrap();
        assert!(tiny_neg.start >= 0.0);
        assert_eq!(tiny_neg.skip, 0);
        assert_eq!(tiny_neg.count, AUDIO_RATE / 2);
        assert!(!tiny_neg.truncated);

        // AAC/MP3 编码前导延迟（-0.023s）：应精确跳过负区间并从 >=0.0 开始
        let preroll = compute_audio_slice(-0.023, win, AUDIO_RATE).unwrap();
        assert!(preroll.start >= 0.0 && preroll.start <= SAMPLE_SECONDS);
        assert_eq!(preroll.skip, 368);
        assert_eq!(preroll.count, AUDIO_RATE / 2);
        assert!(!preroll.truncated);

        // PTS 晚于窗口终点时返回 None
        assert!(compute_audio_slice(0.6, win, AUDIO_RATE).is_none());
    }
}
