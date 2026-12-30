mod capture;
mod delivery;
mod render;

pub use capture::{is_active_media_dir, is_render_temp_name, Capture};
pub use delivery::{attach, extend_catalog, Media};

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

const MAX_CAPTURE: u64 = 1024 * 1024;
const MAX_SOURCE: u64 = 512 * 1024 * 1024;
const MAX_BLOCKS: usize = 12;
pub(super) const MAX_AUDIO_RAW_BYTES: usize = 520_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Mp3XingInfo {
    pub(super) frames: u32,
    pub(super) sample_rate: u32,
    pub(super) samples_per_frame: u32,
    pub(super) declared_bytes: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RenderBudget {
    pub(super) encode_limit_b64: usize,
    pub(super) wav_remaining_b64: usize,
}

pub(super) fn compute_render_budget(
    reply_budget: usize,
    already_used_bytes: usize,
    share_count: usize,
) -> RenderBudget {
    let clamped_reply = reply_budget.clamp(64 * 1024, 4 * 1024 * 1024);
    let single_cap = if clamped_reply <= 128 * 1024 {
        // 64 KiB 低限下留 ~9 KiB 给文本/元数据/attach 护栏 -> 56,320 B b64 (42,240 B raw)，
        // 刚好容纳 0.85s 24kHz WAV (54,460 B b64)，并把 1.0s/1.25s 精确切为 24kHz 96k MP3 (~16-20 KiB)。
        clamped_reply.saturating_sub(9 * 1024).max(16 * 1024)
    } else {
        clamped_reply
            .saturating_sub(180 * 1024)
            .clamp(64 * 1024, 820 * 1024)
    };
    let wav_cap = if share_count > 1 {
        single_cap / share_count
    } else {
        single_cap
    };
    RenderBudget {
        encode_limit_b64: single_cap,
        wav_remaining_b64: wav_cap.saturating_sub(already_used_bytes),
    }
}

/// 严格校验无 ID3 头的 MPEG Layer III 首帧是否携带合法完整 `Xing`/`Info` 索引，
/// 核对首帧帧长、CRC 偏移、变长区长度、时长上限、声明字节与第二帧同步头，
/// 防止无索引/畸形/截断/时长炸弹 MP3 绕过安全边界或触发下游 Symphonia 按 20 分钟扣减预算（codex#67527）。
pub(super) fn parse_mp3_xing_info(bytes: &[u8]) -> Option<Mp3XingInfo> {
    if bytes.len() < 64 || bytes.len() > MAX_AUDIO_RAW_BYTES || bytes.starts_with(b"ID3") {
        return None;
    }
    if bytes[0] != 0xff || (bytes[1] & 0xe0) != 0xe0 {
        return None;
    }
    let version = (bytes[1] >> 3) & 0x03;
    let layer = (bytes[1] >> 1) & 0x03;
    // version: 00=MPEG2.5, 01=reserved, 10=MPEG2, 11=MPEG1; layer: 01=Layer III
    if version == 0x01 || layer != 0x01 {
        return None;
    }
    let has_crc = (bytes[1] & 0x01) == 0;
    let is_mpeg1 = version == 0x03;
    let bitrate_index = ((bytes[2] >> 4) & 0x0f) as usize;
    let sr_index = ((bytes[2] >> 2) & 0x03) as usize;
    let padding = ((bytes[2] >> 1) & 0x01) as usize;
    if bitrate_index == 0 || bitrate_index == 15 || sr_index == 3 {
        return None;
    }
    const MPEG1_L3_BITRATES: [usize; 15] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
    ];
    const MPEG2_L3_BITRATES: [usize; 15] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
    ];
    let bitrate_bps = if is_mpeg1 {
        MPEG1_L3_BITRATES[bitrate_index]
    } else {
        MPEG2_L3_BITRATES[bitrate_index]
    } * 1000;
    let sample_rate: u32 = match (version, sr_index) {
        (0x03, 0) => 44_100,
        (0x03, 1) => 48_000,
        (0x03, 2) => 32_000,
        (0x02, 0) => 22_050,
        (0x02, 1) => 24_000,
        (0x02, 2) => 16_000,
        (0x00, 0) => 11_025,
        (0x00, 1) => 12_000,
        (0x00, 2) => 8_000,
        _ => return None,
    };
    let samples_per_frame: u32 = if is_mpeg1 { 1152 } else { 576 };
    let coeff = if is_mpeg1 { 144 } else { 72 };
    let first_frame_len = (coeff * bitrate_bps / sample_rate as usize) + padding;
    // 至少包含完整首帧 + 第二帧 4 字节头
    if first_frame_len < 36 || bytes.len() < first_frame_len + 4 {
        return None;
    }

    let channel_mode = (bytes[3] >> 6) & 0x03;
    let is_mono = channel_mode == 0x03;
    let side_info_len = match (is_mpeg1, is_mono) {
        (true, true) => 17,
        (true, false) => 32,
        (false, true) => 9,
        (false, false) => 17,
    };
    let xing_offset = 4 + if has_crc { 2 } else { 0 } + side_info_len;
    if xing_offset + 16 > first_frame_len {
        return None;
    }
    let tag = &bytes[xing_offset..xing_offset + 4];
    if tag != b"Xing" && tag != b"Info" {
        return None;
    }
    let flags = u32::from_be_bytes([
        bytes[xing_offset + 4],
        bytes[xing_offset + 5],
        bytes[xing_offset + 6],
        bytes[xing_offset + 7],
    ]);
    // 强制同时携带 FRAMES_FLAG (0x01) 与 BYTES_FLAG (0x02)
    if (flags & 0x03) != 0x03 {
        return None;
    }
    let mut xing_min_len = 8 + 4 + 4;
    if (flags & 0x04) != 0 {
        xing_min_len += 100; // TOC_FLAG
    }
    if (flags & 0x08) != 0 {
        xing_min_len += 4; // QUALITY_FLAG
    }
    if xing_offset + xing_min_len > first_frame_len {
        return None;
    }
    let frames = u32::from_be_bytes([
        bytes[xing_offset + 8],
        bytes[xing_offset + 9],
        bytes[xing_offset + 10],
        bytes[xing_offset + 11],
    ]);
    // 防止 0 帧或恶意超大帧数时长炸弹（最多 35 秒含编解码延迟余量）
    let total_samples = (frames as u64).checked_mul(samples_per_frame as u64)?;
    if frames == 0 || total_samples > (sample_rate as u64) * 35 {
        return None;
    }
    let declared_bytes = u32::from_be_bytes([
        bytes[xing_offset + 12],
        bytes[xing_offset + 13],
        bytes[xing_offset + 14],
        bytes[xing_offset + 15],
    ]) as usize;
    // 文件实际长度绝不可短于声明长度，也不允许超出超过一个首帧（防截断残缺或伪造填充）
    if declared_bytes < first_frame_len
        || declared_bytes > bytes.len()
        || bytes.len() - declared_bytes > first_frame_len
    {
        return None;
    }
    // 遍历首帧之后的全部 MPEG 音频帧链：
    // 1) 逐帧核对 sync / 同版本 / 同 Layer III / 同采样率 / 合法码率与帧边界不越界；
    // 2) 防止恶意脚本低报 Xing.frames 偷渡长音频、高报虚帧数或尾部夹带垃圾字节。
    let mut pos = first_frame_len;
    let mut actual_frames: u32 = 0;
    let max_allowed_frames = ((sample_rate as u64) * 35) / (samples_per_frame as u64);
    while pos < bytes.len() {
        if pos + 4 > bytes.len() {
            return None;
        }
        let f0 = bytes[pos];
        let f1 = bytes[pos + 1];
        let f2 = bytes[pos + 2];
        if f0 != 0xff || (f1 & 0xfe) != (bytes[1] & 0xfe) {
            return None;
        }
        let br_i = ((f2 >> 4) & 0x0f) as usize;
        let sr_i = ((f2 >> 2) & 0x03) as usize;
        let pad_i = ((f2 >> 1) & 0x01) as usize;
        if br_i == 0 || br_i == 15 || sr_i != sr_index {
            return None;
        }
        let frame_br_bps = if is_mpeg1 {
            MPEG1_L3_BITRATES[br_i]
        } else {
            MPEG2_L3_BITRATES[br_i]
        } * 1000;
        let flen = (coeff * frame_br_bps / sample_rate as usize) + pad_i;
        if flen < 24 || pos + flen > bytes.len() {
            return None;
        }
        actual_frames = actual_frames.checked_add(1)?;
        if actual_frames as u64 > max_allowed_frames {
            return None;
        }
        pos += flen;
    }
    if actual_frames == 0 || pos != bytes.len() {
        return None;
    }
    // Xing.frames 须与实际音频帧数一致（兼容极少数把 Xing 帧计入 frames 的编码器允许 +1）
    if actual_frames != frames && actual_frames.saturating_add(1) != frames {
        return None;
    }
    Some(Mp3XingInfo {
        frames,
        sample_rate,
        samples_per_frame,
        declared_bytes,
    })
}

