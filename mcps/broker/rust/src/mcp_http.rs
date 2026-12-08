use crate::builtin_exa::ExaBuiltinEngine;
use crate::builtin_sequential::SequentialThinkingEngine;
use crate::config::{
    read_private_env_file, resolve_stdio_launch_spec, BrokerConfig, EndpointConfig, EndpointKind,
};
use crate::lifecycle::{
    attach_broker_request_meta, create_broker_backend_timeout_result,
    is_fatal_backend_transport_message, remaining_budget_ms, resolve_tool_call_budget,
    should_reset_backend_after_tools_list_failure, should_track_backend_work, tool_error,
    validate_tool_call, BackendStatusSummary, REQUEST_TIMEOUT_ERROR_CODE,
};
use crate::logging::{atomic_write_string_fast, BrokerLogger};
use crate::stdio_backend::{
    BackendError, BackendStatus, DrainControlSpec, GracefulCloseOutcome, StdioBackendManager,
};
use bytes::Bytes;
use chrono::Utc;
use futures_util::stream;
use http_body_util::combinators::BoxBody as HyperBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::{header, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

pub type BoxBody = HyperBoxBody<Bytes, Infallible>;

#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub created_at: String,
    pub last_seen_at: String,
    pub last_seen_ms: i64,
    pub close_tx: watch::Sender<bool>,
}

pub enum EndpointBackend {
    Stdio(StdioBackendManager),
    BuiltinExa(ExaBuiltinEngine),
    BuiltinSequential(SequentialThinkingEngine),
}

#[derive(Debug, Default)]
pub struct ReloadGate {
    pub reloading: bool,
    pub in_flight: u64,
}

#[derive(Debug)]
pub struct ReloadRejection {
    pub status: StatusCode,
    pub payload: Value,
}

pub struct EndpointRuntime {
    pub name: String,
    pub config: RwLock<EndpointConfig>,
    pub broker_config: Arc<BrokerConfig>,
    pub logger: Arc<BrokerLogger>,
    pub backend: EndpointBackend,
    pub sessions: Mutex<HashMap<String, SessionEntry>>,
    pub cached_tools_list: Mutex<Option<(Value, String)>>,
    pub consecutive_tools_list_failures: AtomicU64,
    pub active_tool_calls: AtomicU64,
    pub gate: Mutex<ReloadGate>,
    pub reload_count: AtomicU64,
    pub last_reload_at: Mutex<Option<String>>,
    pub builtin_started_at: String,
    pub builtin_last_activity_at: Mutex<Option<String>>,
    pub builtin_last_error: Mutex<Option<String>>,
    pub builtin_generation: AtomicU64,
}

impl EndpointRuntime {
    pub fn new(
        ep_cfg: EndpointConfig,
        broker_config: Arc<BrokerConfig>,
        logger: Arc<BrokerLogger>,
    ) -> Self {
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let name = ep_cfg.name.clone();
        let backend = match ep_cfg.kind {
            EndpointKind::Stdio => {
                EndpointBackend::Stdio(StdioBackendManager::new(name.clone(), logger.clone()))
            }
            EndpointKind::BuiltinExa => {
                let default_pool_state = if broker_config
                    .env_map
                    .get("EXA_MCP_POOL_STATE_PATH")
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
                {
                    None
                } else {
                    broker_config
                        .state_path
                        .parent()
                        .map(|p| p.join("exa-key-pool-state.json"))
                };
                EndpointBackend::BuiltinExa(ExaBuiltinEngine::new(
                    &broker_config.env_map,
                    default_pool_state,
                ))
            }
            EndpointKind::BuiltinSequentialThinking => {
                EndpointBackend::BuiltinSequential(SequentialThinkingEngine::new(
                    &broker_config.env_map,
                ))
            }
        };

        Self {
            name,
            config: RwLock::new(ep_cfg),
            broker_config,
            logger,
            backend,
            sessions: Mutex::new(HashMap::new()),
            cached_tools_list: Mutex::new(None),
            consecutive_tools_list_failures: AtomicU64::new(0),
            active_tool_calls: AtomicU64::new(0),
            gate: Mutex::new(ReloadGate::default()),
            reload_count: AtomicU64::new(0),
            last_reload_at: Mutex::new(None),
            builtin_started_at: now_iso,
            builtin_last_activity_at: Mutex::new(None),
            builtin_last_error: Mutex::new(None),
            builtin_generation: AtomicU64::new(1),
        }
    }

    pub fn path(&self) -> String {
        self.config.read().unwrap().path.clone()
    }

    pub fn backend_status(&self) -> BackendStatus {
        match &self.backend {
            EndpointBackend::Stdio(mgr) => mgr.status(),
            EndpointBackend::BuiltinExa(_) | EndpointBackend::BuiltinSequential(_) => {
                let gen = self.builtin_generation.load(Ordering::Relaxed);
                let self_pid = std::process::id();
                BackendStatus {
                    generation: gen,
                    connected: true,
                    pid: Some(self_pid),
                    last_pid: Some(self_pid),
                    last_started_at: Some(self.builtin_started_at.clone()),
                    last_activity_at: self.builtin_last_activity_at.lock().unwrap().clone(),
                    last_error: self.builtin_last_error.lock().unwrap().clone(),
                }
            }
        }
    }

