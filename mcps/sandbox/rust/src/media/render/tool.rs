use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

const DECODERS: &str = concat!(
    "png,mjpeg,webp,h264,hevc,mpeg4,prores,av1,libdav1d,vp8,vp9,",
    "aac,alac,flac,mp3,mp3float,opus,vorbis,",
    "pcm_u8,pcm_s8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,",
    "pcm_s16be,pcm_s24be,pcm_s32be,pcm_f32be,pcm_f64be,pcm_alaw,pcm_mulaw"
);
pub(super) const MAX_PIXELS: u64 = 16_777_216;
pub(super) const STATS_FORMAT: &str = "sandbox_media_pts:{pts}:{tb}";
const STDERR_CAP: u64 = 256 * 1024;
const DEFAULT_DECODE_TIMEOUT_MS: u64 = 20_000;
const MIN_DECODE_TIMEOUT_MS: u64 = 1_000;
const MAX_DECODE_TIMEOUT_MS: u64 = 120_000;

fn decode_timeout() -> Duration {
    let ms = std::env::var("SANDBOX_MEDIA_DECODE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(MIN_DECODE_TIMEOUT_MS, MAX_DECODE_TIMEOUT_MS))
        .unwrap_or(DEFAULT_DECODE_TIMEOUT_MS);
    Duration::from_millis(ms)
}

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
    deadline: Instant,
}

#[derive(Debug)]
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
        let step_timeout = decode_timeout();
        let total_budget = step_timeout.saturating_mul(2).min(Duration::from_secs(25)).max(step_timeout);
        Ok(Self {
            ffmpeg: executable("FFmpeg", "SANDBOX_MEDIA_FFMPEG")?,
            ffprobe: executable("FFprobe", "SANDBOX_MEDIA_FFPROBE")?,
            file,
            demuxer,
            deadline: Instant::now() + total_budget,
        })
    }

    fn remaining_timeout(&self) -> Result<Duration, String> {
        let now = Instant::now();
        if now >= self.deadline {
            return Err("媒体解码总耗时超出上限，请缩短时间范围或减少帧数分段读取".into());
        }
        Ok(self.deadline.saturating_duration_since(now).min(decode_timeout()))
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
        let timeout = self.remaining_timeout()?;
        let mut command = new_command(&self.ffprobe);
        self.input(&mut command)?;
        command.args([
            "-show_entries",
            "format=duration:stream=index,codec_type,width,height,pix_fmt,sample_rate,channels:stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate",
            "-of",
            "json",
        ]);
        capture_with_timeout(command, "FFprobe", 32 * 1024, timeout)?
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
        let timeout = self.remaining_timeout()?;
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
        capture_with_timeout(command, "FFmpeg", size_limit, timeout)
    }

    /// 将精确裁切后的纯净 `s16le` PCM 内存切片经 `pipe:0` 喂给 FFmpeg，
    /// 并通过 `-fd 1 fd:` 输出到受控独占可 seek 临时文件（零源元数据、完整回写 Xing/Info 索引头）。
    pub(super) fn encode_pcm_seekable(
        &self,
        scratch_dir: &Path,
        sample_rate: usize,
        channels: usize,
        pcm: &[u8],
        out_args: &[&str],
        size_limit: usize,
    ) -> Result<Option<Capture>, String> {
        let timeout = self.remaining_timeout()?;
        let mut command = new_command(&self.ffmpeg);
        let rate_str = sample_rate.to_string();
        let ch_str = channels.to_string();
        let fs_cap = size_limit.saturating_add(4096).to_string();
        command.args([
            "-nostats",
            "-xerror",
            "-filter_threads",
            "1",
            "-protocol_whitelist",
            "pipe,fd",
            "-f",
            "s16le",
            "-ar",
            &rate_str,
            "-ac",
            &ch_str,
            "-i",
            "pipe:0",
            "-vn",
            "-sn",
            "-dn",
            "-map_metadata",
            "-1",
            "-threads",
            "1",
        ]);
        command.args(out_args);
        command.args(["-fs", &fs_cap, "-fd", "1", "fd:"]);
        capture_seekable_with_stdin(
            command,
            "FFmpeg",
            scratch_dir,
            pcm.to_vec(),
            size_limit,
            timeout,
        )
    }
}

