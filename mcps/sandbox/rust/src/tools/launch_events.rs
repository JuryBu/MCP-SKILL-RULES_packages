//! `sandbox_launch` 原生终态事件唤醒模块（零 Node 依赖、受信任路径、幂等回执与防泄密）。
//!
//! 设计不变量：
//! 1. 严格 opt-in：仅当调用方显式开启 `onTerminalEvent` 时才发射；发射器失败绝不改变任务原终态或退出码。
//! 2. 规范终态单一导出：`launch_worker` 与 `LaunchManager` 共享 `derive_terminal_outcome`，保证不同路径
//!    对同一任务导出一致的 `(status, terminal_state, error_code, terminal_confirmed)`。
//! 3. 逻辑任务稳定去重键：固定使用 `eventId = "sandbox-launch:<taskId>"`，绝不随重算分支或重试更换。
//! 4. 隐私红线：绝不发送绝对 `cwd`、原始 `error` 文案、完整命令、stdout/stderr 或凭据；仅发脱敏结构化字段。
//! 5. 受信边界：只认服务端自身环境与受信任用户配置中的绝对常规文件路径（非 symlink/reparse point、不在任务
//!    `cwd` 下、绝不查 `PATH`、绝不从任务环境读取凭据、绝不自动落入 Agent `event-hooks.json` 的默认 sink）。
//! 6. 诚实回执：解析 `comm-core emit` stdout 业务回执，明确区分 `accepted` / `no_match` / `unmatched_or_deduped` /
//!    `backpressure` / `failed` / `skipped`；`0/0` 绝不谎报 `accepted`，也不换键重发。

use super::launch_registry::{
    read_json_regular_retry, write_json_atomic, LaunchTask, TaskStatus,
};
use crate::win_job::now_epoch_ms;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub(super) const DEFAULT_EMITTER_HOST: &str = "antigravity";
pub(super) const DEFAULT_EMITTER_CONVERSATION_ID: &str = "sandbox-launch";
pub(super) const DEFAULT_EMITTER_DISPLAY_ID: &str = "antigravity:sandbox-launch";
pub(super) const MAX_DELIVERY_ATTEMPTS: u32 = 3;
pub(super) const UNKNOWN_WORKER_WAIT_CAP_MS: u64 = MAX_HOOK_TIMEOUT_MS + 15_000;

const DEFAULT_HOOK_TIMEOUT_MS: u64 = 5_000;
const MIN_HOOK_TIMEOUT_MS: u64 = 500;
const MAX_HOOK_TIMEOUT_MS: u64 = 15_000;
const MAX_CONFIG_BYTES: u64 = 128 * 1024;
const MAX_JSONL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_METADATA_KEYS: usize = 16;
const MAX_METADATA_BYTES: usize = 1024;
const MAX_HOOK_STDOUT_BYTES: usize = 64 * 1024;
const RETRY_BACKOFF_MS: [u64; 3] = [2_000, 10_000, 30_000];

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

static TOPIC_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$").expect("valid topic regex"));
static SINK_NAME_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9._-]{1,64}$").expect("valid sink regex"));
static HOST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9._-]{1,64}$").expect("valid host regex"));
static SAFE_TRACE_ID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$").expect("valid trace regex"));
static SAFE_CONV_ID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$").expect("valid conv regex"));
static SAFE_OWNER_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$").expect("valid owner regex"));
static SAFE_SCALAR_META_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9._:-]{1,64}$").expect("valid scalar regex"));
static SENSITIVE_META_KEY_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:path|dir|file|secret|token|key|password|auth|prompt|content|body|text|summary|note|desc|label|memo|url|uri|cookie|credential|message|input|output)",
    )
    .expect("valid sensitive key regex")
});
static SENSITIVE_META_VALUE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:[a-zA-Z]:[\\/]|\\\\|~[\\/]|/(?:Users|home|etc|tmp)/|\.env\b|AIza[0-9A-Za-z_-]{15,}|gh[pousr]_[0-9A-Za-z_]{10,}|github_pat_[0-9A-Za-z_]{10,}|sk-[a-zA-Z0-9]{10,}|Bearer\s+[a-zA-Z0-9._-]+|[?&](?:key|token|secret|auth)=)",
    )
    .expect("valid sensitive value regex")
});

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum LaunchTerminalEventState {
    Done,
    Failed,
    Stopped,
    MemoryLimit,
}

impl LaunchTerminalEventState {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
            Self::MemoryLimit => "memory_limit",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DeliveryState {
    Pending,
    Accepted,
    NoMatch,
    UnmatchedOrDeduped,
    Backpressure,
    Failed,
    Skipped,
}

impl DeliveryState {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::NoMatch => "no_match",
            Self::UnmatchedOrDeduped => "unmatched_or_deduped",
            Self::Backpressure => "backpressure",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }

    pub(super) fn is_settled(self, attempts: u32) -> bool {
        match self {
            Self::Accepted | Self::NoMatch | Self::UnmatchedOrDeduped | Self::Skipped => true,
            Self::Pending | Self::Backpressure | Self::Failed => attempts >= MAX_DELIVERY_ATTEMPTS,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LaunchTerminalEventConfig {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<LaunchTerminalEventState>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sink: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TerminalEventDelivery {
    pub event_id: String,
    pub state: DeliveryState,
    pub attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_attempt_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emitted_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evaluated_subscriptions: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_subscriptions: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_deliveries: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_backpressure: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emitter_source: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EventReceiptFile {
    pub launch_token: Option<String>,
    pub delivery: TerminalEventDelivery,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum ResolvedSink {
    NativeCommCore {
        executable: PathBuf,
        #[serde(skip_serializing_if = "Option::is_none")]
        facade_registry: Option<PathBuf>,
        timeout_ms: u64,
    },
    CommandHook {
        sink_name: String,
        command: PathBuf,
        args: Vec<String>,
        timeout_ms: u64,
    },
}

impl ResolvedSink {
    pub(super) fn source_label(&self) -> &'static str {
        match self {
            Self::NativeCommCore { .. } => "native_comm_core",
            Self::CommandHook { .. } => "hook_config",
        }
    }

    pub(super) fn emitter_id(&self) -> &'static str {
        match self {
            Self::NativeCommCore { .. } => DEFAULT_EMITTER_DISPLAY_ID,
            Self::CommandHook { .. } => "configured_hook",
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct EmitterProbe {
    pub configured: bool,
    pub source: Option<&'static str>,
    pub emitter_id: Option<&'static str>,
    pub registered_sinks: Vec<String>,
}

impl EmitterProbe {
    pub(super) fn to_json(&self) -> Value {
        json!({
            "emitterConfigured": self.configured,
            "source": self.source,
            "emitterId": self.emitter_id,
            "registeredSinks": self.registered_sinks,
            "defaultTopicPrefix": "sandbox.launch.",
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TerminalOutcome {
    pub status: TaskStatus,
    pub terminal_state: LaunchTerminalEventState,
    pub error_code: Option<&'static str>,
    pub terminal_confirmed: bool,
}

pub(super) fn stable_event_id(task_id: &str) -> String {
    format!("sandbox-launch:{task_id}")
}

/// 唯一规范终态导出函数：`launch_worker` 与 `LaunchManager` 共同调用，确保双侧导出完全一致，
/// 绝不泄漏原始错误文案或内部路径。
pub(super) fn derive_terminal_outcome(
    status: TaskStatus,
    exit_code: Option<i64>,
    signal: Option<&str>,
    memory_limit_hit: bool,
    start_error_type: Option<&str>,
    status_reason: Option<&str>,
    terminal_confirmed: bool,
) -> TerminalOutcome {
    if memory_limit_hit || status_reason == Some("memory_limit") {
        return TerminalOutcome {
            status: TaskStatus::Failed,
            terminal_state: LaunchTerminalEventState::MemoryLimit,
            error_code: Some("memory_limit"),
            terminal_confirmed,
        };
    }
    if signal == Some("stopped") || status_reason == Some("stopped") {
        return TerminalOutcome {
            status: TaskStatus::Failed,
            terminal_state: LaunchTerminalEventState::Stopped,
            error_code: Some("stopped"),
            terminal_confirmed,
        };
    }
    if !terminal_confirmed {
        let code = match status_reason {
            Some("job cleanup unconfirmed") => "job_cleanup_unconfirmed",
            Some(r) if r.contains("PID 启动标识不匹配") => "pid_identity_mismatch",
            Some(r) if r.contains("未取得有效完成标记") => "worker_exited_without_marker",
            _ => "terminal_unconfirmed",
        };
        return TerminalOutcome {
            status: TaskStatus::Failed,
            terminal_state: LaunchTerminalEventState::Failed,
            error_code: Some(code),
            terminal_confirmed: false,
        };
    }
    match start_error_type.or(status_reason) {
        Some("working_directory_missing") => {
            return TerminalOutcome {
                status: TaskStatus::Failed,
                terminal_state: LaunchTerminalEventState::Failed,
                error_code: Some("working_directory_missing"),
                terminal_confirmed,
            };
        }
        Some("payload_start_failed") => {
            return TerminalOutcome {
                status: TaskStatus::Failed,
                terminal_state: LaunchTerminalEventState::Failed,
                error_code: Some("payload_start_failed"),
                terminal_confirmed,
            };
        }
        _ => {}
    }
    if status == TaskStatus::Done && exit_code == Some(0) {
        TerminalOutcome {
            status: TaskStatus::Done,
            terminal_state: LaunchTerminalEventState::Done,
            error_code: None,
            terminal_confirmed: true,
        }
    } else {
        TerminalOutcome {
            status: TaskStatus::Failed,
            terminal_state: LaunchTerminalEventState::Failed,
            error_code: Some(if exit_code.is_some() {
                "nonzero_exit"
            } else {
                "task_failed"
            }),
            terminal_confirmed,
        }
    }
}

pub(super) fn derive_task_outcome(task: &LaunchTask) -> TerminalOutcome {
    let reason = task.status_reason.as_deref();
    let confirmed = match reason {
        Some("job cleanup unconfirmed") => false,
        Some(r) if r.contains("PID 启动标识不匹配") || r.contains("未取得有效完成标记") => false,
        _ => task.status == TaskStatus::Done || task.exit_code.is_some() || reason == Some("working_directory_missing") || reason == Some("payload_start_failed") || reason == Some("memory_limit") || reason == Some("stopped"),
    };
    let signal = (reason == Some("stopped")).then_some("stopped");
    let start_err = match reason {
        Some("working_directory_missing") | Some("payload_start_failed") => reason,
        _ => None,
    };
    derive_terminal_outcome(
        task.status,
        task.exit_code,
        signal,
        task.memory_limit_hit == Some(true),
        start_err,
        reason,
        confirmed,
    )
}

pub(super) fn parse_and_validate_config(
    raw: Option<Value>,
) -> Result<Option<LaunchTerminalEventConfig>, String> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(obj) = val.as_object() else {
        return Err("onTerminalEvent 必须是对象".into());
    };
    const ALLOWED_KEYS: &[&str] = &[
        "enabled",
        "topic",
        "events",
        "sink",
        "traceId",
        "callerHost",
        "callerConversationId",
        "metadata",
    ];
    for key in obj.keys() {
        if !ALLOWED_KEYS.contains(&key.as_str()) {
            return Err(format!("onTerminalEvent 包含未知字段: {key}"));
        }
    }
    let enabled = match obj.get("enabled") {
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("onTerminalEvent.enabled 必须是布尔值".into()),
        None => {
            return Err("onTerminalEvent 必须显式指定布尔字段 enabled（true 启用 / false 关闭）".into());
        }
    };
    if !enabled {
        return Ok(None);
    }
    let topic = match obj.get("topic") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !TOPIC_RE.is_match(trimmed) {
                return Err(
                    "onTerminalEvent.topic 须匹配 ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$".into(),
                );
            }
            Some(trimmed.to_owned())
        }
        Some(_) => return Err("onTerminalEvent.topic 必须是字符串".into()),
    };
    let events = match obj.get("events") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => {
            if arr.is_empty() || arr.len() > 4 {
                return Err("onTerminalEvent.events 须为 1–4 项的非空数组".into());
            }
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "onTerminalEvent.events 每项必须是字符串".to_owned())?;
                let parsed = match s {
                    "done" => LaunchTerminalEventState::Done,
                    "failed" => LaunchTerminalEventState::Failed,
                    "stopped" => LaunchTerminalEventState::Stopped,
                    "memory_limit" => LaunchTerminalEventState::MemoryLimit,
                    other => {
                        return Err(format!(
                            "onTerminalEvent.events 不支持的状态: {other}（仅支持 done/failed/stopped/memory_limit）"
                        ))
                    }
                };
                if !out.contains(&parsed) {
                    out.push(parsed);
                }
            }
            Some(out)
        }
        Some(_) => return Err("onTerminalEvent.events 必须是字符串数组".into()),
    };
    let sink = match obj.get("sink") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !SINK_NAME_RE.is_match(trimmed) {
                return Err("onTerminalEvent.sink 须为 1–64 位字母/数字/._- 标识".into());
            }
            Some(trimmed.to_owned())
        }
        Some(_) => return Err("onTerminalEvent.sink 必须是字符串".into()),
    };
    let trace_id = match obj.get("traceId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !SAFE_TRACE_ID_RE.is_match(trimmed) || SENSITIVE_META_VALUE_RE.is_match(trimmed) {
                return Err(
                    "onTerminalEvent.traceId 须匹配 ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$ 且不含敏感特征"
                        .into(),
                );
            }
            Some(trimmed.to_owned())
        }
        Some(_) => return Err("onTerminalEvent.traceId 必须是字符串".into()),
    };
    let caller_host = match obj.get("callerHost") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !HOST_RE.is_match(trimmed) {
                return Err("onTerminalEvent.callerHost 须为 1–64 位合法宿主标识".into());
            }
            Some(trimmed.to_owned())
        }
        Some(_) => return Err("onTerminalEvent.callerHost 必须是字符串".into()),
    };
    let caller_conversation_id = match obj.get("callerConversationId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !SAFE_CONV_ID_RE.is_match(trimmed) || SENSITIVE_META_VALUE_RE.is_match(trimmed) {
                return Err(
                    "onTerminalEvent.callerConversationId 须匹配 ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$ 且不含敏感特征"
                        .into(),
                );
            }
            Some(trimmed.to_owned())
        }
        Some(_) => return Err("onTerminalEvent.callerConversationId 必须是字符串".into()),
    };
    let metadata = match obj.get("metadata") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(validate_metadata(map)?),
        Some(_) => return Err("onTerminalEvent.metadata 必须是对象".into()),
    };

    Ok(Some(LaunchTerminalEventConfig {
        enabled: true,
        topic,
        events,
        sink,
        trace_id,
        caller_host,
        caller_conversation_id,
        metadata,
    }))
}

