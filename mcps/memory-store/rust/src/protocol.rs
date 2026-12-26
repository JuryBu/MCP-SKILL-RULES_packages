use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use crate::codex_list_ro::{
    is_likely_native_codex_list, try_codex_conversation_list, CodexReadOnlyCache,
};
use crate::node_worker::{NodeWorkerSupervisor, WorkerCallError};
use crate::query_ro::{
    is_likely_native_ro, try_memory_query, try_memory_read, try_memory_stats, ReadOnlyOutcome,
};
use crate::store_ro::ReadOnlyStore;

#[derive(Debug, Clone, Deserialize)]
pub struct ToolsContractSnapshot {
    pub version: String,
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone)]
pub struct McpContract {
    pub version: String,
    pub tools: Value,
    pub guide_text: String,
    pub contract_dir: PathBuf,
}

impl McpContract {
    pub fn load(node_entry: &Path) -> io::Result<Self> {
        let dir = resolve_contract_dir(node_entry)?;
        let tools_path = dir.join("tools-list-snapshot.json");
        let guide_path = dir.join("guide-text.txt");

        let tools_raw = fs::read_to_string(&tools_path)?;
        let parsed: ToolsContractSnapshot = serde_json::from_str(&tools_raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("invalid tools-list-snapshot.json: {e}")))?;
        let guide_text = fs::read_to_string(&guide_path)?;

        Ok(Self {
            version: parsed.version,
            tools: Value::Array(parsed.tools),
            guide_text,
            contract_dir: dir,
        })
    }
}

fn resolve_contract_dir(node_entry: &Path) -> io::Result<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = env::var("MEMORY_STORE_CONTRACT_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    let mut is_standalone_release = false;
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            is_standalone_release = exe_dir.join("dist").join("index.js").is_file();
            candidates.push(exe_dir.join("mcp-contract"));
            candidates.push(exe_dir.join("dist").join("mcp-contract"));
            if !is_standalone_release {
                // 仅在开发目录（如 rust/target/{debug,release}）向上回溯 3 层找 dist/mcp-contract，
                // 独立 release 目录若缺包内快照直接报错，绝不误捞外层旧快照
                let mut cur = exe_dir.parent();
                for _ in 0..3 {
                    if let Some(dir) = cur {
                        candidates.push(dir.join("dist").join("mcp-contract"));
                        candidates.push(dir.join("mcp-contract"));
                        cur = dir.parent();
                    } else {
                        break;
                    }
                }
            }
        }
    }
    if let Some(entry_parent) = node_entry.parent() {
        candidates.push(entry_parent.join("mcp-contract"));
        if let Some(grandparent) = entry_parent.parent() {
            candidates.push(grandparent.join("mcp-contract"));
            candidates.push(grandparent.join("dist").join("mcp-contract"));
        }
    }
    if !is_standalone_release {
        if let Ok(cwd) = env::current_dir() {
            candidates.push(cwd.join("dist").join("mcp-contract"));
            candidates.push(cwd.join("mcp-contract"));
        }
    }

    for dir in candidates {
        if dir.join("tools-list-snapshot.json").is_file() && dir.join("guide-text.txt").is_file() {
            return Ok(dir);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "cannot locate mcp-contract/{tools-list-snapshot.json,guide-text.txt}; set MEMORY_STORE_CONTRACT_DIR",
    ))
}

