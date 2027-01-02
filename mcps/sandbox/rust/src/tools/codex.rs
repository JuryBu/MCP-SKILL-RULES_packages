//! `sandbox_codex` 原生 Rust 实现 — Codex CLI 专用受控执行与后台任务池。
//!
//! 核心设计与安全红线：
//! - 保持 `CodexManager::{new, handle, shutdown}` 公开签名与 `app.rs`/`tools/mod.rs` 100% 对齐；
//! - 优先读取 `SANDBOX_CODEX_COMMAND`（兼容 `SANDBOX_CODEX_BIN`），否则扫描最新修改时间的
//!   Codex Desktop bundled `codex.exe`（`%USERPROFILE%\.codex`、`%LOCALAPPDATA%\OpenAI\Codex`、
//!   `%LOCALAPPDATA%\Programs\Codex`、`%LOCALAPPDATA%\Programs\OpenAI`、`%USERPROFILE%\.cache\codex-runtimes`）
//!   与 `where.exe codex`（带 60s 静态缓存；环境变量覆盖实时生效）；
//! - 读取 `~/.codex/models_cache.json` 获取默认模型信息；
//! - 默认 `memoryRequestMB=384`、`maxMemoryMB=1536`，强制经 `AdmissionController` + `--job-runner` 运行；
//! - 支持 `background=true` 存入按 `owner_id` 隔离的内存 `taskPool`，配合 `action="check"`（`waitSeconds` 上限 45s）、
//!   `action="wait"`、`action="list"`、`action="cancel"`/`"kill"` 管理生命周期；
//! - **绝对红线**：严守有意设计，**绝不添加任何自动 retry**；常规业务错误走 `ToolCallOutput::business_error`（不打 `isError: true`）。

use once_cell::sync::Lazy;
use parking_lot::Mutex as SyncMutex;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{watch, Notify};
#[cfg(windows)]
use walkdir::WalkDir;

use crate::admission::{AdmissionController, AdmissionLease, LeaseRequest};
use crate::config::{read_env_u64, SandboxConfig, MIN_PROCESS_TREE_MEMORY_MB};
use crate::mcp::ToolCallOutput;
use crate::output::{self, DeliveredOutput, DeliveryMode};
use crate::tools::exec::{
    cleanup_job_files, delivery_mode_str, format_admission_error, format_elapsed_ms,
    parse_exact_u64, parse_non_negative_u64, sleep_until_opt, wait_for_atomic_true,
    write_cancel_control_file, CancelBridge,
};
use crate::tools::ToolCallContext;
use crate::win_job;

mod route;

const DEFAULT_CODEX_MAX_MEMORY_MB: u64 = 1536;
const DEFAULT_CODEX_MEMORY_REQUEST_MB: u64 = 384;
const MAX_CHECK_WAIT_SECONDS: u64 = 45;
const CANCEL_GRACE_MS: u64 = 4_800;
const SHUTDOWN_WAIT_MS: u64 = 5_500;
const CODEX_DISCOVERY_CACHE_TTL_SECS: u64 = 60;
const PIPE_READ_CAP_BYTES: usize = 64 * 1024 * 1024;
const PIPE_DRAIN_TIMEOUT_MS: u64 = 3_000;
const FINISHED_TASK_RETENTION_SECS: u64 = 30 * 60;

static CODEX_TARGET_CACHE: Lazy<SyncMutex<Option<(Instant, CodexSpawnTarget)>>> =
    Lazy::new(|| SyncMutex::new(None));

static SIMPLE_VALUE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9._-]+$").expect("valid simple value regex"));
static CONFIG_OVERRIDE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^[a-zA-Z0-9_.-]+=[a-zA-Z0-9_./:@,+-]+$").expect("valid config override regex")
});
static GIT_REF_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z0-9._/@:+-]+$").expect("valid git ref regex"));
static DASH_LINE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^-{4,}$").expect("valid dash line regex"));
static SUCCEEDED_IN_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)succe(?:ss|eded) in \d+").expect("valid succeeded regex"));

#[derive(Debug, Clone)]
struct CodexSpawnTarget {
    command: String,
    args_prefix: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexTaskStatus {
    Running,
    Done,
    Failed,
    Killed,
}

impl CodexTaskStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Killed => "killed",
        }
    }
}

struct CodexTaskMutable {
    status: CodexTaskStatus,
    pid: u32,
    exit_code: Option<i32>,
    killed: bool,
    kill_reason: Option<String>,
    memory_limit_hit: bool,
    timed_out: bool,
    peak_memory_mb: Option<f64>,
    command_started: bool,
    may_have_started: bool,
    stdout_bytes: usize,
    stderr_bytes: usize,
    stdout_lines: usize,
    stderr_lines: usize,
    delivered: Option<DeliveredOutput>,
    final_text: Option<String>,
    failure: Option<Value>,
    report_generated: bool,
    report_size: Option<u64>,
    duration_ms: u64,
}

struct CodexTask {
    id: String,
    owner_id: String,
    model_label: String,
    started_at: Instant,
    started_epoch_ms: u64,
    queue_wait_ms: u64,
    max_memory_mb: u64,
    timeout_ms: u64,
    output_file: Option<String>,
    output_file_baseline_size: Option<u64>,
    output_file_baseline_mtime_ms: Option<u64>,
    max_output: Option<usize>,
    delivery_mode: DeliveryMode,
    meta_path: PathBuf,
    ctrl_path: PathBuf,
    cancel_tx: watch::Sender<Option<String>>,
    done_notify: Notify,
    state: SyncMutex<CodexTaskMutable>,
}

impl CodexTask {
    fn is_finished(&self) -> bool {
        self.state.lock().status != CodexTaskStatus::Running
    }

    fn request_cancel(&self, reason: impl Into<String>) {
        write_cancel_control_file(&self.ctrl_path);
        if self.cancel_tx.borrow().is_none() {
            let _ = self.cancel_tx.send(Some(reason.into()));
        }
    }
}

pub struct CodexManager {
    config: SandboxConfig,
    admission: Arc<AdmissionController>,
    tasks: Arc<SyncMutex<HashMap<String, Arc<CodexTask>>>>,
    shutting_down: Arc<AtomicBool>,
}

impl CodexManager {
    pub fn new(config: SandboxConfig, admission: Arc<AdmissionController>) -> Self {
        Self {
            config,
            admission,
            tasks: Arc::new(SyncMutex::new(HashMap::new())),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    #[allow(dead_code)]
    pub fn task_counts(&self) -> (usize, usize) {
        let map = self.tasks.lock();
        let running = map
            .values()
            .filter(|t| t.state.lock().status == CodexTaskStatus::Running)
            .count();
        (running, map.len())
    }

    pub async fn handle(&self, args: Value, call_ctx: &ToolCallContext) -> ToolCallOutput {
        if self.shutting_down.load(Ordering::Acquire) {
            return ToolCallOutput::business_error(
                "server_shutting_down",
                "Sandbox 服务正在关闭，无法受理新的 Codex 请求",
                false,
                None,
                Some(json!({
                    "commandStarted": false,
                    "mayHaveStarted": false,
                })),
            );
        }

        let action = match args.get("action") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let norm = s.trim().to_lowercase();
                if norm.is_empty() {
                    None
                } else {
                    Some(norm)
                }
            }
            Some(_) => {
                return ToolCallOutput::business_error(
                    "invalid_arguments",
                    "action 必须是字符串（check/wait/list/cancel/kill）",
                    false,
                    None,
                    None,
                );
            }
        };

        if let Some(act) = action {
            return self.handle_action(&act, &args, call_ctx).await;
        }

        self.handle_start(&args, call_ctx).await
    }

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let active: Vec<Arc<CodexTask>> = {
            let map = self.tasks.lock();
            map.values().cloned().collect()
        };

        for task in &active {
            if !task.is_finished() {
                task.request_cancel("shutdown");
            }
        }

        // 等待全部在跑任务在宽限窗口内完成退出、释放 lease 与清理临时文件
        let deadline = tokio::time::Instant::now() + Duration::from_millis(SHUTDOWN_WAIT_MS);
        for task in &active {
            if task.is_finished() {
                continue;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let notified = task.done_notify.notified();
            if !task.is_finished() {
                let _ = tokio::time::timeout(remaining, notified).await;
            }
        }

        self.tasks.lock().clear();
    }

