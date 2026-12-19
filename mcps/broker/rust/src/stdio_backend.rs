use crate::config::StdioLaunchSpec;
use crate::lifecycle::{is_fatal_backend_transport_message, remaining_budget_ms};
use crate::logging::BrokerLogger;
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch, Mutex as TokioMutex, Notify};
use tokio::time::{sleep, timeout, Duration};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
mod broker_job {
    use super::OnceLock;
    use std::mem::{size_of, zeroed};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    struct JobHandle(usize);

    static BROKER_JOB: OnceLock<Option<JobHandle>> = OnceLock::new();

    fn get_or_init_job() -> Option<HANDLE> {
        let holder = BROKER_JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(null_mut(), null_mut());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(JobHandle(job as usize))
        });
        holder.as_ref().map(|h| h.0 as HANDLE)
    }

    pub fn assign_pid(pid: u32) -> bool {
        let Some(job) = get_or_init_job() else {
            return false;
        };
        unsafe {
            let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc_handle.is_null() {
                return false;
            }
            let ok = AssignProcessToJobObject(job, proc_handle) != 0;
            CloseHandle(proc_handle);
            ok
        }
    }
}

#[derive(Debug, Clone)]
pub struct DrainControlSpec {
    pub drain_method: String,
    pub resume_method: Option<String>,
    pub strict: bool,
    pub allow_legacy_node_fallback: bool,
}

#[derive(Debug, Clone)]
pub enum GracefulCloseOutcome {
    AlreadyIdle,
    ExitedCleanly {
        pid: Option<u32>,
        generation: u64,
        can_shutdown_ms: Option<u64>,
        exit_wait_ms: u64,
    },
    BusyBeforeClose {
        pid: Option<u32>,
        generation: u64,
        detail: String,
        blocking_reasons: Vec<String>,
    },
    TimedOutStillExiting {
        pid: Option<u32>,
        generation: u64,
    },
    StillExiting {
        pid: Option<u32>,
        generation: u64,
    },
}

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MAX_STDERR_BYTES: usize = 8000;
const WRITER_QUEUE_CAPACITY: usize = 1024;
const MAX_NOISE_DEBUG_LOGS_PER_CONN: usize = 50;
const NOISE_PREVIEW_MAX_BYTES: usize = 256;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatus {
    pub generation: u64,
    pub connected: bool,
    pub pid: Option<u32>,
    pub last_pid: Option<u32>,
    pub last_started_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug)]
pub enum BackendError {
    Timeout(String),
    Transport(String),
    Rpc {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    Launch(String),
}

impl fmt::Display for BackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BackendError::Timeout(msg) => write!(f, "{}", msg),
            BackendError::Transport(msg) => write!(f, "{}", msg),
            BackendError::Rpc { code, message, .. } => {
                write!(f, "MCP error {}: {}", code, message)
            }
            BackendError::Launch(msg) => write!(f, "{}", msg),
        }
    }
}

impl std::error::Error for BackendError {}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum RequestIdKey {
    Int(i64),
    Uint(u64),
    Str(String),
}

impl RequestIdKey {
    fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::Number(n) => {
                if let Some(u) = n.as_u64() {
                    Some(Self::Uint(u))
                } else if let Some(i) = n.as_i64() {
                    Some(Self::Int(i))
                } else if let Some(f) = n.as_f64() {
                    if f.is_finite() && f.fract() == 0.0 {
                        if f >= 0.0 && f <= (u64::MAX as f64) {
                            Some(Self::Uint(f as u64))
                        } else if f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
                            Some(Self::Int(f as i64))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            }
            Value::String(s) => Some(Self::Str(s.clone())),
            _ => None,
        }
    }
}

#[derive(Debug)]
struct StderrRingBuffer {
    buf: VecDeque<u8>,
    max_bytes: usize,
}

impl StderrRingBuffer {
    fn new(max_bytes: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(max_bytes.min(4096)),
            max_bytes,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if self.max_bytes == 0 || bytes.is_empty() {
            return;
        }
        if bytes.len() >= self.max_bytes {
            self.buf.clear();
            let start = bytes.len() - self.max_bytes;
            self.buf.extend(&bytes[start..]);
            return;
        }
        let overflow = (self.buf.len() + bytes.len()).saturating_sub(self.max_bytes);
        if overflow > 0 {
            self.buf.drain(..overflow);
        }
        self.buf.extend(bytes);
    }

    fn to_trimmed_string(&self) -> String {
        if self.buf.is_empty() {
            return String::new();
        }
        let raw: Vec<u8> = self.buf.iter().copied().collect();
        // Skip up to 3 leading UTF-8 continuation bytes if ring truncation split a multi-byte char.
        let mut start = 0usize;
        while start < raw.len() && start < 3 && (raw[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
        String::from_utf8_lossy(&raw[start..]).trim().to_string()
    }
}

#[derive(Debug)]
enum ParsedStdoutEvent {
    Empty,
    Noise(String),
    Notification,
    Response {
        id: RequestIdKey,
        outcome: Result<Value, BackendError>,
    },
    ServerRequest {
        id: Value,
        method: String,
    },
}

fn parse_single_jsonrpc_value(val: &Value) -> ParsedStdoutEvent {
    let Some(obj) = val.as_object() else {
        return ParsedStdoutEvent::Noise(val.to_string());
    };

    let has_result = obj.contains_key("result");
    let non_null_error = obj.get("error").filter(|v| !v.is_null());

    if has_result || non_null_error.is_some() {
        let Some(id_key) = obj.get("id").and_then(RequestIdKey::from_value) else {
            return ParsedStdoutEvent::Noise(val.to_string());
        };
        if let Some(err_val) = non_null_error {
            let (code, message, data) = if let Some(err_obj) = err_val.as_object() {
                let code = err_obj
                    .get("code")
                    .and_then(Value::as_i64)
                    .unwrap_or(-32603);
                let message = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "JSON-RPC error".to_string());
                let data = err_obj.get("data").cloned();
                (code, message, data)
            } else {
                (-32603, err_val.to_string(), None)
            };
            return ParsedStdoutEvent::Response {
                id: id_key,
                outcome: Err(BackendError::Rpc {
                    code,
                    message,
                    data,
                }),
            };
        }
        let result = obj.get("result").cloned().unwrap_or(Value::Null);
        return ParsedStdoutEvent::Response {
            id: id_key,
            outcome: Ok(result),
        };
    }

    if let Some(method) = obj.get("method").and_then(Value::as_str) {
        if let Some(id_val) = obj.get("id").filter(|v| !v.is_null()) {
            return ParsedStdoutEvent::ServerRequest {
                id: id_val.clone(),
                method: method.to_string(),
            };
        }
        return ParsedStdoutEvent::Notification;
    }

    ParsedStdoutEvent::Noise(val.to_string())
}

fn parse_stdout_line(raw_line: &str) -> Vec<ParsedStdoutEvent> {
    let trimmed = raw_line
        .trim_end_matches(&['\r', '\n'][..])
        .trim_start_matches('\u{FEFF}')
        .trim();
    if trimmed.is_empty() {
        return vec![ParsedStdoutEvent::Empty];
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return vec![ParsedStdoutEvent::Noise(trimmed.to_string())],
    };
    if let Some(items) = parsed.as_array() {
        items.iter().map(parse_single_jsonrpc_value).collect()
    } else {
        vec![parse_single_jsonrpc_value(&parsed)]
    }
}

fn truncate_utf8_preview(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &input[..end])
}

fn now_rfc3339_millis() -> (String, i64) {
    let now = Utc::now();
    (
        now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        now.timestamp_millis(),
    )
}

async fn wait_cancel(cancel_rx: &mut Option<oneshot::Receiver<()>>) {
    if let Some(rx) = cancel_rx.as_mut() {
        let _ = rx.await;
    } else {
        std::future::pending::<()>().await;
    }
    *cancel_rx = None;
}

async fn wait_close_epoch(close_rx: &mut watch::Receiver<u64>, start_epoch: u64) {
    if *close_rx.borrow() != start_epoch {
        return;
    }
    loop {
        if close_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if *close_rx.borrow() != start_epoch {
            return;
        }
    }
}

