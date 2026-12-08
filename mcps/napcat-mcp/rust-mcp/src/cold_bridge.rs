use crate::config::{Config, SERVER_NAME, SERVER_VERSION};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct ColdChild {
    pid: u32,
    generation: u64,
    alive: AtomicBool,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    child_handle: Mutex<Option<Child>>,
}

struct BridgeState {
    child: Option<Arc<ColdChild>>,
    stopping: Vec<Arc<ColdChild>>,
    last_activity: Instant,
    generation: u64,
}

pub struct ColdBridge {
    cfg: Config,
    state: Arc<Mutex<BridgeState>>,
    in_flight: Arc<AtomicUsize>,
    shutting_down: Arc<AtomicBool>,
    next_id: AtomicU64,
    start_lock: Mutex<()>,
}

impl ColdBridge {
    pub fn new(cfg: Config) -> Arc<Self> {
        let bridge = Arc::new(Self {
            cfg,
            state: Arc::new(Mutex::new(BridgeState {
                child: None,
                stopping: Vec::new(),
                last_activity: Instant::now(),
                generation: 0,
            })),
            in_flight: Arc::new(AtomicUsize::new(0)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            next_id: AtomicU64::new(100),
            start_lock: Mutex::new(()),
        });
        Self::spawn_idle_reaper(Arc::clone(&bridge));
        bridge
    }

    fn spawn_idle_reaper(bridge: Arc<Self>) {
        let idle_ms = bridge.cfg.cold_idle_ms;
        let check_interval = Duration::from_millis((idle_ms / 4).clamp(100, 2_000));
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(check_interval).await;
                if bridge.shutting_down.load(Ordering::Acquire) {
                    break;
                }
                let to_stop = {
                    let mut st = bridge.state.lock().await;
                    if bridge.in_flight.load(Ordering::Acquire) == 0 && st.child.is_some() {
                        if st.last_activity.elapsed() >= Duration::from_millis(idle_ms) {
                            let c = st.child.take();
                            if let Some(ref child_arc) = c {
                                st.stopping.push(Arc::clone(child_arc));
                            }
                            c
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some(child) = to_stop {
                    eprintln!(
                        "[napcat-mcp] cold node bridge idle for {}ms, gracefully stopping pid={}",
                        idle_ms, child.pid
                    );
                    Self::graceful_stop_child(Arc::clone(&child)).await;
                    let mut st = bridge.state.lock().await;
                    st.stopping.retain(|x| !Arc::ptr_eq(x, &child));
                }
            }
        });
    }

    async fn graceful_stop_child(child: Arc<ColdChild>) {
        child.alive.store(false, Ordering::Release);
        // Bounded wait to close stdin cleanly; if write_line is stuck on a hung pipe,
        // skip waiting for stdin lock and go straight to terminating the child PID!
        if let Ok(mut stdin_guard) =
            tokio::time::timeout(Duration::from_millis(400), child.stdin.lock()).await
        {
            let _ = stdin_guard.take();
        }
        {
            let mut pend = child.pending.lock().await;
            for (_, tx) in pend.drain() {
                let _ = tx.send(Err("cold bridge stopped".to_string()));
            }
        }
        // Only terminate this cold bridge PID itself (never a KILL_ON_JOB_CLOSE Job Object)
        // so detached task-router-runner.mjs processes spawned by src/index.mjs survive.
        let mut handle_guard = child.child_handle.lock().await;
        if let Some(mut proc_handle) = handle_guard.take() {
            match tokio::time::timeout(Duration::from_millis(2000), proc_handle.wait()).await {
                Ok(Ok(_)) => {}
                _ => {
                    let _ = proc_handle.kill().await;
                    let _ = tokio::time::timeout(Duration::from_millis(1000), proc_handle.wait()).await;
                }
            }
        }
    }

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        // Wait for any in-progress ensure_running() handshake to finish or abort before reaping.
        let _start_guard = self.start_lock.lock().await;
        let to_reap: Vec<Arc<ColdChild>> = {
            let mut st = self.state.lock().await;
            let mut list = std::mem::take(&mut st.stopping);
            if let Some(c) = st.child.take() {
                list.push(c);
            }
            list
        };
        for c in to_reap {
            Self::graceful_stop_child(c).await;
        }
    }

