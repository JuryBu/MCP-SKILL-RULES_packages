#![recursion_limit = "256"]

mod cold_bridge;
mod config;
mod onebot;
mod owner_events;
mod task_readonly;

use cold_bridge::ColdBridge;
use config::{
    error_result, text_result, Config, ToolError, ToolOutcome, SERVER_NAME, SERVER_VERSION,
};
use onebot::OneBotClient;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, Notify};

const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

const STATIC_TOOLS_JSON: &str = include_str!("tools_schema.json");

struct CancelRegistry {
    /// Active cold-bridge calls: caller_key -> (generation, upstream_req_id)
    active: HashMap<String, (u64, u64)>,
    /// Cancellations received before the request reached the cold bridge (or while starting)
    early_cancelled: HashMap<String, Option<String>>,
}

struct AppState {
    cfg: Config,
    onebot: OneBotClient,
    cold: Arc<ColdBridge>,
    static_tools: Value,
    static_tool_names: HashSet<String>,
    stdout: Mutex<tokio::io::Stdout>,
    cancel_reg: StdMutex<CancelRegistry>,
    in_flight_requests: AtomicUsize,
    in_flight_zero: Notify,
}

impl AppState {
    async fn write_response(&self, resp: &Value) {
        if let Ok(mut s) = serde_json::to_string(resp) {
            s.push('\n');
            let mut out = self.stdout.lock().await;
            let _ = out.write_all(s.as_bytes()).await;
            let _ = out.flush().await;
        }
    }
}

fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(req) = requested {
        for &v in SUPPORTED_PROTOCOL_VERSIONS {
            if v == req {
                return v;
            }
        }
    }
    SUPPORTED_PROTOCOL_VERSIONS[0]
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into()
        }
    })
}

fn req_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => format!("s:{s}"),
        Value::Number(n) => format!("n:{n}"),
        other => other.to_string(),
    }
}

async fn handle_request(state: Arc<AppState>, msg: Value) {
    let id = match msg.get("id") {
        Some(v) if !v.is_null() => v.clone(),
        _ => return,
    };

    let method = match msg.get("method").and_then(Value::as_str) {
        Some(m) => m,
        None => {
            state
                .write_response(&jsonrpc_err(id, -32600, "Invalid Request: missing method"))
                .await;
            return;
        }
    };
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    let resp = match method {
        "initialize" => {
            let req_ver = params.get("protocolVersion").and_then(Value::as_str);
            let proto = negotiate_protocol_version(req_ver);
            jsonrpc_ok(
                id,
                json!({
                    "protocolVersion": proto,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "listChanged": false, "subscribe": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    }
                }),
            )
        }
        "ping" => jsonrpc_ok(id, json!({})),
        "resources/list" => jsonrpc_ok(id, json!({ "resources": [] })),
        "resources/templates/list" => jsonrpc_ok(id, json!({ "resourceTemplates": [] })),
        "resources/read" => jsonrpc_err(id, -32603, "NapCat 通知 MCP 不提供 resources"),
        "tools/list" => {
            if !state.cfg.relay_trusted_core_enabled {
                jsonrpc_ok(id, json!({ "tools": state.static_tools }))
            } else {
                forward_to_cold(&state, id, "tools/list", None, params, Duration::from_secs(30))
                    .await
            }
        }
        "tools/call" => handle_tool_call(&state, id, params).await,
        other => jsonrpc_err(id, -32601, format!("Method not found: {other}")),
    };

    state.write_response(&resp).await;
}

