use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const SERVER_NAME: &str = "codex-napcat-training-notifier";
pub const SERVER_VERSION: &str = "0.3.18";

pub const CLOUD_RELAY_HINT_MESSAGE: &str = "本机 QQ/OneBot 当前不可用；跨机协作请改用交流核心（communication_send_message / communication_board），默认走双云中转无需 QQ。";

const CLOUD_RELAY_FALLBACK_TOOL_NAMES: &[&str] = &[
    "napcat_relay_status",
    "napcat_relay_send",
    "napcat_relay_poll",
    "napcat_relay_events_read",
    "napcat_file_bundle_send",
    "napcat_file_bundle_poll",
    "napcat_file_bundle_events_read",
    "napcat_file_bundle_events_ack",
];

const QQ_UNAVAILABLE_HINT_CODES: &[&str] = &[
    "ONEBOT_NETWORK_ERROR",
    "ONEBOT_TIMEOUT",
    "NAPCAT_MANUAL_LOGIN_REQUIRED",
    "NAPCAT_NOT_READY",
];

const DEFAULT_ALLOWED_EVENTS: &[&str] = &[
    "started",
    "heartbeat",
    "paused",
    "resumed",
    "stopped",
    "recovery",
    "completed",
    "test",
];

#[derive(Debug, Clone)]
pub struct Config {
    pub root_dir: PathBuf,
    pub index_mjs_path: PathBuf,
    pub binding_path: PathBuf,
    pub state_path: PathBuf,
    pub task_registry_path: PathBuf,
    pub task_router_state_path: PathBuf,
    pub control_state_path: PathBuf,
    pub supervisor_runtime_path: PathBuf,
    pub task_router_runtime_path: PathBuf,
    pub task_router_log_path: PathBuf,
    pub task_router_stop_path: PathBuf,
    pub task_router_lock_path: PathBuf,
    pub task_router_maintenance_path: PathBuf,
    pub task_router_alert_path: PathBuf,
    pub task_router_interval_ms: u64,
    pub task_router_autostart: bool,
    pub base_url: String,
    pub access_token: String,
    pub allow_empty_token: bool,
    pub timeout_ms: u64,
    pub file_upload_timeout_ms: u64,
    pub file_download_timeout_ms: u64,
    pub relay_trusted_core_enabled: bool,
    pub cold_idle_ms: u64,
    pub node_exe: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlTarget {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub mention_user_id: String,
    pub expected_member_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlPlaneConfig {
    pub enabled: bool,
    pub machine_ingress_enabled: bool,
    pub local_machine: String,
    pub trusted_peer_qq: String,
    pub default_target_key: String,
    pub targets: BTreeMap<String, ControlTarget>,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct Binding {
    pub schema_version: i64,
    pub binding_name: String,
    pub expected_self_id: String,
    pub expected_nickname: String,
    pub group_id: String,
    pub group_name: String,
    pub expected_member_count: u64,
    pub allowed_events: Vec<String>,
    pub minimum_heartbeat_minutes: u64,
    pub dedupe_retention_days: u64,
    pub require_group_identity_check_before_send: bool,
    pub require_message_verification: bool,
    pub codex_wake_message_visibility: String,
    pub control_plane: ControlPlaneConfig,
}

#[derive(Debug, Clone)]
pub struct ToolError {
    pub code: String,
    pub message: String,
    pub outcome_unknown: bool,
    pub details: Option<Value>,
}

impl ToolError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            outcome_unknown: false,
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn with_outcome_unknown(mut self, unknown: bool) -> Self {
        self.outcome_unknown = unknown;
        self
    }

    pub fn to_public_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("code".into(), Value::String(self.code.clone()));
        obj.insert("message".into(), Value::String(self.message.clone()));
        obj.insert("outcomeUnknown".into(), Value::Bool(self.outcome_unknown));
        if let Some(Value::Object(map)) = &self.details {
            let mut filtered = Map::new();
            for (k, v) in map {
                match v {
                    Value::Null | Value::Bool(_) | Value::Number(_) => {
                        filtered.insert(k.clone(), v.clone());
                    }
                    Value::String(s) => {
                        let clipped: String = s.chars().take(2000).collect();
                        filtered.insert(k.clone(), Value::String(clipped));
                    }
                    _ => {}
                }
            }
            obj.insert("details".into(), Value::Object(filtered));
        }
        Value::Object(obj)
    }
}

#[derive(Debug)]
pub enum ToolOutcome {
    /// Already formatted MCP CallToolResult payload (plain JSON value to wrap in textResult)
    Value(Value),
    /// Known error formatted via errorResult(error, toolName)
    Error(ToolError),
    /// Delegate to on-demand cold Node bridge
    FallbackToCold,
}

pub fn should_attach_cloud_relay_hint_for_error(
    tool_name: &str,
    code: &str,
    message: &str,
    details: Option<&Value>,
) -> bool {
    if CLOUD_RELAY_FALLBACK_TOOL_NAMES.contains(&tool_name) {
        return false;
    }
    if QQ_UNAVAILABLE_HINT_CODES.contains(&code) {
        return true;
    }
    if let Some(detail_code) = details.and_then(|d| d.get("code")).and_then(Value::as_str) {
        if QQ_UNAVAILABLE_HINT_CODES.contains(&detail_code) {
            return true;
        }
    }
    message.contains("[NAPCAT_MANUAL_LOGIN_REQUIRED]")
}

pub fn should_attach_cloud_relay_hint_for_status(status: &Value) -> bool {
    if status.get("ready").and_then(Value::as_bool) != Some(false) {
        return false;
    }
    if status.get("reachable").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    if status.get("manualLoginRequired").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if status
        .get("runtimeStatus")
        .and_then(|r| r.get("online"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return true;
    }
    if let Some(code) = status
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
    {
        if QQ_UNAVAILABLE_HINT_CODES.contains(&code) {
            return true;
        }
    }
    false
}

pub fn append_cloud_relay_hint(message: &str) -> String {
    if message.is_empty() {
        return CLOUD_RELAY_HINT_MESSAGE.to_string();
    }
    if message.contains(CLOUD_RELAY_HINT_MESSAGE) {
        return message.to_string();
    }
    format!("{message}（{CLOUD_RELAY_HINT_MESSAGE}）")
}

pub fn text_result(value: &Value, is_error: bool) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    let mut obj = Map::new();
    obj.insert(
        "content".into(),
        json!([{ "type": "text", "text": text }]),
    );
    if is_error {
        obj.insert("isError".into(), Value::Bool(true));
    }
    Value::Object(obj)
}

pub fn error_result(err: &ToolError, tool_name: &str) -> Value {
    let attach = should_attach_cloud_relay_hint_for_error(
        tool_name,
        &err.code,
        &err.message,
        err.details.as_ref(),
    );
    let msg = if attach {
        append_cloud_relay_hint(&err.message)
    } else {
        err.message.clone()
    };
    eprintln!("[napcat-mcp] {}: {}", err.code, msg);
    let mut obj = Map::new();
    obj.insert("ok".into(), Value::Bool(false));
    obj.insert("code".into(), Value::String(err.code.clone()));
    obj.insert("message".into(), Value::String(msg));
    obj.insert("outcomeUnknown".into(), Value::Bool(err.outcome_unknown));
    obj.insert(
        "details".into(),
        err.details.clone().unwrap_or(Value::Null),
    );
    if attach {
        obj.insert(
            "cloudRelayHint".into(),
            Value::String(CLOUD_RELAY_HINT_MESSAGE.to_string()),
        );
    }
    text_result(&Value::Object(obj), true)
}

fn env_non_empty(key: &str) -> Option<String> {
    env::var(key).ok().and_then(|v| {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn expand_windows_env_vars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '%' {
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == '%') {
                let end = i + 1 + rel_end;
                let var_name: String = chars[i + 1..end].iter().collect();
                if !var_name.is_empty()
                    && var_name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_')
                {
                    if let Ok(val) = env::var(&var_name) {
                        out.push_str(&val);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

pub fn resolve_configured_path(raw: Option<&str>, fallback: &Path, cwd: &Path) -> PathBuf {
    let chosen = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(expand_windows_env_vars(s)))
        .unwrap_or_else(|| fallback.to_path_buf());
    let abs = if chosen.is_absolute() {
        chosen
    } else {
        cwd.join(chosen)
    };
    normalize_path(&abs)
}

pub fn normalize_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn positive_u64(raw: Option<&str>, fallback: u64, min: u64, max: u64) -> u64 {
    let parsed = raw
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .map(|n| n.trunc())
        .filter(|&n| n >= 0.0 && n <= (u64::MAX as f64))
        .map(|n| n as u64)
        .unwrap_or(fallback);
    parsed.clamp(min, max)
}

fn discover_root_dir() -> PathBuf {
    let proc_cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if let Some(raw) = env_non_empty("NAPCAT_MCP_ROOT") {
        let p = resolve_configured_path(Some(&raw), &proc_cwd, &proc_cwd);
        if p.join("src").join("index.mjs").is_file() {
            return p;
        }
    }
    if let Ok(exe) = env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..6 {
            if let Some(dir) = cur.clone() {
                if dir.join("src").join("index.mjs").is_file() {
                    return normalize_path(&dir);
                }
                let sibling_current = dir.join("current");
                if sibling_current.join("src").join("index.mjs").is_file() {
                    return normalize_path(&sibling_current);
                }
                cur = dir.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    if proc_cwd.join("src").join("index.mjs").is_file() {
        return normalize_path(&proc_cwd);
    }
    normalize_path(&proc_cwd)
}

fn discover_node_exe() -> PathBuf {
    for key in ["NAPCAT_MCP_NODE_EXE", "CODEX_TOOLKIT_NODE_EXE"] {
        if let Some(raw) = env_non_empty(key) {
            let p = PathBuf::from(expand_windows_env_vars(&raw));
            if p.is_file() {
                return p;
            }
        }
    }
    if let Some(profile) = env_non_empty("USERPROFILE") {
        let managed = PathBuf::from(profile)
            .join(".cache")
            .join("codex-runtimes")
            .join("codex-primary-runtime")
            .join("dependencies")
            .join("node")
            .join("bin")
            .join("node.exe");
        if managed.is_file() {
            return managed;
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join("node.exe");
            if candidate.is_file() {
                return candidate;
            }
            let candidate_unix = dir.join("node");
            if candidate_unix.is_file() {
                return candidate_unix;
            }
        }
    }
    let program_files = env_non_empty("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    let default_pf = program_files.join("nodejs").join("node.exe");
    if default_pf.is_file() {
        return default_pf;
    }
    PathBuf::from("node")
}

impl Config {
    pub fn from_env() -> Self {
        let root_dir = discover_root_dir();
        let index_mjs_path = env_non_empty("NAPCAT_MCP_COLD_INDEX_MJS")
            .map(|p| normalize_path(Path::new(&p)))
            .unwrap_or_else(|| root_dir.join("src").join("index.mjs"));

        let proc_cwd = env::current_dir()
            .map(|p| normalize_path(&p))
            .unwrap_or_else(|_| root_dir.clone());
        let data_root_opt = env_non_empty("CODEX_TOOLKIT_NAPCAT_DATA_ROOT")
            .map(|r| resolve_configured_path(Some(&r), &root_dir, &root_dir));

        let binding_fallback = root_dir.join("binding.json");
        let binding_path = resolve_configured_path(
            env_non_empty("NAPCAT_MCP_BINDING_PATH").as_deref(),
            &binding_fallback,
            &root_dir,
        );

        let state_fallback = root_dir.join("state").join("dedupe.json");
        let state_path = resolve_configured_path(
            env_non_empty("NAPCAT_MCP_STATE_PATH").as_deref(),
            &state_fallback,
            &root_dir,
        );

        let task_registry_fallback = root_dir.join("state").join("task-registry.json");
        let task_registry_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_REGISTRY_PATH").as_deref(),
            &task_registry_fallback,
            &proc_cwd,
        );

        let task_state_dir = task_registry_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| root_dir.join("state"));

        // Align with task-router-controller.mjs:46 (uses NAPCAT_MCP_STATE_PATH or dirname(registry)/dedupe.json)
        let task_router_state_path = resolve_configured_path(
            env_non_empty("NAPCAT_MCP_STATE_PATH").as_deref(),
            &task_state_dir.join("dedupe.json"),
            &proc_cwd,
        );

        let control_state_fallback = task_state_dir.join("control-state.json");
        let control_state_path = resolve_configured_path(
            env_non_empty("NAPCAT_CONTROL_STATE_PATH").as_deref(),
            &control_state_fallback,
            &proc_cwd,
        );

        let supervisor_state_dir = data_root_opt
            .as_ref()
            .map(|d| d.join("state"))
            .unwrap_or_else(|| {
                state_path
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| root_dir.join("state"))
            });
        let supervisor_runtime_path = supervisor_state_dir.join("supervisor-runtime.json");

        let task_router_runtime_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_RUNTIME_PATH").as_deref(),
            &task_state_dir.join("task-router-runtime.json"),
            &proc_cwd,
        );
        let task_router_log_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_LOG_PATH").as_deref(),
            &task_state_dir.join("task-router.jsonl"),
            &proc_cwd,
        );
        let task_router_stop_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_STOP_PATH").as_deref(),
            &task_state_dir.join("task-router.stop"),
            &proc_cwd,
        );
        let task_router_lock_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_LOCK_PATH").as_deref(),
            &task_state_dir.join("task-router.lock"),
            &proc_cwd,
        );
        let task_router_maintenance_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_MAINTENANCE_PATH").as_deref(),
            &task_state_dir.join("task-router.maintenance.json"),
            &proc_cwd,
        );
        let task_router_alert_path = resolve_configured_path(
            env_non_empty("NAPCAT_TASK_ROUTER_ALERT_PATH").as_deref(),
            &task_state_dir.join("automation-alert.json"),
            &proc_cwd,
        );

        let task_router_interval_ms = env_non_empty("NAPCAT_TASK_ROUTER_INTERVAL_MS")
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .map(|n| n.max(1000.0) as u64)
            .unwrap_or(30_000);
        let task_router_autostart = env_non_empty("NAPCAT_TASK_ROUTER_AUTOSTART").as_deref() != Some("0");

        let raw_url = env_non_empty("NAPCAT_HTTP_URL")
            .unwrap_or_else(|| "http://127.0.0.1:3010".to_string());
        let base_url = raw_url.trim_end_matches('/').to_string();
        let access_token = env::var("NAPCAT_ACCESS_TOKEN").unwrap_or_default();
        let allow_empty_token = env::var("NAPCAT_ALLOW_EMPTY_TOKEN").as_deref() == Ok("1");
        let timeout_ms = positive_u64(
            env_non_empty("NAPCAT_HTTP_TIMEOUT_MS").as_deref(),
            10_000,
            1_000,
            120_000,
        );
        let file_upload_timeout_ms = positive_u64(
            env_non_empty("NAPCAT_FILE_UPLOAD_TIMEOUT_MS").as_deref(),
            600_000,
            10_000,
            1_800_000,
        );
        let file_download_timeout_ms = positive_u64(
            env_non_empty("NAPCAT_FILE_DOWNLOAD_TIMEOUT_MS").as_deref(),
            600_000,
            10_000,
            1_800_000,
        );
        let relay_trusted_core_enabled =
            env::var("NAPCAT_RELAY_TRUSTED_CORE_ENTRYPOINT").as_deref() == Ok("1");
        let cold_idle_ms = positive_u64(
            env_non_empty("NAPCAT_MCP_COLD_IDLE_MS").as_deref(),
            15_000,
            200,
            3_600_000,
        );
        let node_exe = discover_node_exe();

        Self {
            root_dir,
            index_mjs_path,
            binding_path,
            state_path,
            task_registry_path,
            task_router_state_path,
            control_state_path,
            supervisor_runtime_path,
            task_router_runtime_path,
            task_router_log_path,
            task_router_stop_path,
            task_router_lock_path,
            task_router_maintenance_path,
            task_router_alert_path,
            task_router_interval_ms,
            task_router_autostart,
            base_url,
            access_token,
            allow_empty_token,
            timeout_ms,
            file_upload_timeout_ms,
            file_download_timeout_ms,
            relay_trusted_core_enabled,
            cold_idle_ms,
            node_exe,
        }
    }

    pub fn require_connection_configuration(&self) -> Result<(), ToolError> {
        let lower = self.base_url.to_ascii_lowercase();
        let valid_loopback = is_loopback_origin(&lower);
        if !valid_loopback {
            return Err(ToolError::new(
                "NON_LOOPBACK_URL",
                "NAPCAT_HTTP_URL 必须是本机回环地址",
            ));
        }
        if self.access_token.is_empty() && !self.allow_empty_token {
            return Err(ToolError::new(
                "TOKEN_MISSING",
                "未配置 NAPCAT_ACCESS_TOKEN",
            ));
        }
        Ok(())
    }

    pub fn load_binding(&self) -> Result<Binding, ToolError> {
        let raw = read_json_file(&self.binding_path, "BINDING_MISSING")?;
        normalize_binding(&raw)
    }

    pub fn load_raw_binding_value(&self) -> Result<Value, ToolError> {
        read_json_file(&self.binding_path, "BINDING_MISSING")
    }
}

fn is_loopback_origin(lower_url: &str) -> bool {
    let rest = if let Some(s) = lower_url.strip_prefix("http://") {
        s
    } else if let Some(s) = lower_url.strip_prefix("https://") {
        s
    } else {
        return false;
    };
    let host_port = if let Some(h) = rest.strip_prefix("127.0.0.1") {
        h
    } else if let Some(h) = rest.strip_prefix("localhost") {
        h
    } else {
        return false;
    };
    if host_port.is_empty() {
        return true;
    }
    if let Some(port) = host_port.strip_prefix(':') {
        !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

pub fn read_json_file(path: &Path, missing_code: &str) -> Result<Value, ToolError> {
    if !path.exists() {
        return Err(ToolError::new(
            missing_code,
            format!("找不到文件：{}", path.display()),
        ));
    }
    let raw = fs::read_to_string(path).map_err(|e| {
        ToolError::new(
            missing_code,
            format!("读取文件失败：{} ({e})", path.display()),
        )
    })?;
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    serde_json::from_str(stripped).map_err(|e| {
        ToolError::new(
            "INVALID_JSON",
            format!("JSON 解析失败：{} ({e})", path.display()),
        )
    })
}

fn bounded_string_value(
    value: Option<&Value>,
    name: &str,
    maximum: usize,
    required: bool,
) -> Result<String, ToolError> {
    let normalized = match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string().trim().to_string(),
    };
    if required && normalized.is_empty() {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能为空"),
        ));
    }
    if normalized.chars().count() > maximum {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能超过 {maximum} 个字符"),
        ));
    }
    Ok(normalized)
}

