use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const DECODERS: &str = concat!(
    "png,mjpeg,webp,h264,hevc,mpeg4,prores,av1,libdav1d,vp8,vp9,",
    "aac,alac,flac,mp3,mp3float,opus,vorbis,",
    "pcm_u8,pcm_s8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,",
    "pcm_s16be,pcm_s24be,pcm_s32be,pcm_f32be,pcm_f64be,pcm_alaw,pcm_mulaw"
);
pub(super) const MAX_PIXELS: u64 = 16_777_216;
pub(super) const STATS_FORMAT: &str = "sandbox_media_pts:{pts}:{tb}";
const STDERR_CAP: u64 = 256 * 1024;

pub(super) fn demuxer(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(OsStr::to_str)?
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => Some("jpeg_pipe"),
        "png" => Some("png_pipe"),
        "webp" => Some("webp_pipe"),
        "wav" => Some("wav"),
        "mp3" => Some("mp3"),
        "flac" => Some("flac"),
        "m4a" | "mp4" | "mov" => Some("mov"),
        "webm" | "mkv" => Some("matroska"),
        _ => None,
    }
}

fn executable(name: &str, variable: &str) -> Result<PathBuf, String> {
    let Some(path) = std::env::var_os(variable).map(PathBuf::from) else {
        return Err(format!("找不到 {name}，请安装并配置其绝对路径"));
    };
    if !path.is_absolute() || !path.is_file() {
        return Err(format!("{name} 的配置不是可用的绝对文件路径"));
    }
    Ok(path)
}

pub(super) struct Source {
    file: File,
    demuxer: &'static str,
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
}

pub(super) struct Capture {
    pub(super) bytes: Vec<u8>,
    pub(super) log: Vec<u8>,
}

impl Source {
    pub(super) fn open(path: &Path, demuxer: &'static str) -> Result<Self, String> {
        let file = File::open(path).map_err(|error| format!("无法打开本地媒体：{error}"))?;
        let info = file.metadata().map_err(|_| "无法确认打开的媒体文件")?;
        if !info.is_file() || info.len() == 0 || info.len() > super::super::MAX_SOURCE {
            return Err("仅支持非空、大小不超过 512 MiB 的普通文件".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStringExt;
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
            let mut buffer = vec![0u16; 32768];
            let length = unsafe {
                GetFinalPathNameByHandleW(file.as_raw_handle(), buffer.as_mut_ptr(), buffer.len() as u32, 0)
            } as usize;
            if length == 0 || length >= buffer.len()
                || PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length])) != path
            {
                return Err("打开后的媒体位置与选定路径不符，未读取".into());
            }
        }
        Ok(Self {
            ffmpeg: executable("FFmpeg", "SANDBOX_MEDIA_FFMPEG")?,
            ffprobe: executable("FFprobe", "SANDBOX_MEDIA_FFPROBE")?,
            file,
            demuxer,
        })
    }

    fn input(&mut self, command: &mut Command) -> Result<(), String> {
        self.file
            .rewind()
            .map_err(|error| format!("无法定位本地媒体：{error}"))?;
        let file = self
            .file
            .try_clone()
            .map_err(|error| format!("无法准备本地媒体：{error}"))?;
        let max_pixels = MAX_PIXELS.to_string();
        command.stdin(Stdio::from(file)).args([
            "-protocol_whitelist",
            "fd",
            "-codec_whitelist",
            DECODERS,
            "-probesize",
            "4194304",
            "-analyzeduration",
            "4000000",
            "-max_streams",
            "32",
            "-threads",
            "1",
            "-max_pixels",
            &max_pixels,
            "-f",
            self.demuxer,
        ]);
        if self.demuxer == "mov" {
            command.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
        }
        command.args(["-i", "fd:"]);
        Ok(())
    }

    pub(super) fn probe(&mut self) -> Result<Vec<u8>, String> {
        let mut command = new_command(&self.ffprobe);
        self.input(&mut command)?;
        command.args([
            "-show_entries",
            "format=duration:stream=index,codec_type,width,height:stream_disposition=attached_pic",
            "-of",
            "json",
        ]);
        capture(command, "FFprobe", 32 * 1024)?
            .map(|output| output.bytes)
            .ok_or_else(|| "媒体轨道信息超过大小限制".into())
    }

    pub(super) fn decode(
        &mut self,
        seek: Option<f64>,
        input_seconds: Option<f64>,
        args: &[&str],
        size_limit: usize,
    ) -> Result<Option<Capture>, String> {
        let mut command = new_command(&self.ffmpeg);
        command.args([
            "-nostdin",
            "-nostats",
            "-xerror",
            "-filter_threads",
            "1",
            "-copyts",
            "-start_at_zero",
        ]);
        if let Some(start) = seek.filter(|start| *start > 0.0) {
            command.args(["-ss", &format!("{start:.6}")]);
        }
        if let Some(duration) = input_seconds {
            command.args(["-t", &format!("{duration:.6}")]);
        }
        self.input(&mut command)?;
        command.args(args);
        capture(command, "FFmpeg", size_limit)
    }
}

fn new_command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command
        .env_remove("FFREPORT")
        .env("AV_LOG_FORCE_NOCOLOR", "1")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-max_alloc",
            "67108864",
        ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn capture(mut command: Command, name: &str, limit: usize) -> Result<Option<Capture>, String> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 {name}：{error}"))?;
    let mut stderr = child.stderr.take().expect("piped stderr");
    let drain = std::thread::Builder::new().spawn(move || -> io::Result<Vec<u8>> {
        let mut log = Vec::new();
        stderr.by_ref().take(STDERR_CAP).read_to_end(&mut log)?;
        io::copy(&mut stderr, &mut io::sink())?;
        Ok(log)
    });
    let drain = match drain {
        Ok(drain) => drain,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法读取 {name} 的解码信息：{error}"));
        }
    };
    let mut bytes = Vec::new();
    let read_result = child
        .stdout
        .take()
        .expect("piped stdout")
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes);
    let oversized = bytes.len() > limit;
    if oversized || read_result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait();
    let log = drain.join();
    read_result.map_err(|error| format!("无法读取 {name} 的输出：{error}"))?;
    if oversized {
        return Ok(None);
    }
    let status = status.map_err(|error| format!("无法确认 {name} 的结果：{error}"))?;
    let log = log
        .map_err(|_| format!("读取 {name} 的解码信息失败"))?
        .map_err(|error| format!("无法读取 {name} 的解码信息：{error}"))?;
    if !status.success() {
        let details = String::from_utf8_lossy(&log);
        let reason = if details.contains("max pixel") || details.contains("exceeds the maximum") {
            "图像解码尺寸超过限制"
        } else if details.contains("Protocol not found")
            || details.contains("Unknown protocol")
            || details.contains("Unrecognized option 'stats_enc_pre'")
        {
            "请使用支持 fd: 本地输入和编码时间戳的 FFmpeg 9 与 FFprobe"
        } else {
            "文件不是受支持的自包含媒体，或文件已损坏"
        };
        return Err(format!("{name} 无法解码：{reason}"));
    }
    Ok(Some(Capture { bytes, log }))
}

pub(super) fn first_pts(log: &[u8], time_base: &str, ticks_per_second: f64) -> Option<f64> {
    String::from_utf8_lossy(log).lines().find_map(|line| {
        let (ticks, base) = line.strip_prefix("sandbox_media_pts:")?.split_once(':')?;
        let ticks = ticks.parse::<i64>().ok()?;
        if time_base != base {
            return None;
        }
        Some(ticks as f64 / ticks_per_second)
    })
}