    pub fn status_json(&self) -> Value {
        let cfg = self.config.read().unwrap().clone();
        let sessions = self.sessions.lock().unwrap();
        let mut oldest: Option<String> = None;
        let mut newest: Option<String> = None;
        for s in sessions.values() {
            if oldest.as_ref().map(|o| s.created_at < *o).unwrap_or(true) {
                oldest = Some(s.created_at.clone());
            }
            if newest.as_ref().map(|n| s.last_seen_at > *n).unwrap_or(true) {
                newest = Some(s.last_seen_at.clone());
            }
        }
        let session_count = sessions.len();
        drop(sessions);

        let tools_list_cache_at = self
            .cached_tools_list
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, at)| at.clone());
        let last_reload_at = self.last_reload_at.lock().unwrap().clone();

        let (in_flight, reloading) = {
            let g = self.gate.lock().unwrap();
            (g.in_flight, g.reloading)
        };
        let exiting = match &self.backend {
            EndpointBackend::Stdio(mgr) => mgr.exiting_identity().map(|(pid, gen)| {
                json!({ "pid": pid, "generation": gen })
            }),
            _ => None,
        };

        json!({
            "path": cfg.path,
            "sessions": session_count,
            "sessionIdleMs": self.broker_config.session_idle_ms,
            "oldestSessionAt": oldest,
            "newestSessionSeenAt": newest,
            "startupProbeTimeoutMs": cfg.startup_probe_timeout_ms,
            "toolsListCacheAt": tools_list_cache_at,
            "consecutiveToolsListFailures": self.consecutive_tools_list_failures.load(Ordering::Relaxed),
            "activeToolCalls": self.active_tool_calls.load(Ordering::Relaxed),
            "inFlight": in_flight,
            "reloading": reloading,
            "exitingBackend": exiting,
            "reloadCount": self.reload_count.load(Ordering::Relaxed),
            "lastReloadAt": last_reload_at,
            "backend": self.backend_status(),
        })
    }

    fn touch_builtin_activity(&self) {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        *self.builtin_last_activity_at.lock().unwrap() = Some(now);
    }

    fn make_spec_resolver(&self) -> impl Fn() -> anyhow::Result<crate::config::StdioLaunchSpec> + Send + Sync {
        let cfg = self.config.read().unwrap().clone();
        let shell_env = self.broker_config.shell_env.clone();
        let priv_path = self.broker_config.private_env_path.clone();
        move || {
            let private_env = read_private_env_file(&priv_path);
            resolve_stdio_launch_spec(&cfg, &shell_env, &private_env)
        }
    }

    pub async fn backend_list_tools(
        &self,
        params: Value,
        timeout_override_ms: Option<u64>,
        close_on_error_override: Option<bool>,
    ) -> Result<Value, BackendError> {
        let cfg = self.config.read().unwrap().clone();
        let now_ms = Utc::now().timestamp_millis();
        match &self.backend {
            EndpointBackend::BuiltinSequential(engine) => {
                self.touch_builtin_activity();
                *self.builtin_last_error.lock().unwrap() = None;
                Ok(engine.tools_list())
            }
            EndpointBackend::BuiltinExa(engine) => {
                self.touch_builtin_activity();
                let timeout_ms = timeout_override_ms
                    .or(cfg.tools_list_timeout_ms)
                    .unwrap_or(8_000);
                match engine.list_tools(timeout_ms).await {
                    Ok(res) => {
                        *self.builtin_last_error.lock().unwrap() = None;
                        if cfg.cache_tools_list {
                            let at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                            *self.cached_tools_list.lock().unwrap() = Some((res.clone(), at));
                        }
                        self.consecutive_tools_list_failures.store(0, Ordering::Relaxed);
                        Ok(res)
                    }
                    Err((code, msg)) => {
                        *self.builtin_last_error.lock().unwrap() = Some(msg.clone());
                        Err(BackendError::Rpc {
                            code,
                            message: msg,
                            data: None,
                        })
                    }
                }
            }
            EndpointBackend::Stdio(mgr) => {
                let connect_ms = timeout_override_ms
                    .or(cfg.tools_list_connect_timeout_ms)
                    .unwrap_or(self.broker_config.request_timeout_ms);
                let total_ms = timeout_override_ms
                    .or(cfg.tools_list_timeout_ms)
                    .unwrap_or(self.broker_config.request_timeout_ms);
                let close_on_err =
                    close_on_error_override.unwrap_or(cfg.reset_backend_on_tools_list_error);
                let resolver = self.make_spec_resolver();
                let res = mgr
                    .request(
                        &resolver,
                        "tools/list",
                        params,
                        connect_ms,
                        now_ms + total_ms as i64,
                        close_on_err,
                        None,
                    )
                    .await;
                match res {
                    Ok(val) => {
                        if cfg.cache_tools_list {
                            let at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                            *self.cached_tools_list.lock().unwrap() = Some((val.clone(), at));
                        }
                        self.consecutive_tools_list_failures.store(0, Ordering::Relaxed);
                        Ok(val)
                    }
                    Err(err) => {
                        let fails = self
                            .consecutive_tools_list_failures
                            .fetch_add(1, Ordering::Relaxed)
                            + 1;
                        let active = self.active_tool_calls.load(Ordering::Relaxed);
                        if should_reset_backend_after_tools_list_failure(
                            fails,
                            cfg.reset_backend_after_tools_list_failures,
                            active,
                        ) && mgr.status().connected
                        {
                            self.logger.log(
                                "tools/list recovery threshold reached",
                                Some(json!({
                                    "endpoint": self.name,
                                    "consecutiveFailures": fails,
                                    "activeToolCalls": active,
                                })),
                            );
                            mgr.close("tools/list recovery threshold").await;
                        }
                        if let Some((cached, at)) = self.cached_tools_list.lock().unwrap().clone() {
                            self.logger.log(
                                "tools/list fallback used",
                                Some(json!({
                                    "endpoint": self.name,
                                    "error": err.to_string(),
                                    "cachedAt": at,
                                })),
                            );
                            return Ok(cached);
                        }
                        Err(err)
                    }
                }
            }
        }
    }

    pub async fn backend_call_tool(
        &self,
        params: Value,
        cancel_rx: Option<oneshot::Receiver<()>>,
    ) -> Result<Value, BackendError> {
        if let Some(err_msg) = validate_tool_call(&self.name, &params) {
            self.logger.log(
                "tool call blocked",
                Some(json!({
                    "endpoint": self.name,
                    "tool": params.get("name"),
                    "error": err_msg,
                })),
            );
            return Ok(tool_error(&err_msg));
        }

        let empty_args = json!({});
        let args = params.get("arguments").unwrap_or(&empty_args);
        let now_ms = Utc::now().timestamp_millis();
        let budget = resolve_tool_call_budget(
            args,
            self.broker_config.request_timeout_ms,
            self.broker_config.wait_timeout_cap_ms,
            now_ms,
        );
        let tool_name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        // RAII guard ensures active_tool_calls is ALWAYS decremented even on abrupt Hyper TCP drop!
        struct ActiveToolCallGuard<'a>(&'a AtomicU64);
        impl Drop for ActiveToolCallGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        self.active_tool_calls.fetch_add(1, Ordering::Relaxed);
        let _active_guard = ActiveToolCallGuard(&self.active_tool_calls);
        let call_result = match &self.backend {
            EndpointBackend::BuiltinSequential(engine) => {
                self.touch_builtin_activity();
                match engine.call_tool(&params) {
                    Ok(v) => {
                        *self.builtin_last_error.lock().unwrap() = None;
                        Ok(v)
                    }
                    Err((code, msg)) => {
                        *self.builtin_last_error.lock().unwrap() = Some(msg.clone());
                        Err(BackendError::Rpc {
                            code,
                            message: msg,
                            data: None,
                        })
                    }
                }
            }
            EndpointBackend::BuiltinExa(engine) => {
                self.touch_builtin_activity();
                let rem = remaining_budget_ms(budget.deadline_at_ms, Utc::now().timestamp_millis());
                match engine.call_tool(&params, rem).await {
                    Ok(v) => {
                        *self.builtin_last_error.lock().unwrap() = None;
                        Ok(v)
                    }
                    Err((code, msg)) => {
                        *self.builtin_last_error.lock().unwrap() = Some(msg.clone());
                        if code == REQUEST_TIMEOUT_ERROR_CODE {
                            Err(BackendError::Timeout(msg))
                        } else {
                            Err(BackendError::Rpc {
                                code,
                                message: msg,
                                data: None,
                            })
                        }
                    }
                }
            }
            EndpointBackend::Stdio(mgr) => {
                let enriched_params = attach_broker_request_meta(&params, &budget);
                let resolver = self.make_spec_resolver();
                let connect_ms = remaining_budget_ms(budget.deadline_at_ms, Utc::now().timestamp_millis());
                mgr.request(
                    &resolver,
                    "tools/call",
                    enriched_params,
                    connect_ms,
                    budget.deadline_at_ms,
                    false,
                    cancel_rx,
                )
                .await
            }
        };
        drop(_active_guard);

        match call_result {
            Ok(v) => Ok(v),
            Err(BackendError::Timeout(_)) => {
                let st = self.backend_status();
                let summary = BackendStatusSummary {
                    generation: st.generation,
                    connected: st.connected,
                    pid: st.pid,
                    last_activity_at: st.last_activity_at,
                };
                Ok(create_broker_backend_timeout_result(
                    &self.name, &tool_name, &budget, &summary,
                ))
            }
            Err(e) => Err(e),
        }
    }

    pub async fn backend_forward_optional(
        &self,
        method: &str,
        params: Value,
        empty_result: Option<Value>,
    ) -> Result<Value, BackendError> {
        let resources_enabled = self.config.read().unwrap().resources;
        if !resources_enabled {
            if let Some(empty) = empty_result {
                self.logger.log(
                    "optional method skipped",
                    Some(json!({ "endpoint": self.name, "method": method })),
                );
                return Ok(empty);
            }
            return Err(BackendError::Rpc {
                code: -32601,
                message: format!("Endpoint {} does not expose resources", self.name),
                data: None,
            });
        }

        match &self.backend {
            EndpointBackend::Stdio(mgr) => {
                let now_ms = Utc::now().timestamp_millis();
                let timeout_ms = self.broker_config.request_timeout_ms;
                let resolver = self.make_spec_resolver();
                match mgr
                    .request(
                        &resolver,
                        method,
                        params,
                        timeout_ms,
                        now_ms + timeout_ms as i64,
                        false,
                        None,
                    )
                    .await
                {
                    Ok(v) => Ok(v),
                    Err(BackendError::Rpc { code: -32601, .. }) if empty_result.is_some() => {
                        self.logger.log(
                            "optional method unsupported",
                            Some(json!({ "endpoint": self.name, "method": method })),
                        );
                        Ok(empty_result.unwrap())
                    }
                    Err(e) => Err(e),
                }
            }
            _ => {
                if let Some(empty) = empty_result {
                    Ok(empty)
                } else {
                    Err(BackendError::Rpc {
                        code: -32601,
                        message: format!("Method not found: {}", method),
                        data: None,
                    })
                }
            }
        }
    }

    async fn probe_tools_direct(&self, timeout_ms: u64) -> Result<Value, BackendError> {
        match &self.backend {
            EndpointBackend::BuiltinSequential(engine) => {
                self.touch_builtin_activity();
                *self.builtin_last_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
                Ok(engine.tools_list())
            }
            EndpointBackend::BuiltinExa(engine) => {
                self.touch_builtin_activity();
                match engine.list_tools(timeout_ms).await {
                    Ok(res) => {
                        *self.builtin_last_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        Ok(res)
                    }
                    Err((code, msg)) => {
                        *self.builtin_last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg.clone());
                        Err(BackendError::Rpc {
                            code,
                            message: msg,
                            data: None,
                        })
                    }
                }
            }
            EndpointBackend::Stdio(mgr) => {
                let now_ms = Utc::now().timestamp_millis();
                let resolver = self.make_spec_resolver();
                mgr.request(
                    &resolver,
                    "tools/list",
                    json!({}),
                    timeout_ms,
                    now_ms + timeout_ms as i64,
                    true,
                    None,
                )
                .await
            }
        }
    }

    pub async fn probe_backend(&self) -> Result<Value, String> {
        // Gate deep probe through ep.gate so it can NEVER race reload_backend or spawn a second writer during exiting!
        {
            let mut g = self.gate.lock().unwrap_or_else(|e| e.into_inner());
            if g.reloading {
                return Err(format!("MCP backend {} is reloading; deep probe deferred", self.name));
            }
            if let EndpointBackend::Stdio(mgr) = &self.backend {
                if let Some((ex_pid, ex_gen)) = mgr.exiting_identity() {
                    return Err(format!(
                        "Previous {} process (pid={:?}, generation={}) is still exiting",
                        self.name, ex_pid, ex_gen
                    ));
                }
            }
            g.in_flight += 1;
        }
        struct ProbeInFlightGuard<'a>(&'a Mutex<ReloadGate>);
        impl Drop for ProbeInFlightGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut g) = self.0.lock() {
                    g.in_flight = g.in_flight.saturating_sub(1);
                }
            }
        }
        let _probe_guard = ProbeInFlightGuard(&self.gate);

        let cfg = self.config.read().unwrap().clone();
        let connected = self.backend_status().connected;
        let connected_timeout = crate::config::DEFAULT_BACKEND_STARTUP_TIMEOUT_MS;
        let startup_timeout = cfg.startup_probe_timeout_ms;
        let mut timeout_ms = if connected {
            connected_timeout
        } else {
            startup_timeout
        };

        match self.probe_tools_direct(timeout_ms).await {
            Ok(res) => {
                let count = res
                    .get("tools")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                Ok(json!({
                    "healthy": true,
                    "toolCount": count,
                    "recovered": false,
                    "probeTimeoutMs": timeout_ms,
                    "startupProbeTimeoutMs": startup_timeout,
                    "backend": self.backend_status(),
                }))
            }
            Err(err) => {
                let msg = err.to_string();
                let is_fatal_transport = matches!(&err, BackendError::Transport(m) if is_fatal_backend_transport_message(m));
                if !is_fatal_transport {
                    return Err(msg);
                }
                timeout_ms = startup_timeout;
                let res = self
                    .probe_tools_direct(timeout_ms)
                    .await
                    .map_err(|e| e.to_string())?;
                let count = res
                    .get("tools")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                Ok(json!({
                    "healthy": true,
                    "toolCount": count,
                    "recovered": true,
                    "probeTimeoutMs": timeout_ms,
                    "startupProbeTimeoutMs": startup_timeout,
                    "backend": self.backend_status(),
                }))
            }
        }
    }

    pub async fn reload_backend(
        &self,
        timeout_ms: u64,
        force: bool,
    ) -> Result<Value, ReloadRejection> {
        // 1. Atomically close intake gate for this endpoint only (other endpoints stay 100% live)
        {
            let mut g = self.gate.lock().unwrap();
            if g.reloading {
                return Err(ReloadRejection {
                    status: StatusCode::CONFLICT,
                    payload: json!({
                        "ok": false,
                        "code": "RELOAD_ALREADY_IN_PROGRESS",
                        "error": format!("MCP backend {} is already reloading", self.name),
                        "configCommitted": false,
                    }),
                });
            }
            g.reloading = true;
        }

        struct ReloadGateGuard<'a>(&'a Mutex<ReloadGate>);
        impl Drop for ReloadGateGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut g) = self.0.lock() {
                    g.reloading = false;
                }
            }
        }
        let _guard = ReloadGateGuard(&self.gate);

        let clamped = timeout_ms.clamp(200, 300_000);
        let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_millis(clamped);

        // 2. Drain tracked HTTP requests (POST/DELETE); GET SSE does NOT increment in_flight
        while tokio::time::Instant::now() < deadline {
            if self.gate.lock().unwrap().in_flight == 0 {
                break;
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
        }
        let remaining_in_flight = self.gate.lock().unwrap().in_flight;
        if remaining_in_flight > 0 {
            let cur = self.backend_status();
            return Err(ReloadRejection {
                status: StatusCode::CONFLICT,
                payload: json!({
                    "ok": false,
                    "code": "HTTP_IN_FLIGHT_DRAIN_TIMEOUT",
                    "error": format!(
                        "Timed out waiting for {} in-flight {} request(s)",
                        remaining_in_flight, self.name
                    ),
                    "endpoint": self.name,
                    "backend": cur,
                    "configCommitted": false,
                }),
            });
        }

        let before = self.backend_status();

        // 3. Stage refreshed config locally WITHOUT overwriting live self.config yet
        let mut staged_cfg = self.config.read().unwrap().clone();
        let config_refresh = self
            .broker_config
            .refresh_endpoint_from_private_env(&mut staged_cfg);

        // 4. Orderly graceful reload vs explicit abnormal force stop
        let mut exited_pid: Option<u32> = None;
        let mut exited_generation: Option<u64> = None;
        match &self.backend {
            EndpointBackend::Stdio(mgr) => {
                if force {
                    mgr.close("forced scoped reload").await;
                } else {
                    let rem_ms = deadline
                        .saturating_duration_since(tokio::time::Instant::now())
                        .as_millis() as u64;
                    let drain_spec = if self.name == "memory-store" {
                        Some(DrainControlSpec {
                            drain_method: "broker/canShutdown".to_string(),
                            resume_method: None,
                        })
                    } else {
                        None
                    };
                    match mgr
                        .graceful_close("scoped reload", rem_ms.max(200), drain_spec.as_ref())
                        .await
                    {
                        GracefulCloseOutcome::AlreadyIdle => {
                            // Backend was idle; safe to commit staged config below!
                        }
                        GracefulCloseOutcome::ExitedCleanly { pid, generation } => {
                            // Old process verified exited; safe to commit staged config below!
                            exited_pid = pid;
                            exited_generation = Some(generation);
                        }
                        GracefulCloseOutcome::BusyBeforeClose {
                            pid,
                            generation,
                            detail,
                            blocking_reasons,
                        } => {
                            return Err(ReloadRejection {
                                status: StatusCode::CONFLICT,
                                payload: json!({
                                    "ok": false,
                                    "code": "BACKEND_BUSY_BEFORE_CLOSE",
                                    "error": detail,
                                    "endpoint": self.name,
                                    "pid": pid,
                                    "generation": generation,
                                    "blockingReasons": blocking_reasons,
                                    "stdinClosed": false,
                                    "configCommitted": false,
                                    "backend": self.backend_status(),
                                }),
                            });
                        }
                        GracefulCloseOutcome::TimedOutStillExiting { pid, generation } => {
                            return Err(ReloadRejection {
                                status: StatusCode::CONFLICT,
                                payload: json!({
                                    "ok": false,
                                    "code": "BACKEND_EXIT_TIMEOUT_STILL_RUNNING",
                                    "error": format!(
                                        "Old {} process (pid={:?}, generation={}) did not exit within timeout after stdin EOF; preserved identity, refused force-kill and second writer",
                                        self.name, pid, generation
                                    ),
                                    "endpoint": self.name,
                                    "exitingPid": pid,
                                    "generation": generation,
                                    "stdinClosed": true,
                                    "forceKilled": false,
                                    "configCommitted": false,
                                    "backend": self.backend_status(),
                                }),
                            });
                        }
                        GracefulCloseOutcome::StillExiting { pid, generation } => {
                            return Err(ReloadRejection {
                                status: StatusCode::CONFLICT,
                                payload: json!({
                                    "ok": false,
                                    "code": "BACKEND_PREVIOUS_EXIT_STILL_RUNNING",
                                    "error": format!(
                                        "Previous {} process (pid={:?}, generation={}) is still exiting; refusing reload and second writer",
                                        self.name, pid, generation
                                    ),
                                    "endpoint": self.name,
                                    "exitingPid": pid,
                                    "generation": generation,
                                    "forceKilled": false,
                                    "configCommitted": false,
                                    "backend": self.backend_status(),
                                }),
                            });
                        }
                    }
                }
            }
            EndpointBackend::BuiltinExa(engine) => {
                // Merge pure boot shell_env + fresh disk broker-private.env.json so deleted keys never resurrect!
                let mut merged: HashMap<String, String> = self.broker_config.shell_env.clone();
                for (k, v) in read_private_env_file(&self.broker_config.private_env_path) {
                    if !v.is_empty() {
                        merged.insert(k, v);
                    }
                }
                engine.reload_from_env(&merged);
                self.builtin_generation.fetch_add(1, Ordering::Relaxed);
            }
            EndpointBackend::BuiltinSequential(engine) => {
                engine.reset();
                self.builtin_generation.fetch_add(1, Ordering::Relaxed);
            }
        }

        // 5. Commit staged config ONLY AFTER old backend has cleanly exited & invalidate stale tools/list cache
        *self.config.write().unwrap() = staged_cfg;
        *self.cached_tools_list.lock().unwrap_or_else(|e| e.into_inner()) = None;

        let count = self.reload_count.fetch_add(1, Ordering::Relaxed) + 1;
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        *self.last_reload_at.lock().unwrap() = Some(now_iso.clone());
        self.logger.log(
            "backend reloaded",
            Some(json!({ "endpoint": self.name, "reloadCount": count, "before": before })),
        );

        Ok(json!({
            "endpoint": self.name,
            "before": before,
            "after": self.backend_status(),
            "exitedPid": exited_pid,
            "exitedGeneration": exited_generation,
            "configRefresh": config_refresh,
            "configCommitted": true,
            "reloadCount": count,
            "reloadedAt": now_iso,
        }))
    }

    pub fn cleanup_idle_sessions(&self, now_ms: i64) {
        let idle_ms = self.broker_config.session_idle_ms as i64;
        let max_sessions = self.broker_config.max_sessions_per_endpoint;
        let mut sessions = self.sessions.lock().unwrap();
        let stale: Vec<String> = sessions
            .iter()
            .filter(|(_, s)| now_ms - s.last_seen_ms > idle_ms)
            .map(|(k, _)| k.clone())
            .collect();
        for sid in stale {
            if let Some(entry) = sessions.remove(&sid) {
                let _ = entry.close_tx.send(true);
            }
            self.logger.log(
                "frontend idle session removed",
                Some(json!({ "endpoint": self.name, "sessionId": sid })),
            );
        }
        // Cap runaway sessions (prevents 1353+ leaked napcat sessions)
        if sessions.len() > max_sessions {
            let mut entries: Vec<(String, i64)> = sessions
                .iter()
                .map(|(k, v)| (k.clone(), v.last_seen_ms))
                .collect();
            entries.sort_by_key(|(_, ts)| *ts);
            let to_drop = sessions.len() - max_sessions;
            for (sid, _) in entries.into_iter().take(to_drop) {
                if let Some(entry) = sessions.remove(&sid) {
                    let _ = entry.close_tx.send(true);
                }
            }
        }
    }

    pub async fn maybe_idle_shutdown_backend(&self, now_ms: i64) {
        let idle_ms = match self.config.read().unwrap().idle_shutdown_ms {
            Some(ms) => ms as i64,
            None => return,
        };
        if self.active_tool_calls.load(Ordering::Relaxed) > 0 {
            return;
        }
        {
            let g = self.gate.lock().unwrap_or_else(|e| e.into_inner());
            if g.reloading || g.in_flight > 0 {
                return;
            }
        }
        if let EndpointBackend::Stdio(mgr) = &self.backend {
            if let Some(last_ms) = mgr.last_activity_ms() {
                if now_ms - last_ms > idle_ms {
                    self.logger.log(
                        "idle stdio backend recycled",
                        Some(json!({ "endpoint": self.name, "idleMs": now_ms - last_ms })),
                    );
                    mgr.close("idle backend recycle").await;
                }
            }
        }
    }

    pub async fn close(&self) {
        let drained: Vec<SessionEntry> = {
            let mut guard = self.sessions.lock().unwrap();
            guard.drain().map(|(_, v)| v).collect()
        };
        for entry in drained {
            let _ = entry.close_tx.send(true);
        }
        if let EndpointBackend::Stdio(mgr) = &self.backend {
            mgr.close("broker shutdown").await;
        }
    }
}

