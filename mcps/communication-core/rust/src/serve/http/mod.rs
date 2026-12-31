//! Phase 2 M5: Consolidated Hyper 1.12 stateless MCP Streamable HTTP server (`src/mcp-server.mjs` parity).
//! Implements constant-time SHA-256 Bearer auth, Host/Origin defense, 16+4 active request limits,
//! exact `(principal_id, request_id)` cancellation tracking, and 14-tool dispatch from `FACADE_CONTRACT_JSON`.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::future::BoxFuture;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::facade::FACADE_CONTRACT_JSON;

pub const REQUEST_TIMEOUT_MS: u64 = 50_000;
pub const MAX_ACTIVE_REQUESTS: usize = 16;
pub const MAX_CONTROL_REQUESTS: usize = 4;
pub const MAX_TRACKED_REQUEST_IDS: usize = 1024;
pub const DEFAULT_MAX_BODY_BYTES: usize = 1_048_576;

#[derive(Debug, Clone)]
pub struct PrincipalCredential {
    pub principal_id: String,
    pub token_sha256: [u8; 32],
}

impl PrincipalCredential {
    pub fn from_plain(principal_id: impl Into<String>, token: &str) -> Result<Self, &'static str> {
        let id = principal_id.into();
        if id.trim().is_empty() || id.len() > 128 {
            return Err("invalid principal_id");
        }
        if token.is_empty()
            || token.len() > 4096
            || !token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '+' | '/' | '-' | '='))
        {
            return Err("invalid bearer token format");
        }
        Ok(Self {
            principal_id: id,
            token_sha256: sha256_bytes(token.as_bytes()),
        })
    }
}

#[derive(Debug, Clone)]
pub struct ToolCallContext {
    pub principal_id: String,
    pub shared_facade: bool,
    pub cancel: CancellationToken,
}

#[derive(Debug, Clone)]
pub struct ToolCallOutput {
    pub is_error: bool,
    pub structured_content: Value,
    pub text: String,
}

/// Trait implemented by the consolidated Rust Core engine to serve all 14 MCP tools.
pub trait CoreToolHandler: Send + Sync + 'static {
    fn call_tool(
        &self,
        ctx: ToolCallContext,
        tool_name: String,
        arguments: Value,
    ) -> BoxFuture<'static, ToolCallOutput>;
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    let digest = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

struct TrackedBinding {
    tokens: HashMap<u64, CancellationToken>,
    ambiguous: bool,
    expires_at: Option<Instant>,
}

struct ServerState {
    credentials: Vec<PrincipalCredential>,
    authorities: HashSet<String>,
    max_body_bytes: usize,
    instructions: String,
    tools_list: Vec<Value>,
    handler: Arc<dyn CoreToolHandler>,
    closing: AtomicBool,
    total_requests: AtomicUsize,
    active_requests: AtomicUsize,
    next_entry_id: AtomicUsize,
    bindings: Mutex<HashMap<String, TrackedBinding>>,
}

