use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub const BROKER_REQUEST_META_KEY: &str = "io.github.jurybu/broker";
pub const REQUEST_TIMEOUT_ERROR_CODE: i64 = -32001;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallBudget {
    pub timeout_ms: u64,
    pub timeout_source: String,
    pub deadline_owner: String,
    pub deadline_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatusSummary {
    pub generation: u64,
    pub connected: bool,
    pub pid: Option<u32>,
    pub last_activity_at: Option<String>,
}

pub fn should_track_backend_work(method: &str) -> bool {
    !method.eq_ignore_ascii_case("GET")
}

pub fn resolve_tool_call_budget(
    args: &Value,
    request_timeout_ms: u64,
    wait_timeout_cap_ms: u64,
    now_ms: i64,
) -> ToolCallBudget {
    let mut timeout_ms = request_timeout_ms;
    let mut timeout_source = "broker_default".to_string();
    let mut deadline_owner = "broker".to_string();

    let arg_timeout = args.get("timeout").and_then(Value::as_f64);
    let arg_wait_sec = args.get("waitSeconds").and_then(Value::as_f64);

    if arg_timeout == Some(0.0) {
        timeout_ms = wait_timeout_cap_ms;
        timeout_source = "caller_no_execution_timeout".to_string();
    } else if let Some(wait_sec) = arg_wait_sec.filter(|v| v.is_finite() && *v > 0.0) {
        let requested = ((wait_sec * 1000.0) + 15000.0).floor() as u64;
        let requested_clamped_min = requested.max(request_timeout_ms);
        timeout_ms = requested_clamped_min.min(wait_timeout_cap_ms);
        timeout_source = "caller_wait_seconds".to_string();
        if requested_clamped_min <= wait_timeout_cap_ms && requested_clamped_min > request_timeout_ms {
            deadline_owner = "caller".to_string();
        }
    } else if let Some(t) = arg_timeout.filter(|v| v.is_finite() && *v > 0.0) {
        let requested = (t + 15000.0).floor() as u64;
        let requested_clamped_min = requested.max(request_timeout_ms);
        timeout_ms = requested_clamped_min.min(wait_timeout_cap_ms);
        timeout_source = "caller_execution_timeout".to_string();
        if requested_clamped_min <= wait_timeout_cap_ms && requested_clamped_min > request_timeout_ms {
            deadline_owner = "caller".to_string();
        }
    }

    ToolCallBudget {
        timeout_ms,
        timeout_source,
        deadline_owner,
        deadline_at_ms: now_ms.saturating_add(timeout_ms as i64),
    }
}

pub fn attach_broker_request_meta(params: &Value, budget: &ToolCallBudget) -> Value {
    let mut obj = params
        .as_object()
        .cloned()
        .unwrap_or_else(Map::new);
    let mut meta = obj
        .get("_meta")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(Map::new);
    meta.insert(
        BROKER_REQUEST_META_KEY.to_string(),
        json!({
            "schemaVersion": 1,
            "timeoutMs": budget.timeout_ms,
            "timeoutSource": budget.timeout_source,
            "deadlineOwner": budget.deadline_owner,
            "deadlineAtMs": budget.deadline_at_ms,
        }),
    );
    obj.insert("_meta".to_string(), Value::Object(meta));
    Value::Object(obj)
}

pub fn remaining_budget_ms(deadline_at_ms: i64, now_ms: i64) -> u64 {
    deadline_at_ms.saturating_sub(now_ms).max(0) as u64
}

pub fn is_fatal_backend_transport_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let patterns = [
        "epipe",
        "econnreset",
        "econnaborted",
        "err_stream_destroyed",
        "err_ipc_channel_closed",
        "transport send error",
        "transport is closed",
        "transport closed",
        "transport is not connected",
        "not connected to transport",
        "connection is closed",
        "connection closed",
        "socket hang up",
        "broken pipe",
        "pipe is being closed",
        "pipe has been ended",
        "backend process exited",
        "stdout eof",
        "stdin writer closed",
    ];
    patterns.iter().any(|p| lower.contains(p))
}

pub fn should_reset_backend_after_tools_list_failure(
    failure_count: u64,
    threshold: u64,
    active_tool_calls: u64,
) -> bool {
    threshold > 0 && failure_count >= threshold && active_tool_calls == 0
}

pub fn create_broker_backend_timeout_result(
    endpoint: &str,
    tool_name: &str,
    budget: &ToolCallBudget,
    backend_status: &BackendStatusSummary,
) -> Value {
    let caller_deadline = budget.deadline_owner == "caller";
    let error_type = if caller_deadline {
        "caller_deadline_exceeded"
    } else {
        "broker_backend_timeout"
    };
    let message = if caller_deadline {
        "排队与执行合计超过调用方总期限；不能据此判断命令是否已经启动。"
    } else {
        "Broker 与后端通信超过自身总期限；不能据此判断命令是否已经启动。"
    };
    let retry_advice = if caller_deadline {
        "调用方总期限已耗尽；先检查任务状态和副作用，再提高总期限或改用后台模式。"
    } else {
        "先检查 backend 状态或命令副作用，再决定是否重试。"
    };

    let details = json!({
        "errorType": error_type,
        "message": message,
        "endpoint": endpoint,
        "toolName": tool_name,
        "timeoutMs": budget.timeout_ms,
        "timeoutSource": budget.timeout_source,
        "deadlineOwner": budget.deadline_owner,
        "deadlineAtMs": budget.deadline_at_ms,
        "totalMs": budget.timeout_ms,
        "queueWaitMs": Value::Null,
        "runMs": Value::Null,
        "backendStatus": backend_status,
        "retryable": false,
        "mayHaveStarted": true,
        "retryAdvice": retry_advice,
    });

    json!({
        "isError": true,
        "content": [{ "type": "text", "text": format!("{}: {}", error_type, message) }],
        "structuredContent": details,
    })
}