async fn handle_tool_call(state: &Arc<AppState>, id: Value, params: Value) -> Value {
    let tool_name = match params.get("name").and_then(Value::as_str) {
        Some(n) if !n.is_empty() => n.to_string(),
        _ => return jsonrpc_err(id, -32602, "Invalid params: missing tool name"),
    };
    let args = params
        .get("arguments")
        .cloned()
        .filter(|v| !v.is_null())
        .unwrap_or_else(|| json!({}));

    // Fast native Rust path for all high-frequency polling & read-only tools (0 Node spawn!)
    let outcome = match tool_name.as_str() {
        "napcat_status" => state.onebot.handle_napcat_status(&state.cfg, &args).await,
        "napcat_group_file_status" => {
            state
                .onebot
                .handle_napcat_group_file_status(&state.cfg, &args)
                .await
        }
        "napcat_delivery_status" => owner_events::handle_napcat_delivery_status(&state.cfg, &args),
        "napcat_owner_events_read" => {
            owner_events::handle_napcat_owner_events_read(&state.cfg, &args)
        }
        "napcat_owner_window_route_get" => {
            owner_events::handle_napcat_owner_window_route_get(&state.cfg, &args)
        }
        "napcat_owner_window_events_read" => {
            owner_events::handle_napcat_owner_window_events_read(&state.cfg, &args)
        }
        "napcat_task_list" => task_readonly::handle_napcat_task_list(&state.cfg, &args),
        "napcat_task_status" => task_readonly::handle_napcat_task_status(&state.cfg, &args),
        "napcat_task_router_status" => task_readonly::handle_napcat_task_router_status(&state.cfg),
        other => {
            if !state.cfg.relay_trusted_core_enabled && !state.static_tool_names.contains(other) {
                ToolOutcome::Error(ToolError::new("UNKNOWN_TOOL", format!("未知工具：{other}")))
            } else {
                ToolOutcome::FallbackToCold
            }
        }
    };

    match outcome {
        ToolOutcome::Value(val) => jsonrpc_ok(id, text_result(&val, false)),
        ToolOutcome::Error(err) => jsonrpc_ok(id, error_result(&err, &tool_name)),
        ToolOutcome::FallbackToCold => {
            let timeout_ms = if tool_name.contains("download") {
                state.cfg.file_download_timeout_ms.saturating_add(30_000)
            } else if tool_name.contains("file") {
                state.cfg.file_upload_timeout_ms.saturating_add(30_000)
            } else {
                state.cfg.timeout_ms.max(120_000)
            };
            forward_to_cold(
                state,
                id,
                "tools/call",
                Some(&tool_name),
                params,
                Duration::from_millis(timeout_ms),
            )
            .await
        }
    }
}

async fn forward_to_cold(
    state: &Arc<AppState>,
    id: Value,
    method: &str,
    tool_name: Option<&str>,
    params: Value,
    timeout: Duration,
) -> Value {
    let key = req_id_key(&id);

    let call_res = state
        .cold
        .call_method(method, params, timeout, |gen_id, uid| {
            let mut reg = state.cancel_reg.lock().unwrap();
            if let Some(reason) = reg.early_cancelled.remove(&key) {
                return Some(reason);
            }
            reg.active.insert(key.clone(), (gen_id, uid));
            None
        })
        .await;

    {
        let mut reg = state.cancel_reg.lock().unwrap();
        reg.active.remove(&key);
        reg.early_cancelled.remove(&key);
    }

    match call_res {
        Ok(mut msg) => {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("id".to_string(), id);
                Value::Object(obj.clone())
            } else {
                jsonrpc_err(id, -32603, "冷桥返回了非法 JSON-RPC 响应")
            }
        }
        Err(err_msg) => {
            if method == "tools/call" {
                let err = ToolError::new("COLD_BRIDGE_UNAVAILABLE", err_msg)
                    .with_outcome_unknown(true);
                jsonrpc_ok(id, error_result(&err, tool_name.unwrap_or("cold_bridge")))
            } else {
                jsonrpc_err(id, -32603, err_msg)
            }
        }
    }
}