pub(super) fn validate_mp3_xing_info(bytes: &[u8]) -> bool {
    parse_mp3_xing_info(bytes).is_some()
}

pub fn requested(code: Option<&str>, command: Option<&str>) -> bool {
    let head = code
        .or(command)
        .unwrap_or_default()
        .trim_start_matches('\u{feff}')
        .lines()
        .next()
        .unwrap_or_default()
        .trim();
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
        || path.components().any(|component| {
            matches!(component, Component::Normal(name) if name.to_string_lossy().contains(':'))
        })
    {
        return Err("请指定工作目录内的本地普通媒体文件，不支持网址、网络共享或设备。".into());
    }
    let root = root.canonicalize().map_err(|_| "无法访问工作目录")?;
    let full = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|_| "当前目录不可用")?
            .join(path)
    };
    let normalized = full
        .canonicalize()
        .map_err(|_| "找不到媒体文件或没有读取权限")?;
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
    input
        .parse::<f64>()
        .ok()
        .filter(|time| (0.0..=86400.0).contains(time))
        .ok_or_else(|| "时间必须为 0～86400 之间的有限秒数。".into())
}

fn emit(args: &[String]) -> Result<(), String> {
    if !(2..=6).contains(&args.len()) || !matches!(args[0].as_str(), "image" | "audio" | "video") {
        return Err(
            "用法：--emit-media image|audio|video 文件 [起点秒 [终点秒 [帧数 [auto|wav|mp3]]]]"
                .into(),
        );
    }
    let root = std::env::var_os("SANDBOX_MEDIA_ROOT").ok_or("请先启用 media:true")?;
    let output = std::env::var_os("SANDBOX_MEDIA_OUTPUT").ok_or("媒体输出未启用")?;
    let output_path = PathBuf::from(&output);
    let scratch_dir = output_path
        .parent()
        .filter(|p| p.is_dir())
        .ok_or("媒体临时目录不可用")?;
    let start = args
        .get(2)
        .filter(|arg| !arg.is_empty())
        .map(|arg| seconds(arg))
        .transpose()?
        .unwrap_or(0.0);
    let end = args
        .get(3)
        .filter(|arg| !arg.is_empty())
        .map(|arg| seconds(arg))
        .transpose()?;
    if end.is_some_and(|time| time <= start) {
        return Err("终点必须晚于起点。".into());
    }
    let frames = args
        .get(4)
        .filter(|arg| !arg.is_empty())
        .map(|arg| {
            arg.parse::<usize>()
                .ok()
                .filter(|count| *count <= 4)
                .ok_or("视频帧数必须为 0～4 的整数。")
        })
        .transpose()?
        .unwrap_or(3);
    let audio_format = render::AudioFormat::parse(args.get(5).map(String::as_str))?;
    let path = source_path(Path::new(&root), &args[1])?;
    let reply_budget = std::env::var("SANDBOX_MEDIA_BUDGET_BYTES")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(MAX_CAPTURE as usize);
    let share_count = std::env::var("SANDBOX_MEDIA_SHARE_COUNT")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, MAX_BLOCKS);
    let already_used = std::fs::metadata(&output_path)
        .map(|m| m.len().min(usize::MAX as u64) as usize)
        .unwrap_or(0);
    let budget = compute_render_budget(reply_budget, already_used, share_count);
    let mut items = render::render(
        &args[0],
        &path,
        start,
        end,
        frames,
        audio_format,
        budget,
        scratch_dir,
    )?;
    if items.is_empty() || items.len() > 5 {
        return Err("没有取得有效的媒体片段，请核对文件及起止时间。".into());
    }
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .take(120)
        .collect::<String>();
    for item in &mut items {
        item["source"] = serde_json::Value::String(name.clone());
        item["origin"] = serde_json::json!(&path);
    }
    let mut bytes = serde_json::to_vec(&items).map_err(|_| "媒体编码失败")?;
    bytes.push(b'\n');
    let mut file = OpenOptions::new()
        .read(true)
        .append(true)
        .open(&output_path)
        .map_err(|_| "无法打开本次媒体输出")?;
    file.lock().map_err(|_| "无法锁定本次媒体输出")?;
    let size = file.metadata().map_err(|_| "无法读取本次媒体长度")?.len();
    if size.saturating_add(bytes.len() as u64) > MAX_CAPTURE - 128 {
        // 合法媒体因多次累计超过 1 MiB 捕获缓冲时，写入专用超额标记 `>` 并正常退出（exit 0），
        // 防止中断用户脚本后续代码；由 attach() 保留已有片段并明示省略。
        if size > 0 {
            if size + 2 <= MAX_CAPTURE {
                let _ = file.write_all(b">\n");
            }
            return Ok(());
        }
        return Err("单次媒体合计超过 1 MiB，请缩短时间、减少帧数或分次读取。".into());
    }
    file.write_all(&bytes)
        .map_err(|_| "无法完整写入媒体片段".into())
}