async fn wait_flag(flag: &AtomicBool, notify: &Notify, max_wait: Duration) {
    if flag.load(Ordering::Acquire) {
        return;
    }
    let fut = async {
        loop {
            let notified = notify.notified();
            if flag.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    };
    let _ = timeout(max_wait, fut).await;
}

async fn kill_process_tree(pid: Option<u32>, reason: &str, logger: &BrokerLogger) {
    let Some(pid) = pid else {
        return;
    };
    if pid == 0 {
        return;
    }

    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill.exe");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .creation_flags(CREATE_NO_WINDOW);

        match timeout(Duration::from_secs(10), cmd.output()).await {
            Ok(Ok(output)) => {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let exit_code = output.status.code().unwrap_or(-1);
                logger.log(
                    "kill process tree",
                    Some(json!({
                        "pid": pid,
                        "reason": reason,
                        "ok": output.status.success(),
                        "exitCode": exit_code,
                        "stdout": stdout,
                        "stderr": stderr,
                    })),
                );
            }
            Ok(Err(err)) => {
                logger.log(
                    "kill process tree",
                    Some(json!({
                        "pid": pid,
                        "reason": reason,
                        "ok": false,
                        "error": err.to_string(),
                    })),
                );
            }
            Err(_) => {
                logger.log(
                    "kill process tree",
                    Some(json!({
                        "pid": pid,
                        "reason": reason,
                        "ok": false,
                        "error": "taskkill timed out",
                    })),
                );
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (pid, reason, logger);
    }
}

fn is_confirmed_legacy_node_launch(spec: &StdioLaunchSpec) -> bool {
    if spec.source_note != "default" {
        return false;
    }
    let cmd_file = std::path::Path::new(&spec.command)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if cmd_file != "node.exe" && cmd_file != "node" {
        return false;
    }
    let first_arg = spec
        .args
        .first()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    first_arg.ends_with(".js") || first_arg.ends_with(".mjs") || first_arg.ends_with(".cjs")
}

struct ActiveConnection {
    id: u64,
    generation: AtomicU64,
    pid: Option<u32>,
    control_token: String,
    is_legacy_node_runtime: bool,
    drain_control: Option<DrainControlSpec>,
    drain_probe_unsupported: AtomicBool,
    endpoint_name: String,
    logger: Arc<BrokerLogger>,
    writer_tx: StdMutex<Option<mpsc::Sender<String>>>,
    pending: Arc<StdMutex<HashMap<RequestIdKey, oneshot::Sender<Result<Value, BackendError>>>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
    graceful_exiting: AtomicBool,
    killed_tree: AtomicBool,
    stderr_buf: Arc<StdMutex<StderrRingBuffer>>,
    kill_tx: StdMutex<Option<oneshot::Sender<()>>>,
    stdout_done: Arc<Notify>,
    stderr_done: Arc<Notify>,
    child_done: Arc<Notify>,
    stdout_finished: Arc<AtomicBool>,
    stderr_finished: Arc<AtomicBool>,
    child_finished: Arc<AtomicBool>,
}

impl ActiveConnection {
    fn next_request_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn register_waiter(
        &self,
        key: RequestIdKey,
    ) -> Result<oneshot::Receiver<Result<Value, BackendError>>, BackendError> {
        let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::SeqCst) {
            return Err(BackendError::Transport("transport closed".to_string()));
        }
        let (tx, rx) = oneshot::channel();
        map.insert(key, tx);
        Ok(rx)
    }

    fn remove_waiter(&self, key: &RequestIdKey) {
        let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(key);
    }

    fn fail_all_pending(&self, reason: &str) {
        let waiters: Vec<oneshot::Sender<Result<Value, BackendError>>> = {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, tx)| tx).collect()
        };
        for tx in waiters {
            let _ = tx.send(Err(BackendError::Transport(reason.to_string())));
        }
    }

    fn close_writer(&self) {
        let _ = self.writer_tx.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    fn signal_kill_child(&self) {
        if let Some(tx) = self.kill_tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(());
        }
    }

    async fn send_line(&self, line: String, budget_ms: u64) -> Result<(), BackendError> {
        let tx = {
            self.writer_tx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        };
        let Some(tx) = tx else {
            return Err(BackendError::Transport(
                "transport send error: stdin writer closed".to_string(),
            ));
        };
        match timeout(Duration::from_millis(budget_ms.max(1)), tx.send(line)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(BackendError::Transport(
                "transport send error: stdin writer closed".to_string(),
            )),
            Err(_) => Err(BackendError::Timeout(format!(
                "{} stdin write timed out after {}ms",
                self.endpoint_name, budget_ms
            ))),
        }
    }

    fn try_send_line(&self, line: String) {
        let guard = self.writer_tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = guard.as_ref() {
            let _ = tx.try_send(line);
        }
    }

    fn send_cancelled_notification(&self, request_id: u64) {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": {
                "requestId": request_id,
                "reason": "frontend_cancelled",
            }
        });
        if let Ok(mut serialized) = serde_json::to_string(&payload) {
            serialized.push('\n');
            self.try_send_line(serialized);
        }
    }

    fn stderr_snapshot(&self) -> String {
        self.stderr_buf
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .to_trimmed_string()
    }

    async fn send_internal_rpc(
        &self,
        method: &str,
        params: Value,
        budget_ms: u64,
    ) -> Result<Value, BackendError> {
        if budget_ms == 0 {
            return Err(BackendError::Timeout(format!(
                "{} {} timed out before dispatch",
                self.endpoint_name, method
            )));
        }
        let req_id = self.next_request_id();
        let id_key = RequestIdKey::Uint(req_id);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&msg)
            .map_err(|e| BackendError::Transport(format!("serialize {}: {}", method, e)))?;
        line.push('\n');

        let resp_rx = self.register_waiter(id_key.clone())?;
        if let Err(err) = self.send_line(line, budget_ms).await {
            self.remove_waiter(&id_key);
            return Err(err);
        }
        match timeout(Duration::from_millis(budget_ms.max(1)), resp_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(BackendError::Transport(format!(
                "connection closed while awaiting {}",
                method
            ))),
            Err(_) => {
                self.remove_waiter(&id_key);
                Err(BackendError::Timeout(format!(
                    "{} {} timed out after {}ms",
                    self.endpoint_name, method, budget_ms
                )))
            }
        }
    }

    async fn shutdown_and_kill(&self, reason: &str) {
        let already_exited = self.closed.swap(true, Ordering::SeqCst);
        self.close_writer();
        self.fail_all_pending(&format!("transport closed: {}", reason));
        if already_exited {
            // If child already exited on its own, allow a short drain for trailing stderr lines.
            wait_flag(
                &self.stderr_finished,
                &self.stderr_done,
                Duration::from_millis(250),
            )
            .await;
        }
        self.signal_kill_child();
        if !self.killed_tree.swap(true, Ordering::SeqCst) {
            kill_process_tree(
                self.pid,
                &format!("{} {}", self.endpoint_name, reason),
                &self.logger,
            )
            .await;
        }
        wait_flag(
            &self.child_finished,
            &self.child_done,
            Duration::from_millis(300),
        )
        .await;
        wait_flag(
            &self.stderr_finished,
            &self.stderr_done,
            Duration::from_millis(250),
        )
        .await;
    }
}

struct BackendState {
    active: Option<Arc<ActiveConnection>>,
    exiting: Option<Arc<ActiveConnection>>,
    generation: u64,
    close_epoch: u64,
    last_pid: Option<u32>,
    last_started_at: Option<String>,
    last_activity_at: Option<String>,
    last_activity_ms: Option<i64>,
    last_error: Option<String>,
}

pub struct StdioBackendManager {
    name: String,
    logger: Arc<BrokerLogger>,
    state: Arc<StdMutex<BackendState>>,
    connect_lock: Arc<TokioMutex<()>>,
    close_tx: watch::Sender<u64>,
    _close_keepalive_rx: watch::Receiver<u64>,
    next_conn_id: AtomicU64,
}

impl Drop for StdioBackendManager {
    fn drop(&mut self) {
        let active = {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            s.active.take()
        };
        if let Some(conn) = active {
            conn.closed.store(true, Ordering::SeqCst);
            conn.close_writer();
            conn.fail_all_pending("transport closed: backend manager dropped");
            conn.signal_kill_child();
        }
    }
}

fn handle_unexpected_termination(
    state: &Arc<StdMutex<BackendState>>,
    conn: &Arc<ActiveConnection>,
    reason: String,
    log_event: &str,
) {
    let was_already_closed = conn.closed.swap(true, Ordering::SeqCst);
    let is_graceful = conn.graceful_exiting.load(Ordering::SeqCst);
    conn.close_writer();
    conn.fail_all_pending(&reason);
    if !is_graceful {
        conn.signal_kill_child();
    }

    let (is_current, generation) = {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        let is_cur = s.active.as_ref().map(|a| a.id == conn.id).unwrap_or(false);
        if is_cur {
            s.active = None;
            if !was_already_closed {
                s.last_error = Some(reason.clone());
            }
        }
        (is_cur, conn.generation.load(Ordering::SeqCst))
    };

    if !was_already_closed && is_current {
        conn.logger.log(
            log_event,
            Some(json!({
                "endpoint": conn.endpoint_name,
                "generation": generation,
                "pid": conn.pid,
                "reason": reason,
                "stale": false,
            })),
        );
    }

    // Only spawn detached tree cleanup for already-published connections (generation > 0)
    // and NEVER when the connection is performing an orderly graceful_close!
    if !is_graceful && generation > 0 && !conn.killed_tree.swap(true, Ordering::SeqCst) {
        let pid = conn.pid;
        let logger = conn.logger.clone();
        let kill_reason = format!("{} {}", conn.endpoint_name, reason);
        tokio::spawn(async move {
            kill_process_tree(pid, &kill_reason, &logger).await;
        });
    }
}

