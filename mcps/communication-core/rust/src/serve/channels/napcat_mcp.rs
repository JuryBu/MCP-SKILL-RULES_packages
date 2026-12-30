//! Native Rust Streamable HTTP MCP client for `napcat_owner` gateway
//! (`http://127.0.0.1:14588/napcat/mcp`), replacing JS `@modelcontextprotocol/sdk`
//! `NapcatMcpTransport` (`src/transports/napcat-mcp.mjs`) with zero Node overhead.

use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::Duration;

use http::{header, Method, Request, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};

const CONNECT_TIMEOUT_CAP: Duration = Duration::from_secs(5);
const MAX_MCP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Debug, Error)]
pub enum NapcatMcpError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
    /// Physically guaranteed ZERO bytes of the business tool call were sent
    /// (TCP connect/HTTP1 handshake failed, OR `initialize` session bootstrap failed).
    #[error("napcat_mcp_unavailable: {0}")]
    GatewayUnavailable(String),
    /// Business tool request bytes may have been sent or outcome is unconfirmed (fail-closed!).
    #[error("napcat_mcp_unconfirmed: {0}")]
    Unconfirmed(String),
    /// Upstream NapCat MCP tool returned a structured rejection payload.
    #[error("napcat_mcp_tool_rejected (code={code:?}, outcome_unknown={outcome_unknown}): {message}")]
    ToolRejected {
        code: Option<String>,
        outcome_unknown: bool,
        message: String,
    },
}

#[derive(Debug, Clone)]
pub struct NapcatMcpConfig {
    pub base_url: String,
    pub route_key: String,
    pub conversation_id: String,
    pub reply_hint: Option<String>,
    pub allowed_attachment_roots: Vec<String>,
    pub reply_events_enabled: bool,
    pub reply_target_key: Option<String>,
    pub reply_route_generation: Option<i64>,
    pub owner_sender_allowlist: Vec<String>,
}

pub struct NapcatMcpClient {
    pub cfg: NapcatMcpConfig,
    host: String,
    port: u16,
    host_header: String,
    request_target: String,
    session_id: Mutex<Option<String>>,
    timeout: Duration,
}

async fn connect_loopback(host: &str, port: u16) -> std::io::Result<TcpStream> {
    if host == "127.0.0.1" {
        return TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).await;
    }
    if host == "[::1]" || host == "::1" {
        return TcpStream::connect(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port))).await;
    }
    let v4 = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port)));
    let v6 = TcpStream::connect(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)));
    tokio::pin!(v4);
    tokio::pin!(v6);
    tokio::select! {
        r4 = &mut v4 => match r4 {
            Ok(s) => Ok(s),
            Err(e4) => match v6.await {
                Ok(s) => Ok(s),
                Err(e6) => Err(std::io::Error::new(
                    e4.kind(),
                    format!("ipv4={e4}; ipv6={e6}"),
                )),
            },
        },
        r6 = &mut v6 => match r6 {
            Ok(s) => Ok(s),
            Err(e6) => match v4.await {
                Ok(s) => Ok(s),
                Err(e4) => Err(std::io::Error::new(
                    e4.kind(),
                    format!("ipv4={e4}; ipv6={e6}"),
                )),
            },
        },
    }
}

fn format_rpc_error_summary(stage: &str, rpc_err: &Value) -> String {
    match rpc_err.get("code").and_then(Value::as_i64) {
        Some(code) => format!("napcat_mcp {stage} rpc error (code={code})"),
        None => format!("napcat_mcp {stage} rpc error (code=unknown)"),
    }
}

impl NapcatMcpClient {
    pub fn new(cfg: NapcatMcpConfig, timeout_ms: u64) -> Result<Self, String> {
        let uri: Uri = cfg
            .base_url
            .parse()
            .map_err(|e| format!("invalid napcat_mcp base_url: {e}"))?;
        let host = uri.host().unwrap_or("");
        let Some(port) = uri.port_u16() else {
            return Err(format!("napcat_mcp base_url missing port: {}", cfg.base_url));
        };
        if uri.scheme_str() != Some("http")
            || !(host == "127.0.0.1" || host == "localhost" || host == "[::1]")
        {
            return Err(format!(
                "napcat_mcp base_url must be loopback http: {}",
                cfg.base_url
            ));
        }
        let request_target = uri
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/".to_string());
        let host_header = format!("{host}:{port}");
        Ok(Self {
            cfg,
            host: host.to_string(),
            port,
            host_header,
            request_target,
            session_id: Mutex::new(None),
            timeout: Duration::from_millis(timeout_ms.clamp(2_000, 45_000)),
        })
    }