struct TempFileGuard {
    file: Option<File>,
    path: PathBuf,
}

impl TempFileGuard {
    fn file_mut(&mut self) -> &mut File {
        self.file.as_mut().expect("temp file handle active")
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        // Windows 须先关闭自身句柄再删除临时文件，确保 100% 0 残留
        drop(self.file.take());
        let _ = fs::remove_file(&self.path);
    }
}

fn create_render_temp(scratch_dir: &Path) -> Result<TempFileGuard, String> {
    for _ in 0..4 {
        let path = scratch_dir.join(format!("render-{}.tmp", Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 真正独占访问（try_clone 复制内核句柄对象无需外部共享，防止同沙箱其他代码读写/重命名）
            opts.share_mode(0);
        }
        match opts.open(&path) {
            Ok(file) => {
                return Ok(TempFileGuard {
                    file: Some(file),
                    path,
                });
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("无法创建媒体临时输出文件：{err}")),
        }
    }
    Err("无法创建唯一的媒体临时输出文件".into())
}

fn capture_seekable_with_stdin(
    mut command: Command,
    name: &str,
    scratch_dir: &Path,
    stdin_bytes: Vec<u8>,
    limit: usize,
    timeout: Duration,
) -> Result<Option<Capture>, String> {
    let mut temp = create_render_temp(scratch_dir)?;
    let total_stdin_len = stdin_bytes.len();
    let child_stdout = temp
        .file_mut()
        .try_clone()
        .map_err(|error| format!("无法准备 {name} 输出句柄：{error}"))?;
    let spawned = command
        .stdin(Stdio::piped())
        .stdout(Stdio::from(child_stdout))
        .stderr(Stdio::piped())
        .spawn();
    // 无论 spawn 成败都先释放 Command 中保留的 child_stdout 副本句柄，确保 TempFileGuard::drop 100% 干净删除
    drop(command);
    let mut child = spawned.map_err(|error| format!("无法启动 {name}：{error}"))?;

    let mut stdin = child.stdin.take().expect("piped stdin");
    let feed_in = std::thread::Builder::new().spawn(move || -> io::Result<usize> {
        let mut offset = 0usize;
        while offset < stdin_bytes.len() {
            let end = (offset + 64 * 1024).min(stdin_bytes.len());
            match stdin.write(&stdin_bytes[offset..end]) {
                Ok(0) => break,
                Ok(n) => offset += n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => break,
                Err(err) => return Err(err),
            }
        }
        let _ = stdin.flush();
        Ok(offset)
    });
    let feed_in = match feed_in {
        Ok(feed) => feed,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法写入 {name} 音频输入：{error}"));
        }
    };

    let mut stderr = child.stderr.take().expect("piped stderr");
    let drain_err = std::thread::Builder::new().spawn(move || -> io::Result<Vec<u8>> {
        let mut log = Vec::new();
        stderr.by_ref().take(STDERR_CAP).read_to_end(&mut log)?;
        io::copy(&mut stderr, &mut io::sink())?;
        Ok(log)
    });
    let drain_err = match drain_err {
        Ok(drain) => drain,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = feed_in.join();
            return Err(format!("无法读取 {name} 的解码信息：{error}"));
        }
    };

    let started = Instant::now();
    let mut timed_out = false;
    let mut oversized = false;
    let mut exit_status = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_status = Some(Ok(status));
                break;
            }
            Ok(None) => {
                if temp
                    .file_mut()
                    .metadata()
                    .is_ok_and(|meta| meta.len() > limit as u64)
                {
                    oversized = true;
                    let _ = child.kill();
                    break;
                }
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    break;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                exit_status = Some(Err(error));
                break;
            }
        }
    }

    let status = match exit_status {
        Some(res) => res,
        None => child.wait(),
    };
    let feed_joined = feed_in.join();
    let err_joined = drain_err.join();

    if oversized
        || temp
            .file_mut()
            .metadata()
            .is_ok_and(|meta| meta.len() > limit as u64)
    {
        return Ok(None);
    }
    if timed_out {
        return Err(format!(
            "{name} 编码超时（超过 {}ms），已终止子进程，请缩短时间范围或检查文件",
            timeout.as_millis()
        ));
    }
    let status = status.map_err(|error| format!("无法确认 {name} 的结果：{error}"))?;
    let log = err_joined
        .map_err(|_| format!("读取 {name} 的解码信息失败"))?
        .map_err(|error| format!("无法读取 {name} 的解码信息：{error}"))?;
    if !status.success() {
        let details = String::from_utf8_lossy(&log);
        let reason = if details.contains("Protocol not found")
            || details.contains("Unknown protocol")
            || details.contains("Unrecognized option")
        {
            "请使用支持 fd: 输出与 libmp3lame 的 FFmpeg 9 与 FFprobe"
        } else {
            "音频编码失败或文件已损坏"
        };
        return Err(format!("{name} 无法编码：{reason}"));
    }
    let written = feed_joined
        .map_err(|_| format!("写入 {name} 音频输入线程异常中止"))?
        .map_err(|error| format!("无法完整写入 {name} 音频输入：{error}"))?;
    if written != total_stdin_len {
        return Err(format!(
            "{name} 音频输入写入不完整（已写入 {written}/{total_stdin_len} 字节），已拒绝截断结果"
        ));
    }
    temp.file_mut()
        .rewind()
        .map_err(|error| format!("无法定位 {name} 临时输出：{error}"))?;
    let mut bytes = Vec::new();
    Read::by_ref(temp.file_mut())
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取 {name} 的输出：{error}"))?;
    if bytes.len() > limit {
        return Ok(None);
    }
    Ok(Some(Capture { bytes, log }))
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

