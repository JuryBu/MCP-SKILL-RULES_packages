//! Native Antigravity Language Server client (`src/transports/antigravity-ls.mjs` parity).
//! Reuses zero-UB Win32 `discover_matching_processes` + `hub_*.json` HTTP-port priority +
//! 300s TTL discovery cache + Plan 14/v17 error classification & generator metadata config recovery.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::DateTime;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::time::timeout;

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";
const HUB_MAX_BYTES: u64 = 16 * 1024;
const HUB_CLOCK_SKEW_MS: i64 = 15_000;
const DEFAULT_DISCOVERY_CACHE_TTL_MS: u64 = 300_000;
const MAX_RPC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CASCADE_CONFIG_BYTES: usize = 64 * 1024;

pub const PLAN_MODEL_RECOVERY_SUFFIX: &str = ":plan-model-recovery";
pub const AUTO_RECOVERY_SUFFIX: &str = ":ag-auto-recovery";

pub fn is_recovery_client_message_id(client_message_id: &str) -> bool {
    client_message_id.ends_with(PLAN_MODEL_RECOVERY_SUFFIX)
        || client_message_id.ends_with(AUTO_RECOVERY_SUFFIX)
}

#[derive(Debug, Error)]
pub enum AntigravityLsError {
    #[error("ls_unavailable: {0}")]
    Unavailable(String),
    #[error("ls_unauthorized")]
    Unauthorized,
    #[error("ls_response_too_large")]
    ResponseTooLarge,
    #[error("ls_invalid_response: {0}")]
    InvalidResponse(String),
    #[error("ls_post_send_uncertain: {0}")]
    PostSendUncertain(String),
    #[error("ls_unsupported_method: {0}")]
    UnsupportedMethod(String),
}