impl ServerState {
    fn authenticate(&self, auth_header: Option<&str>) -> Option<String> {
        let raw = auth_header?;
        let token = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))?;
        if token.is_empty()
            || !token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '+' | '/' | '-' | '='))
        {
            return None;
        }
        let supplied = sha256_bytes(token.as_bytes());
        let mut matched = None;
        for cred in &self.credentials {
            if constant_time_eq_32(&supplied, &cred.token_sha256) {
                matched = Some(cred.principal_id.clone());
            }
        }
        matched
    }

    fn request_key(principal_id: &str, id_val: &Value) -> Option<String> {
        match id_val {
            Value::String(s) if s.len() <= 512 => {
                Some(serde_json::json!([principal_id, "string", s]).to_string())
            }
            Value::Number(n) if n.as_i64().is_some() => {
                Some(serde_json::json!([principal_id, "number", n]).to_string())
            }
            _ => None,
        }
    }

    fn bind_request(&self, key: &str, entry_id: u64, cancel: CancellationToken) -> Result<(), StatusCode> {
        let mut guard = self.bindings.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        guard.retain(|_, b| !b.tokens.is_empty() || b.expires_at.is_some_and(|exp| exp > now));

        if let Some(existing) = guard.get_mut(key) {
            existing.ambiguous = true;
            existing.expires_at = None;
            existing.tokens.insert(entry_id, cancel);
            return Ok(());
        }
        if guard.len() >= MAX_TRACKED_REQUEST_IDS {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let mut tokens = HashMap::new();
        tokens.insert(entry_id, cancel);
        guard.insert(
            key.to_string(),
            TrackedBinding {
                tokens,
                ambiguous: false,
                expires_at: None,
            },
        );
        Ok(())
    }

    fn unbind_request(&self, key: &str, entry_id: u64) {
        let mut guard = self.bindings.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(binding) = guard.get_mut(key) {
            binding.tokens.remove(&entry_id);
            if binding.tokens.is_empty() {
                binding.expires_at = Some(Instant::now() + Duration::from_millis(REQUEST_TIMEOUT_MS));
            }
        }
    }

    fn cancel_by_key(&self, key: &str) {
        let guard = self.bindings.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(binding) = guard.get(key) {
            if !binding.ambiguous && binding.tokens.len() == 1 {
                if let Some(tok) = binding.tokens.values().next() {
                    tok.cancel();
                }
            }
        }
    }
}

fn json_response(status: StatusCode, body: Value, extra_headers: &[(&str, &str)]) -> Response<Full<Bytes>> {
    let serialized = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff");
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    builder
        .body(Full::new(Bytes::from(serialized)))
        .unwrap()
}

fn http_failure(status: StatusCode, code: &str, message: &str, extra: &[(&str, &str)]) -> Response<Full<Bytes>> {
    json_response(
        status,
        json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32000, "message": message, "data": { "code": code } }
        }),
        extra,
    )
}