    fn clear_session(&self) {
        if let Ok(mut g) = self.session_id.lock() {
            *g = None;
        }
    }

    async fn post_jsonrpc(
        &self,
        body: &Value,
        session: Option<&str>,
        deadline: Instant,
    ) -> Result<(u16, Option<String>, Value), NapcatMcpError> {
        let payload = serde_json::to_vec(body)
            .map_err(|e| NapcatMcpError::InvalidConfig(e.to_string()))?;
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(&self.request_target)
            .header(header::HOST, &self.host_header)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONNECTION, "close")
            .header("x-conversation-id", &self.cfg.conversation_id);
        if let Some(sid) = session {
            builder = builder.header("mcp-session-id", sid);
        }
        let req = builder
            .body(Full::new(Bytes::from(payload)))
            .map_err(|e| NapcatMcpError::InvalidConfig(e.to_string()))?;

        // Phase 1: TCP connect + HTTP/1.1 handshake (ZERO HTTP bytes sent yet).
        // Any failure or timeout here guarantees the request never reached NapCat MCP gateway.
        let remaining_before_connect = deadline.saturating_duration_since(Instant::now());
        if remaining_before_connect.is_zero() {
            return Err(NapcatMcpError::GatewayUnavailable(
                "connect deadline exhausted".to_string(),
            ));
        }
        let connect_budget = remaining_before_connect.min(CONNECT_TIMEOUT_CAP);
        let stream = timeout(connect_budget, connect_loopback(&self.host, self.port))
            .await
            .map_err(|_| NapcatMcpError::GatewayUnavailable("connect timeout".to_string()))?
            .map_err(|e| NapcatMcpError::GatewayUnavailable(format!("connect failed: {e}")))?;
        let _ = stream.set_nodelay(true);

        let remaining_after_connect = deadline.saturating_duration_since(Instant::now());
        if remaining_after_connect.is_zero() {
            return Err(NapcatMcpError::GatewayUnavailable(
                "connect deadline exhausted".to_string(),
            ));
        }

        let (mut sender, conn) = timeout(
            remaining_after_connect,
            hyper::client::conn::http1::handshake(TokioIo::new(stream)),
        )
        .await
        .map_err(|_| NapcatMcpError::GatewayUnavailable("handshake timeout".to_string()))?
        .map_err(|e| NapcatMcpError::GatewayUnavailable(format!("handshake failed: {e}")))?;