fn positive_integer_value(value: Option<&Value>, fallback: u64, min: u64, max: u64) -> u64 {
    let num = match value {
        None | Some(Value::Null) => return fallback,
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    };
    match num {
        Some(n) if n.is_finite() => {
            let t = n.trunc();
            if t < (min as f64) {
                min
            } else if t > (max as f64) {
                max
            } else {
                t as u64
            }
        }
        _ => fallback,
    }
}

fn normalize_control_plane(raw_opt: Option<&Value>) -> Result<ControlPlaneConfig, ToolError> {
    let raw = match raw_opt {
        None | Some(Value::Null) => {
            return Ok(ControlPlaneConfig {
                enabled: false,
                machine_ingress_enabled: false,
                local_machine: String::new(),
                trusted_peer_qq: String::new(),
                default_target_key: String::new(),
                targets: BTreeMap::new(),
            });
        }
        Some(Value::Object(map)) => map,
        Some(_) => {
            return Err(ToolError::new(
                "UNSUPPORTED_BINDING",
                "controlPlane 必须是对象",
            ));
        }
    };

    let mut targets = BTreeMap::new();
    if let Some(Value::Object(raw_targets)) = raw.get("targets") {
        for (k, raw_target) in raw_targets {
            let target_key =
                bounded_string_value(Some(&Value::String(k.clone())), "controlPlane target key", 64, true)?;
            let target_obj = raw_target.as_object().ok_or_else(|| {
                ToolError::new(
                    "UNSUPPORTED_BINDING",
                    format!("controlPlane.targets.{target_key} 必须是对象"),
                )
            })?;
            let kind = bounded_string_value(
                target_obj.get("type"),
                &format!("controlPlane.targets.{target_key}.type"),
                16,
                true,
            )?
            .to_ascii_lowercase();
            if kind != "private" && kind != "group" {
                return Err(ToolError::new(
                    "UNSUPPORTED_BINDING",
                    format!("controlPlane.targets.{target_key}.type 只支持 private 或 group"),
                ));
            }
            let id = bounded_string_value(
                target_obj.get("id"),
                &format!("controlPlane.targets.{target_key}.id"),
                64,
                true,
            )?;
            let name = bounded_string_value(
                target_obj.get("name"),
                &format!("controlPlane.targets.{target_key}.name"),
                128,
                false,
            )?;
            let mention_user_id = bounded_string_value(
                target_obj.get("mentionUserId"),
                &format!("controlPlane.targets.{target_key}.mentionUserId"),
                64,
                false,
            )?;
            let expected_member_count = if kind == "group" {
                Some(positive_integer_value(
                    target_obj.get("expectedMemberCount"),
                    0,
                    0,
                    1_000_000,
                ))
            } else {
                None
            };
            targets.insert(
                target_key,
                ControlTarget {
                    kind,
                    id,
                    name,
                    mention_user_id,
                    expected_member_count,
                },
            );
        }
    }

    let default_target_key = bounded_string_value(
        raw.get("defaultTargetKey"),
        "controlPlane.defaultTargetKey",
        64,
        false,
    )?;
    if !default_target_key.is_empty() && !targets.contains_key(&default_target_key) {
        return Err(ToolError::new(
            "UNSUPPORTED_BINDING",
            format!("controlPlane.defaultTargetKey 未定义：{default_target_key}"),
        ));
    }

    Ok(ControlPlaneConfig {
        enabled: raw.get("enabled").and_then(Value::as_bool) == Some(true),
        machine_ingress_enabled: raw.get("machineIngressEnabled").and_then(Value::as_bool)
            == Some(true),
        local_machine: bounded_string_value(
            raw.get("localMachine"),
            "controlPlane.localMachine",
            64,
            false,
        )?,
        trusted_peer_qq: bounded_string_value(
            raw.get("trustedPeerQq"),
            "controlPlane.trustedPeerQq",
            64,
            false,
        )?,
        default_target_key,
        targets,
    })
}