/// 逐字对齐 `src/lifecycle.ts:43-49` 的自动 Record 宿主开关判定。
pub fn is_record_auto_update_enabled_for_host() -> bool {
    if env::var("MEMORY_STORE_AUTO_RECORD").ok().as_deref() == Some("0") {
        return false;
    }
    if env::var("CODEX_MCP_WRAPPER").ok().as_deref() == Some("1")
        && env::var("MEMORY_STORE_CODEX_AUTO_RECORD").ok().as_deref() != Some("1")
    {
        return false;
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolRequestClass {
    Light,
    Mixed,
    AutoBackground,
    Control,
}

impl ToolRequestClass {
    fn as_str(&self) -> &'static str {
        match self {
            ToolRequestClass::Light => "light",
            ToolRequestClass::Mixed => "mixed",
            ToolRequestClass::AutoBackground => "auto-background",
            ToolRequestClass::Control => "control",
        }
    }
}

pub fn classify_tool_request(name: &str, args: &Value) -> ToolRequestClass {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match name {
        "background_task_status" | "background_task_cancel" => ToolRequestClass::Control,
        "memory_read" | "memory_delete" => ToolRequestClass::Light,
        "memory_write" | "memory_update" | "memory_batch" => ToolRequestClass::Mixed,
        "memory_stats" => {
            if action == "enhance" {
                ToolRequestClass::Mixed
            } else {
                ToolRequestClass::Light
            }
        }
        "memory_query" => {
            let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("auto");
            let has_query = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            if has_query && (mode == "auto" || mode == "smart") {
                ToolRequestClass::Mixed
            } else {
                ToolRequestClass::Light
            }
        }
        "record_manage" => {
            if action == "task_status" || action == "cancel" {
                ToolRequestClass::Control
            } else if matches!(action, "update" | "batch_update" | "bulk_update") {
                ToolRequestClass::AutoBackground
            } else if matches!(action, "search" | "guide") {
                ToolRequestClass::Mixed
            } else {
                ToolRequestClass::Light
            }
        }
        "conversation_golden_extract" => {
            if args.get("taskId").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
                ToolRequestClass::Control
            } else {
                ToolRequestClass::AutoBackground
            }
        }
        "stage_guard" => {
            let has_task_id = args.get("taskId").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
            if action == "status" || action == "cancel" || (action == "check" && has_task_id) {
                ToolRequestClass::Control
            } else if action == "check" {
                ToolRequestClass::Mixed
            } else {
                ToolRequestClass::Light
            }
        }
        "conversation_read_original" => {
            if matches!(
                action,
                "prepare_status"
                    | "prepare_cancel"
                    | "search_all_status"
                    | "search_all_cancel"
                    | "deep_locate_status"
                    | "deep_locate_cancel"
            ) {
                ToolRequestClass::Control
            } else if action == "deep_locate" {
                ToolRequestClass::AutoBackground
            } else if action == "export"
                && args.get("exportBatch").and_then(|v| v.as_bool()) == Some(true)
            {
                ToolRequestClass::AutoBackground
            } else {
                ToolRequestClass::Mixed
            }
        }
        _ => ToolRequestClass::Mixed,
    }
}

pub struct ConcurrencyGate {
    light: Arc<Semaphore>,
    light_limit: usize,
    mixed: Arc<Semaphore>,
    mixed_limit: usize,
    queue_timeout_ms: u64,
}

impl ConcurrencyGate {
    pub fn from_env() -> Self {
        let explicit_light = env_usize_opt(&["MEMORY_STORE_TOOL_LIGHT_LIMIT", "MEMORY_STORE_LIGHT_CONCURRENCY"]);
        let explicit_mixed = env_usize_opt(&["MEMORY_STORE_TOOL_MIXED_LIMIT", "MEMORY_STORE_MIXED_CONCURRENCY"]);
        let native_ro_override = env_usize_opt(&["MEMORY_STORE_NATIVE_RO_CONCURRENCY"]);
        let (light_limit, mixed_limit) = resolve_gate_limits(explicit_light, explicit_mixed, native_ro_override);
        let queue_timeout_ms = env_usize(&["MEMORY_STORE_TOOL_QUEUE_TIMEOUT_MS", "MEMORY_STORE_QUEUE_TIMEOUT_MS"], 30_000) as u64;
        Self {
            light: Arc::new(Semaphore::new(light_limit)),
            light_limit,
            mixed: Arc::new(Semaphore::new(mixed_limit)),
            mixed_limit,
            queue_timeout_ms,
        }
    }
}

/// 纯 Rust 0-Node 只读通道默认有界放宽至 light=16 / mixed=12，
/// 显式设置 MEMORY_STORE_TOOL_{LIGHT,MIXED}_LIMIT 时严格服从人工/测试限流。
fn resolve_gate_limits(
    explicit_light: Option<usize>,
    explicit_mixed: Option<usize>,
    native_ro_override: Option<usize>,
) -> (usize, usize) {
    let light_limit = explicit_light.unwrap_or_else(|| native_ro_override.unwrap_or(16).max(8));
    let mixed_limit = explicit_mixed.unwrap_or_else(|| native_ro_override.unwrap_or(12));
    (light_limit, mixed_limit)
}

fn env_usize_opt(names: &[&str]) -> Option<usize> {
    for name in names {
        if let Ok(raw) = env::var(name) {
            if let Ok(v) = raw.trim().parse::<usize>() {
                if v > 0 {
                    return Some(v);
                }
            }
        }
    }
    None
}