    async fn handle_action(
        &self,
        action: &str,
        args: &Value,
        call_ctx: &ToolCallContext,
    ) -> ToolCallOutput {
        if action == "list" {
            return self.handle_list(&call_ctx.owner_id);
        }

        if !matches!(action, "check" | "wait" | "kill" | "cancel") {
            return ToolCallOutput::business_error(
                "invalid_action",
                format!("未知 action: {action}（支持：check / wait / list / cancel / kill）"),
                false,
                None,
                None,
            );
        }

        let task_id = match args.get("taskId").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => {
                return ToolCallOutput::business_error(
                    "invalid_arguments",
                    format!("action=\"{action}\" 需要提供非空 taskId 参数"),
                    false,
                    Some("可通过 sandbox_codex(action=\"list\") 查看当前会话归属的任务 ID"),
                    None,
                );
            }
        };

        let task_opt = { self.tasks.lock().get(&task_id).cloned() };
        let Some(task) = task_opt else {
            let owned_ids: Vec<String> = {
                let map = self.tasks.lock();
                map.values()
                    .filter(|t| t.owner_id == call_ctx.owner_id)
                    .map(|t| t.id.clone())
                    .collect()
            };
            let avail = if owned_ids.is_empty() {
                "(无)".to_string()
            } else {
                owned_ids.join(", ")
            };
            return ToolCallOutput::business_error(
                "task_not_found",
                format!("未找到 Codex 任务 {task_id}（当前归属可用任务: {avail}）"),
                false,
                Some("请核对 taskId 是否拼写正确，或任务已于完成 30 分钟后自动回收"),
                Some(json!({
                    "taskId": task_id,
                    "availableTasks": owned_ids,
                })),
            );
        };

        if task.owner_id != call_ctx.owner_id {
            return ToolCallOutput::business_error(
                "owner_mismatch",
                format!("Codex 任务 {task_id} 不属于当前 owner，拒绝访问"),
                false,
                Some("请使用启动该任务时相同的 ownerId 查询或操作"),
                Some(json!({ "taskId": task_id })),
            );
        }