#[tokio::main]
async fn main() {
    let cfg = Config::from_env();
    let static_tools: Value = serde_json::from_str(STATIC_TOOLS_JSON)
        .unwrap_or_else(|_| Value::Array(Vec::new()));
    let static_tool_names: HashSet<String> = static_tools
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let onebot = OneBotClient::new(&cfg);
    let cold = ColdBridge::new(cfg.clone());

    let state = Arc::new(AppState {
        cfg,
        onebot,
        cold: Arc::clone(&cold),
        static_tools,
        static_tool_names,
        stdout: Mutex::new(tokio::io::stdout()),
        cancel_reg: StdMutex::new(CancelRegistry {
            active: HashMap::new(),
            early_cancelled: HashMap::new(),
        }),
        in_flight_requests: AtomicUsize::new(0),
        in_flight_zero: Notify::new(),
    });

    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut interrupted = false;

    loop {
        buf.clear();
        tokio::select! {
            res = reader.read_until(b'\n', &mut buf) => {
                match res {
                    Ok(0) => break, // stdin EOF -> drain in-flight requests then exit
                    Ok(_) => {
                        let line_cow = String::from_utf8_lossy(&buf);
                        let trimmed = line_cow.trim();
                        if !trimmed.is_empty() {
                            match serde_json::from_str::<Value>(trimmed) {
                                Ok(msg) => {
                                    // Handle notifications/cancelled synchronously in read order so it
                                    // can never race ahead of a preceding tools/call or get lost during cold boot.
                                    let is_notification = msg.get("id").map_or(true, Value::is_null);
                                    if is_notification {
                                        if msg.get("method").and_then(Value::as_str) == Some("notifications/cancelled") {
                                            if let Some(req_id) = msg.get("params").and_then(|p| p.get("requestId")) {
                                                let key = req_id_key(req_id);
                                                let reason = msg
                                                    .get("params")
                                                    .and_then(|p| p.get("reason"))
                                                    .and_then(Value::as_str)
                                                    .map(String::from);
                                                let active_target = {
                                                    let mut reg = state.cancel_reg.lock().unwrap();
                                                    if let Some(&target) = reg.active.get(&key) {
                                                        Some(target)
                                                    } else {
                                                        if reg.early_cancelled.len() > 1024 {
                                                            reg.early_cancelled.clear();
                                                        }
                                                        reg.early_cancelled.insert(key, reason.clone());
                                                        None
                                                    }
                                                };
                                                if let Some((gen_id, uid)) = active_target {
                                                    let cold_c = Arc::clone(&state.cold);
                                                    tokio::spawn(async move {
                                                        cold_c.forward_cancel(gen_id, uid, reason.as_deref()).await;
                                                    });
                                                }
                                            }
                                        }
                                    } else {
                                        let st = Arc::clone(&state);
                                        st.in_flight_requests.fetch_add(1, Ordering::AcqRel);
                                        tokio::spawn(async move {
                                            handle_request(Arc::clone(&st), msg).await;
                                            if st.in_flight_requests.fetch_sub(1, Ordering::AcqRel) == 1 {
                                                st.in_flight_zero.notify_waiters();
                                            }
                                        });
                                    }
                                }
                                Err(e) => {
                                    eprintln!("[napcat-mcp] invalid json-rpc line: {e}");
                                }
                            }
                        }
                        if buf.capacity() > 65_536 {
                            buf.shrink_to(8_192);
                        }
                    }
                    Err(e) => {
                        eprintln!("[napcat-mcp] stdin read error: {e}");
                        break;
                    }
                }
            }
            _ = tokio::signal::ctrl_c() => {
                interrupted = true;
                break;
            }
        }
    }

    // Standard lost-wakeup-free Tokio Notify drain before shutting down cold bridge
    if !interrupted {
        let drain = async {
            loop {
                let notified = state.in_flight_zero.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if state.in_flight_requests.load(Ordering::Acquire) == 0 {
                    break;
                }
                notified.await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), drain).await;
    }

    cold.shutdown().await;
    // Acquire stdout lock before process exit so no concurrent write leaves a half-frame
    let _out_guard = state.stdout.lock().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_static_tools_schema_count_and_names() {
        let v: Value = serde_json::from_str(STATIC_TOOLS_JSON).expect("valid tools_schema.json");
        let arr = v.as_array().expect("tools array");
        assert_eq!(arr.len(), 37);
        assert!(arr.iter().any(|t| t["name"] == "napcat_status"));
        assert!(arr.iter().any(|t| t["name"] == "napcat_owner_events_read"));
        assert!(arr.iter().any(|t| t["name"] == "napcat_owner_window_events_read"));
        assert!(arr.iter().any(|t| t["name"] == "napcat_send_configured_chat_file"));
    }

    #[test]
    fn test_protocol_negotiation() {
        assert_eq!(negotiate_protocol_version(Some("2025-03-26")), "2025-03-26");
        assert_eq!(negotiate_protocol_version(Some("2024-11-05")), "2024-11-05");
        assert_eq!(negotiate_protocol_version(Some("9999-01-01")), "2025-11-25");
        assert_eq!(negotiate_protocol_version(None), "2025-11-25");
    }
}