        let _conn_guard = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));

        // Phase 2: Send HTTP request and read response under shared total `deadline` (fail-closed!).
        let send_budget = deadline.saturating_duration_since(Instant::now());
        if send_budget.is_zero() {
            return Err(NapcatMcpError::GatewayUnavailable(
                "deadline exhausted before send".to_string(),
            ));
        }
        let resp = timeout(send_budget, sender.send_request(req))
            .await
            .map_err(|_| NapcatMcpError::Unconfirmed("napcat_mcp request timed out".to_string()))?
            .map_err(|e| NapcatMcpError::Unconfirmed(format!("napcat_mcp http error: {e}")))?;

        let status = resp.status().as_u16();
        let new_session = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let mut resp_body = resp.into_body();
        let mut raw_bytes = Vec::new();
        loop {
            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err(NapcatMcpError::Unconfirmed(
                    "napcat_mcp body read timed out".to_string(),
                ));
            }
            let Some(frame_res) = timeout(body_budget, resp_body.frame())
                .await
                .map_err(|_| NapcatMcpError::Unconfirmed("napcat_mcp body read timed out".to_string()))?
            else {
                break;
            };
            let frame =
                frame_res.map_err(|e| NapcatMcpError::Unconfirmed(format!("napcat_mcp body error: {e}")))?;
            if let Some(chunk) = frame.data_ref() {
                if raw_bytes.len().saturating_add(chunk.len()) > MAX_MCP_RESPONSE_BYTES {
                    return Err(NapcatMcpError::Unconfirmed(
                        "napcat_mcp response exceeds 4 MiB".to_string(),
                    ));
                }
                raw_bytes.extend_from_slice(chunk);
            }
        }

        let text = String::from_utf8_lossy(&raw_bytes);
        let parsed = parse_json_or_sse(&text).unwrap_or(Value::Null);
        Ok((status, new_session, parsed))
    }

    async fn ensure_session(&self, deadline: Instant) -> Result<String, NapcatMcpError> {
        if let Some(existing) = self.session_id.lock().ok().and_then(|g| g.clone()) {
            return Ok(existing);
        }
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "communication-core-napcat-rust", "version": "0.1.0" }
            }
        });
        // `initialize` sends ZERO business messages. Strictly verify HTTP 2xx, absence of JSON-RPC
        // error, and a valid JSON object `result` before sending `notifications/initialized`.
        let (status, sid_opt, init_body) = match self.post_jsonrpc(&init_req, None, deadline).await {
            Ok(v) => v,
            Err(NapcatMcpError::InvalidConfig(e)) => return Err(NapcatMcpError::InvalidConfig(e)),
            Err(NapcatMcpError::GatewayUnavailable(e)) => {
                return Err(NapcatMcpError::GatewayUnavailable(e))
            }
            Err(NapcatMcpError::Unconfirmed(e))
            | Err(NapcatMcpError::ToolRejected { message: e, .. }) => {
                return Err(NapcatMcpError::GatewayUnavailable(format!(
                    "initialize failed: {e}"
                )))
            }
        };
        if matches!(status, 400 | 401 | 403) {
            return Err(NapcatMcpError::InvalidConfig(format!(
                "napcat_mcp initialize rejected with HTTP {status}"
            )));
        }
        if !(200..300).contains(&status) {
            return Err(NapcatMcpError::GatewayUnavailable(format!(
                "napcat_mcp initialize failed with HTTP {status}"
            )));
        }
        if let Some(rpc_err) = init_body.get("error").filter(|v| !v.is_null()) {
            let err_code = rpc_err.get("code").and_then(Value::as_i64);
            let summary = format_rpc_error_summary("initialize", rpc_err);
            if matches!(err_code, Some(-32600 | -32601 | -32602)) {
                return Err(NapcatMcpError::InvalidConfig(summary));
            }
            return Err(NapcatMcpError::GatewayUnavailable(summary));
        }
        if !init_body.get("result").is_some_and(Value::is_object) {
            return Err(NapcatMcpError::GatewayUnavailable(
                "napcat_mcp initialize returned invalid response without result object".to_string(),
            ));
        }

        let sid = sid_opt.unwrap_or_default();
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        let (notif_status, _, notif_body) = match self
            .post_jsonrpc(
                &notif,
                if sid.is_empty() { None } else { Some(sid.as_str()) },
                deadline,
            )
            .await
        {
            Ok(v) => v,
            Err(NapcatMcpError::InvalidConfig(e)) => return Err(NapcatMcpError::InvalidConfig(e)),
            Err(NapcatMcpError::GatewayUnavailable(e)) => {
                return Err(NapcatMcpError::GatewayUnavailable(format!(
                    "notifications/initialized unavailable: {e}"
                )))
            }
            Err(NapcatMcpError::Unconfirmed(e))
            | Err(NapcatMcpError::ToolRejected { message: e, .. }) => {
                return Err(NapcatMcpError::GatewayUnavailable(format!(
                    "notifications/initialized failed: {e}"
                )))
            }
        };
        if matches!(notif_status, 400 | 401 | 403) {
            return Err(NapcatMcpError::InvalidConfig(format!(
                "napcat_mcp notifications/initialized rejected with HTTP {notif_status}"
            )));
        }
        if !(200..300).contains(&notif_status) {
            return Err(NapcatMcpError::GatewayUnavailable(format!(
                "napcat_mcp notifications/initialized failed with HTTP {notif_status}"
            )));
        }
        if let Some(rpc_err) = notif_body.get("error").filter(|v| !v.is_null()) {
            let err_code = rpc_err.get("code").and_then(Value::as_i64);
            let summary = format_rpc_error_summary("notifications/initialized", rpc_err);
            if matches!(err_code, Some(-32600 | -32601 | -32602)) {
                return Err(NapcatMcpError::InvalidConfig(summary));
            }
            return Err(NapcatMcpError::GatewayUnavailable(summary));
        }

        if let Ok(mut g) = self.session_id.lock() {
            *g = Some(sid.clone());
        }
        Ok(sid)
    }

    pub async fn call_tool(&self, name: &str, args: Value) -> Result<Value, NapcatMcpError> {
        let is_read_only = matches!(
            name,
            "napcat_status" | "napcat_read_configured_recent" | "napcat_owner_events_read"
        );
        self.call_tool_inner(name, args, is_read_only).await
    }

    async fn call_tool_inner(
        &self,
        name: &str,
        args: Value,
        retry_on_missing_session: bool,
    ) -> Result<Value, NapcatMcpError> {
        let max_attempts = if retry_on_missing_session { 2 } else { 1 };
        let deadline = Instant::now() + self.timeout;
        for attempt in 0..max_attempts {
            let sid = self.ensure_session(deadline).await?;
            let sid_ref = if sid.is_empty() { None } else { Some(sid.as_str()) };
            let req = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            });
            let (status, _, body) = match self.post_jsonrpc(&req, sid_ref, deadline).await {
                Ok(v) => v,
                Err(NapcatMcpError::GatewayUnavailable(e)) => {
                    // Gateway is down/restarting (ZERO business bytes sent): invalidate stale
                    // cached session_id so the next retry cleanly re-initializes once gateway returns!
                    self.clear_session();
                    return Err(NapcatMcpError::GatewayUnavailable(e));
                }
                Err(e) => return Err(e),
            };
            let body_str = body.to_string().to_ascii_lowercase();
            let session_missing = status == 404
                && (body_str.contains("session") || body_str.contains("missing or invalid"));
            if session_missing && retry_on_missing_session && attempt == 0 {
                // Only retry read-only tools on explicit MCP session expiration (never write tools!)
                self.clear_session();
                continue;
            }
            if status == 404 && session_missing {
                self.clear_session();
            }
            if !(200..300).contains(&status) {
                return Err(NapcatMcpError::Unconfirmed(format!(
                    "napcat_mcp tool {name} returned HTTP {status}"
                )));
            }
            if let Some(err) = body.get("error").filter(|v| !v.is_null()) {
                return Err(NapcatMcpError::Unconfirmed(format!(
                    "napcat_mcp jsonrpc error: {err}"
                )));
            }
            let result = body.get("result").cloned().unwrap_or(Value::Null);
            if result.get("isError").and_then(Value::as_bool) == Some(true) {
                if let Some((code, outcome_unknown, message)) =
                    extract_napcat_tool_rejection(&result)
                {
                    return Err(NapcatMcpError::ToolRejected {
                        code,
                        outcome_unknown,
                        message,
                    });
                }
                return Err(NapcatMcpError::Unconfirmed(format!(
                    "napcat_mcp tool {name} returned isError: {result}"
                )));
            }
            if let Some(sc) = result.get("structuredContent") {
                if sc.is_object() {
                    if let Some((code, outcome_unknown, message)) =
                        extract_napcat_tool_rejection_from_obj(sc)
                    {
                        return Err(NapcatMcpError::ToolRejected {
                            code,
                            outcome_unknown,
                            message,
                        });
                    }
                    return Ok(sc.clone());
                }
            }
            if let Some(txt) = result.pointer("/content/0/text").and_then(Value::as_str) {
                if let Ok(v) = serde_json::from_str::<Value>(txt) {
                    if let Some((code, outcome_unknown, message)) =
                        extract_napcat_tool_rejection_from_obj(&v)
                    {
                        return Err(NapcatMcpError::ToolRejected {
                            code,
                            outcome_unknown,
                            message,
                        });
                    }
                    return Ok(v);
                }
                return Ok(json!({ "text": txt }));
            }
            if let Some((code, outcome_unknown, message)) =
                extract_napcat_tool_rejection_from_obj(&result)
            {
                return Err(NapcatMcpError::ToolRejected {
                    code,
                    outcome_unknown,
                    message,
                });
            }
            return Ok(result);
        }
        Err(NapcatMcpError::Unconfirmed(format!(
            "napcat_mcp tool {name} failed after session refresh"
        )))
    }

    pub async fn status(&self) -> Result<Value, NapcatMcpError> {
        self.call_tool("napcat_status", json!({ "include_group": false }))
            .await
    }

    pub async fn send_owner_alert(
        &self,
        dedupe_key: &str,
        summary: &str,
        surface: &str,
    ) -> Result<Value, NapcatMcpError> {
        if summary.chars().count() > 800 {
            return Err(NapcatMcpError::InvalidConfig(
                "owner_alert_summary_too_long".to_string(),
            ));
        }
        if dedupe_key.is_empty() || dedupe_key.len() > 200 {
            return Err(NapcatMcpError::InvalidConfig(
                "invalid_dedupe_key".to_string(),
            ));
        }
        let mut args = json!({
            "route_key": self.cfg.route_key,
            "dedupe_key": dedupe_key,
            "summary": summary,
        });
        if let Some(ref hint) = self.cfg.reply_hint {
            let trimmed = hint.trim();
            if !trimmed.is_empty() {
                let effective = if surface == "private"
                    && (trimmed.contains("@我") || trimmed.contains("＠我"))
                {
                    let cleaned = trimmed
                        .replace("并@我", "")
                        .replace("并＠我", "")
                        .replace("@我", "")
                        .replace("＠我", "")
                        .trim()
                        .to_string();
                    if cleaned.is_empty() {
                        "有事引用这条回复即可～".to_string()
                    } else {
                        cleaned
                    }
                } else {
                    trimmed.to_string()
                };
                args["reply_hint"] = json!(effective.chars().take(80).collect::<String>());
            }
        }
        self.call_tool("napcat_owner_alert", args).await
    }

    pub async fn send_configured_chat_file(
        &self,
        target_key: &str,
        file_path: &str,
        dedupe_key: &str,
        name: Option<&str>,
    ) -> Result<Value, NapcatMcpError> {
        let mut args = json!({
            "target_key": target_key,
            "file_path": file_path,
            "dedupe_key": dedupe_key.chars().take(200).collect::<String>(),
        });
        if let Some(n) = name {
            args["name"] = json!(n);
        }
        self.call_tool("napcat_send_configured_chat_file", args)
            .await
    }

    pub async fn read_configured_recent(
        &self,
        target_key: &str,
        count: u32,
        before_message_id: Option<&str>,
    ) -> Result<Value, NapcatMcpError> {
        let mut args = json!({
            "target_key": target_key,
            "count": count.clamp(1, 50),
            "include_owner_event_content": true,
        });
        if let Some(before) = before_message_id {
            args["before_message_id"] = json!(before);
        }
        self.call_tool("napcat_read_configured_recent", args).await
    }

    pub async fn download_configured_file(
        &self,
        target_key: &str,
        message_id: &str,
        attachment_ref: &str,
        destination_dir: &str,
        name: Option<&str>,
    ) -> Result<Value, NapcatMcpError> {
        let mut args = json!({
            "target_key": target_key,
            "message_id": message_id,
            "attachment_ref": attachment_ref,
            "destination_dir": destination_dir,
        });
        if let Some(n) = name {
            args["name"] = json!(n);
        }
        self.call_tool("napcat_download_configured_file", args)
            .await
    }

    pub async fn read_owner_events(
        &self,
        original_qq_message_id: &str,
        expected_route_generation: i64,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Value, NapcatMcpError> {
        let mut args = json!({
            "route_key": self.cfg.route_key,
            "conversation_id": self.cfg.conversation_id,
            "original_qq_message_id": original_qq_message_id,
            "expected_route_generation": expected_route_generation,
        });
        if let Some(c) = cursor {
            args["cursor"] = json!(c);
        }
        if let Some(l) = limit {
            args["limit"] = json!(l.clamp(1, 50));
        }
        self.call_tool("napcat_owner_events_read", args).await
    }
}