        match action {
            "check" => {
                let requested_wait = match args.get("waitSeconds") {
                    None | Some(Value::Null) => 0u64,
                    Some(v) => match parse_non_negative_u64(v) {
                        Some(secs) => secs,
                        None => {
                            return ToolCallOutput::business_error(
                                "invalid_arguments",
                                "waitSeconds 必须是 >= 0 的数字（服务端上限 45 秒短轮询）",
                                false,
                                None,
                                None,
                            );
                        }
                    },
                };
                let wait_clamped_from = (requested_wait > MAX_CHECK_WAIT_SECONDS)
                    .then_some(requested_wait);
                let effective_wait = requested_wait.min(MAX_CHECK_WAIT_SECONDS);

                let outcome = wait_for_task_completion(
                    &task,
                    Some(Duration::from_secs(effective_wait)),
                    &call_ctx.cancelled,
                )
                .await;

                if outcome == WaitOutcome::Aborted {
                    let st_str = task.state.lock().status.as_str();
                    return ToolCallOutput::ok(
                        format!(
                            "⏹️ 已取消本次 check 等待，任务 {} 未被终止，当前状态 {}",
                            task.id, st_str
                        ),
                        Some(json!({
                            "ok": true,
                            "taskId": task.id,
                            "ownerId": task.owner_id,
                            "status": st_str,
                            "waitCancelled": true,
                        })),
                    );
                }

                if task.is_finished() {
                    return build_finished_output(&task);
                }
                build_running_progress_output(&task, wait_clamped_from)
            }
            "wait" => {
                if task.is_finished() {
                    return build_finished_output(&task);
                }
                let outcome = wait_for_task_completion(&task, None, &call_ctx.cancelled).await;
                if outcome == WaitOutcome::Aborted {
                    let st_str = task.state.lock().status.as_str();
                    return ToolCallOutput::ok(
                        format!("⏹️ 已取消等待任务 {}，后台任务继续运行（当前状态 {}）", task.id, st_str),
                        Some(json!({
                            "ok": true,
                            "taskId": task.id,
                            "ownerId": task.owner_id,
                            "status": st_str,
                            "waitCancelled": true,
                        })),
                    );
                }
                build_finished_output(&task)
            }
            "kill" | "cancel" => {
                let (status_now, pid) = {
                    let st = task.state.lock();
                    (st.status, st.pid)
                };
                if status_now != CodexTaskStatus::Running {
                    return ToolCallOutput::ok(
                        format!(
                            "⚠️ 任务 {} 已经结束 (status={})",
                            task.id,
                            status_now.as_str()
                        ),
                        Some(json!({
                            "ok": true,
                            "taskId": task.id,
                            "ownerId": task.owner_id,
                            "status": status_now.as_str(),
                            "alreadyFinished": true,
                        })),
                    );
                }
                task.request_cancel("user");
                ToolCallOutput::ok(
                    format!("🛑 已发送终止信号给任务 {} (PID {})", task.id, pid),
                    Some(json!({
                        "ok": true,
                        "taskId": task.id,
                        "ownerId": task.owner_id,
                        "pid": pid,
                        "status": "cancelling",
                        "cancelRequested": true,
                    })),
                )
            }
            _ => unreachable!(),
        }
    }

    fn handle_list(&self, owner_id: &str) -> ToolCallOutput {
        let mut owned: Vec<Arc<CodexTask>> = {
            let map = self.tasks.lock();
            map.values()
                .filter(|t| t.owner_id == owner_id)
                .cloned()
                .collect()
        };
        owned.sort_by_key(|t| t.started_epoch_ms);

        let mut items_json = Vec::with_capacity(owned.len());
        let mut lines = Vec::new();
        let running_cnt = owned
            .iter()
            .filter(|t| t.state.lock().status == CodexTaskStatus::Running)
            .count();
        lines.push(format!(
            "📋 Codex 任务列表（owner={owner_id}）：共 {} 个（运行中 {running_cnt}）",
            owned.len()
        ));

        for task in &owned {
            let st = task.state.lock();
            let elapsed_ms = if st.status == CodexTaskStatus::Running {
                task.started_at.elapsed().as_millis() as u64
            } else {
                st.duration_ms
            };
            let peak_rounded = st
                .peak_memory_mb
                .filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| v.round() as u64);
            let peak_str = peak_rounded
                .map(|m| format!("{m}MB"))
                .unwrap_or_else(|| "未采样".to_string());
            lines.push(format!(
                "  - {} | status={} | PID={} | model={} | 耗时 {} | 内存峰值 {}{}",
                task.id,
                st.status.as_str(),
                st.pid,
                task.model_label,
                format_elapsed_ms(elapsed_ms),
                peak_str,
                task.output_file
                    .as_deref()
                    .map(|f| format!(" | outputFile={f}"))
                    .unwrap_or_default()
            ));
            items_json.push(json!({
                "taskId": task.id,
                "ownerId": task.owner_id,
                "status": st.status.as_str(),
                "pid": st.pid,
                "model": task.model_label,
                "durationMs": elapsed_ms,
                "exitCode": st.exit_code,
                "peakMemoryMB": peak_rounded,
                "stdoutBytes": st.stdout_bytes,
                "stderrBytes": st.stderr_bytes,
                "outputFile": task.output_file,
            }));
        }

        if owned.is_empty() {
            lines.push("  （当前归属下暂无任务）".to_string());
        }

        ToolCallOutput::ok(
            lines.join("\n"),
            Some(json!({
                "ok": true,
                "ownerId": owner_id,
                "running": running_cnt,
                "total": owned.len(),
                "tasks": items_json,
            })),
        )
    }

    async fn handle_start(&self, args: &Value, call_ctx: &ToolCallContext) -> ToolCallOutput {
        let invalid = |msg: String, hint: Option<&str>| {
            ToolCallOutput::business_error(
                "invalid_arguments",
                msg,
                false,
                hint,
                Some(json!({
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "invalid_arguments",
                })),
            )
        };

        let review = args.get("review").and_then(|v| v.as_bool()).unwrap_or(false);
        let uncommitted = args
            .get("uncommitted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let base = match read_opt_str(args, "base") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let commit = match read_opt_str(args, "commit") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let title = match read_opt_str(args, "title") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };

        let has_review_target = review && (uncommitted || base.is_some() || commit.is_some());

        let prompt = match read_opt_str(args, "prompt") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        if !has_review_target && prompt.is_none() {
            return invalid(
                "启动模式需要提供非空 prompt 参数".to_string(),
                Some("请传入 prompt（或在 review=true 时提供 uncommitted/base/commit）"),
            );
        }

        let output_file = match read_opt_str(args, "outputFile") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let explicit_model = match read_opt_str(args, "model") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let cwd = match read_opt_str(args, "cwd") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let config_overrides = match read_opt_str(args, "configOverrides") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let image = match read_opt_str(args, "image") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let output_schema = match read_opt_str(args, "outputSchema") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let json_mode = args.get("json").and_then(|v| v.as_bool()).unwrap_or(false);
        let background = args
            .get("background")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let enable_features = match read_opt_str_array(args, "enableFeatures") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };
        let disable_features = match read_opt_str_array(args, "disableFeatures") {
            Ok(v) => v,
            Err(m) => return invalid(m, None),
        };

        // 校验敏感 CLI 标志值格式（防止参数注入与 NUL 截断）
        if let Some(ref b) = base {
            if let Err(m) = validate_git_ref("base", b) {
                return invalid(m, None);
            }
        }
        if let Some(ref c) = commit {
            if let Err(m) = validate_git_ref("commit", c) {
                return invalid(m, None);
            }
        }
        if let Some(ref co) = config_overrides {
            if let Err(m) = validate_config_override(co) {
                return invalid(m, None);
            }
        }
        for f in &enable_features {
            if let Err(m) = validate_simple_value("enableFeatures", f) {
                return invalid(m, None);
            }
        }
        for f in &disable_features {
            if let Err(m) = validate_simple_value("disableFeatures", f) {
                return invalid(m, None);
            }
        }

        // 读取 ~/.codex/models_cache.json 获取默认模型信息
        let detected_default_model = read_default_model_from_cache();
        let resolved_model_arg = match explicit_model.as_deref() {
            Some("default") => detected_default_model.clone(),
            Some(m) => {
                if let Err(err) = validate_simple_value("model", m) {
                    return invalid(err, Some("model 只传模型名（如 \"gpt-5.4\"），不要拼接 reasoning effort"));
                }
                Some(m.to_string())
            }
            None => None,
        };
        let model_label = resolved_model_arg
            .clone()
            .or_else(|| detected_default_model.clone())
            .unwrap_or_else(|| "default".to_string());

        // 启动前校验 cwd 存在性（先解析 cwd_path，再将相对 image / outputFile 按 cwd_path 解析）
        let cwd_path = if let Some(ref dir) = cwd {
            let p = PathBuf::from(dir);
            if !p.is_dir() {
                return ToolCallOutput::business_error(
                    "working_directory_missing",
                    format!("工作目录不存在或不是有效目录: {dir}"),
                    false,
                    Some("请检查 cwd 路径是否存在"),
                    Some(json!({ "commandStarted": false, "mayHaveStarted": false })),
                );
            }
            std::path::absolute(&p).unwrap_or(p)
        } else {
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        };

        let resolve_against_cwd = |raw: &str| -> String {
            let p = Path::new(raw);
            if p.is_absolute() {
                raw.to_string()
            } else {
                let joined = cwd_path.join(p);
                std::path::absolute(&joined)
                    .unwrap_or(joined)
                    .to_string_lossy()
                    .to_string()
            }
        };

        let image = image.as_deref().map(&resolve_against_cwd);
        let output_file = output_file.as_deref().map(&resolve_against_cwd);

        if let Some(ref img) = image {
            if !Path::new(img).is_file() {
                return ToolCallOutput::business_error(
                    "file_not_found",
                    format!("图片文件不存在: {img}"),
                    false,
                    None,
                    Some(json!({ "commandStarted": false, "mayHaveStarted": false })),
                );
            }
        }

        let timeout_ms = match args.get("timeout") {
            None | Some(Value::Null) => 0u64,
            Some(v) => match parse_non_negative_u64(v) {
                Some(ms) => ms,
                None => return invalid("timeout 必须是 >= 0 的数字（ms，0 表示无超时）".to_string(), None),
            },
        };

        let max_output = match args.get("maxOutput") {
            None | Some(Value::Null) => None,
            Some(v) => match parse_non_negative_u64(v) {
                Some(n) if n >= 100 => Some(n.min(16 * 1024 * 1024) as usize),
                _ => return invalid("maxOutput 必须是 >= 100 的数字".to_string(), None),
            },
        };

        let delivery_mode = match args.get("deliveryMode") {
            None | Some(Value::Null) => DeliveryMode::Auto,
            Some(Value::String(s)) => {
                let norm = s.trim().to_lowercase();
                if matches!(norm.as_str(), "auto" | "inline" | "file" | "manifest") {
                    DeliveryMode::from_opt(Some(&norm))
                } else {
                    return invalid(format!("不支持的 deliveryMode: {s}"), None);
                }
            }
            Some(_) => return invalid("deliveryMode 必须是字符串".to_string(), None),
        };

        let default_budget = read_env_u64("SANDBOX_ADMISSION_WAIT_MAX_MS", 10_000, 0, 10_000);
        let admission_budget_ms = match args.get("admissionBudgetMs") {
            None | Some(Value::Null) => default_budget,
            Some(v) => match parse_non_negative_u64(v) {
                Some(ms) => ms.min(10_000),
                None => return invalid("admissionBudgetMs 必须是 >= 0 的数字".to_string(), None),
            },
        };

        let retry_attempt = match args.get("retryAttempt") {
            None | Some(Value::Null) => 0u32,
            Some(v) => match parse_exact_u64(v) {
                Some(n) if n <= 4 => n as u32,
                _ => return invalid("retryAttempt 必须是 0～4 的整数".to_string(), None),
            },
        };

        // 内存配置：默认 maxMemoryMB=1536, memoryRequestMB=384
        let cfg_max = self.config.process_tree_max_memory_mb;
        let default_codex_max = read_env_u64(
            "SANDBOX_CODEX_MAX_MEMORY_MB",
            DEFAULT_CODEX_MAX_MEMORY_MB.min(cfg_max),
            MIN_PROCESS_TREE_MEMORY_MB,
            cfg_max,
        );
        let default_codex_req_key = if std::env::var_os("SANDBOX_CODEX_MEMORY_REQUEST_MB").is_some()
        {
            "SANDBOX_CODEX_MEMORY_REQUEST_MB"
        } else {
            "SANDBOX_CODEX_RESERVATION_MB"
        };
        let default_codex_req = read_env_u64(
            default_codex_req_key,
            DEFAULT_CODEX_MEMORY_REQUEST_MB.min(default_codex_max),
            MIN_PROCESS_TREE_MEMORY_MB,
            default_codex_max,
        );

        let max_memory_mb = match args.get("maxMemoryMB") {
            None | Some(Value::Null) => default_codex_max,
            Some(v) => match parse_exact_u64(v) {
                Some(m) if m >= MIN_PROCESS_TREE_MEMORY_MB && m <= cfg_max => m,
                _ => {
                    return invalid(
                        format!(
                            "Codex maxMemoryMB 必须在 {}～{} MB 之间",
                            MIN_PROCESS_TREE_MEMORY_MB, cfg_max
                        ),
                        None,
                    )
                }
            },
        };

        let memory_request_mb = match args.get("memoryRequestMB") {
            None | Some(Value::Null) => default_codex_req.min(max_memory_mb),
            Some(v) => match parse_exact_u64(v) {
                Some(m) if m >= MIN_PROCESS_TREE_MEMORY_MB && m <= max_memory_mb => m,
                _ => {
                    return invalid(
                        format!(
                            "Codex memoryRequestMB 必须在 {}～{}（当前 maxMemoryMB）之间",
                            MIN_PROCESS_TREE_MEMORY_MB, max_memory_mb
                        ),
                        None,
                    )
                }
            },
        };

        if call_ctx.cancelled.load(Ordering::Acquire) {
            return ToolCallOutput::ok(
                "⏹️ Codex 调用已取消，任务未启动",
                Some(json!({
                    "ok": false,
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "cancelled_before_start",
                    "error": {
                        "code": "cancelled_before_start",
                        "message": "Codex 调用已取消，任务未启动",
                        "retryable": false,
                    },
                })),
            );
        }

        // 发现最新修改时间 Codex CLI 目标（在阻塞线程池执行目录扫描，不阻塞 tokio worker）
        let node_fallback = self.config.cold_worker_node_cmd.clone();
        let route_cwd = cwd_path.clone();
        let route_override = config_overrides.clone();
        let unambiguous =
            has_review_target || !prompt.as_deref().is_some_and(|text| text.starts_with('-'));
        let target = match tokio::task::spawn_blocking(move || {
            if unambiguous
                && route::would_misroute(&user_home_dir(), &route_cwd, route_override.as_deref())
            {
                return None;
            }
            Some(resolve_codex_target(&node_fallback))
        })
        .await
        {
            Ok(Some(target)) => target,
            Ok(None) => {
                return ToolCallOutput::business_error(
                    "codex_route_mismatch",
                    route::MISMATCH,
                    false,
                    Some(route::HINT),
                    Some(json!({ "commandStarted": false, "mayHaveStarted": false })),
                );
            }
            Err(e) => {
                return ToolCallOutput::business_error(
                    "codex_discovery_failed",
                    format!("探测 Codex CLI 路径失败: {e}"),
                    false,
                    Some("可通过环境变量 SANDBOX_CODEX_COMMAND 显式指定 codex.exe 路径"),
                    Some(json!({ "commandStarted": false, "mayHaveStarted": false })),
                );
            }
        };

        // 准备输出文件父目录与基线快照
        let mut baseline_size: Option<u64> = None;
        let mut baseline_mtime_ms: Option<u64> = None;
        if let Some(ref ofile) = output_file {
            let p = Path::new(ofile);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            if let Ok(meta) = std::fs::metadata(p) {
                baseline_size = Some(meta.len());
                baseline_mtime_ms = meta.modified().ok().map(system_time_to_epoch_ms);
            }
        }

        // 组装 Codex CLI 参数（绝对单次执行，绝不加任何自动 retry）
        let mut cmd_args: Vec<String> = Vec::with_capacity(target.args_prefix.len() + 16);
        cmd_args.extend(target.args_prefix.iter().cloned());
        cmd_args.push("exec".to_string());

        if review {
            cmd_args.push("review".to_string());
            if uncommitted {
                cmd_args.push("--uncommitted".to_string());
            }
            if let Some(ref b) = base {
                cmd_args.push("--base".to_string());
                cmd_args.push(b.clone());
            }
            if let Some(ref c) = commit {
                cmd_args.push("--commit".to_string());
                cmd_args.push(c.clone());
            }
            if let Some(ref t) = title {
                cmd_args.push("--title".to_string());
                cmd_args.push(t.clone());
            }
        }

        cmd_args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
        cmd_args.push("--ephemeral".to_string());
        cmd_args.push("--skip-git-repo-check".to_string());

        if let Some(ref m) = resolved_model_arg {
            cmd_args.push("-m".to_string());
            cmd_args.push(m.clone());
        }
        if let Some(ref co) = config_overrides {
            cmd_args.push("-c".to_string());
            cmd_args.push(co.clone());
        }
        if let Some(ref img) = image {
            cmd_args.push("-i".to_string());
            cmd_args.push(img.clone());
        }
        if json_mode {
            cmd_args.push("--json".to_string());
        }
        if let Some(ref schema_path) = output_schema {
            cmd_args.push("--output-schema".to_string());
            cmd_args.push(schema_path.clone());
        }
        for f in &enable_features {
            cmd_args.push("--enable".to_string());
            cmd_args.push(f.clone());
        }
        for f in &disable_features {
            cmd_args.push("--disable".to_string());
            cmd_args.push(f.clone());
        }
        if let Some(ref ofile) = output_file {
            cmd_args.push("-o".to_string());
            cmd_args.push(ofile.clone());
        }
        if !has_review_target {
            if let Some(p_text) = prompt {
                let final_prompt = if let Some(ref ofile) = output_file {
                    format!("{p_text}\n\n请将报告输出保存到: {ofile}")
                } else {
                    p_text
                };
                cmd_args.push(final_prompt);
            }
        }

        // 申请全局资源接纳租约（可取消；失败绝不自动重试）
        let cancel_bridge = CancelBridge::new(&call_ctx.cancelled);
        let wait_start = Instant::now();
        let lease = match self
            .admission
            .acquire_cancellable(
                LeaseRequest {
                    owner_id: call_ctx.owner_id.clone(),
                    reservation_mb: memory_request_mb,
                    admission_budget_ms,
                    retry_attempt,
                    control: false,
                },
                cancel_bridge.receiver(),
            )
            .await
        {
            Ok(l) => l,
            Err(e) => {
                drop(cancel_bridge);
                let (diag, sc) = format_admission_error(&self.admission, &e);
                return ToolCallOutput::ok(diag, Some(sc));
            }
        };
        drop(cancel_bridge);
        let queue_wait_ms = wait_start.elapsed().as_millis() as u64;

        if call_ctx.cancelled.load(Ordering::Acquire) {
            lease.release();
            return ToolCallOutput::ok(
                "⏹️ Codex 调用已取消，任务未启动",
                Some(json!({
                    "ok": false,
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "queueWaitMs": queue_wait_ms,
                    "errorType": "cancelled_before_start",
                    "error": {
                        "code": "cancelled_before_start",
                        "message": "Codex 调用已取消，任务未启动",
                        "retryable": false,
                    },
                })),
            );
        }

        // 通过本二进制 `--job-runner` 启动受控 Codex 进程树（绝不降级裸进程）
        let self_exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                lease.release();
                return ToolCallOutput::business_error(
                    "spawn_failed",
                    format!("无法解析当前 sandbox-mcp 可执行路径: {e}"),
                    false,
                    None,
                    Some(json!({ "commandStarted": false, "mayHaveStarted": false })),
                );
            }
        };

        let (meta_path, ctrl_path) = output::make_temp_job_paths(&self.config, "codex");
        let job_args = win_job::build_job_runner_args(
            max_memory_mb,
            &meta_path,
            Some(&ctrl_path),
            Some(&cwd_path),
            None,
            Some((target.command.as_str(), cmd_args.as_slice())),
        );

        let mut cmd = Command::new(&self_exe);
        cmd.args(&job_args)
            .current_dir(&cwd_path)
            .env("SANDBOX_EPHEMERAL_JOB", "1")
            // 关闭 stdin 防止 Codex CLI 0.124+ 等待 stdin EOF 挂起
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                cleanup_job_files(&meta_path, &ctrl_path);
                lease.release();
                return ToolCallOutput::business_error(
                    "spawn_failed",
                    format!("启动 Codex (--job-runner) 失败: {e}"),
                    false,
                    Some("请检查 Codex CLI 是否已正确安装，或设置 SANDBOX_CODEX_COMMAND"),
                    Some(json!({
                        "commandStarted": false,
                        "mayHaveStarted": false,
                        "queueWaitMs": queue_wait_ms,
                        "codexCommand": target.command,
                    })),
                );
            }
        };
        if let Some(pid) = child.id() {
            win_job::assign_pid_to_parent_job(pid);
        }

        lease.mark_started();
        let pid = child.id().unwrap_or(0);
        let task_id = uuid::Uuid::new_v4().to_string();
        let started_at = Instant::now();
        let started_epoch_ms = win_job::now_epoch_ms();
        let (cancel_tx, cancel_rx) = watch::channel::<Option<String>>(None);

        let task = Arc::new(CodexTask {
            id: task_id.clone(),
            owner_id: call_ctx.owner_id.clone(),
            model_label: model_label.clone(),
            started_at,
            started_epoch_ms,
            queue_wait_ms,
            max_memory_mb,
            timeout_ms,
            output_file: output_file.clone(),
            output_file_baseline_size: baseline_size,
            output_file_baseline_mtime_ms: baseline_mtime_ms,
            max_output,
            delivery_mode,
            meta_path,
            ctrl_path,
            cancel_tx,
            done_notify: Notify::new(),
            state: SyncMutex::new(CodexTaskMutable {
                status: CodexTaskStatus::Running,
                pid,
                exit_code: None,
                killed: false,
                kill_reason: None,
                memory_limit_hit: false,
                timed_out: false,
                peak_memory_mb: None,
                command_started: false,
                may_have_started: true,
                stdout_bytes: 0,
                stderr_bytes: 0,
                stdout_lines: 0,
                stderr_lines: 0,
                delivered: None,
                final_text: None,
                failure: None,
                report_generated: false,
                report_size: None,
                duration_ms: 0,
            }),
        });

        self.tasks.lock().insert(task_id.clone(), Arc::clone(&task));

        // 派生独立监控协程：独占 child + lease，排空 stdout/stderr，终态清理并唤醒等待者
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        spawn_codex_supervisor(
            self.config.clone(),
            Arc::clone(&self.tasks),
            Arc::clone(&task),
            child,
            stdout_pipe,
            stderr_pipe,
            lease,
            cancel_rx,
        );

        // 后台模式：立刻返回 taskId
        if background {
            let timeout_desc = if timeout_ms > 0 {
                format_elapsed_ms(timeout_ms)
            } else {
                "无限制".to_string()
            };
            let output_line = output_file
                .as_deref()
                .map(|f| format!("📄 输出文件: {f}\n"))
                .unwrap_or_default();
            let md = format!(
                "🚀 Codex 任务已在后台启动\n📋 taskId: {task_id}\n👤 ownerId: {}\n🤖 模型: {model_label}\n📂 PID: {pid}\n{output_line}⏱ 超时: {timeout_desc}\n\n💡 用法:\n  sandbox_codex(action=\"check\", taskId=\"{task_id}\", waitSeconds=45)  — 短轮询查看状态\n  sandbox_codex(action=\"list\")                                       — 查看当前归属任务\n  sandbox_codex(action=\"cancel\", taskId=\"{task_id}\")                 — 终止任务",
                call_ctx.owner_id
            );
            return ToolCallOutput::ok(
                md,
                Some(json!({
                    "ok": true,
                    "taskId": task_id,
                    "ownerId": call_ctx.owner_id,
                    "pid": pid,
                    "model": model_label,
                    "detectedDefaultModel": detected_default_model,
                    "status": "running",
                    "background": true,
                    "commandStarted": true,
                    "mayHaveStarted": true,
                    "queueWaitMs": queue_wait_ms,
                    "maxMemoryMB": max_memory_mb,
                    "memoryRequestMB": memory_request_mb,
                    "outputFile": output_file,
                })),
            );
        }

        // 前台模式：等待完成；若调用方取消则终止任务并等待其落盘清理
        let outcome = wait_for_task_completion(&task, None, &call_ctx.cancelled).await;
        if outcome == WaitOutcome::Aborted && !task.is_finished() {
            task.request_cancel("cancelled");
            let notified = task.done_notify.notified();
            if !task.is_finished() {
                let _ = tokio::time::timeout(Duration::from_millis(SHUTDOWN_WAIT_MS), notified).await;
            }
        }
        build_finished_output(&task)
    }
}