impl AntigravityLsError {
    /// Returns true when a non-idempotent RPC (e.g. `SendUserCascadeMessage`) may already
    /// have been received or accepted by the Language Server (post-connect transport error,
    /// request/body timeout, HTTP 5xx/non-200 response, or HTTP 200 followed by body/JSON error).
    pub fn is_post_send_uncertain(&self) -> bool {
        matches!(self, Self::PostSendUncertain(_) | Self::ResponseTooLarge)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLsEndpoint {
    pub pid: u32,
    pub csrf: String,
    pub ports: Vec<u16>,
    pub known_http_port: Option<u16>,
    pub known_https_port: Option<u16>,
    pub host_pid: Option<u32>,
    pub host_ports: Vec<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorRetryability {
    Never,
    PlanModel,
    TransientLimited,
    LongBackoff,
}

impl ErrorRetryability {
    pub fn is_auto_recoverable(self) -> bool {
        matches!(self, Self::PlanModel | Self::TransientLimited)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClassifiedErrorStep {
    /// Stable 4-value Plan 14 contract (`plan_model_not_specified | api_error | policy_blocked | executor_error`).
    pub code: String,
    /// Fine-grained subcode for recovery & diagnostics (`location_not_supported`, `invalid_argument`, `not_found`, etc.).
    pub detail_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub should_show_user: Option<bool>,
    pub retryability: ErrorRetryability,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionFailureSummary {
    /// Stable 4-value Plan 14 contract preserved for Node & cross-machine status parity.
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    pub current: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub termination_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub should_show_user: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

const VALID_TERMINATION_REASONS: &[&str] = &[
    "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
    "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK",
    "EXECUTOR_TERMINATION_REASON_USER_CANCELED",
    "EXECUTOR_TERMINATION_REASON_ERROR",
];

const NON_PROGRESS_STEP_TYPES: &[&str] = &[
    "user_input",
    "CORTEX_STEP_TYPE_USER_INPUT",
    "error_message",
    "CORTEX_STEP_TYPE_ERROR_MESSAGE",
    "checkpoint",
    "CORTEX_STEP_TYPE_CHECKPOINT",
    "conversation_history",
    "CORTEX_STEP_TYPE_CONVERSATION_HISTORY",
    "ephemeral_message",
    "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE",
    "system_message",
    "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
];

fn valid_iso_timestamp(val: Option<&str>) -> Option<String> {
    let raw = val?;
    static ISO_RE: OnceLock<Regex> = OnceLock::new();
    let re = ISO_RE.get_or_init(|| {
        Regex::new(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$").unwrap()
    });
    if re.is_match(raw) && DateTime::parse_from_rfc3339(raw).is_ok() {
        Some(raw.to_string())
    } else {
        None
    }
}

fn step_occurred_at(step: &Value) -> Option<String> {
    let meta = step.get("metadata")?;
    valid_iso_timestamp(meta.get("completedAt").and_then(Value::as_str))
        .or_else(|| valid_iso_timestamp(meta.get("startedAt").and_then(Value::as_str)))
        .or_else(|| valid_iso_timestamp(meta.get("createdAt").and_then(Value::as_str)))
}

fn is_error_step(step: &Value) -> bool {
    let Some(obj) = step.as_object() else {
        return false;
    };
    let t = obj.get("type").and_then(Value::as_str).unwrap_or("");
    matches!(t, "error_message" | "CORTEX_STEP_TYPE_ERROR_MESSAGE")
        || obj.get("errorMessage").is_some_and(Value::is_object)
}

pub fn is_user_input_step(step: &Value) -> bool {
    let Some(obj) = step.as_object() else {
        return false;
    };
    let t = obj.get("type").and_then(Value::as_str).unwrap_or("");
    matches!(t, "user_input" | "CORTEX_STEP_TYPE_USER_INPUT")
        || obj.get("userInput").is_some_and(Value::is_object)
}

pub fn user_input_step_has_valid_config(step: &Value) -> bool {
    if !is_user_input_step(step) {
        return false;
    }
    let status = step.get("status").and_then(Value::as_str).unwrap_or("");
    if matches!(status, "CLEARED" | "CORTEX_STEP_STATUS_CLEARED") {
        return false;
    }
    let Some(ui) = step.get("userInput").and_then(Value::as_object) else {
        return false;
    };
    for key in ["userConfig", "lastUserConfig"] {
        if let Some(model) = ui
            .get(key)
            .and_then(|v| v.pointer("/plannerConfig/planModel"))
            .and_then(Value::as_str)
        {
            if is_valid_plan_model_id(model) {
                return true;
            }
        }
    }
    false
}

/// Strictly distinguish top-level interactive root conversations from subagents or killed/empty trajectories.
pub fn is_root_live_conversation_summary(cascade_id: &str, summary: &Value) -> bool {
    let Some(obj) = summary.as_object() else {
        return false;
    };
    if obj.get("killed").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let title = obj
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if title.is_empty() {
        return false;
    }
    if obj.get("stepCount").and_then(Value::as_u64).unwrap_or(0) < 4 {
        return false;
    }
    if obj.get("lastUserInputStepIndex").and_then(Value::as_u64).is_none() {
        return false;
    }
    if let Some(meta) = obj.get("trajectoryMetadata").and_then(Value::as_object) {
        if meta
            .get("parentConversationId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return false;
        }
        if meta.get("subagentSpec").is_some_and(|v| !v.is_null()) {
            return false;
        }
        if meta.get("nestingDepth").and_then(Value::as_u64).unwrap_or(0) > 0 {
            return false;
        }
        if let Some(root_id) = meta
            .get("rootConversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if root_id != cascade_id {
                return false;
            }
        }
    }
    true
}

fn is_planner_response_step(step: &Value) -> bool {
    let Some(obj) = step.as_object() else {
        return false;
    };
    let t = obj.get("type").and_then(Value::as_str).unwrap_or("");
    matches!(t, "planner_response" | "CORTEX_STEP_TYPE_PLANNER_RESPONSE")
        || obj.get("plannerResponse").is_some_and(Value::is_object)
}

fn is_error_status(step: &Value) -> bool {
    matches!(
        step.get("status").and_then(Value::as_str),
        Some("ERROR" | "CORTEX_STEP_STATUS_ERROR")
    )
}

pub fn is_real_execution_progress_step(step: &Value) -> bool {
    if !step.is_object() || is_error_step(step) || is_error_status(step) || is_user_input_step(step)
    {
        return false;
    }
    let step_type = step.get("type").and_then(Value::as_str).unwrap_or("");
    if NON_PROGRESS_STEP_TYPES.contains(&step_type) {
        return false;
    }
    if is_planner_response_step(step) {
        return true;
    }
    if let Some(model) = step
        .pointer("/metadata/modelUsage/model")
        .and_then(Value::as_str)
    {
        let trimmed = model.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("unknown") {
            return true;
        }
    }
    !step_type.is_empty()
}

pub fn step_absolute_index(step: &Value, fallback_abs_idx: u64) -> u64 {
    step.pointer("/metadata/sourceTrajectoryStepInfo/stepIndex")
        .and_then(Value::as_u64)
        .unwrap_or(fallback_abs_idx)
}

fn has_secret_token_prefix(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    const SECRET_PREFIXES: &[&str] = &[
        "sk-",
        "sk_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "aiza",
        "akia",
        "asia",
        "glpat-",
        "bearer-",
        "bearer_",
        "eyj",
    ];
    SECRET_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn safe_mcp_target(target: &str) -> Option<&str> {
    static SEG_RE: OnceLock<Regex> = OnceLock::new();
    let seg_re = SEG_RE.get_or_init(|| Regex::new(r"\A[A-Za-z0-9][A-Za-z0-9_-]*\z").unwrap());
    let (server, tool) = target.split_once('/')?;
    if tool.contains('/') || server.len() > 64 || tool.len() > 128 {
        return None;
    }
    if has_secret_token_prefix(server) || has_secret_token_prefix(tool) {
        return None;
    }
    if seg_re.is_match(server) && seg_re.is_match(tool) {
        Some(target)
    } else {
        None
    }
}

fn is_active_waiting_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("CORTEX_STEP_STATUS_WAITING" | "WAITING" | "CORTEX_STEP_STATUS_PENDING" | "PENDING")
    )
}

pub fn extract_waiting_interaction(summary: &Value) -> Option<Value> {
    let waiting = summary.get("waitingSteps")?.as_array()?;
    let valid_entries: Vec<&Value> = waiting
        .iter()
        .filter(|entry| entry.is_object() && entry.get("step").is_some_and(Value::is_object))
        .collect();
    if valid_entries.is_empty() {
        return None;
    }
    let selected = valid_entries
        .iter()
        .copied()
        .find(|entry| {
            let step = &entry["step"];
            is_active_waiting_status(step.get("status").and_then(Value::as_str))
                || step
                    .get("requestedInteraction")
                    .and_then(Value::as_object)
                    .is_some_and(|obj| !obj.is_empty())
        })
        .unwrap_or(valid_entries[0]);
    let step = &selected["step"];
    let request = step.get("requestedInteraction").and_then(Value::as_object);
    let kind = ["permission", "confirmation", "question", "input", "choice"]
        .into_iter()
        .find(|key| {
            request
                .and_then(|obj| obj.get(*key))
                .is_some_and(Value::is_object)
        })
        .unwrap_or("unknown");
    let mut result = json!({"waiting_step_count": valid_entries.len(), "kind": kind});
    if let Some(index) = selected.get("stepIndex").and_then(Value::as_u64) {
        result["step_index"] = json!(index);
    }
    if let Some(
        status @ ("CORTEX_STEP_STATUS_WAITING"
        | "WAITING"
        | "CORTEX_STEP_STATUS_PENDING"
        | "PENDING"),
    ) = step.get("status").and_then(Value::as_str)
    {
        result["step_status"] = json!(status);
    }
    if let Some(resource) = step.pointer("/requestedInteraction/permission/resource") {
        let action = resource.get("action").and_then(Value::as_str).unwrap_or("");
        if matches!(
            action,
            "mcp"
                | "mcp_tool"
                | "read"
                | "write"
                | "execute"
                | "command"
                | "shell"
                | "terminal"
                | "bash"
                | "powershell"
                | "browser"
                | "web"
                | "fetch"
                | "file"
                | "network"
                | "read_file"
                | "write_file"
                | "write_to_file"
                | "edit_file"
                | "view_file"
                | "search_web"
                | "run_command"
                | "open"
                | "edit"
                | "delete"
        ) {
            result["action"] = json!(action);
        }
        if matches!(action, "mcp" | "mcp_tool") {
            if let Some(target) = resource
                .get("target")
                .and_then(Value::as_str)
                .and_then(safe_mcp_target)
            {
                result["target"] = json!(target);
            }
        }
    }
    Some(result)
}

pub fn classify_error_step(step: &Value) -> Option<ClassifiedErrorStep> {
    if !is_error_step(step) {
        return None;
    }
    let err_obj = step.pointer("/errorMessage/error").and_then(Value::as_object);
    let mut parts = Vec::new();
    let mut error_code_num: Option<i64> = None;
    let mut error_id: Option<String> = None;
    if let Some(obj) = err_obj {
        error_code_num = obj.get("errorCode").and_then(Value::as_i64);
        error_id = obj
            .get("errorId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_string);
        for (key, cap) in [
            ("shortError", 1024usize),
            ("modelErrorMessage", 1024),
            ("details", 2048),
            ("userErrorMessage", 512),
            ("fullError", 2048),
        ] {
            if let Some(s) = obj.get(key).and_then(Value::as_str) {
                if !s.is_empty() {
                    parts.push(s.chars().take(cap).collect::<String>());
                }
            }
        }
    }
    let scan = parts.join(" ");
    let should_show_user = step.pointer("/errorMessage/shouldShowUser").and_then(Value::as_bool);

    static POLICY_RE: OnceLock<Regex> = OnceLock::new();
    static PLAN_MODEL_RE: OnceLock<Regex> = OnceLock::new();
    static CONSTRUCT_RE: OnceLock<Regex> = OnceLock::new();
    static MISSING_MODEL_KEY_RE: OnceLock<Regex> = OnceLock::new();
    static LOCATION_RE: OnceLock<Regex> = OnceLock::new();
    static QUOTA_RE: OnceLock<Regex> = OnceLock::new();
    static AUTH_RE: OnceLock<Regex> = OnceLock::new();
    static FATAL_REQ_RE: OnceLock<Regex> = OnceLock::new();
    static INVALID_ARG_RE: OnceLock<Regex> = OnceLock::new();
    static NOT_FOUND_RE: OnceLock<Regex> = OnceLock::new();
    static CAPACITY_RE: OnceLock<Regex> = OnceLock::new();
    static NETWORK_RE: OnceLock<Regex> = OnceLock::new();
    static EOF_NET_RE: OnceLock<Regex> = OnceLock::new();
    static EOF_PARSE_RE: OnceLock<Regex> = OnceLock::new();
    static API_RE_CI: OnceLock<Regex> = OnceLock::new();
    static API_RE_CS: OnceLock<Regex> = OnceLock::new();

    let policy_re = POLICY_RE.get_or_init(|| {
        Regex::new(r"(?i)content\s+safety\s+filter|blocked\s+by\s+(?:content\s+)?safety|tos_violation|policy\s+violation|sensitive\s+words\s+that\s+violat").unwrap()
    });
    let plan_model_re = PLAN_MODEL_RE.get_or_init(|| {
        Regex::new(r"(?i)plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model").unwrap()
    });
    let construct_re =
        CONSTRUCT_RE.get_or_init(|| Regex::new(r"(?i)failed\s+to\s+construct\s+executor").unwrap());
    let missing_model_key_re = MISSING_MODEL_KEY_RE.get_or_init(|| {
        Regex::new(r"(?i)\bfailed\s+to\s+construct\s+executor\s*:\s*unknown\s+model\s+key\s+\S{1,256}\s*:\s*model\s+not\s+found\b").unwrap()
    });
    let location_re = LOCATION_RE.get_or_init(|| {
        Regex::new(r"(?i)user\s+location\s+is\s+not\s+supported|location\s+is\s+not\s+supported|unsupported\s+(?:region|location)|region\s+(?:is\s+)?not\s+supported").unwrap()
    });
    let quota_re = QUOTA_RE.get_or_init(|| {
        Regex::new(r"(?i)\bRESOURCE_EXHAUSTED\b|quota\s+exceeded|rate\s+limit|\b(?:code\s+429|HTTP\s+429)\b").unwrap()
    });
    let auth_re = AUTH_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:UNAUTHENTICATED|PERMISSION_DENIED)\b|\b(?:code\s+(?:401|403)|HTTP\s+(?:401|403))\b|api\s+key\s+not\s+valid|invalid\s+api\s+key").unwrap()
    });
    let fatal_req_re = FATAL_REQ_RE.get_or_init(|| {
        Regex::new(r"(?i)exceeds?\s+the\s+maximum(?:\s+number\s+of\s+tokens)?|prompt\s+is\s+too\s+long|context\s+length\s+exceeded|payload\s+size\s+exceed|unsupported\s+mime|unable\s+to\s+process\s+input|invalid\s+json\s+payload|invalid\s+image|billing|account\s+suspended|models/[A-Za-z0-9._:/-]+\s+is\s+not\s+found").unwrap()
    });
    let invalid_arg_re = INVALID_ARG_RE.get_or_init(|| {
        Regex::new(r"(?i)\bINVALID_ARGUMENT\b|Request\s+contains\s+an\s+invalid\s+argument").unwrap()
    });
    let not_found_re = NOT_FOUND_RE.get_or_init(|| {
        Regex::new(r"(?i)\bNOT_FOUND\b|Requested\s+entity\s+was\s+not\s+found|\b(?:code\s+404|HTTP\s+404)\b").unwrap()
    });
    let capacity_re = CAPACITY_RE.get_or_init(|| {
        Regex::new(r"(?i)\bUNAVAILABLE\b|No\s+capacity\s+available|\b(?:code\s+503|HTTP\s+503)\b").unwrap()
    });
    let network_re = NETWORK_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:wsarecv|ECONNRESET|ECONNREFUSED|ETIMEDOUT|DEADLINE_EXCEEDED)\b|forcibly\s+closed|stream\s+idle\s+timeout|network\s+issue\s+connecting").unwrap()
    });
    let eof_net_re = EOF_NET_RE.get_or_init(|| {
        Regex::new(r"(?is)(?:streamGenerateContent|https?://|read\s+tcp|tls:|http2|stream\s+reading\s+error|reading\s+response\s+body|response\s+body).*\bEOF\b|\bEOF\b.*(?:streamGenerateContent|https?://|read\s+tcp|connection|stream\s+reading\s+error|reading\s+response\s+body|response\s+body)").unwrap()
    });
    let eof_parse_re = EOF_PARSE_RE.get_or_init(|| {
        Regex::new(r"(?is)(?:parse|parsing|json|yaml|toml|protobuf|unmarshal|decode).*\bEOF\b|\bEOF\b.*(?:parse|parsing|json|yaml|toml|protobuf|unmarshal|decode)").unwrap()
    });
    let api_re_ci = API_RE_CI.get_or_init(|| {
        Regex::new(r"(?i)\bapi\s+error\b|streamGenerateContent|\b(?:code\s+(?:400|401|403|404|429|500|502|503|504)|HTTP\s+(?:400|401|403|404|429|5\d\d))\b|\b(?:TLS|request\s+failed)\b").unwrap()
    });
    let api_re_cs = API_RE_CS.get_or_init(|| {
        Regex::new(r"\b(?:FAILED_PRECONDITION|INTERNAL)\b").unwrap()
    });

    // Strip URL path `v1internal` before matching uppercase `INTERNAL`
    let scan_no_v1internal = scan.replace("v1internal", "");
    // Evaluate EOF patterns per individual error field to avoid cross-field contamination
    // (e.g. `"application/json"` in `details` falsely triggering `eof_parse_re` against
    // `"stream reading error: unexpected EOF"` in `shortError`/`fullError`).
    let is_network_eof = parts
        .iter()
        .any(|p| eof_net_re.is_match(p) && !eof_parse_re.is_match(p))
        && !parts.iter().any(|p| eof_parse_re.is_match(p));

    let (code, detail_code, retryability) = if policy_re.is_match(&scan) {
        ("policy_blocked", "policy_blocked", ErrorRetryability::Never)
    } else if parts.iter().any(|part| missing_model_key_re.is_match(part)) {
        (
            "executor_error",
            "executor_model_not_found",
            ErrorRetryability::Never,
        )
    } else if plan_model_re.is_match(&scan) {
        ("plan_model_not_specified", "plan_model_not_specified", ErrorRetryability::PlanModel)
    } else if construct_re.is_match(&scan) {
        ("executor_error", "executor_construct_error", ErrorRetryability::Never)
    } else if location_re.is_match(&scan) {
        ("api_error", "location_not_supported", ErrorRetryability::Never)
    } else if error_code_num == Some(429) || quota_re.is_match(&scan) {
        ("api_error", "quota_exhausted", ErrorRetryability::Never)
    } else if matches!(error_code_num, Some(401 | 403)) || auth_re.is_match(&scan) {
        ("api_error", "auth_forbidden", ErrorRetryability::Never)
    } else if fatal_req_re.is_match(&scan) {
        ("api_error", "fatal_request_error", ErrorRetryability::Never)
    } else if invalid_arg_re.is_match(&scan) {
        ("api_error", "invalid_argument", ErrorRetryability::TransientLimited)
    } else if error_code_num == Some(404) || not_found_re.is_match(&scan) {
        ("api_error", "not_found", ErrorRetryability::TransientLimited)
    } else if error_code_num == Some(503) || capacity_re.is_match(&scan) {
        ("api_error", "capacity_unavailable", ErrorRetryability::LongBackoff)
    } else if network_re.is_match(&scan) || is_network_eof {
        ("api_error", "network_transient", ErrorRetryability::TransientLimited)
    } else if api_re_ci.is_match(&scan) || api_re_cs.is_match(&scan_no_v1internal) {
        ("api_error", "api_error", ErrorRetryability::Never)
    } else {
        ("executor_error", "executor_error", ErrorRetryability::Never)
    };

    Some(ClassifiedErrorStep {
        code: code.to_string(),
        detail_code: detail_code.to_string(),
        occurred_at: step_occurred_at(step),
        error_id,
        should_show_user,
        retryability,
    })
}

pub fn evaluate_execution_failure(
    steps: &[Value],
    status: Option<&str>,
    termination_reason: Option<&str>,
) -> Option<ExecutionFailureSummary> {
    let safe_term = termination_reason
        .filter(|r| VALID_TERMINATION_REASONS.contains(r))
        .map(str::to_string);
    let running = matches!(
        status,
        Some("RUNNING" | "CASCADE_RUN_STATUS_RUNNING" | "running")
    );

    let mut last_error: Option<(usize, ClassifiedErrorStep)> = None;
    for (idx, step) in steps.iter().enumerate() {
        if let Some(c) = classify_error_step(step) {
            last_error = Some((idx, c));
        }
    }

    if let Some((err_idx, err)) = last_error {
        let progressed = steps[err_idx + 1..]
            .iter()
            .any(is_real_execution_progress_step);
        if !progressed {
            return Some(ExecutionFailureSummary {
                code: err.code,
                detail_code: Some(err.detail_code),
                occurred_at: err.occurred_at,
                current: !running,
                termination_reason: safe_term,
                error_id: err.error_id,
                should_show_user: err.should_show_user,
                retryable: Some(err.retryability.is_auto_recoverable()),
            });
        }
        if safe_term.as_deref() == Some("EXECUTOR_TERMINATION_REASON_ERROR") {
            let tail = steps.last();
            let tail_completed = tail.is_some_and(|s| is_planner_response_step(s) && !is_error_status(s));
            if !tail_completed {
                let occurred = tail.filter(|s| is_error_status(s)).and_then(step_occurred_at);
                return Some(ExecutionFailureSummary {
                    code: "executor_error".to_string(),
                    detail_code: Some("executor_error".to_string()),
                    occurred_at: occurred,
                    current: !running,
                    termination_reason: safe_term,
                    error_id: None,
                    should_show_user: None,
                    retryable: Some(false),
                });
            }
        }
        return Some(ExecutionFailureSummary {
            code: err.code,
            detail_code: Some(err.detail_code),
            occurred_at: err.occurred_at,
            current: false,
            termination_reason: safe_term,
            error_id: err.error_id,
            should_show_user: err.should_show_user,
            retryable: Some(err.retryability.is_auto_recoverable()),
        });
    }

    if safe_term.as_deref() == Some("EXECUTOR_TERMINATION_REASON_ERROR") {
        let tail = steps.last();
        let tail_completed = tail.is_some_and(|s| is_planner_response_step(s) && !is_error_status(s));
        let occurred = tail.filter(|s| is_error_status(s)).and_then(step_occurred_at);
        return Some(ExecutionFailureSummary {
            code: "executor_error".to_string(),
            detail_code: Some("executor_error".to_string()),
            occurred_at: occurred,
            current: !running && !tail_completed,
            termination_reason: safe_term,
            error_id: None,
            should_show_user: None,
            retryable: Some(false),
        });
    }

    None
}

fn is_valid_plan_model_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "unknown" || lower.contains("unspecified") {
        return false;
    }
    static MODEL_RE: OnceLock<Regex> = OnceLock::new();
    let re = MODEL_RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$").unwrap());
    re.is_match(trimmed)
}

