//! Sandbox 工具统一路由表与公开 handler 分发入口（由主线唯一维护）。

pub mod agent_direct;
pub mod batch;
pub mod codex;
pub mod exec;
pub mod launch;
pub mod read;
pub mod session;
pub mod smart_search;
pub mod status;

use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;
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
    pub received_at: Instant,
    pub received_at_ms: u64,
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

/// 仅针对 `sandbox_opencode` 的轻量前置 `ownerId` 校验（对齐 `src/opencode/contract.ts:6,41`）。
/// 缺参、空串、非字符串、`global`、含控制字符或超 256 UTF-16 码元时直接返回中文 `INVALID_PARAMS` 业务错，
/// 避免白白拉起 Node 冷进程或落入 MCP SDK 英文 `-32602` 堆栈；合法值不作修改原样转发，不影响其他 11 个工具。
pub(crate) fn validate_opencode_owner_id(arguments: &Value) -> Option<ToolCallOutput> {
    const HINT: &str = "ownerId 仅用于本机协作防串单（不是身份认证），创建、查询（status）、续聊和取消须沿用当前对话的同一稳定值；本次未启动 OpenCode，也未提交给模型。";
    let raw = match arguments.as_object().and_then(|obj| obj.get("ownerId")) {
        Some(Value::String(s)) => s.as_str(),
        _ => {
            return Some(ToolCallOutput::business_error(
                "INVALID_PARAMS",
                "缺少必填参数 ownerId：请填写当前对话的稳定 ownerId（非空字符串，不能填 global）。",
                false,
                Some(HINT),
                None,
            ));
        }
    };
    let trimmed = raw.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
    if trimmed.is_empty() {
        return Some(ToolCallOutput::business_error(
            "INVALID_PARAMS",
            "参数 ownerId 不能为空白：请填写当前对话的稳定 ownerId（不能填 global）。",
            false,
            Some(HINT),
            None,
        ));
    }
    if trimmed == "global" {
        return Some(ToolCallOutput::business_error(
            "INVALID_PARAMS",
            "参数 ownerId 不能填 global：请填写当前对话的稳定 ownerId。",
            false,
            Some(HINT),
            None,
        ));
    }
    if trimmed.encode_utf16().count() > 256
        || trimmed
            .chars()
            .any(|c| matches!(c as u32, 0x00..=0x1f | 0x7f))
    {
        return Some(ToolCallOutput::business_error(
            "INVALID_PARAMS",
            "参数 ownerId 格式无效：须为 1–256 字符且不含控制字符，请使用当前对话的稳定 ownerId。",
            false,
            Some("检查本次参数；这条要求未启动 OpenCode，也没有提交给模型。"),
            None,
        ));
    }
    None
}

