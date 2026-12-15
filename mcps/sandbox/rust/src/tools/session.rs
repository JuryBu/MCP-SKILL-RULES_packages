//! `sandbox_session` 原生持久 REPL 会话管理。
//!
//! 核心能力：
//! - 支持 `start`/`create`、`exec`、`status`、`list`、`close` 操作（无 `action` 时按参数兼容 `exec` 或给出清晰错误提示）；
//! - 支持 `python`（默认）、`node`、`powershell`、`bash` 四种持久会话，统一由本二进制 `--job-runner` 包裹施加 Win32 Job Object 进程树硬内存上限；
//! - 同一会话的并发 `exec` 经每会话 `tokio::sync::Mutex` 严格串行排队，通过唯一哨兵标记 `__SANDBOX_SENTINEL_<uuid>__` 同时同步 stdout/stderr 边界并精准捕获退出状态；
//! - 严格按 `owner_id` 隔离，持有 `AdmissionLease`（关闭/死亡/超时/停机时确定性释放），后台 30s 定时清理空闲超时会话。

use base64::Engine;
use parking_lot::Mutex as SyncMutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{watch, Mutex as AsyncMutex, Notify};
use tokio::time::Instant;

use crate::admission::{AdmissionController, AdmissionLease, LeaseRequest};
use crate::config::{
    normalize_owner_id, read_env_u64, SandboxConfig, MIN_PROCESS_TREE_MEMORY_MB,
};
use crate::env::{detect_environment, resolve_python_env};
use crate::mcp::ToolCallOutput;
use crate::output::{deliver_output, make_temp_job_paths, DeliveryMode};
use crate::tools::exec::{wait_for_atomic_true, write_cancel_control_file, CancelBridge};
use crate::tools::ToolCallContext;
use crate::win_job::{
    assign_pid_to_parent_job, build_job_runner_args, now_epoch_ms, read_job_metadata,
    JobRunnerMetadata,
};

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
const MIN_EXEC_TIMEOUT_MS: u64 = 100;
const MAX_EXEC_TIMEOUT_MS: u64 = 3_600_000;
const MAX_STREAM_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const JOB_READY_TIMEOUT_MS: u64 = 10_000;
const TERMINATE_GRACE_MS: u64 = 4_800;

const PYTHON_REPL_RUNNER: &str = r#"import sys, base64, traceback
_in = sys.stdin
_out = sys.stdout
_err = sys.stderr
_ns = {"__name__": "__main__", "__builtins__": __builtins__}
while True:
    _raw = _in.readline()
    if not _raw:
        break
    _line = _raw.strip().lstrip("\ufeff")
    if not _line:
        continue
    _parts = _line.split(" ", 1)
    if len(_parts) < 2:
        continue
    _sentinel, _b64 = _parts
    _code = base64.b64decode(_b64).decode("utf-8")
    _ec = 0
    try:
        exec(compile(_code, "<sandbox_session>", "exec"), _ns)
    except SystemExit as _e:
        if isinstance(_e.code, int):
            _ec = _e.code
        elif _e.code is not None:
            sys.stderr.write(str(_e.code) + "\n")
            _ec = 1
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        _ec = 1
    for _s in (sys.stdout, _out, sys.stderr, _err):
        try:
            _s.flush()
        except Exception:
            pass
    _out.write("\n" + _sentinel + ":" + str(_ec) + "\n")
    _out.flush()
    _err.write("\n" + _sentinel + "\n")
    _err.flush()
"#;

const NODE_REPL_RUNNER: &str = r#"const readline = require("readline");
const vm = require("vm");
globalThis.require = require;
globalThis.__dirname = process.cwd();
const origOut = process.stdout;
const origErr = process.stderr;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const queue = [];
let processing = false;
let closed = false;
function writeAsync(stream, text) {
  return new Promise((resolve) => {
    if (stream.write(text)) resolve();
    else stream.once("drain", resolve);
  });
}
async function drain() {
  if (processing) return;
  processing = true;
  while (queue.length > 0) {
    const line = queue.shift();
    if (!line) continue;
    const idx = line.indexOf(" ");
    if (idx < 1) continue;
    const sentinel = line.slice(0, idx);
    const code = Buffer.from(line.slice(idx + 1), "base64").toString("utf8");
    let ec = 0;
    try {
      const res = vm.runInThisContext(code, { filename: "<sandbox_session>" });
      if (res && typeof res.then === "function") await res;
    } catch (err) {
      origErr.write((err && err.stack ? err.stack : String(err)) + "\n");
      ec = 1;
    }
    await writeAsync(origOut, "\n" + sentinel + ":" + ec + "\n");
    await writeAsync(origErr, "\n" + sentinel + "\n");
  }
  processing = false;
  if (closed) process.exit(0);
}
rl.on("line", (line) => { queue.push(line.replace(/^\uFEFF/, "").trim()); void drain(); });
rl.on("close", () => { closed = true; if (!processing) process.exit(0); });
"#;

const POWERSHELL_REPL_RUNNER: &str = r#"$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
while ($true) {
    $__line = [Console]::In.ReadLine()
    if ($null -eq $__line) { break }
    $__line = $__line.Trim().TrimStart([char]0xFEFF)
    if (-not $__line) { continue }
    $__idx = $__line.IndexOf(' ')
    if ($__idx -lt 1) { continue }
    $__sentinel = $__line.Substring(0, $__idx)
    $__code = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__line.Substring($__idx + 1)))
    $__exit = 0
    $global:LASTEXITCODE = 0
    try {
        $__sb = [scriptblock]::Create($__code)
        . $__sb | Out-Default
        if (-not $?) { $__exit = 1 }
        if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $__exit = [int]$global:LASTEXITCODE }
    } catch {
        [Console]::Error.WriteLine($_.ToString())
        $__exit = 1
    }
    [Console]::Out.Flush()
    [Console]::Error.Flush()
    [Console]::Out.Write("`n$($__sentinel):$($__exit)`n")
    [Console]::Out.Flush()
    [Console]::Error.Write("`n$($__sentinel)`n")
    [Console]::Error.Flush()
}
"#;

const BASH_REPL_RUNNER: &str = r#"while IFS= read -r __sb_line; do
  __sb_line="${__sb_line%$'\r'}"
  __sb_line="${__sb_line#$'\xef\xbb\xbf'}"
  [ -z "$__sb_line" ] && continue
  __sb_sentinel="${__sb_line%% *}"
  __sb_b64="${__sb_line#* }"
  [ "$__sb_sentinel" = "$__sb_line" ] && continue
  __sb_code="$(printf '%s' "$__sb_b64" | base64 -d)"
  eval "$__sb_code"
  __sb_ec=$?
  printf '\n%s:%d\n' "$__sb_sentinel" "$__sb_ec"
  printf '\n%s\n' "$__sb_sentinel" >&2
done"#;

#[derive(Debug, Clone)]
pub struct SessionLimits {
    pub max_sessions: usize,
    pub max_total_memory_mb: u64,
    pub default_memory_mb: u64,
    pub idle_timeout_ms: u64,
}