/// Project a `GetCascadeTrajectoryGeneratorMetadata` entry into a declarative `cascadeConfig`
/// identical to `extractCascadeConfigFromGeneratorMetadata` in `antigravity-ls.mjs`.
pub fn extract_cascade_config_from_generator_metadata(entry: &Value) -> Option<Value> {
    let raw_planner = entry.get("plannerConfig")?.as_object()?;
    let plan_model = raw_planner.get("planModel")?.as_str()?;
    if !is_valid_plan_model_id(plan_model) {
        return None;
    }
    let requested_model = raw_planner.get("requestedModel");
    if let Some(rm) = requested_model {
        if !rm.is_null() {
            let rm_obj = rm.as_object()?;
            if let Some(m) = rm_obj.get("model") {
                if !m.as_str().is_some_and(is_valid_plan_model_id) {
                    return None;
                }
            }
        }
    }
    if let Some(chat_model) = entry.pointer("/chatModel/model").and_then(Value::as_str) {
        let trimmed = chat_model.trim();
        if !trimmed.is_empty()
            && !trimmed.eq_ignore_ascii_case("unknown")
            && is_valid_plan_model_id(trimmed)
            && trimmed != plan_model
        {
            return None;
        }
    }

    let mut planner_cfg = serde_json::Map::new();
    planner_cfg.insert("planModel".to_string(), Value::String(plan_model.to_string()));
    if let Some(rm) = requested_model.filter(|v| !v.is_null()) {
        planner_cfg.insert("requestedModel".to_string(), rm.clone());
    }
    if let Some(decl) = raw_planner.get("declarativeMixinConfig").filter(|v| v.is_object()) {
        planner_cfg.insert("declarativeMixinConfig".to_string(), decl.clone());
    }
    if let Some(raw_disc) = raw_planner
        .get("customizationDiscoveryConfig")
        .and_then(Value::as_object)
    {
        let mut discovery = serde_json::Map::new();
        if let Some(names) = raw_disc
            .get("skills")
            .and_then(|v| v.get("builtinSkillNames"))
            .and_then(Value::as_array)
        {
            let clean: Vec<Value> = names
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| Value::String(s.to_string()))
                .collect();
            if !clean.is_empty() {
                discovery.insert("skills".to_string(), json!({ "builtinSkillNames": clean }));
            }
        }
        if let Some(names) = raw_disc
            .get("agents")
            .and_then(|v| v.get("builtinAgentNames"))
            .and_then(Value::as_array)
        {
            let clean: Vec<Value> = names
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| Value::String(s.to_string()))
                .collect();
            if !clean.is_empty() {
                discovery.insert("agents".to_string(), json!({ "builtinAgentNames": clean }));
            }
        }
        if !discovery.is_empty() {
            planner_cfg.insert(
                "customizationDiscoveryConfig".to_string(),
                Value::Object(discovery),
            );
        }
    }
    if let Some(policy) = entry
        .pointer("/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        planner_cfg.insert(
            "toolConfig".to_string(),
            json!({ "runCommand": { "autoCommandConfig": { "autoExecutionPolicy": policy } } }),
        );
    }
    if let Some(b) = raw_planner.get("useAiCredits").and_then(Value::as_bool) {
        planner_cfg.insert("useAiCredits".to_string(), Value::Bool(b));
    }
    if let Some(b) = raw_planner.get("supportsLatexRendering").and_then(Value::as_bool) {
        planner_cfg.insert("supportsLatexRendering".to_string(), Value::Bool(b));
    }

    let has_decl = planner_cfg.contains_key("declarativeMixinConfig");
    let mut candidate = serde_json::Map::new();
    candidate.insert("plannerConfig".to_string(), Value::Object(planner_cfg));
    if has_decl {
        candidate.insert("executorConfig".to_string(), json!({ "useCoreDirect": true }));
        candidate.insert("conversationHistoryConfig".to_string(), json!({}));
    }
    let val = Value::Object(candidate);
    let serialized = serde_json::to_string(&val).ok()?;
    if serialized.len() > MAX_CASCADE_CONFIG_BYTES {
        return None;
    }
    Some(val)
}