/// 将冷桥返回的原始 MCP 响应规范化为 12-04 通用错误口径（常规业务错误不打协议层 `isError: true`）。
pub(crate) fn normalize_cold_bridge_result(tool_name: &str, result: Value) -> ToolCallOutput {
    let mut display = result["content"]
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
                m.get("ok").and_then(Value::as_bool) != Some(false)
                    && !m.contains_key("error")
                    && (m.get("ok").and_then(Value::as_bool) == Some(true)
                        || m.contains_key("data")
                        || m.contains_key("presentation"))
            });
    let looks_like_error_text = display.trim_start().starts_with('❌');
    if result["isError"] == true || (structured.is_none() && looks_like_error_text) {
        let is_opencode_sdk_param_err = tool_name == "sandbox_opencode"
            && structured.is_none()
            && display.contains("Input validation error");
        let mut fields = structured
            .take()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        fields.insert("ok".into(), json!(false));
        if is_opencode_sdk_param_err {
            let hint = "请核对 OpenCode 参数（必填稳定 ownerId，不能填 global；新任务需绝对路径 cwd、model 与 prompt；status/cancel 需原 taskId 或 requestId 二选一）；这条要求没有提交给模型。";
            let sanitized_detail = crate::cold_bridge::sanitize_diagnostic_text(&display, 400);
            fields.entry("error").or_insert_with(|| {
                json!({
                    "code": "INVALID_PARAMS",
                    "message": "OpenCode 参数校验未通过，请检查字段名与类型。",
                    "hint": hint,
                    "detail": sanitized_detail,
                    "retryable": false
                })
            });
            display = format!(
                "❌ 错误 (`INVALID_PARAMS`): OpenCode 参数校验未通过，请检查字段名与类型。\n💡 建议: {hint}\n原始校验细节: {sanitized_detail}"
            );
        } else {
            fields.entry("error").or_insert_with(|| {
                json!({
                    "code": "cold_tool_failed",
                    "message": "按需工具未完成，请查看返回说明。"
                })
            });
        }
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
    received_at: Instant,
    received_at_ms: u64,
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
        received_at,
        received_at_ms,
    };

    match name {
        "sandbox_exec" => exec::handle(ctx, arguments, &call_ctx).await,
        "sandbox_read" => read::handle(ctx, arguments, &call_ctx).await,
        "sandbox_batch" => batch::handle(ctx, arguments, &call_ctx).await,
        "sandbox_session" => ctx.session_manager.handle(arguments, &call_ctx).await,
        "sandbox_status" => status::handle(ctx, arguments, &call_ctx).await,
        "sandbox_launch" => ctx.launch_manager.handle(arguments, &call_ctx.owner_id).await,
        "sandbox_codex" => ctx.codex_manager.handle(arguments, &call_ctx).await,
        "smart_search" => smart_search::handle(ctx, arguments, &call_ctx).await,
        "sandbox_council" | "sandbox_grok" => {
            call_cold_bridge(ctx, name, arguments, &call_ctx).await
        }
        "sandbox_agent" => {
            match agent_direct::try_handle(ctx, &arguments, &call_ctx).await {
                agent_direct::DirectOutcome::Handled(output) => output,
                agent_direct::DirectOutcome::FallbackToColdBridge => {
                    call_cold_bridge(ctx, name, arguments, &call_ctx).await
                }
            }
        }
        "sandbox_opencode" => {
            if let Some(err) = validate_opencode_owner_id(&arguments) {
                err
            } else {
                call_cold_bridge(ctx, name, arguments, &call_ctx).await
            }
        }
        _ => {
            let tool_count = crate::mcp::CATALOG.tools.len();
            let hint = format!("请通过 tools/list 查询当前可用的 {tool_count} 个 Sandbox 工具");
            ToolCallOutput::business_error(
                "unknown_tool",
                format!("未知的工具名称: {name}"),
                false,
                Some(&hint),
                None,
            )
        }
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

    #[test]
    fn cold_bridge_opencode_preserves_text_mirror_and_strips_is_error() {
        let ok_raw = json!({
            "content": [{ "type": "text", "text": "OpenCode 完成回复（第 1 页）" }],
            "structuredContent": {
                "ok": true,
                "taskId": "oc-11111111-1111-4111-8111-111111111111",
                "sessionId": "ses_demo",
                "mode": "read",
                "truncated": true,
                "responseOffset": 0,
                "nextResponseOffset": 6000
            }
        });
        let ok_out = normalize_cold_bridge_result("sandbox_opencode", ok_raw).into_mcp_result();
        assert!(ok_out.get("isError").is_none());
        assert_eq!(ok_out["structuredContent"]["ok"], json!(true));
        assert_eq!(ok_out["structuredContent"]["truncated"], json!(true));
        assert_eq!(ok_out["structuredContent"]["responseOffset"], json!(0));
        assert_eq!(ok_out["structuredContent"]["nextResponseOffset"], json!(6000));
        assert_eq!(
            ok_out["structuredContent"]["text"],
            json!("OpenCode 完成回复（第 1 页）")
        );

        let err_raw = json!({
            "isError": true,
            "content": [{ "type": "text", "text": "❌ OpenCode 未确认 Google AI Ultra 订阅资格（OpenCode HTTP 402）" }],
            "structuredContent": {
                "ok": false,
                "taskId": "oc-22222222-2222-4222-8222-222222222222",
                "state": "failed",
                "responseOffset": 0,
                "nextResponseOffset": null,
                "error": {
                    "code": "OPENCODE_PLAN",
                    "message": "OpenCode 未确认 Google AI Ultra 订阅资格（OpenCode HTTP 402）",
                    "hint": "请核对订阅账号；已经登录时，检查 Google AI Studio 是否要求验证账号。",
                    "retryable": false
                }
            }
        });
        let err_out = normalize_cold_bridge_result("sandbox_opencode", err_raw).into_mcp_result();
        assert!(err_out.get("isError").is_none());
        assert_eq!(err_out["structuredContent"]["ok"], json!(false));
        assert_eq!(
            err_out["structuredContent"]["taskId"],
            json!("oc-22222222-2222-4222-8222-222222222222")
        );
        assert_eq!(
            err_out["structuredContent"]["error"]["code"],
            json!("OPENCODE_PLAN")
        );
        assert_eq!(
            err_out["structuredContent"]["error"]["hint"],
            json!("请核对订阅账号；已经登录时，检查 Google AI Studio 是否要求验证账号。")
        );
        assert!(err_out["structuredContent"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("402")));
    }

    #[test]
    fn opencode_owner_id_guard_gives_chinese_guidance_and_allows_valid_values() {
        for (label, args, expect_substr) in [
            ("missing", json!({ "cwd": "C:/proj", "prompt": "hi" }), "缺少必填参数 ownerId"),
            ("non_object", json!(null), "缺少必填参数 ownerId"),
            ("non_string", json!({ "ownerId": 123 }), "缺少必填参数 ownerId"),
            ("blank", json!({ "ownerId": "   \t\n " }), "不能为空白"),
            ("bom_only", json!({ "ownerId": "\u{feff}  \u{feff}" }), "不能为空白"),
            ("global", json!({ "ownerId": "global" }), "不能填 global"),
            ("global_bom", json!({ "ownerId": "\u{feff}global" }), "不能填 global"),
            ("global_trimmed", json!({ "ownerId": "  global  " }), "不能填 global"),
            ("ctrl_char", json!({ "ownerId": "conv\u{0000}1" }), "格式无效"),
            ("too_long", json!({ "ownerId": "a".repeat(257) }), "格式无效"),
        ] {
            let out = validate_opencode_owner_id(&args)
                .unwrap_or_else(|| panic!("case {label} should be rejected"))
                .into_mcp_result();
            assert!(out.get("isError").is_none(), "case {label} must not set protocol isError");
            assert_eq!(out["structuredContent"]["ok"], json!(false));
            assert_eq!(out["structuredContent"]["error"]["code"], json!("INVALID_PARAMS"));
            assert_eq!(out["structuredContent"]["error"]["retryable"], json!(false));
            let text = out["content"][0]["text"].as_str().unwrap_or("");
            assert!(text.contains(expect_substr), "case {label} missing '{expect_substr}' in: {text}");
            assert!(text.contains("未启动 OpenCode"), "case {label} should reassure not started: {text}");
            assert_eq!(out["structuredContent"]["text"].as_str(), Some(text));
        }

        // 合法 ownerId（含边界 256 码元、带首尾空格、中文）均放行且原样透传
        for valid in [
            json!({ "ownerId": "conv-123" }),
            json!({ "ownerId": "  conv-trim-ok  " }),
            json!({ "ownerId": "对话-01" }),
            json!({ "ownerId": "a".repeat(256) }),
        ] {
            assert!(
                validate_opencode_owner_id(&valid).is_none(),
                "valid ownerId must pass: {valid}"
            );
        }
    }

    #[test]
    fn cold_bridge_opencode_sdk_validation_error_gets_chinese_invalid_params() {
        let raw = json!({
            "isError": true,
            "content": [{
                "type": "text",
                "text": "MCP error -32602: Input validation error: Invalid arguments for tool sandbox_opencode: [{\"path\":[\"waitSeconds\"]}] sk-leaked-secret-999"
            }]
        });
        let out = normalize_cold_bridge_result("sandbox_opencode", raw.clone()).into_mcp_result();
        assert!(out.get("isError").is_none());
        assert_eq!(out["structuredContent"]["ok"], json!(false));
        assert_eq!(out["structuredContent"]["error"]["code"], json!("INVALID_PARAMS"));
        assert!(out["structuredContent"]["error"]["hint"]
            .as_str()
            .is_some_and(|s| s.contains("ownerId") && s.contains("requestId")));
        let text = out["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.contains("参数校验未通过"));
        assert!(text.contains("waitSeconds"));
        assert!(!text.contains("sk-leaked-secret-999"), "SDK validation detail must be sanitized: {text}");

        // 其他冷桥工具（如 sandbox_council）仍保持既有 cold_tool_failed，不改行为
        let other = normalize_cold_bridge_result("sandbox_council", raw).into_mcp_result();
        assert_eq!(other["structuredContent"]["error"]["code"], json!("cold_tool_failed"));
    }

    #[test]
    fn cold_bridge_presentation_with_business_error_still_mirrors_text() {
        let raw = json!({
            "content": [{ "type": "text", "text": "❌ Agent 调用失败：额度不足" }],
            "structuredContent": {
                "ok": false,
                "presentation": { "kind": "error" },
                "error": { "code": "quota_exceeded", "message": "额度不足" }
            }
        });
        let out = normalize_cold_bridge_result("sandbox_agent", raw).into_mcp_result();
        assert!(out.get("isError").is_none());
        assert_eq!(out["structuredContent"]["ok"], json!(false));
        assert!(out["structuredContent"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("额度不足")));
    }
}