impl SessionLimits {
    pub fn from_env(process_tree_max_memory_mb: u64) -> Self {
        let max_mem_cap = process_tree_max_memory_mb.max(MIN_PROCESS_TREE_MEMORY_MB);
        Self {
            max_sessions: read_env_u64("SANDBOX_SESSION_MAX_COUNT", 5, 1, 64) as usize,
            max_total_memory_mb: read_env_u64(
                "SANDBOX_SESSION_MAX_TOTAL_MEMORY_MB",
                1536,
                MIN_PROCESS_TREE_MEMORY_MB,
                65_536,
            ),
            default_memory_mb: read_env_u64(
                "SANDBOX_SESSION_DEFAULT_MEMORY_MB",
                256u64.min(max_mem_cap),
                MIN_PROCESS_TREE_MEMORY_MB,
                max_mem_cap,
            ),
            idle_timeout_ms: read_env_u64(
                "SANDBOX_SESSION_IDLE_TIMEOUT_MS",
                5 * 60 * 1000,
                1_000,
                24 * 60 * 60 * 1000,
            ),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SessionSummary {
    pub id: String,
    pub owner_id: String,
    pub language: String,
    pub cwd: String,
    pub alive: bool,
    pub memory_mb: u64,
    pub max_memory_mb: u64,
    pub reservation_mb: u64,
    pub uptime_ms: u64,
    pub exec_count: u64,
}

#[derive(Default)]
struct StreamBuf {
    bytes: Vec<u8>,
    dropped_bytes: u64,
    eof: bool,
}

impl StreamBuf {
    fn push_capped(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
        if self.bytes.len() > MAX_STREAM_BUFFER_BYTES {
            let excess = self.bytes.len() - MAX_STREAM_BUFFER_BYTES;
            self.bytes.drain(..excess);
            self.dropped_bytes = self.dropped_bytes.saturating_add(excess as u64);
        }
    }

    fn clear(&mut self) {
        self.bytes.clear();
        self.dropped_bytes = 0;
    }
}

struct StreamHub {
    stdout: SyncMutex<StreamBuf>,
    stderr: SyncMutex<StreamBuf>,
    rev_tx: watch::Sender<u64>,
}

impl StreamHub {
    fn new() -> Arc<Self> {
        let (rev_tx, _) = watch::channel(0u64);
        Arc::new(Self {
            stdout: SyncMutex::new(StreamBuf::default()),
            stderr: SyncMutex::new(StreamBuf::default()),
            rev_tx,
        })
    }

    fn bump(&self) {
        self.rev_tx.send_modify(|r| *r = r.wrapping_add(1));
    }
}

struct Session {
    id: String,
    owner_id: String,
    language: String,
    cwd: String,
    pid: u32,
    max_memory_mb: u64,
    reservation_mb: u64,
    meta_path: PathBuf,
    ctrl_path: PathBuf,
    created_at_ms: u64,
    last_activity_ms: AtomicU64,
    exec_count: AtomicU64,
    alive: AtomicBool,
    closed_flag: AtomicBool,
    executing: AtomicBool,
    current_memory_bits: AtomicU64,
    exec_lock: AsyncMutex<()>,
    stdin: AsyncMutex<Option<ChildStdin>>,
    child: AsyncMutex<Option<Child>>,
    hub: Arc<StreamHub>,
    lease: SyncMutex<Option<AdmissionLease>>,
}

impl Session {
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.closed_flag.load(Ordering::Acquire)
    }

    fn current_memory_mb(&self) -> f64 {
        f64::from_bits(self.current_memory_bits.load(Ordering::Relaxed))
    }

    fn update_observed_memory(&self, mem_mb: f64) {
        if !mem_mb.is_finite() || mem_mb < 0.0 {
            return;
        }
        self.current_memory_bits
            .store(mem_mb.to_bits(), Ordering::Relaxed);
        if let Some(lease) = self.lease.lock().as_ref() {
            lease.observe_memory_mb(mem_mb);
        }
    }

    fn refresh_memory_from_metadata(&self) {
        if let Ok(meta) = read_job_metadata(&self.meta_path) {
            let mem_mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
            self.update_observed_memory(mem_mb);
        }
    }

    fn release_lease(&self) {
        if let Some(lease) = self.lease.lock().take() {
            lease.release();
        }
    }

    fn check_child_exited_nonblocking(&self) -> bool {
        if !self.is_alive() {
            return true;
        }
        if let Ok(mut guard) = self.child.try_lock() {
            if let Some(child) = guard.as_mut() {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    self.alive.store(false, Ordering::Release);
                    return true;
                }
            } else {
                self.alive.store(false, Ordering::Release);
                return true;
            }
        }
        false
    }

    fn summary(&self) -> SessionSummary {
        self.refresh_memory_from_metadata();
        let now = now_epoch_ms();
        SessionSummary {
            id: self.id.clone(),
            owner_id: self.owner_id.clone(),
            language: self.language.clone(),
            cwd: self.cwd.clone(),
            alive: self.is_alive(),
            memory_mb: self.current_memory_mb().round() as u64,
            max_memory_mb: self.max_memory_mb,
            reservation_mb: self.reservation_mb,
            uptime_ms: now.saturating_sub(self.created_at_ms),
            exec_count: self.exec_count.load(Ordering::Relaxed),
        }
    }
}

#[derive(Default)]
struct SessionState {
    sessions: HashMap<String, Arc<Session>>,
    pending_count: usize,
    pending_memory_mb: u64,
}

struct PendingReservationGuard {
    state: Arc<SyncMutex<SessionState>>,
    reservation_mb: u64,
    armed: bool,
}

impl PendingReservationGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingReservationGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut st = self.state.lock();
        st.pending_count = st.pending_count.saturating_sub(1);
        st.pending_memory_mb = st.pending_memory_mb.saturating_sub(self.reservation_mb);
    }
}

struct JobFilesGuard {
    meta_path: PathBuf,
    ctrl_path: PathBuf,
    armed: bool,
}

impl JobFilesGuard {
    fn new(meta_path: PathBuf, ctrl_path: PathBuf) -> Self {
        Self {
            meta_path,
            ctrl_path,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for JobFilesGuard {
    fn drop(&mut self) {
        if self.armed {
            cleanup_job_files(&self.meta_path, &self.ctrl_path);
        }
    }
}

struct ExecutingGuard {
    session: Arc<Session>,
}

impl Drop for ExecutingGuard {
    fn drop(&mut self) {
        self.session.executing.store(false, Ordering::Release);
        self.session
            .last_activity_ms
            .store(now_epoch_ms(), Ordering::Release);
    }
}

enum ExecOutcome {
    Completed {
        stdout_bytes: Vec<u8>,
        stderr_bytes: Vec<u8>,
        exit_code: i32,
    },
    Killed {
        reason: &'static str,
        stdout_bytes: Vec<u8>,
        stderr_bytes: Vec<u8>,
        peak_memory_mb: Option<f64>,
    },
}

pub struct SessionManager {
    config: SandboxConfig,
    admission: Arc<AdmissionController>,
    limits: SessionLimits,
    state: Arc<SyncMutex<SessionState>>,
    reaper_started: AtomicBool,
    shutdown_flag: Arc<AtomicBool>,
    shutdown_notify: Arc<Notify>,
}

impl SessionManager {
    pub fn new(config: SandboxConfig, admission: Arc<AdmissionController>) -> Self {
        let limits = SessionLimits::from_env(config.process_tree_max_memory_mb);
        let mgr = Self {
            config,
            admission,
            limits,
            state: Arc::new(SyncMutex::new(SessionState::default())),
            reaper_started: AtomicBool::new(false),
            shutdown_flag: Arc::new(AtomicBool::new(false)),
            shutdown_notify: Arc::new(Notify::new()),
        };
        mgr.ensure_idle_reaper();
        mgr
    }

    pub fn active_count(&self) -> usize {
        let st = self.state.lock();
        st.sessions
            .values()
            .filter(|s| !s.check_child_exited_nonblocking() && s.is_alive())
            .count()
    }

    pub fn max_sessions(&self) -> usize {
        self.limits.max_sessions
    }

    pub fn limits(&self) -> SessionLimits {
        self.limits.clone()
    }

    pub fn list_all_summaries(&self) -> Vec<SessionSummary> {
        let sessions: Vec<Arc<Session>> = {
            let st = self.state.lock();
            st.sessions.values().cloned().collect()
        };
        let mut out = Vec::new();
        for s in sessions {
            if !s.check_child_exited_nonblocking() && s.is_alive() {
                out.push(s.summary());
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub async fn handle(&self, args: Value, call_ctx: &ToolCallContext) -> ToolCallOutput {
        if self.shutdown_flag.load(Ordering::Acquire) {
            return ToolCallOutput::business_error(
                "session_shutdown",
                "服务正在关闭，无法执行会话操作",
                false,
                None,
                None,
            );
        }

        let explicit_owner = args.get("ownerId").and_then(|v| v.as_str());
        let req_owner = normalize_owner_id(explicit_owner, Some(call_ctx.owner_id.as_str()));

        let action_raw = match args.get("action") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_lowercase())
                }
            }
            Some(_) => {
                return ToolCallOutput::business_error(
                    "invalid_arguments",
                    "action 必须是字符串（start/create/exec/status/list/close）",
                    false,
                    Some("请传入合法的 action 字段"),
                    None,
                );
            }
        };

        match action_raw.as_deref() {
            Some("start") | Some("create") => {
                self.handle_create(&args, &req_owner, &call_ctx.cancelled)
                    .await
            }
            Some("exec") => {
                self.handle_exec(&args, &req_owner, &call_ctx.cancelled)
                    .await
            }
            Some("status") => self.handle_status(&args, &req_owner).await,
            Some("list") => self.handle_list(&req_owner).await,
            Some("close") => self.handle_close(&args, &req_owner).await,
            None => {
                let has_sid = args
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let has_code = args
                    .get("code")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                if has_sid && has_code {
                    self.handle_exec(&args, &req_owner, &call_ctx.cancelled)
                        .await
                } else if has_sid {
                    ToolCallOutput::business_error(
                        "invalid_arguments",
                        "未指定 action 且缺少 code 参数；执行代码需要同时提供 sessionId 和 code",
                        false,
                        Some("请补充 code，或显式指定 action: start / create / exec / status / list / close"),
                        None,
                    )
                } else {
                    ToolCallOutput::business_error(
                        "invalid_arguments",
                        "缺少 action 参数（支持 start / create / exec / status / list / close）",
                        false,
                        Some("创建会话请传 action=\"create\" 或 \"start\"；执行代码请传 sessionId + code"),
                        None,
                    )
                }
            }
            Some(other) => ToolCallOutput::business_error(
                "invalid_action",
                format!("未知操作: {other}"),
                false,
                Some("支持的 action: start / create / exec / status / list / close"),
                None,
            ),
        }
    }

    pub async fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::SeqCst);
        self.shutdown_notify.notify_waiters();

        let all_sessions: Vec<Arc<Session>> = {
            let mut st = self.state.lock();
            st.sessions.drain().map(|(_, s)| s).collect()
        };

        for session in all_sessions {
            let _ = terminate_session(&session).await;
        }
    }