pub fn json_response(status: StatusCode, payload: &Value, extra_session: Option<&str>) -> Response<BoxBody> {
    let body_str = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, body_str.len());
    if let Some(sid) = extra_session {
        builder = builder.header("mcp-session-id", sid);
    }
    builder
        .body(Full::new(Bytes::from(body_str)).boxed())
        .unwrap()
}

pub fn write_broker_state(
    config: &BrokerConfig,
    endpoints: &HashMap<String, Arc<EndpointRuntime>>,
    logger: &BrokerLogger,
) {
    let mut ep_map = serde_json::Map::new();
    for ep_cfg in &config.endpoints {
        if let Some(rt) = endpoints.get(&ep_cfg.name) {
            ep_map.insert(ep_cfg.name.clone(), rt.status_json());
        }
    }
    let state = json!({
        "pid": std::process::id(),
        "host": config.host,
        "port": config.port,
        "engine": "rust",
        "updatedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "endpoints": Value::Object(ep_map),
    });
    let text = format!("{}\n", serde_json::to_string_pretty(&state).unwrap_or_default());
    if let Err(err) = atomic_write_string_fast(&config.state_path, &text) {
        logger.log(
            "broker state write failed",
            Some(json!({ "error": err.to_string() })),
        );
    }
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: String, data: Option<Value>) -> Value {
    let mut err = json!({ "code": code, "message": message });
    if let Some(d) = data {
        err["data"] = d;
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": err,
    })
}

