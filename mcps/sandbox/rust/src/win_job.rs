//! 原生 Win32 Job Object 执行器与系统内存水位监控（替代 C#/.NET 4.8 windows-job-runner.exe）。
//!
//! 包含三部分能力：
//! 1. `query_system_memory_sample()` & `start_in_process_monitor(...)`：进程内零子进程 500ms 实时水位采样。
//! 2. `run_monitor_system_cli(args)`：兼容旧 `--monitor-system --interval-ms <ms>` CLI 输出 NDJSON。
//! 3. `run_job_runner_cli(args)`：轻量 Rust 自调用 `--job-runner` 模式（建 Job Object + IOCP + CREATE_SUSPENDED
//!    + control-file 取消 + 原子写 metadata JSON + ActiveProcesses==0 退出确认），彻底消除 .NET CLR 内存开销
//!    并天然杜绝多线程父进程 CreateProcess 继承匿名管道死锁。

use anyhow::{anyhow, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMemorySample {
    pub physical_total_mb: u64,
    pub physical_available_mb: u64,
    pub commit_limit_mb: u64,
    pub commit_available_mb: u64,
    pub high_memory: bool,
    pub low_memory: bool,
    pub observed_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRunnerMetadata {
    pub peak_memory_bytes: u64,
    pub memory_limit_hit: bool,
    pub child_exit_code: Option<u32>,
    pub command_started: bool,
    pub start_error_type: Option<String>,
    pub start_error_code: Option<i32>,
    pub terminal_confirmed: bool,
    pub active_processes_at_release: Option<u32>,
    pub cleanup_state: String,
    pub cancel_requested: bool,
    pub cleanup_error_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_entered_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_resumed_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_to_child_resume_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_run_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_cleanup_ms: Option<u64>,
}

impl JobRunnerMetadata {
    pub fn is_final_record(&self) -> bool {
        self.child_exit_code.is_some() || self.start_error_type.is_some() || self.terminal_confirmed
    }
}

fn final_record_path(path: &Path) -> Option<PathBuf> {
    path.file_name()?
        .to_str()?
        .starts_with("sandbox-job-")
        .then(|| path.with_added_extension("final"))
}

pub fn cleanup_temp_job(meta_path: &Path, ctrl_path: &Path) {
    let _ = std::fs::remove_file(meta_path);
    let _ = std::fs::remove_file(ctrl_path);
    if let Some(staged) = final_record_path(meta_path) {
        let _ = std::fs::remove_file(staged);
    }
}

/// 构造调用本二进制 `--job-runner` 模式的命令行参数（供 `exec`、`session`、`launch`、`codex` 复用）。
pub fn build_job_runner_args(
    memory_mb: u64,
    metadata_path: &Path,
    control_file_path: Option<&Path>,
    cwd: Option<&Path>,
    shell_command_utf8: Option<&str>,
    command_and_args: Option<(&str, &[String])>,
) -> Vec<String> {
    let mut args = vec![
        "--job-runner".to_string(),
        "--memory-mb".to_string(),
        memory_mb.max(16).to_string(),
        "--metadata".to_string(),
        metadata_path.to_string_lossy().to_string(),
    ];
    if let Some(cf) = control_file_path {
        args.push("--control-file".to_string());
        args.push(cf.to_string_lossy().to_string());
    }
    if let Some(dir) = cwd {
        args.push("--cwd".to_string());
        args.push(dir.to_string_lossy().to_string());
    }
    if let Some(shell_cmd) = shell_command_utf8 {
        let encoded = base64::engine::general_purpose::STANDARD.encode(shell_cmd.as_bytes());
        args.push("--shell-base64".to_string());
        args.push(encoded);
    } else if let Some((exe, rest)) = command_and_args {
        args.push("--".to_string());
        args.push(exe.to_string());
        args.extend(rest.iter().cloned());
    }
    args
}

pub fn now_epoch_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, SetHandleInformation, BOOL, HANDLE, HANDLE_FLAG_INHERIT,
        INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use once_cell::sync::OnceCell;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectAssociateCompletionPortInformation,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_JOB_MEMORY,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };
    const JOB_OBJECT_MSG_JOB_MEMORY_LIMIT: u32 = 10;

    struct SendHandle(HANDLE);
    unsafe impl Send for SendHandle {}
    unsafe impl Sync for SendHandle {}

    static PARENT_JOB_TREE: OnceCell<SendHandle> = OnceCell::new();
    static PARENT_JOB_SELF_ONLY: OnceCell<SendHandle> = OnceCell::new();

    unsafe fn create_kill_on_close_job(flags: u32) -> Option<SendHandle> {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = flags;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const _) as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            return None;
        }
        Some(SendHandle(job))
    }

    /// 仅在 MCP 主进程启动路径调用（绝不在子命令分支调用）：
    /// 清除本进程标准输入/输出/错误句柄的 `HANDLE_FLAG_INHERIT` 标志，
    /// 彻底杜绝任何子进程或脱离后代（如 `launch` / 冷桥拉起的独立 `sandbox-agent-server`）
    /// 意外继承 MCP 通信管道导致主进程退出后 Broker 永远等不到 EOF。
    pub fn disable_stdio_handle_inheritance() {
        unsafe {
            for std_id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                let h = GetStdHandle(std_id);
                if !h.is_null() && h != INVALID_HANDLE_VALUE {
                    let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
                }
            }
        }
    }

    /// 初始化 MCP 主进程外层防孤儿 Job（进程退出/崩溃时由内核确定性清理受控子进程）：
    /// - `PARENT_JOB_TREE` (`KILL_ON_JOB_CLOSE`)：用于 `exec`/`session`/`codex` 的 `--job-runner` 及整棵子孙树；
    /// - `PARENT_JOB_SELF_ONLY` (`KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK`)：用于按需冷桥 `node.exe` 本体，
    ///   不传染给它创建的脱离服务（如 `sandbox-agent-server`）；
    /// - `sandbox_launch` 脱离长任务绝不加入任何外层 Job。
    pub fn init_parent_job() {
        let _ = PARENT_JOB_TREE
            .get_or_init(|| unsafe { create_kill_on_close_job(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).unwrap_or(SendHandle(null_mut())) });
        let _ = PARENT_JOB_SELF_ONLY.get_or_init(|| unsafe {
            create_kill_on_close_job(
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
            )
            .unwrap_or(SendHandle(null_mut()))
        });
    }

    fn assign_pid_to_job_handle(job_cell: &OnceCell<SendHandle>, pid: u32) -> bool {
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };
        if pid == 0 {
            return false;
        }
        let Some(job) = job_cell.get() else {
            return false;
        };
        if job.0.is_null() {
            return false;
        }
        unsafe {
            let h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if h.is_null() {
                return false;
            }
            let ok = AssignProcessToJobObject(job.0, h) != 0;
            CloseHandle(h);
            ok
        }
    }

    /// 将受控工具子进程（`exec`/`session`/`codex` 的 `--job-runner`）纳入外层防孤儿 Job（含子孙树）。
    pub fn assign_pid_to_parent_job(pid: u32) -> bool {
        assign_pid_to_job_handle(&PARENT_JOB_TREE, pid)
    }

    /// 将按需冷桥 `node.exe` 本体纳入仅限自身的防孤儿 Job（`SILENT_BREAKAWAY_OK`，不误伤其拉起的独立后台服务）。
    pub fn assign_pid_to_parent_job_self_only(pid: u32) -> bool {
        assign_pid_to_job_handle(&PARENT_JOB_SELF_ONLY, pid)
    }
    use windows_sys::Win32::System::Memory::{
        CreateMemoryResourceNotification, HighMemoryResourceNotification,
        LowMemoryResourceNotification, QueryMemoryResourceNotification,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetPerformanceInfo, PERFORMANCE_INFORMATION,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject,
        CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_INFORMATION, STARTF_USESTDHANDLES,
        STARTUPINFOW,
    };
    use windows_sys::Win32::System::IO::{CreateIoCompletionPort, GetQueuedCompletionStatus};

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    pub struct SystemMemoryWatcher {
        low_handle: HANDLE,
        high_handle: HANDLE,
    }

    unsafe impl Send for SystemMemoryWatcher {}

    impl SystemMemoryWatcher {
        pub fn new() -> Self {
            unsafe {
                let low_handle = CreateMemoryResourceNotification(LowMemoryResourceNotification);
                let high_handle = CreateMemoryResourceNotification(HighMemoryResourceNotification);
                Self {
                    low_handle,
                    high_handle,
                }
            }
        }

        pub fn sample(&self) -> Result<SystemMemorySample> {
            unsafe {
                let mut perf: PERFORMANCE_INFORMATION = std::mem::zeroed();
                perf.cb = std::mem::size_of::<PERFORMANCE_INFORMATION>() as u32;
                if GetPerformanceInfo(&mut perf, perf.cb) == 0 {
                    let code = GetLastError();
                    return Err(anyhow!("GetPerformanceInfo failed ({code})"));
                }
                let mut low_state: BOOL = 0;
                let mut high_state: BOOL = 0;
                if !self.low_handle.is_null() && self.low_handle != INVALID_HANDLE_VALUE {
                    let _ = QueryMemoryResourceNotification(self.low_handle, &mut low_state);
                }
                if !self.high_handle.is_null() && self.high_handle != INVALID_HANDLE_VALUE {
                    let _ = QueryMemoryResourceNotification(self.high_handle, &mut high_state);
                }
                let page_size = perf.PageSize as u64;
                let phys_total = (perf.PhysicalTotal as u64).saturating_mul(page_size);
                let phys_avail = (perf.PhysicalAvailable as u64).saturating_mul(page_size);
                let commit_limit = (perf.CommitLimit as u64).saturating_mul(page_size);
                let commit_total = (perf.CommitTotal as u64).saturating_mul(page_size);
                let commit_avail = commit_limit.saturating_sub(commit_total);
                Ok(SystemMemorySample {
                    physical_total_mb: phys_total / (1024 * 1024),
                    physical_available_mb: phys_avail / (1024 * 1024),
                    commit_limit_mb: commit_limit / (1024 * 1024),
                    commit_available_mb: commit_avail / (1024 * 1024),
                    high_memory: high_state != 0,
                    low_memory: low_state != 0,
                    observed_at_ms: now_epoch_ms(),
                })
            }
        }
    }

    impl Drop for SystemMemoryWatcher {
        fn drop(&mut self) {
            unsafe {
                if !self.low_handle.is_null() && self.low_handle != INVALID_HANDLE_VALUE {
                    CloseHandle(self.low_handle);
                }
                if !self.high_handle.is_null() && self.high_handle != INVALID_HANDLE_VALUE {
                    CloseHandle(self.high_handle);
                }
            }
        }
    }

    pub fn query_system_memory_once() -> Result<SystemMemorySample> {
        let watcher = SystemMemoryWatcher::new();
        watcher.sample()
    }

    pub fn start_in_process_monitor<F>(
        interval_ms: u64,
        stop_flag: Arc<AtomicBool>,
        mut on_sample: F,
    ) -> std::thread::JoinHandle<()>
    where
        F: FnMut(SystemMemorySample) + Send + 'static,
    {
        let sleep_dur = Duration::from_millis(interval_ms.max(250));
        std::thread::Builder::new()
            .name("sandbox-mem-monitor".to_string())
            .spawn(move || {
                let watcher = SystemMemoryWatcher::new();
                while !stop_flag.load(Ordering::Relaxed) {
                    if let Ok(sample) = watcher.sample() {
                        on_sample(sample);
                    }
                    std::thread::sleep(sleep_dur);
                }
            })
            .expect("spawn sandbox-mem-monitor thread")
    }

    pub fn run_monitor_system_cli(args: &[String]) -> i32 {
        let mut interval_ms: u64 = 500;
        let mut i = 0;
        while i < args.len() {
            if args[i] == "--interval-ms" && i + 1 < args.len() {
                if let Ok(v) = args[i + 1].parse::<u64>() {
                    interval_ms = v.max(250);
                }
                i += 2;
                continue;
            }
            i += 1;
        }
        let watcher = SystemMemoryWatcher::new();
        use std::io::Write;
        let mut stdout = std::io::stdout().lock();
        loop {
            match watcher.sample() {
                Ok(s) => {
                    let line = format!(
                        "{{\"physicalAvailableMB\":{},\"commitAvailableMB\":{},\"highMemory\":{},\"lowMemory\":{}}}\n",
                        s.physical_available_mb,
                        s.commit_available_mb,
                        if s.high_memory { "true" } else { "false" },
                        if s.low_memory { "true" } else { "false" }
                    );
                    if stdout.write_all(line.as_bytes()).is_err() || stdout.flush().is_err() {
                        return 0;
                    }
                }
                Err(e) => {
                    eprintln!("WINDOWS_JOB_RUNNER_ERROR: {e}");
                    return 250;
                }
            }
            std::thread::sleep(Duration::from_millis(interval_ms));
        }
    }

    fn quote_arg(value: &str) -> String {
        if !value.is_empty()
            && !value
                .chars()
                .any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '"'))
        {
            return value.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes = 0usize;
        for ch in value.chars() {
            if ch == '\\' {
                backslashes += 1;
                continue;
            }
            if ch == '"' {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
                continue;
            }
            for _ in 0..backslashes {
                out.push('\\');
            }
            out.push(ch);
            backslashes = 0;
        }
        for _ in 0..(backslashes * 2) {
            out.push('\\');
        }
        out.push('"');
        out
    }

    fn write_metadata_atomic(path: &Path, meta: &JobRunnerMetadata) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let staged = final_record_path(path).filter(|_| meta.is_final_record());
        let tmp = staged.clone().unwrap_or_else(|| {
            path.with_added_extension(format!("tmp-{}", std::process::id()))
        });
        if let Ok(json) = serde_json::to_string(meta) {
            if let Err(error) = std::fs::write(&tmp, json.as_bytes()) {
                if meta.is_final_record() {
                    eprintln!("WINDOWS_JOB_RUNNER_ERROR: final metadata write failed ({error})");
                }
            } else {
                // Windows 下 std::fs::rename 底层调用 MoveFileExW(MOVEFILE_REPLACE_EXISTING)；
                // 遇并发读共享冲突时短退避重试 5 次，绝不退回非原子 fs::copy 导致半截 JSON。
                let mut replaced = false;
                for delay_ms in [0u64, 10, 20, 40, 80] {
                    if delay_ms > 0 {
                        std::thread::sleep(Duration::from_millis(delay_ms));
                    }
                    if std::fs::rename(&tmp, path).is_ok() {
                        replaced = true;
                        break;
                    }
                }
                if !replaced && staged.is_none() {
                    let _ = std::fs::remove_file(&tmp);
                }
            }
        }
    }

    #[test]
    fn locked_sample_does_not_hide_final_record() {
        use std::os::windows::fs::OpenOptionsExt;
        let mut config = crate::config::SandboxConfig::from_env();
        config.temp_dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let (path, control) = crate::output::make_temp_job_paths(&config, "exec");
        assert_eq!(path.parent(), Some(config.temp_dir.as_path()));
        assert_eq!(path.parent(), control.parent());
        let mut record = JobRunnerMetadata {
            peak_memory_bytes: 1024,
            memory_limit_hit: false,
            child_exit_code: None,
            command_started: true,
            start_error_type: None,
            start_error_code: None,
            terminal_confirmed: false,
            active_processes_at_release: None,
            cleanup_state: "unconfirmed".into(),
            cancel_requested: false,
            cleanup_error_code: None,
            child_pid: None,
            runner_entered_at_ms: None,
            child_resumed_at_ms: None,
            runner_to_child_resume_ms: None,
            child_run_ms: None,
            runner_cleanup_ms: None,
        };
        write_metadata_atomic(&path, &record);
        let lock = std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        let staged = final_record_path(&path).unwrap();
        std::fs::write(&staged, b"{").unwrap();
        assert!(!read_job_metadata(&path).unwrap().is_final_record());
        record.terminal_confirmed = true;
        record.child_exit_code = Some(7);
        record.active_processes_at_release = Some(0);
        record.cleanup_state = "released".into();
        write_metadata_atomic(&path, &record);
        assert!(staged.is_file());
        assert_eq!(read_job_metadata(&path).unwrap().child_exit_code, Some(7));
        drop(lock);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(read_job_metadata(&path).unwrap().child_exit_code, Some(7));
        cleanup_temp_job(&path, &control);
        std::fs::remove_dir(&config.temp_dir).unwrap();
    }

    #[test]
    fn job_runner_metadata_deserializes_legacy_and_serializes_timing_fields() {
        let legacy_json = r#"{
            "peakMemoryBytes": 4096,
            "memoryLimitHit": false,
            "childExitCode": 0,
            "commandStarted": true,
            "startErrorType": null,
            "startErrorCode": null,
            "terminalConfirmed": true,
            "activeProcessesAtRelease": 0,
            "cleanupState": "released",
            "cancelRequested": false,
            "cleanupErrorCode": null
        }"#;
        let parsed: JobRunnerMetadata =
            serde_json::from_str(legacy_json).expect("legacy metadata without timing fields must parse");
        assert!(parsed.command_started);
        assert_eq!(parsed.child_exit_code, Some(0));
        assert_eq!(parsed.child_pid, None);
        assert_eq!(parsed.runner_entered_at_ms, None);
        assert_eq!(parsed.child_resumed_at_ms, None);
        assert_eq!(parsed.runner_to_child_resume_ms, None);
        assert_eq!(parsed.child_run_ms, None);
        assert_eq!(parsed.runner_cleanup_ms, None);
        let reserialized = serde_json::to_string(&parsed).unwrap();
        assert!(!reserialized.contains("runnerEnteredAtMs"));
        assert!(!reserialized.contains("childPid"));

        let mut with_timing = parsed;
        with_timing.child_pid = Some(43210);
        with_timing.runner_entered_at_ms = Some(1_700_000_000_001);
        with_timing.child_resumed_at_ms = Some(1_700_000_000_009);
        with_timing.runner_to_child_resume_ms = Some(8);
        with_timing.child_run_ms = Some(42);
        with_timing.runner_cleanup_ms = Some(3);
        let json_val = serde_json::to_value(&with_timing).unwrap();
        assert_eq!(json_val["childPid"], 43210u32);
        assert_eq!(json_val["runnerEnteredAtMs"], 1_700_000_000_001u64);
        assert_eq!(json_val["childResumedAtMs"], 1_700_000_000_009u64);
        assert_eq!(json_val["runnerToChildResumeMs"], 8u64);
        assert_eq!(json_val["childRunMs"], 42u64);
        assert_eq!(json_val["runnerCleanupMs"], 3u64);
    }

    fn is_cancel_requested(control_file: Option<&Path>) -> bool {
        let Some(p) = control_file else {
            return false;
        };
        let Ok(meta) = std::fs::metadata(p) else {
            return false;
        };
        if meta.len() > 64 {
            return false;
        }
        std::fs::read_to_string(p)
            .map(|s| s.trim() == "cancel")
            .unwrap_or(false)
    }

    unsafe fn drain_completion_port(iocp: HANDLE, memory_limit_hit: &mut bool) {
        let mut msg: u32 = 0;
        let mut key: usize = 0;
        let mut overlapped = null_mut();
        while GetQueuedCompletionStatus(iocp, &mut msg, &mut key, &mut overlapped, 0) != 0 {
            if msg == JOB_OBJECT_MSG_JOB_MEMORY_LIMIT {
                *memory_limit_hit = true;
            }
        }
    }

    unsafe fn query_peak_job_memory(job: HANDLE) -> u64 {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        let len = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        if QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&mut info as *mut _) as *mut _,
            len,
            null_mut(),
        ) != 0
        {
            info.PeakJobMemoryUsed as u64
        } else {
            0
        }
    }

    unsafe fn query_active_processes(job: HANDLE) -> Result<u32, i32> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
        let len = std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32;
        if QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            (&mut info as *mut _) as *mut _,
            len,
            null_mut(),
        ) != 0
        {
            Ok(info.ActiveProcesses)
        } else {
            Err(GetLastError() as i32)
        }
    }

    pub fn run_job_runner_cli(args: &[String]) -> i32 {
        let runner_enter = Instant::now();
        let runner_entered_at_ms = now_epoch_ms();
        let mut memory_mb: u64 = 0;
        let mut metadata_path: Option<PathBuf> = None;
        let mut control_file_path: Option<PathBuf> = None;
        let mut cwd: Option<PathBuf> = None;
        let mut shell_b64: Option<String> = None;
        let mut cmd_index: Option<usize> = None;

        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--memory-mb" if i + 1 < args.len() => {
                    memory_mb = args[i + 1].parse().unwrap_or(0);
                    i += 2;
                }
                "--metadata" if i + 1 < args.len() => {
                    metadata_path = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--control-file" if i + 1 < args.len() => {
                    control_file_path = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--cwd" if i + 1 < args.len() => {
                    cwd = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--shell-base64" if i + 1 < args.len() => {
                    shell_b64 = Some(args[i + 1].clone());
                    i += 2;
                }
                "--" => {
                    cmd_index = Some(i + 1);
                    break;
                }
                _ => {
                    i += 1;
                }
            }
        }

        let use_shell = shell_b64.as_ref().map(|s| !s.is_empty()).unwrap_or(false);
        let Some(meta_path) = metadata_path else {
            eprintln!("WINDOWS_JOB_RUNNER_ERROR: missing --metadata");
            return 250;
        };
        if memory_mb < 16 || (!use_shell && cmd_index.map(|idx| idx >= args.len()).unwrap_or(true)) {
            eprintln!("WINDOWS_JOB_RUNNER_ERROR: Expected --memory-mb>=16, --metadata, and --shell-base64 or -- command");
            return 250;
        }

        let (app_name_w, mut cmd_line_w) = if use_shell {
            let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| {
                let sys = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
                format!("{sys}\\System32\\cmd.exe")
            });
            let decoded_bytes = match base64::engine::general_purpose::STANDARD
                .decode(shell_b64.as_deref().unwrap_or(""))
            {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("WINDOWS_JOB_RUNNER_ERROR: invalid --shell-base64: {e}");
                    return 250;
                }
            };
            let shell_cmd = String::from_utf8_lossy(&decoded_bytes);
            let full = format!("{} /d /s /c \"{}\"", quote_arg(&comspec), shell_cmd);
            (Some(to_wide_null(&comspec)), to_wide_null(&full))
        } else {
            let idx = cmd_index.unwrap();
            let mut full = quote_arg(&args[idx]);
            for a in &args[idx + 1..] {
                full.push(' ');
                full.push_str(&quote_arg(a));
            }
            (None, to_wide_null(&full))
        };

        let cwd_w = cwd.as_ref().map(|p| to_wide_null(&p.to_string_lossy()));

        unsafe {
            let mut meta = JobRunnerMetadata {
                peak_memory_bytes: 0,
                memory_limit_hit: false,
                child_exit_code: None,
                command_started: false,
                start_error_type: None,
                start_error_code: None,
                terminal_confirmed: false,
                active_processes_at_release: None,
                cleanup_state: "unconfirmed".to_string(),
                cancel_requested: false,
                cleanup_error_code: None,
                child_pid: None,
                runner_entered_at_ms: Some(runner_entered_at_ms),
                child_resumed_at_ms: None,
                runner_to_child_resume_ms: None,
                child_run_ms: None,
                runner_cleanup_ms: None,
            };

            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                let code = GetLastError() as i32;
                meta.start_error_type = Some("payload_start_failed".to_string());
                meta.start_error_code = Some(code);
                write_metadata_atomic(&meta_path, &meta);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: CreateJobObjectW failed ({code})");
                return 250;
            }

            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            limits.JobMemoryLimit = (memory_mb.saturating_mul(1024 * 1024)) as usize;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const _) as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                let code = GetLastError() as i32;
                CloseHandle(job);
                meta.start_error_type = Some("payload_start_failed".to_string());
                meta.start_error_code = Some(code);
                write_metadata_atomic(&meta_path, &meta);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: SetInformationJobObject(limits) failed ({code})");
                return 250;
            }

            let iocp = CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1);
            if iocp.is_null() {
                let code = GetLastError() as i32;
                CloseHandle(job);
                meta.start_error_type = Some("payload_start_failed".to_string());
                meta.start_error_code = Some(code);
                write_metadata_atomic(&meta_path, &meta);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: CreateIoCompletionPort failed ({code})");
                return 250;
            }

            let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
                CompletionKey: null_mut(),
                CompletionPort: iocp,
            };
            if SetInformationJobObject(
                job,
                JobObjectAssociateCompletionPortInformation,
                (&assoc as *const _) as *const _,
                std::mem::size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            ) == 0
            {
                let code = GetLastError() as i32;
                CloseHandle(iocp);
                CloseHandle(job);
                meta.start_error_type = Some("payload_start_failed".to_string());
                meta.start_error_code = Some(code);
                write_metadata_atomic(&meta_path, &meta);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: SetInformationJobObject(iocp) failed ({code})");
                return 250;
            }

            let mut startup: STARTUPINFOW = std::mem::zeroed();
            startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);

            let mut proc_info: PROCESS_INFORMATION = std::mem::zeroed();
            let app_ptr = app_name_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
            let cwd_ptr = cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());

            let created = CreateProcessW(
                app_ptr,
                cmd_line_w.as_mut_ptr(),
                null(),
                null(),
                1, // inherit std handles
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                null(),
                cwd_ptr,
                &startup,
                &mut proc_info,
            );

            let mut process_assigned = false;
            let mut resume_attempted = false;
            let mut run_completed = false;
            let mut ret_code: i32 = 250;

            if created == 0 {
                let code = GetLastError() as i32;
                let missing_cwd = cwd.as_ref().map(|p| !p.is_dir()).unwrap_or(false);
                meta.start_error_type = Some(if missing_cwd {
                    "working_directory_missing".to_string()
                } else {
                    "payload_start_failed".to_string()
                });
                meta.start_error_code = Some(code);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: CreateProcessW failed ({code})");
            } else if AssignProcessToJobObject(job, proc_info.hProcess) == 0 {
                let code = GetLastError() as i32;
                meta.start_error_type = Some("payload_start_failed".to_string());
                meta.start_error_code = Some(code);
                eprintln!("WINDOWS_JOB_RUNNER_ERROR: AssignProcessToJobObject failed ({code})");
            } else {
                process_assigned = true;
                resume_attempted = true;
                if ResumeThread(proc_info.hThread) == u32::MAX {
                    let code = GetLastError() as i32;
                    meta.start_error_type = Some("payload_start_failed".to_string());
                    meta.start_error_code = Some(code);
                    eprintln!("WINDOWS_JOB_RUNNER_ERROR: ResumeThread failed ({code})");
                } else {
                    let child_resume = Instant::now();
                    meta.command_started = true;
                    if proc_info.dwProcessId > 0 {
                        meta.child_pid = Some(proc_info.dwProcessId);
                    }
                    meta.child_resumed_at_ms = Some(now_epoch_ms());
                    meta.runner_to_child_resume_ms = Some(
                        child_resume
                            .saturating_duration_since(runner_enter)
                            .as_millis() as u64,
                    );
                    CloseHandle(proc_info.hThread);
                    proc_info.hThread = null_mut();
                    write_metadata_atomic(&meta_path, &meta);

                    let mut next_write = Instant::now();
                    let mut termination_requested = false;
                    loop {
                        let wait = WaitForSingleObject(proc_info.hProcess, 25);
                        drain_completion_port(iocp, &mut meta.memory_limit_hit);
                        meta.peak_memory_bytes =
                            meta.peak_memory_bytes.max(query_peak_job_memory(job));
                        if Instant::now() >= next_write {
                            write_metadata_atomic(&meta_path, &meta);
                            next_write = Instant::now() + Duration::from_millis(100);
                        }
                        if meta.memory_limit_hit && !termination_requested {
                            let _ = TerminateJobObject(job, 137);
                            termination_requested = true;
                        }
                        if wait == WAIT_OBJECT_0 {
                            break;
                        }
                        if wait != WAIT_TIMEOUT {
                            let code = GetLastError() as i32;
                            eprintln!("WINDOWS_JOB_RUNNER_ERROR: WaitForSingleObject failed ({code})");
                            break;
                        }
                        if !termination_requested && is_cancel_requested(control_file_path.as_deref()) {
                            meta.cancel_requested = true;
                            let _ = TerminateJobObject(job, 130);
                            termination_requested = true;
                        }
                    }

                    meta.child_run_ms = Some(child_resume.elapsed().as_millis() as u64);
                    drain_completion_port(iocp, &mut meta.memory_limit_hit);
                    meta.peak_memory_bytes = meta.peak_memory_bytes.max(query_peak_job_memory(job));
                    let mut exit_code: u32 = 0;
                    if GetExitCodeProcess(proc_info.hProcess, &mut exit_code) != 0 {
                        meta.child_exit_code = Some(exit_code);
                        run_completed = true;
                        ret_code = if meta.memory_limit_hit {
                            137
                        } else if meta.cancel_requested {
                            130
                        } else {
                            exit_code as i32
                        };
                    }
                }
            }

            // 确定性清理与 ActiveProcesses==0 校验
            let cleanup_start = Instant::now();
            let mut handles_closed = true;
            if !proc_info.hProcess.is_null() && !process_assigned {
                if TerminateProcess(proc_info.hProcess, 250) == 0 {
                    meta.cleanup_error_code = Some(GetLastError() as i32);
                }
                if WaitForSingleObject(proc_info.hProcess, 3500) != WAIT_OBJECT_0 {
                    handles_closed = false;
                }
            }
            if !proc_info.hThread.is_null() && CloseHandle(proc_info.hThread) == 0 {
                handles_closed = false;
            }
            if !proc_info.hProcess.is_null() && CloseHandle(proc_info.hProcess) == 0 {
                handles_closed = false;
            }

            let term_code = if meta.memory_limit_hit {
                137
            } else if meta.cancel_requested {
                130
            } else {
                0
            };
            let mut job_released = false;
            match query_active_processes(job) {
                Ok(mut active) => {
                    if active > 0 {
                        let _ = TerminateJobObject(job, term_code);
                        let start = Instant::now();
                        while start.elapsed() < Duration::from_millis(3500) {
                            match query_active_processes(job) {
                                Ok(0) => {
                                    active = 0;
                                    break;
                                }
                                Ok(n) => {
                                    active = n;
                                    std::thread::sleep(Duration::from_millis(10));
                                }
                                Err(c) => {
                                    meta.cleanup_error_code = Some(c);
                                    break;
                                }
                            }
                        }
                    }
                    meta.active_processes_at_release = Some(active);
                    job_released = active == 0;
                }
                Err(c) => {
                    meta.cleanup_error_code = Some(c);
                }
            }
            if CloseHandle(job) == 0 {
                meta.cleanup_error_code = Some(GetLastError() as i32);
                job_released = false;
            }
            if CloseHandle(iocp) == 0 {
                handles_closed = false;
            }

            meta.runner_cleanup_ms = Some(cleanup_start.elapsed().as_millis() as u64);
            let terminal_confirmed = (run_completed || !resume_attempted)
                && handles_closed
                && job_released
                && meta.cleanup_error_code.is_none();
            meta.terminal_confirmed = terminal_confirmed;
            meta.cleanup_state = if terminal_confirmed {
                "released".to_string()
            } else {
                "unconfirmed".to_string()
            };
            write_metadata_atomic(&meta_path, &meta);
            ret_code
        }
    }

    /// Windows 进程存活检查（供 lifecycle ppid 容错与 launch 校验使用）。
    pub fn is_process_alive(pid: u32) -> bool {
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        if pid == 0 {
            return false;
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(h, &mut code) != 0 && code == 259; // STILL_ACTIVE
            CloseHandle(h);
            ok
        }
    }

    /// 读取进程创建时间戳（Windows FILETIME 100ns ticks，供 launch 防 PID 复用误杀使用）。
    pub fn get_process_creation_ticks(pid: u32) -> Option<u64> {
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        if pid == 0 {
            return None;
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut create: FILETIME = std::mem::zeroed();
            let mut exit: FILETIME = std::mem::zeroed();
            let mut kernel: FILETIME = std::mem::zeroed();
            let mut user: FILETIME = std::mem::zeroed();
            let ok = GetProcessTimes(h, &mut create, &mut exit, &mut kernel, &mut user) != 0;
            CloseHandle(h);
            if !ok {
                return None;
            }
            let raw = ((create.dwHighDateTime as u64) << 32) | (create.dwLowDateTime as u64);
            // .NET DateTime.Ticks 起点为 0001-01-01，FILETIME 起点为 1601-01-01，差值 504911232000000000
            Some(raw.saturating_add(504_911_232_000_000_000))
        }
    }

    /// 读取当前进程父 PID（供 lifecycle 绑定 Antigravity LS ppid 使用）。
    pub fn get_parent_pid() -> Option<u32> {
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        let my_pid = std::process::id();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return None;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut parent = None;
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    if entry.th32ProcessID == my_pid {
                        parent = Some(entry.th32ParentProcessID);
                        break;
                    }
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
            parent
        }
    }

    /// 读取指定 PID 的镜像名（小写），避免调用 PowerShell WMI 耗内存。
    pub fn get_process_image_name(pid: u32) -> Option<String> {
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) != 0;
            CloseHandle(h);
            if !ok || len == 0 {
                return None;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            Path::new(&path)
                .file_name()
                .map(|s| s.to_string_lossy().to_lowercase())
        }
    }

    /// 将 Windows GB18030 (CP 54936) 字节零依赖转换为 UTF-8（供旧日志中文回读）。
    pub fn decode_gb18030(bytes: &[u8]) -> Option<String> {
        use windows_sys::Win32::Globalization::MultiByteToWideChar;
        if bytes.is_empty() {
            return Some(String::new());
        }
        unsafe {
            let needed = MultiByteToWideChar(
                54936,
                0,
                bytes.as_ptr(),
                bytes.len() as i32,
                null_mut(),
                0,
            );
            if needed <= 0 {
                return None;
            }
            let mut wide = vec![0u16; needed as usize];
            let written = MultiByteToWideChar(
                54936,
                0,
                bytes.as_ptr(),
                bytes.len() as i32,
                wide.as_mut_ptr(),
                needed,
            );
            if written <= 0 {
                return None;
            }
            Some(String::from_utf16_lossy(&wide[..written as usize]))
        }
    }
}