    fn ensure_idle_reaper(&self) {
        if self.shutdown_flag.load(Ordering::Acquire) {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self
            .reaper_started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }

        let state = Arc::clone(&self.state);
        let shutdown_flag = Arc::clone(&self.shutdown_flag);
        let shutdown_notify = Arc::clone(&self.shutdown_notify);
        let idle_timeout_ms = self.limits.idle_timeout_ms;
        let check_interval_ms = (idle_timeout_ms / 2).clamp(1_000, 30_000);

        handle.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(check_interval_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown_notify.notified() => break,
                    _ = ticker.tick() => {}
                }
                if shutdown_flag.load(Ordering::Acquire) {
                    break;
                }
                let now = now_epoch_ms();
                let to_reap: Vec<Arc<Session>> = {
                    let mut st = state.lock();
                    let mut remove_ids = Vec::new();
                    for (id, session) in &st.sessions {
                        let dead = session.check_child_exited_nonblocking() || !session.is_alive();
                        let idle_expired = !dead
                            && !session.executing.load(Ordering::Acquire)
                            && now.saturating_sub(
                                session.last_activity_ms.load(Ordering::Acquire),
                            ) > idle_timeout_ms;
                        if dead || idle_expired {
                            remove_ids.push(id.clone());
                        }
                    }
                    let mut collected = Vec::with_capacity(remove_ids.len());
                    for id in remove_ids {
                        if let Some(s) = st.sessions.remove(&id) {
                            collected.push(s);
                        }
                    }
                    collected
                };
                for session in to_reap {
                    let _ = terminate_session(&session).await;
                }
            }
        });
    }

    async fn prune_dead_sessions(&self) {
        let dead: Vec<Arc<Session>> = {
            let mut st = self.state.lock();
            let ids: Vec<String> = st
                .sessions
                .iter()
                .filter(|(_, s)| s.check_child_exited_nonblocking() || !s.is_alive())
                .map(|(id, _)| id.clone())
                .collect();
            let mut out = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(s) = st.sessions.remove(&id) {
                    out.push(s);
                }
            }
            out
        };
        for s in dead {
            let _ = terminate_session(&s).await;
        }
    }

    async fn remove_and_terminate(&self, session: &Arc<Session>) -> Option<JobRunnerMetadata> {
        {
            let mut st = self.state.lock();
            if let Some(cur) = st.sessions.get(&session.id) {
                if Arc::ptr_eq(cur, session) {
                    st.sessions.remove(&session.id);
                }
            }
        }
        terminate_session(session).await
    }

    async fn handle_create(
        &self,
        args: &Value,
        owner_id: &str,
        cancelled: &Arc<AtomicBool>,
    ) -> ToolCallOutput {
        self.ensure_idle_reaper();
        self.prune_dead_sessions().await;

        let language = match args.get("language") {
            None | Some(Value::Null) => "python".to_string(),
            Some(Value::String(s)) => {
                let norm = s.trim().to_lowercase();
                if norm.is_empty() {
                    "python".to_string()
                } else {
                    norm
                }
            }
            Some(_) => {
                return ToolCallOutput::business_error(
                    "invalid_arguments",
                    "language 必须是字符串（python/node/powershell/bash）",
                    false,
                    None,
                    None,
                );
            }
        };

        if !matches!(language.as_str(), "python" | "node" | "powershell" | "bash") {
            return ToolCallOutput::business_error(
                "unsupported_language",
                format!("不支持的会话语言: {language}"),
                false,
                Some("持久会话支持: python（默认）/ node / powershell / bash"),
                None,
            );
        }

        let cwd_path = match args.get("cwd").and_then(|v| v.as_str()).map(|s| s.trim()) {
            Some(s) if !s.is_empty() => {
                let p = PathBuf::from(s);
                if !p.is_dir() {
                    return ToolCallOutput::business_error(
                        "working_directory_missing",
                        format!("工作目录不存在或不是目录: {}", p.display()),
                        false,
                        Some("请确认 cwd 路径正确"),
                        Some(json!({ "commandStarted": false })),
                    );
                }
                std::path::absolute(&p).unwrap_or(p)
            }
            _ => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };

        let env_spec = args
            .get("env")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());

        let max_memory_mb = match parse_optional_u64(args, "maxMemoryMB") {
            Ok(Some(v)) => v,
            Ok(None) => self.limits.default_memory_mb,
            Err(msg) => {
                return ToolCallOutput::business_error("invalid_arguments", msg, false, None, None);
            }
        };
        if max_memory_mb < MIN_PROCESS_TREE_MEMORY_MB
            || max_memory_mb > self.config.process_tree_max_memory_mb
        {
            return ToolCallOutput::business_error(
                "invalid_memory_limit",
                format!(
                    "会话 maxMemoryMB 必须在 {}～{} 之间（当前: {}）",
                    MIN_PROCESS_TREE_MEMORY_MB,
                    self.config.process_tree_max_memory_mb,
                    max_memory_mb
                ),
                false,
                None,
                None,
            );
        }

        let explicit_request_mb = match parse_optional_u64(args, "memoryRequestMB") {
            Ok(v) => v,
            Err(msg) => {
                return ToolCallOutput::business_error("invalid_arguments", msg, false, None, None);
            }
        };
        if let Some(req_mb) = explicit_request_mb {
            if req_mb < MIN_PROCESS_TREE_MEMORY_MB || req_mb > max_memory_mb {
                return ToolCallOutput::business_error(
                    "invalid_memory_limit",
                    format!(
                        "会话 memoryRequestMB 必须在 {}～{}（maxMemoryMB）之间（当前: {}）",
                        MIN_PROCESS_TREE_MEMORY_MB, max_memory_mb, req_mb
                    ),
                    false,
                    None,
                    None,
                );
            }
        }
        let reservation_mb = self
            .admission
            .derive_memory_request_mb(max_memory_mb, explicit_request_mb);

        let cfg_clone = self.config.clone();
        let lang_clone = language.clone();
        let env_owned = env_spec.map(|s| s.to_string());
        let resolved = tokio::task::spawn_blocking(move || {
            resolve_repl_command(&cfg_clone, &lang_clone, env_owned.as_deref())
        })
        .await;
        let (interp_exe, interp_args, extra_bin_dir) = match resolved {
            Ok(Ok(cmd)) => cmd,
            Ok(Err((code, msg, hint))) => {
                return ToolCallOutput::business_error(
                    code,
                    msg,
                    false,
                    hint,
                    Some(json!({ "commandStarted": false })),
                );
            }
            Err(e) => {
                return ToolCallOutput::business_error(
                    "session_start_failed",
                    format!("解析解释器环境失败: {e}"),
                    false,
                    None,
                    Some(json!({ "commandStarted": false })),
                );
            }
        };

        let mut pending_guard = {
            let mut st = self.state.lock();
            if st.sessions.len() + st.pending_count >= self.limits.max_sessions {
                return ToolCallOutput::business_error(
                    "session_limit_reached",
                    format!(
                        "已达最大会话数量限制 ({})。请先关闭不需要的会话。",
                        self.limits.max_sessions
                    ),
                    true,
                    Some("这是持久会话局部限制，不等于整机内存不足；请使用 action=\"list\" / \"close\" 释放自己不再使用的会话"),
                    Some(json!({
                        "commandStarted": false,
                        "activeSessions": st.sessions.len(),
                        "maxSessions": self.limits.max_sessions
                    })),
                );
            }
            let reserved_total: u64 = st
                .sessions
                .values()
                .filter(|s| s.is_alive())
                .map(|s| s.reservation_mb)
                .sum::<u64>()
                .saturating_add(st.pending_memory_mb);
            if reserved_total.saturating_add(reservation_mb) > self.limits.max_total_memory_mb {
                return ToolCallOutput::business_error(
                    "session_memory_budget_exceeded",
                    format!(
                        "会话总内存请求量将超限：当前 {}MB + 新会话 {}MB > 上限 {}MB",
                        reserved_total, reservation_mb, self.limits.max_total_memory_mb
                    ),
                    true,
                    Some("这是持久会话局部额度，请先关闭旧会话或调小 maxMemoryMB / memoryRequestMB"),
                    Some(json!({
                        "commandStarted": false,
                        "reservedTotalMB": reserved_total,
                        "requestedMB": reservation_mb,
                        "maxTotalMemoryMB": self.limits.max_total_memory_mb
                    })),
                );
            }
            st.pending_count += 1;
            st.pending_memory_mb = st.pending_memory_mb.saturating_add(reservation_mb);
            PendingReservationGuard {
                state: Arc::clone(&self.state),
                reservation_mb,
                armed: true,
            }
        };

        if cancelled.load(Ordering::Acquire) {
            return ToolCallOutput::business_error(
                "cancelled_before_start",
                "会话创建已取消，进程未启动",
                false,
                None,
                Some(json!({
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "cancelled_before_start",
                })),
            );
        }

        let cancel_bridge = CancelBridge::new(cancelled);
        let lease = match self
            .admission
            .acquire_cancellable(
                LeaseRequest {
                    owner_id: owner_id.to_string(),
                    reservation_mb,
                    admission_budget_ms: 8_000,
                    retry_attempt: 0,
                    control: false,
                },
                cancel_bridge.receiver(),
            )
            .await
        {
            Ok(lease) => lease,
            Err(err) => {
                drop(cancel_bridge);
                let retryable = err.code != "admission_aborted";
                let msg = if err.code == "admission_aborted" {
                    "Session 尚未启动；调用已取消".to_string()
                } else {
                    format!(
                        "Session 尚未启动；{}（建议 {}ms 后重试）",
                        err.message, err.retry_after_ms
                    )
                };
                return ToolCallOutput::business_error(
                    &err.code,
                    msg,
                    retryable,
                    if retryable {
                        Some("请先检查 admissionDecision.blockedBy，不要为腾额度关闭他人会话")
                    } else {
                        None
                    },
                    Some(json!({
                        "commandStarted": false,
                        "mayHaveStarted": false,
                        "queueWaitMs": err.queue_wait_ms,
                        "retryAfterMs": err.retry_after_ms,
                        "admissionDecision": err.admission_decision
                    })),
                );
            }
        };
        drop(cancel_bridge);

        if cancelled.load(Ordering::Acquire) {
            lease.release();
            return ToolCallOutput::business_error(
                "cancelled_before_start",
                "会话创建已取消，进程未启动",
                false,
                None,
                Some(json!({
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "cancelled_before_start",
                })),
            );
        }

        if self.shutdown_flag.load(Ordering::Acquire) {
            lease.release();
            return ToolCallOutput::business_error(
                "session_shutdown",
                "服务正在关闭，Session 进程未启动",
                false,
                None,
                Some(json!({ "commandStarted": false })),
            );
        }

        let current_exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                lease.release();
                return ToolCallOutput::business_error(
                    "session_start_failed",
                    format!("无法解析当前可执行文件路径: {e}"),
                    false,
                    None,
                    Some(json!({ "commandStarted": false })),
                );
            }
        };

        let (meta_path, ctrl_path) = make_temp_job_paths(&self.config, "session");
        let mut job_files_guard = JobFilesGuard::new(meta_path.clone(), ctrl_path.clone());
        let jr_args = build_job_runner_args(
            max_memory_mb,
            &meta_path,
            Some(&ctrl_path),
            Some(&cwd_path),
            None,
            Some((interp_exe.as_str(), &interp_args)),
        );
        let mut cmd = build_session_job_command(
            &current_exe,
            &jr_args,
            &cwd_path,
            extra_bin_dir.as_deref(),
        );

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                lease.release();
                return ToolCallOutput::business_error(
                    "session_start_failed",
                    format!("启动会话进程失败: {e}"),
                    false,
                    None,
                    Some(json!({ "commandStarted": false })),
                );
            }
        };
        if let Some(pid) = child.id() {
            assign_pid_to_parent_job(pid);
        }

        let pid = child.id().unwrap_or(0);
        let Some(child_stdin) = child.stdin.take() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            lease.release();
            return ToolCallOutput::business_error(
                "session_start_failed",
                "会话 stdin 管道不可用",
                false,
                None,
                Some(json!({ "commandStarted": false })),
            );
        };
        let Some(mut child_stdout) = child.stdout.take() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            lease.release();
            return ToolCallOutput::business_error(
                "session_start_failed",
                "会话 stdout 管道不可用",
                false,
                None,
                Some(json!({ "commandStarted": false })),
            );
        };
        let Some(mut child_stderr) = child.stderr.take() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            lease.release();
            return ToolCallOutput::business_error(
                "session_start_failed",
                "会话 stderr 管道不可用",
                false,
                None,
                Some(json!({ "commandStarted": false })),
            );
        };

        let hub = StreamHub::new();
        {
            let hub_out = Arc::clone(&hub);
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                loop {
                    match child_stdout.read(&mut buf).await {
                        Ok(0) | Err(_) => {
                            hub_out.stdout.lock().eof = true;
                            hub_out.bump();
                            break;
                        }
                        Ok(n) => {
                            hub_out.stdout.lock().push_capped(&buf[..n]);
                            hub_out.bump();
                        }
                    }
                }
            });
        }
        {
            let hub_err = Arc::clone(&hub);
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                loop {
                    match child_stderr.read(&mut buf).await {
                        Ok(0) | Err(_) => {
                            hub_err.stderr.lock().eof = true;
                            hub_err.bump();
                            break;
                        }
                        Ok(n) => {
                            hub_err.stderr.lock().push_capped(&buf[..n]);
                            hub_err.bump();
                        }
                    }
                }
            });
        }

        // 等待 --job-runner 确认子进程已挂载 Job 并恢复运行
        let ready_deadline = Instant::now() + Duration::from_millis(JOB_READY_TIMEOUT_MS);
        let mut started_ok = false;
        let mut start_cancelled = false;
        let mut start_error_detail: Option<String> = None;
        while Instant::now() < ready_deadline {
            if cancelled.load(Ordering::Acquire) {
                start_cancelled = true;
                break;
            }
            if let Ok(meta) = read_job_metadata(&meta_path) {
                if meta.command_started {
                    started_ok = true;
                    break;
                }
                if let Some(err_type) = meta.start_error_type {
                    start_error_detail = Some(match meta.start_error_code {
                        Some(code) => format!("{err_type} (Win32 error {code})"),
                        None => err_type,
                    });
                    break;
                }
            }
            if matches!(child.try_wait(), Ok(Some(_))) {
                if let Ok(meta) = read_job_metadata(&meta_path) {
                    if let Some(err_type) = meta.start_error_type {
                        start_error_detail = Some(err_type);
                    }
                }
                if start_error_detail.is_none() {
                    let err_tail = String::from_utf8_lossy(&hub.stderr.lock().bytes)
                        .trim()
                        .to_string();
                    start_error_detail = Some(if err_tail.is_empty() {
                        "payload_start_failed".to_string()
                    } else {
                        err_tail
                    });
                }
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        if !started_ok || start_cancelled {
            write_cancel_control_file(&ctrl_path);
            let wait_res =
                tokio::time::timeout(Duration::from_millis(TERMINATE_GRACE_MS), child.wait()).await;
            if wait_res.is_err() {
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            }
            lease.release();
            if start_cancelled {
                return ToolCallOutput::business_error(
                    "cancelled",
                    "会话创建已取消并终止进程树",
                    false,
                    None,
                    Some(json!({
                        "commandStarted": started_ok,
                        "cancelled": true,
                        "errorType": "cancelled",
                    })),
                );
            }
            let detail = start_error_detail
                .unwrap_or_else(|| "Windows Job Object 未在规定时间内确认会话启动".to_string());
            return ToolCallOutput::business_error(
                "session_start_failed",
                format!("会话启动失败: {detail}"),
                false,
                Some("请检查对应解释器是否可用及工作目录是否有效"),
                Some(json!({ "commandStarted": false })),
            );
        }

        lease.mark_started();
        let now = now_epoch_ms();
        let id = uuid::Uuid::new_v4().to_string();
        let cwd_str = cwd_path.to_string_lossy().to_string();

        let session = Arc::new(Session {
            id: id.clone(),
            owner_id: owner_id.to_string(),
            language: language.clone(),
            cwd: cwd_str.clone(),
            pid,
            max_memory_mb,
            reservation_mb,
            meta_path,
            ctrl_path,
            created_at_ms: now,
            last_activity_ms: AtomicU64::new(now),
            exec_count: AtomicU64::new(0),
            alive: AtomicBool::new(true),
            closed_flag: AtomicBool::new(false),
            executing: AtomicBool::new(false),
            current_memory_bits: AtomicU64::new(0.0f64.to_bits()),
            exec_lock: AsyncMutex::new(()),
            stdin: AsyncMutex::new(Some(child_stdin)),
            child: AsyncMutex::new(Some(child)),
            hub,
            lease: SyncMutex::new(Some(lease)),
        });

        {
            let mut st = self.state.lock();
            st.pending_count = st.pending_count.saturating_sub(1);
            st.pending_memory_mb = st.pending_memory_mb.saturating_sub(reservation_mb);
            pending_guard.disarm();
            job_files_guard.disarm();
            st.sessions.insert(id.clone(), Arc::clone(&session));
        }

        let text = format!(
            "✅ 会话已创建\nID: {}\nownerId: {}\n语言: {}\n工作目录: {}\n调度请求: {}MB\n内存硬上限: {}MB",
            id, owner_id, language, cwd_str, reservation_mb, max_memory_mb
        );
        ToolCallOutput::ok(
            text,
            Some(json!({
                "ok": true,
                "action": "create",
                "sessionId": id,
                "ownerId": owner_id,
                "language": language,
                "cwd": cwd_str,
                "pid": pid,
                "reservationMB": reservation_mb,
                "maxMemoryMB": max_memory_mb,
            })),
        )
    }

    async fn handle_exec(
        &self,
        args: &Value,
        owner_id: &str,
        cancelled: &Arc<AtomicBool>,
    ) -> ToolCallOutput {
        let Some(session_id) = args
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "exec 操作需要 sessionId 参数",
                false,
                Some("请先用 action=\"create\"（或 \"start\"）创建会话，或用 action=\"list\" 查看已有会话"),
                None,
            );
        };

        let Some(code) = args.get("code").and_then(|v| v.as_str()) else {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "exec 操作需要 code 参数",
                false,
                None,
                None,
            );
        };
        if code.is_empty() {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "code 不能为空字符串",
                false,
                None,
                None,
            );
        }

        let timeout_ms = match parse_optional_u64(args, "timeout") {
            Ok(Some(v)) => {
                if v < MIN_EXEC_TIMEOUT_MS || v > MAX_EXEC_TIMEOUT_MS {
                    return ToolCallOutput::business_error(
                        "invalid_arguments",
                        format!(
                            "timeout 必须在 {}～{} ms 之间（当前: {}）",
                            MIN_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS, v
                        ),
                        false,
                        None,
                        None,
                    );
                }
                v
            }
            Ok(None) => DEFAULT_EXEC_TIMEOUT_MS,
            Err(msg) => {
                return ToolCallOutput::business_error("invalid_arguments", msg, false, None, None);
            }
        };

        let delivery_mode =
            DeliveryMode::from_opt(args.get("deliveryMode").and_then(|v| v.as_str()));
        let max_lines = parse_optional_usize(args, "maxLines");
        let max_output = parse_optional_usize(args, "maxOutput");

        let session = {
            let st = self.state.lock();
            st.sessions.get(session_id).cloned()
        };
        let Some(session) = session else {
            return ToolCallOutput::business_error(
                "session_not_found",
                format!("会话 {session_id} 不存在或已过期关闭"),
                false,
                Some("请用 action=\"list\" 查看当前归属会话，或创建新会话"),
                Some(json!({ "sessionId": session_id })),
            );
        };

        if session.owner_id != owner_id {
            return ToolCallOutput::business_error(
                "owner_mismatch",
                format!("会话 {session_id} 不属于当前 owner，拒绝访问"),
                false,
                Some("请使用当前 owner 创建的会话，或传入匹配的 ownerId"),
                Some(json!({ "sessionId": session_id })),
            );
        }

        if cancelled.load(Ordering::Acquire) {
            return ToolCallOutput::business_error(
                "cancelled_before_start",
                "会话执行已取消，命令未发送",
                false,
                None,
                Some(json!({
                    "sessionId": session_id,
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "cancelled_before_start",
                })),
            );
        }

        // 同一会话严格串行执行（排队等待期间支持取消）
        let _exec_guard = tokio::select! {
            biased;
            _ = wait_for_atomic_true(cancelled) => {
                return ToolCallOutput::business_error(
                    "cancelled_before_start",
                    "会话执行在排队等待时已取消，命令未发送",
                    false,
                    None,
                    Some(json!({
                        "sessionId": session_id,
                        "commandStarted": false,
                        "mayHaveStarted": false,
                        "errorType": "cancelled_before_start",
                    })),
                );
            }
            guard = session.exec_lock.lock() => guard,
        };

        if cancelled.load(Ordering::Acquire) {
            return ToolCallOutput::business_error(
                "cancelled_before_start",
                "会话执行已取消，命令未发送",
                false,
                None,
                Some(json!({
                    "sessionId": session_id,
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "cancelled_before_start",
                })),
            );
        }

        if session.check_child_exited_nonblocking() || !session.is_alive() {
            let _ = self.remove_and_terminate(&session).await;
            return ToolCallOutput::business_error(
                "session_dead",
                format!("会话 {session_id} 已死亡（进程已退出）"),
                false,
                Some("请重新创建会话"),
                Some(json!({
                    "sessionId": session_id,
                    "sessionAlive": false,
                    "killed": true,
                    "killReason": "crash",
                })),
            );
        }

        session.executing.store(true, Ordering::Release);
        session
            .last_activity_ms
            .store(now_epoch_ms(), Ordering::Release);
        session.exec_count.fetch_add(1, Ordering::Relaxed);
        let _executing_guard = ExecutingGuard {
            session: Arc::clone(&session),
        };

        // 清空上一轮可能残留的零星输出
        {
            session.hub.stdout.lock().clear();
            session.hub.stderr.lock().clear();
        }

        let sentinel = format!("__SANDBOX_SENTINEL_{}__", uuid::Uuid::new_v4().simple());
        let payload_cow = if session.language == "bash" {
            code.replace("\r\n", "\n")
        } else {
            code.to_string()
        };
        let code_b64 = base64::engine::general_purpose::STANDARD.encode(payload_cow.as_bytes());
        let wire_line = format!("{sentinel} {code_b64}\n");

        let started_at = Instant::now();
        {
            let mut stdin_guard = session.stdin.lock().await;
            let write_res = match stdin_guard.as_mut() {
                Some(stdin) => match stdin.write_all(wire_line.as_bytes()).await {
                    Ok(()) => stdin.flush().await,
                    Err(e) => Err(e),
                },
                None => Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "REPL stdin 已关闭",
                )),
            };
            drop(stdin_guard);
            if let Err(e) = write_res {
                let _ = self.remove_and_terminate(&session).await;
                return ToolCallOutput::business_error(
                    "session_write_failed",
                    format!("向会话 {session_id} 写入代码失败: {e}"),
                    false,
                    Some("会话进程已异常退出，请重新创建会话"),
                    Some(json!({
                        "sessionId": session_id,
                        "sessionAlive": false,
                        "killed": true,
                        "killReason": "crash",
                    })),
                );
            }
        }

        let deadline = started_at + Duration::from_millis(timeout_ms);
        let mut rev_rx = session.hub.rev_tx.subscribe();
        let mut mem_ticker = tokio::time::interval(Duration::from_millis(100));
        mem_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        mem_ticker.tick().await;

        let mut stdout_scan_offset: u64 = 0;
        let mut stderr_scan_offset: u64 = 0;
        let sentinel_overlap = sentinel.len() + 32;

        let outcome = loop {
            rev_rx.borrow_and_update();

            let check_result = {
                let mut out_buf = session.hub.stdout.lock();
                let mut err_buf = session.hub.stderr.lock();
                let out_start = (stdout_scan_offset.saturating_sub(out_buf.dropped_bytes) as usize)
                    .min(out_buf.bytes.len())
                    .saturating_sub(sentinel_overlap);
                let err_start = (stderr_scan_offset.saturating_sub(err_buf.dropped_bytes) as usize)
                    .min(err_buf.bytes.len())
                    .saturating_sub(sentinel_overlap);
                let out_hit = find_stdout_sentinel_from(&out_buf.bytes, &sentinel, out_start);
                let err_hit = find_stderr_sentinel_from(&err_buf.bytes, &sentinel, err_start);
                if out_hit.is_none() {
                    stdout_scan_offset = out_buf
                        .dropped_bytes
                        .saturating_add(out_buf.bytes.len() as u64);
                }
                if err_hit.is_none() {
                    stderr_scan_offset = err_buf
                        .dropped_bytes
                        .saturating_add(err_buf.bytes.len() as u64);
                }
                if let (Some((out_end, out_consume, exit_code)), Some((err_end, err_consume))) =
                    (out_hit, err_hit)
                {
                    let stdout_bytes = out_buf.bytes[..out_end].to_vec();
                    out_buf.bytes.drain(..out_consume);
                    out_buf.dropped_bytes = 0;
                    let stderr_bytes = err_buf.bytes[..err_end].to_vec();
                    err_buf.bytes.drain(..err_consume);
                    err_buf.dropped_bytes = 0;
                    Some(Ok((stdout_bytes, stderr_bytes, exit_code)))
                } else if (out_buf.eof && err_buf.eof)
                    || session.closed_flag.load(Ordering::Acquire)
                {
                    Some(Err(()))
                } else {
                    None
                }
            };

            match check_result {
                Some(Ok((stdout_bytes, stderr_bytes, exit_code))) => {
                    session.refresh_memory_from_metadata();
                    break ExecOutcome::Completed {
                        stdout_bytes,
                        stderr_bytes,
                        exit_code,
                    };
                }
                Some(Err(())) => {
                    let was_closed = session.closed_flag.load(Ordering::Acquire);
                    let final_meta = self.remove_and_terminate(&session).await;
                    let mem_hit = final_meta
                        .as_ref()
                        .map(|m| m.memory_limit_hit)
                        .unwrap_or(false);
                    let peak_mb = final_meta
                        .as_ref()
                        .map(|m| m.peak_memory_bytes as f64 / (1024.0 * 1024.0));
                    let (stdout_bytes, stderr_bytes) = drain_partial_buffers(&session.hub, &sentinel);
                    let reason = if mem_hit {
                        "memory"
                    } else if was_closed {
                        "closed"
                    } else {
                        "crash"
                    };
                    break ExecOutcome::Killed {
                        reason,
                        stdout_bytes,
                        stderr_bytes,
                        peak_memory_mb: peak_mb,
                    };
                }
                None => {}
            }

            tokio::select! {
                biased;
                _ = wait_for_atomic_true(cancelled) => {
                    let final_meta = self.remove_and_terminate(&session).await;
                    let peak_mb = final_meta
                        .as_ref()
                        .map(|m| m.peak_memory_bytes as f64 / (1024.0 * 1024.0));
                    let (stdout_bytes, stderr_bytes) = drain_partial_buffers(&session.hub, &sentinel);
                    break ExecOutcome::Killed {
                        reason: "cancelled",
                        stdout_bytes,
                        stderr_bytes,
                        peak_memory_mb: peak_mb,
                    };
                }
                _ = rev_rx.changed() => {}
                _ = tokio::time::sleep_until(deadline) => {
                    let final_meta = self.remove_and_terminate(&session).await;
                    let peak_mb = final_meta
                        .as_ref()
                        .map(|m| m.peak_memory_bytes as f64 / (1024.0 * 1024.0));
                    let (stdout_bytes, stderr_bytes) = drain_partial_buffers(&session.hub, &sentinel);
                    break ExecOutcome::Killed {
                        reason: "timeout",
                        stdout_bytes,
                        stderr_bytes,
                        peak_memory_mb: peak_mb,
                    };
                }
                _ = mem_ticker.tick() => {
                    if let Ok(meta) = read_job_metadata(&session.meta_path) {
                        let mem_mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
                        session.update_observed_memory(mem_mb);
                        if meta.memory_limit_hit {
                            let final_meta = self.remove_and_terminate(&session).await;
                            let peak_mb = final_meta
                                .as_ref()
                                .map(|m| m.peak_memory_bytes as f64 / (1024.0 * 1024.0))
                                .or(Some(mem_mb));
                            let (stdout_bytes, stderr_bytes) = drain_partial_buffers(&session.hub, &sentinel);
                            break ExecOutcome::Killed {
                                reason: "memory",
                                stdout_bytes,
                                stderr_bytes,
                                peak_memory_mb: peak_mb,
                            };
                        }
                    }
                }
            }
        };

        let elapsed_ms = started_at.elapsed().as_millis() as u64;

        match outcome {
            ExecOutcome::Completed {
                stdout_bytes,
                stderr_bytes,
                exit_code,
            } => {
                let elapsed_str = format_elapsed(elapsed_ms);
                let delivered = deliver_output(
                    &self.config,
                    &stdout_bytes,
                    &stderr_bytes,
                    delivery_mode,
                    false,
                    "full",
                    max_lines,
                    20,
                    max_output,
                    None,
                    None,
                );
                let peak_mb = session.current_memory_mb();
                let mut parts = Vec::new();
                if exit_code == 0 {
                    parts.push(format!(
                        "✅ 执行完成 | {elapsed_str} | 峰值内存 {:.1}MB",
                        peak_mb
                    ));
                } else {
                    parts.push(format!(
                        "⚠️ 执行结束 (exitCode={exit_code}) | {elapsed_str} | 峰值内存 {:.1}MB",
                        peak_mb
                    ));
                }
                if !delivered.stdout_text.is_empty() {
                    parts.push(String::new());
                    parts.push(delivered.stdout_text.clone());
                }
                if !delivered.stderr_text.is_empty() {
                    parts.push(String::new());
                    parts.push(format!("⚠️ {}", delivered.stderr_text));
                }
                append_artifact_summary(&mut parts, &delivered);

                let mut sc = json!({
                    "ok": exit_code == 0,
                    "sessionId": session.id,
                    "sessionAlive": true,
                    "language": session.language,
                    "exitCode": exit_code,
                    "killed": false,
                    "killReason": Value::Null,
                    "commandStarted": true,
                    "totalMs": elapsed_ms,
                    "peakMemoryMB": (peak_mb * 10.0).round() / 10.0,
                    "deliveryMode": delivered.mode,
                    "artifact": delivered.artifact,
                });
                if exit_code != 0 {
                    sc["error"] = json!({
                        "code": "non_zero_exit",
                        "message": format!("会话代码执行以非零退出码结束 (exitCode={exit_code})"),
                        "retryable": false,
                    });
                }

                ToolCallOutput::ok(parts.join("\n"), Some(sc))
            }
            ExecOutcome::Killed {
                reason,
                stdout_bytes,
                stderr_bytes,
                peak_memory_mb,
            } => {
                let delivered = deliver_output(
                    &self.config,
                    &stdout_bytes,
                    &stderr_bytes,
                    delivery_mode,
                    true,
                    "full",
                    max_lines,
                    20,
                    max_output,
                    None,
                    Some(reason),
                );
                render_killed_exec_output(
                    &session.id,
                    &session.language,
                    session.max_memory_mb,
                    timeout_ms,
                    elapsed_ms,
                    reason,
                    peak_memory_mb,
                    &delivered,
                )
            }
        }
    }

    async fn handle_status(&self, args: &Value, owner_id: &str) -> ToolCallOutput {
        self.prune_dead_sessions().await;
        let Some(session_id) = args
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "status 操作需要 sessionId 参数",
                false,
                None,
                None,
            );
        };

        let session = {
            let st = self.state.lock();
            st.sessions.get(session_id).cloned()
        };
        let Some(session) = session else {
            return ToolCallOutput::business_error(
                "session_not_found",
                format!("会话 {session_id} 不存在"),
                false,
                None,
                Some(json!({ "sessionId": session_id })),
            );
        };
        if session.owner_id != owner_id {
            return ToolCallOutput::business_error(
                "owner_mismatch",
                format!("会话 {session_id} 不属于当前 owner，拒绝访问"),
                false,
                None,
                Some(json!({ "sessionId": session_id })),
            );
        }

        let summary = session.summary();
        let uptime_str = format_elapsed(summary.uptime_ms);
        let status_label = if summary.alive {
            "🟢 活跃"
        } else {
            "🔴 已死亡"
        };
        let text = format!(
            "📊 会话 {}\nownerId: {}\n状态: {}\n语言: {}\n工作目录: {}\n内存峰值: {}MB / 硬上限 {}MB（调度请求 {}MB）\n运行时间: {}\n执行次数: {}",
            summary.id,
            summary.owner_id,
            status_label,
            summary.language,
            summary.cwd,
            summary.memory_mb,
            summary.max_memory_mb,
            summary.reservation_mb,
            uptime_str,
            summary.exec_count,
        );
        ToolCallOutput::ok(
            text,
            Some(json!({
                "ok": true,
                "action": "status",
                "session": {
                    "id": summary.id,
                    "ownerId": summary.owner_id,
                    "language": summary.language,
                    "cwd": summary.cwd,
                    "alive": summary.alive,
                    "memoryMB": summary.memory_mb,
                    "maxMemoryMB": summary.max_memory_mb,
                    "reservationMB": summary.reservation_mb,
                    "uptime": uptime_str,
                    "uptimeMs": summary.uptime_ms,
                    "execCount": summary.exec_count,
                    "pid": session.pid,
                }
            })),
        )
    }

    async fn handle_list(&self, owner_id: &str) -> ToolCallOutput {
        self.prune_dead_sessions().await;
        let owned: Vec<(Arc<Session>, SessionSummary)> = {
            let st = self.state.lock();
            st.sessions
                .values()
                .filter(|s| s.owner_id == owner_id && s.is_alive())
                .map(|s| (Arc::clone(s), s.summary()))
                .collect()
        };

        let mut items = owned;
        items.sort_by(|a, b| a.1.id.cmp(&b.1.id));

        if items.is_empty() {
            return ToolCallOutput::ok(
                "📋 当前没有活跃会话",
                Some(json!({
                    "ok": true,
                    "action": "list",
                    "ownerId": owner_id,
                    "sessions": [],
                    "maxSessions": self.limits.max_sessions,
                })),
            );
        }

        let mut lines = vec![format!("📋 活跃会话 ({}):", items.len())];
        let mut sc_list = Vec::with_capacity(items.len());
        for (sess, s) in &items {
            let uptime = format_elapsed(s.uptime_ms);
            lines.push(format!(
                "  {} | owner={} | {} | {}MB/{}MB | 运行 {} | 执行 {} 次",
                s.id, s.owner_id, s.language, s.memory_mb, s.max_memory_mb, uptime, s.exec_count
            ));
            sc_list.push(json!({
                "id": s.id,
                "ownerId": s.owner_id,
                "language": s.language,
                "cwd": s.cwd,
                "alive": s.alive,
                "memoryMB": s.memory_mb,
                "maxMemoryMB": s.max_memory_mb,
                "reservationMB": s.reservation_mb,
                "uptime": uptime,
                "uptimeMs": s.uptime_ms,
                "execCount": s.exec_count,
                "pid": sess.pid,
            }));
        }

        ToolCallOutput::ok(
            lines.join("\n"),
            Some(json!({
                "ok": true,
                "action": "list",
                "ownerId": owner_id,
                "sessions": sc_list,
                "maxSessions": self.limits.max_sessions,
            })),
        )
    }

    async fn handle_close(&self, args: &Value, owner_id: &str) -> ToolCallOutput {
        let Some(session_id) = args
            .get("sessionId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "close 操作需要 sessionId 参数",
                false,
                None,
                None,
            );
        };

        let target = {
            let mut st = self.state.lock();
            match st.sessions.get(session_id) {
                None => None,
                Some(s) if s.owner_id != owner_id => {
                    return ToolCallOutput::business_error(
                        "owner_mismatch",
                        format!("会话 {session_id} 不属于当前 owner，拒绝关闭"),
                        false,
                        Some("严禁关闭其他 owner 的会话"),
                        Some(json!({ "sessionId": session_id })),
                    );
                }
                Some(_) => st.sessions.remove(session_id),
            }
        };

        let Some(session) = target else {
            return ToolCallOutput::business_error(
                "session_not_found",
                format!("会话 {session_id} 不存在或已关闭"),
                false,
                None,
                Some(json!({ "sessionId": session_id, "closed": false })),
            );
        };

        let _ = terminate_session(&session).await;
        ToolCallOutput::ok(
            format!("✅ 会话 {session_id} 已关闭并释放进程树与资源租约"),
            Some(json!({
                "ok": true,
                "action": "close",
                "sessionId": session_id,
                "closed": true,
            })),
        )
    }
}