pub fn run(args: &[String]) -> i32 {
    match emit(args) {
        Ok(()) => 0,
        Err(message) => {
            if let Some(output) = std::env::var_os("SANDBOX_MEDIA_OUTPUT") {
                if let Ok(mut file) = OpenOptions::new().read(true).append(true).open(output) {
                    if file.lock().is_ok()
                        && file
                            .metadata()
                            .is_ok_and(|info| info.len() + 2 <= MAX_CAPTURE)
                    {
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
        assert!(requested(
            Some("\u{feff}# sandbox:media\r\nimport sandbox"),
            None
        ));
        assert!(requested(
            Some("// sandbox:media\nsandbox.emitImage('a.png')"),
            None
        ));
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
        assert!(
            source_path(root, &root.join("..").join("README.md").to_string_lossy()).is_err()
        );
    }

    #[test]
    fn validate_mp3_xing_info_enforces_header_and_rejects_id3_or_headless() {
        // 合法 MPEG-2 Layer III mono 96kbps @ 24kHz:
        // version=10, layer=01, no-CRC -> 0xFF 0xF3; br_idx=10(96k), sr_idx=1(24k), pad=0 -> 0xA4; mono -> 0xC0
        // 首帧长 = 72 * 96000 / 24000 = 288 B；首帧 Xing + 1 个真实音频帧 = 576 B；xing_offset = 4 + 9 = 13
        let mut valid = vec![0u8; 576];
        valid[0] = 0xff;
        valid[1] = 0xf3;
        valid[2] = 0xa4;
        valid[3] = 0xc0;
        valid[13..17].copy_from_slice(b"Info");
        valid[17..21].copy_from_slice(&0x03u32.to_be_bytes()); // FRAMES + BYTES
        valid[21..25].copy_from_slice(&1u32.to_be_bytes());
        let valid_len = valid.len() as u32;
        valid[25..29].copy_from_slice(&valid_len.to_be_bytes());
        // 第二帧同步头（位于 offset 288，整帧 288 B）
        valid[288] = 0xff;
        valid[289] = 0xf3;
        valid[290] = 0xa4;
        valid[291] = 0xc0;
        assert!(validate_mp3_xing_info(&valid));

        // 虚报高 frames（实际仅 1 音频帧却宣称 12 帧）必须拒绝
        let mut inflated_frames = valid.clone();
        inflated_frames[21..25].copy_from_slice(&12u32.to_be_bytes());
        assert!(!validate_mp3_xing_info(&inflated_frames));

        // 低报 frames 偷渡多帧长音频（实际 3 音频帧却宣称 1 帧）必须拒绝
        let mut smuggled = vec![0u8; 288 * 4];
        smuggled[..576].copy_from_slice(&valid);
        let smuggled_len = smuggled.len() as u32;
        smuggled[25..29].copy_from_slice(&smuggled_len.to_be_bytes());
        for frame_idx in 2..4 {
            let off = frame_idx * 288;
            smuggled[off..off + 4].copy_from_slice(&[0xff, 0xf3, 0xa4, 0xc0]);
        }
        assert!(!validate_mp3_xing_info(&smuggled));

        // 尾部夹带垃圾字节（破坏帧边界）必须拒绝
        let mut trailing_junk = valid.clone();
        trailing_junk.extend_from_slice(&[0xaa; 32]);
        let junk_len = trailing_junk.len() as u32;
        trailing_junk[25..29].copy_from_slice(&junk_len.to_be_bytes());
        assert!(!validate_mp3_xing_info(&trailing_junk));

        // 缺 Xing/Info 头必须拒绝
        let mut headless = valid.clone();
        headless[13..17].copy_from_slice(b"\0\0\0\0");
        assert!(!validate_mp3_xing_info(&headless));

        // 含 ID3 头必须拒绝
        let mut with_id3 = b"ID3\x03\x00".to_vec();
        with_id3.extend_from_slice(&valid);
        assert!(!validate_mp3_xing_info(&with_id3));

        // 0 帧必须拒绝
        let mut zero_frames = valid.clone();
        zero_frames[21..25].copy_from_slice(&0u32.to_be_bytes());
        assert!(!validate_mp3_xing_info(&zero_frames));

        // 恶意时长炸弹帧数必须拒绝
        let mut bomb_frames = valid.clone();
        bomb_frames[21..25].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(!validate_mp3_xing_info(&bomb_frames));

        // 非法 bitrate_index=15 或 sr_index=3 必须拒绝
        let mut bad_hdr = valid.clone();
        bad_hdr[2] = 0xfc;
        assert!(!validate_mp3_xing_info(&bad_hdr));

        // 首帧截断不完整（仅 160B < 288B）必须拒绝
        assert!(!validate_mp3_xing_info(&valid[..160]));

        // 缺第二帧同步字必须拒绝
        let mut no_second_sync = valid.clone();
        no_second_sync[288] = 0x00;
        assert!(!validate_mp3_xing_info(&no_second_sync));

        // 声明字节大于实际字节（哪怕截断 1 字节）必须拒绝
        let mut truncated = valid.clone();
        truncated.pop();
        assert!(!validate_mp3_xing_info(&truncated));

        // 缺 BYTES_FLAG 必须拒绝
        let mut no_bytes_flag = valid.clone();
        no_bytes_flag[17..21].copy_from_slice(&0x01u32.to_be_bytes());
        assert!(!validate_mp3_xing_info(&no_bytes_flag));

        // 带 CRC (protection_bit=0 -> 0xF2) 时偏移为 4+2+9=15
        let mut crc_valid = vec![0u8; 576];
        crc_valid[0] = 0xff;
        crc_valid[1] = 0xf2;
        crc_valid[2] = 0xa4;
        crc_valid[3] = 0xc0;
        crc_valid[15..19].copy_from_slice(b"Xing");
        crc_valid[19..23].copy_from_slice(&0x03u32.to_be_bytes());
        crc_valid[23..27].copy_from_slice(&1u32.to_be_bytes());
        crc_valid[27..31].copy_from_slice(&576u32.to_be_bytes());
        crc_valid[288] = 0xff;
        crc_valid[289] = 0xf2;
        crc_valid[290] = 0xa4;
        crc_valid[291] = 0xc0;
        assert!(validate_mp3_xing_info(&crc_valid));

        // 动态预算边界核验：64 KiB 下 0.85s WAV 可放，1.0s/1.25s 超单块上限自动切 MP3；
        // batch 3×6s / 5×4s 按媒体子项数均分 WAV 偏好上限但不压死单块 encode_limit
        let low = compute_render_budget(65_536, 0, 1);
        assert_eq!(low.encode_limit_b64, 56_320);
        assert!(54_460 <= low.wav_remaining_b64); // 0.85s 24k WAV b64
        assert!(64_060 > low.wav_remaining_b64); // 1.0s 24k WAV b64
        let batch3 = compute_render_budget(1024 * 1024, 0, 3);
        assert_eq!(batch3.encode_limit_b64, 820 * 1024);
        assert!(384 * 1024 > batch3.wav_remaining_b64); // 6s 24k WAV 切 MP3 保全 3 块
        let batch5 = compute_render_budget(1024 * 1024, 0, 5);
        assert!(256 * 1024 > batch5.wav_remaining_b64); // 4s 24k WAV 切 MP3 保全 5 块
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
            assert!(
                is_forbidden_windows_path(forbidden),
                "should reject {forbidden}"
            );
            assert!(
                source_path(root, forbidden).is_err(),
                "source_path should reject {forbidden}"
            );
        }
        let ads_extended = format!("{extended}:hidden");
        assert!(source_path(root, &ads_extended).is_err());
    }
}