fn sanitize_napcat_tool_code(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn extract_napcat_tool_rejection_from_obj(obj: &Value) -> Option<(Option<String>, bool, String)> {
    let map = obj.as_object()?;
    // Preserve healthy diagnostic payloads such as `napcat_status` (`ok: true, ready: false, error: ...`).
    if map.get("ok").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let has_explicit_false = map.get("ok").and_then(Value::as_bool) == Some(false);
    let has_bare_error = map
        .get("error")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
    let code = map
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| obj.pointer("/error/code").and_then(Value::as_str))
        .and_then(sanitize_napcat_tool_code);
    if !has_explicit_false && !has_bare_error {
        return None;
    }
    let outcome_unknown = map.get("outcomeUnknown").and_then(Value::as_bool) == Some(true)
        || map.get("outcome_unknown").and_then(Value::as_bool) == Some(true)
        || obj.pointer("/error/outcomeUnknown").and_then(Value::as_bool) == Some(true)
        || obj.pointer("/error/outcome_unknown").and_then(Value::as_bool) == Some(true);
    let message = map
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| obj.pointer("/error/message").and_then(Value::as_str))
        .or_else(|| map.get("error").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(240).collect::<String>())
        .unwrap_or_else(|| code.clone().unwrap_or_else(|| "tool_rejected".to_string()));
    Some((code, outcome_unknown, message))
}