fn spawn_codex_supervisor(
    cfg: SandboxConfig,
    tasks_map: Arc<SyncMutex<HashMap<String, Arc<CodexTask>>>>,
    task: Arc<CodexTask>,
    mut child: tokio::process::Child,
    stdout_pipe: Option<tokio::process::ChildStdout>,
    stderr_pipe: Option<tokio::process::ChildStderr>,
    lease: AdmissionLease,
    mut cancel_rx: watch::Receiver<Option<String>>,
) {
    tokio::spawn(async move {
        let task_out = Arc::clone(&task);
        let stdout_handle = tokio::spawn(async move {
            read_codex_pipe(stdout_pipe, task_out, true, PIPE_READ_CAP_BYTES).await
        });
        let task_err = Arc::clone(&task);
        let stderr_handle = tokio::spawn(async move {
            read_codex_pipe(stderr_pipe, task_err, false, PIPE_READ_CAP_BYTES).await
        });

        let deadline = if task.timeout_ms > 0 {
            Some(tokio::time::Instant::now() + Duration::from_millis(task.timeout_ms))
        } else {
            None
        };
        let mut poll_ticker = tokio::time::interval(Duration::from_millis(150));
        poll_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut timed_out = false;
        let mut killed = false;
        let mut kill_reason: Option<String> = None;
        let mut memory_limit_hit = false;

        let exit_status = loop {
            tokio::select! {
                biased;
                res = child.wait() => {
                    break res.ok();
                }
                reason = wait_cancel_watch(&mut cancel_rx) => {
                    killed = true;
                    kill_reason = Some(reason);
                    write_cancel_control_file(&task.ctrl_path);
                    let st = match tokio::time::timeout(Duration::from_millis(CANCEL_GRACE_MS), child.wait()).await {
                        Ok(res) => res.ok(),
                        Err(_) => {
                            let _ = child.kill().await;
                            child.wait().await.ok()
                        }
                    };
                    break st;
                }
                _ = sleep_until_opt(deadline) => {
                    timed_out = true;
                    killed = true;
                    kill_reason = Some("timeout".to_string());
                    write_cancel_control_file(&task.ctrl_path);
                    let st = match tokio::time::timeout(Duration::from_millis(CANCEL_GRACE_MS), child.wait()).await {
                        Ok(res) => res.ok(),
                        Err(_) => {
                            let _ = child.kill().await;
                            child.wait().await.ok()
                        }
                    };
                    break st;
                }
                _ = poll_ticker.tick() => {
                    if let Ok(meta) = win_job::read_job_metadata(&task.meta_path) {
                        let mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
                        lease.observe_memory_mb(mb);
                        let mut st = task.state.lock();
                        st.peak_memory_mb = Some(st.peak_memory_mb.map_or(mb, |p| p.max(mb)));
                        if meta.command_started {
                            st.command_started = true;
                            st.may_have_started = true;
                        }
                        if meta.memory_limit_hit {
                            memory_limit_hit = true;
                            killed = true;
                            if kill_reason.is_none() {
                                kill_reason = Some("memory".to_string());
                            }
                        }
                    }
                }
            }
        };

        let duration_ms = task.started_at.elapsed().as_millis() as u64;

        let stdout_bytes =
            match tokio::time::timeout(Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS), stdout_handle)
                .await
            {
                Ok(Ok(buf)) => buf,
                _ => Vec::new(),
            };
        let stderr_bytes =
            match tokio::time::timeout(Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS), stderr_handle)
                .await
            {
                Ok(Ok(buf)) => buf,
                _ => Vec::new(),
            };

        let mut command_started = false;
        let mut may_have_started = true;
        let mut exit_code: Option<i32> = None;
        let mut final_peak: Option<f64> = task.state.lock().peak_memory_mb;

        if let Ok(meta) = win_job::read_job_metadata(&task.meta_path) {
            let mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
            if meta.command_started || meta.peak_memory_bytes > 0 {
                final_peak = Some(final_peak.map_or(mb, |p| p.max(mb)));
            }
            if meta.memory_limit_hit {
                memory_limit_hit = true;
                killed = true;
                kill_reason = Some("memory".to_string());
            }
            command_started = meta.command_started;
            may_have_started = meta.command_started;
            if command_started {
                exit_code = meta
                    .child_exit_code
                    .map(|c| c as i32)
                    .or_else(|| exit_status.and_then(|s| s.code()));
            }
        } else {
            exit_code = exit_status.and_then(|s| s.code());
        }

        cleanup_job_files(&task.meta_path, &task.ctrl_path);
        lease.release();

        let (report_generated, report_size) = match task.output_file.as_deref() {
            Some(path) => check_report_file(
                path,
                task.output_file_baseline_size,
                task.output_file_baseline_mtime_ms,
                task.started_epoch_ms,
            ),
            None => (false, None),
        };

        let interrupted = killed || timed_out || memory_limit_hit;
        let error_note = if interrupted {
            kill_reason.clone()
        } else if exit_code != Some(0) {
            exit_code.map(|c| format!("exitCode={c}"))
        } else {
            None
        };

        let delivered = output::deliver_output(
            &cfg,
            &stdout_bytes,
            &stderr_bytes,
            task.delivery_mode,
            interrupted,
            "full",
            None,
            20,
            task.max_output,
            None,
            error_note.as_deref(),
        );

        let success = command_started
            && !interrupted
            && exit_code == Some(0)
            && (task.output_file.is_none() || report_generated);
        let final_status = if interrupted {
            CodexTaskStatus::Killed
        } else if success {
            CodexTaskStatus::Done
        } else {
            CodexTaskStatus::Failed
        };

        let failure = if task.state.lock().stderr_bytes == stderr_bytes.len() {
            let tail = &stderr_bytes[stderr_bytes.len().saturating_sub(16384)..];
            let text = String::from_utf8_lossy(tail);
            let complete_lines = if tail.len() == stderr_bytes.len() {
                text.as_ref()
            } else {
                text.split_once('\n').map_or("", |(_, rest)| rest)
            };
            route::diagnose_exit(exit_code, interrupted, complete_lines)
        } else {
            route::diagnose_exit(exit_code, interrupted, "")
        };
        let mut rendered_text = render_finished_markdown(
            &task,
            final_status,
            success,
            exit_code,
            killed,
            kill_reason.as_deref(),
            timed_out,
            memory_limit_hit,
            final_peak,
            duration_ms,
            report_generated,
            report_size,
            &delivered,
        );
        if let Some(message) = failure.as_ref().and_then(|error| error["message"].as_str()) {
            let end = rendered_text.find('\n').unwrap_or(rendered_text.len());
            rendered_text.insert_str(end, &format!("\n{message}"));
        }

        {
            let mut st = task.state.lock();
            st.failure = failure;
            st.status = final_status;
            st.exit_code = exit_code;
            st.killed = killed;
            st.kill_reason = kill_reason;
            st.memory_limit_hit = memory_limit_hit;
            st.timed_out = timed_out;
            st.peak_memory_mb = final_peak;
            st.command_started = command_started;
            st.may_have_started = may_have_started;
            st.delivered = Some(delivered);
            st.final_text = Some(rendered_text);
            st.report_generated = report_generated;
            st.report_size = report_size;
            st.duration_ms = duration_ms;
        }

        task.done_notify.notify_waiters();

        // 已完成任务保留 30 分钟供回查，之后自动从内存 taskPool 清理
        let task_id_rm = task.id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(FINISHED_TASK_RETENTION_SECS)).await;
            tasks_map.lock().remove(&task_id_rm);
        });
    });
}