async fn terminate_session(session: &Arc<Session>) -> Option<JobRunnerMetadata> {
    session.closed_flag.store(true, Ordering::Release);
    session.alive.store(false, Ordering::Release);
    session.hub.bump();

    // 先关闭 stdin，然后写 control-file = "cancel" 令 --job-runner 强杀整棵 Job 进程树
    {
        let mut stdin_guard = session.stdin.lock().await;
        let _ = stdin_guard.take();
    }
    write_cancel_control_file(&session.ctrl_path);

    {
        let mut child_guard = session.child.lock().await;
        if let Some(mut child) = child_guard.take() {
            let wait_res =
                tokio::time::timeout(Duration::from_millis(TERMINATE_GRACE_MS), child.wait()).await;
            if wait_res.is_err() {
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            }
        }
    }

    let final_meta = read_job_metadata(&session.meta_path).ok();
    if let Some(meta) = &final_meta {
        let mem_mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
        session.update_observed_memory(mem_mb);
    }
    session.release_lease();
    cleanup_job_files(&session.meta_path, &session.ctrl_path);
    final_meta
}

fn cleanup_job_files(meta_path: &Path, ctrl_path: &Path) {
    crate::win_job::cleanup_temp_job(meta_path, ctrl_path);
}

fn resolve_repl_command(
    cfg: &SandboxConfig,
    language: &str,
    env_spec: Option<&str>,
) -> Result<(String, Vec<String>, Option<PathBuf>), (&'static str, String, Option<&'static str>)> {
    match language {
        "python" => {
            let (py_exe, extra_dir) = resolve_python_env(env_spec);
            let runner_b64 =
                base64::engine::general_purpose::STANDARD.encode(PYTHON_REPL_RUNNER.as_bytes());
            let bootstrap = format!(
                "import base64;exec(base64.b64decode('{runner_b64}').decode('utf-8'))"
            );
            Ok((
                py_exe,
                vec!["-u".to_string(), "-c".to_string(), bootstrap],
                extra_dir,
            ))
        }
        "node" => {
            let node_exe = detect_environment()
                .node_path
                .clone()
                .unwrap_or_else(|| cfg.cold_worker_node_cmd.clone());
            let runner_b64 =
                base64::engine::general_purpose::STANDARD.encode(NODE_REPL_RUNNER.as_bytes());
            let bootstrap = format!("eval(Buffer.from('{runner_b64}','base64').toString('utf8'))");
            Ok((node_exe, vec!["-e".to_string(), bootstrap], None))
        }
        "powershell" => {
            let ps_exe = resolve_powershell_exe();
            let runner_b64 =
                base64::engine::general_purpose::STANDARD.encode(POWERSHELL_REPL_RUNNER.as_bytes());
            let bootstrap = format!(
                "Invoke-Expression ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{runner_b64}')))"
            );
            Ok((
                ps_exe,
                vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    bootstrap,
                ],
                None,
            ))
        }
        "bash" => {
            let Some(bash_exe) = detect_environment().bash_path.clone() else {
                return Err((
                    "bash_not_found",
                    "未检测到 Git Bash，无法创建 bash 会话".to_string(),
                    Some("请安装 Git for Windows，或改用 python / node / powershell 会话"),
                ));
            };
            Ok((
                bash_exe,
                vec![
                    "--noprofile".to_string(),
                    "--norc".to_string(),
                    "-c".to_string(),
                    BASH_REPL_RUNNER.to_string(),
                ],
                None,
            ))
        }
        other => Err((
            "unsupported_language",
            format!("不支持的会话语言: {other}"),
            Some("持久会话支持: python（默认）/ node / powershell / bash"),
        )),
    }
}