fn validate_metadata(raw: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    if raw.len() > MAX_METADATA_KEYS {
        return Err(format!(
            "onTerminalEvent.metadata 最多允许 {MAX_METADATA_KEYS} 个字段"
        ));
    }
    let mut out = Map::new();
    for (k, v) in raw {
        let key = k.trim();
        if key.is_empty()
            || key.len() > 64
            || has_control_chars(key)
            || !SAFE_SCALAR_META_RE.is_match(key)
        {
            return Err(format!("onTerminalEvent.metadata 键名不合法: {k}"));
        }
        if SENSITIVE_META_KEY_RE.is_match(key) {
            return Err(format!(
                "onTerminalEvent.metadata 禁止敏感/路径类键名: {key}"
            ));
        }
        match v {
            Value::String(s) => {
                let trimmed = s.trim();
                if !SAFE_SCALAR_META_RE.is_match(trimmed)
                    || SENSITIVE_META_VALUE_RE.is_match(trimmed)
                {
                    return Err(format!(
                        "onTerminalEvent.metadata[{key}] 仅允许 1–64 位安全短标量（禁路径/空格/凭据）"
                    ));
                }
                out.insert(key.to_owned(), Value::String(trimmed.to_owned()));
            }
            Value::Number(n) if n.is_f64() || n.is_i64() || n.is_u64() => {
                out.insert(key.to_owned(), Value::Number(n.clone()));
            }
            Value::Bool(b) => {
                out.insert(key.to_owned(), Value::Bool(*b));
            }
            _ => {
                return Err(format!(
                    "onTerminalEvent.metadata[{key}] 仅支持短字符串、数值或布尔值"
                ));
            }
        }
    }
    let serialized = serde_json::to_vec(&out).map_err(|e| e.to_string())?;
    if serialized.len() > MAX_METADATA_BYTES {
        return Err(format!(
            "onTerminalEvent.metadata 序列化大小超过 {MAX_METADATA_BYTES} 字节上限"
        ));
    }
    Ok(out)
}

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn sanitize_event_owner(owner: &str) -> String {
    let trimmed = owner.trim();
    if SAFE_OWNER_RE.is_match(trimmed) && !SENSITIVE_META_VALUE_RE.is_match(trimmed) {
        return trimmed.to_owned();
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    format!(
        "redacted:{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

fn is_reparse_or_symlink_meta(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn has_reparse_or_unreadable_ancestor(path: &Path) -> bool {
    for ancestor in path.ancestors().skip(1) {
        // 根目录本身（如 C:\ 或 /）无父目录，不作 junction 拒绝
        if ancestor.parent().is_none() {
            break;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if is_reparse_or_symlink_meta(&meta) {
                    return true;
                }
            }
            Err(_) => return true, // fail-closed
        }
    }
    false
}

/// 判断 `task_cwd` 是否为用户家目录本身或其祖先（如 `C:\Users\Alice` 或 `C:\`）。
/// 该类特殊目录运行普通任务时，不应误杀服务端固有信任路径（`~/.gemini/config/mcp_config.json` 与 `launches_dir`）；
/// 普通项目目录则 100% 强制禁止发射器/配置位于 `task_cwd` 下。
fn is_home_or_ancestor_cwd(canon_cwd: &Path) -> bool {
    let Some(home) = home_dir().and_then(|h| fs::canonicalize(h).ok()) else {
        return false;
    };
    home.starts_with(canon_cwd)
}

/// 严格校验受信任常规文件路径：必须为绝对路径、存在、是常规文件、文件与全部非根祖先目录均非 symlink/reparse point，
/// 且不能位于调用方项目任务 `cwd` 之下（`canonicalize(cwd)` 失败一律 fail-closed）。
#[cfg(test)]
pub(super) fn is_trusted_regular_file(path: &Path, task_cwd: Option<&Path>) -> bool {
    is_trusted_regular_file_inner(path, task_cwd, false)
}

fn is_trusted_regular_file_inner(
    path: &Path,
    task_cwd: Option<&Path>,
    allow_system_root_overlap: bool,
) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if is_reparse_or_symlink_meta(&meta) || !meta.file_type().is_file() {
        return false;
    }
    if has_reparse_or_unreadable_ancestor(path) {
        return false;
    }
    if let Some(cwd) = task_cwd {
        let Ok(canon_file) = fs::canonicalize(path) else {
            return false;
        };
        let Ok(canon_cwd) = fs::canonicalize(cwd) else {
            return false; // fail-closed
        };
        if canon_file.starts_with(&canon_cwd)
            && !(allow_system_root_overlap && is_home_or_ancestor_cwd(&canon_cwd))
        {
            return false;
        }
    }
    true
}

fn is_trusted_dir_inner(
    dir: &Path,
    task_cwd: Option<&Path>,
    allow_system_root_overlap: bool,
) -> bool {
    if !dir.is_absolute() {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return false;
    };
    if is_reparse_or_symlink_meta(&meta) || !meta.file_type().is_dir() {
        return false;
    }
    if has_reparse_or_unreadable_ancestor(dir) {
        return false;
    }
    if let Some(cwd) = task_cwd {
        let Ok(canon_dir) = fs::canonicalize(dir) else {
            return false;
        };
        let Ok(canon_cwd) = fs::canonicalize(cwd) else {
            return false; // fail-closed
        };
        if canon_dir.starts_with(&canon_cwd)
            && !(allow_system_root_overlap && is_home_or_ancestor_cwd(&canon_cwd))
        {
            return false;
        }
    }
    true
}

fn is_comm_core_binary_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    {
        name.eq_ignore_ascii_case("comm-core.exe")
    }
    #[cfg(not(windows))]
    {
        name == "comm-core"
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn read_trusted_json(
    path: &Path,
    task_cwd: Option<&Path>,
    allow_system_root_overlap: bool,
) -> Option<Value> {
    if !is_trusted_regular_file_inner(path, task_cwd, allow_system_root_overlap) {
        return None;
    }
    let file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if is_reparse_or_symlink_meta(&meta) || !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return None;
    }
    let raw = std::str::from_utf8(&bytes).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// 仅从服务端受信任配置加载 launch 专属 command hook sinks（绝不回退读取 Agent 的 `event-hooks.json`）。
fn load_launch_hook_sinks(
    launches_dir: &Path,
    task_cwd: Option<&Path>,
) -> HashMap<String, ResolvedSink> {
    let mut sinks = HashMap::new();
    let mut candidates: Vec<(PathBuf, bool)> = Vec::new();
    if let Some(raw) = std::env::var_os("SANDBOX_LAUNCH_EVENT_HOOK_CONFIG") {
        let p = PathBuf::from(raw);
        if p.is_absolute() {
            candidates.push((p, true));
        }
    }
    if is_trusted_dir_inner(launches_dir, task_cwd, true) {
        candidates.push((launches_dir.join("event-hooks.json"), true));
    }

    for (cfg_path, allow_home_overlap) in candidates {
        let Some(doc) = read_trusted_json(&cfg_path, task_cwd, allow_home_overlap) else {
            continue;
        };
        let table = doc.get("sinks").unwrap_or(&doc);
        let Some(obj) = table.as_object() else {
            continue;
        };
        for (name, entry) in obj {
            if sinks.contains_key(name) || !SINK_NAME_RE.is_match(name) {
                continue;
            }
            let Some(rec) = entry.as_object() else {
                continue;
            };
            if rec.get("type").and_then(Value::as_str) != Some("command") {
                continue;
            }
            let Some(cmd_raw) = rec
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let cmd_path = PathBuf::from(cmd_raw);
            if !is_trusted_regular_file_inner(&cmd_path, task_cwd, true) {
                continue;
            }
            let Some(args_arr) = rec.get("args").and_then(Value::as_array) else {
                continue;
            };
            let mut args = Vec::with_capacity(args_arr.len());
            let mut valid_args = true;
            for item in args_arr {
                if let Some(s) = item.as_str() {
                    args.push(s.to_owned());
                } else {
                    valid_args = false;
                    break;
                }
            }
            if !valid_args {
                continue;
            }
            let timeout_ms = rec
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .map(|v| v.clamp(MIN_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS))
                .unwrap_or(DEFAULT_HOOK_TIMEOUT_MS);
            sinks.insert(
                name.clone(),
                ResolvedSink::CommandHook {
                    sink_name: name.clone(),
                    command: cmd_path,
                    args,
                    timeout_ms,
                },
            );
        }
    }
    sinks
}

/// 仅从受信任服务端环境变量或 `~/.gemini/config/mcp_config.json` 发现原生 `comm-core.exe`（绝不查 `PATH`）。
fn discover_native_comm_core(task_cwd: Option<&Path>) -> Option<ResolvedSink> {
    if let Some(raw) = std::env::var_os("SANDBOX_LAUNCH_COMM_CORE_BIN") {
        let bin = PathBuf::from(raw);
        if is_comm_core_binary_name(&bin) && is_trusted_regular_file_inner(&bin, task_cwd, true) {
            let facade_registry = std::env::var_os("COMMUNICATION_CORE_FACADE_REGISTRY")
                .map(PathBuf::from)
                .filter(|p| is_trusted_regular_file_inner(p, task_cwd, true));
            return Some(ResolvedSink::NativeCommCore {
                executable: bin,
                facade_registry,
                timeout_ms: DEFAULT_HOOK_TIMEOUT_MS,
            });
        }
        return None;
    }

    let home = home_dir()?;
    for cfg_path in [
        home.join(".gemini").join("config").join("mcp_config.json"),
        home.join(".gemini")
            .join("antigravity")
            .join("mcp_config.json"),
    ] {
        let Some(doc) = read_trusted_json(&cfg_path, task_cwd, true) else {
            continue;
        };
        let Some(cc) = doc
            .get("mcpServers")
            .and_then(|m| m.get("communication-core"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        let Some(cmd_raw) = cc
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let bin = PathBuf::from(cmd_raw);
        if !is_comm_core_binary_name(&bin) || !is_trusted_regular_file_inner(&bin, task_cwd, true) {
            continue;
        }
        let facade_registry = cc
            .get("env")
            .and_then(|e| e.get("COMMUNICATION_CORE_FACADE_REGISTRY"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| is_trusted_regular_file_inner(p, task_cwd, true));
        return Some(ResolvedSink::NativeCommCore {
            executable: bin,
            facade_registry,
            timeout_ms: DEFAULT_HOOK_TIMEOUT_MS,
        });
    }
    None
}

pub(super) fn probe_emitter(launches_dir: &Path, task_cwd: Option<&Path>) -> EmitterProbe {
    let hooks = load_launch_hook_sinks(launches_dir, task_cwd);
    let native = discover_native_comm_core(task_cwd);
    let mut registered: Vec<String> = hooks.keys().cloned().collect();
    if native.is_some() && !registered.iter().any(|s| s == "native") {
        registered.push("native".to_owned());
    }
    registered.sort();

    // 默认解析优先使用 launch 专属 hook 的 "default"，否则走受信任自动发现的原生 comm-core.exe
    let default_sink = hooks.get("default").cloned().or(native);
    EmitterProbe {
        configured: default_sink.is_some(),
        source: default_sink.as_ref().map(ResolvedSink::source_label),
        emitter_id: default_sink.as_ref().map(ResolvedSink::emitter_id),
        registered_sinks: registered,
    }
}

/// 按显式 sink 严格解析目标发射器：显式指定了不存在的 sink 或指定 `"native"` 但本机无受信任 `comm-core.exe` 时，
/// 返回 `Err` 明确拒收，绝不静默改走别的目的地！
pub(super) fn resolve_sink_for_config(
    launches_dir: &Path,
    task_cwd: Option<&Path>,
    cfg: &LaunchTerminalEventConfig,
) -> Result<Option<ResolvedSink>, String> {
    let hooks = load_launch_hook_sinks(launches_dir, task_cwd);
    let native = discover_native_comm_core(task_cwd);
    match cfg.sink.as_deref() {
        None | Some("default") => Ok(hooks.get("default").cloned().or(native)),
        Some("native") => match native {
            Some(s) => Ok(Some(s)),
            None => Err(
                "onTerminalEvent.sink=\"native\" 未找到受信任的 comm-core.exe，已拒绝降级到其他目的地"
                    .into(),
            ),
        },
        Some(explicit) => match hooks.get(explicit).cloned() {
            Some(s) => Ok(Some(s)),
            None => Err(format!(
                "onTerminalEvent.sink=\"{explicit}\" 未在受信任 launch hook 配置中注册，已拒绝改走其他目的地"
            )),
        },
    }
}

fn minimal_hook_env(extra_facade_registry: Option<&Path>) -> HashMap<String, String> {
    const ALLOW: &[&str] = &[
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "COMSPEC",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "TMP",
        "TEMP",
        "LOCALAPPDATA",
        "APPDATA",
    ];
    let mut env = HashMap::new();
    let mut seen_lower = HashSet::new();
    for (k, v) in std::env::vars() {
        if ALLOW.iter().any(|allowed| allowed.eq_ignore_ascii_case(&k)) {
            let lower = k.to_ascii_lowercase();
            if cfg!(windows) {
                if seen_lower.insert(lower) {
                    env.insert(k, v);
                }
            } else {
                env.insert(k, v);
            }
        }
    }
    if let Some(reg) = extra_facade_registry {
        env.insert(
            "COMMUNICATION_CORE_FACADE_REGISTRY".to_owned(),
            reg.to_string_lossy().into_owned(),
        );
    }
    env
}

/// 对从磁盘恢复的配置做发射前二次校验与脱敏，防磁盘篡改绕过入口校验。
fn sanitize_recovered_config(cfg: &LaunchTerminalEventConfig) -> LaunchTerminalEventConfig {
    let topic = cfg
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| TOPIC_RE.is_match(s))
        .map(str::to_owned);
    let trace_id = cfg
        .trace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| SAFE_TRACE_ID_RE.is_match(s) && !SENSITIVE_META_VALUE_RE.is_match(s))
        .map(str::to_owned);
    let caller_host = cfg
        .caller_host
        .as_deref()
        .map(str::trim)
        .filter(|s| HOST_RE.is_match(s))
        .map(str::to_owned);
    let caller_conversation_id = cfg
        .caller_conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| SAFE_CONV_ID_RE.is_match(s) && !SENSITIVE_META_VALUE_RE.is_match(s))
        .map(str::to_owned);
    let metadata = cfg
        .metadata
        .as_ref()
        .and_then(|m| validate_metadata(m).ok())
        .filter(|m| !m.is_empty());
    LaunchTerminalEventConfig {
        enabled: cfg.enabled,
        topic,
        events: cfg.events.clone(),
        sink: cfg
            .sink
            .as_deref()
            .map(str::trim)
            .filter(|s| SINK_NAME_RE.is_match(s))
            .map(str::to_owned),
        trace_id,
        caller_host,
        caller_conversation_id,
        metadata,
    }
}

fn build_envelope(
    task: &LaunchTask,
    raw_cfg: &LaunchTerminalEventConfig,
    outcome: TerminalOutcome,
    started_at_ms: u64,
    finished_at_ms: u64,
    peak_memory_mb: Option<u64>,
    memory_limit_hit: bool,
    exit_code: Option<i64>,
    signal: Option<&str>,
) -> (String, String, String, String, String, Value) {
    let cfg = sanitize_recovered_config(raw_cfg);
    let event_id = stable_event_id(&task.id);
    let topic = cfg
        .topic
        .clone()
        .unwrap_or_else(|| format!("sandbox.launch.{}", outcome.terminal_state.as_str()));
    let safe_task_id = sanitize_event_owner(&task.id);
    let trace_id = cfg.trace_id.clone().unwrap_or_else(|| safe_task_id.clone());
    let duration_ms = finished_at_ms.saturating_sub(started_at_ms);
    let title = format!("Sandbox Launch {}", outcome.terminal_state.as_str());
    let mut summary_parts = vec![
        format!("taskId={safe_task_id}"),
        format!("state={}", outcome.terminal_state.as_str()),
        format!("dur={}ms", duration_ms),
    ];
    if let Some(code) = exit_code {
        summary_parts.push(format!("exit={code}"));
    }
    if let Some(ec) = outcome.error_code {
        summary_parts.push(format!("err={ec}"));
    }
    if !outcome.terminal_confirmed {
        summary_parts.push("unconfirmed=true; check original taskId".to_owned());
    }
    let summary = summary_parts.join(" ");

    let safe_owner = sanitize_event_owner(task.owner());
    let mut payload = json!({
        "taskId": safe_task_id,
        "ownerId": safe_owner,
        "traceId": trace_id,
        "status": outcome.status.as_str(),
        "terminalState": outcome.terminal_state.as_str(),
        "exitCode": exit_code,
        "signal": signal,
        "durationMs": duration_ms,
        "peakMemoryMB": peak_memory_mb,
        "memoryLimitHit": memory_limit_hit,
        "terminalConfirmed": outcome.terminal_confirmed,
        "errorCode": outcome.error_code,
    });
    if let Some(host) = &cfg.caller_host {
        payload["callerHost"] = Value::String(host.clone());
    }
    if let Some(conv) = &cfg.caller_conversation_id {
        payload["callerConversationId"] = Value::String(conv.clone());
    }
    if let Some(meta) = &cfg.metadata {
        if !meta.is_empty() {
            payload["metadata"] = Value::Object(meta.clone());
        }
    }
    (event_id, topic, trace_id, title, summary, payload)
}

/// 单遍左到右扫描模板，绝不对已插入的 payloadJson/traceId/ownerId 做二次占位符展开。
fn interpolate_template(
    template: &str,
    event_id: &str,
    topic: &str,
    trace_id: &str,
    title: &str,
    summary: &str,
    payload_json: &str,
    task: &LaunchTask,
    outcome: TerminalOutcome,
) -> String {
    let safe_owner = sanitize_event_owner(task.owner());
    let pairs: [(&str, &str); 10] = [
        ("{eventId}", event_id),
        ("{topic}", topic),
        ("{traceId}", trace_id),
        ("{title}", title),
        ("{summary}", summary),
        ("{payloadJson}", payload_json),
        ("{taskId}", task.id.as_str()),
        ("{ownerId}", safe_owner.as_str()),
        ("{status}", outcome.status.as_str()),
        ("{terminalState}", outcome.terminal_state.as_str()),
    ];
    let mut out = String::with_capacity(template.len() + 64);
    let mut idx = 0;
    while idx < template.len() {
        let rest = &template[idx..];
        if rest.starts_with('{') {
            if let Some((needle, val)) = pairs.iter().find(|(n, _)| rest.starts_with(n)) {
                out.push_str(val);
                idx += needle.len();
                continue;
            }
        }
        let ch = rest.chars().next().expect("non-empty slice");
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

#[cfg(windows)]
struct HookProcessJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl HookProcessJob {
    fn create() -> Option<Self> {
        use std::ptr::null;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const _) as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                CloseHandle(handle);
                return None;
            }
            Some(Self { handle })
        }
    }

    fn assign(&self, child: &std::process::Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            AssignProcessToJobObject(
                self.handle,
                child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            ) != 0
        }
    }

    fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            let _ = TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for HookProcessJob {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        self.terminate();
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

fn safe_emitter_cwd(executable: &Path, task_cwd: Option<&Path>) -> Option<PathBuf> {
    if let Some(parent) = executable.parent() {
        if is_trusted_dir_inner(parent, task_cwd, true) {
            return Some(parent.to_owned());
        }
    }
    let tmp = std::env::temp_dir();
    if is_trusted_dir_inner(&tmp, task_cwd, true) {
        return Some(tmp);
    }
    #[cfg(windows)]
    {
        let sys_root = PathBuf::from(
            std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_owned()),
        );
        if is_trusted_dir_inner(&sys_root, task_cwd, true) {
            return Some(sys_root);
        }
    }
    None
}

fn run_command_with_timeout(
    executable: &Path,
    args: &[String],
    env: &HashMap<String, String>,
    timeout_ms: u64,
    task_cwd: Option<&Path>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(i32, Vec<u8>), &'static str> {
    if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
        return Err("emitter_cancelled_on_shutdown");
    }
    let safe_dir = safe_emitter_cwd(executable, task_cwd).ok_or("untrusted_emitter_cwd")?;
    let deadline =
        Instant::now() + Duration::from_millis(timeout_ms.clamp(MIN_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS));
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .current_dir(safe_dir)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    #[cfg(windows)]
    let job = HookProcessJob::create();
    let mut child = cmd.spawn().map_err(|_| "emitter_spawn_failed")?;
    #[cfg(windows)]
    if let Some(ref j) = job {
        if !j.assign(&child) {
            // 仅当子进程已在微秒内正常退出时忽略 assign 失败，否则安全终止拒绝失控进程树
            if child.try_wait().ok().flatten().is_none() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("emitter_job_assign_failed");
            }
        }
    }

    let mut stdout_pipe = child.stdout.take();
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe.take() {
            let mut limited = pipe.by_ref().take(MAX_HOOK_STDOUT_BYTES as u64);
            let _ = limited.read_to_end(&mut buf);
        }
        let _ = tx.send(buf);
    });

    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) => {
                if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                    #[cfg(windows)]
                    if let Some(ref j) = job {
                        j.terminate();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("emitter_cancelled_on_shutdown");
                }
                if Instant::now() >= deadline {
                    #[cfg(windows)]
                    if let Some(ref j) = job {
                        j.terminate();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("emitter_timeout");
                }
                let rem = deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(Duration::from_millis(15).min(rem));
            }
            Err(_) => {
                #[cfg(windows)]
                if let Some(ref j) = job {
                    j.terminate();
                }
                let _ = child.kill();
                let _ = child.wait();
                return Err("emitter_wait_failed");
            }
        }
    };

    // 共享同一截止时间回收 stdout；若超过总预算（如孙进程继承 stdout 未关闭），立刻强杀整棵 Job 树并返回超时错误（绝不谎报 Ok）
    let stdout_bytes = loop {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            return Err("emitter_cancelled_on_shutdown");
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            return Err("emitter_timeout");
        }
        match rx.recv_timeout(Duration::from_millis(50).min(remaining)) {
            Ok(bytes) => break bytes,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break Vec::new(),
        }
    };
    #[cfg(windows)]
    if let Some(ref j) = job {
        j.terminate();
    }
    Ok((exit_code, stdout_bytes))
}