fn valid_csrf_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 4096
        || !trimmed.bytes().all(|b| (0x21..=0x7E).contains(&b))
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn resolve_hub_record(
    daemon_dir: &Path,
    pid: u32,
    all_ports: &[u16],
    created_ms: Option<i64>,
) -> Option<(String, u16, Option<u16>)> {
    let meta = fs::symlink_metadata(daemon_dir).ok()?;
    if !meta.file_type().is_dir() {
        return None;
    }
    let port_set: HashSet<u16> = all_ports.iter().copied().collect();
    let min_mtime_ms = created_ms.filter(|&ms| ms > 0).map(|ms| ms - HUB_CLOCK_SKEW_MS);

    for &port in all_ports {
        let p = daemon_dir.join(format!("hub_{port}.json"));
        let Ok(st) = fs::symlink_metadata(&p) else {
            continue;
        };
        if !st.file_type().is_file() || st.len() == 0 || st.len() > HUB_MAX_BYTES {
            continue;
        }
        if let (Some(min_ms), Ok(modified)) = (min_mtime_ms, st.modified()) {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                if (dur.as_millis() as i64) < min_ms {
                    continue;
                }
            }
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else {
            continue;
        };
        if val.get("pid").and_then(Value::as_u64) != Some(pid as u64) {
            continue;
        }
        let Some(http_port) = val.get("httpPort").and_then(Value::as_u64).and_then(|v| u16::try_from(v).ok()) else {
            continue;
        };
        if http_port != port || !port_set.contains(&http_port) {
            continue;
        }
        let Some(csrf) = val.get("csrfToken").and_then(Value::as_str).and_then(valid_csrf_text) else {
            continue;
        };
        let https_port = val
            .get("httpsPort")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .filter(|&p| p > 0 && p != http_port);
        return Some((csrf, http_port, https_port));
    }
    None
}