fn env_usize(names: &[&str], fallback: usize) -> usize {
    env_usize_opt(names).unwrap_or(fallback)
}

pub struct McpApp {
    pub contract: McpContract,
    pub store: Arc<ReadOnlyStore>,
    pub codex_cache: Arc<CodexReadOnlyCache>,
    pub worker: Arc<NodeWorkerSupervisor>,
    pub gate: ConcurrencyGate,
}

impl McpApp {
    pub async fn handle_rpc_message(&self, msg: Value) -> Option<Value> {
        let id = msg.get("id").cloned();
        let Some(method) = msg.get("method").and_then(|v| v.as_str()) else {
            return None;
        };

        // 无 id 属于 JSON-RPC Notification（例如 notifications/initialized），不回包
        let Some(req_id) = id else {
            return None;
        };

        // 公共入口严禁转发任何受管 Node 内部控制方法
        if method.starts_with("memory-store/") {
            return Some(json_rpc_error(
                req_id,
                -32601,
                format!("Method not found: {method}"),
                None,
            ));
        }

        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        // 供 Rust Broker 关 stdin 前无损核验排空：仅当注入了非空 MEMORY_STORE_BROKER_CONTROL_TOKEN 且入参 token 精确匹配时才响应；
        // 否则按未知方法返回 -32601（对普通客户端完全不可见）
        if method == "broker/canShutdown" {
            let expected = env::var("MEMORY_STORE_BROKER_CONTROL_TOKEN")
                .ok()
                .filter(|s| !s.is_empty());
            let supplied = params.get("token").and_then(|v| v.as_str());
            if expected.is_some() && expected.as_deref() == supplied {
                let probe = self.worker.probe_can_shutdown().await;
                return Some(json_rpc_result(req_id, probe));
            }
            return Some(json_rpc_error(
                req_id,
                -32601,
                format!("Method not found: {method}"),
                None,
            ));
        }

        match method {
            "initialize" => {
                let client_proto = params
                    .get("protocolVersion")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("2024-11-05");
                Some(json_rpc_result(
                    req_id,
                    json!({
                        "protocolVersion": client_proto,
                        "capabilities": {
                            "tools": { "listChanged": true },
                            "resources": { "listChanged": true }
                        },
                        "serverInfo": {
                            "name": "memory-store-mcp-server",
                            "version": self.contract.version,
                        }
                    }),
                ))
            }
            "ping" => Some(json_rpc_result(req_id, json!({}))),
            "tools/list" => Some(json_rpc_result(
                req_id,
                json!({ "tools": self.contract.tools }),
            )),
            "resources/list" => Some(json_rpc_result(
                req_id,
                json!({
                    "resources": [{
                        "uri": "memory-store://guide",
                        "name": "guide",
                        "description": "Memory Store MCP 完整使用指南",
                        "mimeType": "text/plain"
                    }]
                }),
            )),
            "resources/templates/list" => Some(json_rpc_result(
                req_id,
                json!({ "resourceTemplates": [] }),
            )),
            "resources/read" => {
                let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                if uri == "memory-store://guide" {
                    Some(json_rpc_result(
                        req_id,
                        json!({
                            "contents": [{
                                "uri": "memory-store://guide",
                                "mimeType": "text/plain",
                                "text": self.contract.guide_text,
                            }]
                        }),
                    ))
                } else {
                    Some(json_rpc_error(
                        req_id,
                        -32002,
                        format!("Resource not found: {uri}"),
                        Some(json!({ "uri": uri })),
                    ))
                }
            }
            "tools/call" => {
                let Some(tool_name) = params.get("name").and_then(|v| v.as_str()) else {
                    return Some(json_rpc_error(
                        req_id,
                        -32602,
                        "Missing tool name".to_string(),
                        None,
                    ));
                };
                let arguments = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                let received_at =
                    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                let total_start = Instant::now();
                let request_id = uuid::Uuid::new_v4().to_string();
                let req_class = classify_tool_request(tool_name, &arguments);

                let res = self.dispatch_tool_call(tool_name, arguments).await;
                match res {
                    Ok(val) => Some(json_rpc_result(req_id, val)),
                    Err(WorkerCallError::JsonRpcError {
                        code,
                        message,
                        data,
                    }) => Some(json_rpc_error(req_id, code, message, data)),
                    Err(WorkerCallError::DrainingNotAccepted { .. }) => {
                        let mut resp = json!({
                            "isError": true,
                            "content": [{
                                "type": "text",
                                "text": format!("❌ {tool_name} 失败\n📋 错误: Node Worker 正在排空且重试后仍未受理\n🏷 分类: unknown\n🔁 可重试: 是\n💡 建议: 请稍后重试本次调用。")
                            }]
                        });
                        attach_tool_timing(
                            &mut resp,
                            &request_id,
                            tool_name,
                            req_class,
                            &received_at,
                            Value::Null,
                            false,
                            0.0,
                            total_start.elapsed().as_secs_f64() * 1000.0,
                        );
                        Some(json_rpc_result(req_id, resp))
                    }
                    Err(WorkerCallError::UnknownOutcome(msg)) => {
                        let mut resp = json!({
                            "isError": true,
                            "content": [{
                                "type": "text",
                                "text": format!("❌ {tool_name} 失败\n📋 错误: {msg}\n🏷 分类: unknown\n🔁 可重试: 否\n💡 建议: 本次请求已派发但结果不明，未自动重发；请先核对原状态再决定是否重试。")
                            }]
                        });
                        attach_tool_timing(
                            &mut resp,
                            &request_id,
                            tool_name,
                            req_class,
                            &received_at,
                            Value::Null,
                            true,
                            total_start.elapsed().as_secs_f64() * 1000.0,
                            total_start.elapsed().as_secs_f64() * 1000.0,
                        );
                        Some(json_rpc_result(req_id, resp))
                    }
                }
            }
            _ => Some(json_rpc_error(
                req_id,
                -32601,
                format!("Method not found: {method}"),
                None,
            )),
        }
    }

