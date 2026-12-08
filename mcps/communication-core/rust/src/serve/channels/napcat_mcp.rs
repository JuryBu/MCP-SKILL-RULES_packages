//! Native Rust Streamable HTTP MCP client for `napcat_owner` gateway
//! (`http://127.0.0.1:14588/napcat/mcp`), replacing JS `@modelcontextprotocol/sdk`
//! `NapcatMcpTransport` (`src/transports/napcat-mcp.mjs`) with zero Node overhead.

use std::sync::Mutex;
use std::time::Duration;

use http::{Method, Request, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};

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
    http: Client<hyper_util::client::legacy::connect::HttpConnector, Full<Bytes>>,
    session_id: Mutex<Option<String>>,
    timeout: Duration,
}

impl NapcatMcpClient {
    pub fn new(cfg: NapcatMcpConfig, timeout_ms: u64) -> Result<Self, String> {
        let uri: Uri = cfg
            .base_url
            .parse()
            .map_err(|e| format!("invalid napcat_mcp base_url: {e}"))?;
        let host = uri.host().unwrap_or("");
        if uri.scheme_str() != Some("http")
            || !(host == "127.0.0.1" || host == "localhost" || host == "[::1]")
        {
            return Err(format!(
                "napcat_mcp base_url must be loopback http: {}",
                cfg.base_url
            ));
        }
        let mut connector = hyper_util::client::legacy::connect::HttpConnector::new();
        connector.set_nodelay(true);
        let http = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .build(connector);
        Ok(Self {
            cfg,
            http,
            session_id: Mutex::new(None),
            timeout: Duration::from_millis(timeout_ms.clamp(2_000, 45_000)),
        })
    }

    async fn post_jsonrpc(
        &self,
        body: &Value,
        session: Option<&str>,
    ) -> Result<(u16, Option<String>, Value), String> {
        let payload = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(&self.cfg.base_url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("connection", "close")
            .header("x-conversation-id", &self.cfg.conversation_id);
        if let Some(sid) = session {
            builder = builder.header("mcp-session-id", sid);
        }
        let req = builder
            .body(Full::new(Bytes::from(payload)))
            .map_err(|e| e.to_string())?;
        let resp = tokio::time::timeout(self.timeout, self.http.request(req))
            .await
            .map_err(|_| "napcat_mcp request timed out".to_string())?
            .map_err(|e| format!("napcat_mcp http error: {e}"))?;

        let status = resp.status().as_u16();
        let new_session = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let raw_bytes = tokio::time::timeout(self.timeout, resp.into_body().collect())
            .await
            .map_err(|_| "napcat_mcp body read timed out".to_string())?
            .map_err(|e| format!("napcat_mcp body error: {e}"))?
            .to_bytes();

        let text = String::from_utf8_lossy(&raw_bytes);
        let parsed = parse_json_or_sse(&text).unwrap_or(Value::Null);
        Ok((status, new_session, parsed))
    }

    async fn ensure_session(&self) -> Result<String, String> {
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
        let (status, sid_opt, _) = self.post_jsonrpc(&init_req, None).await?;
        if !(200..300).contains(&status) {
            return Err(format!("napcat_mcp initialize failed with HTTP {status}"));
        }
        let sid = sid_opt.unwrap_or_default();
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        let _ = self
            .post_jsonrpc(&notif, if sid.is_empty() { None } else { Some(sid.as_str()) })
            .await;
        if let Ok(mut g) = self.session_id.lock() {
            *g = Some(sid.clone());
        }
        Ok(sid)
    }

    pub async fn call_tool(&self, name: &str, args: Value) -> Result<Value, String> {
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
    ) -> Result<Value, String> {
        let max_attempts = if retry_on_missing_session { 2 } else { 1 };
        for attempt in 0..max_attempts {
            let sid = self.ensure_session().await?;
            let sid_ref = if sid.is_empty() { None } else { Some(sid.as_str()) };
            let req = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            });
            let (status, _, body) = self.post_jsonrpc(&req, sid_ref).await?;
            let body_str = body.to_string().to_ascii_lowercase();
            let session_missing = status == 404
                && (body_str.contains("session") || body_str.contains("missing or invalid"));
            if session_missing && retry_on_missing_session && attempt == 0 {
                // Only retry read-only tools on explicit MCP session expiration (never write tools!)
                if let Ok(mut g) = self.session_id.lock() {
                    *g = None;
                }
                continue;
            }
            if status == 404 && session_missing {
                if let Ok(mut g) = self.session_id.lock() {
                    *g = None;
                }
            }
            if !(200..300).contains(&status) {
                return Err(format!("napcat_mcp tool {name} returned HTTP {status}"));
            }
            if let Some(err) = body.get("error") {
                return Err(format!("napcat_mcp jsonrpc error: {err}"));
            }
            let result = body.get("result").cloned().unwrap_or(Value::Null);
            if result.get("isError").and_then(Value::as_bool) == Some(true) {
                return Err(format!("napcat_mcp tool {name} returned isError: {result}"));
            }
            if let Some(sc) = result.get("structuredContent") {
                if sc.is_object() {
                    return Ok(sc.clone());
                }
            }
            if let Some(txt) = result.pointer("/content/0/text").and_then(Value::as_str) {
                if let Ok(v) = serde_json::from_str::<Value>(txt) {
                    return Ok(v);
                }
                return Ok(json!({ "text": txt }));
            }
            return Ok(result);
        }
        Err(format!("napcat_mcp tool {name} failed after session refresh"))
    }

    pub async fn status(&self) -> Result<Value, String> {
        self.call_tool("napcat_status", json!({ "include_group": false }))
            .await
    }

    pub async fn send_owner_alert(
        &self,
        dedupe_key: &str,
        summary: &str,
        surface: &str,
    ) -> Result<Value, String> {
        if summary.chars().count() > 800 {
            return Err("owner_alert_summary_too_long".to_string());
        }
        if dedupe_key.is_empty() || dedupe_key.len() > 200 {
            return Err("invalid_dedupe_key".to_string());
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
    ) -> Result<Value, String> {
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
    ) -> Result<Value, String> {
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
    ) -> Result<Value, String> {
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
    ) -> Result<Value, String> {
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