struct CachedDiscovery {
    fetched_at: Instant,
    endpoints: Vec<ResolvedLsEndpoint>,
}

pub struct AntigravityLsClient {
    executable_path: PathBuf,
    daemon_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    static_endpoints: Option<Vec<ResolvedLsEndpoint>>,
    discovery_ttl: Duration,
    timeout: Duration,
    cache: Mutex<Option<CachedDiscovery>>,
    known_ports: Mutex<HashMap<u32, (u16, Option<u16>)>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ColdWarmLoadResult {
    /// LS loaded the trajectory into `GetAllCascadeTrajectories` and verified root identity.
    Loaded(Value),
    /// LS accepted the read probe (HTTP 200) without populating `GetAllCascadeTrajectories`.
    AcceptedWithoutSummary,
    /// LS explicitly reported trajectory not found (HTTP 404) or non-root subagent mismatch.
    NotFound,
}

impl AntigravityLsClient {
    pub fn new(executable_path: PathBuf, daemon_dir: Option<PathBuf>, timeout_ms: u64) -> Self {
        let data_dir = daemon_dir
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf);
        Self {
            executable_path,
            daemon_dir,
            data_dir,
            static_endpoints: None,
            discovery_ttl: Duration::from_millis(DEFAULT_DISCOVERY_CACHE_TTL_MS),
            timeout: Duration::from_millis(timeout_ms.clamp(200, 30_000)),
            cache: Mutex::new(None),
            known_ports: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_data_dir(mut self, data_dir: Option<PathBuf>) -> Self {
        self.data_dir = data_dir;
        self
    }

    pub fn with_static_endpoints(mut self, endpoints: Vec<ResolvedLsEndpoint>) -> Self {
        self.static_endpoints = Some(endpoints);
        self
    }

    pub fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub fn lookup_catalog_conversation(
        &self,
        conversation_id: &str,
    ) -> crate::serve::hosts::antigravity_catalog::CatalogLookupResult {
        match self.data_dir.as_deref() {
            Some(dir) => crate::serve::hosts::antigravity_catalog::lookup_catalog_conversation(
                dir,
                conversation_id,
            ),
            None => crate::serve::hosts::antigravity_catalog::CatalogLookupResult::CatalogUnavailable,
        }
    }

    pub fn list_catalog_conversations(
        &self,
    ) -> Option<Vec<crate::serve::hosts::antigravity_catalog::CatalogConversation>> {
        let dir = self.data_dir.as_deref()?;
        crate::serve::hosts::antigravity_catalog::list_catalog_root_conversations(dir)
    }

    pub fn has_persisted_conversation_file(&self, conversation_id: &str) -> bool {
        self.data_dir.as_deref().is_some_and(|dir| {
            crate::serve::hosts::antigravity_catalog::has_persisted_conversation_file(
                dir,
                conversation_id,
            )
        })
    }

    pub fn invalidate_discovery_cache(&self) {
        if let Ok(mut guard) = self.cache.lock() {
            *guard = None;
        }
    }

    #[cfg(test)]
    fn seed_discovery_cache_for_test(&self, endpoints: Vec<ResolvedLsEndpoint>) {
        if let Ok(mut guard) = self.cache.lock() {
            *guard = Some(CachedDiscovery {
                fetched_at: Instant::now(),
                endpoints,
            });
        }
    }

    #[cfg(test)]
    fn has_discovery_cache_for_test(&self) -> bool {
        self.cache.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    pub async fn discover_async(
        self: &std::sync::Arc<Self>,
        force_refresh: bool,
    ) -> Result<Vec<ResolvedLsEndpoint>, AntigravityLsError> {
        if let Some(ref static_eps) = self.static_endpoints {
            return Ok(static_eps.clone());
        }
        if !force_refresh {
            if let Ok(guard) = self.cache.lock() {
                if let Some(ref cached) = *guard {
                    if cached.fetched_at.elapsed() < self.discovery_ttl && !cached.endpoints.is_empty()
                    {
                        return Ok(cached.endpoints.clone());
                    }
                }
            }
        }
        let client = std::sync::Arc::clone(self);
        tokio::task::spawn_blocking(move || client.discover(force_refresh))
            .await
            .map_err(|e| AntigravityLsError::Unavailable(format!("discover task failed: {e}")))?
    }

    pub fn discover(&self, force_refresh: bool) -> Result<Vec<ResolvedLsEndpoint>, AntigravityLsError> {
        if let Some(ref static_eps) = self.static_endpoints {
            return Ok(static_eps.clone());
        }
        #[cfg(not(windows))]
        {
            let _ = force_refresh;
            return Ok(Vec::new());
        }
        #[cfg(windows)]
        {
            if !force_refresh {
                if let Ok(guard) = self.cache.lock() {
                    if let Some(ref cached) = *guard {
                        if cached.fetched_at.elapsed() < self.discovery_ttl && !cached.endpoints.is_empty() {
                            return Ok(cached.endpoints.clone());
                        }
                    }
                }
            }

            let raw = crate::win32_discover::win32::discover_matching_processes(&self.executable_path)
                .map_err(AntigravityLsError::Unavailable)?;

            let mut out = Vec::new();
            for item in raw {
                let mut ports = item.ports.clone();
                let mut known_http_port = None;
                let mut known_https_port = None;

                let csrf = if let Some(ref c) = item.csrf {
                    match valid_csrf_text(c) {
                        Some(v) => v,
                        None => continue,
                    }
                } else {
                    let Some(ref ddir) = self.daemon_dir else {
                        continue;
                    };
                    let Some((c, http_port, https_port)) =
                        resolve_hub_record(ddir, item.pid, &item.ports, item.created_ms)
                    else {
                        continue;
                    };
                    known_http_port = Some(http_port);
                    known_https_port = https_port;
                    let mut ordered = vec![http_port];
                    for &p in &item.ports {
                        if p != http_port && ordered.len() < 8 {
                            ordered.push(p);
                        }
                    }
                    ports = ordered;
                    if let Ok(mut kp) = self.known_ports.lock() {
                        kp.insert(item.pid, (http_port, https_port));
                    }
                    c
                };

                out.push(ResolvedLsEndpoint {
                    pid: item.pid,
                    csrf,
                    ports,
                    known_http_port,
                    known_https_port,
                    host_pid: item.host_pid,
                    host_ports: item.host_ports,
                });
            }

            if !out.is_empty() {
                if let Ok(mut guard) = self.cache.lock() {
                    *guard = Some(CachedDiscovery {
                        fetched_at: Instant::now(),
                        endpoints: out.clone(),
                    });
                }
            }
            Ok(out)
        }
    }

    /// Trigger an ultra-lightweight 2-byte on-demand trajectory load in Antigravity LS for a
    /// persisted `NOT_LOADED` conversation (NEVER call from read-only `get_status` / `list`!).
    /// Returns `Ok(Some(summary))` when loaded into `GetAllCascadeTrajectories` and verified as a
    /// root conversation, or `Ok(None)` if not found / excluded.
    pub async fn warm_load_cold_trajectory(
        &self,
        endpoint: &ResolvedLsEndpoint,
        cascade_id: &str,
        known_step_count: Option<u64>,
    ) -> Result<ColdWarmLoadResult, AntigravityLsError> {
        let probe_offset = known_step_count
            .map(|s| s.saturating_add(1_000_000))
            .unwrap_or(100_000_000)
            .clamp(99_999_999, 1_500_000_000);
        match self
            .call_rpc(
                endpoint,
                "GetCascadeTrajectorySteps",
                &json!({
                    "cascadeId": cascade_id,
                    "stepOffset": probe_offset,
                }),
            )
            .await
        {
            Ok(_) => {}
            Err(AntigravityLsError::InvalidResponse(ref msg)) if msg.contains("404") => {
                return Ok(ColdWarmLoadResult::NotFound);
            }
            Err(err) => return Err(err),
        }

        let refreshed = self
            .call_rpc(endpoint, "GetAllCascadeTrajectories", &json!({}))
            .await?;
        let Some(summary) = refreshed
            .get("trajectorySummaries")
            .and_then(|v| v.get(cascade_id))
            .cloned()
        else {
            return Ok(ColdWarmLoadResult::AcceptedWithoutSummary);
        };
        if let Some(root_id) = summary
            .pointer("/trajectoryMetadata/rootConversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if root_id != cascade_id {
                return Ok(ColdWarmLoadResult::NotFound);
            }
        }
        Ok(ColdWarmLoadResult::Loaded(summary))
    }

    pub async fn call_rpc(
        &self,
        endpoint: &ResolvedLsEndpoint,
        method: &str,
        body: &Value,
    ) -> Result<Value, AntigravityLsError> {
        if !matches!(
            method,
            "GetAllCascadeTrajectories"
                | "GetCascadeTrajectorySteps"
                | "GetCascadeTrajectoryGeneratorMetadata"
                | "GetCascadeModelConfigData"
                | "SendUserCascadeMessage"
        ) {
            return Err(AntigravityLsError::UnsupportedMethod(method.to_string()));
        }

        // Prefer known HTTP port and skip known HTTPS port to avoid TLS handshake noise!
        let candidate_ports: Vec<u16> = if let Some(hp) = endpoint.known_http_port {
            vec![hp]
        } else {
            endpoint
                .ports
                .iter()
                .copied()
                .filter(|&p| Some(p) != endpoint.known_https_port)
                .collect()
        };

        let body_bytes = serde_json::to_vec(body)
            .map_err(|e| AntigravityLsError::InvalidResponse(e.to_string()))?;

        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build_http();

        let is_idempotent_read = method != "SendUserCascadeMessage";

        let mut last_err = AntigravityLsError::Unavailable("no candidate ports".to_string());
        let mut saw_http_200 = false;
        for port in candidate_ports {
            let uri = format!("http://127.0.0.1:{port}/{SERVICE}/{method}");
            let req = match Request::builder()
                .method(Method::POST)
                .uri(&uri)
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-codeium-csrf-token", &endpoint.csrf)
                .header("connect-protocol-version", "1")
                .header(header::CONNECTION, "close")
                .body(Full::new(Bytes::from(body_bytes.clone())))
            {
                Ok(r) => r,
                Err(e) => {
                    last_err = AntigravityLsError::Unavailable(e.to_string());
                    continue;
                }
            };

            let resp = match timeout(self.timeout, client.request(req)).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    if !is_idempotent_read && !e.is_connect() {
                        // TCP connection succeeded before transport failed: write request may
                        // already have reached LS. Fail closed without retrying another port
                        // or evicting a healthy discovery cache.
                        return Err(AntigravityLsError::PostSendUncertain(
                            "post-connect transport error".to_string(),
                        ));
                    }
                    last_err = AntigravityLsError::Unavailable(e.to_string());
                    continue;
                }
                Err(_) => {
                    if !is_idempotent_read {
                        // Timeout may have occurred after the write request was transmitted.
                        return Err(AntigravityLsError::PostSendUncertain(
                            "rpc timeout".to_string(),
                        ));
                    }
                    last_err = AntigravityLsError::Unavailable("rpc timeout".to_string());
                    continue;
                }
            };

            let status = resp.status().as_u16();
            if status == 401 || status == 403 {
                self.invalidate_discovery_cache();
                return Err(AntigravityLsError::Unauthorized);
            }
            if status == 400 || status == 404 || status == 422 {
                // Application-level HTTP 4xx on a live LS port MUST NOT invalidate process discovery cache
                return Err(AntigravityLsError::InvalidResponse(format!("http status {status}")));
            }
            if status != 200 {
                if !is_idempotent_read {
                    // Server already received the non-idempotent POST and returned a non-200
                    // status (e.g. 5xx): fail closed without re-sending to another port or
                    // invalidating the live discovery cache.
                    return Err(AntigravityLsError::PostSendUncertain(format!(
                        "http status {status}"
                    )));
                }
                last_err = AntigravityLsError::Unavailable(format!("http status {status}"));
                continue;
            }

            saw_http_200 = true;

            let mut resp_body = resp.into_body();
            let mut raw = Vec::new();
            let mut too_large = false;
            let mut body_timed_out = false;
            let mut stream_err = false;
            loop {
                match timeout(self.timeout, resp_body.frame()).await {
                    Err(_) => {
                        body_timed_out = true;
                        break;
                    }
                    Ok(None) => break,
                    Ok(Some(Ok(frame))) => {
                        if let Some(chunk) = frame.data_ref() {
                            if raw.len().saturating_add(chunk.len()) > MAX_RPC_RESPONSE_BYTES {
                                too_large = true;
                                break;
                            }
                            raw.extend_from_slice(chunk);
                        }
                    }
                    Ok(Some(Err(_))) => {
                        stream_err = true;
                        break;
                    }
                }
            }
            if too_large {
                // Bounded response-cap hit on a live LS port (e.g. gen_metadata binary search):
                // never invalidate process discovery cache!
                return Err(AntigravityLsError::ResponseTooLarge);
            }
            if body_timed_out {
                if !is_idempotent_read {
                    // HTTP 200 headers already confirmed the live LS received/accepted the write.
                    return Err(AntigravityLsError::PostSendUncertain(
                        "rpc body timeout".to_string(),
                    ));
                }
                last_err = AntigravityLsError::Unavailable("rpc body timeout".to_string());
                continue;
            }
            if stream_err {
                if !is_idempotent_read {
                    return Err(AntigravityLsError::PostSendUncertain(
                        "stream error".to_string(),
                    ));
                }
                last_err = AntigravityLsError::InvalidResponse("stream error".to_string());
                continue;
            }
            let parsed: Value = match serde_json::from_slice(&raw) {
                Ok(v) => v,
                Err(e) => {
                    if !is_idempotent_read {
                        return Err(AntigravityLsError::PostSendUncertain(
                            "invalid json response".to_string(),
                        ));
                    }
                    return Err(AntigravityLsError::InvalidResponse(e.to_string()));
                }
            };
            return Ok(parsed);
        }