    async fn dispatch_tool_call(
        &self,
        name: &str,
        arguments: Value,
    ) -> Result<Value, WorkerCallError> {
        // RAII 总在途计数器覆盖原生只读与委派 Node 全部请求，彻底消除 probe_can_shutdown TOCTOU
        let _total_guard = self.worker.enter_total_in_flight();

        // conversation_read_original 在 TS 入口显式 skipRecordAutoCheck=true，不触发自动 Record，全宿主均可享 M2 原生通道
        let can_native_ro = (!is_record_auto_update_enabled_for_host()
            && is_likely_native_ro(name, &arguments))
            || (name == "conversation_read_original"
                && is_likely_native_codex_list(&arguments));

        if can_native_ro {
            let received_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let total_start = Instant::now();
            let request_id = uuid::Uuid::new_v4().to_string();
            let req_class = classify_tool_request(name, &arguments);

            let (quota_json, permit_opt) = match req_class {
                ToolRequestClass::Light | ToolRequestClass::Mixed => {
                    let (sem, limit) = if req_class == ToolRequestClass::Light {
                        (&self.gate.light, self.gate.light_limit)
                    } else {
                        (&self.gate.mixed, self.gate.mixed_limit)
                    };
                    let active_before = limit.saturating_sub(sem.available_permits());
                    let wait_start = Instant::now();
                    let requested_deadline = arguments
                        .get("deadlineMs")
                        .and_then(|v| v.as_u64())
                        .filter(|&v| v > 0);
                    let timeout_ms = requested_deadline
                        .map(|d| d.min(self.gate.queue_timeout_ms))
                        .unwrap_or(self.gate.queue_timeout_ms);
                    match tokio::time::timeout(
                        Duration::from_millis(timeout_ms),
                        sem.clone().acquire_owned(),
                    )
                    .await
                    {
                        Ok(Ok(permit)) => {
                            let wait_ms = wait_start.elapsed().as_secs_f64() * 1000.0;
                            (
                                json!({
                                    "waitMs": wait_ms,
                                    "limit": limit,
                                    "activeBefore": active_before,
                                    "pendingBefore": 0,
                                    "acquired": true
                                }),
                                Some(permit),
                            )
                        }
                        _ => {
                            let action_suffix = arguments
                                .get("action")
                                .and_then(|v| v.as_str())
                                .map(|a| format!(".{a}"))
                                .unwrap_or_default();
                            let secs = (timeout_ms + 999) / 1000;
                            let busy_text = format!(
                                "⚠️ busy: {name}{action_suffix} 排队超过 {secs}s，当前 {} 队列繁忙\nretry later：请稍后重试，或缩小本次请求范围。",
                                req_class.as_str()
                            );
                            let mut resp = json!({
                                "content": [{ "type": "text", "text": busy_text }]
                            });
                            attach_tool_timing(
                                &mut resp,
                                &request_id,
                                name,
                                req_class,
                                &received_at,
                                json!({
                                    "waitMs": wait_start.elapsed().as_secs_f64() * 1000.0,
                                    "limit": limit,
                                    "activeBefore": active_before,
                                    "pendingBefore": 0,
                                    "acquired": false
                                }),
                                false,
                                0.0,
                                total_start.elapsed().as_secs_f64() * 1000.0,
                            );
                            return Ok(resp);
                        }
                    }
                }
                ToolRequestClass::AutoBackground | ToolRequestClass::Control => (Value::Null, None),
            };

            let store = self.store.clone();
            let codex_cache = self.codex_cache.clone();
            let args_clone = arguments.clone();
            let name_owned = name.to_string();
            let handler_start = Instant::now();
            let ro_outcome = tokio::task::spawn_blocking(move || match name_owned.as_str() {
                "memory_read" => try_memory_read(&store, &args_clone),
                "memory_query" => try_memory_query(&store, &args_clone),
                "memory_stats" => try_memory_stats(&store, &args_clone),
                "conversation_read_original" => {
                    try_codex_conversation_list(&codex_cache, &args_clone)
                }
                _ => ReadOnlyOutcome::DelegateToNode,
            })
            .await
            .unwrap_or(ReadOnlyOutcome::DelegateToNode);
            let handler_ms = handler_start.elapsed().as_secs_f64() * 1000.0;
            drop(permit_opt);

            if let ReadOnlyOutcome::Handled(mut resp) = ro_outcome {
                attach_tool_timing(
                    &mut resp,
                    &request_id,
                    name,
                    req_class,
                    &received_at,
                    quota_json,
                    true,
                    handler_ms,
                    total_start.elapsed().as_secs_f64() * 1000.0,
                );
                return Ok(resp);
            }
        }

        // 若是 memory_stats(gc)，同时先清空 Rust 侧内存缓存，再交由 Node 清理 Node 缓存与 temp/
        if name == "memory_stats"
            && arguments.get("action").and_then(|v| v.as_str()) == Some("gc")
        {
            let _ = self.store.clear_all_caches();
            self.codex_cache.clear();
        }

        self.worker.call_tool(name, arguments).await
    }
}