fn resolve_powershell_exe() -> String {
    if let Ok(sys_root) = std::env::var("SystemRoot") {
        let candidate = PathBuf::from(sys_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if candidate.is_file() {
            return candidate.to_string_lossy().to_string();
        }
    }
    "powershell.exe".to_string()
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn strip_preceding_newline(buf: &[u8], pos: usize) -> usize {
    if pos >= 2 && buf[pos - 2] == b'\r' && buf[pos - 1] == b'\n' {
        pos - 2
    } else if pos >= 1 && buf[pos - 1] == b'\n' {
        pos - 1
    } else {
        pos
    }
}

/// 从指定起始偏移在 stdout 缓冲区增量查找 `<sentinel>:<exit_code>\n`，返回 `(正文结束下标, 哨兵行消耗结束下标, exit_code)`。
fn find_stdout_sentinel_from(
    buf: &[u8],
    sentinel: &str,
    start_offset: usize,
) -> Option<(usize, usize, i32)> {
    let needle = format!("{sentinel}:");
    let start = start_offset.min(buf.len());
    let rel_pos = find_subslice(&buf[start..], needle.as_bytes())?;
    let pos = start + rel_pos;
    let after = pos + needle.len();
    let rel_nl = buf[after..].iter().position(|&b| b == b'\n')?;
    let nl_pos = after + rel_nl;
    let code_str = String::from_utf8_lossy(&buf[after..nl_pos]);
    let exit_code = code_str.trim().parse::<i32>().unwrap_or(0);
    let content_end = strip_preceding_newline(buf, pos);
    Some((content_end, nl_pos + 1, exit_code))
}

/// 在 stdout 缓冲区查找 `<sentinel>:<exit_code>\n`，返回 `(正文结束下标, 哨兵行消耗结束下标, exit_code)`。
fn find_stdout_sentinel(buf: &[u8], sentinel: &str) -> Option<(usize, usize, i32)> {
    find_stdout_sentinel_from(buf, sentinel, 0)
}

/// 从指定起始偏移在 stderr 缓冲区增量查找 `<sentinel>\n`，返回 `(正文结束下标, 哨兵行消耗结束下标)`。
fn find_stderr_sentinel_from(
    buf: &[u8],
    sentinel: &str,
    start_offset: usize,
) -> Option<(usize, usize)> {
    let needle = sentinel.as_bytes();
    let start = start_offset.min(buf.len());
    let rel_pos = find_subslice(&buf[start..], needle)?;
    let pos = start + rel_pos;
    let after = pos + needle.len();
    let rel_nl = buf[after..].iter().position(|&b| b == b'\n')?;
    let nl_pos = after + rel_nl;
    let content_end = strip_preceding_newline(buf, pos);
    Some((content_end, nl_pos + 1))
}

/// 在 stderr 缓冲区查找 `<sentinel>\n`，返回 `(正文结束下标, 哨兵行消耗结束下标)`。
fn find_stderr_sentinel(buf: &[u8], sentinel: &str) -> Option<(usize, usize)> {
    find_stderr_sentinel_from(buf, sentinel, 0)
}

fn drain_partial_buffers(hub: &StreamHub, sentinel: &str) -> (Vec<u8>, Vec<u8>) {
    let stdout_bytes = {
        let mut out = hub.stdout.lock();
        let bytes = if let Some((end, _, _)) = find_stdout_sentinel(&out.bytes, sentinel) {
            out.bytes[..end].to_vec()
        } else {
            out.bytes.clone()
        };
        out.clear();
        bytes
    };
    let stderr_bytes = {
        let mut err = hub.stderr.lock();
        let bytes = if let Some((end, _)) = find_stderr_sentinel(&err.bytes, sentinel) {
            err.bytes[..end].to_vec()
        } else {
            err.bytes.clone()
        };
        err.clear();
        bytes
    };
    (stdout_bytes, stderr_bytes)
}

fn append_artifact_summary(parts: &mut Vec<String>, delivered: &crate::output::DeliveredOutput) {
    if let Some(artifact) = &delivered.artifact {
        parts.push(String::new());
        let mode_str = match delivered.mode {
            DeliveryMode::Auto => "auto",
            DeliveryMode::Inline => "inline",
            DeliveryMode::File => "file",
            DeliveryMode::Manifest => "manifest",
        };
        parts.push(format!(
            "📦 输出交付: {} | complete={}",
            mode_str, delivered.complete
        ));
        parts.push(format!("  artifactId: {}", artifact.artifact_id));
        parts.push(format!("  manifest: {}", artifact.manifest_path));
        parts.push(format!(
            "  stdout: {} bytes / {} lines / sha256={}",
            delivered.stdout_stats.raw_bytes,
            delivered.stdout_stats.lines,
            delivered.stdout_stats.sha256
        ));
        parts.push(format!(
            "  stderr: {} bytes / {} lines / sha256={}",
            delivered.stderr_stats.raw_bytes,
            delivered.stderr_stats.lines,
            delivered.stderr_stats.sha256
        ));
        parts.push(format!(
            "  estimatedTokens: {} | expiresAt: {}",
            delivered.combined_estimated_tokens, artifact.expires_at
        ));
        if !delivered.reasons.is_empty() {
            parts.push(format!("  reasons: {}", delivered.reasons.join(", ")));
        }
    }
}

fn parse_optional_u64(args: &Value, key: &str) -> Result<Option<u64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            if let Some(n) = v.as_u64() {
                Ok(Some(n))
            } else if let Some(f) = v.as_f64() {
                if f.is_finite() && f >= 0.0 && f.fract() == 0.0 {
                    Ok(Some(f as u64))
                } else {
                    Err(format!("{key} 必须是非负整数"))
                }
            } else {
                Err(format!("{key} 必须是整数"))
            }
        }
    }
}