#[cfg(windows)]
pub use imp::*;

#[cfg(not(windows))]
pub fn disable_stdio_handle_inheritance() {}

#[cfg(not(windows))]
pub fn init_parent_job() {}

#[cfg(not(windows))]
pub fn assign_pid_to_parent_job(_pid: u32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn assign_pid_to_parent_job_self_only(_pid: u32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn query_system_memory_once() -> Result<SystemMemorySample> {
    Ok(SystemMemorySample {
        physical_total_mb: 16384,
        physical_available_mb: 8192,
        commit_limit_mb: 32768,
        commit_available_mb: 16384,
        high_memory: true,
        low_memory: false,
        observed_at_ms: now_epoch_ms(),
    })
}

#[cfg(not(windows))]
pub fn start_in_process_monitor<F>(
    interval_ms: u64,
    stop_flag: Arc<AtomicBool>,
    mut on_sample: F,
) -> std::thread::JoinHandle<()>
where
    F: FnMut(SystemMemorySample) + Send + 'static,
{
    std::thread::spawn(move || {
        while !stop_flag.load(Ordering::Relaxed) {
            if let Ok(s) = query_system_memory_once() {
                on_sample(s);
            }
            std::thread::sleep(Duration::from_millis(interval_ms.max(250)));
        }
    })
}

#[cfg(not(windows))]
pub fn run_monitor_system_cli(_args: &[String]) -> i32 {
    250
}

#[cfg(not(windows))]
pub fn run_job_runner_cli(_args: &[String]) -> i32 {
    250
}

#[cfg(not(windows))]
pub fn is_process_alive(_pid: u32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn get_process_creation_ticks(_pid: u32) -> Option<u64> {
    None
}

#[cfg(not(windows))]
pub fn get_parent_pid() -> Option<u32> {
    None
}

#[cfg(not(windows))]
pub fn get_process_image_name(_pid: u32) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn decode_gb18030(bytes: &[u8]) -> Option<String> {
    Some(String::from_utf8_lossy(bytes).to_string())
}

fn parse_job_metadata(path: &Path) -> Result<JobRunnerMetadata> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("failed reading job metadata {}", path.display()))?;
    serde_json::from_str(&raw).context("failed parsing job metadata json")
}

pub fn read_job_metadata(path: &Path) -> Result<JobRunnerMetadata> {
    let primary = parse_job_metadata(path);
    if !primary.as_ref().is_ok_and(JobRunnerMetadata::is_final_record) {
        if let Some(staged) = final_record_path(path) {
            if let Ok(record) = parse_job_metadata(&staged) {
                if record.is_final_record() {
                    return Ok(record);
                }
            }
        }
    }
    primary
}