async fn handle_http_request(
    req: Request<Incoming>,
    state: Arc<ServerState>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    if state.closing.load(Ordering::Acquire) {
        return Ok(http_failure(StatusCode::SERVICE_UNAVAILABLE, "server_closed", "服务正在关闭", &[]));
    }

    // 1) Strict Host header verification
    let host_headers: Vec<&str> = req
        .headers()
        .get_all(header::HOST)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    if host_headers.len() != 1 || !state.authorities.contains(&host_headers[0].to_ascii_lowercase()) {
        return Ok(http_failure(StatusCode::FORBIDDEN, "invalid_host", "Host不在本机服务范围内", &[]));
    }

    // 2) Strict Origin header verification (when present)
    let origin_headers: Vec<&str> = req
        .headers()
        .get_all(header::ORIGIN)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    if origin_headers.len() > 1 {
        return Ok(http_failure(StatusCode::FORBIDDEN, "invalid_origin", "Origin不在本机服务范围内", &[]));
    }
    if let Some(&origin) = origin_headers.first() {
        let ok = state
            .authorities
            .iter()
            .any(|auth| origin.eq_ignore_ascii_case(&format!("http://{auth}")));
        if !ok {
            return Ok(http_failure(StatusCode::FORBIDDEN, "invalid_origin", "Origin不在本机服务范围内", &[]));
        }
    }

    // 3) Constant-time Bearer token auth
    let auth_headers: Vec<&str> = req
        .headers()
        .get_all(header::AUTHORIZATION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    let principal_id = if auth_headers.len() == 1 {
        state.authenticate(Some(auth_headers[0]))
    } else {
        None
    };
    let Some(principal_id) = principal_id else {
        return Ok(http_failure(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "需要当前连接的有效Bearer令牌",
            &[("www-authenticate", "Bearer")],
        ));
    };

    // 4) Route & Method checks
    if req.uri().path() != "/mcp" {
        return Ok(http_failure(StatusCode::NOT_FOUND, "not_found", "没有对应的服务入口", &[]));
    }
    if req.method() != Method::POST {
        return Ok(http_failure(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "独立服务只接收MCP POST请求",
            &[("allow", "POST")],
        ));
    }

    let is_json_ct = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("application/json"));
    if !is_json_ct {
        return Ok(http_failure(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_content_type",
            "请求需要application/json格式",
            &[],
        ));
    }

    let shared_facade = req.headers().contains_key("x-communication-core-shared-facade");

    // 5) Concurrency guard (total)
    let prev_total = state.total_requests.fetch_add(1, Ordering::AcqRel);
    if prev_total >= MAX_ACTIVE_REQUESTS + MAX_CONTROL_REQUESTS {
        state.total_requests.fetch_sub(1, Ordering::AcqRel);
        return Ok(http_failure(StatusCode::SERVICE_UNAVAILABLE, "busy", "服务请求已满，请稍后重试", &[]));
    }
    struct TotalGuard(Arc<ServerState>);
    impl Drop for TotalGuard {
        fn drop(&mut self) {
            self.0.total_requests.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let _total_guard = TotalGuard(Arc::clone(&state));

    // 6) Bounded body read
    let mut body = req.into_body();
    let mut raw = Vec::new();
    while let Some(frame_res) = body.frame().await {
        let frame = match frame_res {
            Ok(f) => f,
            Err(_) => {
                return Ok(http_failure(StatusCode::BAD_REQUEST, "invalid_json", "请求读取失败", &[]));
            }
        };
        if let Some(chunk) = frame.data_ref() {
            if raw.len().saturating_add(chunk.len()) > state.max_body_bytes {
                return Ok(http_failure(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", "请求载荷超出大小限制", &[]));
            }
            raw.extend_from_slice(chunk);
        }
    }

    let msg: Value = match serde_json::from_slice::<Value>(&raw) {
        Ok(v) if v.is_object() => v,
        _ => {
            return Ok(http_failure(StatusCode::BAD_REQUEST, "invalid_json", "请求JSON或编码无效", &[]));
        }
    };

    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let id_val = msg.get("id").cloned();

    // 7) Control notification: notifications/cancelled
    if msg.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
        && method == "notifications/cancelled"
        && id_val.is_none()
    {
        if let Some(req_id) = msg.pointer("/params/requestId") {
            if let Some(key) = ServerState::request_key(&principal_id, req_id) {
                state.cancel_by_key(&key);
            }
        }
        return Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff")
            .body(Full::new(Bytes::new()))
            .unwrap());
    }

    if method == "notifications/initialized" && id_val.is_none() {
        return Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff")
            .body(Full::new(Bytes::new()))
            .unwrap());
    }

    // 8) Active non-control concurrency limit
    let prev_active = state.active_requests.fetch_add(1, Ordering::AcqRel);
    if prev_active >= MAX_ACTIVE_REQUESTS {
        state.active_requests.fetch_sub(1, Ordering::AcqRel);
        return Ok(http_failure(StatusCode::SERVICE_UNAVAILABLE, "busy", "服务请求已满，请稍后重试", &[]));
    }
    struct ActiveGuard(Arc<ServerState>);
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            self.0.active_requests.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let _active_guard = ActiveGuard(Arc::clone(&state));

    let resp_id = id_val.clone().unwrap_or(Value::Null);

    match method {
        "initialize" => {
            let proto = msg
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-03-26");
            Ok(json_response(
                StatusCode::OK,
                json!({
                    "jsonrpc": "2.0",
                    "id": resp_id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "communication-core-rust", "version": "0.2.0" },
                        "instructions": state.instructions,
                    }
                }),
                &[],
            ))
        }
        "tools/list" => Ok(json_response(
            StatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "id": resp_id,
                "result": { "tools": state.tools_list }
            }),
            &[],
        )),
        "tools/call" => {
            let Some(tool_name) = msg.pointer("/params/name").and_then(Value::as_str) else {
                return Ok(json_response(
                    StatusCode::OK,
                    json!({
                        "jsonrpc": "2.0",
                        "id": resp_id,
                        "error": { "code": -32602, "message": "Missing tool name" }
                    }),
                    &[],
                ));
            };
            let args = msg
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let cancel = CancellationToken::new();
            let entry_id = state.next_entry_id.fetch_add(1, Ordering::Relaxed) as u64;
            let bound_key = if let Some(ref req_id) = id_val {
                let Some(key) = ServerState::request_key(&principal_id, req_id) else {
                    return Ok(http_failure(
                        StatusCode::BAD_REQUEST,
                        "invalid_request_id",
                        "请求ID无效",
                        &[],
                    ));
                };
                if let Err(code) = state.bind_request(&key, entry_id, cancel.clone()) {
                    return Ok(http_failure(code, "busy", "取消关联容量已满", &[]));
                }
                Some(key)
            } else {
                None
            };

            let ctx = ToolCallContext {
                principal_id: principal_id.clone(),
                shared_facade,
                cancel: cancel.clone(),
            };
            let fut = state.handler.call_tool(ctx, tool_name.to_string(), args);
            let res = timeout(Duration::from_millis(REQUEST_TIMEOUT_MS), fut).await;

            if let Some(ref key) = bound_key {
                state.unbind_request(key, entry_id);
            }

            match res {
                Ok(output) => {
                    let mut result_obj = serde_json::Map::new();
                    if output.is_error {
                        result_obj.insert("isError".to_string(), Value::Bool(true));
                    }
                    result_obj.insert("structuredContent".to_string(), output.structured_content);
                    result_obj.insert(
                        "content".to_string(),
                        json!([{ "type": "text", "text": output.text }]),
                    );
                    Ok(json_response(
                        StatusCode::OK,
                        json!({
                            "jsonrpc": "2.0",
                            "id": resp_id,
                            "result": Value::Object(result_obj)
                        }),
                        &[],
                    ))
                }
                Err(_) => {
                    cancel.cancel();
                    Ok(http_failure(
                        StatusCode::GATEWAY_TIMEOUT,
                        "request_timeout",
                        "请求超出等待期限",
                        &[],
                    ))
                }
            }
        }
        _ => Ok(json_response(
            StatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "id": resp_id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }),
            &[],
        )),
    }
}