pub fn normalize_binding(raw_val: &Value) -> Result<Binding, ToolError> {
    let raw = raw_val
        .as_object()
        .ok_or_else(|| ToolError::new("UNSUPPORTED_BINDING", "binding.json 必须是 JSON 对象"))?;

    if raw
        .get("requireGroupIdentityCheckBeforeSend")
        .and_then(Value::as_bool)
        == Some(false)
    {
        return Err(ToolError::new(
            "UNSAFE_BINDING",
            "固定 ExampleGroup 群的身份校验不能关闭",
        ));
    }

    let allowed_events: Vec<String> = match raw.get("allowedEvents").and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => arr
            .iter()
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect(),
        _ => DEFAULT_ALLOWED_EVENTS.iter().map(|s| (*s).to_string()).collect(),
    };

    let wake_vis_val = raw
        .get("codexWakeMessageVisibility")
        .cloned()
        .unwrap_or_else(|| Value::String("visible".to_string()));
    let codex_wake_message_visibility = bounded_string_value(
        Some(&wake_vis_val),
        "codexWakeMessageVisibility",
        16,
        true,
    )?
    .to_ascii_lowercase();
    if codex_wake_message_visibility != "visible" && codex_wake_message_visibility != "hidden" {
        return Err(ToolError::new(
            "UNSUPPORTED_BINDING",
            "codexWakeMessageVisibility 只支持 visible 或 hidden",
        ));
    }

    let schema_version = match raw.get("schemaVersion") {
        None | Some(Value::Null) => 1,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(-1),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(-1),
        _ => -1,
    };

    let binding_name_val = raw
        .get("bindingName")
        .cloned()
        .unwrap_or_else(|| Value::String("example-group-notify".to_string()));
    let binding_name =
        bounded_string_value(Some(&binding_name_val), "bindingName", 128, true)?;
    let expected_self_id =
        bounded_string_value(raw.get("expectedSelfId"), "expectedSelfId", 64, false)?;
    let expected_nickname =
        bounded_string_value(raw.get("expectedNickname"), "expectedNickname", 128, false)?;
    let group_id = bounded_string_value(raw.get("groupId"), "groupId", 64, false)?;
    let group_name_val = raw
        .get("groupName")
        .cloned()
        .unwrap_or_else(|| Value::String("ExampleGroup".to_string()));
    let group_name = bounded_string_value(Some(&group_name_val), "groupName", 128, true)?;
    let expected_member_count =
        positive_integer_value(raw.get("expectedMemberCount"), 4, 1, 1_000_000);
    let minimum_heartbeat_minutes =
        positive_integer_value(raw.get("minimumHeartbeatMinutes"), 5, 1, 1440);
    let dedupe_retention_days =
        positive_integer_value(raw.get("dedupeRetentionDays"), 30, 1, 3650);
    let require_message_verification = raw
        .get("requireMessageVerification")
        .and_then(Value::as_bool)
        != Some(false);
    let control_plane = normalize_control_plane(raw.get("controlPlane"))?;

    if schema_version != 1 && schema_version != 2 {
        return Err(ToolError::new(
            "UNSUPPORTED_BINDING",
            format!("不支持 binding schemaVersion={schema_version}"),
        ));
    }
    if schema_version == 1 && control_plane.enabled {
        return Err(ToolError::new(
            "UNSUPPORTED_BINDING",
            "启用 controlPlane 时 binding schemaVersion 必须为 2",
        ));
    }

    Ok(Binding {
        schema_version,
        binding_name,
        expected_self_id,
        expected_nickname,
        group_id,
        group_name,
        expected_member_count,
        allowed_events,
        minimum_heartbeat_minutes,
        dedupe_retention_days,
        require_group_identity_check_before_send: true,
        require_message_verification,
        codex_wake_message_visibility,
        control_plane,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_loopback_origin_validation() {
        assert!(is_loopback_origin("http://127.0.0.1:3010"));
        assert!(is_loopback_origin("https://localhost:8443"));
        assert!(is_loopback_origin("http://127.0.0.1"));
        assert!(!is_loopback_origin("http://192.168.1.2:3010"));
        assert!(!is_loopback_origin("http://127.0.0.1:3010/foo"));
        assert!(!is_loopback_origin("ftp://127.0.0.1:3010"));
    }

    #[test]
    fn test_cloud_relay_hint_rules() {
        assert!(should_attach_cloud_relay_hint_for_error(
            "napcat_status",
            "ONEBOT_NETWORK_ERROR",
            "fail",
            None
        ));
        assert!(!should_attach_cloud_relay_hint_for_error(
            "napcat_relay_poll",
            "ONEBOT_NETWORK_ERROR",
            "fail",
            None
        ));
        assert!(should_attach_cloud_relay_hint_for_status(&json!({
            "ready": false,
            "reachable": false
        })));
        assert!(!should_attach_cloud_relay_hint_for_status(&json!({
            "ready": true,
            "reachable": true
        })));
    }

    #[test]
    fn test_binding_v2_validation() {
        let b = normalize_binding(&json!({
            "schemaVersion": 2,
            "bindingName": "dev",
            "expectedSelfId": "123456",
            "groupId": "999999",
            "groupName": "TestGroup",
            "expectedMemberCount": 4,
            "controlPlane": {
                "enabled": true,
                "localMachine": "development",
                "defaultTargetKey": "owner",
                "targets": {
                    "owner": { "type": "private", "id": "10001", "name": "Owner" }
                }
            }
        }))
        .unwrap();
        assert_eq!(b.schema_version, 2);
        assert!(b.control_plane.enabled);
        assert_eq!(b.control_plane.targets.len(), 1);

        let err = normalize_binding(&json!({
            "schemaVersion": 1,
            "controlPlane": { "enabled": true }
        }))
        .unwrap_err();
        assert_eq!(err.code, "UNSUPPORTED_BINDING");
    }
}