/// 按 `comm-core emit` 实测回执协议解析结果，绝不把 `0/0` 或 `ok:false` 谎报为 `accepted`。
pub(super) fn classify_emit_receipt(
    exit_code: i32,
    stdout_bytes: &[u8],
    expected_event_id: &str,
    strict_comm_core: bool,
) -> (
    DeliveryState,
    Option<u64>,
    Option<u64>,
    Option<u64>,
    Option<u64>,
    Option<&'static str>,
) {
    let parsed_json = serde_json::from_slice::<Value>(stdout_bytes).ok();
    let top_obj = parsed_json.as_ref().and_then(Value::as_object);
    let ok_false = top_obj
        .and_then(|o| o.get("ok"))
        .and_then(Value::as_bool)
        == Some(false);
    let error_obj = top_obj.and_then(|o| o.get("error")).and_then(Value::as_object);
    let error_code_str = error_obj.and_then(|e| e.get("code")).and_then(Value::as_str);
    let details_obj = error_obj
        .and_then(|e| e.get("details"))
        .and_then(Value::as_object);
    let receipt_obj = top_obj
        .and_then(|o| o.get("result"))
        .and_then(Value::as_object)
        .or(details_obj)
        .or(top_obj);

    if let Some(sc) = receipt_obj {
        let eid = sc.get("event_id").and_then(Value::as_str);
        let eval = sc.get("evaluated_subscriptions").and_then(Value::as_u64);
        let matched = sc.get("matched_subscriptions").and_then(Value::as_u64);
        let queued = sc.get("queued_deliveries").and_then(Value::as_u64);
        let skipped_bp = sc.get("skipped_backpressure").and_then(Value::as_u64).unwrap_or(0);
        let bp_flag = sc.get("backpressure").and_then(Value::as_bool).unwrap_or(false);
        let failed_subs = sc.get("failed_subscriptions").and_then(Value::as_u64).unwrap_or(0);

        // Step 1: 只要回执带有 event_id，优先核验与本次任务一致，绝不允许错号伪造 backpressure 或 accepted
        if let Some(eid_val) = eid {
            if eid_val != expected_event_id {
                return (
                    DeliveryState::Failed,
                    eval,
                    matched,
                    queued,
                    Some(skipped_bp),
                    Some("receipt_event_id_mismatch"),
                );
            }
        }

        // Step 2: 明确背压（仅当 event_id 已核或非严格模式无 event_id 时）
        if (skipped_bp > 0 || bp_flag) && (eid.is_some() || !strict_comm_core) {
            return (
                DeliveryState::Backpressure,
                eval,
                matched,
                queued,
                Some(skipped_bp.max(1)),
                Some("event_backpressure"),
            );
        }

        // Step 3: 真实 comm-core 部分/全部订阅投递失败（emit_cli.rs 在 event_emit_partial_failure 时返回 exit=1 + error.details）
        if error_code_str == Some("event_emit_partial_failure") || failed_subs > 0 {
            if eid == Some(expected_event_id) && queued.unwrap_or(0) > 0 {
                return (
                    DeliveryState::Accepted,
                    eval,
                    matched,
                    queued,
                    Some(skipped_bp),
                    Some("partial_subscription_delivery_failed"),
                );
            }
            return (
                DeliveryState::Failed,
                eval,
                matched,
                queued,
                Some(skipped_bp),
                Some("subscription_delivery_failed"),
            );
        }

        // Step 4: 任何非零退出码或显式 ok:false/error 一律判 Failed（绝不滑落到 Accepted）
        if exit_code != 0 || ok_false || error_obj.is_some() {
            return (
                DeliveryState::Failed,
                eval,
                matched,
                queued,
                Some(skipped_bp),
                Some(if exit_code != 0 {
                    "emitter_nonzero_exit"
                } else {
                    "emitter_reported_error"
                }),
            );
        }

        // Step 5: 完整四字段成功回执分类
        if let (Some(_eid), Some(eval), Some(matched), Some(queued)) = (eid, eval, matched, queued) {
            if queued > 0 || matched > 0 {
                return (
                    DeliveryState::Accepted,
                    Some(eval),
                    Some(matched),
                    Some(queued),
                    Some(skipped_bp),
                    None,
                );
            }
            let state = if eval == 0 {
                DeliveryState::NoMatch
            } else {
                DeliveryState::UnmatchedOrDeduped
            };
            return (state, Some(eval), Some(matched), Some(queued), Some(skipped_bp), None);
        }
    }

    if exit_code != 0 || ok_false || error_obj.is_some() {
        return (
            DeliveryState::Failed,
            None,
            None,
            None,
            None,
            Some(if exit_code != 0 {
                "emitter_nonzero_exit"
            } else {
                "emitter_reported_error"
            }),
        );
    }
    if strict_comm_core {
        return (
            DeliveryState::Failed,
            None,
            None,
            None,
            None,
            Some("invalid_emitter_receipt"),
        );
    }
    (DeliveryState::Accepted, None, None, None, None, None)
}