#[derive(Debug, Clone)]
pub struct CoreHttpServerConfig {
    pub host: String,
    pub port: u16,
    pub max_body_bytes: usize,
    pub include_contacts: bool,
    pub include_multi_recipient: bool,
    pub include_boards: bool,
    pub include_events: bool,
}

impl Default for CoreHttpServerConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 0,
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            include_contacts: true,
            include_multi_recipient: true,
            include_boards: true,
            include_events: true,
        }
    }
}

pub type CoreHttpServer = RunningMcpHttpServer;

pub struct RunningMcpHttpServer {
    pub url: String,
    pub addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    accept_handle: Option<tokio::task::JoinHandle<()>>,
    state: Arc<ServerState>,
}

fn build_tools_list(contract: &Value, config: &CoreHttpServerConfig) -> Vec<Value> {
    contract
        .get("tools")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name").and_then(Value::as_str)?;
                    let feature = item.get("feature").and_then(Value::as_str);
                    let enabled = match feature {
                        Some("contacts") => config.include_contacts,
                        Some("board") => config.include_boards,
                        Some("events") => config.include_events,
                        None => true,
                        Some(_) => false,
                    };
                    if !enabled {
                        return None;
                    }
                    if name == "communication_send_message" && config.include_multi_recipient {
                        item.get("multi_recipient_definition")
                            .or_else(|| item.get("definition"))
                            .cloned()
                    } else {
                        item.get("definition").cloned()
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

impl RunningMcpHttpServer {
    pub async fn bind(
        port: u16,
        credentials: Vec<PrincipalCredential>,
        handler: Arc<dyn CoreToolHandler>,
    ) -> Result<Self, String> {
        let config = CoreHttpServerConfig {
            port,
            ..CoreHttpServerConfig::default()
        };
        Self::bind_with_config(config, credentials, handler).await
    }

    pub async fn bind_with_config(
        config: CoreHttpServerConfig,
        credentials: Vec<PrincipalCredential>,
        handler: Arc<dyn CoreToolHandler>,
    ) -> Result<Self, String> {
        if credentials.is_empty() || credentials.len() > 256 {
            return Err("credentials must contain 1..=256 principals".to_string());
        }
        let bind_host = config
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']');
        if !matches!(bind_host, "127.0.0.1" | "localhost" | "::1") {
            return Err(format!("server host must be loopback, got {}", config.host));
        }
        if config.max_body_bytes == 0 || config.max_body_bytes > DEFAULT_MAX_BODY_BYTES {
            return Err("max_body_bytes out of valid range".to_string());
        }

        let contract: Value = serde_json::from_str(FACADE_CONTRACT_JSON)
            .map_err(|e| format!("invalid embedded facade contract: {e}"))?;
        let instructions = contract
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let tools_list = build_tools_list(&contract, &config);

        let listener = TcpListener::bind((bind_host, config.port))
            .await
            .map_err(|e| format!("bind failed on {bind_host}:{}: {e}", config.port))?;
        let addr = listener.local_addr().map_err(|e| e.to_string())?;
        let mut authorities = HashSet::new();
        authorities.insert(format!("127.0.0.1:{}", addr.port()));
        authorities.insert(format!("localhost:{}", addr.port()));
        authorities.insert(format!("[::1]:{}", addr.port()));
        if addr.port() == 80 {
            authorities.insert("127.0.0.1".to_string());
            authorities.insert("localhost".to_string());
            authorities.insert("[::1]".to_string());
        }

        let state = Arc::new(ServerState {
            credentials,
            authorities,
            max_body_bytes: config.max_body_bytes,
            instructions,
            tools_list,
            handler,
            closing: AtomicBool::new(false),
            total_requests: AtomicUsize::new(0),
            active_requests: AtomicUsize::new(0),
            next_entry_id: AtomicUsize::new(1),
            bindings: Mutex::new(HashMap::new()),
        });

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let accept_state = Arc::clone(&state);
        let accept_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else { break; };
                        let io = TokioIo::new(stream);
                        let conn_state = Arc::clone(&accept_state);
                        tokio::spawn(async move {
                            let svc = service_fn(move |req| {
                                handle_http_request(req, Arc::clone(&conn_state))
                            });
                            let _ = http1::Builder::new()
                                .timer(TokioTimer::new())
                                .keep_alive(false)
                                .header_read_timeout(Duration::from_secs(10))
                                .serve_connection(io, svc)
                                .await;
                        });
                    }
                }
            }
        });

        let url_host = if bind_host == "::1" {
            "[::1]"
        } else {
            bind_host
        };
        Ok(Self {
            url: format!("http://{url_host}:{}/mcp", addr.port()),
            addr,
            shutdown_tx: Some(shutdown_tx),
            accept_handle: Some(accept_handle),
            state,
        })
    }

    pub fn close(mut self) {
        self.state.closing.store(true, Ordering::Release);
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.accept_handle.take() {
            handle.abort();
        }
    }

    pub async fn close_and_wait(mut self) {
        self.state.closing.store(true, Ordering::Release);
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(mut handle) = self.accept_handle.take() {
            if timeout(Duration::from_millis(500), &mut handle).await.is_err() {
                handle.abort();
            }
        }
    }
}