fn parse_optional_usize(args: &Value, key: &str) -> Option<usize> {
    parse_optional_u64(args, key)
        .ok()
        .flatten()
        .filter(|&v| v >= 1)
        .map(|v| v as usize)
}

pub fn format_elapsed(ms: u64) -> String {
    if ms < 1_000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else if ms < 3_600_000 {
        format!("{}m{}s", ms / 60_000, (ms % 60_000) / 1000)
    } else {
        format!("{}h{}m", ms / 3_600_000, (ms % 3_600_000) / 60_000)
    }
}

fn build_session_job_command(
    current_exe: &Path,
    jr_args: &[String],
    cwd_path: &Path,
    extra_bin_dir: Option<&Path>,
) -> Command {
    let mut cmd = Command::new(current_exe);
    cmd.args(jr_args)
        .current_dir(cwd_path)
        .env("PYTHONIOENCODING", "utf-8")
        .env_remove("PYTHONUTF8")
        .env("CUDA_VISIBLE_DEVICES", "-1")
        .env("SANDBOX_EPHEMERAL_JOB", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = extra_bin_dir {
        let cur_path = std::env::var("PATH").unwrap_or_default();
        let new_path = format!(
            "{};{};{}",
            dir.display(),
            dir.join("Scripts").display(),
            cur_path
        );
        cmd.env("PATH", new_path);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd
}

#[allow(clippy::too_many_arguments)]
fn render_killed_exec_output(
    session_id: &str,
    language: &str,
    max_memory_mb: u64,
    timeout_ms: u64,
    elapsed_ms: u64,
    reason: &'static str,
    peak_memory_mb: Option<f64>,
    delivered: &crate::output::DeliveredOutput,
) -> ToolCallOutput {
    let elapsed_str = format_elapsed(elapsed_ms);
    let error_type = match reason {
        "timeout" => Some("execution_timeout"),
        "memory" => Some("memory_limit_exceeded"),
        "cancelled" => Some("cancelled"),
        "closed" => Some("session_closed"),
        _ => Some("session_crashed"),
    };
    let (headline, error_message) = match reason {
        "timeout" => (
            format!(
                "💀 execution_timeout（单次执行超过 {}ms；持久会话已因超时被终止清理，原内存变量已释放，请重新 create 会话后再试） | {elapsed_str}",
                timeout_ms
            ),
            "持久会话已因超时被终止清理，原内存变量已释放，请重新 create 会话后再试".to_string(),
        ),
        "memory" => (
            format!(
                "💀 memory_limit_exceeded（触发进程树硬内存上限 {}MB；持久会话已终止清理，原内存变量已释放，请重新 create 会话后再试） | {elapsed_str}",
                max_memory_mb
            ),
            "持久会话已因内存超限被终止清理，原内存变量已释放，请重新 create 会话后再试".to_string(),
        ),
        "cancelled" => (
            format!(
                "⏹️ 执行已取消；持久会话已终止清理，原内存变量已释放，请重新 create 会话后再试 | {elapsed_str}"
            ),
            "持久会话已因取消被终止清理，原内存变量已释放，请重新 create 会话后再试".to_string(),
        ),
        "closed" => (
            format!("🛑 会话在执行期间被关闭，原内存变量已释放 | {elapsed_str}"),
            "会话在执行期间已关闭，原内存变量已释放".to_string(),
        ),
        _ => (
            format!(
                "💀 会话进程意外退出 (crash)；持久会话已终止清理，原内存变量已释放，请重新 create 会话后再试 | {elapsed_str}"
            ),
            "会话进程意外退出并已终止清理，原内存变量已释放，请重新 create 会话后再试".to_string(),
        ),
    };
    let mut parts = vec![headline];
    if !delivered.stdout_text.is_empty() {
        parts.push(String::new());
        parts.push(delivered.stdout_text.clone());
    }
    if !delivered.stderr_text.is_empty() {
        parts.push(String::new());
        parts.push(format!("⚠️ {}", delivered.stderr_text));
    }
    append_artifact_summary(&mut parts, delivered);

    ToolCallOutput::ok(
        parts.join("\n"),
        Some(json!({
            "ok": false,
            "error": {
                "code": error_type.unwrap_or("session_killed"),
                "message": error_message,
                "retryable": false,
            },
            "errorType": error_type,
            "sessionId": session_id,
            "sessionAlive": false,
            "language": language,
            "commandStarted": true,
            "totalMs": elapsed_ms,
            "cancelled": reason == "cancelled",
            "killed": true,
            "killReason": reason,
            "peakMemoryMB": peak_memory_mb.map(|m| (m * 10.0).round() / 10.0),
            "artifact": delivered.artifact,
        })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::{ChannelStats, DeliveredOutput};
    use std::ffi::OsStr;

    fn empty_delivered() -> DeliveredOutput {
        let zero = ChannelStats {
            raw_bytes: 0,
            lines: 0,
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_string(),
            estimated_tokens: 0,
        };
        DeliveredOutput {
            requested_mode: DeliveryMode::Auto,
            mode: DeliveryMode::File,
            complete: false,
            stdout_text: String::new(),
            stderr_text: String::new(),
            stdout_stats: zero.clone(),
            stderr_stats: zero,
            combined_raw_bytes: 0,
            combined_lines: 0,
            combined_estimated_tokens: 0,
            artifact: None,
            reasons: vec!["interrupted_preserve_partial".to_string()],
        }
    }

    #[test]
    fn job_ready_timeout_is_relaxed_to_ten_seconds() {
        assert_eq!(JOB_READY_TIMEOUT_MS, 10_000);
    }

    #[test]
    fn timeout_killed_session_reports_not_retryable_and_not_alive() {
        let delivered = empty_delivered();
        let out = render_killed_exec_output(
            "sess-1",
            "python",
            256,
            5_000,
            5_012,
            "timeout",
            Some(32.4),
            &delivered,
        );
        let sc = out.structured.expect("structured output required");
        assert_eq!(sc["ok"], json!(false));
        assert_eq!(sc["error"]["code"], json!("execution_timeout"));
        assert_eq!(sc["error"]["retryable"], json!(false));
        assert_eq!(sc["sessionAlive"], json!(false));
        assert_eq!(sc["killed"], json!(true));
        assert_eq!(sc["killReason"], json!("timeout"));
        assert!(out
            .text
            .contains("持久会话已因超时被终止清理，原内存变量已释放，请重新 create 会话后再试"));
        assert_eq!(
            sc["error"]["message"],
            json!("持久会话已因超时被终止清理，原内存变量已释放，请重新 create 会话后再试")
        );
    }

    #[test]
    fn killed_session_all_reasons_mark_non_retryable_and_dead() {
        let delivered = empty_delivered();
        for reason in ["timeout", "memory", "cancelled", "closed", "crash"] {
            let out = render_killed_exec_output(
                "sess-2",
                "node",
                256,
                1_000,
                1_005,
                reason,
                None,
                &delivered,
            );
            let sc = out.structured.expect("structured output required");
            assert_eq!(sc["error"]["retryable"], json!(false), "reason={reason}");
            assert_eq!(sc["sessionAlive"], json!(false), "reason={reason}");
            assert_eq!(sc["killed"], json!(true), "reason={reason}");
        }
    }

    #[test]
    fn session_job_command_injects_ephemeral_job_marker() {
        let cmd = build_session_job_command(
            Path::new("sandbox-mcp.exe"),
            &["--job-runner".to_string()],
            Path::new("."),
            None,
        );
        let has_marker = cmd.as_std().get_envs().any(|(k, v)| {
            k == OsStr::new("SANDBOX_EPHEMERAL_JOB") && v == Some(OsStr::new("1"))
        });
        assert!(has_marker, "session command must inject SANDBOX_EPHEMERAL_JOB=1");
    }
}