async fn read_codex_pipe<R: tokio::io::AsyncRead + Unpin>(
    pipe: Option<R>,
    task: Arc<CodexTask>,
    is_stdout: bool,
    cap_bytes: usize,
) -> Vec<u8> {
    let Some(mut reader) = pipe else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                let slice = &chunk[..n];
                let newlines = slice.iter().filter(|&&b| b == b'\n').count();
                {
                    let mut st = task.state.lock();
                    if is_stdout {
                        st.stdout_bytes = st.stdout_bytes.saturating_add(n);
                        st.stdout_lines = st.stdout_lines.saturating_add(newlines);
                    } else {
                        st.stderr_bytes = st.stderr_bytes.saturating_add(n);
                        st.stderr_lines = st.stderr_lines.saturating_add(newlines);
                    }
                }
                if out.len() < cap_bytes {
                    let take = n.min(cap_bytes - out.len());
                    out.extend_from_slice(&slice[..take]);
                }
            }
            Err(_) => break,
        }
    }
    out
}

async fn wait_cancel_watch(rx: &mut watch::Receiver<Option<String>>) -> String {
    loop {
        if let Some(reason) = rx.borrow().clone() {
            return reason;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitOutcome {
    Completed,
    Timeout,
    Aborted,
}

async fn wait_for_task_completion(
    task: &Arc<CodexTask>,
    max_wait: Option<Duration>,
    cancelled: &Arc<AtomicBool>,
) -> WaitOutcome {
    if cancelled.load(Ordering::Acquire) {
        return WaitOutcome::Aborted;
    }
    if task.is_finished() {
        return WaitOutcome::Completed;
    }
    if let Some(dur) = max_wait {
        if dur.is_zero() {
            return WaitOutcome::Timeout;
        }
    }
    let deadline = max_wait.map(|d| tokio::time::Instant::now() + d);

    loop {
        let notified = task.done_notify.notified();
        if task.is_finished() {
            return WaitOutcome::Completed;
        }
        tokio::select! {
            biased;
            _ = notified => {
                if task.is_finished() {
                    return WaitOutcome::Completed;
                }
            }
            _ = wait_for_atomic_true(cancelled) => {
                return WaitOutcome::Aborted;
            }
            _ = sleep_until_opt(deadline) => {
                return if task.is_finished() {
                    WaitOutcome::Completed
                } else {
                    WaitOutcome::Timeout
                };
            }
        }
    }
}

fn build_running_progress_output(
    task: &Arc<CodexTask>,
    wait_clamped_from: Option<u64>,
) -> ToolCallOutput {
    let st = task.state.lock();
    let elapsed_ms = task.started_at.elapsed().as_millis() as u64;
    let peak_rounded = st
        .peak_memory_mb
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v.round() as u64);
    let peak_str = peak_rounded
        .map(|m| format!("{m}MB"))
        .unwrap_or_else(|| "未取得可信样本".to_string());

    let mut report_progress = String::new();
    let mut report_current_size: Option<u64> = None;
    if let Some(ref ofile) = task.output_file {
        if let Ok(meta) = std::fs::metadata(ofile) {
            let sz = meta.len();
            report_current_size = Some(sz);
            let baseline = task.output_file_baseline_size.unwrap_or(0);
            if task.output_file_baseline_size.is_none() || sz != baseline {
                report_progress = format!(" | 📄 报告已开始写入 ({sz} bytes)");
            }
        }
    }

    let clamp_note = wait_clamped_from
        .map(|req| {
            format!(
                "\nℹ️ 注意: 入参 waitSeconds={req}s 已按服务端短轮询上限截断为 {}s",
                MAX_CHECK_WAIT_SECONDS
            )
        })
        .unwrap_or_default();

    let md = format!(
        "🔄 任务 {} 运行中 | owner={} | model={} | {} | PID {}\n📊 stdout {} bytes/{} 行 | stderr {} bytes/{} 行 | 内存峰值 {}{}{}\n💡 建议 30-45s 后再次 check（stderr 静止不代表卡住，Codex 可能在思考）",
        task.id,
        task.owner_id,
        task.model_label,
        format_elapsed_ms(elapsed_ms),
        st.pid,
        st.stdout_bytes,
        st.stdout_lines,
        st.stderr_bytes,
        st.stderr_lines,
        peak_str,
        report_progress,
        clamp_note
    );

    let mut sc = json!({
        "ok": true,
        "taskId": task.id,
        "ownerId": task.owner_id,
        "model": task.model_label,
        "status": "running",
        "pid": st.pid,
        "durationMs": elapsed_ms,
        "queueWaitMs": task.queue_wait_ms,
        "stdoutBytes": st.stdout_bytes,
        "stdoutLines": st.stdout_lines,
        "stderrBytes": st.stderr_bytes,
        "stderrLines": st.stderr_lines,
        "peakMemoryMB": peak_rounded,
        "outputFile": task.output_file,
        "reportSize": report_current_size,
        "waitSecondsClamped": wait_clamped_from.is_some(),
    });
    if let Some(req) = wait_clamped_from {
        sc["requestedWaitSeconds"] = json!(req);
        sc["effectiveWaitSeconds"] = json!(MAX_CHECK_WAIT_SECONDS);
    }

    ToolCallOutput::ok(md, Some(sc))
}

fn build_finished_output(task: &Arc<CodexTask>) -> ToolCallOutput {
    let st = task.state.lock();
    let text = st
        .final_text
        .clone()
        .unwrap_or_else(|| format!("Codex 任务 {} 已结束 ({})", task.id, st.status.as_str()));
    let ok = st.status == CodexTaskStatus::Done;
    let peak_rounded = st
        .peak_memory_mb
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v.round() as u64);
    let delivery_json = st.delivered.as_ref().map(|d| {
        json!({
            "requestedMode": d.requested_mode,
            "mode": d.mode,
            "complete": d.complete,
            "combinedRawBytes": d.combined_raw_bytes,
            "combinedLines": d.combined_lines,
            "combinedEstimatedTokens": d.combined_estimated_tokens,
            "reasons": d.reasons,
            "stdoutStats": d.stdout_stats,
            "stderrStats": d.stderr_stats,
        })
    });
    let artifact_json = st
        .delivered
        .as_ref()
        .and_then(|d| d.artifact.as_ref())
        .map(|a| json!(a))
        .unwrap_or(Value::Null);

    let mut sc = json!({
        "ok": ok,
        "taskId": task.id,
        "ownerId": task.owner_id,
        "model": task.model_label,
        "status": st.status.as_str(),
        "exitCode": st.exit_code,
        "killed": st.killed,
        "killReason": st.kill_reason,
        "timedOut": st.timed_out,
        "memoryLimitHit": st.memory_limit_hit,
        "peakMemoryMB": peak_rounded,
        "commandStarted": st.command_started,
        "mayHaveStarted": st.may_have_started,
        "durationMs": st.duration_ms,
        "queueWaitMs": task.queue_wait_ms,
        "reportGenerated": st.report_generated,
        "reportSize": st.report_size,
        "outputFile": task.output_file,
        "delivery": delivery_json,
        "artifact": artifact_json,
    });
    if let Some(failure) = &st.failure {
        sc["error"] = failure.clone();
    } else if !ok {
        let code = if st.memory_limit_hit {
            "memory_limit_exceeded"
        } else if st.timed_out {
            "execution_timeout"
        } else if st.killed {
            st.kill_reason.as_deref().unwrap_or("killed")
        } else {
            "codex_execution_failed"
        };
        sc["error"] = json!({
            "code": code,
            "message": format!("Codex 任务未成功结束（status={}）", st.status.as_str()),
            "retryable": false,
        });
    }
    ToolCallOutput::ok(text, Some(sc))
}

#[allow(clippy::too_many_arguments)]
fn render_finished_markdown(
    task: &CodexTask,
    _status: CodexTaskStatus,
    success: bool,
    exit_code: Option<i32>,
    killed: bool,
    kill_reason: Option<&str>,
    timed_out: bool,
    memory_limit_hit: bool,
    peak_memory_mb: Option<f64>,
    duration_ms: u64,
    report_generated: bool,
    report_size: Option<u64>,
    delivered: &DeliveredOutput,
) -> String {
    let elapsed = format_elapsed_ms(duration_ms);
    let peak_str = peak_memory_mb
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| format!("{}MB", v.round() as u64))
        .unwrap_or_else(|| "未取得可信样本".to_string());

    let mut parts: Vec<String> = Vec::new();
    if success {
        parts.push(format!(
            "✅ Codex 执行成功 | {elapsed} | 排队 {}ms | 内存峰值 {peak_str}",
            task.queue_wait_ms
        ));
    } else if memory_limit_hit {
        parts.push(format!(
            "💀 Codex 内存超限 (硬上限 {}MB) | {elapsed} | 内存峰值 {peak_str}",
            task.max_memory_mb
        ));
    } else if timed_out {
        parts.push(format!(
            "⏱️ Codex execution_timeout（命令已启动后运行超时） | {elapsed} | 内存峰值 {peak_str}"
        ));
    } else if killed {
        parts.push(format!(
            "💀 Codex 被终止 ({}) | {elapsed} | 内存峰值 {peak_str}",
            kill_reason.unwrap_or("killed")
        ));
    } else {
        let code_str = exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        parts.push(format!(
            "❌ Codex 执行失败 (exit {code_str}) | {elapsed} | 内存峰值 {peak_str}"
        ));
    }

    if let Some(ref ofile) = task.output_file {
        if report_generated {
            parts.push(format!(
                "📄 报告已生成: {ofile} ({} bytes)",
                report_size.unwrap_or(0)
            ));
        } else if let Some(sz) = report_size {
            parts.push(format!("⚠️ 报告文件未更新或过小: {ofile} ({sz} bytes)"));
        } else {
            parts.push(format!("❌ 报告文件未生成: {ofile}"));
        }
    }

    if !delivered.stdout_text.trim().is_empty() {
        parts.push(String::new());
        parts.push("📤 stdout:".to_string());
        parts.push(delivered.stdout_text.clone());
    }

    let filtered_err = filter_codex_stderr(&delivered.stderr_text);
    if !filtered_err.trim().is_empty() {
        parts.push(String::new());
        parts.push("⚠️ stderr:".to_string());
        parts.push(filtered_err);
    }

    if let Some(ref art) = delivered.artifact {
        parts.push(String::new());
        parts.push(format!(
            "📦 输出交付: {} | complete={}",
            delivery_mode_str(delivered.mode),
            delivered.complete
        ));
        parts.push(format!("  artifactId: {}", art.artifact_id));
        parts.push(format!("  manifest: {}", art.manifest_path));
        parts.push(format!(
            "  stdout: {} bytes / {} lines / sha256={}",
            delivered.stdout_stats.raw_bytes,
            delivered.stdout_stats.lines,
            delivered.stdout_stats.sha256
        ));
        parts.push(format!(
            "  stderr: {} bytes / {} lines / sha256={}",
            delivered.stderr_stats.raw_bytes,
            delivered.stderr_stats.lines,
            delivered.stderr_stats.sha256
        ));
        parts.push(format!(
            "  estimatedTokens: {} | expiresAt: {}",
            delivered.combined_estimated_tokens, art.expires_at
        ));
        if !delivered.reasons.is_empty() {
            parts.push(format!("  reasons: {}", delivered.reasons.join(", ")));
        }
    }

    let exit_str = exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "null".to_string());
    let size_part = report_size
        .map(|sz| format!(" | reportSize={sz}"))
        .unwrap_or_default();
    parts.push(String::new());
    parts.push(format!(
        "📊 success={success} | exitCode={exit_str} | killed={killed} | reportGenerated={report_generated}{size_part}"
    ));

    parts.join("\n")
}