impl Drop for RunningMcpHttpServer {
    fn drop(&mut self) {
        self.state.closing.store(true, Ordering::Release);
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.accept_handle.take() {
            handle.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper_util::client::legacy::Client;
    use hyper_util::rt::TokioExecutor;

    struct EchoHandler;
    impl CoreToolHandler for EchoHandler {
        fn call_tool(
            &self,
            ctx: ToolCallContext,
            tool_name: String,
            arguments: Value,
        ) -> BoxFuture<'static, ToolCallOutput> {
            Box::pin(async move {
                ToolCallOutput {
                    is_error: false,
                    structured_content: json!({
                        "ok": true,
                        "principal": ctx.principal_id,
                        "shared_facade": ctx.shared_facade,
                        "tool": tool_name,
                        "args": arguments
                    }),
                    text: "echo ok".to_string(),
                }
            })
        }
    }

    #[tokio::test]
    async fn enforces_auth_host_origin_and_serves_15_tools_and_calls() {
        let cred = PrincipalCredential::from_plain("authorized-antigravity-host", "token_test_123456").unwrap();
        let server = RunningMcpHttpServer::bind(0, vec![cred], Arc::new(EchoHandler))
            .await
            .unwrap();

        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .build_http();

        // 1) Unauthorized rejected with 401
        let unauth_req = Request::builder()
            .method(Method::POST)
            .uri(&server.url)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)))
            .unwrap();
        let r_unauth = client.request(unauth_req).await.unwrap();
        assert_eq!(r_unauth.status(), StatusCode::UNAUTHORIZED);

        // 2) Authorized tools/list returns all 15 tools
        let list_req = Request::builder()
            .method(Method::POST)
            .uri(&server.url)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer token_test_123456")
            .body(Full::new(Bytes::from(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)))
            .unwrap();
        let r_list = client.request(list_req).await.unwrap();
        assert_eq!(r_list.status(), StatusCode::OK);
        let list_bytes = r_list.into_body().collect().await.unwrap().to_bytes();
        let list_val: Value = serde_json::from_slice(&list_bytes).unwrap();
        let all_tools = list_val["result"]["tools"].as_array().unwrap();
        assert_eq!(all_tools.len(), 15);
        assert!(all_tools.iter().any(|t| t["name"] == "communication_manage_pending"));

        // 3) Authorized tools/call preserves shared_facade header
        let call_req = Request::builder()
            .method(Method::POST)
            .uri(&server.url)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer token_test_123456")
            .header("x-communication-core-shared-facade", "1")
            .body(Full::new(Bytes::from(
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"communication_get_status","arguments":{"caller":{"host":"antigravity","conversation_id":"c1"}}}}"#,
            )))
            .unwrap();
        let r_call = client.request(call_req).await.unwrap();
        assert_eq!(r_call.status(), StatusCode::OK);
        let call_bytes = r_call.into_body().collect().await.unwrap().to_bytes();
        let call_val: Value = serde_json::from_slice(&call_bytes).unwrap();
        assert_eq!(call_val["result"]["structuredContent"]["principal"], "authorized-antigravity-host");
        assert_eq!(call_val["result"]["structuredContent"]["shared_facade"], true);

        server.close();
    }

    #[tokio::test]
    async fn filters_tools_list_by_config_and_enforces_loopback_host() {
        let cred = PrincipalCredential::from_plain("authorized-test", "token_filter_123456").unwrap();

        // Non-loopback host must be rejected
        let bad_cfg = CoreHttpServerConfig {
            host: "0.0.0.0".to_string(),
            port: 0,
            ..CoreHttpServerConfig::default()
        };
        assert!(
            RunningMcpHttpServer::bind_with_config(bad_cfg, vec![cred.clone()], Arc::new(EchoHandler))
                .await
                .is_err()
        );

        // Disabled optional tools & multi-recipient must trim tools/list cleanly
        let cfg = CoreHttpServerConfig {
            host: "127.0.0.1".to_string(),
            port: 0,
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            include_contacts: false,
            include_multi_recipient: false,
            include_boards: true,
            include_events: false,
        };
        let server = RunningMcpHttpServer::bind_with_config(cfg, vec![cred], Arc::new(EchoHandler))
            .await
            .unwrap();
        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .build_http();

        let list_req = Request::builder()
            .method(Method::POST)
            .uri(&server.url)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer token_filter_123456")
            .body(Full::new(Bytes::from(
                r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
            )))
            .unwrap();
        let resp = client.request(list_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let val: Value = serde_json::from_slice(&bytes).unwrap();
        let tools = val["result"]["tools"].as_array().unwrap();
        // 12 core tools (including communication_manage_pending) + communication_board = 13
        assert_eq!(tools.len(), 13);
        assert!(tools.iter().any(|t| t["name"] == "communication_manage_pending"));
        assert!(tools.iter().any(|t| t["name"] == "communication_board"));
        assert!(!tools.iter().any(|t| t["name"] == "communication_contacts"));
        assert!(!tools.iter().any(|t| t["name"] == "communication_events"));
        let send_tool = tools
            .iter()
            .find(|t| t["name"] == "communication_send_message")
            .unwrap();
        assert!(send_tool.pointer("/inputSchema/properties/targets").is_none());

        server.close_and_wait().await;
    }
}