fn is_initialize_request(body: &Value) -> bool {
    if let Some(arr) = body.as_array() {
        arr.iter()
            .any(|item| item.get("method").and_then(Value::as_str) == Some("initialize"))
    } else {
        body.get("method").and_then(Value::as_str) == Some("initialize")
    }
}

pub async fn handle_mcp_request(
    ep: Arc<EndpointRuntime>,
    req: Request<hyper::body::Incoming>,
) -> Response<BoxBody> {
    let method = req.method().clone();
    if method != Method::POST && method != Method::GET && method != Method::DELETE {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            &json!({ "error": "Method not allowed" }),
            None,
        );
    }

    let tracks_work = should_track_backend_work(method.as_str());

    // Single-lock atomic reload gate: eliminates TOCTOU race between reloading check and in_flight++
    {
        let mut g = ep.gate.lock().unwrap();
        if g.reloading {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({ "error": format!("MCP backend {} is reloading; retry this request.", ep.name) }),
                None,
            );
        }
        if tracks_work {
            if let EndpointBackend::Stdio(mgr) = &ep.backend {
                if let Some((ex_pid, ex_gen)) = mgr.exiting_identity() {
                    return json_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        &json!({
                            "error": format!(
                                "Previous {} process (pid={:?}, generation={}) is still exiting; retry once it exits.",
                                ep.name, ex_pid, ex_gen
                            ),
                            "code": "BACKEND_EXITING",
                            "exitingPid": ex_pid,
                            "generation": ex_gen,
                        }),
                        None,
                    );
                }
            }
            g.in_flight += 1;
        }
    }

    struct InFlightGuard {
        ep: Arc<EndpointRuntime>,
        active: bool,
    }
    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            if self.active {
                if let Ok(mut g) = self.ep.gate.lock() {
                    g.in_flight = g.in_flight.saturating_sub(1);
                }
            }
        }
    }
    let _guard = InFlightGuard {
        ep: ep.clone(),
        active: tracks_work,
    };

    let session_id = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    // Handle DELETE session
    if method == Method::DELETE {
        if let Some(sid) = session_id {
            let removed = ep.sessions.lock().unwrap().remove(&sid);
            if let Some(entry) = removed {
                let _ = entry.close_tx.send(true);
                ep.logger.log(
                    "frontend session deleted",
                    Some(json!({ "endpoint": ep.name, "sessionId": sid })),
                );
                return json_response(StatusCode::OK, &json!({ "ok": true }), None);
            }
            return json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
                None,
            );
        }
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
            None,
        );
    }

    // Handle GET SSE long-lived subscription stream (non-blocking for scoped reload!)
    if method == Method::GET {
        if let Some(sid) = session_id {
            let close_rx_opt = {
                let mut sessions = ep.sessions.lock().unwrap();
                if let Some(entry) = sessions.get_mut(&sid) {
                    let now = Utc::now();
                    entry.last_seen_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                    entry.last_seen_ms = now.timestamp_millis();
                    Some(entry.close_tx.subscribe())
                } else {
                    None
                }
            };
            let Some(close_rx) = close_rx_opt else {
                return json_response(
                    StatusCode::NOT_FOUND,
                    &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
                    None,
                );
            };
            let sse_stream = stream::unfold((close_rx, true), |(mut rx, first)| async move {
                if *rx.borrow() {
                    return None;
                }
                if first {
                    return Some((Ok::<_, Infallible>(Frame::data(Bytes::from_static(b": connected\n\n"))), (rx, false)));
                }
                tokio::select! {
                    _ = tokio::time::sleep(tokio::time::Duration::from_secs(30)) => {
                        if *rx.borrow() {
                            None
                        } else {
                            Some((Ok::<_, Infallible>(Frame::data(Bytes::from_static(b": keepalive\n\n"))), (rx, false)))
                        }
                    }
                    changed = rx.changed() => {
                        match changed {
                            Ok(()) if *rx.borrow() => None,
                            Err(_) => None,
                            Ok(()) => Some((Ok::<_, Infallible>(Frame::data(Bytes::from_static(b": keepalive\n\n"))), (rx, false))),
                        }
                    }
                }
            });
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::CONNECTION, "keep-alive")
                .header("mcp-session-id", sid)
                .body(StreamBody::new(sse_stream).boxed())
                .unwrap();
        }
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
            None,
        );
    }

    // POST JSON-RPC body
    let body_bytes = match req.into_body().collect().await {
        Ok(c) => c.to_bytes(),
        Err(e) => {
            ep.logger.log(
                "request body read failed",
                Some(json!({ "endpoint": ep.name, "error": e.to_string() })),
            );
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Failed to read request body" }),
                None,
            );
        }
    };

    if body_bytes.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "Empty JSON request body" }),
            None,
        );
    }

    let parsed: Value = match serde_json::from_slice(&body_bytes) {
        Ok(v) => v,
        Err(e) => {
            ep.logger.log(
                "request json parse failed",
                Some(json!({ "endpoint": ep.name, "error": e.to_string() })),
            );
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Invalid JSON request body" }),
                None,
            );
        }
    };

    let active_sid: String = if let Some(sid) = session_id {
        let found = {
            let mut sessions = ep.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = sessions.get_mut(&sid) {
                let now = Utc::now();
                entry.last_seen_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                entry.last_seen_ms = now.timestamp_millis();
                true
            } else {
                false
            }
        };
        if found {
            sid
        } else if is_initialize_request(&parsed) {
            // Exact JS parity: allow re-initialize carrying an expired/evicted mcp-session-id!
            let new_sid = Uuid::new_v4().to_string();
            let now = Utc::now();
            let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let (close_tx, _) = watch::channel(false);
            {
                let mut sessions = ep.sessions.lock().unwrap_or_else(|e| e.into_inner());
                sessions.insert(
                    new_sid.clone(),
                    SessionEntry {
                        created_at: now_iso.clone(),
                        last_seen_at: now_iso,
                        last_seen_ms: now.timestamp_millis(),
                        close_tx,
                    },
                );
            }
            ep.logger.log(
                "frontend session recreated on stale session initialize",
                Some(json!({ "endpoint": ep.name, "sessionId": new_sid })),
            );
            new_sid
        } else {
            return json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
                None,
            );
        }
    } else if is_initialize_request(&parsed) {
        let new_sid = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let (close_tx, _) = watch::channel(false);
        {
            let mut sessions = ep.sessions.lock().unwrap();
            sessions.insert(
                new_sid.clone(),
                SessionEntry {
                    created_at: now_iso.clone(),
                    last_seen_at: now_iso,
                    last_seen_ms: now.timestamp_millis(),
                    close_tx,
                },
            );
        }
        ep.logger.log(
            "frontend session created",
            Some(json!({ "endpoint": ep.name, "sessionId": new_sid })),
        );
        new_sid
    } else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "Missing or invalid MCP session. Send initialize first." }),
            None,
        );
    };

    // Support both single JSON-RPC object and JSON-RPC batch array
    if let Some(batch) = parsed.as_array() {
        let mut responses = Vec::new();
        for item in batch {
            if let Some(resp) = dispatch_jsonrpc_message(&ep, item).await {
                responses.push(resp);
            }
        }
        if responses.is_empty() {
            // Preserve JS shim: 202 empty body => {"ok":true} application/json
            return json_response(StatusCode::ACCEPTED, &json!({ "ok": true }), Some(&active_sid));
        }
        return json_response(StatusCode::OK, &Value::Array(responses), Some(&active_sid));
    }

    match dispatch_jsonrpc_message(&ep, &parsed).await {
        Some(resp) => json_response(StatusCode::OK, &resp, Some(&active_sid)),
        None => json_response(StatusCode::ACCEPTED, &json!({ "ok": true }), Some(&active_sid)),
    }
}