fn extract_napcat_tool_rejection(result: &Value) -> Option<(Option<String>, bool, String)> {
    if let Some(sc) = result.get("structuredContent") {
        if let Some(found) = extract_napcat_tool_rejection_from_obj(sc) {
            return Some(found);
        }
    }
    if let Some(txt) = result.pointer("/content/0/text").and_then(Value::as_str) {
        if let Ok(parsed) = serde_json::from_str::<Value>(txt) {
            if let Some(found) = extract_napcat_tool_rejection_from_obj(&parsed) {
                return Some(found);
            }
        }
    }
    None
}

fn parse_json_or_sse(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    // Extract last JSON `data:` payload from text/event-stream
    let mut last_val = None;
    for line in trimmed.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("data:") {
            let candidate = rest.trim();
            if let Ok(v) = serde_json::from_str::<Value>(candidate) {
                last_val = Some(v);
            }
        }
    }
    last_val
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_cfg(port: u16) -> NapcatMcpConfig {
        NapcatMcpConfig {
            base_url: format!("http://127.0.0.1:{port}/napcat/mcp"),
            route_key: "owner-private".to_string(),
            conversation_id: "test-conv".to_string(),
            reply_hint: None,
            allowed_attachment_roots: vec![],
            reply_events_enabled: false,
            reply_target_key: None,
            reply_route_generation: None,
            owner_sender_allowlist: vec![],
        }
    }

    async fn read_full_http_request(sock: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            assert!(n > 0, "unexpected EOF before complete HTTP headers");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            assert!(buf.len() <= 65_536);
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_len = header_str
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            assert!(n > 0, "unexpected EOF before complete HTTP body");
            buf.extend_from_slice(&tmp[..n]);
        }
        (header_str, buf[header_end..header_end + content_len].to_vec())
    }

    #[tokio::test]
    async fn connect_refused_returns_gateway_unavailable_and_clears_stale_session() {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let client = NapcatMcpClient::new(test_cfg(port), 2_000).unwrap();
        // Seed a stale cached session_id to prove GatewayUnavailable clears it
        *client.session_id.lock().unwrap() = Some("stale-sid-before-restart".to_string());

        let err = client
            .send_owner_alert("dedupe-1", "hello", "private")
            .await
            .unwrap_err();
        assert!(
            matches!(err, NapcatMcpError::GatewayUnavailable(_)),
            "connect refused must be GatewayUnavailable, got: {err:?}"
        );
        assert!(
            client.session_id.lock().unwrap().is_none(),
            "stale session_id MUST be invalidated on GatewayUnavailable"
        );
    }

    #[tokio::test]
    async fn post_send_disconnect_on_tool_call_remains_unconfirmed_fail_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let srv = tokio::spawn(async move {
            // 1) initialize -> 200 OK with new session id
            let (mut s1, _) = listener.accept().await.unwrap();
            let (_, b1) = read_full_http_request(&mut s1).await;
            let j1: Value = serde_json::from_slice(&b1).unwrap();
            assert_eq!(j1["method"], "initialize");
            let r1 = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-live\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r1}",
                r1.len()
            );
            let _ = s1.write_all(resp1.as_bytes()).await;
            drop(s1);

            // 2) notifications/initialized -> 202
            let (mut s2, _) = listener.accept().await.unwrap();
            let (_, b2) = read_full_http_request(&mut s2).await;
            let j2: Value = serde_json::from_slice(&b2).unwrap();
            assert_eq!(j2["method"], "notifications/initialized");
            let _ = s2.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            drop(s2);

            // 3) tools/call (napcat_owner_alert) -> read full request, then abruptly drop socket!
            let (mut s3, _) = listener.accept().await.unwrap();
            let (_, b3) = read_full_http_request(&mut s3).await;
            let j3: Value = serde_json::from_slice(&b3).unwrap();
            assert_eq!(j3["method"], "tools/call");
            assert_eq!(j3["params"]["name"], "napcat_owner_alert");
            drop(s3);
        });

        let client = NapcatMcpClient::new(test_cfg(port), 3_000).unwrap();
        let err = client
            .send_owner_alert("dedupe-post-drop", "must fail closed", "private")
            .await
            .unwrap_err();
        assert!(
            matches!(err, NapcatMcpError::Unconfirmed(_)),
            "post-send disconnect during business tools/call MUST be Unconfirmed, got: {err:?}"
        );
        srv.await.expect("mock server task must not panic");
    }

    #[tokio::test]
    async fn initialize_rpc_error_or_notification_failure_never_caches_session_or_calls_tool() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let business_tool_calls = Arc::new(AtomicUsize::new(0));
        let calls_srv = Arc::clone(&business_tool_calls);

        const M_INIT_TRANSIENT: &str = "SENTINEL_INIT_TRANSIENT_RAW_901";
        const M_INIT_PERM: &str = "SENTINEL_INIT_PERM_RAW_902";
        const M_INIT_NOCODE: &str = "SENTINEL_INIT_NOCODE_RAW_903";
        const M_NOTIF_TRANSIENT: &str = "SENTINEL_NOTIF_TRANSIENT_RAW_904";
        const M_NOTIF_PERM: &str = "SENTINEL_NOTIF_PERM_RAW_905";

        async fn accept_init_ok(s: &mut tokio::net::TcpStream, sid: &str) {
            let (_, b) = read_full_http_request(s).await;
            let j: Value = serde_json::from_slice(&b).unwrap();
            assert_eq!(j["method"], "initialize");
            let r1 = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: {sid}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r1}",
                r1.len()
            );
            let _ = s.write_all(resp1.as_bytes()).await;
        }

        let srv = tokio::spawn(async move {

            // Case 1: initialize -> HTTP 200 with transient RPC error (-32000) + raw markers -> GatewayUnavailable, redacted
            {
                let (mut s, _) = listener.accept().await.unwrap();
                let (_, b) = read_full_http_request(&mut s).await;
                let j: Value = serde_json::from_slice(&b).unwrap();
                if j["method"] == "tools/call" {
                    calls_srv.fetch_add(1, Ordering::SeqCst);
                }
                assert_eq!(j["method"], "initialize");
                let r = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": {
                        "code": -32000,
                        "message": M_INIT_TRANSIENT,
                        "data": { "detail": M_INIT_TRANSIENT },
                        "extra": M_INIT_TRANSIENT
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: bad-sid-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }

            // Case 2: initialize -> HTTP 200 with deterministic RPC error (-32600) + raw markers -> InvalidConfig, redacted
            {
                let (mut s, _) = listener.accept().await.unwrap();
                let (_, b) = read_full_http_request(&mut s).await;
                let j: Value = serde_json::from_slice(&b).unwrap();
                assert_eq!(j["method"], "initialize");
                let r = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": {
                        "code": -32600,
                        "message": M_INIT_PERM,
                        "data": M_INIT_PERM
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }

            // Case 3: initialize -> HTTP 200 with RPC error missing numeric code -> GatewayUnavailable(code=unknown), redacted
            {
                let (mut s, _) = listener.accept().await.unwrap();
                let (_, b) = read_full_http_request(&mut s).await;
                let j: Value = serde_json::from_slice(&b).unwrap();
                assert_eq!(j["method"], "initialize");
                let r = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": { "message": M_INIT_NOCODE, "data": { "k": M_INIT_NOCODE } }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }

            // Case 4: initialize -> HTTP 200 without valid result object -> GatewayUnavailable, 0 tool calls
            {
                let (mut s, _) = listener.accept().await.unwrap();
                let (_, b) = read_full_http_request(&mut s).await;
                let j: Value = serde_json::from_slice(&b).unwrap();
                assert_eq!(j["method"], "initialize");
                let r = r#"{"jsonrpc":"2.0","id":1}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: bad-sid-4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }

            // Case 5: initialize OK, THEN notifications/initialized abruptly disconnects -> GatewayUnavailable
            {
                let (mut s1, _) = listener.accept().await.unwrap();
                accept_init_ok(&mut s1, "sid-drop-notif").await;
                drop(s1);

                let (mut s2, _) = listener.accept().await.unwrap();
                let (_, b2) = read_full_http_request(&mut s2).await;
                let j2: Value = serde_json::from_slice(&b2).unwrap();
                if j2["method"] == "tools/call" {
                    calls_srv.fetch_add(1, Ordering::SeqCst);
                }
                assert_eq!(j2["method"], "notifications/initialized");
                drop(s2);
            }

            // Case 6: initialize OK, THEN notifications/initialized returns HTTP 500 -> GatewayUnavailable
            {
                let (mut s1, _) = listener.accept().await.unwrap();
                accept_init_ok(&mut s1, "sid-500-notif").await;
                drop(s1);

                let (mut s2, _) = listener.accept().await.unwrap();
                let (_, b2) = read_full_http_request(&mut s2).await;
                assert_eq!(serde_json::from_slice::<Value>(&b2).unwrap()["method"], "notifications/initialized");
                let _ = s2
                    .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
                drop(s2);
            }

            // Case 7: initialize OK, THEN notifications/initialized returns HTTP 403 -> InvalidConfig
            {
                let (mut s1, _) = listener.accept().await.unwrap();
                accept_init_ok(&mut s1, "sid-403-notif").await;
                drop(s1);

                let (mut s2, _) = listener.accept().await.unwrap();
                let (_, b2) = read_full_http_request(&mut s2).await;
                assert_eq!(serde_json::from_slice::<Value>(&b2).unwrap()["method"], "notifications/initialized");
                let _ = s2
                    .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
                drop(s2);
            }

            // Case 8: initialize OK, THEN notifications/initialized returns HTTP 200 with transient RPC error (-32001) + markers
            {
                let (mut s1, _) = listener.accept().await.unwrap();
                accept_init_ok(&mut s1, "sid-rpc-500-notif").await;
                drop(s1);

                let (mut s2, _) = listener.accept().await.unwrap();
                let (_, b2) = read_full_http_request(&mut s2).await;
                assert_eq!(serde_json::from_slice::<Value>(&b2).unwrap()["method"], "notifications/initialized");
                let r2 = json!({
                    "jsonrpc": "2.0",
                    "error": {
                        "code": -32001,
                        "message": M_NOTIF_TRANSIENT,
                        "data": { "leak": M_NOTIF_TRANSIENT }
                    }
                })
                .to_string();
                let resp2 = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r2}",
                    r2.len()
                );
                let _ = s2.write_all(resp2.as_bytes()).await;
                drop(s2);
            }

            // Case 9: initialize OK, THEN notifications/initialized returns HTTP 200 with deterministic RPC error (-32602) + markers
            {
                let (mut s1, _) = listener.accept().await.unwrap();
                accept_init_ok(&mut s1, "sid-rpc-400-notif").await;
                drop(s1);

                let (mut s2, _) = listener.accept().await.unwrap();
                let (_, b2) = read_full_http_request(&mut s2).await;
                assert_eq!(serde_json::from_slice::<Value>(&b2).unwrap()["method"], "notifications/initialized");
                let r2 = json!({
                    "jsonrpc": "2.0",
                    "error": {
                        "code": -32602,
                        "message": M_NOTIF_PERM,
                        "extra_payload": M_NOTIF_PERM
                    }
                })
                .to_string();
                let resp2 = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r2}",
                    r2.len()
                );
                let _ = s2.write_all(resp2.as_bytes()).await;
                drop(s2);
            }
        });

        let client = NapcatMcpClient::new(test_cfg(port), 3_000).unwrap();

        let e1 = client.send_owner_alert("dk-1", "hi", "private").await.unwrap_err();
        assert!(
            matches!(&e1, NapcatMcpError::GatewayUnavailable(m) if m.contains("initialize") && m.contains("code=-32000") && !m.contains(M_INIT_TRANSIENT)),
            "case 1 got: {e1:?}"
        );
        assert!(client.session_id.lock().unwrap().is_none());

        let e2 = client.send_owner_alert("dk-2", "hi", "private").await.unwrap_err();
        assert!(
            matches!(&e2, NapcatMcpError::InvalidConfig(m) if m.contains("initialize") && m.contains("code=-32600") && !m.contains(M_INIT_PERM)),
            "case 2 got: {e2:?}"
        );
        assert!(client.session_id.lock().unwrap().is_none());

        let e3 = client.send_owner_alert("dk-3", "hi", "private").await.unwrap_err();
        assert!(
            matches!(&e3, NapcatMcpError::GatewayUnavailable(m) if m.contains("initialize") && m.contains("code=unknown") && !m.contains(M_INIT_NOCODE)),
            "case 3 got: {e3:?}"
        );
        assert!(client.session_id.lock().unwrap().is_none());

        let e4 = client.send_owner_alert("dk-4", "hi", "private").await.unwrap_err();
        assert!(matches!(e4, NapcatMcpError::GatewayUnavailable(_)), "case 4 got: {e4:?}");
        assert!(client.session_id.lock().unwrap().is_none());

        let e5 = client.send_owner_alert("dk-5", "hi", "private").await.unwrap_err();
        assert!(matches!(e5, NapcatMcpError::GatewayUnavailable(_)), "case 5 got: {e5:?}");
        assert!(client.session_id.lock().unwrap().is_none());

        let e6 = client.send_owner_alert("dk-6", "hi", "private").await.unwrap_err();
        assert!(matches!(&e6, NapcatMcpError::GatewayUnavailable(m) if m.contains("500")), "case 6 got: {e6:?}");
        assert!(client.session_id.lock().unwrap().is_none());

        let e7 = client.send_owner_alert("dk-7", "hi", "private").await.unwrap_err();
        assert!(matches!(&e7, NapcatMcpError::InvalidConfig(m) if m.contains("403")), "case 7 got: {e7:?}");
        assert!(client.session_id.lock().unwrap().is_none());

        let e8 = client.send_owner_alert("dk-8", "hi", "private").await.unwrap_err();
        assert!(
            matches!(&e8, NapcatMcpError::GatewayUnavailable(m) if m.contains("notifications/initialized") && m.contains("code=-32001") && !m.contains(M_NOTIF_TRANSIENT)),
            "case 8 got: {e8:?}"
        );
        assert!(client.session_id.lock().unwrap().is_none());

        let e9 = client.send_owner_alert("dk-9", "hi", "private").await.unwrap_err();
        assert!(
            matches!(&e9, NapcatMcpError::InvalidConfig(m) if m.contains("notifications/initialized") && m.contains("code=-32602") && !m.contains(M_NOTIF_PERM)),
            "case 9 got: {e9:?}"
        );
        assert!(client.session_id.lock().unwrap().is_none());

        assert_eq!(
            business_tool_calls.load(Ordering::SeqCst),
            0,
            "business tools/call MUST be invoked 0 times when initialize or notifications/initialized fails"
        );
        srv.await.expect("mock server task must not panic");
    }
}
