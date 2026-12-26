//! 10 工具统一路由表与公开 handler 分发入口（由主线唯一维护）。

pub mod batch;
pub mod codex;
pub mod exec;
pub mod launch;
pub mod session;
pub mod smart_search;
pub mod status;

use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::mpsc;

use crate::app::AppContext;
use crate::cold_bridge::ColdCallContext;
use crate::config::normalize_owner_id;
use crate::mcp::ToolCallOutput;

pub struct ToolCallContext {
    pub owner_id: String,
    pub meta: Option<Value>,
    pub cancelled: Arc<AtomicBool>,
    pub progress: Option<mpsc::Sender<Value>>,
}

impl ToolCallContext {
    pub fn cold_context(&self) -> ColdCallContext<'_> {
        ColdCallContext {
            owner_id: Some(self.owner_id.as_str()),
            meta: self.meta.clone(),
            cancelled: Some(self.cancelled.as_ref()),
            progress: self.progress.clone(),
        }
    }
}

/// 将冷桥返回的原始 MCP 响应规范化为 12-04 通用错误口径（常规业务错误不打协议层 `isError: true`）。
pub(crate) fn normalize_cold_bridge_result(tool_name: &str, result: Value) -> ToolCallOutput {
    let display = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut structured = result.get("structuredContent").cloned();
    let is_native_rpc_result = result["isError"] != true
        && structured
            .as_ref()
            .and_then(Value::as_object)
            .is_some_and(|m| {
                m.get("ok").and_then(Value::as_bool) == Some(true)
                    || m.contains_key("data")
                    || m.contains_key("presentation")
            });
    let looks_like_error_text = display.trim_start().starts_with('❌');
    if result["isError"] == true || (structured.is_none() && looks_like_error_text) {
        let mut fields = structured
            .take()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        fields.insert("ok".into(), json!(false));
        fields.entry("error").or_insert_with(|| {
            json!({
                "code": "cold_tool_failed",
                "message": "按需工具未完成，请查看返回说明。"
            })
        });
        structured = Some(Value::Object(fields));
    }
    let out = ToolCallOutput::ok(display, structured);
    // sandbox_agent / sandbox_grok 原生 RPC 响应的 structuredContent 本身即完整业务结果对象，
    // 避免再把 JSON 字符串重复镜像塞进 structuredContent.text；冷桥启动/崩溃故障仍照常镜像
    if is_native_rpc_result && matches!(tool_name, "sandbox_agent" | "sandbox_grok") {
        out.without_structured_text_mirror()
    } else {
        out
    }
}

/// 统一转发冷桥并将 MCP 响应规范化为 12-04 通用错误口径（常规业务错误不打协议层 `isError: true`）。
pub async fn call_cold_bridge(
    ctx: &Arc<AppContext>,
    tool_name: &str,
    arguments: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let result = ctx
        .cold_bridge
        .call(tool_name, arguments, call_ctx.cold_context())
        .await;
    normalize_cold_bridge_result(tool_name, result)
}

pub async fn dispatch_tool_call(
    ctx: &Arc<AppContext>,
    name: &str,
    arguments: Value,
    meta: Option<Value>,
    cancelled: Arc<AtomicBool>,
    progress: Option<mpsc::Sender<Value>>,
) -> ToolCallOutput {
    let explicit_owner = arguments.get("ownerId").and_then(|v| v.as_str());
    let session_id = meta
        .as_ref()
        .and_then(|m| m.get("sessionId"))
        .and_then(|v| v.as_str());
    let owner_id = normalize_owner_id(explicit_owner, session_id);
    let call_ctx = ToolCallContext {
        owner_id,
        meta,
        cancelled,
        progress,
    };

    match name {
        "sandbox_exec" => exec::handle(ctx, arguments, &call_ctx).await,
        "sandbox_batch" => batch::handle(ctx, arguments, &call_ctx).await,
        "sandbox_session" => ctx.session_manager.handle(arguments, &call_ctx).await,
        "sandbox_status" => status::handle(ctx, arguments, &call_ctx).await,
        "sandbox_launch" => ctx.launch_manager.handle(arguments, &call_ctx.owner_id).await,
        "sandbox_codex" => ctx.codex_manager.handle(arguments, &call_ctx).await,
        "smart_search" => smart_search::handle(ctx, arguments, &call_ctx).await,
        "sandbox_council" | "sandbox_agent" | "sandbox_grok" => {
            call_cold_bridge(ctx, name, arguments, &call_ctx).await
        }
        _ => ToolCallOutput::business_error(
            "unknown_tool",
            format!("未知的工具名称: {name}"),
            false,
            Some("请通过 tools/list 查询当前可用的 10 个 Sandbox 工具"),
            None,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_bridge_is_error_true_normalizes_without_protocol_flag() {
        let raw = json!({
            "isError": true,
            "content": [{ "type": "text", "text": "❌ 外部调用失败：参数缺失" }]
        });
        let out = normalize_cold_bridge_result("sandbox_council", raw).into_mcp_result();
        assert!(out.get("isError").is_none(), "protocol isError must be stripped: {out}");
        assert_eq!(out["structuredContent"]["ok"], json!(false));
        assert_eq!(out["structuredContent"]["error"]["code"], json!("cold_tool_failed"));
        assert!(out["structuredContent"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("参数缺失")));
    }

    #[test]
    fn cold_bridge_structured_business_error_preserves_custom_fields() {
        let raw = json!({
            "content": [{ "type": "text", "text": "❌ 错误 (`council_failed`): 主持模型未返回" }],
            "structuredContent": {
                "ok": false,
                "error": {
                    "code": "council_failed",
                    "message": "主持模型未返回",
                    "retryable": false
                }
            }
        });
        let out = normalize_cold_bridge_result("sandbox_council", raw).into_mcp_result();
        assert!(out.get("isError").is_none());
        assert_eq!(out["structuredContent"]["ok"], json!(false));
        assert_eq!(out["structuredContent"]["error"]["code"], json!("council_failed"));
        assert!(out["structuredContent"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("主持模型未返回")));
    }

    #[test]
    fn cold_bridge_native_agent_success_skips_redundant_text_mirror() {
        let raw = json!({
            "content": [{ "type": "text", "text": "Agent OK" }],
            "structuredContent": {
                "ok": true,
                "data": { "serverVersion": "1.21.7" }
            }
        });
        let out = normalize_cold_bridge_result("sandbox_agent", raw).into_mcp_result();
        assert!(out.get("isError").is_none());
        assert_eq!(out["structuredContent"]["ok"], json!(true));
        assert!(
            out["structuredContent"].get("text").is_none(),
            "native sandbox_agent success must not mirror text redundantly: {out}"
        );
    }
}