pub fn tool_error(text: &str) -> Value {
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": text }],
    })
}

fn has_non_empty_str(args: &Map<String, Value>, key: &str) -> bool {
    args.get(key)
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

fn is_conversation_batch_export(args: &Map<String, Value>, action: Option<&str>) -> bool {
    if action != Some("export") {
        return false;
    }
    if args.get("exportBatch").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    args.get("dataChains").map(Value::is_array).unwrap_or(false)
        || args.get("workspaces").map(Value::is_array).unwrap_or(false)
}

pub fn validate_memory_store_tool_call(params: &Value) -> Option<String> {
    let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let empty_map = Map::new();
    let args = params
        .get("arguments")
        .and_then(Value::as_object)
        .unwrap_or(&empty_map);
    let action = args.get("action").and_then(Value::as_str);

    let is_bg_status = has_non_empty_str(args, "taskId")
        && (tool_name == "conversation_golden_extract"
            || tool_name == "stage_guard"
            || (tool_name == "record_manage" && action == Some("task_status")));
    if is_bg_status {
        return None;
    }

    let requires_conv_id = (tool_name == "conversation_read_original"
        && action != Some("list")
        && !is_conversation_batch_export(args, action))
        || tool_name == "conversation_golden_extract"
        || (tool_name == "record_manage" && action == Some("update"))
        || tool_name == "stage_guard";

    if requires_conv_id && !has_non_empty_str(args, "conversationId") {
        return Some(format!(
            "Codex MCP broker blocked this memory-store call. The Codex HTTP backend is shared across sessions, so current-conversation inference is unsafe here. Tool {} requires an explicit conversationId. chain/dataChain/modelChain cannot safely infer the current conversation. Use conversation_read_original(action=\"list\", dataChain=\"codex\", query=\"...\") to locate the id first.",
            tool_name
        ));
    }

    if tool_name == "record_manage"
        && matches!(action, Some("batch_update") | Some("batch_delete"))
    {
        return Some(
            "Codex MCP broker blocked record_manage batch operation. Batch record operations are global in the shared backend and can cross conversation boundaries. Use record_manage(action=\"update\", dataChain=\"codex\", modelChain=\"codex\", conversationId=\"...\") for one conversation."
                .to_string(),
        );
    }

    if tool_name == "record_manage"
        && action == Some("delete")
        && !has_non_empty_str(args, "conversationId")
    {
        return Some(
            "Codex MCP broker blocked record_manage delete without conversationId. Deleting without a conversationId is global in the shared backend."
                .to_string(),
        );
    }

    None
}

pub fn validate_tool_call(endpoint: &str, params: &Value) -> Option<String> {
    if endpoint != "memory-store" {
        return None;
    }
    validate_memory_store_tool_call(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_matches_js_rules() {
        let b1 = resolve_tool_call_budget(&json!({}), 120_000, 1_800_000, 1000);
        assert_eq!(b1.timeout_ms, 120_000);
        assert_eq!(b1.deadline_owner, "broker");

        let b2 = resolve_tool_call_budget(&json!({ "timeout": 0 }), 120_000, 1_800_000, 1000);
        assert_eq!(b2.timeout_ms, 1_800_000);
        assert_eq!(b2.timeout_source, "caller_no_execution_timeout");

        let b3 = resolve_tool_call_budget(&json!({ "waitSeconds": 200 }), 120_000, 1_800_000, 1000);
        assert_eq!(b3.timeout_ms, 215_000);
        assert_eq!(b3.deadline_owner, "caller");

        let b4 = resolve_tool_call_budget(&json!({ "waitSeconds": 5000 }), 120_000, 1_800_000, 1000);
        assert_eq!(b4.timeout_ms, 1_800_000);
        assert_eq!(b4.deadline_owner, "broker");
    }

    #[test]
    fn memory_store_guard_blocks_unsafe_calls() {
        assert!(validate_tool_call(
            "memory-store",
            &json!({ "name": "conversation_read_original", "arguments": { "action": "read" } })
        )
        .is_some());
        assert!(validate_tool_call(
            "memory-store",
            &json!({ "name": "conversation_read_original", "arguments": { "action": "list" } })
        )
        .is_none());
        assert!(validate_tool_call(
            "memory-store",
            &json!({ "name": "record_manage", "arguments": { "action": "batch_delete" } })
        )
        .is_some());
        assert!(validate_tool_call(
            "memory-store",
            &json!({ "name": "stage_guard", "arguments": { "taskId": "t1" } })
        )
        .is_none());
        assert!(validate_tool_call(
            "memory-store",
            &json!({ "name": "stage_guard", "arguments": { "action": "start" } })
        )
        .is_some());
    }

    #[test]
    fn track_work_excludes_get() {
        assert!(!should_track_backend_work("GET"));
        assert!(!should_track_backend_work("get"));
        assert!(should_track_backend_work("POST"));
        assert!(should_track_backend_work("DELETE"));
    }

    #[test]
    fn fatal_transport_patterns_ignore_normal_rpc_words() {
        assert!(!is_fatal_backend_transport_message("Cannot read properties of undefined (reading typeof)"));
        assert!(!is_fatal_backend_transport_message("valueOf failed on target"));
        assert!(!is_fatal_backend_transport_message("QQ bot is not connected to upstream"));
        assert!(!is_fatal_backend_transport_message("Unexpected EOF in user markdown"));
        assert!(is_fatal_backend_transport_message("backend process exited (stdout EOF)"));
        assert!(is_fatal_backend_transport_message("transport send error: broken pipe"));
        assert!(is_fatal_backend_transport_message("transport is not connected"));
    }
}