#[allow(clippy::too_many_arguments)]
fn attach_tool_timing(
    response: &mut Value,
    request_id: &str,
    tool: &str,
    req_class: ToolRequestClass,
    received_at: &str,
    quota: Value,
    handler_started: bool,
    handler_ms: f64,
    total_ms: f64,
) {
    let Some(obj) = response.as_object_mut() else {
        return;
    };
    let completed_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let bypass = match req_class {
        ToolRequestClass::Control => json!("control"),
        ToolRequestClass::AutoBackground => json!("auto-background"),
        _ => Value::Null,
    };
    let timing = json!({
        "version": 1,
        "requestId": request_id,
        "tool": tool,
        "requestClass": req_class.as_str(),
        "processId": std::process::id(),
        "receivedAt": received_at,
        "completedAt": completed_at,
        "quota": quota,
        "handlerStarted": handler_started,
        "handlerMs": handler_ms,
        "bypass": bypass,
        "totalMs": total_ms,
    });
    let meta = obj
        .entry("_meta".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Some(meta_obj) = meta.as_object_mut() {
        meta_obj.insert("memory-store/toolTiming".to_string(), timing);
    }
}

pub fn json_rpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

pub fn json_rpc_error(id: Value, code: i64, message: String, data: Option<Value>) -> Value {
    let mut err = serde_json::Map::new();
    err.insert("code".to_string(), json!(code));
    err.insert("message".to_string(), json!(message));
    if let Some(d) = data {
        err.insert("data".to_string(), d);
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": Value::Object(err),
    })
}

#[cfg(test)]
mod tests {
    use super::resolve_gate_limits;

    #[test]
    fn concurrency_gate_resolves_bounded_defaults_and_respects_explicit_env() {
        assert_eq!(resolve_gate_limits(None, None, None), (16, 12));
        assert_eq!(resolve_gate_limits(None, None, Some(6)), (8, 6));
        assert_eq!(resolve_gate_limits(Some(2), Some(1), Some(12)), (2, 1));
    }
}