/// 过滤 Codex CLI stderr 中的启动横幅、MCP 调试行与内部工具日志，保留真实错误信息。
fn filter_codex_stderr(raw: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if lower.starts_with("mcp:")
            || lower.starts_with("mcp ")
            || lower.starts_with("[mcp]")
            || lower.starts_with("mcp startup:")
        {
            continue;
        }
        if lower.starts_with("openai codex v")
            || DASH_LINE_RE.is_match(trimmed)
            || lower.starts_with("workdir:")
            || lower.starts_with("model:")
            || lower.starts_with("provider:")
            || lower.starts_with("approval:")
            || lower.starts_with("sandbox:")
            || lower.starts_with("reasoning effort:")
            || lower.starts_with("reasoning summaries:")
            || lower.starts_with("session id:")
        {
            continue;
        }
        if matches!(trimmed, "user" | "codex" | "exec")
            || lower.starts_with("tool ")
            || SUCCEEDED_IN_RE.is_match(trimmed)
        {
            continue;
        }
        if (lower.contains("session_id") && lower.contains("token"))
            || (lower.contains("tokens:") && lower.contains("input"))
        {
            continue;
        }
        if lower.starts_with("powershell")
            || lower.starts_with("ps ")
            || lower.contains("encoding utf8")
            || lower.contains("-encoding utf8")
            || lower.contains("failed to refresh available models")
        {
            continue;
        }
        if trimmed.starts_with('{') && trimmed.ends_with('}') && trimmed.len() > 20 {
            continue;
        }
        kept.push(line);
    }
    kept.join("\n")
}