        if !saw_http_200 {
            self.invalidate_discovery_cache();
        }
        Err(last_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_plan14_errors_and_evaluates_current_vs_historical_failure() {
        let steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
                "errorMessage": { "error": { "shortError": "plan model not specified" } },
                "metadata": { "completedAt": "2026-12-08T10:00:00.000Z" }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_CHECKPOINT"
            }),
        ];
        let fail = evaluate_execution_failure(&steps, Some("CASCADE_RUN_STATUS_IDLE"), None).unwrap();
        assert_eq!(fail.code, "plan_model_not_specified");
        assert!(fail.current);

        let mut progressed_steps = steps.clone();
        progressed_steps.push(json!({
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "DONE"
        }));
        let historical = evaluate_execution_failure(&progressed_steps, Some("CASCADE_RUN_STATUS_IDLE"), None).unwrap();
        assert_eq!(historical.code, "plan_model_not_specified");
        assert!(!historical.current);
    }

    #[test]
    fn extracts_declarative_cascade_config_from_generator_metadata_filtering_chat_mismatch() {
        let mismatched = json!({
            "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535" },
            "chatModel": { "model": "MODEL_FLASH_COMPACT" }
        });
        assert!(extract_cascade_config_from_generator_metadata(&mismatched).is_none());

        let valid = json!({
            "plannerConfig": {
                "planModel": "MODEL_PLACEHOLDER_M535",
                "declarativeMixinConfig": { "enabled": true },
                "useAiCredits": true
            },
            "chatModel": { "model": "MODEL_PLACEHOLDER_M535" }
        });
        let cfg = extract_cascade_config_from_generator_metadata(&valid).unwrap();
        assert_eq!(cfg["plannerConfig"]["planModel"], "MODEL_PLACEHOLDER_M535");
        assert_eq!(cfg["executorConfig"]["useCoreDirect"], true);
    }

    #[derive(Clone, Copy)]
    enum MockPortBehavior {
        OkJson(&'static str),
        BodyTimeoutAfter200,
        StreamErrorAfter200,
        HangBeforeHeaders,
        StatusJson(&'static str, &'static str),
        ResetAfterRequestRead,
        InvalidJsonAfter200,
    }

    async fn spawn_mock_ls_port(
        behavior: MockPortBehavior,
    ) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>, tokio::task::JoinHandle<()>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);

        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                hits_bg.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = timeout(Duration::from_secs(2), sock.read(&mut buf)).await;
                    match behavior {
                        MockPortBehavior::OkJson(body) => {
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                        MockPortBehavior::BodyTimeoutAfter200 => {
                            let partial = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{";
                            let _ = sock.write_all(partial.as_bytes()).await;
                            let _ = sock.flush().await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        MockPortBehavior::StreamErrorAfter200 => {
                            let broken = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\n{";
                            let _ = sock.write_all(broken.as_bytes()).await;
                            let _ = sock.flush().await;
                            drop(sock);
                        }
                        MockPortBehavior::HangBeforeHeaders => {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        MockPortBehavior::StatusJson(status_line, body) => {
                            let resp = format!(
                                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                        MockPortBehavior::ResetAfterRequestRead => {
                            drop(sock);
                        }
                        MockPortBehavior::InvalidJsonAfter200 => {
                            let body = "not-valid-json";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                    }
                });
            }
        });

        (port, hits, handle)
    }

    fn make_multi_port_endpoint(ports: Vec<u16>) -> ResolvedLsEndpoint {
        ResolvedLsEndpoint {
            pid: 4242,
            csrf: "test-csrf-token-123456".to_string(),
            ports,
            known_http_port: None,
            known_https_port: None,
            host_pid: None,
            host_ports: Vec::new(),
        }
    }

    #[tokio::test]
    async fn send_user_cascade_message_fails_closed_on_post_send_and_http_200_errors() {
        use std::sync::atomic::Ordering;

        let cases: &[(&str, MockPortBehavior, &str)] = &[
            (
                "http_200_body_timeout",
                MockPortBehavior::BodyTimeoutAfter200,
                "rpc body timeout",
            ),
            (
                "http_200_stream_error",
                MockPortBehavior::StreamErrorAfter200,
                "stream error",
            ),
            (
                "rpc_headers_timeout",
                MockPortBehavior::HangBeforeHeaders,
                "rpc timeout",
            ),
            (
                "http_500_after_post",
                MockPortBehavior::StatusJson("500 Internal Server Error", "{}"),
                "http status 500",
            ),
            (
                "post_connect_reset",
                MockPortBehavior::ResetAfterRequestRead,
                "post-connect transport error",
            ),
            (
                "http_200_invalid_json",
                MockPortBehavior::InvalidJsonAfter200,
                "invalid json response",
            ),
        ];

        for &(label, behavior, expected_reason) in cases {
            let (p1, hits1, h1) = spawn_mock_ls_port(behavior).await;
            let (p2, hits2, h2) = spawn_mock_ls_port(MockPortBehavior::OkJson(r#"{"ok":true}"#)).await;
            let ep = make_multi_port_endpoint(vec![p1, p2]);
            let client = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 300);
            client.seed_discovery_cache_for_test(vec![ep.clone()]);

            let err = client
                .call_rpc(
                    &ep,
                    "SendUserCascadeMessage",
                    &json!({ "cascadeId": "conv-1", "items": [{ "text": "hi" }] }),
                )
                .await
                .expect_err(label);

            match &err {
                AntigravityLsError::PostSendUncertain(msg) => {
                    assert_eq!(msg, expected_reason, "case={label}");
                }
                other => panic!("case={label}: expected PostSendUncertain({expected_reason}), got {other:?}"),
            }
            assert!(err.is_post_send_uncertain(), "case={label}");
            assert_eq!(hits1.load(Ordering::SeqCst), 1, "case={label}: p1 hit count");
            assert_eq!(
                hits2.load(Ordering::SeqCst),
                0,
                "case={label}: non-idempotent write MUST NOT retry second port"
            );
            assert!(
                client.has_discovery_cache_for_test(),
                "case={label}: healthy discovery cache MUST NOT be invalidated"
            );

            h1.abort();
            h2.abort();
        }
    }

    #[tokio::test]
    async fn send_user_cascade_message_retries_only_on_pre_connect_refused_and_handles_auth_4xx() {
        use std::sync::atomic::Ordering;
        use tokio::net::TcpListener;

        // Allocate an unbound loopback port so TCP connect fails before any byte is sent.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        // 1) Pre-connect ECONNREFUSED on first port -> safe to try second port once.
        let (p_live, hits_live, h_live) =
            spawn_mock_ls_port(MockPortBehavior::OkJson(r#"{"accepted":true}"#)).await;
        let ep_failover = make_multi_port_endpoint(vec![closed_port, p_live]);
        let client_failover = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 5_000);
        client_failover.seed_discovery_cache_for_test(vec![ep_failover.clone()]);

        let ok = client_failover
            .call_rpc(
                &ep_failover,
                "SendUserCascadeMessage",
                &json!({ "cascadeId": "conv-2", "items": [{ "text": "hello" }] }),
            )
            .await
            .expect("connect refused before send should fail over safely");
        assert_eq!(ok["accepted"], true);
        assert_eq!(hits_live.load(Ordering::SeqCst), 1);
        assert!(client_failover.has_discovery_cache_for_test());
        h_live.abort();

        // 2) All candidate ports refuse connect -> Unavailable + discovery cache invalidated.
        let ep_all_closed = make_multi_port_endpoint(vec![closed_port]);
        let client_closed = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 5_000);
        client_closed.seed_discovery_cache_for_test(vec![ep_all_closed.clone()]);
        let err_closed = client_closed
            .call_rpc(&ep_all_closed, "SendUserCascadeMessage", &json!({}))
            .await
            .expect_err("all closed ports must fail");
        assert!(matches!(err_closed, AntigravityLsError::Unavailable(_)));
        assert!(!err_closed.is_post_send_uncertain());
        assert!(!client_closed.has_discovery_cache_for_test());

        // 3) HTTP 401 -> Unauthorized, no second port retry, discovery cache invalidated.
        let (p401, hits401, h401) =
            spawn_mock_ls_port(MockPortBehavior::StatusJson("401 Unauthorized", "{}")).await;
        let (p2, hits2, h2) =
            spawn_mock_ls_port(MockPortBehavior::OkJson(r#"{"ok":true}"#)).await;
        let ep_401 = make_multi_port_endpoint(vec![p401, p2]);
        let client_401 = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 500);
        client_401.seed_discovery_cache_for_test(vec![ep_401.clone()]);
        let err_401 = client_401
            .call_rpc(&ep_401, "SendUserCascadeMessage", &json!({}))
            .await
            .expect_err("401 must fail");
        assert!(matches!(err_401, AntigravityLsError::Unauthorized));
        assert!(!err_401.is_post_send_uncertain());
        assert_eq!(hits401.load(Ordering::SeqCst), 1);
        assert_eq!(hits2.load(Ordering::SeqCst), 0);
        assert!(!client_401.has_discovery_cache_for_test());
        h401.abort();
        h2.abort();

        // 4) HTTP 400 -> InvalidResponse("http status 400"), not post-send uncertain, cache preserved.
        let (p400, hits400, h400) =
            spawn_mock_ls_port(MockPortBehavior::StatusJson("400 Bad Request", "{}")).await;
        let (p3, hits3, h3) =
            spawn_mock_ls_port(MockPortBehavior::OkJson(r#"{"ok":true}"#)).await;
        let ep_400 = make_multi_port_endpoint(vec![p400, p3]);
        let client_400 = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 500);
        client_400.seed_discovery_cache_for_test(vec![ep_400.clone()]);
        let err_400 = client_400
            .call_rpc(&ep_400, "SendUserCascadeMessage", &json!({}))
            .await
            .expect_err("400 must fail");
        assert!(matches!(
            err_400,
            AntigravityLsError::InvalidResponse(ref msg) if msg == "http status 400"
        ));
        assert!(!err_400.is_post_send_uncertain());
        assert_eq!(hits400.load(Ordering::SeqCst), 1);
        assert_eq!(hits3.load(Ordering::SeqCst), 0);
        assert!(client_400.has_discovery_cache_for_test());
        h400.abort();
        h3.abort();
    }

    #[tokio::test]
    async fn idempotent_read_rpc_falls_back_across_ports_and_preserves_cache_after_http_200() {
        use std::sync::atomic::Ordering;

        // 1) Read RPC with [body_timeout, ok] falls back to second port and succeeds.
        let (p1, hits1, h1) = spawn_mock_ls_port(MockPortBehavior::BodyTimeoutAfter200).await;
        let (p2, hits2, h2) =
            spawn_mock_ls_port(MockPortBehavior::OkJson(r#"{"trajectorySummaries":{}}"#)).await;
        let ep = make_multi_port_endpoint(vec![p1, p2]);
        let client = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 300);
        client.seed_discovery_cache_for_test(vec![ep.clone()]);

        let res = client
            .call_rpc(&ep, "GetAllCascadeTrajectories", &json!({}))
            .await
            .expect("idempotent read should fall back to healthy second port");
        assert!(res.get("trajectorySummaries").is_some());
        assert_eq!(hits1.load(Ordering::SeqCst), 1);
        assert_eq!(hits2.load(Ordering::SeqCst), 1);
        assert!(client.has_discovery_cache_for_test());
        h1.abort();
        h2.abort();

        // 2) Single-port read RPC hitting HTTP 200 then body timeout MUST NOT invalidate cache.
        let (p3, hits3, h3) = spawn_mock_ls_port(MockPortBehavior::BodyTimeoutAfter200).await;
        let ep_single = make_multi_port_endpoint(vec![p3]);
        let client_single = AntigravityLsClient::new(PathBuf::from("ls.exe"), None, 300);
        client_single.seed_discovery_cache_for_test(vec![ep_single.clone()]);

        let err = client_single
            .call_rpc(&ep_single, "GetAllCascadeTrajectories", &json!({}))
            .await
            .expect_err("single port body timeout must fail");
        assert!(matches!(
            err,
            AntigravityLsError::Unavailable(ref msg) if msg == "rpc body timeout"
        ));
        assert_eq!(hits3.load(Ordering::SeqCst), 1);
        assert!(
            client_single.has_discovery_cache_for_test(),
            "HTTP 200 already proved the discovered LS port is alive"
        );
        h3.abort();
    }
}