    async fn ensure_running(&self) -> Result<Arc<ColdChild>, String> {
        if self.shutting_down.load(Ordering::Acquire) {
            return Err("服务正在关闭，无法启动冷桥".to_string());
        }
        {
            let st = self.state.lock().await;
            if let Some(ref c) = st.child {
                if c.alive.load(Ordering::Acquire) {
                    return Ok(Arc::clone(c));
                }
            }
        }

        let _guard = self.start_lock.lock().await;
        if self.shutting_down.load(Ordering::Acquire) {
            return Err("服务正在关闭，无法启动冷桥".to_string());
        }
        {
            let st = self.state.lock().await;
            if let Some(ref c) = st.child {
                if c.alive.load(Ordering::Acquire) {
                    return Ok(Arc::clone(c));
                }
            }
        }

        if !self.cfg.index_mjs_path.is_file() {
            return Err(format!(
                "找不到冷桥入口文件：{}",
                self.cfg.index_mjs_path.display()
            ));
        }

        let mut cmd = Command::new(&self.cfg.node_exe);
        cmd.arg(&self.cfg.index_mjs_path)
            .current_dir(&self.cfg.root_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(false);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut proc_handle = cmd.spawn().map_err(|e| {
            format!(
                "启动冷桥 Node 进程失败 ({} {}): {e}",
                self.cfg.node_exe.display(),
                self.cfg.index_mjs_path.display()
            )
        })?;

        let pid = proc_handle.id().unwrap_or(0);
        let stdin = proc_handle
            .stdin
            .take()
            .ok_or_else(|| "冷桥 stdin 不可用".to_string())?;
        let stdout = proc_handle
            .stdout
            .take()
            .ok_or_else(|| "冷桥 stdout 不可用".to_string())?;

        let gen_id = {
            let mut st = self.state.lock().await;
            st.generation += 1;
            st.generation
        };

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let cold = Arc::new(ColdChild {
            pid,
            generation: gen_id,
            alive: AtomicBool::new(true),
            stdin: Mutex::new(Some(stdin)),
            pending: Arc::clone(&pending),
            child_handle: Mutex::new(Some(proc_handle)),
        });

        // Register in stopping during handshake so shutdown() can never orphan it even if killed mid-handshake.
        {
            let mut st = self.state.lock().await;
            st.stopping.push(Arc::clone(&cold));
        }

        // Background stdout reader using raw bytes (immune to invalid UTF-8 breaking the loop)
        let state_ref = Arc::clone(&self.state);
        let cold_ref = Arc::clone(&cold);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buf: Vec<u8> = Vec::with_capacity(4096);
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) => break,
                    Ok(_) => {
                        let line_cow = String::from_utf8_lossy(&buf);
                        let trimmed = line_cow.trim();
                        if !trimmed.is_empty() {
                            if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                                if let Some(id_val) = msg.get("id").and_then(Value::as_u64) {
                                    let tx = cold_ref.pending.lock().await.remove(&id_val);
                                    if let Some(tx) = tx {
                                        let _ = tx.send(Ok(msg));
                                    }
                                }
                            }
                        }
                        if buf.capacity() > 65_536 {
                            buf.shrink_to(8_192);
                        }
                    }
                    Err(_) => break,
                }
            }
            // Mark child dead, wake all pending callers, and ensure process handle is reaped.
            cold_ref.alive.store(false, Ordering::Release);
            {
                let mut pend = cold_ref.pending.lock().await;
                for (_, tx) in pend.drain() {
                    let _ = tx.send(Err("冷桥 Node 进程意外退出".to_string()));
                }
            }
            {
                let mut st = state_ref.lock().await;
                if st.child.as_ref().map_or(false, |c| c.generation == gen_id) {
                    st.child = None;
                }
            }
            Self::graceful_stop_child(Arc::clone(&cold_ref)).await;
            {
                let mut st = state_ref.lock().await;
                st.stopping.retain(|x| !Arc::ptr_eq(x, &cold_ref));
            }
        });

        // Perform MCP initialize handshake with cold Node child
        let init_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": format!("{SERVER_NAME}-rust-bridge"), "version": SERVER_VERSION }
            }
        });
        let init_res = self
            .send_raw_request(&cold, init_id, &init_req, Duration::from_secs(15))
            .await;
        if let Err(e) = init_res {
            Self::graceful_stop_child(Arc::clone(&cold)).await;
            let mut st = self.state.lock().await;
            st.stopping.retain(|x| !Arc::ptr_eq(x, &cold));
            return Err(format!("冷桥 MCP 初始化握手失败：{e}"));
        }

        // Send notifications/initialized
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        if let Err(e) = self.write_line(&cold, &notif, Duration::from_secs(3)).await {
            Self::graceful_stop_child(Arc::clone(&cold)).await;
            let mut st = self.state.lock().await;
            st.stopping.retain(|x| !Arc::ptr_eq(x, &cold));
            return Err(format!("冷桥发送 initialized 通知失败：{e}"));
        }

        // Guard against instant crash between initialized and registration
        if !cold.alive.load(Ordering::Acquire) || self.shutting_down.load(Ordering::Acquire) {
            Self::graceful_stop_child(Arc::clone(&cold)).await;
            let mut st = self.state.lock().await;
            st.stopping.retain(|x| !Arc::ptr_eq(x, &cold));
            return Err("冷桥握手完成后立即退出或服务正在关闭".to_string());
        }

        {
            let mut st = self.state.lock().await;
            st.stopping.retain(|x| !Arc::ptr_eq(x, &cold));
            st.child = Some(Arc::clone(&cold));
            st.last_activity = Instant::now();
        }
        eprintln!("[napcat-mcp] cold node bridge started pid={pid}");
        Ok(cold)
    }

    async fn write_line(
        &self,
        child: &ColdChild,
        payload: &Value,
        write_timeout: Duration,
    ) -> Result<(), String> {
        let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut stdin_guard = tokio::time::timeout(write_timeout, child.stdin.lock())
            .await
            .map_err(|_| {
                child.alive.store(false, Ordering::Release);
                "等待冷桥 stdin 锁超时".to_string()
            })?;
        let stdin = stdin_guard
            .as_mut()
            .ok_or_else(|| "冷桥 stdin 已关闭".to_string())?;
        match tokio::time::timeout(write_timeout, async {
            stdin.write_all(line.as_bytes()).await?;
            stdin.flush().await
        })
        .await
        {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => {
                child.alive.store(false, Ordering::Release);
                let _ = stdin_guard.take();
                Err(format!("写入冷桥 stdin 失败：{e}"))
            }
            Err(_) => {
                child.alive.store(false, Ordering::Release);
                let _ = stdin_guard.take();
                Err("写入冷桥 stdin 管道超时（子进程可能阻塞）".to_string())
            }
        }
    }

    async fn send_raw_request(
        &self,
        child: &ColdChild,
        id: u64,
        payload: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (tx, rx) = oneshot::channel();
        {
            child.pending.lock().await.insert(id, tx);
        }
        let write_budget = timeout.min(Duration::from_secs(5));
        if let Err(e) = self.write_line(child, payload, write_budget).await {
            child.pending.lock().await.remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(msg))) => Ok(msg),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("冷桥响应通道意外断开".to_string()),
            Err(_) => {
                child.pending.lock().await.remove(&id);
                let _ = self
                    .write_line(
                        child,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/cancelled",
                            "params": { "requestId": id, "reason": "rust_cold_bridge_timeout" }
                        }),
                        Duration::from_secs(1),
                    )
                    .await;
                Err(format!("冷桥请求超时 ({}s)", timeout.as_secs()))
            }
        }
    }

    pub async fn forward_cancel(&self, generation: u64, upstream_id: u64, reason: Option<&str>) {
        let child = {
            let st = self.state.lock().await;
            st.child
                .as_ref()
                .filter(|c| c.generation == generation && c.alive.load(Ordering::Acquire))
                .cloned()
        };
        if let Some(c) = child {
            let mut params = json!({ "requestId": upstream_id });
            if let Some(r) = reason {
                params["reason"] = Value::String(r.to_string());
            } else {
                params["reason"] = Value::String("caller_cancelled".to_string());
            }
            let _ = self
                .write_line(
                    &c,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/cancelled",
                        "params": params
                    }),
                    Duration::from_secs(1),
                )
                .await;
        }
    }

    pub async fn call_method(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_assigned: impl FnOnce(u64, u64) -> Option<Option<String>>,
    ) -> Result<Value, String> {
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        let _guard = InFlightGuard {
            in_flight: Arc::clone(&self.in_flight),
        };
        {
            let mut st = self.state.lock().await;
            st.last_activity = Instant::now();
        }

        let child = self.ensure_running().await?;
        let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let gen_id = child.generation;

        // Check synchronously if caller already cancelled during cold startup
        if let Some(cancel_reason) = on_assigned(gen_id, req_id) {
            return Err(format!(
                "请求在冷桥就绪前已被调用方取消{}",
                cancel_reason
                    .as_deref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default()
            ));
        }

        let req = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params
        });
        let resp = self.send_raw_request(&child, req_id, &req, timeout).await;
        let need_reap = {
            let mut st = self.state.lock().await;
            st.last_activity = Instant::now();
            if resp.is_err() && !child.alive.load(Ordering::Acquire) {
                if st.child.as_ref().map_or(false, |c| c.generation == gen_id) {
                    st.child = None;
                }
                st.stopping.push(Arc::clone(&child));
                true
            } else {
                false
            }
        };
        if need_reap {
            Self::graceful_stop_child(Arc::clone(&child)).await;
            let mut st = self.state.lock().await;
            st.stopping.retain(|x| !Arc::ptr_eq(x, &child));
        }
        resp
    }
}

struct InFlightGuard {
    in_flight: Arc<AtomicUsize>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}