fn check_report_file(
    output_file: &str,
    baseline_size: Option<u64>,
    baseline_mtime_ms: Option<u64>,
    started_epoch_ms: u64,
) -> (bool, Option<u64>) {
    let Ok(meta) = std::fs::metadata(output_file) else {
        return (false, None);
    };
    let size = meta.len();
    let mtime_ms = meta.modified().ok().map(system_time_to_epoch_ms).unwrap_or(0);
    let updated = match (baseline_size, baseline_mtime_ms) {
        (None, _) => size > 10 && mtime_ms.saturating_add(1000) >= started_epoch_ms,
        (Some(old_sz), Some(old_mt)) => {
            size > 10 && (mtime_ms > old_mt || (mtime_ms.saturating_add(1000) >= started_epoch_ms && size != old_sz))
        }
        (Some(_), None) => size > 10 && mtime_ms.saturating_add(1000) >= started_epoch_ms,
    };
    (updated, Some(size))
}

fn system_time_to_epoch_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn user_home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 读取 `~/.codex/models_cache.json` 解析默认模型名。
fn read_default_model_from_cache() -> Option<String> {
    let path = user_home_dir().join(".codex").join("models_cache.json");
    let raw = std::fs::read_to_string(&path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    if let Some(explicit) = val
        .get("default_model")
        .or_else(|| val.get("defaultModel"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(explicit);
    }
    let mut visible: Vec<(i64, String)> = Vec::new();
    if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
        for m in arr {
            let vis = m.get("visibility").and_then(|v| v.as_str()).unwrap_or("");
            if vis != "list" {
                continue;
            }
            if let Some(slug) = m.get("slug").and_then(|v| v.as_str()) {
                let prio = m.get("priority").and_then(|v| v.as_i64()).unwrap_or(99);
                visible.push((prio, slug.to_string()));
            }
        }
    }
    visible.sort_by_key(|(prio, _)| *prio);
    visible.into_iter().next().map(|(_, s)| s)
}

fn parse_bin_args(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw.map(|v| v.trim()).filter(|v| !v.is_empty()) else {
        return Vec::new();
    };
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(s) {
        if arr.iter().all(|v| v.is_string()) {
            return arr
                .into_iter()
                .filter_map(|v| v.as_str().map(|x| x.to_string()))
                .collect();
        }
    }
    s.split_whitespace().map(|x| x.to_string()).collect()
}

/// 发现最新修改时间的 Codex CLI 可执行文件：
/// 1. `SANDBOX_CODEX_COMMAND`（最高优先）与兼容 `SANDBOX_CODEX_BIN`（始终实时读取，不走缓存）；
/// 2. 未设环境变量覆盖时使用 60s 静态缓存；缓存未命中时仅扫描已知精确子目录
///    （`%USERPROFILE%\.codex`、`%LOCALAPPDATA%\OpenAI\Codex`、`%LOCALAPPDATA%\Programs\Codex`、
///    `%LOCALAPPDATA%\Programs\OpenAI`、`%USERPROFILE%\.cache\codex-runtimes`）按最新 mtime 排序；
/// 3. `where.exe codex`（优先 `.exe`/`.com`，兼容 npm `.cmd` shim 指向 `@openai/codex/bin/codex.js`）。
fn resolve_codex_target(node_fallback: &str) -> CodexSpawnTarget {
    if let Ok(cmd) = std::env::var("SANDBOX_CODEX_COMMAND") {
        let trimmed = cmd.trim();
        if !trimmed.is_empty() {
            let args_env = std::env::var("SANDBOX_CODEX_BIN_ARGS").ok();
            return CodexSpawnTarget {
                command: trimmed.to_string(),
                args_prefix: parse_bin_args(args_env.as_deref()),
            };
        }
    }
    if let Ok(bin) = std::env::var("SANDBOX_CODEX_BIN") {
        let trimmed = bin.trim();
        if !trimmed.is_empty() {
            let args_env = std::env::var("SANDBOX_CODEX_BIN_ARGS").ok();
            return CodexSpawnTarget {
                command: trimmed.to_string(),
                args_prefix: parse_bin_args(args_env.as_deref()),
            };
        }
    }

    {
        let cache = CODEX_TARGET_CACHE.lock();
        if let Some((cached_at, ref target)) = *cache {
            if cached_at.elapsed() < Duration::from_secs(CODEX_DISCOVERY_CACHE_TTL_SECS) {
                return target.clone();
            }
        }
    }

    let discovered = discover_codex_target_uncached(node_fallback);
    {
        let mut cache = CODEX_TARGET_CACHE.lock();
        *cache = Some((Instant::now(), discovered.clone()));
    }
    discovered
}

fn discover_codex_target_uncached(node_fallback: &str) -> CodexSpawnTarget {
    #[cfg(not(windows))]
    {
        let _ = node_fallback;
        CodexSpawnTarget {
            command: "codex".to_string(),
            args_prefix: Vec::new(),
        }
    }

    #[cfg(windows)]
    {
        if let Some(bundled) = find_latest_bundled_windows_codex() {
            return CodexSpawnTarget {
                command: bundled.to_string_lossy().to_string(),
                args_prefix: Vec::new(),
            };
        }

        let where_lines = run_where_codex();
        if let Some(exe) = where_lines.iter().find(|line| {
            let low = line.to_lowercase();
            (low.ends_with(".exe") || low.ends_with(".com")) && Path::new(line).is_file()
        }) {
            return CodexSpawnTarget {
                command: exe.clone(),
                args_prefix: Vec::new(),
            };
        }

        let cmd_shim = where_lines
            .iter()
            .find(|line| line.to_lowercase().ends_with(".cmd"))
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("APPDATA")
                    .map(PathBuf::from)
                    .unwrap_or_default()
                    .join("npm")
                    .join("codex.cmd")
            });
        if let Some(shim_dir) = cmd_shim.parent() {
            let npm_js = shim_dir
                .join("node_modules")
                .join("@openai")
                .join("codex")
                .join("bin")
                .join("codex.js");
            if npm_js.is_file() {
                let local_node = shim_dir.join("node.exe");
                let node_cmd = if local_node.is_file() {
                    local_node.to_string_lossy().to_string()
                } else {
                    node_fallback.to_string()
                };
                return CodexSpawnTarget {
                    command: node_cmd,
                    args_prefix: vec![npm_js.to_string_lossy().to_string()],
                };
            }
        }

        CodexSpawnTarget {
            command: "codex.exe".to_string(),
            args_prefix: Vec::new(),
        }
    }
}