fn dispatch_stdout_line(conn: &ActiveConnection, raw_line: &str, noise_count: &mut usize) {
    for event in parse_stdout_line(raw_line) {
        match event {
            ParsedStdoutEvent::Empty | ParsedStdoutEvent::Notification => {}
            ParsedStdoutEvent::Noise(line) => {
                *noise_count += 1;
                if *noise_count <= MAX_NOISE_DEBUG_LOGS_PER_CONN {
                    conn.logger.log(
                        "backend stdout debug",
                        Some(json!({
                            "endpoint": conn.endpoint_name,
                            "pid": conn.pid,
                            "preview": truncate_utf8_preview(&line, NOISE_PREVIEW_MAX_BYTES),
                            "truncated": *noise_count == MAX_NOISE_DEBUG_LOGS_PER_CONN,
                        })),
                    );
                }
            }
            ParsedStdoutEvent::Response { id, outcome } => {
                let waiter = {
                    let mut map = conn.pending.lock().unwrap_or_else(|e| e.into_inner());
                    map.remove(&id)
                };
                if let Some(tx) = waiter {
                    let _ = tx.send(outcome);
                }
            }
            ParsedStdoutEvent::ServerRequest { id, method } => {
                let response = if method == "ping" {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {},
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32601,
                            "message": format!("Method not found: {}", method),
                        },
                    })
                };
                if let Ok(mut serialized) = serde_json::to_string(&response) {
                    serialized.push('\n');
                    conn.try_send_line(serialized);
                }
            }
        }
    }
}

impl StdioBackendManager {
    pub fn new(name: String, logger: Arc<BrokerLogger>) -> Self {
        let (close_tx, close_rx) = watch::channel(0u64);
        Self {
            name,
            logger,
            state: Arc::new(StdMutex::new(BackendState {
                active: None,
                exiting: None,
                generation: 0,
                close_epoch: 0,
                last_pid: None,
                last_started_at: None,
                last_activity_at: None,
                last_activity_ms: None,
                last_error: None,
            })),
            connect_lock: Arc::new(TokioMutex::new(())),
            close_tx,
            _close_keepalive_rx: close_rx,
            next_conn_id: AtomicU64::new(0),
        }
    }

    pub fn status(&self) -> BackendStatus {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let connected = s.active.is_some();
        let pid = s.active.as_ref().and_then(|c| c.pid);
        BackendStatus {
            generation: s.generation,
            connected,
            pid,
            last_pid: s.last_pid,
            last_started_at: s.last_started_at.clone(),
            last_activity_at: s.last_activity_at.clone(),
            last_error: s.last_error.clone(),
        }
    }

    pub fn last_activity_ms(&self) -> Option<i64> {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.active.is_some() {
            s.last_activity_ms
        } else {
            None
        }
    }

