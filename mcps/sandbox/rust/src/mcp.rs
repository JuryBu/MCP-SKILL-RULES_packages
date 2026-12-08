use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{SERVER_NAME, SERVER_VERSION};

static SCHEMA_SNAPSHOT_RAW: &str = include_str!("../assets/schema-snapshot.json");

#[derive(Debug, Clone)]
pub struct StaticCatalog {
    pub tools: Vec<Value>,
    pub resources: Vec<Value>,
    pub guide_contents: Value,
}

pub static CATALOG: Lazy<StaticCatalog> = Lazy::new(|| {
    let parsed: Value = serde_json::from_str(SCHEMA_SNAPSHOT_RAW)
        .expect("embedded schema-snapshot.json must be valid JSON");
    let tools = parsed
        .get("tools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let resources = parsed
        .get("resources")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let guide_contents = parsed
        .get("guide")
        .cloned()
        .unwrap_or_else(|| json!({ "contents": [] }));
    StaticCatalog {
        tools,
        resources,
        guide_contents,
    }
});

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    #[allow(dead_code)]
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// MCP Tool 调用结果。
/// 严格遵循 2026-12-04 全 MCP 通用错误处理规范：
/// 常规业务错误（参数无效、权限不足、命令非零退出、接纳超时等）在工具内部捕获并以脱敏可读
/// Markdown + `structuredContent: { ok: false, error: {...} }` 表达，**不再打协议层 `isError: true`**。
#[derive(Debug, Clone)]
pub struct ToolCallOutput {
    pub text: String,
    pub structured: Option<Value>,
}

impl ToolCallOutput {
    pub fn ok(text: impl Into<String>, structured: Option<Value>) -> Self {
        Self {
            text: text.into(),
            structured,
        }
    }

    pub fn business_error(
        code: &str,
        message: impl Into<String>,
        retryable: bool,
        hint: Option<&str>,
        extra: Option<Value>,
    ) -> Self {
        let msg = message.into();
        let mut md = format!("❌ 错误 (`{code}`): {msg}");
        if let Some(h) = hint {
            if !h.trim().is_empty() {
                md.push_str(&format!("\n💡 建议: {h}"));
            }
        }
        let mut err_obj = json!({
            "code": code,
            "message": msg,
            "retryable": retryable,
        });
        if let Some(h) = hint {
            err_obj["hint"] = json!(h);
        }
        let mut sc = json!({
            "ok": false,
            "error": err_obj,
        });
        if let Some(Value::Object(map)) = extra {
            if let Some(dst) = sc.as_object_mut() {
                for (k, v) in map {
                    dst.insert(k, v);
                }
            }
        }
        Self {
            text: md,
            structured: Some(sc),
        }
    }

    pub fn into_mcp_result(self) -> Value {
        let mut obj = json!({
            "content": [{ "type": "text", "text": self.text }],
        });
        if let Some(sc) = self.structured {
            obj["structuredContent"] = sc;
        }
        obj
    }
}

pub fn handle_initialize(params: &Value) -> Value {
    let protocol_version = params
        .get("protocolVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("2024-11-05");
    json!({
        "protocolVersion": protocol_version,
        "capabilities": {
            "tools": { "listChanged": true },
            "resources": { "listChanged": true }
        },
        "serverInfo": {
            "name": SERVER_NAME,
            "version": SERVER_VERSION
        }
    })
}

pub fn handle_tools_list() -> Value {
    json!({ "tools": CATALOG.tools })
}

pub fn handle_resources_list() -> Value {
    json!({ "resources": CATALOG.resources })
}

pub fn handle_resources_read(params: &Value) -> Result<Value, JsonRpcError> {
    let uri = params
        .get("uri")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if uri == "sandbox://guide" {
        return Ok(CATALOG.guide_contents.clone());
    }
    Err(JsonRpcError {
        code: -32602,
        message: format!("Unknown resource URI: {uri}"),
        data: None,
    })
}

pub fn ok_response(id: Value, result: Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    }
}

pub fn err_response(id: Value, code: i64, message: impl Into<String>) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcError {
            code,
            message: message.into(),
            data: None,
        }),
    }
}