#[cfg(windows)]
fn find_latest_bundled_windows_codex() -> Option<PathBuf> {
    let home = user_home_dir();
    let local_app = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = vec![
        home.join(".codex")
            .join("plugins")
            .join(".plugin-appserver")
            .join("codex.exe"),
        home.join(".codex").join(".sandbox-bin").join("codex.exe"),
    ];

    let dot_codex = home.join(".codex");
    if dot_codex.is_dir() {
        collect_codex_exe_under(&dot_codex, 4, &mut candidates);
    }

    if let Some(ref local) = local_app {
        let openai_codex = local.join("OpenAI").join("Codex");
        if openai_codex.is_dir() {
            collect_codex_exe_under(&openai_codex, 4, &mut candidates);
        }

        // 仅扫已知 Codex/OpenAI 精确子目录，绝不递归整个 %LOCALAPPDATA%\Programs
        for known_dir in [
            local.join("Programs").join("Codex"),
            local.join("Programs").join("OpenAI"),
        ] {
            if known_dir.is_dir() {
                collect_codex_exe_under(&known_dir, 5, &mut candidates);
            }
        }
    }

    // 遍历 %USERPROFILE%\.cache\codex-runtimes 查找最新运行时内嵌 codex.exe
    let runtimes = home.join(".cache").join("codex-runtimes");
    if runtimes.is_dir() {
        collect_codex_exe_under(&runtimes, 5, &mut candidates);
    }

    let mut best: Option<(SystemTime, PathBuf)> = None;
    for cand in candidates {
        if !cand.is_file() {
            continue;
        }
        let mtime = std::fs::metadata(&cand)
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        match &best {
            Some((best_mt, _)) if mtime <= *best_mt => {}
            _ => best = Some((mtime, cand)),
        }
    }
    best.map(|(_, p)| p)
}

#[cfg(windows)]
fn collect_codex_exe_under(root: &Path, max_depth: usize, out: &mut Vec<PathBuf>) {
    let iter = WalkDir::new(root)
        .max_depth(max_depth)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_dir() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if matches!(
                    name.as_str(),
                    "node_modules"
                        | ".git"
                        | "locales"
                        | "cache"
                        | "gpucache"
                        | "code cache"
                        | "dawncache"
                        | "blob_storage"
                        | "session storage"
                        | "indexeddb"
                        | "crashpad"
                        | "logs"
                        | "log"
                        | "sessions"
                        | "archived_sessions"
                        | "shell_snapshots"
                        | "memories"
                        | "worktrees"
                        | "__pycache__"
                ) {
                    return false;
                }
            }
            true
        });

    for entry in iter.flatten() {
        if entry.file_type().is_file()
            && entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case("codex.exe")
        {
            out.push(entry.into_path());
        }
    }
}

#[cfg(windows)]
fn run_where_codex() -> Vec<String> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("where.exe");
    cmd.arg("codex").creation_flags(0x0800_0000);
    let Ok(out) = cmd.output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

fn read_opt_str(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.contains('\0') {
                return Err(format!("{key} 不能包含 NUL 字符"));
            }
            let t = s.trim();
            if t.is_empty() {
                Ok(None)
            } else {
                Ok(Some(t.to_string()))
            }
        }
        Some(_) => Err(format!("{key} 必须是字符串")),
    }
}

fn read_opt_str_array(args: &Value, key: &str) -> Result<Vec<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err(format!("{key} 数组元素必须全为字符串"));
                };
                if s.contains('\0') {
                    return Err(format!("{key} 不能包含 NUL 字符"));
                }
                let t = s.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
            Ok(out)
        }
        Some(_) => Err(format!("{key} 必须是字符串数组")),
    }
}

fn validate_simple_value(name: &str, value: &str) -> Result<(), String> {
    if !SIMPLE_VALUE_RE.is_match(value) {
        return Err(format!("{name} 参数格式非法: {value}"));
    }
    Ok(())
}

fn validate_config_override(value: &str) -> Result<(), String> {
    if !CONFIG_OVERRIDE_RE.is_match(value) {
        return Err(format!("configOverrides 参数格式非法: {value}"));
    }
    Ok(())
}

fn validate_git_ref(name: &str, value: &str) -> Result<(), String> {
    if !GIT_REF_RE.is_match(value) {
        return Err(format!("{name} 参数格式非法: {value}"));
    }
    Ok(())
}