    pub fn exiting_identity(&self) -> Option<(Option<u32>, u64)> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(conn) = &s.exiting {
            if conn.child_finished.load(Ordering::Acquire) {
                s.exiting = None;
                return None;
            }
            return Some((conn.pid, conn.generation.load(Ordering::SeqCst)));
        }
        None
    }

    fn current_active(&self) -> Option<Arc<ActiveConnection>> {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.active.clone()
    }

    fn touch_activity(&self) {
        let (now_iso, now_ms) = now_rfc3339_millis();
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.last_activity_at = Some(now_iso);
        s.last_activity_ms = Some(now_ms);
    }

    fn record_error(&self, message: String) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.last_error = Some(message);
    }

    async fn ensure_connected(
        &self,
        spec_resolver: &(dyn Fn() -> anyhow::Result<StdioLaunchSpec> + Send + Sync),
        connect_timeout_ms: u64,
        cancel_rx: &mut Option<oneshot::Receiver<()>>,
    ) -> Result<Arc<ActiveConnection>, BackendError> {
        if let Some(conn) = self.current_active() {
            return Ok(conn);
        }

        let start_ms = Utc::now().timestamp_millis();
        let connect_deadline_ms = start_ms.saturating_add(connect_timeout_ms as i64);

        let _connect_guard = tokio::select! {
            biased;
            _ = wait_cancel(cancel_rx) => {
                return Err(BackendError::Transport("cancelled".to_string()));
            }
            lock_res = timeout(Duration::from_millis(connect_timeout_ms.max(1)), self.connect_lock.lock()) => {
                match lock_res {
                    Ok(guard) => guard,
                    Err(_) => {
                        let msg = format!(
                            "{} connect timed out after {}ms",
                            self.name, connect_timeout_ms
                        );
                        self.record_error(msg.clone());
                        return Err(BackendError::Timeout(msg));
                    }
                }
            }
        };

        // Re-check after acquiring lock so concurrent callers share the single spawned backend.
        if let Some(conn) = self.current_active() {
            return Ok(conn);
        }

        // Refuse to spawn a second writer if a prior graceful-exiting process has not actually exited!
        if let Some((ex_pid, ex_gen)) = self.exiting_identity() {
            return Err(BackendError::Launch(format!(
                "{} previous backend process (pid={:?}, generation={}) is still exiting; refusing to start a second writer",
                self.name, ex_pid, ex_gen
            )));
        }

        let remaining_connect_ms =
            remaining_budget_ms(connect_deadline_ms, Utc::now().timestamp_millis());
        if remaining_connect_ms == 0 {
            let msg = format!(
                "{} connect timed out after {}ms",
                self.name, connect_timeout_ms
            );
            self.record_error(msg.clone());
            return Err(BackendError::Timeout(msg));
        }

        self.connect_locked(spec_resolver, remaining_connect_ms, cancel_rx)
            .await
    }

    async fn connect_locked(
        &self,
        spec_resolver: &(dyn Fn() -> anyhow::Result<StdioLaunchSpec> + Send + Sync),
        connect_timeout_ms: u64,
        cancel_rx: &mut Option<oneshot::Receiver<()>>,
    ) -> Result<Arc<ActiveConnection>, BackendError> {
        let mut close_rx = self.close_tx.subscribe();
        let start_epoch = {
            let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            s.close_epoch
        };

        let spec = match spec_resolver() {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("failed to resolve launch spec for {}: {}", self.name, err);
                self.record_error(msg.clone());
                self.logger.log(
                    "backend connect failed",
                    Some(json!({
                        "endpoint": self.name,
                        "error": msg,
                    })),
                );
                return Err(BackendError::Launch(msg));
            }
        };

        let mut cmd = Command::new(&spec.command);
        cmd.args(&spec.args);
        if !spec.cwd.as_os_str().is_empty() {
            cmd.current_dir(&spec.cwd);
        }
        // Inherit current process env, overlay spec.env, then enforce broker identity vars.
        let control_token = uuid::Uuid::new_v4().to_string();
        cmd.envs(&spec.env);
        cmd.env("CODEX_MCP_BROKER", "1");
        cmd.env("CODEX_MCP_BROKER_PID", std::process::id().to_string());
        if self.name == "memory-store" {
            cmd.env("MEMORY_STORE_BROKER_CONTROL_TOKEN", &control_token);
        } else {
            cmd.env_remove("MEMORY_STORE_BROKER_CONTROL_TOKEN");
        }
        cmd.env("CODEX_MCP_BROKER_CONTROL_NONCE", &control_token);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let msg = format!(
                    "failed to spawn {} ({}): {}",
                    self.name, spec.command, err
                );
                self.record_error(msg.clone());
                self.logger.log(
                    "backend connect failed",
                    Some(json!({
                        "endpoint": self.name,
                        "error": msg,
                        "command": spec.command,
                        "args": spec.args,
                    })),
                );
                return Err(BackendError::Launch(msg));
            }
        };

        let pid = child.id();
        #[cfg(windows)]
        if let Some(p) = pid {
            let _ = broker_job::assign_pid(p);
        }
        let stdin = match child.stdin.take() {
            Some(s) => s,
            None => {
                let _ = child.start_kill();
                kill_process_tree(pid, &format!("{} missing stdin pipe", self.name), &self.logger)
                    .await;
                let msg = format!("failed to open stdin pipe for {}", self.name);
                self.record_error(msg.clone());
                return Err(BackendError::Launch(msg));
            }
        };
        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.start_kill();
                kill_process_tree(
                    pid,
                    &format!("{} missing stdout pipe", self.name),
                    &self.logger,
                )
                .await;
                let msg = format!("failed to open stdout pipe for {}", self.name);
                self.record_error(msg.clone());
                return Err(BackendError::Launch(msg));
            }
        };
        let stderr = match child.stderr.take() {
            Some(s) => s,
            None => {
                let _ = child.start_kill();
                kill_process_tree(
                    pid,
                    &format!("{} missing stderr pipe", self.name),
                    &self.logger,
                )
                .await;
                let msg = format!("failed to open stderr pipe for {}", self.name);
                self.record_error(msg.clone());
                return Err(BackendError::Launch(msg));
            }
        };

        let (writer_tx, mut writer_rx) = mpsc::channel::<String>(WRITER_QUEUE_CAPACITY);
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed) + 1;

        let is_legacy_node_runtime = is_confirmed_legacy_node_launch(&spec);
        let drain_control = spec.drain_control.as_ref().map(|dc| DrainControlSpec {
            drain_method: dc.method.clone(),
            resume_method: dc.resume_method.clone(),
            strict: dc.strict,
            allow_legacy_node_fallback: dc.allow_legacy_node_fallback,
        });
        let conn = Arc::new(ActiveConnection {
            id: conn_id,
            generation: AtomicU64::new(0),
            pid,
            control_token,
            is_legacy_node_runtime,
            drain_control,
            drain_probe_unsupported: AtomicBool::new(false),
            endpoint_name: self.name.clone(),
            logger: self.logger.clone(),
            writer_tx: StdMutex::new(Some(writer_tx)),
            pending: Arc::new(StdMutex::new(HashMap::new())),
            next_id: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            graceful_exiting: AtomicBool::new(false),
            killed_tree: AtomicBool::new(false),
            stderr_buf: Arc::new(StdMutex::new(StderrRingBuffer::new(MAX_STDERR_BYTES))),
            kill_tx: StdMutex::new(Some(kill_tx)),
            stdout_done: Arc::new(Notify::new()),
            stderr_done: Arc::new(Notify::new()),
            child_done: Arc::new(Notify::new()),
            stdout_finished: Arc::new(AtomicBool::new(false)),
            stderr_finished: Arc::new(AtomicBool::new(false)),
            child_finished: Arc::new(AtomicBool::new(false)),
        });

        // 1) Serialized stdin writer task
        {
            let writer_conn = conn.clone();
            let writer_state = self.state.clone();
            tokio::spawn(async move {
                let mut stdin = stdin;
                while let Some(line) = writer_rx.recv().await {
                    if let Err(err) = stdin.write_all(line.as_bytes()).await {
                        handle_unexpected_termination(
                            &writer_state,
                            &writer_conn,
                            format!("transport send error: {}", err),
                            "backend transport error",
                        );
                        break;
                    }
                    if let Err(err) = stdin.flush().await {
                        handle_unexpected_termination(
                            &writer_state,
                            &writer_conn,
                            format!("transport send error: {}", err),
                            "backend transport error",
                        );
                        break;
                    }
                }
            });
        }

        // 2) Independent stderr ring-buffer reader task (keeps latest 8000 bytes)
        {
            let stderr_buf = conn.stderr_buf.clone();
            let stderr_done = conn.stderr_done.clone();
            let stderr_finished = conn.stderr_finished.clone();
            tokio::spawn(async move {
                let mut stderr = stderr;
                let mut chunk = [0u8; 4096];
                loop {
                    match stderr.read(&mut chunk).await {
                        Ok(0) => break,
                        Ok(n) => {
                            let mut guard = stderr_buf.lock().unwrap_or_else(|e| e.into_inner());
                            guard.push(&chunk[..n]);
                        }
                        Err(_) => break,
                    }
                }
                stderr_finished.store(true, Ordering::Release);
                stderr_done.notify_waiters();
            });
        }

        // 3) Line-delimited JSON-RPC stdout reader task
        {
            let reader_conn = conn.clone();
            let reader_state = self.state.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut raw_buf = Vec::<u8>::with_capacity(4096);
                let mut noise_count = 0usize;
                let eof_reason: String;

                loop {
                    raw_buf.clear();
                    if raw_buf.capacity() > 1024 * 1024 {
                        raw_buf.shrink_to(64 * 1024);
                    }
                    match reader.read_until(b'\n', &mut raw_buf).await {
                        Ok(0) => {
                            eof_reason = "backend process exited (stdout EOF)".to_string();
                            break;
                        }
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&raw_buf);
                            dispatch_stdout_line(&reader_conn, &line, &mut noise_count);
                        }
                        Err(err) => {
                            eof_reason = format!("transport closed: stdout read error: {}", err);
                            break;
                        }
                    }
                }

                reader_conn.stdout_finished.store(true, Ordering::Release);
                reader_conn.stdout_done.notify_waiters();

                handle_unexpected_termination(
                    &reader_state,
                    &reader_conn,
                    eof_reason,
                    "backend closed",
                );
            });
        }

        // 4) Child exit monitor & kill coordinator (owns Child to avoid mutex deadlock)
        {
            let exit_conn = conn.clone();
            let exit_state = self.state.clone();
            tokio::spawn(async move {
                let mut child = child;
                tokio::select! {
                    status_res = child.wait() => {
                        // Give stdout reader a brief drain window to deliver any final response line.
                        wait_flag(
                            &exit_conn.stdout_finished,
                            &exit_conn.stdout_done,
                            Duration::from_millis(50),
                        )
                        .await;
                        let reason = match status_res {
                            Ok(status) => format!("backend process exited with status {}", status),
                            Err(err) => format!("backend process exited (wait error: {})", err),
                        };
                        handle_unexpected_termination(
                            &exit_state,
                            &exit_conn,
                            reason,
                            "backend closed",
                        );
                    }
                    _ = kill_rx => {
                        let _ = child.start_kill();
                        let _ = timeout(Duration::from_secs(2), child.wait()).await;
                    }
                }
                exit_conn.child_finished.store(true, Ordering::Release);
                exit_conn.child_done.notify_waiters();
            });
        }

        // Perform MCP stdio JSON-RPC 2.0 initialize handshake within connect_timeout_ms.
        let handshake_res = self
            .perform_initialize_handshake(
                &conn,
                connect_timeout_ms,
                cancel_rx,
                &mut close_rx,
                start_epoch,
            )
            .await;

        match handshake_res {
            Ok(()) => {
                let commit_res = {
                    let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if s.close_epoch != start_epoch {
                        Err(BackendError::Transport(
                            "transport closed during connect".to_string(),
                        ))
                    } else {
                        s.generation = s.generation.saturating_add(1);
                        let generation = s.generation;
                        conn.generation.store(generation, Ordering::SeqCst);
                        let (now_iso, now_ms) = now_rfc3339_millis();
                        s.last_started_at = Some(now_iso.clone());
                        s.last_activity_at = Some(now_iso);
                        s.last_activity_ms = Some(now_ms);
                        s.last_pid = conn.pid;
                        s.last_error = None;
                        s.active = Some(conn.clone());
                        Ok(generation)
                    }
                };

                match commit_res {
                    Ok(generation) => {
                        self.logger.log(
                            "backend connected",
                            Some(json!({
                                "endpoint": self.name,
                                "generation": generation,
                                "pid": conn.pid,
                                "command": spec.command,
                                "args": spec.args,
                                "source": spec.source_note,
                            })),
                        );
                        Ok(conn)
                    }
                    Err(err) => {
                        conn.shutdown_and_kill("backend connect aborted by close")
                            .await;
                        Err(err)
                    }
                }
            }
            Err(err) => {
                let is_cancelled = matches!(&err, BackendError::Transport(m) if m == "cancelled");
                conn.shutdown_and_kill("backend connect failure").await;
                let backend_stderr = conn.stderr_snapshot();
                let err_msg = err.to_string();
                if !is_cancelled {
                    self.record_error(err_msg.clone());
                }
                let mut details = json!({
                    "endpoint": self.name,
                    "error": err_msg,
                    "pid": conn.pid,
                });
                if !backend_stderr.is_empty() {
                    if let Some(obj) = details.as_object_mut() {
                        obj.insert("backendStderr".to_string(), Value::String(backend_stderr));
                    }
                }
                self.logger.log("backend connect failed", Some(details));
                Err(err)
            }
        }
    }

    async fn perform_initialize_handshake(
        &self,
        conn: &Arc<ActiveConnection>,
        connect_timeout_ms: u64,
        cancel_rx: &mut Option<oneshot::Receiver<()>>,
        close_rx: &mut watch::Receiver<u64>,
        start_epoch: u64,
    ) -> Result<(), BackendError> {
        let start_ms = Utc::now().timestamp_millis();
        let deadline_ms = start_ms.saturating_add(connect_timeout_ms as i64);

        let req_id = conn.next_request_id();
        let id_key = RequestIdKey::Uint(req_id);
        let init_msg = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": format!("codex-http-broker-{}", self.name),
                    "version": "1.0.0",
                }
            }
        });
        let mut init_line = serde_json::to_string(&init_msg)
            .map_err(|e| BackendError::Transport(format!("failed to serialize initialize: {}", e)))?;
        init_line.push('\n');

        let resp_rx = conn.register_waiter(id_key.clone())?;
        if let Err(err) = conn.send_line(init_line, connect_timeout_ms).await {
            conn.remove_waiter(&id_key);
            return Err(err);
        }

        let rem_ms = remaining_budget_ms(deadline_ms, Utc::now().timestamp_millis());
        if rem_ms == 0 {
            conn.remove_waiter(&id_key);
            return Err(BackendError::Timeout(format!(
                "{} connect timed out after {}ms",
                self.name, connect_timeout_ms
            )));
        }

        let init_outcome = tokio::select! {
            biased;
            _ = wait_close_epoch(close_rx, start_epoch) => {
                conn.remove_waiter(&id_key);
                Err(BackendError::Transport("transport closed during connect".to_string()))
            }
            _ = wait_cancel(cancel_rx) => {
                conn.remove_waiter(&id_key);
                Err(BackendError::Transport("cancelled".to_string()))
            }
            res = resp_rx => {
                match res {
                    Ok(outcome) => outcome,
                    Err(_) => Err(BackendError::Transport("connection closed during initialize".to_string())),
                }
            }
            _ = sleep(Duration::from_millis(rem_ms)) => {
                conn.remove_waiter(&id_key);
                Err(BackendError::Timeout(format!(
                    "{} connect timed out after {}ms",
                    self.name, connect_timeout_ms
                )))
            }
        };

        let _init_result = init_outcome?;

        let rem_notif_ms = remaining_budget_ms(deadline_ms, Utc::now().timestamp_millis());
        if rem_notif_ms == 0 {
            return Err(BackendError::Timeout(format!(
                "{} connect timed out after {}ms",
                self.name, connect_timeout_ms
            )));
        }

        let notif_msg = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
        });
        let mut notif_line = serde_json::to_string(&notif_msg).map_err(|e| {
            BackendError::Transport(format!(
                "failed to serialize notifications/initialized: {}",
                e
            ))
        })?;
        notif_line.push('\n');
        conn.send_line(notif_line, rem_notif_ms).await?;

        Ok(())
    }

    pub async fn request(
        &self,
        spec_resolver: &(dyn Fn() -> anyhow::Result<StdioLaunchSpec> + Send + Sync),
        method: &str,
        params: Value,
        connect_timeout_ms: u64,
        deadline_at_ms: i64,
        close_on_error: bool,
        mut cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Result<Value, BackendError> {
        let now_ms = Utc::now().timestamp_millis();
        let remaining_before_connect = remaining_budget_ms(deadline_at_ms, now_ms);
        if remaining_before_connect == 0 {
            let msg = format!(
                "{} request deadline expired before backend connection",
                self.name
            );
            self.record_error(msg.clone());
            return Err(BackendError::Timeout(msg));
        }

        let effective_connect_ms = if connect_timeout_ms > 0 {
            connect_timeout_ms.min(remaining_before_connect)
        } else {
            remaining_before_connect
        };

        let conn = self
            .ensure_connected(spec_resolver, effective_connect_ms, &mut cancel_rx)
            .await?;

        self.touch_activity();

        let request_budget_ms = remaining_budget_ms(deadline_at_ms, Utc::now().timestamp_millis());
        if request_budget_ms == 0 {
            let msg = format!(
                "{} request deadline expired after backend connection",
                self.name
            );
            self.record_error(msg.clone());
            if close_on_error {
                self.close_if_matching(conn.id, &conn, "request deadline expired")
                    .await;
            }
            return Err(BackendError::Timeout(msg));
        }

        let req_id = conn.next_request_id();
        let id_key = RequestIdKey::Uint(req_id);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload).map_err(|e| {
            BackendError::Transport(format!("failed to serialize json-rpc request: {}", e))
        })?;
        line.push('\n');

        let resp_rx = match conn.register_waiter(id_key.clone()) {
            Ok(rx) => rx,
            Err(err) => {
                let err_msg = err.to_string();
                self.record_error(err_msg.clone());
                let fatal = matches!(&err, BackendError::Transport(m) if is_fatal_backend_transport_message(m));
                if fatal || close_on_error {
                    self.close_if_matching(conn.id, &conn, "transport closed before request")
                        .await;
                }
                return Err(err);
            }
        };

        // RAII guard: guarantees waiter cleanup & notifications/cancelled even when the HTTP future
        // is dropped directly by Hyper on abrupt TCP disconnect!
        struct PendingRequestGuard {
            conn: Arc<ActiveConnection>,
            id_key: RequestIdKey,
            req_id: u64,
            armed: bool,
            send_cancel_on_drop: bool,
        }
        impl PendingRequestGuard {
            fn disarm(&mut self) {
                self.armed = false;
            }
        }
        impl Drop for PendingRequestGuard {
            fn drop(&mut self) {
                if self.armed {
                    self.conn.remove_waiter(&self.id_key);
                    if self.send_cancel_on_drop {
                        self.conn.send_cancelled_notification(self.req_id);
                    }
                }
            }
        }
        let mut pending_guard = PendingRequestGuard {
            conn: conn.clone(),
            id_key: id_key.clone(),
            req_id,
            armed: true,
            send_cancel_on_drop: false,
        };

        if let Err(err) = conn.send_line(line, request_budget_ms).await {
            pending_guard.disarm();
            conn.remove_waiter(&id_key);
            let err_msg = err.to_string();
            self.record_error(err_msg.clone());
            let fatal = matches!(&err, BackendError::Transport(m) if is_fatal_backend_transport_message(m));
            self.logger.log(
                "backend request failed",
                Some(json!({
                    "endpoint": self.name,
                    "method": method,
                    "error": err_msg,
                    "fatalTransportError": fatal,
                })),
            );
            if fatal || close_on_error {
                self.close_if_matching(conn.id, &conn, "request send failed")
                    .await;
            }
            return Err(err);
        }

        // Request was dispatched onto stdin; dropping from here onward must notify backend cancellation
        pending_guard.send_cancel_on_drop = true;

        let remaining_wait_ms = remaining_budget_ms(deadline_at_ms, Utc::now().timestamp_millis());
        if remaining_wait_ms == 0 {
            pending_guard.disarm();
            conn.remove_waiter(&id_key);
            let msg = format!(
                "{} {} timed out after {}ms",
                self.name, method, request_budget_ms
            );
            self.record_error(msg.clone());
            if close_on_error {
                self.close_if_matching(conn.id, &conn, "request timeout")
                    .await;
            }
            return Err(BackendError::Timeout(msg));
        }

        enum WaitResult {
            Completed(Result<Value, BackendError>),
            Cancelled,
            TimedOut,
        }

        let outcome = tokio::select! {
            biased;
            _ = wait_cancel(&mut cancel_rx) => {
                pending_guard.disarm();
                conn.remove_waiter(&id_key);
                conn.send_cancelled_notification(req_id);
                WaitResult::Cancelled
            }
            res = resp_rx => {
                pending_guard.disarm();
                match res {
                    Ok(inner) => WaitResult::Completed(inner),
                    Err(_) => WaitResult::Completed(Err(BackendError::Transport(
                        "connection closed while awaiting response".to_string(),
                    ))),
                }
            }
            _ = sleep(Duration::from_millis(remaining_wait_ms)) => {
                pending_guard.disarm();
                conn.remove_waiter(&id_key);
                WaitResult::TimedOut
            }
        };

        match outcome {
            WaitResult::Cancelled => {
                self.logger.log(
                    "backend request cancelled",
                    Some(json!({
                        "endpoint": self.name,
                        "method": method,
                        "requestId": req_id,
                    })),
                );
                // Do not kill the backend on frontend cancellation.
                Err(BackendError::Transport("cancelled".to_string()))
            }
            WaitResult::Completed(Ok(val)) => {
                self.touch_activity();
                Ok(val)
            }
            WaitResult::Completed(Err(err)) => {
                let err_msg = err.to_string();
                self.record_error(err_msg.clone());
                // CRITICAL: Normal JSON-RPC business errors (BackendError::Rpc) are NEVER fatal transport errors!
                let fatal = matches!(&err, BackendError::Transport(m) if is_fatal_backend_transport_message(m));
                self.logger.log(
                    "backend request failed",
                    Some(json!({
                        "endpoint": self.name,
                        "method": method,
                        "error": err_msg,
                        "fatalTransportError": fatal,
                    })),
                );
                if fatal || close_on_error {
                    self.close_if_matching(conn.id, &conn, "request error")
                        .await;
                }
                Err(err)
            }
            WaitResult::TimedOut => {
                let msg = format!(
                    "{} {} timed out after {}ms",
                    self.name, method, request_budget_ms
                );
                self.record_error(msg.clone());
                self.logger.log(
                    "backend request failed",
                    Some(json!({
                        "endpoint": self.name,
                        "method": method,
                        "error": msg,
                        "fatalTransportError": false,
                    })),
                );
                if close_on_error {
                    self.close_if_matching(conn.id, &conn, "request timeout")
                        .await;
                }
                Err(BackendError::Timeout(msg))
            }
        }
    }

    async fn close_if_matching(&self, conn_id: u64, conn: &Arc<ActiveConnection>, reason: &str) {
        // NEVER force-kill a connection that is performing an orderly graceful_close!
        if conn.graceful_exiting.load(Ordering::SeqCst) {
            return;
        }
        let taken = {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if conn.graceful_exiting.load(Ordering::SeqCst)
                || s.exiting.as_ref().map(|e| e.id == conn_id).unwrap_or(false)
            {
                return;
            }
            let is_cur = s.active.as_ref().map(|a| a.id == conn_id).unwrap_or(false);
            if is_cur {
                s.close_epoch = s.close_epoch.saturating_add(1);
                let epoch = s.close_epoch;
                let act = s.active.take();
                Some((epoch, act))
            } else {
                None
            }
        };

        if let Some((epoch, Some(active))) = taken {
            self.close_tx.send_replace(epoch);
            let generation = active.generation.load(Ordering::SeqCst);
            let pid = active.pid;
            active
                .shutdown_and_kill(&format!("backend close: {}", reason))
                .await;
            self.logger.log(
                "backend closed",
                Some(json!({
                    "endpoint": self.name,
                    "generation": generation,
                    "pid": pid,
                    "reason": reason,
                    "stale": false,
                })),
            );
        } else if !conn.graceful_exiting.load(Ordering::SeqCst) {
            // Ensure the failing connection itself is fully terminated if not gracefully exiting.
            conn.shutdown_and_kill(&format!("backend close: {}", reason))
                .await;
        }
    }

    /// Orderly graceful close for scoped backend reload:
    /// 1) Never kills via taskkill /F automatically.
    /// 2) When `drain_control` is supplied, probes drain BEFORE closing stdin; if busy/timeout/unknown,
    ///    resumes the existing worker and preserves its PID, generation, and active connection intact.
    /// 3) Once confirmed drainable (or method unsupported -32601), closes ONLY stdin EOF and waits
    ///    for real OS child process exit (`child_finished`).
    /// 4) If the child still has not exited within timeout after stdin EOF, keeps it tracked in `exiting`
    ///    so no second writer can be started and never auto-force-kills it.
    async fn run_drain_probe(
        &self,
        conn: &ActiveConnection,
        ctrl: &DrainControlSpec,
        reason: &str,
        probe_budget_ms: u64,
        phase: &str,
    ) -> Result<u64, GracefulCloseOutcome> {
        let pid = conn.pid;
        let generation = conn.generation.load(Ordering::SeqCst);
        if !ctrl.strict && conn.drain_probe_unsupported.load(Ordering::Acquire) {
            return Ok(0);
        }
        let probe_start = tokio::time::Instant::now();
        let probe_params = if ctrl.drain_method == "broker/canShutdown" {
            json!({ "token": conn.control_token })
        } else {
            json!({
                "reason": reason,
                "drainTimeoutMs": probe_budget_ms,
            })
        };
        match conn
            .send_internal_rpc(&ctrl.drain_method, probe_params, probe_budget_ms.max(50))
            .await
        {
            Ok(val) => {
                let elapsed_ms = probe_start.elapsed().as_millis() as u64;
                let can_shutdown = val
                    .get("canShutdown")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !can_shutdown {
                    let blocking_reasons = val
                        .get("blockingReasons")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(String::from)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_else(|| vec!["canShutdownFalse".to_string()]);
                    let owner_gen = val
                        .get("ownerGeneration")
                        .and_then(Value::as_str)
                        .map(String::from);
                    if let Some(resume_method) = &ctrl.resume_method {
                        let resume_params = match owner_gen {
                            Some(g) => json!({ "expectedOwnerGeneration": g }),
                            None => json!({}),
                        };
                        let _ = conn.send_internal_rpc(resume_method, resume_params, 2_000).await;
                    }
                    self.logger.log(
                        "graceful reload refused before close (backend busy)",
                        Some(json!({
                            "endpoint": self.name,
                            "phase": phase,
                            "pid": pid,
                            "generation": generation,
                            "probeMs": elapsed_ms,
                            "blockingReasons": blocking_reasons,
                        })),
                    );
                    return Err(GracefulCloseOutcome::BusyBeforeClose {
                        pid,
                        generation,
                        detail: format!(
                            "backend {} refused graceful shutdown (canShutdown=false)",
                            self.name
                        ),
                        blocking_reasons,
                    });
                }
                Ok(elapsed_ms)
            }
            Err(BackendError::Rpc { code: -32601, .. }) => {
                let elapsed_ms = probe_start.elapsed().as_millis() as u64;
                let legacy_fallback_allowed = conn.is_legacy_node_runtime && ctrl.allow_legacy_node_fallback;
                if legacy_fallback_allowed || !ctrl.strict {
                    if !ctrl.strict {
                        conn.drain_probe_unsupported.store(true, Ordering::Release);
                    }
                    self.logger.log(
                        "drain probe unsupported (-32601); falling back to orderly stdin EOF",
                        Some(json!({
                            "endpoint": self.name,
                            "phase": phase,
                            "pid": pid,
                            "generation": generation,
                            "strict": ctrl.strict,
                            "allowLegacyNodeFallback": ctrl.allow_legacy_node_fallback,
                            "isLegacyNodeRuntime": conn.is_legacy_node_runtime,
                            "probeMs": elapsed_ms,
                        })),
                    );
                    Ok(elapsed_ms)
                } else {
                    self.logger.log(
                        "graceful reload refused before close (-32601 on non-legacy runtime)",
                        Some(json!({
                            "endpoint": self.name,
                            "phase": phase,
                            "pid": pid,
                            "generation": generation,
                            "isLegacyNodeRuntime": false,
                            "strict": true,
                            "probeMs": elapsed_ms,
                        })),
                    );
                    Err(GracefulCloseOutcome::BusyBeforeClose {
                        pid,
                        generation,
                        detail: format!(
                            "native or unknown {} runtime returned -32601 for {}; refusing cutover before stdin close",
                            self.name, ctrl.drain_method
                        ),
                        blocking_reasons: vec!["drainProbeMethodNotFoundOrUnauthorizedOnNative".to_string()],
                    })
                }
            }
            Err(err) => {
                let elapsed_ms = probe_start.elapsed().as_millis() as u64;
                if let Some(resume_method) = &ctrl.resume_method {
                    let _ = conn.send_internal_rpc(resume_method, json!({}), 1_500).await;
                }
                self.logger.log(
                    "graceful reload refused before close (drain probe error)",
                    Some(json!({
                        "endpoint": self.name,
                        "phase": phase,
                        "pid": pid,
                        "generation": generation,
                        "probeMs": elapsed_ms,
                        "error": err.to_string(),
                    })),
                );
                Err(GracefulCloseOutcome::BusyBeforeClose {
                    pid,
                    generation,
                    detail: format!("drain probe failed before stdin close: {}", err),
                    blocking_reasons: vec!["drainProbeFailedOrTimedOut".to_string()],
                })
            }
        }
    }

    /// Non-disruptive pre-gate probe: checks exiting state & `broker/canShutdown` BEFORE closing the HTTP intake gate.
    pub async fn probe_can_shutdown_before_gate(
        &self,
        reason: &str,
        timeout_ms: u64,
        drain_control: Option<&DrainControlSpec>,
    ) -> Result<Option<u64>, GracefulCloseOutcome> {
        if let Some((pid, generation)) = self.exiting_identity() {
            return Err(GracefulCloseOutcome::StillExiting { pid, generation });
        }
        let Ok(_connect_guard) = self.connect_lock.try_lock() else {
            return Err(GracefulCloseOutcome::BusyBeforeClose {
                pid: None,
                generation: 0,
                detail: format!(
                    "backend {} is currently connecting; refusing reload before gate close",
                    self.name
                ),
                blocking_reasons: vec!["backendConnectInProgress".to_string()],
            });
        };
        if let Some((pid, generation)) = self.exiting_identity() {
            return Err(GracefulCloseOutcome::StillExiting { pid, generation });
        }
        let Some(conn) = self.current_active() else {
            return Ok(None);
        };
        let effective = drain_control.or(conn.drain_control.as_ref());
        let Some(ctrl) = effective else {
            return Ok(None);
        };
        let budget = (timeout_ms.clamp(200, 300_000) * 3 / 5).max(200);
        let ms = self
            .run_drain_probe(&conn, ctrl, reason, budget, "pre_gate")
            .await?;
        Ok(Some(ms))
    }

    pub async fn graceful_close(
        &self,
        reason: &str,
        timeout_ms: u64,
        drain_control: Option<&DrainControlSpec>,
    ) -> GracefulCloseOutcome {
        let start_instant = tokio::time::Instant::now();
        let total_budget = Duration::from_millis(timeout_ms.clamp(200, 300_000));

        // Acquire connect_lock within remaining budget so no in-flight handshake can race
        // and install an old-config backend after reload commits!
        let lock_wait = total_budget.saturating_sub(start_instant.elapsed());
        let _connect_guard = match timeout(lock_wait.max(Duration::from_millis(50)), self.connect_lock.lock()).await {
            Ok(g) => g,
            Err(_) => {
                return GracefulCloseOutcome::BusyBeforeClose {
                    pid: None,
                    generation: 0,
                    detail: format!("backend {} is currently connecting; refusing reload before close", self.name),
                    blocking_reasons: vec!["backendConnectInProgress".to_string()],
                };
            }
        };

        // Check if an older graceful exit is still running
        if let Some((pid, generation)) = self.exiting_identity() {
            return GracefulCloseOutcome::StillExiting { pid, generation };
        }

        let Some(conn) = self.current_active() else {
            // Bump close_epoch even when idle so any stale in-flight handshake cannot commit!
            let epoch = {
                let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
                s.close_epoch = s.close_epoch.saturating_add(1);
                s.close_epoch
            };
            self.close_tx.send_replace(epoch);
            return GracefulCloseOutcome::AlreadyIdle;
        };
        let pid = conn.pid;
        let generation = conn.generation.load(Ordering::SeqCst);

        // Step 1: Optional pre-close lossless drain probe (e.g., broker/canShutdown with token)
        let effective_drain = drain_control.or(conn.drain_control.as_ref());
        let mut can_shutdown_ms: Option<u64> = None;
        if let Some(ctrl) = effective_drain {
            let elapsed = start_instant.elapsed();
            let rem_ms = total_budget.saturating_sub(elapsed).as_millis() as u64;
            let probe_budget_ms = (rem_ms * 3 / 5).max(50).min(rem_ms.saturating_sub(50).max(50));
            match self
                .run_drain_probe(&conn, ctrl, reason, probe_budget_ms, "post_gate")
                .await
            {
                Ok(ms) => can_shutdown_ms = Some(ms),
                Err(outcome) => return outcome,
            }
        }

        // Step 2: Detach active into `exiting` slot and set graceful flags UNDER self.state lock
        // so no concurrent path can trigger signal_kill_child() / TerminateProcess or taskkill /F!
        let exit_start = tokio::time::Instant::now();
        let detached = {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let is_cur = s.active.as_ref().map(|a| a.id == conn.id).unwrap_or(false);
            if is_cur {
                s.close_epoch = s.close_epoch.saturating_add(1);
                let epoch = s.close_epoch;
                let taken = s.active.take();
                if let Some(ref c) = taken {
                    c.graceful_exiting.store(true, Ordering::SeqCst);
                    c.closed.store(true, Ordering::SeqCst);
                    c.killed_tree.store(true, Ordering::SeqCst);
                }
                s.exiting = taken.clone();
                Some((epoch, taken))
            } else {
                None
            }
        };

        let Some((epoch, Some(exiting_conn))) = detached else {
            return GracefulCloseOutcome::AlreadyIdle;
        };
        self.close_tx.send_replace(epoch);
        exiting_conn.close_writer();

        // Spawn background watcher so even if we time out now, exiting slot clears once real OS process exits
        {
            let bg_state = self.state.clone();
            let bg_conn = exiting_conn.clone();
            let bg_name = self.name.clone();
            let bg_logger = self.logger.clone();
            tokio::spawn(async move {
                while !bg_conn.child_finished.load(Ordering::Acquire) {
                    let notified = bg_conn.child_done.notified();
                    if bg_conn.child_finished.load(Ordering::Acquire) {
                        break;
                    }
                    notified.await;
                }
                let cleared = {
                    let mut s = bg_state.lock().unwrap_or_else(|e| e.into_inner());
                    if s.exiting.as_ref().map(|e| e.id == bg_conn.id).unwrap_or(false) {
                        s.exiting = None;
                        true
                    } else {
                        false
                    }
                };
                if cleared {
                    bg_logger.log(
                        "graceful exiting backend finished",
                        Some(json!({
                            "endpoint": bg_name,
                            "pid": bg_conn.pid,
                            "generation": bg_conn.generation.load(Ordering::SeqCst),
                        })),
                    );
                }
            });
        }

        // Step 3: Wait for real OS process exit within remaining timeout budget (guarantee minimum 50ms grace check)
        let wait_rem = total_budget
            .saturating_sub(start_instant.elapsed())
            .max(Duration::from_millis(50));
        wait_flag(&exiting_conn.child_finished, &exiting_conn.child_done, wait_rem).await;

        if exiting_conn.child_finished.load(Ordering::Acquire) {
            {
                let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if s.exiting.as_ref().map(|e| e.id == exiting_conn.id).unwrap_or(false) {
                    s.exiting = None;
                }
            }
            let exit_wait_ms = exit_start.elapsed().as_millis() as u64;
            self.logger.log(
                "backend exited cleanly",
                Some(json!({
                    "endpoint": self.name,
                    "generation": generation,
                    "pid": pid,
                    "reason": reason,
                    "canShutdownMs": can_shutdown_ms,
                    "exitWaitMs": exit_wait_ms,
                })),
            );
            GracefulCloseOutcome::ExitedCleanly {
                pid,
                generation,
                can_shutdown_ms,
                exit_wait_ms,
            }
        } else {
            // Do NOT force kill; keep `exiting` lock to prevent any second writer!
            self.logger.log(
                "graceful reload exit timed out (preserving old process identity, no force kill)",
                Some(json!({
                    "endpoint": self.name,
                    "generation": generation,
                    "pid": pid,
                    "reason": reason,
                })),
            );
            GracefulCloseOutcome::TimedOutStillExiting { pid, generation }
        }
    }

    /// Safe idle recycle: closes ONLY `active` connection and NEVER touches an `exiting` graceful-shutdown process!
    pub async fn close_active_if_idle(&self, reason: &str) -> bool {
        let (epoch, active) = {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.exiting.is_some() {
                return false;
            }
            let Some(act) = s.active.take() else {
                return false;
            };
            s.close_epoch = s.close_epoch.saturating_add(1);
            (s.close_epoch, act)
        };
        self.close_tx.send_replace(epoch);
        let generation = active.generation.load(Ordering::SeqCst);
        let pid = active.pid;
        active.shutdown_and_kill(&format!("idle close: {}", reason)).await;
        self.logger.log(
            "idle stdio backend closed",
            Some(json!({
                "endpoint": self.name,
                "generation": generation,
                "pid": pid,
                "reason": reason,
            })),
        );
        true
    }

    pub async fn close(&self, reason: &str) {
        let (epoch, active, exiting) = {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            s.close_epoch = s.close_epoch.saturating_add(1);
            let ep = s.close_epoch;
            let act = s.active.take();
            let ext = s.exiting.take();
            s.last_error = None;
            (ep, act, ext)
        };
        self.close_tx.send_replace(epoch);

        for conn in [active, exiting].into_iter().flatten() {
            let generation = conn.generation.load(Ordering::SeqCst);
            let pid = conn.pid;
            // Explicit close (force=true or broker shutdown) clears graceful shield and terminates stuck processes.
            conn.graceful_exiting.store(false, Ordering::SeqCst);
            conn.killed_tree.store(false, Ordering::SeqCst);
            conn.shutdown_and_kill(&format!("backend close: {}", reason))
                .await;
            self.logger.log(
                "backend closed",
                Some(json!({
                    "endpoint": self.name,
                    "generation": generation,
                    "pid": pid,
                    "reason": reason,
                    "stale": false,
                })),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::resolve_node_exe;
    use std::fs;
    use std::path::PathBuf;

    fn assert_send_sync<T: Send + Sync>() {}

    fn make_temp_logger(tag: &str) -> (PathBuf, PathBuf, Arc<BrokerLogger>) {
        let dir = std::env::temp_dir().join(format!(
            "codex-broker-stdio-{}-{}",
            tag,
            uuid::Uuid::new_v4()
        ));
        let log_path = dir.join("broker.log");
        let logger = Arc::new(BrokerLogger::new(log_path.clone(), Some(256 * 1024)));
        (dir, log_path, logger)
    }

    fn resolve_test_node_exe() -> String {
        let env_map: HashMap<String, String> = std::env::vars().collect();
        resolve_node_exe(&env_map)
    }

    const STUB_MCP_JS: &str = r#"
const readline = require("readline");
process.stdout.write("NON_JSON_BOOT_NOISE: starting stub\n");
process.stderr.write("stub stderr boot ok\n");
const cancelled = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "notifications/cancelled") {
    if (msg.params && msg.params.requestId !== undefined) cancelled.push(msg.params.requestId);
    return;
  }
  const reply = (payload) => process.stdout.write(JSON.stringify(payload) + "\n");
  if (msg.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "stub-mcp", version: "1.0.0" }
      }
    });
    return;
  }
  if (msg.method === "tools/list") {
    reply({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "echo" }],
        pid: process.pid,
        brokerFlag: process.env.CODEX_MCP_BROKER || "",
        brokerPid: process.env.CODEX_MCP_BROKER_PID || "",
        customEnv: process.env.STUB_CUSTOM_ENV || ""
      }
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (name === "echo") {
      reply({ jsonrpc: "2.0", id: msg.id, result: { echo: args, pid: process.pid } });
    } else if (name === "slow") {
      const ms = Number(args.delayMs || 3000);
      setTimeout(() => {
        reply({ jsonrpc: "2.0", id: msg.id, result: { delayed: ms } });
      }, ms);
    } else if (name === "cancelled_ids") {
      reply({ jsonrpc: "2.0", id: msg.id, result: { cancelled } });
    } else if (name === "rpc_error") {
      reply({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32042, message: "boom", data: { detail: 1 } }
      });
    } else {
      reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool" } });
    }
  }
});
"#;

    #[test]
    fn frame_parsing_id_matching_and_noise_tolerance() {
        assert_send_sync::<StdioBackendManager>();
        assert_send_sync::<BackendError>();
        assert_send_sync::<BackendStatus>();

        // Numeric and string IDs must stay distinct and match exact type.
        assert_ne!(
            RequestIdKey::from_value(&json!(42)),
            RequestIdKey::from_value(&json!("42"))
        );
        assert_eq!(
            RequestIdKey::from_value(&json!(42)),
            Some(RequestIdKey::Uint(42))
        );
        assert_eq!(
            RequestIdKey::from_value(&json!(-7)),
            Some(RequestIdKey::Int(-7))
        );
        assert_eq!(
            RequestIdKey::from_value(&json!("req-abc")),
            Some(RequestIdKey::Str("req-abc".to_string()))
        );

        // Non-JSON noise line must not crash and is categorized as Noise.
        let noise = parse_stdout_line("WARN: noisy debug line\r\n");
        assert!(matches!(noise.as_slice(), [ParsedStdoutEvent::Noise(_)]));

        // Numeric response with explicit null error still resolves result.
        let ok_num =
            parse_stdout_line(r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true},"error":null}"#);
        match ok_num.as_slice() {
            [ParsedStdoutEvent::Response {
                id: RequestIdKey::Uint(7),
                outcome: Ok(val),
            }] => assert_eq!(val["ok"], json!(true)),
            other => panic!("unexpected parsed event: {:?}", other),
        }

        // String-id RPC error preserves code, message, and data.
        let err_str = parse_stdout_line(
            r#"{"jsonrpc":"2.0","id":"s-1","error":{"code":-32010,"message":"bad input","data":{"k":1}}}"#,
        );
        match err_str.as_slice() {
            [ParsedStdoutEvent::Response {
                id: RequestIdKey::Str(s),
                outcome:
                    Err(BackendError::Rpc {
                        code: -32010,
                        message,
                        data: Some(d),
                    }),
            }] => {
                assert_eq!(s, "s-1");
                assert_eq!(message, "bad input");
                assert_eq!(d["k"], json!(1));
            }
            other => panic!("unexpected parsed event: {:?}", other),
        }

        // Notifications are silently accepted.
        let notif = parse_stdout_line(r#"{"jsonrpc":"2.0","method":"notifications/message"}"#);
        assert!(matches!(
            notif.as_slice(),
            [ParsedStdoutEvent::Notification]
        ));
    }

    #[test]
    fn stderr_ring_buffer_keeps_last_8000_bytes_utf8_safe() {
        let mut ring = StderrRingBuffer::new(MAX_STDERR_BYTES);
        let prefix = "A".repeat(7990);
        ring.push(prefix.as_bytes());
        let suffix = "你好世界-tail-marker";
        ring.push(suffix.as_bytes());
        assert!(ring.buf.len() <= MAX_STDERR_BYTES);
        let text = ring.to_trimmed_string();
        assert!(text.ends_with(suffix));

        // Oversized single write keeps only last 8000 bytes.
        let huge = format!("{}{}", "B".repeat(12000), "END_MARKER");
        ring.push(huge.as_bytes());
        assert_eq!(ring.buf.len(), MAX_STDERR_BYTES);
        let text2 = ring.to_trimmed_string();
        assert!(text2.ends_with("END_MARKER"));
        assert!(!text2.contains('\u{FFFD}'));
    }

    #[tokio::test]
    async fn stdio_concurrent_connect_cancel_timeout_and_close_lifecycle() {
        let (dir, _log_path, logger) = make_temp_logger("lifecycle");
        let node_exe = resolve_test_node_exe();
        let mgr = StdioBackendManager::new("stub".to_string(), logger);

        let resolver = move || -> anyhow::Result<StdioLaunchSpec> {
            Ok(StdioLaunchSpec {
                command: node_exe.clone(),
                args: vec!["-e".to_string(), STUB_MCP_JS.to_string()],
                cwd: std::env::temp_dir(),
                env: HashMap::from([("STUB_CUSTOM_ENV".to_string(), "ok-42".to_string())]),
                source_note: "unit-test".to_string(),
                drain_control: None,
            })
        };

        // 1) Concurrent first calls must coalesce into a single child process (generation == 1).
        let deadline = Utc::now().timestamp_millis() + 15_000;
        let (r1, r2, r3, r4, r5) = tokio::join!(
            mgr.request(&resolver, "tools/list", json!({}), 10_000, deadline, false, None),
            mgr.request(&resolver, "tools/list", json!({}), 10_000, deadline, false, None),
            mgr.request(&resolver, "tools/list", json!({}), 10_000, deadline, false, None),
            mgr.request(&resolver, "tools/list", json!({}), 10_000, deadline, false, None),
            mgr.request(&resolver, "tools/list", json!({}), 10_000, deadline, false, None),
        );
        let results = [
            r1.expect("r1"),
            r2.expect("r2"),
            r3.expect("r3"),
            r4.expect("r4"),
            r5.expect("r5"),
        ];
        let first_pid = results[0]["pid"].as_u64().expect("pid");
        let expected_broker_pid = std::process::id().to_string();
        for res in &results {
            assert_eq!(res["pid"].as_u64(), Some(first_pid));
            assert_eq!(res["brokerFlag"].as_str(), Some("1"));
            assert_eq!(res["brokerPid"].as_str(), Some(expected_broker_pid.as_str()));
            assert_eq!(res["customEnv"].as_str(), Some("ok-42"));
        }

        let st = mgr.status();
        assert_eq!(st.generation, 1);
        assert!(st.connected);
        assert_eq!(st.pid, Some(first_pid as u32));
        assert!(st.last_started_at.is_some());
        assert!(st.last_activity_at.is_some());
        assert!(mgr.last_activity_ms().is_some());

        // 2) JSON-RPC error propagation.
        let deadline = Utc::now().timestamp_millis() + 5_000;
        let rpc_res = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "rpc_error", "arguments": {} }),
                5_000,
                deadline,
                false,
                None,
            )
            .await;
        match rpc_res {
            Err(BackendError::Rpc {
                code: -32042,
                message,
                data: Some(d),
            }) => {
                assert_eq!(message, "boom");
                assert_eq!(d["detail"], json!(1));
            }
            other => panic!("expected BackendError::Rpc, got {:?}", other),
        }

        // 3) Frontend cancellation sends notifications/cancelled without killing backend.
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            sleep(Duration::from_millis(60)).await;
            let _ = cancel_tx.send(());
        });
        let deadline = Utc::now().timestamp_millis() + 10_000;
        let cancel_res = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "slow", "arguments": { "delayMs": 5000 } }),
                5_000,
                deadline,
                true, // even with close_on_error=true, cancel must NOT kill backend
                Some(cancel_rx),
            )
            .await;
        match cancel_res {
            Err(BackendError::Transport(msg)) => assert_eq!(msg, "cancelled"),
            other => panic!("expected cancelled Transport error, got {:?}", other),
        }
        assert!(mgr.status().connected);
        assert_eq!(mgr.status().generation, 1);

        let deadline = Utc::now().timestamp_millis() + 5_000;
        let cancelled_check = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "cancelled_ids", "arguments": {} }),
                5_000,
                deadline,
                false,
                None,
            )
            .await
            .expect("cancelled_ids check");
        assert!(
            cancelled_check["cancelled"]
                .as_array()
                .map(|a| !a.is_empty())
                .unwrap_or(false),
            "backend should have received notifications/cancelled"
        );

        // 4) Request timeout: close_on_error=false keeps backend; close_on_error=true closes it.
        let short_deadline = Utc::now().timestamp_millis() + 150;
        let t1 = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "slow", "arguments": { "delayMs": 5000 } }),
                5_000,
                short_deadline,
                false,
                None,
            )
            .await;
        assert!(matches!(t1, Err(BackendError::Timeout(_))));
        assert!(mgr.status().connected);

        let short_deadline2 = Utc::now().timestamp_millis() + 150;
        let t2 = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "slow", "arguments": { "delayMs": 5000 } }),
                5_000,
                short_deadline2,
                true,
                None,
            )
            .await;
        assert!(matches!(t2, Err(BackendError::Timeout(_))));
        assert!(!mgr.status().connected);
        assert!(mgr.status().pid.is_none());
        assert!(mgr.last_activity_ms().is_none());

        // 5) Reconnect increments generation to 2, then close cleans up cleanly.
        let deadline = Utc::now().timestamp_millis() + 10_000;
        let reconn = mgr
            .request(
                &resolver,
                "tools/call",
                json!({ "name": "echo", "arguments": { "msg": "hi" } }),
                10_000,
                deadline,
                false,
                None,
            )
            .await
            .expect("reconnect echo");
        assert_eq!(reconn["echo"]["msg"], json!("hi"));
        assert_eq!(mgr.status().generation, 2);

        mgr.close("unit test done").await;
        let final_st = mgr.status();
        assert!(!final_st.connected);
        assert!(final_st.pid.is_none());
        assert_eq!(final_st.generation, 2);
        assert!(mgr.last_activity_ms().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn connect_failure_logs_stderr_and_handles_launch_and_expired_deadline() {
        let (dir, log_path, logger) = make_temp_logger("connect-fail");
        let mgr = StdioBackendManager::new("bad-stub".to_string(), logger);

        // 1) Already-expired deadline returns Timeout before spawning.
        let bad_resolver = || -> anyhow::Result<StdioLaunchSpec> {
            Err(anyhow::anyhow!("should not be called when deadline expired"))
        };
        let expired = Utc::now().timestamp_millis() - 10;
        let res_expired = mgr
            .request(&bad_resolver, "tools/list", json!({}), 5_000, expired, false, None)
            .await;
        assert!(matches!(res_expired, Err(BackendError::Timeout(_))));

        // 2) Spec resolution error returns Launch error.
        let deadline = Utc::now().timestamp_millis() + 5_000;
        let res_launch = mgr
            .request(&bad_resolver, "tools/list", json!({}), 5_000, deadline, false, None)
            .await;
        assert!(matches!(res_launch, Err(BackendError::Launch(_))));
        assert!(mgr.status().last_error.is_some());

        // 3) Child writing stderr and immediately exiting logs backendStderr.
        let node_exe = resolve_test_node_exe();
        let crash_resolver = move || -> anyhow::Result<StdioLaunchSpec> {
            Ok(StdioLaunchSpec {
                command: node_exe.clone(),
                args: vec![
                    "-e".to_string(),
                    "require('fs').writeSync(2, 'stub_fatal_boot_err_marker\\n'); process.exit(1);"
                        .to_string(),
                ],
                cwd: std::env::temp_dir(),
                env: HashMap::new(),
                source_note: "crash-test".to_string(),
                drain_control: None,
            })
        };
        let deadline = Utc::now().timestamp_millis() + 10_000;
        let res_crash = mgr
            .request(
                &crash_resolver,
                "tools/list",
                json!({}),
                5_000,
                deadline,
                false,
                None,
            )
            .await;
        assert!(matches!(res_crash, Err(BackendError::Transport(_))));
        assert!(!mgr.status().connected);

        let log_content = fs::read_to_string(&log_path).expect("read log file");
        assert!(
            log_content.contains("backendStderr")
                && log_content.contains("stub_fatal_boot_err_marker"),
            "expected backendStderr marker in broker log, got: {}",
            log_content
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