fn capture_with_timeout(
    mut command: Command,
    name: &str,
    limit: usize,
    timeout: Duration,
) -> Result<Option<Capture>, String> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 {name}：{error}"))?;
    let mut stderr = child.stderr.take().expect("piped stderr");
    let drain_err = std::thread::Builder::new().spawn(move || -> io::Result<Vec<u8>> {
        let mut log = Vec::new();
        stderr.by_ref().take(STDERR_CAP).read_to_end(&mut log)?;
        io::copy(&mut stderr, &mut io::sink())?;
        Ok(log)
    });
    let drain_err = match drain_err {
        Ok(drain) => drain,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法读取 {name} 的解码信息：{error}"));
        }
    };

    let stdout = child.stdout.take().expect("piped stdout");
    let oversized_flag = Arc::new(AtomicBool::new(false));
    let oversized_writer = Arc::clone(&oversized_flag);
    let read_err_flag = Arc::new(AtomicBool::new(false));
    let read_err_writer = Arc::clone(&read_err_flag);
    let drain_out = std::thread::Builder::new().spawn(move || -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        if let Err(err) = stdout.take(limit as u64 + 1).read_to_end(&mut bytes) {
            read_err_writer.store(true, Ordering::Release);
            return Err(err);
        }
        if bytes.len() > limit {
            oversized_writer.store(true, Ordering::Release);
        }
        Ok(bytes)
    });
    let drain_out = match drain_out {
        Ok(drain) => drain,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = drain_err.join();
            return Err(format!("无法读取 {name} 的输出：{error}"));
        }
    };

    let started = Instant::now();
    let mut timed_out = false;
    let mut exit_status = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_status = Some(Ok(status));
                break;
            }
            Ok(None) => {
                if oversized_flag.load(Ordering::Acquire) || read_err_flag.load(Ordering::Acquire) {
                    let _ = child.kill();
                    break;
                }
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    break;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                exit_status = Some(Err(error));
                break;
            }
        }
    }

    let status = match exit_status {
        Some(res) => res,
        None => child.wait(),
    };
    let out_joined = drain_out.join();
    let err_joined = drain_err.join();

    // 优先检查是否已读满超限（避免读满 limit+1 与 timeout 窄窗口竞态时误报超时丧失降分辨率机会）
    if oversized_flag.load(Ordering::Acquire)
        || matches!(&out_joined, Ok(Ok(buf)) if buf.len() > limit)
    {
        return Ok(None);
    }
    if timed_out {
        return Err(format!(
            "{name} 解码超时（超过 {}ms），已终止子进程，请缩短时间范围或检查文件",
            timeout.as_millis()
        ));
    }
    let bytes = out_joined
        .map_err(|_| format!("读取 {name} 的输出失败"))?
        .map_err(|error| format!("无法读取 {name} 的输出：{error}"))?;
    if bytes.len() > limit {
        return Ok(None);
    }
    let status = status.map_err(|error| format!("无法确认 {name} 的结果：{error}"))?;
    let log = err_joined
        .map_err(|_| format!("读取 {name} 的解码信息失败"))?
        .map_err(|error| format!("无法读取 {name} 的解码信息：{error}"))?;
    if !status.success() {
        let details = String::from_utf8_lossy(&log);
        let reason = if details.contains("max pixel") || details.contains("exceeds the maximum") {
            "图像解码尺寸超过限制"
        } else if details.contains("Unknown encoder")
            || (details.contains("Encoder") && details.contains("not found"))
        {
            "编码器不可用"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn capture_with_timeout_kills_stalled_decoder_and_joins_threads() {
        let mut cmd = Command::new("ping.exe");
        cmd.args(["-n", "6", "127.0.0.1"]);
        let started = Instant::now();
        let err = capture_with_timeout(cmd, "FFmpeg", 1024, Duration::from_millis(250)).unwrap_err();
        let elapsed = started.elapsed();
        assert!(err.contains("解码超时"), "unexpected err: {err}");
        assert!(
            elapsed < Duration::from_secs(2),
            "timeout kill took too long: {elapsed:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn capture_with_timeout_returns_none_and_kills_when_oversized() {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/C", "for /L %i in (1,1,500) do @echo 0123456789ABCDEF0123456789ABCDEF"]);
        let res = capture_with_timeout(cmd, "FFmpeg", 64, Duration::from_secs(5)).unwrap();
        assert!(res.is_none(), "oversized stdout must yield Ok(None)");
    }

    #[cfg(windows)]
    #[test]
    fn capture_seekable_writes_bytes_and_cleans_temp_file_on_success_and_oversize() {
        let dir = std::env::temp_dir().join(format!("sb-seekable-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let mut ok_cmd = Command::new("cmd.exe");
        ok_cmd.args(["/C", "echo hello-seekable"]);
        let res = capture_seekable_with_stdin(
            ok_cmd,
            "FFmpeg",
            &dir,
            Vec::new(),
            1024,
            Duration::from_secs(5),
        )
        .unwrap()
        .unwrap();
        assert!(String::from_utf8_lossy(&res.bytes).contains("hello-seekable"));
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            0,
            "temp file must be removed after success"
        );

        let mut big_cmd = Command::new("cmd.exe");
        big_cmd.args([
            "/C",
            "for /L %i in (1,1,200) do @echo 0123456789ABCDEF0123456789ABCDEF",
        ]);
        let big = capture_seekable_with_stdin(
            big_cmd,
            "FFmpeg",
            &dir,
            Vec::new(),
            64,
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(big.is_none(), "oversized seekable output must return Ok(None)");
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            0,
            "temp file must be removed after oversize"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