fn append_audit_jsonl(log_path: &Path, line_value: &Value) {
    let Ok(mut line) = serde_json::to_string(line_value) else {
        return;
    };
    line.push('\n');
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
        if has_reparse_or_unreadable_ancestor(log_path) {
            return;
        }
    }
    if let Ok(meta) = fs::symlink_metadata(log_path) {
        if is_reparse_or_symlink_meta(&meta) || !meta.is_file() {
            return;
        }
        if meta.len().saturating_add(line.len() as u64) > MAX_JSONL_BYTES {
            let rotated = log_path.with_extension("1.jsonl");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(log_path, &rotated);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = f.write_all(line.as_bytes());
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn execute_delivery(
    task: &LaunchTask,
    cfg: &LaunchTerminalEventConfig,
    sink: Option<&ResolvedSink>,
    outcome: TerminalOutcome,
    started_at_ms: u64,
    finished_at_ms: u64,
    peak_memory_mb: Option<u64>,
    memory_limit_hit: bool,
    exit_code: Option<i64>,
    signal: Option<&str>,
    prev_attempts: u32,
    audit_log_path: Option<&Path>,
    origin_tag: &'static str,
    cancel_flag: Option<&AtomicBool>,
) -> TerminalEventDelivery {
    let now = now_epoch_ms();
    let (event_id, topic, trace_id, title, summary, payload) = build_envelope(
        task,
        cfg,
        outcome,
        started_at_ms,
        finished_at_ms,
        peak_memory_mb,
        memory_limit_hit,
        exit_code,
        signal,
    );

    if let Some(allowed) = &cfg.events {
        if !allowed.contains(&outcome.terminal_state) {
            let delivery = TerminalEventDelivery {
                event_id,
                state: DeliveryState::Skipped,
                attempts: prev_attempts,
                topic: Some(topic),
                last_attempt_at_ms: Some(now),
                emitted_at_ms: None,
                evaluated_subscriptions: None,
                matched_subscriptions: None,
                queued_deliveries: None,
                skipped_backpressure: None,
                last_error_code: None,
                emitter_source: sink.map(|s| s.source_label().to_owned()),
            };
            if let Some(log) = audit_log_path {
                append_audit_jsonl(
                    log,
                    &json!({
                        "ts": now, "origin": origin_tag, "eventId": delivery.event_id,
                        "taskId": task.id, "topic": delivery.topic,
                        "terminalState": outcome.terminal_state.as_str(),
                        "deliveryState": delivery.state.as_str(), "attempts": delivery.attempts,
                    }),
                );
            }
            return delivery;
        }
    }

    let attempts = prev_attempts.saturating_add(1);
    let Some(resolved) = sink else {
        let delivery = TerminalEventDelivery {
            event_id,
            state: DeliveryState::Failed,
            attempts,
            topic: Some(topic),
            last_attempt_at_ms: Some(now),
            emitted_at_ms: None,
            evaluated_subscriptions: None,
            matched_subscriptions: None,
            queued_deliveries: None,
            skipped_backpressure: None,
            last_error_code: Some("emitter_not_configured".to_owned()),
            emitter_source: None,
        };
        if let Some(log) = audit_log_path {
            append_audit_jsonl(
                log,
                &json!({
                    "ts": now, "origin": origin_tag, "eventId": delivery.event_id,
                    "taskId": task.id, "topic": delivery.topic,
                    "terminalState": outcome.terminal_state.as_str(),
                    "deliveryState": delivery.state.as_str(), "attempts": delivery.attempts,
                    "errorCode": delivery.last_error_code,
                }),
            );
        }
        return delivery;
    };

    let payload_json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    let (state, eval, matched, queued, skipped_bp, err_code) = match resolved {
        ResolvedSink::NativeCommCore {
            executable,
            facade_registry,
            timeout_ms,
        } => {
            if !is_comm_core_binary_name(executable)
                || !is_trusted_regular_file_inner(executable, Some(&task.cwd), true)
            {
                (
                    DeliveryState::Failed,
                    None,
                    None,
                    None,
                    None,
                    Some("untrusted_emitter_path"),
                )
            } else {
                let args = vec![
                    "emit".to_owned(),
                    format!("--topic={topic}"),
                    format!("--title={title}"),
                    format!("--summary={summary}"),
                    format!("--event-id={event_id}"),
                    format!("--trace-id={trace_id}"),
                    format!("--caller-host={DEFAULT_EMITTER_HOST}"),
                    format!("--caller-id={DEFAULT_EMITTER_CONVERSATION_ID}"),
                    format!("--payload={payload_json}"),
                    format!("--timeout-ms={timeout_ms}"),
                ];
                let env = minimal_hook_env(facade_registry.as_deref());
                match run_command_with_timeout(
                    executable,
                    &args,
                    &env,
                    *timeout_ms,
                    Some(&task.cwd),
                    cancel_flag,
                ) {
                    Ok((rc, stdout)) => classify_emit_receipt(rc, &stdout, &event_id, true),
                    Err(code) => (DeliveryState::Failed, None, None, None, None, Some(code)),
                }
            }
        }
        ResolvedSink::CommandHook {
            command,
            args,
            timeout_ms,
            ..
        } => {
            if !is_trusted_regular_file_inner(command, Some(&task.cwd), true) {
                (
                    DeliveryState::Failed,
                    None,
                    None,
                    None,
                    None,
                    Some("untrusted_emitter_path"),
                )
            } else {
                let resolved_args: Vec<String> = args
                    .iter()
                    .map(|a| {
                        interpolate_template(
                            a,
                            &event_id,
                            &topic,
                            &trace_id,
                            &title,
                            &summary,
                            &payload_json,
                            task,
                            outcome,
                        )
                    })
                    .collect();
                let env = minimal_hook_env(None);
                match run_command_with_timeout(
                    command,
                    &resolved_args,
                    &env,
                    *timeout_ms,
                    Some(&task.cwd),
                    cancel_flag,
                ) {
                    Ok((rc, stdout)) => classify_emit_receipt(rc, &stdout, &event_id, false),
                    Err(code) => (DeliveryState::Failed, None, None, None, None, Some(code)),
                }
            }
        }
    };

    let emitted_at_ms = matches!(
        state,
        DeliveryState::Accepted | DeliveryState::NoMatch | DeliveryState::UnmatchedOrDeduped
    )
    .then_some(now_epoch_ms());
    let delivery = TerminalEventDelivery {
        event_id,
        state,
        attempts,
        topic: Some(topic),
        last_attempt_at_ms: Some(now),
        emitted_at_ms,
        evaluated_subscriptions: eval,
        matched_subscriptions: matched,
        queued_deliveries: queued,
        skipped_backpressure: skipped_bp,
        last_error_code: err_code.map(str::to_owned),
        emitter_source: Some(resolved.source_label().to_owned()),
    };
    if let Some(log) = audit_log_path {
        append_audit_jsonl(
            log,
            &json!({
                "ts": now, "origin": origin_tag, "eventId": delivery.event_id,
                "taskId": task.id, "topic": delivery.topic,
                "terminalState": outcome.terminal_state.as_str(),
                "deliveryState": delivery.state.as_str(), "attempts": delivery.attempts,
                "evaluated": delivery.evaluated_subscriptions,
                "matched": delivery.matched_subscriptions,
                "queued": delivery.queued_deliveries,
                "skippedBackpressure": delivery.skipped_backpressure,
                "errorCode": delivery.last_error_code,
                "source": delivery.emitter_source,
            }),
        );
    }
    delivery
}

pub(super) fn write_receipt_file(
    receipt_path: &Path,
    launch_token: Option<&str>,
    delivery: &TerminalEventDelivery,
) {
    let payload = EventReceiptFile {
        launch_token: launch_token.map(str::to_owned),
        delivery: delivery.clone(),
    };
    if let Err(err) = write_json_atomic(receipt_path, &payload) {
        eprintln!("[sandbox launch] event receipt write: {err}");
    }
}

pub(super) fn read_receipt_file(
    launches_root: &Path,
    task: &LaunchTask,
) -> Option<TerminalEventDelivery> {
    // 严格按服务端受控目录 + taskId 推导回执路径，拒绝 symlink 并兼容 Windows 瞬态共享锁重试
    let path = super::launch_registry::event_receipt_path_in(launches_root, &task.id);
    let receipt: EventReceiptFile = read_json_regular_retry(&path).ok()?;
    if task.launch_token.is_some() && receipt.launch_token != task.launch_token {
        return None;
    }
    if receipt.delivery.event_id != stable_event_id(&task.id) {
        return None;
    }
    Some(receipt.delivery)
}

pub(super) fn needs_delivery(task: &LaunchTask) -> bool {
    let Some(cfg) = &task.terminal_event else {
        return false;
    };
    if !cfg.enabled {
        return false;
    }
    match &task.terminal_event_delivery {
        None => true,
        Some(d) => !d.state.is_settled(d.attempts),
    }
}

pub(super) fn retry_due_in_ms(task: &LaunchTask, now: u64) -> Option<u64> {
    if !needs_delivery(task) {
        return None;
    }
    let Some(d) = &task.terminal_event_delivery else {
        return Some(0);
    };
    if d.attempts == 0 {
        return Some(0);
    }
    let idx = (d.attempts.saturating_sub(1) as usize).min(RETRY_BACKOFF_MS.len() - 1);
    let backoff = RETRY_BACKOFF_MS[idx];
    let last = d.last_attempt_at_ms.unwrap_or(0);
    Some(last.saturating_add(backoff).saturating_sub(now))
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn build_envelope_for_test(
    task: &LaunchTask,
    cfg: &LaunchTerminalEventConfig,
    outcome: TerminalOutcome,
    started_at_ms: u64,
    finished_at_ms: u64,
    peak_memory_mb: Option<u64>,
    memory_limit_hit: bool,
    exit_code: Option<i64>,
    signal: Option<&str>,
) -> (String, String, String, String, String, Value) {
    build_envelope(
        task,
        cfg,
        outcome,
        started_at_ms,
        finished_at_ms,
        peak_memory_mb,
        memory_limit_hit,
        exit_code,
        signal,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn interpolate_template_for_test(
    template: &str,
    event_id: &str,
    topic: &str,
    trace_id: &str,
    title: &str,
    summary: &str,
    payload_json: &str,
    task: &LaunchTask,
    outcome: TerminalOutcome,
) -> String {
    interpolate_template(
        template,
        event_id,
        topic,
        trace_id,
        title,
        summary,
        payload_json,
        task,
        outcome,
    )
}

#[cfg(test)]
pub(super) fn minimal_hook_env_for_test(
    extra_facade_registry: Option<&Path>,
) -> HashMap<String, String> {
    minimal_hook_env(extra_facade_registry)
}

#[cfg(test)]
pub(super) fn run_command_with_timeout_for_test(
    executable: &Path,
    args: &[String],
    env: &HashMap<String, String>,
    timeout_ms: u64,
    task_cwd: Option<&Path>,
) -> Result<(i32, Vec<u8>), &'static str> {
    run_command_with_timeout(executable, args, env, timeout_ms, task_cwd, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_opt_in_contract_and_blocks_sensitive_metadata() {
        assert_eq!(parse_and_validate_config(None).unwrap(), None);
        assert_eq!(
            parse_and_validate_config(Some(json!({"enabled": false}))).unwrap(),
            None
        );
        assert!(parse_and_validate_config(Some(json!({}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"topic": null}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"topic": "sandbox.launch.x"}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "traceId": "has space"}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "traceId": "a/b"}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "callerConversationId": "bad{id}"}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "topic": "bad topic"}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "events": ["running"]}))).is_err());
        assert!(parse_and_validate_config(Some(json!({"enabled": true, "unknown": 1}))).is_err());
        assert!(parse_and_validate_config(Some(json!({
            "enabled": true,
            "metadata": { "secretKey": "abc" }
        })))
        .is_err());
        assert!(parse_and_validate_config(Some(json!({
            "enabled": true,
            "metadata": { "tag": "C:\\Users\\Alice\\a" }
        })))
        .is_err());

        let valid = parse_and_validate_config(Some(json!({
            "enabled": true,
            "topic": "sandbox.launch.rust-build",
            "events": ["done", "failed"],
            "traceId": "build-001",
            "callerHost": "antigravity",
            "callerConversationId": "11111111-2222-3333-4444-555555555555",
            "metadata": { "target": "release-x64", "attempt": 1, "ci": true }
        })))
        .unwrap()
        .expect("enabled config");
        assert!(valid.enabled);
        assert_eq!(valid.topic.as_deref(), Some("sandbox.launch.rust-build"));
        assert_eq!(valid.events.as_ref().map(Vec::len), Some(2));
        assert_eq!(valid.trace_id.as_deref(), Some("build-001"));
    }

    #[test]
    fn classifies_comm_core_receipt_honestly_without_faking_accepted_on_zero_zero() {
        let eid = "sandbox-launch:task-1";
        let (st, eval, matched, queued, bp, err) = classify_emit_receipt(
            0,
            br#"{"event_id":"sandbox-launch:task-1","evaluated_subscriptions":2,"matched_subscriptions":1,"queued_deliveries":1,"skipped_backpressure":0}"#,
            eid,
            true,
        );
        assert_eq!((st, eval, matched, queued, bp, err), (DeliveryState::Accepted, Some(2), Some(1), Some(1), Some(0), None));

        let (st0, ..) = classify_emit_receipt(
            0,
            br#"{"event_id":"sandbox-launch:task-1","evaluated_subscriptions":0,"matched_subscriptions":0,"queued_deliveries":0,"skipped_backpressure":0}"#,
            eid,
            true,
        );
        assert_eq!(st0, DeliveryState::NoMatch);

        let (st_dup, ..) = classify_emit_receipt(
            0,
            br#"{"event_id":"sandbox-launch:task-1","evaluated_subscriptions":3,"matched_subscriptions":0,"queued_deliveries":0,"skipped_backpressure":0}"#,
            eid,
            true,
        );
        assert_eq!(st_dup, DeliveryState::UnmatchedOrDeduped);

        let (st_bp, _, _, _, bp_n, bp_err) = classify_emit_receipt(
            0,
            br#"{"event_id":"sandbox-launch:task-1","evaluated_subscriptions":1,"matched_subscriptions":0,"queued_deliveries":0,"skipped_backpressure":1}"#,
            eid,
            true,
        );
        assert_eq!(st_bp, DeliveryState::Backpressure);
        assert_eq!(bp_n, Some(1));
        assert_eq!(bp_err, Some("event_backpressure"));

        let (st_bad, ..) = classify_emit_receipt(0, b"not json", eid, true);
        assert_eq!(st_bad, DeliveryState::Failed);
    }

    #[test]
    fn derive_terminal_outcome_maps_all_states_without_raw_error_leak() {
        let done = derive_terminal_outcome(TaskStatus::Done, Some(0), None, false, None, None, true);
        assert_eq!(done.terminal_state, LaunchTerminalEventState::Done);
        assert_eq!(done.error_code, None);
        assert!(done.terminal_confirmed);

        let oom = derive_terminal_outcome(TaskStatus::Failed, Some(137), None, true, None, Some("memory_limit"), true);
        assert_eq!(oom.terminal_state, LaunchTerminalEventState::MemoryLimit);
        assert_eq!(oom.error_code, Some("memory_limit"));

        let stopped = derive_terminal_outcome(TaskStatus::Failed, Some(-1), Some("stopped"), false, None, Some("stopped"), true);
        assert_eq!(stopped.terminal_state, LaunchTerminalEventState::Stopped);
        assert_eq!(stopped.error_code, Some("stopped"));

        let unconfirmed = derive_terminal_outcome(
            TaskStatus::Failed,
            None,
            None,
            false,
            None,
            Some("PID 已退出，未取得有效完成标记"),
            false,
        );
        assert_eq!(unconfirmed.terminal_state, LaunchTerminalEventState::Failed);
        assert_eq!(unconfirmed.error_code, Some("worker_exited_without_marker"));
        assert!(!unconfirmed.terminal_confirmed);
    }

    #[test]
    fn explicit_unknown_sink_is_rejected_and_cwd_files_are_untrusted() {
        let tmp = std::env::temp_dir().join(format!("sandbox-launch-evt-{}", uuid::Uuid::new_v4()));
        let launches = tmp.join("launches");
        let cwd = tmp.join("project");
        fs::create_dir_all(&launches).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        let fake_in_cwd = cwd.join("comm-core.exe");
        fs::write(&fake_in_cwd, b"fake").unwrap();
        assert!(!is_trusted_regular_file(&fake_in_cwd, Some(&cwd)));

        let cfg = parse_and_validate_config(Some(json!({
            "enabled": true,
            "sink": "nonexistent_custom_sink"
        })))
        .unwrap()
        .unwrap();
        assert!(resolve_sink_for_config(&launches, Some(&cwd), &cfg).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }
}