async fn dispatch_jsonrpc_message(ep: &Arc<EndpointRuntime>, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = match msg.get("method").and_then(Value::as_str) {
        Some(m) => m,
        None => {
            // Client JSON-RPC response or malformed without method -> notification-like 202
            return None;
        }
    };
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no id) require no JSON-RPC response object
    if id.is_none() {
        return None;
    }
    let req_id = id.unwrap();

    match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2024-11-05");
            Some(jsonrpc_ok(
                req_id,
                json!({
                    "protocolVersion": client_ver,
                    "capabilities": {
                        "tools": { "listChanged": true },
                        "resources": { "listChanged": true, "subscribe": false }
                    },
                    "serverInfo": {
                        "name": format!("codex-http-broker-{}", ep.name),
                        "version": "1.0.0"
                    }
                }),
            ))
        }
        "ping" => Some(jsonrpc_ok(req_id, json!({}))),
        "tools/list" => match ep.backend_list_tools(params, None, None).await {
            Ok(res) => Some(jsonrpc_ok(req_id, res)),
            Err(err) => Some(map_backend_error(req_id, err)),
        },
        "tools/call" => {
            // Propagate frontend HTTP drop/cancellation into stdio backend notifications/cancelled
            let (cancel_tx, cancel_rx) = oneshot::channel();
            struct CancelOnDrop(Option<oneshot::Sender<()>>);
            impl Drop for CancelOnDrop {
                fn drop(&mut self) {
                    if let Some(tx) = self.0.take() {
                        let _ = tx.send(());
                    }
                }
            }
            let mut cancel_guard = CancelOnDrop(Some(cancel_tx));
            let res = ep.backend_call_tool(params, Some(cancel_rx)).await;
            cancel_guard.0.take(); // Completed normally; disarm cancel notification
            match res {
                Ok(v) => Some(jsonrpc_ok(req_id, v)),
                Err(err) => Some(map_backend_error(req_id, err)),
            }
        }
        "resources/list" => match ep
            .backend_forward_optional("resources/list", params, Some(json!({ "resources": [] })))
            .await
        {
            Ok(res) => Some(jsonrpc_ok(req_id, res)),
            Err(err) => Some(map_backend_error(req_id, err)),
        },
        "resources/templates/list" => match ep
            .backend_forward_optional(
                "resources/templates/list",
                params,
                Some(json!({ "resourceTemplates": [] })),
            )
            .await
        {
            Ok(res) => Some(jsonrpc_ok(req_id, res)),
            Err(err) => Some(map_backend_error(req_id, err)),
        },
        "resources/read" => match ep
            .backend_forward_optional("resources/read", params, None)
            .await
        {
            Ok(res) => Some(jsonrpc_ok(req_id, res)),
            Err(err) => Some(map_backend_error(req_id, err)),
        },
        _ => Some(jsonrpc_err(
            req_id,
            -32601,
            format!("Method not found: {}", method),
            None,
        )),
    }
}

fn map_backend_error(id: Value, err: BackendError) -> Value {
    match err {
        BackendError::Rpc {
            code,
            message,
            data,
        } => jsonrpc_err(id, code, message, data),
        BackendError::Timeout(msg) => jsonrpc_err(id, REQUEST_TIMEOUT_ERROR_CODE, msg, None),
        BackendError::Transport(msg) => jsonrpc_err(id, -32000, msg, None),
        BackendError::Launch(msg) => jsonrpc_err(id, -32000, msg, None),
    }
}
